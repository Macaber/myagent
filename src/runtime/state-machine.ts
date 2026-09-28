export type TaskState =
  | 'PENDING'
  | 'PLANNING'
  | 'RUNNING'
  | 'SUSPENDED_APPROVAL'
  | 'SUSPENDED_INPUT'
  | 'PAUSED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

/**
 * Retry semantics (deliberate, do not "tighten" without updating callers):
 *
 * - Terminal states (COMPLETED/FAILED/CANCELLED) may re-enter
 *   PLANNING/RUNNING/PENDING **only via an explicit retry**: `setPrompt()`
 *   resets to PENDING for new work, and `resumeTask()` re-runs FAILED plans
 *   after resetting the failed node. `BreakpointResumer` refuses to resume an
 *   already-completed plan.
 * - Re-running a COMPLETED thread with an unchanged completed plan is an
 *   idempotent no-op (loop exits immediately, `complete()` re-reports).
 * - `RUNNING -> RUNNING` self-transition covers multi-milestone batches.
 * - Use `isTerminalState()` to test terminality; `canRetryFrom()` to test
 *   whether a state is a legal retry source.
 */
export function isTerminalState(state: TaskState): boolean {
  return state === 'COMPLETED' || state === 'FAILED' || state === 'CANCELLED';
}

export function canRetryFrom(state: TaskState): boolean {
  return isTerminalState(state) || state === 'SUSPENDED_INPUT' || state === 'SUSPENDED_APPROVAL' || state === 'PAUSED';
}

const VALID_TRANSITIONS: Record<TaskState, TaskState[]> = {
  PENDING: ['PLANNING', 'RUNNING', 'CANCELLED', 'FAILED'],
  PLANNING: ['RUNNING', 'FAILED', 'CANCELLED', 'SUSPENDED_INPUT'],
  RUNNING: [
    'RUNNING', // self-transition allowed during multi-turn milestone transitions
    'SUSPENDED_APPROVAL',
    'SUSPENDED_INPUT',
    'PAUSED',
    'COMPLETED',
    'FAILED',
    'CANCELLED',
  ],
  SUSPENDED_APPROVAL: ['RUNNING', 'FAILED', 'CANCELLED'],
  SUSPENDED_INPUT: ['RUNNING', 'FAILED', 'CANCELLED'],
  PAUSED: ['RUNNING', 'CANCELLED', 'PLANNING'],
  COMPLETED: ['PLANNING', 'RUNNING', 'PENDING'],
  FAILED: ['PLANNING', 'RUNNING', 'PENDING'], // allowed when user triggers retry or new prompt
  CANCELLED: ['PLANNING', 'RUNNING', 'PENDING'],
};

export class TaskStateMachine {
  private currentState: TaskState;

  constructor(initialState: TaskState = 'PENDING') {
    this.currentState = initialState;
  }

  public getState(): TaskState {
    return this.currentState;
  }

  public canTransitionTo(target: TaskState): boolean {
    const allowed = VALID_TRANSITIONS[this.currentState] || [];
    return allowed.includes(target);
  }

  public transitionTo(target: TaskState): void {
    if (!this.canTransitionTo(target)) {
      const allowed = VALID_TRANSITIONS[this.currentState] || [];
      throw new Error(
        `Invalid state transition from '${this.currentState}' to '${target}' (allowed: ${allowed.join(', ') || 'none'})`
      );
    }
    this.currentState = target;
  }
}
