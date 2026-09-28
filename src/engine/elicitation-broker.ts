import { randomUUID } from 'node:crypto';

export interface PendingElicitation {
  id: string;
  threadId: string;
  turnId?: string;
  question: string;
  options?: string[];
  createdAt: number;
}

export interface ElicitationAnswer {
  answer?: string;
  action: string;
}

/**
 * Process-wide broker for agent `question` elicitations.
 *
 * The ACP path (`dispatcher.requestClient('elicitation/create')`) only works
 * when a live client is attached. In headless flows (dashboard resume, evals)
 * there is no one to answer — previously the request hung until timeout and
 * the model got an opaque transport error. The broker lets any UI (dashboard
 * pending-questions panel, TUI, CLI watchers) answer asynchronously:
 *
 * - `createElicitationBridge` races dispatcher-vs-broker and takes whichever
 *   answers first, cancelling the other side.
 * - Dashboard exposes GET/POST /api/dashboard/elicitations/* for the waiters.
 */
export class ElicitationBroker {
  private readonly pending = new Map<
    string,
    {
      params: PendingElicitation;
      resolve: (answer: ElicitationAnswer) => void;
      timer?: NodeJS.Timeout;
    }
  >();

  private timeoutMs(): number {
    const raw = Number(process.env.MYAGENT_ELICITATION_TIMEOUT_MS);
    if (Number.isFinite(raw) && raw > 0) {
      return Math.min(Math.floor(raw), 3600000);
    }
    return 600000;
  }

  /**
   * Register a question and wait for an out-of-band answer.
   * Resolves `{ answer, action }`; rejects on timeout or explicit cancel.
   */
  public request(
    threadId: string,
    turnId: string | undefined,
    question: string,
    options?: string[]
  ): { id: string; promise: Promise<ElicitationAnswer> } {
    const id = `elicit_${randomUUID().slice(0, 8)}`;
    const params: PendingElicitation = {
      id,
      threadId,
      turnId,
      question: question.slice(0, 2000),
      options: options?.slice(0, 20),
      createdAt: Date.now(),
    };
    let timer: NodeJS.Timeout | undefined;
    const promise = new Promise<ElicitationAnswer>((resolve, reject) => {
      timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Elicitation '${id}' timed out waiting for user answer`));
      }, this.timeoutMs());
      (timer as any)?.unref?.();
      this.pending.set(id, { params, resolve, timer });
      // Bound memory under pathological question loops
      if (this.pending.size > 200) {
        const oldest = this.pending.keys().next().value;
        if (oldest !== undefined && oldest !== id) {
          const victim = this.pending.get(oldest);
          if (victim) {
            if (victim.timer) clearTimeout(victim.timer);
            this.pending.delete(oldest);
          }
        }
      }
    });
    // Swallow unobserved rejections; callers race and may abandon this side
    promise.catch(() => {});
    return { id, promise };
  }

  /** Answer a pending elicitation. Returns false when unknown/already settled. */
  public answer(id: string, answer: string | undefined, action: string): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    try {
      entry.resolve({ answer, action: action || 'accept' });
    } catch {}
    return true;
  }

  /** Remove a pending entry (e.g. the dispatcher side already answered). */
  public cancel(id: string): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    return true;
  }

  public listPending(): PendingElicitation[] {
    return Array.from(this.pending.values()).map((e) => e.params);
  }

  public clear(): void {
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.pending.clear();
  }
}

/** Process-wide singleton: runtimes and dashboard share it in-process. */
export const elicitationBroker = new ElicitationBroker();
