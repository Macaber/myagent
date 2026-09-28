import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getMyAgentHome, getDefaultDbPath } from '../config/paths.js';

export interface DatabaseMeta {
  name: string;
  filePath: string;
  sizeBytes: number;
  sizeFormatted: string;
  mtime: number;
  isDefault: boolean;
}

export interface DashboardSummary {
  database: DatabaseMeta;
  totalSessions: number;
  mainSessions: number;
  subagentSessions: number;
  totalThreads: number;
  mainThreads: number;
  subagentThreads: number;
  statusCounts: Record<string, number>;
  totalTokens: {
    prompt: number;
    completion: number;
    total: number;
  };
  totalDurationMs: number;
  totalTurns: number;
  totalSteps: number;
  totalToolCalls: number;
  totalSubagentCalls: number;
  totalSkillCalls: number;
}

export interface SessionTreeItem {
  sessionId: string;
  parentSessionId: string | null;
  role: string;
  currentState: string;
  prompt: string;
  workspacePath: string;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  durationMs: number;
  tokens: {
    prompt: number;
    completion: number;
    total: number;
  };
  totalTurns: number;
  totalSteps: number;
  errorMessage: string | null;
  children: SessionTreeItem[];
  // Backwards compatibility alias
  threadId: string;
  parentThreadId: string | null;
}

export type ThreadTreeItem = SessionTreeItem;

export interface StepDetail {
  stepId: string;
  turnId: string;
  sessionId: string;
  threadId: string; // compatibility alias
  stepIndex: number;
  stepType: string;
  toolName: string | null;
  isSubagent: boolean;
  isSkill: boolean;
  subagentRole?: string;
  skillName?: string;
  status: string;
  startedAt: number;
  completedAt: number | null;
  durationMs: number;
  tokens: {
    prompt: number;
    completion: number;
    total: number;
  };
  errorMessage: string | null;
  metadata: any;
  subagentSteps?: StepDetail[];
}

export interface TurnDetail {
  turnId: string;
  sessionId: string;
  threadId: string; // compatibility alias
  turnIndex: number;
  turnType: string;
  milestoneId: string | null;
  status: string;
  startedAt: number;
  completedAt: number | null;
  durationMs: number;
  tokens: {
    prompt: number;
    completion: number;
    total: number;
  };
  stepCount: number;
  summary: string | null;
  userPrompt?: string;
  metrics: {
    toolCallsCount: number;
    subagentCallsCount: number;
    skillCallsCount: number;
    modelCallsCount: number;
    toolsUsed: Record<string, number>;
  };
  steps: StepDetail[];
}

export interface SessionDetailReport {
  session: SessionTreeItem;
  parentSession?: {
    sessionId: string;
    prompt: string;
    role: string;
  };
  turns: TurnDetail[];
  toolSummary: Array<{
    toolName: string;
    callCount: number;
    totalDurationMs: number;
    avgDurationMs: number;
    failedCount: number;
  }>;
  subagentsSummary: Array<{
    sessionId: string;
    threadId: string;
    role: string;
    prompt: string;
    totalTokens: number;
    durationMs: number;
    status: string;
  }>;
  // Backwards compatibility aliases
  thread: SessionTreeItem;
  parentThread?: {
    threadId: string;
    sessionId?: string;
    prompt: string;
    role: string;
  };
}

export type ThreadDetailReport = SessionDetailReport;

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

export class DashboardService {
  /**
   * Scans ~/.myagent and returns all available .db files.
   */
  public static listDatabases(): DatabaseMeta[] {
    const home = getMyAgentHome();
    const defaultDb = getDefaultDbPath();
    const results: DatabaseMeta[] = [];

    const searchDirs = [home, path.join(process.cwd(), '.agent')];
    const seenNames = new Set<string>();

    for (const dir of searchDirs) {
      if (!fs.existsSync(dir)) continue;
      try {
        const files = fs.readdirSync(dir);
        for (const file of files) {
          if (file.endsWith('.db')) {
            if (seenNames.has(file)) continue;
            seenNames.add(file);

            const fullPath = path.resolve(dir, file);
            const stat = fs.statSync(fullPath);
            results.push({
              name: file,
              filePath: fullPath,
              sizeBytes: stat.size,
              sizeFormatted: formatBytes(stat.size),
              mtime: stat.mtimeMs,
              isDefault: fullPath === defaultDb || file === 'data.db',
            });
          }
        }
      } catch (err) {
        console.error(`[DashboardService] Error scanning dir ${dir}:`, err);
      }
    }

    // Sort: default db first, then mtime desc
    results.sort((a, b) => {
      if (a.isDefault) return -1;
      if (b.isDefault) return 1;
      return b.mtime - a.mtime;
    });

    return results;
  }

  /**
   * Resolves target DB path safely.
   */
  public static resolveDbPath(requestedDb?: string): string {
    if (!requestedDb || requestedDb === 'default' || requestedDb === 'data.db') {
      return getDefaultDbPath();
    }
    // If requestedDb is a pure filename, resolve against ~/.myagent
    if (!requestedDb.includes('/') && !requestedDb.includes('\\')) {
      const p = path.join(getMyAgentHome(), requestedDb);
      if (fs.existsSync(p)) return p;
    }
    // If absolute path
    if (path.isAbsolute(requestedDb) && fs.existsSync(requestedDb)) {
      return requestedDb;
    }
    return getDefaultDbPath();
  }

