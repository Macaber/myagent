/**
 * Centralized runtime configuration.
 *
 * All tuning knobs previously scattered as inline `Number(process.env.X)` are
 * parsed here with validation and clamping. Values are read fresh on every
 * call (no blind caching) so tests and runtime reconfiguration keep working.
 *
 * Precedence everywhere: explicit code option > environment > built-in default.
 */

export interface AgentConfig {
  maxStepsPerTurn: number;
  maxModelIterations: number;
  maxContextChars: number;
  maxParallelMilestones: number;
  maxToolConcurrency: number;
  toolTimeoutMs: number;
}

function num(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (raw === undefined || raw === '') return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(Math.max(Math.floor(v), min), max);
}

export function getAgentConfig(): AgentConfig {
  return {
    maxStepsPerTurn: num(process.env.MAX_STEPS_PER_TURN, 60, 1, 500),
    maxModelIterations: num(process.env.MAX_MODEL_ITERATIONS, 12, 1, 100),
    maxContextChars: num(process.env.MAX_CONTEXT_CHARACTERS, 48000, 1000, 1000000),
    maxParallelMilestones: num(process.env.MAX_PARALLEL_MILESTONES, 3, 1, 8),
    maxToolConcurrency: num(process.env.MAX_TOOL_CONCURRENCY, 8, 1, 32),
    toolTimeoutMs: num(process.env.MAX_TOOL_TIMEOUT_MS, 120000, 5000, 600000),
  };
}
