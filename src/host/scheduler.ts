/**
 * Queue state machine and 15-second scheduler.
 *
 * The state transitions here are pure and unit tested; the dispatcher that
 * actually wakes a session is injected, so the machine does not depend on
 * Harness APIs. One tick selects the waiting tasks whose window is open, at
 * most one per session, in submission order.
 */

import type { PersistedState, QueuedTask, TaskStatus, TimeWindowExecutor } from '../shared/types.ts';
import { canDispatchNow, getNextWindowStart, windowBounds } from '../shared/timewindow.ts';

export const DEFAULT_TICK_INTERVAL_MS = 15_000;

/** Dispatch failures a task may accumulate before it is marked failed. */
export const MAX_DISPATCH_FAILURES = 3;

/** Tasks that may be started by a tick. */
export function isWaitingTask(task: QueuedTask): boolean {
  return task.status === 'QUEUED_WAITING' || task.status === 'PAUSED_OUT_OF_WINDOW';
}

/** Tasks that occupy a session. */
export function isActiveTask(task: QueuedTask): boolean {
  return task.status === 'RUNNING' || isWaitingTask(task);
}

/** Stable ordering: priority first, then submission time, sequence, and id. */
export function compareTasks(left: QueuedTask, right: QueuedTask): number {
  const leftPriority = left.priority ?? 0;
  const rightPriority = right.priority ?? 0;
  if (leftPriority !== rightPriority) return rightPriority - leftPriority;
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
  const leftSeq = left.seq ?? 0;
  const rightSeq = right.seq ?? 0;
  if (leftSeq !== rightSeq) return leftSeq - rightSeq;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function sortTasks(tasks: readonly QueuedTask[]): QueuedTask[] {
  return [...tasks].sort(compareTasks);
}

export interface SelectionContext {
  now: number;
  executors: readonly TimeWindowExecutor[];
  /** True when the session is currently executing something else. */
  isSessionBusy?: (sessionId: string) => boolean;
  /** Restrict the pass to one session (used after a checkpoint pause). */
  onlySessionId?: string;
  /** Never select more than this many tasks in one tick. */
  limit?: number;
}

/** Result of one scheduling decision. */
export interface DispatchDecision {
  task: QueuedTask;
  /** True when the task is being resumed after a checkpoint pause. */
  resumed: boolean;
}

/**
 * Pick the tasks a tick should dispatch.
 *
 * Rules: only waiting tasks; the executor must be enabled and its window open;
 * a session already running a task gets nothing; one task per session per tick;
 * submission order otherwise.
 */
export function selectDispatchable(
  tasks: readonly QueuedTask[],
  context: SelectionContext,
): DispatchDecision[] {
  const executors = new Map(context.executors.map((executor) => [executor.id, executor]));
  const decisions: DispatchDecision[] = [];
  const busySessions = new Set<string>();
  const limit = context.limit ?? Number.POSITIVE_INFINITY;

  for (const task of sortTasks(tasks)) {
    if (decisions.length >= limit) break;
    if (context.onlySessionId && task.sessionId !== context.onlySessionId) continue;
    if (task.status === 'RUNNING') {
      busySessions.add(task.sessionId);
      continue;
    }
    if (!isWaitingTask(task)) continue;
    if (busySessions.has(task.sessionId)) continue;
    if (context.isSessionBusy?.(task.sessionId)) continue;

    const executor = executors.get(task.executorId);
    if (!executor) continue;
    const bounds = windowBounds(executor);
    if (!bounds) continue;
    if (!canDispatchNow(context.now, executor, { policy: task.overflowPolicy })) continue;

    decisions.push({ task, resumed: task.status === 'PAUSED_OUT_OF_WINDOW' });
    busySessions.add(task.sessionId);
  }
  return decisions;
}

/** When the next waiting task becomes dispatchable, or null when none waits. */
export function nextDispatchAt(
  tasks: readonly QueuedTask[],
  executors: readonly TimeWindowExecutor[],
  now: number,
): number | null {
  const byId = new Map(executors.map((executor) => [executor.id, executor]));
  let earliest: number | null = null;
  for (const task of tasks) {
    if (!isWaitingTask(task)) continue;
    const executor = byId.get(task.executorId);
    if (!executor || !executor.enabled) continue;
    const bounds = windowBounds(executor);
    if (!bounds) continue;
    const candidate = canDispatchNow(now, executor, { policy: task.overflowPolicy })
      ? now
      : getNextWindowStart(now, bounds.startMin, bounds.endMin, executor.timezone);
    if (earliest === null || candidate < earliest) earliest = candidate;
  }
  return earliest;
}

/* ------------------------------------------------------------------ *
 * Transition helpers                                                 *
 * ------------------------------------------------------------------ */

export function markDispatched(task: QueuedTask, now: number): QueuedTask {
  // Work that already reached a model step resumes; work parked before its
  // first step replays the original prompt. `startedWork` survives restarts,
  // so recovery never duplicates a prompt that already ran.
  task.dispatchMode = task.startedWork === true ? 'resume' : 'initial';
  task.status = 'RUNNING';
  task.startedAt = task.startedAt ?? now;
  task.windowOpenedAt = now;
  delete task.pausedAt;
  delete task.lastError;
  return task;
}

export function markPaused(task: QueuedTask, now: number): QueuedTask {
  task.status = 'PAUSED_OUT_OF_WINDOW';
  task.pausedAt = now;
  // A manual "run now" exemption ends when the task settles or parks again.
  delete task.windowBypass;
  return task;
}

export function markCompleted(task: QueuedTask, now: number): QueuedTask {
  task.status = 'COMPLETED';
  task.completedAt = now;
  delete task.lastError;
  delete task.windowBypass;
  return task;
}

export function markFailed(task: QueuedTask, now: number, message: string): QueuedTask {
  task.status = 'FAILED';
  task.completedAt = now;
  task.lastError = message;
  delete task.windowBypass;
  return task;
}

export function markCancelled(task: QueuedTask, now: number): QueuedTask {
  task.status = 'CANCELLED';
  task.completedAt = now;
  delete task.windowBypass;
  return task;
}

/** Put a task back in the queue (manual retry, or after a restart). */
export function requeue(task: QueuedTask, now: number, reason?: string): QueuedTask {
  task.status = 'QUEUED_WAITING';
  delete task.startedAt;
  delete task.windowOpenedAt;
  delete task.pausedAt;
  delete task.completedAt;
  delete task.dispatchMode;
  delete task.windowBypass;
  if (reason) task.lastError = reason;
  return task;
}

/**
 * Restart recovery (§4.3.4): a `RUNNING` row cannot still be running, because
 * the process that owned it is gone.
 *
 * - inside the window, or policy `continue`: back to the front of the queue so
 *   the next tick re-dispatches it;
 * - outside the window under policy `pause`: parked until the window reopens.
 */
export function recoverAfterRestart(
  state: PersistedState,
  now: number,
  options: { requeueRunning?: boolean } = {},
): { requeued: QueuedTask[]; paused: QueuedTask[] } {
  const requeued: QueuedTask[] = [];
  const paused: QueuedTask[] = [];
  const requeueRunning = options.requeueRunning !== false;
  const byId = new Map(state.executors.map((executor) => [executor.id, executor]));

  for (const task of state.tasks) {
    if (task.status !== 'RUNNING') continue;
    const executor = byId.get(task.executorId);
    const open = executor ? canDispatchNow(now, executor, { policy: task.overflowPolicy }) : false;
    if (!requeueRunning) {
      markFailed(task, now, 'interrupted by a Host restart');
      continue;
    }
    if (open || task.overflowPolicy === 'continue') {
      requeue(task, now, 'resumed after a Host restart');
      // Interrupted work jumps the queue but keeps its original submission time.
      task.priority = 1;
      requeued.push(task);
    } else {
      markPaused(task, now);
      task.lastError = 'paused after a Host restart: window closed';
      paused.push(task);
    }
  }
  return { requeued, paused };
}

/** Counts for the badge in the composer. */
export function countByStatus(tasks: readonly QueuedTask[]): Record<'queued' | 'paused' | 'running' | 'total', number> {
  let queued = 0;
  let paused = 0;
  let running = 0;
  for (const task of tasks) {
    if (task.status === 'QUEUED_WAITING') queued += 1;
    else if (task.status === 'PAUSED_OUT_OF_WINDOW') paused += 1;
    else if (task.status === 'RUNNING') running += 1;
  }
  return { queued, paused, running, total: queued + paused + running };
}

export interface SchedulerDispatcher {
  /** Start a chat task; resolves when the prompt was handed to the session. */
  dispatchChat(task: QueuedTask): Promise<void>;
  /** Start or resume a goal task. */
  dispatchGoal(task: QueuedTask): Promise<void>;
}

export interface SchedulerDeps {
  getState(): PersistedState;
  /** Run one serialized mutation against the state. */
  update(mutator: (state: PersistedState) => boolean | void): Promise<void>;
  dispatcher: SchedulerDispatcher;
  isSessionBusy?(sessionId: string): boolean;
  now?: () => number;
  intervalMs?: number;
  /** Injectable timer so tests do not sleep. */
  setInterval?: (callback: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  logger?: { warn(message: string, error?: unknown): void; info?(message: string): void };
}

/**
 * Polls the queue every 15 seconds and dispatches whatever the windows allow.
 * A tick never overlaps another tick.
 */
export class Scheduler {
  #deps: SchedulerDeps;
  #timer: unknown = null;
  #running = false;
  #lastTickAt: number | undefined;
  #lastError: string | undefined;
  #now: () => number;

  constructor(deps: SchedulerDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
  }

  get lastTickAt(): number | undefined {
    return this.#lastTickAt;
  }

  get lastError(): string | undefined {
    return this.#lastError;
  }

  start(): void {
    if (this.#timer !== null) return;
    const setIntervalFn = this.#deps.setInterval ?? ((callback, ms) => globalThis.setInterval(callback, ms));
    this.#timer = setIntervalFn(() => {
      void this.tick().catch((error: unknown) => {
        this.#lastError = error instanceof Error ? error.message : String(error);
        this.#deps.logger?.warn('timewindow-runner: scheduler tick failed', error);
      });
    }, this.#deps.intervalMs ?? DEFAULT_TICK_INTERVAL_MS);
    // A tick every 15s alone would delay a window opening by up to 15s; the
    // service additionally schedules a one-shot timer for the exact boundary.
    void this.tick().catch((error: unknown) => {
      this.#lastError = error instanceof Error ? error.message : String(error);
      this.#deps.logger?.warn('timewindow-runner: first scheduler tick failed', error);
    });
  }

  stop(): void {
    if (this.#timer === null) return;
    const clearIntervalFn = this.#deps.clearInterval ?? ((handle: unknown) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>));
    clearIntervalFn(this.#timer);
    this.#timer = null;
  }

  /** Run one scheduling pass; concurrent calls return immediately. */
  async tick(): Promise<number> {
    if (this.#running) return 0;
    this.#running = true;
    const now = this.#now();
    try {
      const decisions = selectDispatchable(this.#deps.getState().tasks, {
        now,
        executors: this.#deps.getState().executors,
        ...(this.#deps.isSessionBusy ? { isSessionBusy: this.#deps.isSessionBusy } : {}),
      });
      let dispatched = 0;
      for (const decision of decisions) {
        const { task } = decision;
        // Claim the task before dispatching so a concurrent tick cannot double-run it.
        let claimed = false;
        await this.#deps.update((state) => {
          const live = state.tasks.find((entry) => entry.id === task.id);
          if (!live || !isWaitingTask(live)) return false;
          markDispatched(live, now);
          claimed = true;
          return true;
        });
        if (!claimed) continue;
        dispatched += 1;
        try {
          if (task.kind === 'goal') await this.#deps.dispatcher.dispatchGoal(task);
          else await this.#deps.dispatcher.dispatchChat(task);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.#lastError = message;
          this.#deps.logger?.warn(`timewindow-runner: dispatch of ${task.id} failed`, error);
          await this.#deps.update((state) => {
            const live = state.tasks.find((entry) => entry.id === task.id);
            if (!live || live.status !== 'RUNNING') return false;
            live.attempts = (live.attempts ?? 0) + 1;
            if (live.attempts >= MAX_DISPATCH_FAILURES) {
              markFailed(live, this.#now(), message);
            } else {
              markPaused(live, this.#now());
              live.lastError = message;
            }
            return true;
          });
          continue;
        }
        // A successful dispatch clears the consecutive-failure budget; a
        // bookkeeping failure must not turn into a dispatch failure.
        try {
          await this.#deps.update((state) => {
            const live = state.tasks.find((entry) => entry.id === task.id);
            if (!live || live.attempts === undefined || live.attempts === 0) return false;
            live.attempts = 0;
            return true;
          });
        } catch (error) {
          this.#deps.logger?.warn('timewindow-runner: could not clear the dispatch-failure budget', error);
        }
      }
      this.#lastTickAt = now;
      return dispatched;
    } finally {
      this.#running = false;
    }
  }
}

/** Statuses a manual "run now" may start from. */
export const MANUAL_RUNNABLE: readonly TaskStatus[] = ['QUEUED_WAITING', 'PAUSED_OUT_OF_WINDOW', 'FAILED'];