  private static openDb(targetPath: string): DatabaseSync | null {
    if (!fs.existsSync(targetPath)) return null;
    try {
      const db = new DatabaseSync(targetPath);
      // Auto-migrate any unmigrated task_ IDs to canonical session_ IDs
      try {
        const legacyRows = db.prepare(
          "SELECT thread_id, session_id FROM threads WHERE thread_id LIKE 'task_%'"
        ).all() as Array<{ thread_id: string; session_id: string | null }>;

        if (legacyRows.length > 0) {
          db.exec('PRAGMA foreign_keys = OFF;');
          for (const row of legacyRows) {
            const targetSessionId = (row.session_id && row.session_id.startsWith('session_'))
              ? row.session_id
              : row.thread_id.replace(/^task_/, 'session_');

            db.prepare('UPDATE threads SET thread_id = ?, session_id = ? WHERE thread_id = ?').run(targetSessionId, targetSessionId, row.thread_id);
            db.prepare('UPDATE turns SET thread_id = ? WHERE thread_id = ?').run(targetSessionId, row.thread_id);
            db.prepare('UPDATE steps SET thread_id = ? WHERE thread_id = ?').run(targetSessionId, row.thread_id);
            db.prepare('UPDATE task_events SET thread_id = ? WHERE thread_id = ?').run(targetSessionId, row.thread_id);
            db.prepare('UPDATE blackboard_entries SET thread_id = ? WHERE thread_id = ?').run(targetSessionId, row.thread_id);
            db.prepare('UPDATE artifacts SET thread_id = ? WHERE thread_id = ?').run(targetSessionId, row.thread_id);
            db.prepare('UPDATE threads SET parent_thread_id = ? WHERE parent_thread_id = ?').run(targetSessionId, row.thread_id);
          }
          db.exec('PRAGMA foreign_keys = ON;');
        }
      } catch {}
      return db;
    } catch (err) {
      console.error(`[DashboardService] Failed to open SQLite DB at ${targetPath}:`, err);
      return null;
    }
  }

  /**
   * Returns high-level summary KPI metrics for a database.
   */
  public static getDashboardSummary(requestedDb?: string): DashboardSummary {
    const dbPath = this.resolveDbPath(requestedDb);
    let sizeBytes = 0;
    let mtime = 0;
    try {
      const stat = fs.statSync(dbPath);
      sizeBytes = stat.size;
      mtime = stat.mtimeMs;
    } catch {}
    const meta: DatabaseMeta = {
      name: path.basename(dbPath),
      filePath: dbPath,
      sizeBytes,
      sizeFormatted: formatBytes(sizeBytes),
      mtime,
      isDefault: dbPath === getDefaultDbPath(),
    };

    const emptySummary: DashboardSummary = {
      database: meta,
      totalSessions: 0,
      mainSessions: 0,
      subagentSessions: 0,
      totalThreads: 0,
      mainThreads: 0,
      subagentThreads: 0,
      statusCounts: {},
      totalTokens: { prompt: 0, completion: 0, total: 0 },
      totalDurationMs: 0,
      totalTurns: 0,
      totalSteps: 0,
      totalToolCalls: 0,
      totalSubagentCalls: 0,
      totalSkillCalls: 0,
    };

    const db = this.openDb(dbPath);
    if (!db) return emptySummary;

    try {
      // 1. Thread counts and status distribution
      const threadStats = db.prepare(`
        SELECT
          COUNT(*) as totalThreads,
          SUM(CASE WHEN parent_thread_id IS NULL THEN 1 ELSE 0 END) as mainThreads,
          SUM(CASE WHEN parent_thread_id IS NOT NULL THEN 1 ELSE 0 END) as subagentThreads,
          SUM(total_prompt_tokens) as totalPromptTokens,
          SUM(total_completion_tokens) as totalCompletionTokens,
          SUM(total_tokens) as totalTokens,
          SUM(total_duration_ms) as totalDurationMs
        FROM threads
      `).get() as any;

      // Count actual user interaction turns in main threads and aggregate durations
      const turnsCountRow = db.prepare(`
        SELECT COUNT(*) as totalTurns, COALESCE(SUM(duration_ms), 0) as turnsDuration FROM turns
        WHERE thread_id IN (SELECT thread_id FROM threads WHERE parent_thread_id IS NULL)
      `).get() as any;

      const durationMs = Math.max(Number(threadStats?.totalDurationMs || 0), Number(turnsCountRow?.turnsDuration || 0));
      const totalTurns = Number(turnsCountRow?.totalTurns || 0);

      const statusRows = db.prepare(`
        SELECT current_state, COUNT(*) as c FROM threads GROUP BY current_state
      `).all() as any[];

      const statusCounts: Record<string, number> = {};
      for (const row of statusRows) {
        statusCounts[row.current_state] = Number(row.c);
      }

      // 2. Tool and step counts (all steps in DB, including subagents!)
      const toolStats = db.prepare(`
        SELECT
          COUNT(*) as totalSteps,
          SUM(CASE WHEN step_type = 'TOOL_EXECUTION' THEN 1 ELSE 0 END) as toolCalls,
          SUM(CASE WHEN tool_name = 'invoke_subagent' THEN 1 ELSE 0 END) as subagentCalls,
          SUM(CASE WHEN tool_name = 'skill' THEN 1 ELSE 0 END) as skillCalls
        FROM steps
      `).get() as any;

      const totalSessions = Number(threadStats?.totalThreads || 0);
      const mainSessions = Number(threadStats?.mainThreads || 0);
      const subagentSessions = Number(threadStats?.subagentThreads || 0);

      return {
        database: meta,
        totalSessions,
        mainSessions,
        subagentSessions,
        totalThreads: totalSessions,
        mainThreads: mainSessions,
        subagentThreads: subagentSessions,
        statusCounts,
        totalTokens: {
          prompt: Number(threadStats?.totalPromptTokens || 0),
          completion: Number(threadStats?.totalCompletionTokens || 0),
          total: Number(threadStats?.totalTokens || 0),
        },
        totalDurationMs: durationMs,
        totalTurns,
        totalSteps: Number(toolStats?.totalSteps || 0),
        totalToolCalls: Number(toolStats?.toolCalls || 0),
        totalSubagentCalls: Number(toolStats?.subagentCalls || 0),
        totalSkillCalls: Number(toolStats?.skillCalls || 0),
      };
    } catch (err) {
      console.error(`[DashboardService] Error querying summary from ${dbPath}:`, err);
      return emptySummary;
    } finally {
      db.close();
    }
  }

