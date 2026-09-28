import { PermissionRiskLevel } from '../protocol/types.js';
import { ToolSchema } from '../provider/types.js';
import { ApprovalGate } from '../security/approval-gate.js';
import { WorkspaceJail } from '../security/workspace-jail.js';
import { MemoryCompactor } from '../context/memory-compactor.js';
import { Blackboard } from '../context/blackboard.js';
import { getAgentConfig } from '../config/agent-config.js';

export interface ToolExecutionContext {
  threadId: string;
  prompt?: string;
  turnId?: string;
  stepId?: string;
  workspaceJail: WorkspaceJail;
  blackboard: Blackboard;
  abortSignal?: AbortSignal;
  /**
   * Optional ACP elicitation bridge (wired by Worker/DirectAgentLoop when a
   * dispatcher is available). Allows `question` to truly block on user input
   * instead of returning a fake prompt string.
   */
  requestElicitation?: (params: {
    question: string;
    options?: string[];
    threadId: string;
    turnId?: string;
  }) => Promise<{ answer?: string; action: string }>;
}

export interface AgentTool<TParams = any> {
  name: string;
  description: string;
  riskLevel: PermissionRiskLevel;
  parameters: Record<string, any>; // JSON Schema format
  execute(params: TParams, context: ToolExecutionContext): Promise<string>;
}

export class ToolRegistry {
  private tools = new Map<string, AgentTool>();
  // Concurrency gate: an LLM fanning out N×bash must not fork-bomb the host.
  // Permits are always released in finally; acquisition is FIFO-ish.
  private inFlight = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(
    private readonly approvalGate?: ApprovalGate,
    private readonly memoryCompactor: MemoryCompactor = new MemoryCompactor()
  ) {}

  private async acquireSlot(max: number): Promise<void> {
    if (this.inFlight < max) {
      this.inFlight++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
    this.inFlight++;
  }

  private releaseSlot(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    const next = this.waiters.shift();
    if (next) next();
  }

  public registerTool(tool: AgentTool): void {
    this.tools.set(tool.name, tool);
  }

  public unregisterTool(name: string): boolean {
    return this.tools.delete(name);
  }

  public hasTool(name: string): boolean {
    return this.tools.has(name);
  }

  public getTool(name: string): AgentTool | undefined {
    return this.tools.get(name);
  }

  public getAllTools(): AgentTool[] {
    return Array.from(this.tools.values());
  }

  public getSchemas(allowedToolNames?: string[]): ToolSchema[] {
    const list = allowedToolNames
      ? this.getAllTools().filter((t) => allowedToolNames.includes(t.name))
      : this.getAllTools();

    return list.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  public async executeTool(
    name: string,
    rawParams: any,
    context: ToolExecutionContext
  ): Promise<{ output: string; isTruncated: boolean; error?: string }> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`Tool '${name}' is not registered`);
    }

    // 1. HITL & Security Gate Check (extract every path-like param so jail can't be bypassed)
    if (this.approvalGate) {
      const filePath =
        rawParams?.filePath ??
        rawParams?.path ??
        rawParams?.dirPath ??
        rawParams?.cwd ??
        rawParams?.file_path ??
        rawParams?.directory ??
        undefined;
      await this.approvalGate.checkAndRequestApproval({
        threadId: context.threadId,
        turnId: context.turnId,
        stepId: context.stepId,
        toolName: tool.name,
        riskLevel: tool.riskLevel,
        description: `Execute tool '${tool.name}'`,
        filePath: typeof filePath === 'string' ? filePath : undefined,
        command: rawParams?.command,
        metadata: rawParams,
      });
    }

    // 2. Execute Tool with concurrency gate + timeout + linked abort
    const cfg = getAgentConfig();
    await this.acquireSlot(cfg.maxToolConcurrency);
    // Abort the tool when the caller cancels OR the tool times out.
    // Promise.race bounds the *wait* even for tools that ignore the signal.
    const timeoutController = new AbortController();
    const timeoutMs = cfg.toolTimeoutMs;
    const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
    (timer as any)?.unref?.();
    const onCallerAbort = () => timeoutController.abort();
    context.abortSignal?.addEventListener('abort', onCallerAbort, { once: true });
    const TOOL_TIMEOUT = Symbol('tool-timeout');
    try {
      const run = tool.execute(rawParams, {
        ...context,
        abortSignal: timeoutController.signal,
      });
      // Avoid unhandled rejection if the timeout wins the race below
      run.catch(() => {});
      const rawOutput = await Promise.race([
        run,
        new Promise<never>((_, reject) =>
          timeoutController.signal.addEventListener('abort', () =>
            reject(
              context.abortSignal?.aborted
                ? new Error('Tool aborted by client')
                : Object.assign(new Error(`Tool timed out after ${timeoutMs}ms`), {
                    [TOOL_TIMEOUT]: true,
                  })
            )
          )
        ),
      ]);
      const truncated = this.memoryCompactor.truncateToolOutput(rawOutput, {
        toolName: name,
        stepId: context.stepId,
      });
      return {
        output: truncated.text,
        isTruncated: truncated.isTruncated,
      };
    } catch (err: any) {
      if (err?.[TOOL_TIMEOUT]) {
        return {
          output: `Error executing ${name}: timed out after ${timeoutMs}ms`,
          isTruncated: false,
          error: `Tool '${name}' timed out after ${timeoutMs}ms`,
        };
      }
      return {
        output: `Error executing ${name}: ${err.message}`,
        isTruncated: false,
        error: err.message,
      };
    } finally {
      clearTimeout(timer);
      context.abortSignal?.removeEventListener('abort', onCallerAbort);
      this.releaseSlot();
    }
  }
}