  /**
   * Returns full session list with parent-child tree hierarchy.
   * List view truncates prompts and caps rows to bound memory; use
   * getSessionDetail for full per-session data.
   */
  public static getSessionList(
    requestedDb?: string,
    options: { limit?: number } = {}
  ): SessionTreeItem[] {
    const dbPath = this.resolveDbPath(requestedDb);
    const db = this.openDb(dbPath);
    if (!db) return [];

    const limit = Math.min(Math.max(options.limit ?? 2000, 1), 5000);

    try {
      const rows = db.prepare(`
        SELECT
          thread_id, session_id, parent_thread_id, current_state,
          SUBSTR(prompt, 1, 500) AS prompt, workspace_path,
          created_at, updated_at, completed_at, total_duration_ms,
          total_prompt_tokens, total_completion_tokens, total_tokens,
          total_turns, total_steps, error_message
        FROM threads
        ORDER BY created_at DESC
        LIMIT ?
      `).all(limit) as any[];

      const itemMap = new Map<string, SessionTreeItem>();
      const rootItems: SessionTreeItem[] = [];

      for (const r of rows) {
        let role = 'main';
        const promptStr = String(r.prompt || '');
        const roleMatch = promptStr.match(/^\[Subagent:\s*([^\]]+)\]/i);
        if (roleMatch) {
          role = roleMatch[1].trim();
        } else if (r.parent_thread_id) {
          role = 'subagent';
        }

        const duration = Number(r.total_duration_ms) || (r.completed_at ? Number(r.completed_at) - Number(r.created_at) : Date.now() - Number(r.created_at));

        const item: SessionTreeItem = {
          sessionId: r.session_id || r.thread_id,
          threadId: r.thread_id,
          parentSessionId: r.parent_thread_id || null,
          parentThreadId: r.parent_thread_id || null,
          role,
          currentState: r.current_state,
          prompt: r.prompt,
          workspacePath: r.workspace_path,
          createdAt: Number(r.created_at),
          updatedAt: Number(r.updated_at),
          completedAt: r.completed_at ? Number(r.completed_at) : null,
          durationMs: duration,
          tokens: {
            prompt: Number(r.total_prompt_tokens),
            completion: Number(r.total_completion_tokens),
            total: Number(r.total_tokens),
          },
          totalTurns: Number(r.total_turns),
          totalSteps: Number(r.total_steps),
          errorMessage: r.error_message || null,
          children: [],
        };
        itemMap.set(r.thread_id, item);
      }

      // Build hierarchy
      for (const item of itemMap.values()) {
        const parentId = item.parentSessionId || item.parentThreadId;
        if (parentId && itemMap.has(parentId)) {
          const parent = itemMap.get(parentId)!;
          if (!parent.children.some(c => c.threadId === item.threadId)) {
            parent.children.push(item);
          }
        } else {
          rootItems.push(item);
        }
      }

      // Sort children chronologically
      for (const item of itemMap.values()) {
        if (item.children.length > 0) {
          item.children.sort((a, b) => a.createdAt - b.createdAt);
        }
      }

      return rootItems;
    } catch (err) {
      console.error(`[DashboardService] Error getting session list from ${dbPath}:`, err);
      return [];
    } finally {
      db.close();
    }
  }

  public static getThreadList = (requestedDb?: string) => DashboardService.getSessionList(requestedDb);

  /**
   * Returns deep, detailed analytics for a single session, including all turns, steps, tool/skill usage.
   */
  public static getSessionDetail(requestedDb: string | undefined, sessionId: string): SessionDetailReport | null {
    const dbPath = this.resolveDbPath(requestedDb);
    const db = this.openDb(dbPath);
    if (!db) return null;

    try {
      const mappedId = sessionId.startsWith('task_') ? sessionId.replace(/^task_/, 'session_') : (sessionId.startsWith('session_') ? sessionId.replace(/^session_/, 'task_') : sessionId);
      const sessionRow = db.prepare(
        'SELECT thread_id, session_id, parent_thread_id, current_state, prompt, workspace_path, created_at, updated_at, completed_at, total_duration_ms, total_prompt_tokens, total_completion_tokens, total_tokens, total_turns, total_steps, error_message FROM threads WHERE thread_id = ? OR session_id = ? OR thread_id = ? OR session_id = ? LIMIT 1'
      ).get(sessionId, sessionId, mappedId, mappedId) as any;
      if (!sessionRow) return null;

      const effectiveId = sessionRow.session_id || sessionRow.thread_id;
      const rawSessionId = sessionRow.thread_id;

      let role = 'main';
      const promptStr = String(sessionRow.prompt || '');
      const roleMatch = promptStr.match(/^\[Subagent:\s*([^\]]+)\]/i);
      if (roleMatch) {
        role = roleMatch[1].trim();
      } else if (sessionRow.parent_thread_id) {
        role = 'subagent';
      }

      const duration = Number(sessionRow.total_duration_ms) || (sessionRow.completed_at ? Number(sessionRow.completed_at) - Number(sessionRow.created_at) : Date.now() - Number(sessionRow.created_at));

      const sessionItem: SessionTreeItem = {
        sessionId: effectiveId,
        threadId: rawSessionId,
        parentSessionId: sessionRow.parent_thread_id || null,
        parentThreadId: sessionRow.parent_thread_id || null,
        role,
        currentState: sessionRow.current_state,
        prompt: sessionRow.prompt,
        workspacePath: sessionRow.workspace_path,
        createdAt: Number(sessionRow.created_at),
        updatedAt: Number(sessionRow.updated_at),
        completedAt: sessionRow.completed_at ? Number(sessionRow.completed_at) : null,
        durationMs: duration,
        tokens: {
          prompt: Number(sessionRow.total_prompt_tokens),
          completion: Number(sessionRow.total_completion_tokens),
          total: Number(sessionRow.total_tokens),
        },
        totalTurns: Number(sessionRow.total_turns),
        totalSteps: Number(sessionRow.total_steps),
        errorMessage: sessionRow.error_message || null,
        children: [],
      };

      // Check if parent exists
      let parentSession: { sessionId: string; threadId?: string; prompt: string; role: string } | undefined;
      if (sessionRow.parent_thread_id) {
        const parentRow = db.prepare('SELECT thread_id, session_id, prompt FROM threads WHERE thread_id = ? OR session_id = ?').get(sessionRow.parent_thread_id, sessionRow.parent_thread_id) as any;
        if (parentRow) {
          const parentEffectiveId = parentRow.session_id || parentRow.thread_id;
          parentSession = {
            sessionId: parentEffectiveId,
            threadId: parentEffectiveId,
            prompt: parentRow.prompt,
            role: 'main',
          };
        }
      }

      // Child subagents for this session
      const childRows = db.prepare(`
        SELECT thread_id, session_id, prompt, current_state, total_tokens, total_duration_ms
        FROM threads WHERE parent_thread_id = ? OR parent_thread_id = ? ORDER BY created_at ASC
      `).all(rawSessionId, effectiveId) as any[];

      const subagentsSummary = childRows.map((c) => {
        let childRole = 'explore';
        const m = String(c.prompt).match(/^\[Subagent:\s*([^\]]+)\]/i);
        if (m) childRole = m[1].trim();
        const childEffectiveId = c.session_id || c.thread_id;
        return {
          threadId: childEffectiveId,
          sessionId: childEffectiveId,
          role: childRole,
          prompt: c.prompt,
          totalTokens: Number(c.total_tokens),
          durationMs: Number(c.total_duration_ms),
          status: c.current_state,
        };
      });

      // Family steps in ONE query (self + all children via subquery): no dynamic
      // IN list (avoids the 999-variable cap) and a single round trip. Rows are
      // partitioned in memory into own steps vs childStepsMap.
      const childStepsMap = new Map<string, StepDetail[]>();
      {
        const familyStepRows = db.prepare(`
          SELECT step_id, turn_id, thread_id, step_index, step_type, tool_name, status,
                 started_at, completed_at, duration_ms, prompt_tokens, completion_tokens,
                 total_tokens, error_message, metadata
          FROM steps
          WHERE thread_id = ? OR thread_id = ?
             OR thread_id IN (SELECT thread_id FROM threads WHERE parent_thread_id = ? OR parent_thread_id = ?)
          ORDER BY thread_id, turn_id, step_index ASC
        `).all(rawSessionId, effectiveId, rawSessionId, effectiveId) as any[];

        for (const cs of familyStepRows) {
          if (cs.thread_id === rawSessionId || cs.thread_id === effectiveId) continue;
          let parsedMetadata: any = null;
          if (cs.metadata) {
            try {
              parsedMetadata = JSON.parse(cs.metadata);
            } catch {
              parsedMetadata = cs.metadata;
            }
          }
          const csDetail: StepDetail = {
            stepId: cs.step_id,
            turnId: cs.turn_id,
            sessionId: cs.thread_id,
            threadId: cs.thread_id,
            stepIndex: Number(cs.step_index),
            stepType: cs.step_type,
            toolName: cs.tool_name || null,
            isSubagent: false,
            isSkill: cs.tool_name === 'skill',
            status: cs.status,
            startedAt: Number(cs.started_at),
            completedAt: cs.completed_at ? Number(cs.completed_at) : null,
            durationMs: Number(cs.duration_ms),
            tokens: {
              prompt: Number(cs.prompt_tokens),
              completion: Number(cs.completion_tokens),
              total: Number(cs.total_tokens),
            },
            errorMessage: cs.error_message || null,
            metadata: parsedMetadata,
          };

          if (!childStepsMap.has(cs.thread_id)) {
            childStepsMap.set(cs.thread_id, []);
          }
          childStepsMap.get(cs.thread_id)!.push(csDetail);
        }
      }

      // Query turns (own thread only, explicit columns; user_prompt is
      // migration-gated — legacy DBs may lack it, so probe first)
      let hasUserPrompt = true;
      try {
        const cols = db.prepare(`SELECT name FROM pragma_table_info('turns')`).all() as any[];
        hasUserPrompt = cols.some((c) => c.name === 'user_prompt');
      } catch {}
      const turnRows = db.prepare(`
        SELECT turn_id, thread_id, turn_index, turn_type, milestone_id, status, started_at,
               completed_at, duration_ms, prompt_tokens, completion_tokens, total_tokens,
               step_count, summary${hasUserPrompt ? ', user_prompt' : ''}
        FROM turns WHERE thread_id = ? OR thread_id = ? ORDER BY turn_index ASC
      `).all(rawSessionId, effectiveId) as any[];

      // Query own steps (explicit columns; child steps already in childStepsMap above)
      const stepRows = db.prepare(`
        SELECT step_id, turn_id, thread_id, step_index, step_type, tool_name, status,
               started_at, completed_at, duration_ms, prompt_tokens, completion_tokens,
               total_tokens, error_message, metadata
        FROM steps WHERE thread_id = ? OR thread_id = ? ORDER BY turn_id, step_index ASC
      `).all(rawSessionId, effectiveId) as any[];

      const stepsByTurn = new Map<string, StepDetail[]>();
      // Each child thread's steps attach to at most one parent invoke step
      const consumedChildThreads = new Set<string>();

      for (const s of stepRows) {
        let parsedMetadata: any = null;
        if (s.metadata) {
          try {
            parsedMetadata = JSON.parse(s.metadata);
          } catch {
            parsedMetadata = s.metadata;
          }
        }

        const isSubagent = s.tool_name === 'invoke_subagent';
        const isSkill = s.tool_name === 'skill';
        let subagentRole: string | undefined;
        let skillName: string | undefined;

        if (isSubagent && parsedMetadata?.args) {
          subagentRole = parsedMetadata.args.role || (parsedMetadata.args.subagents ? 'batch' : undefined);
        }
        if (isSkill && parsedMetadata?.args) {
          skillName = parsedMetadata.args.skillName;
        }

        let subagentSteps: StepDetail[] | undefined;
        if (isSubagent && childRows.length > 0) {
          // Precise matching: child prompts are `[Subagent: <role>] <taskDescription>`,
          // so match on task description (consuming each child once). Never
          // attach the wrong child's steps (old code matched the first child always).
          const roleOf = (c: any): string => {
            const m = String(c.prompt || '').match(/^\[Subagent:\s*([^\]]+)\]/i);
            return (m ? m[1].trim() : 'subagent').toLowerCase();
          };
          const takeChildSteps = (pred: (c: any) => boolean): StepDetail[] | undefined => {
            const matched = childRows.find((c) => !consumedChildThreads.has(c.thread_id) && pred(c));
            if (!matched) return undefined;
            consumedChildThreads.add(matched.thread_id);
            return childStepsMap.get(matched.thread_id);
          };
          const args = parsedMetadata?.args || {};
          const specs: Array<{ role?: string; taskDescription?: string }> = Array.isArray(args.subagents) && args.subagents.length > 0
            ? args.subagents
            : [{ role: subagentRole, taskDescription: args.taskDescription }];
          const collected: StepDetail[] = [];
          for (const spec of specs) {
            const desc = typeof spec.taskDescription === 'string' ? spec.taskDescription : '';
            let steps =
              desc.length > 0
                ? takeChildSteps((c) => String(c.prompt || '').includes(desc))
                : undefined;
            if (!steps && spec.role) {
              const want = String(spec.role).toLowerCase();
              steps = takeChildSteps((c) => roleOf(c) === want);
            }
            // Legacy tolerance: pre-args-shape fixtures carry no description or
            // role — attach the first unconsumed child rather than nothing.
            if (!steps && !args.taskDescription && !args.subagents && !spec.role) {
              steps = takeChildSteps(() => true);
            }
            if (steps) collected.push(...steps);
          }
          if (collected.length > 0) subagentSteps = collected;
        }

        const stepDetail: StepDetail = {
          stepId: s.step_id,
          turnId: s.turn_id,
          sessionId: effectiveId,
          threadId: s.thread_id,
          stepIndex: Number(s.step_index),
          stepType: s.step_type,
          toolName: s.tool_name || null,
          isSubagent,
          isSkill,
          subagentRole,
          skillName,
          status: s.status,
          startedAt: Number(s.started_at),
          completedAt: s.completed_at ? Number(s.completed_at) : null,
          durationMs: Number(s.duration_ms),
          tokens: {
            prompt: Number(s.prompt_tokens),
            completion: Number(s.completion_tokens),
            total: Number(s.total_tokens),
          },
          errorMessage: s.error_message || null,
          metadata: parsedMetadata,
          subagentSteps,
        };

        if (!stepsByTurn.has(s.turn_id)) {
          stepsByTurn.set(s.turn_id, []);
        }
        stepsByTurn.get(s.turn_id)!.push(stepDetail);
      }

      // Assemble turns
      const turns: TurnDetail[] = turnRows.map((t) => {
        const turnSteps = stepsByTurn.get(t.turn_id) || [];
        const toolsUsed: Record<string, number> = {};
        let toolCallsCount = 0;
        let subagentCallsCount = 0;
        let skillCallsCount = 0;
        let modelCallsCount = 0;
        let extraSubagentSteps = 0;

        for (const st of turnSteps) {
          if (st.stepType === 'MODEL_CALL') {
            modelCallsCount++;
          } else if (st.stepType === 'TOOL_EXECUTION' && st.toolName) {
            toolCallsCount++;
            toolsUsed[st.toolName] = (toolsUsed[st.toolName] || 0) + 1;
            if (st.isSubagent) {
              subagentCallsCount++;
              if (st.subagentSteps && st.subagentSteps.length > 0) {
                extraSubagentSteps += st.subagentSteps.length;
                for (const subStep of st.subagentSteps) {
                  if (subStep.stepType === 'MODEL_CALL') {
                    modelCallsCount++;
                  } else if (subStep.stepType === 'TOOL_EXECUTION' && subStep.toolName) {
                    toolCallsCount++;
                    toolsUsed[subStep.toolName] = (toolsUsed[subStep.toolName] || 0) + 1;
                  }
                }
              }
            }
            if (st.isSkill) skillCallsCount++;
          }
        }

        return {
          turnId: t.turn_id,
          sessionId: effectiveId,
          threadId: effectiveId, // compatibility alias
          turnIndex: Number(t.turn_index),
          turnType: t.turn_type,
          milestoneId: t.milestone_id || null,
          status: t.status,
          startedAt: Number(t.started_at),
          completedAt: t.completed_at ? Number(t.completed_at) : null,
          durationMs: Number(t.duration_ms),
          tokens: {
            prompt: Number(t.prompt_tokens),
            completion: Number(t.completion_tokens),
            total: Number(t.total_tokens),
          },
          stepCount: turnSteps.length + extraSubagentSteps,
          summary: t.summary || null,
          userPrompt: t.user_prompt || (Number(t.turn_index) === 0 ? sessionRow.prompt : undefined),
          metrics: {
            toolCallsCount,
            subagentCallsCount,
            skillCallsCount,
            modelCallsCount,
            toolsUsed,
          },
          steps: turnSteps,
        };
      });

      // Aggregate session tool summary (including tools called by subagents!)
      const toolSummaryRows = db.prepare(`
        SELECT tool_name,
               COUNT(*) as callCount,
               SUM(duration_ms) as totalDurationMs,
               AVG(duration_ms) as avgDurationMs,
               SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) as failedCount
        FROM steps
        WHERE (thread_id = ? OR thread_id = ? OR thread_id IN (SELECT thread_id FROM threads WHERE parent_thread_id = ? OR parent_thread_id = ?))
          AND step_type = 'TOOL_EXECUTION' AND tool_name IS NOT NULL
        GROUP BY tool_name
        ORDER BY callCount DESC
      `).all(rawSessionId, effectiveId, rawSessionId, effectiveId) as any[];

      const toolSummary = toolSummaryRows.map((r) => ({
        toolName: r.tool_name,
        callCount: Number(r.callCount),
        totalDurationMs: Number(r.totalDurationMs),
        avgDurationMs: Math.round(Number(r.avgDurationMs)),
        failedCount: Number(r.failedCount),
      }));

      const sumTurnsDuration = turns.reduce((acc, t) => acc + t.durationMs, 0);
      sessionItem.totalTurns = turns.length;
      sessionItem.totalSteps = stepRows.length + Array.from(childStepsMap.values()).reduce((acc, s) => acc + s.length, 0);
      sessionItem.durationMs = Math.max(Number(sessionRow.total_duration_ms || 0), sumTurnsDuration);

      return {
        session: sessionItem,
        thread: sessionItem, // backward compat
        parentSession,
        parentThread: parentSession ? {
          threadId: parentSession.sessionId,
          sessionId: parentSession.sessionId,
          prompt: parentSession.prompt,
          role: parentSession.role,
        } : undefined,
        turns,
        toolSummary,
        subagentsSummary,
      };
    } catch (err) {
      console.error(`[DashboardService] Error getting session detail for ${sessionId}:`, err);
      return null;
    } finally {
      db.close();
    }
  }

  public static getThreadDetail = (requestedDb?: string, threadId?: string) => DashboardService.getSessionDetail(requestedDb, threadId || '');

  /**
   * Updates session status (e.g. marking interrupted RUNNING sessions as SUSPENDED).
   */
  public static updateSessionStatus(requestedDb: string | undefined, sessionId: string, status: string): boolean {
    const dbPath = this.resolveDbPath(requestedDb);
    const db = this.openDb(dbPath);
    if (!db) return false;
    try {
      const mappedId = sessionId.startsWith('task_') ? sessionId.replace(/^task_/, 'session_') : (sessionId.startsWith('session_') ? sessionId.replace(/^session_/, 'task_') : sessionId);
      const stmt = db.prepare('UPDATE threads SET current_state = ?, updated_at = ? WHERE thread_id = ? OR session_id = ? OR thread_id = ? OR session_id = ?');
      stmt.run(status, Date.now(), sessionId, sessionId, mappedId, mappedId);
      return true;
    } catch (err) {
      console.error(`[DashboardService] Error updating status for ${sessionId}:`, err);
      return false;
    } finally {
      db.close();
    }
  }

  public static updateThreadStatus = (requestedDb: string | undefined, threadId: string, status: string) =>
    DashboardService.updateSessionStatus(requestedDb, threadId, status);

  /**
   * Deletes a single session and all associated data, turns, steps, events, and artifacts.
   * Descendants of any depth are collected via recursive CTE (no orphaned grandchildren),
   * and all deletes run in one transaction.
   */
  public static deleteSession(requestedDb: string | undefined, sessionId: string): boolean {
    const dbPath = this.resolveDbPath(requestedDb);
    const db = this.openDb(dbPath);
    if (!db) return false;
    try {
      const mappedId = sessionId.startsWith('task_')
        ? sessionId.replace(/^task_/, 'session_')
        : (sessionId.startsWith('session_') ? sessionId.replace(/^session_/, 'task_') : sessionId);

      const seedRows = db.prepare(`
        SELECT thread_id FROM threads
        WHERE thread_id = ? OR session_id = ? OR thread_id = ? OR session_id = ?
      `).all(sessionId, sessionId, mappedId, mappedId) as Array<{ thread_id: string }>;
      const seeds = Array.from(new Set([sessionId, mappedId, ...seedRows.map((r) => r.thread_id)]));

      db.exec('PRAGMA foreign_keys = OFF;');
      db.exec('BEGIN IMMEDIATE;');
      try {
        const placeholders = seeds.map(() => '?').join(',');
        // Recursive CTE: seeds + all descendants at any depth
        const doomed = db.prepare(`
          WITH RECURSIVE doomed(tid) AS (
            SELECT thread_id FROM threads WHERE thread_id IN (${placeholders})
            UNION
            SELECT t.thread_id FROM threads t JOIN doomed d ON t.parent_thread_id = d.tid
          )
          SELECT tid FROM doomed
        `).all(...seeds) as Array<{ tid: string }>;
        const ids = Array.from(new Set(doomed.map((r) => r.tid)));
        if (ids.length > 0) {
          const inList = ids.map(() => '?').join(',');
          const delTurns = db.prepare(`DELETE FROM turns WHERE thread_id IN (${inList})`);
          const delSteps = db.prepare(`DELETE FROM steps WHERE thread_id IN (${inList})`);
          const delEvents = db.prepare(`DELETE FROM task_events WHERE thread_id IN (${inList})`);
          const delBb = db.prepare(`DELETE FROM blackboard_entries WHERE thread_id IN (${inList})`);
          const delArt = db.prepare(`DELETE FROM artifacts WHERE thread_id IN (${inList})`);
          const delThreads = db.prepare(`DELETE FROM threads WHERE thread_id IN (${inList})`);
          delTurns.run(...ids);
          delSteps.run(...ids);
          delEvents.run(...ids);
          delBb.run(...ids);
          delArt.run(...ids);
          delThreads.run(...ids);
        }
        try {
          db.prepare('DELETE FROM acp_sessions WHERE session_id = ? OR session_id = ?').run(sessionId, mappedId);
        } catch {}
        db.exec('COMMIT;');
      } catch (inner: any) {
        try {
          db.exec('ROLLBACK;');
        } catch {}
        throw inner;
      } finally {
        try {
          db.exec('PRAGMA foreign_keys = ON;');
        } catch {}
      }
      return true;
    } catch (err) {
      console.error(`[DashboardService] Error deleting session ${sessionId}:`, err);
      return false;
    } finally {
      db.close();
    }
  }

  public static deleteThread = (requestedDb: string | undefined, threadId: string) =>
    DashboardService.deleteSession(requestedDb, threadId);

  /**
   * Clears all session, turn, and step data from a database (resets to a clean slate).
   */
  public static clearDatabaseHistory(requestedDb?: string): boolean {
    const dbPath = this.resolveDbPath(requestedDb);
    const db = this.openDb(dbPath);
    if (!db) return false;
    try {
      db.exec('PRAGMA foreign_keys = OFF;');
      db.exec('BEGIN IMMEDIATE;');
      try {
        db.exec('DELETE FROM turns;');
        db.exec('DELETE FROM steps;');
        db.exec('DELETE FROM task_events;');
        db.exec('DELETE FROM blackboard_entries;');
        db.exec('DELETE FROM artifacts;');
        db.exec('DELETE FROM threads;');
        try {
          db.exec('DELETE FROM acp_sessions;');
        } catch {}
        db.exec('COMMIT;');
      } catch (inner: any) {
        try {
          db.exec('ROLLBACK;');
        } catch {}
        throw inner;
      } finally {
        try {
          db.exec('PRAGMA foreign_keys = ON;');
        } catch {}
      }
      // Best-effort space reclaim without blocking writers; failures are non-fatal
      try {
        db.exec('PRAGMA incremental_vacuum;');
      } catch {}
      return true;
    } catch (err) {
      console.error(`[DashboardService] Error clearing history for ${dbPath}:`, err);
      return false;
    } finally {
      db.close();
    }
  }

  /**
   * Exports full telemetry data of a database as JSON.
   */
  public static exportFullDatabaseJson(requestedDb?: string): any {
    const details: any[] = [];
    let firstPass = true;
    const chunks: string[] = [];
    this.streamDatabaseExport(
      requestedDb,
      (c) => chunks.push(c),
      (detail) => {
        if (firstPass) details.push(detail);
      },
      {
        onPassEnd: () => {
          firstPass = false;
        },
      }
    );
    return {
      exportVersion: '1.0',
      exportedAt: new Date().toISOString(),
      summary: this.getDashboardSummary(requestedDb),
      sessions: details,
      threads: details,
    };
  }

  /**
   * Streaming export: writes JSON incrementally so only one session detail
   * is resident at a time (no N+1 connection storm in memory, no 2x string).
   * The optional onDetail hook receives each detail for non-streaming callers.
   */
  public static streamDatabaseExport(
    requestedDb: string | undefined,
    write: (chunk: string) => void,
    onDetail?: (detail: any) => void,
    options: { limit?: number; onPassEnd?: () => void } = {}
  ): void {
    const limit = Math.min(Math.max(options.limit ?? 500, 1), 5000);
    const summary = this.getDashboardSummary(requestedDb);
    const sessions = this.getSessionList(requestedDb, { limit });
    const E = (v: any) => JSON.stringify(v);
    const writeDetails = () => {
      let first = true;
      const emitDetail = (id: string) => {
        const detail = this.getSessionDetail(requestedDb, id);
        if (!detail) return;
        if (!first) write(',');
        first = false;
        write(E(detail));
        onDetail?.(detail);
      };
      for (const root of sessions) {
        emitDetail(root.sessionId);
        for (const child of root.children) emitDetail(child.sessionId);
      }
      options.onPassEnd?.();
    };
    write(`{"exportVersion":"1.0","exportedAt":${E(new Date().toISOString())},"summary":${E(summary)},"sessions":[`);
    writeDetails();
    // `threads` is a backwards-compat alias of `sessions`; re-iterate (2x reads, O(1) memory)
    write(`],"threads":[`);
    writeDetails();
    write(`]}`);
  }

  // In-flight resume guard: same session can't resume twice concurrently
  private static readonly resumeInflight = new Map<string, Promise<any>>();
  private static readonly RESUME_TIMEOUT_MS = 120000;

  /**
   * Resumes a session (either with a follow-up prompt or continuing from checkpoint).
   */
  public static async resumeSession(
    requestedDb: string | undefined,
    sessionId: string,
    options: { prompt?: string; mode?: 'continue' | 'checkpoint'; autoDiscoverProvider?: boolean } = {}
  ): Promise<{ success: boolean; sessionId: string; status?: string; message?: string; metrics?: any }> {
    const dbPath = this.resolveDbPath(requestedDb);
    if (!fs.existsSync(dbPath)) {
      return { success: false, sessionId, message: `Database not found: ${dbPath}` };
    }

    const targetSessionId = sessionId.startsWith('task_') ? sessionId.replace(/^task_/, 'session_') : sessionId;
    const inflightKey = `${dbPath}:${targetSessionId}`;
    const existing = this.resumeInflight.get(inflightKey);
    if (existing) {
      return {
        success: false,
        sessionId: targetSessionId,
        message: 'A resume is already in flight for this session — wait for it to finish',
      };
    }

    const run = this.resumeSessionInner(dbPath, targetSessionId, sessionId, options);
    this.resumeInflight.set(inflightKey, run);
    try {
      return await run;
    } finally {
      if (this.resumeInflight.get(inflightKey) === run) {
        this.resumeInflight.delete(inflightKey);
      }
    }
  }

  private static async resumeSessionInner(
    dbPath: string,
    targetSessionId: string,
    sessionId: string,
    options: { prompt?: string; mode?: 'continue' | 'checkpoint'; autoDiscoverProvider?: boolean }
  ): Promise<{ success: boolean; sessionId: string; status?: string; message?: string; metrics?: any }> {
    const withTimeout = async <T>(p: Promise<T>): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          p,
          new Promise<T>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Resume timed out after ${this.RESUME_TIMEOUT_MS}ms`)),
              this.RESUME_TIMEOUT_MS
            );
            (timer as any)?.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    try {
      const { createAgentRuntime } = await import('../index.js');
      const { MemoryTransport } = await import('../client/memory-transport.js');
      const autoDiscover = options.autoDiscoverProvider !== undefined
        ? options.autoDiscoverProvider
        : process.env.NODE_ENV !== 'test';

      const runtime = createAgentRuntime({
        dbPath,
        transport: new MemoryTransport(),
        autoDiscoverProvider: autoDiscover,
        autoScanSkills: false,
        autoLoadMcp: false,
      });

      try {
        const promptText = (options.prompt || '').trim();

        if (options.mode === 'checkpoint' && !promptText) {
          // Checkpoint mode: resume existing task DAG
          let thread = runtime.activeThreads.get(targetSessionId);
          if (!thread) {
            await runtime.dispatcher.callMethod('session/load', { sessionId: targetSessionId });
            thread = runtime.activeThreads.get(targetSessionId);
          }
          if (!thread) {
            return { success: false, sessionId: targetSessionId, message: `Could not load session context for ${targetSessionId}` };
          }
          const report = await withTimeout(runtime.runner.resumeTask(thread));
          return { success: true, sessionId: targetSessionId, status: report.status, message: 'Resumed from checkpoint', metrics: report };
        } else {
          // Continue dialogue mode: send follow-up prompt to session
          const promptToSend = promptText || '请从之前中断的地方继续推进并汇报最新进展。';
          const promptRes = await withTimeout(runtime.dispatcher.callMethod<any, any>('session/prompt', {
            sessionId: targetSessionId,
            prompt: promptToSend,
          }));
          return {
            success: promptRes.status === 'completed' || promptRes.status === 'blocked',
            sessionId: targetSessionId,
            status: promptRes.status,
            message: promptRes.summary || 'Prompt executed',
            metrics: promptRes.metrics,
          };
        }
      } finally {
        runtime.close();
      }
    } catch (err: any) {
      console.error(`[DashboardService] Error resuming session ${sessionId}:`, err);
      return { success: false, sessionId, message: err.message || String(err) };
    }
  }
}
