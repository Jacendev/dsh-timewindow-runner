/**
 * Queue state machine and 15-second scheduler.
 *
 * The state transitions here are pure and unit tested; the dispatcher that
 * actually wakes a session is injected, so the machine does not depend on
 * Harness APIs. One tick selects the waiting tasks whose window is open, at
 * most one per session, in submission order.
 */
import { canDispatchNow, getNextWindowStart, windowBounds } from "../shared/timewindow.js";
export const DEFAULT_TICK_INTERVAL_MS = 15_000;
/** Dispatch failures a task may accumulate before it is marked failed. */
export const MAX_DISPATCH_FAILURES = 3;
/** Upper bound for one dispatch attempt; a hung dispatcher must not wedge the queue. */
export const DEFAULT_DISPATCH_TIMEOUT_MS = 30_000;
/**
 * Upper bound for the one-shot boundary timer. A date range can open months
 * away — far past Node's `setTimeout` ceiling (~24.9 days), where the delay
 * would overflow to 1ms and spin. The periodic tick re-aims the timer on
 * every pass, so a clamped timer still lands exactly on the boundary when
 * the opening comes within range.
 */
export const MAX_BOUNDARY_DELAY_MS = 15 * 60_000;
/**
 * Race a dispatch against a timeout. On timeout the attempt counts as a
 * dispatch failure (the caller parks/fails the task through the usual budget);
 * a late-settling dispatch is ignored — note it may still deliver its message,
 * so this bounds liveness, not exactly-once delivery.
 */
export function withDispatchTimeout(run, timeoutMs, label) {
    const operation = run();
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
        return operation;
    let timer;
    const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
    });
    return Promise.race([operation, timeout]).finally(() => {
        if (timer !== undefined)
            clearTimeout(timer);
    });
}
/** Tasks that may be started by a tick. */
export function isWaitingTask(task) {
    return task.status === 'QUEUED_WAITING' || task.status === 'PAUSED_OUT_OF_WINDOW';
}
/** Tasks that occupy a session. */
export function isActiveTask(task) {
    return task.status === 'RUNNING' || isWaitingTask(task);
}
/** Stable ordering: priority first, then submission time, sequence, and id. */
export function compareTasks(left, right) {
    const leftPriority = left.priority ?? 0;
    const rightPriority = right.priority ?? 0;
    if (leftPriority !== rightPriority)
        return rightPriority - leftPriority;
    if (left.createdAt !== right.createdAt)
        return left.createdAt - right.createdAt;
    const leftSeq = left.seq ?? 0;
    const rightSeq = right.seq ?? 0;
    if (leftSeq !== rightSeq)
        return leftSeq - rightSeq;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}
export function sortTasks(tasks) {
    return [...tasks].sort(compareTasks);
}
/**
 * Pick the tasks a tick should dispatch.
 *
 * Rules: only waiting tasks; the executor must be enabled and its window open;
 * a session already running a task gets nothing; one task per session per tick;
 * submission order otherwise.
 */
export function selectDispatchable(tasks, context) {
    const executors = new Map(context.executors.map((executor) => [executor.id, executor]));
    const decisions = [];
    const busySessions = new Set();
    const limit = context.limit ?? Number.POSITIVE_INFINITY;
    for (const task of sortTasks(tasks)) {
        if (decisions.length >= limit)
            break;
        if (context.onlySessionId && task.sessionId !== context.onlySessionId)
            continue;
        if (task.status === 'RUNNING') {
            busySessions.add(task.sessionId);
            continue;
        }
        if (!isWaitingTask(task))
            continue;
        if (busySessions.has(task.sessionId))
            continue;
        if (context.isSessionBusy?.(task.sessionId))
            continue;
        const executor = executors.get(task.executorId);
        if (!executor)
            continue;
        const bounds = windowBounds(executor);
        if (!bounds)
            continue;
        if (!canDispatchNow(context.now, executor, { policy: task.overflowPolicy }))
            continue;
        decisions.push({ task, resumed: task.status === 'PAUSED_OUT_OF_WINDOW' });
        busySessions.add(task.sessionId);
    }
    return decisions;
}
/**
 * When the next waiting task becomes dispatchable, or null when none waits
 * or none ever opens again (its executor's date range has passed). Date-range
 * aware: an expired range yields no candidate instead of tomorrow's daily
 * opening, so the boundary timer is not aimed at a window that cannot open.
 */
export function nextDispatchAt(tasks, executors, now) {
    const byId = new Map(executors.map((executor) => [executor.id, executor]));
    let earliest = null;
    for (const task of tasks) {
        if (!isWaitingTask(task))
            continue;
        const executor = byId.get(task.executorId);
        if (!executor || !executor.enabled)
            continue;
        const bounds = windowBounds(executor);
        if (!bounds)
            continue;
        const candidate = canDispatchNow(now, executor, { policy: task.overflowPolicy })
            ? now
            : getNextWindowStart(now, bounds.startMin, bounds.endMin, executor.timezone, {
                dateStart: executor.dateStart,
                dateEnd: executor.dateEnd,
            });
        if (candidate === null)
            continue;
        if (earliest === null || candidate < earliest)
            earliest = candidate;
    }
    return earliest;
}
/* ------------------------------------------------------------------ *
 * Transition helpers                                                 *
 * ------------------------------------------------------------------ */
export function markDispatched(task, now) {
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
export function markPaused(task, now) {
    task.status = 'PAUSED_OUT_OF_WINDOW';
    task.pausedAt = now;
    // A manual "run now" exemption ends when the task settles or parks again.
    delete task.windowBypass;
    return task;
}
export function markCompleted(task, now) {
    task.status = 'COMPLETED';
    task.completedAt = now;
    delete task.lastError;
    delete task.windowBypass;
    return task;
}
export function markFailed(task, now, message) {
    task.status = 'FAILED';
    task.completedAt = now;
    task.lastError = message;
    delete task.windowBypass;
    return task;
}
export function markCancelled(task, now) {
    task.status = 'CANCELLED';
    task.completedAt = now;
    delete task.windowBypass;
    return task;
}
/**
 * Shared consecutive-failure bookkeeping for a failed dispatch: park the task
 * with the error, or fail it once the budget is exhausted. Used by both the
 * scheduler tick and the controller's manual dispatch so the rules cannot drift.
 */
export function recordDispatchFailure(tasks, taskId, now, message) {
    const live = tasks.find((entry) => entry.id === taskId);
    if (!live || live.status !== 'RUNNING')
        return false;
    live.attempts = (live.attempts ?? 0) + 1;
    if (live.attempts >= MAX_DISPATCH_FAILURES) {
        markFailed(live, now, message);
    }
    else {
        markPaused(live, now);
        live.lastError = message;
    }
    return true;
}
/** Reset the consecutive-failure budget after a successful dispatch. */
export function clearDispatchAttempts(tasks, taskId) {
    const live = tasks.find((entry) => entry.id === taskId);
    if (!live || live.attempts === undefined || live.attempts === 0)
        return false;
    live.attempts = 0;
    return true;
}
/** Put a task back in the queue (manual retry, or after a restart). */
export function requeue(task, now, reason) {
    task.status = 'QUEUED_WAITING';
    delete task.startedAt;
    delete task.windowOpenedAt;
    delete task.pausedAt;
    delete task.completedAt;
    delete task.dispatchMode;
    delete task.windowBypass;
    if (reason)
        task.lastError = reason;
    return task;
}
/**
 * Restart recovery (§4.3.4): a `RUNNING` row cannot still be running, because
 * the process that owned it is gone.
 *
 * - inside the window (date range included), or policy `continue`: back to
 *   the front of the queue so the next tick re-dispatches it;
 * - outside the window under policy `pause`: parked until the window reopens
 *   — forever when the executor's date range has passed, until a human
 *   intervenes (run now, extend the range, or switch executor).
 */
export function recoverAfterRestart(state, now, options = {}) {
    const requeued = [];
    const paused = [];
    const failed = [];
    const requeueRunning = options.requeueRunning !== false;
    const byId = new Map(state.executors.map((executor) => [executor.id, executor]));
    for (const task of state.tasks) {
        if (task.status !== 'RUNNING')
            continue;
        const executor = byId.get(task.executorId);
        const open = executor ? canDispatchNow(now, executor, { policy: task.overflowPolicy }) : false;
        if (!requeueRunning) {
            markFailed(task, now, 'interrupted by a Host restart');
            failed.push(task);
            continue;
        }
        if (open || task.overflowPolicy === 'continue') {
            requeue(task, now, 'resumed after a Host restart');
            // Interrupted work jumps the queue but keeps its original submission time.
            task.priority = 1;
            requeued.push(task);
        }
        else {
            markPaused(task, now);
            task.lastError = 'paused after a Host restart: window closed';
            paused.push(task);
        }
    }
    return { requeued, paused, failed };
}
/** Counts for the badge in the composer. */
export function countByStatus(tasks) {
    let queued = 0;
    let paused = 0;
    let running = 0;
    for (const task of tasks) {
        if (task.status === 'QUEUED_WAITING')
            queued += 1;
        else if (task.status === 'PAUSED_OUT_OF_WINDOW')
            paused += 1;
        else if (task.status === 'RUNNING')
            running += 1;
    }
    return { queued, paused, running, total: queued + paused + running };
}
/**
 * Polls the queue every 15 seconds and dispatches whatever the windows allow.
 * A tick never overlaps another tick.
 */
export class Scheduler {
    #deps;
    #timer = null;
    #boundaryTimer = null;
    #started = false;
    #running = false;
    #inflight = null;
    #lastTickAt;
    #lastError;
    #now;
    constructor(deps) {
        this.#deps = deps;
        this.#now = deps.now ?? (() => Date.now());
    }
    get lastTickAt() {
        return this.#lastTickAt;
    }
    get lastError() {
        return this.#lastError;
    }
    start() {
        if (this.#timer !== null)
            return;
        this.#started = true;
        const setIntervalFn = this.#deps.setInterval ?? ((callback, ms) => globalThis.setInterval(callback, ms));
        this.#timer = setIntervalFn(() => {
            void this.#tickSafely('scheduler tick failed');
        }, this.#deps.intervalMs ?? DEFAULT_TICK_INTERVAL_MS);
        // A tick every 15s alone would delay a window opening by up to the poll
        // interval; each tick additionally aims a one-shot timer at the exact
        // next boundary (see #scheduleBoundary).
        void this.#tickSafely('first scheduler tick failed');
    }
    /** Stop timers and wait for any in-flight tick (bounded by the sum of its dispatch timeouts). */
    async stop() {
        this.#started = false;
        if (this.#timer !== null) {
            const clearIntervalFn = this.#deps.clearInterval ?? ((handle) => globalThis.clearInterval(handle));
            clearIntervalFn(this.#timer);
            this.#timer = null;
        }
        this.#clearBoundaryTimer();
        const inflight = this.#inflight;
        if (inflight)
            await inflight.catch(() => undefined);
    }
    async #tickSafely(label) {
        try {
            await this.tick();
        }
        catch (error) {
            this.#lastError = error instanceof Error ? error.message : String(error);
            this.#deps.logger?.warn(`timewindow-runner: ${label}`, error);
        }
    }
    /** Aim a one-shot timer at the next window opening, replacing any pending one. */
    #scheduleBoundary() {
        this.#clearBoundaryTimer();
        if (!this.#started)
            return;
        const state = this.#deps.getState();
        const next = nextDispatchAt(state.tasks, state.executors, this.#now());
        if (next === null)
            return;
        const delay = next - this.#now();
        // Already due (e.g. blocked by a busy session): the poll will retry; a
        // zero-delay timer here would spin.
        if (delay <= 0)
            return;
        const setTimeoutFn = this.#deps.setTimeout ?? ((callback, ms) => globalThis.setTimeout(callback, ms));
        this.#boundaryTimer = setTimeoutFn(() => {
            this.#boundaryTimer = null;
            void this.#tickSafely('boundary tick failed');
        }, Math.min(delay, MAX_BOUNDARY_DELAY_MS));
    }
    #clearBoundaryTimer() {
        if (this.#boundaryTimer === null)
            return;
        const clearTimeoutFn = this.#deps.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle));
        clearTimeoutFn(this.#boundaryTimer);
        this.#boundaryTimer = null;
    }
    /** Run one scheduling pass; concurrent calls return immediately. */
    async tick() {
        if (this.#running)
            return 0;
        const run = this.#tickOnce();
        this.#inflight = run;
        try {
            return await run;
        }
        finally {
            if (this.#inflight === run)
                this.#inflight = null;
        }
    }
    async #tickOnce() {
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
                // Recheck the per-session serial rule inside the claim: the selection
                // ran on this process's snapshot, but the update may have reloaded a
                // document where another process already dispatched this session.
                let claimed = false;
                await this.#deps.update((state) => {
                    const live = state.tasks.find((entry) => entry.id === task.id);
                    if (!live || !isWaitingTask(live))
                        return false;
                    const sessionBusy = state.tasks.some((entry) => entry.id !== live.id && entry.sessionId === live.sessionId && entry.status === 'RUNNING');
                    if (sessionBusy)
                        return false;
                    markDispatched(live, now);
                    claimed = true;
                    return true;
                });
                if (!claimed)
                    continue;
                dispatched += 1;
                // The claim's update may have reloaded the state from disk (store
                // cross-process safety), replacing task objects; dispatch the live
                // record so dispatchMode and claim mutations are visible.
                const liveTask = this.#deps.getState().tasks.find((entry) => entry.id === task.id) ?? task;
                try {
                    const timeoutMs = this.#deps.dispatchTimeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS;
                    if (liveTask.kind === 'goal') {
                        await withDispatchTimeout(() => this.#deps.dispatcher.dispatchGoal(liveTask), timeoutMs, `dispatch of ${task.id}`);
                    }
                    else {
                        await withDispatchTimeout(() => this.#deps.dispatcher.dispatchChat(liveTask), timeoutMs, `dispatch of ${task.id}`);
                    }
                }
                catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    this.#lastError = message;
                    this.#deps.logger?.warn(`timewindow-runner: dispatch of ${task.id} failed`, error);
                    await this.#deps.update((state) => recordDispatchFailure(state.tasks, task.id, this.#now(), message));
                    continue;
                }
                // A successful dispatch clears the consecutive-failure budget; a
                // bookkeeping failure must not turn into a dispatch failure.
                try {
                    await this.#deps.update((state) => clearDispatchAttempts(state.tasks, task.id));
                }
                catch (error) {
                    this.#deps.logger?.warn('timewindow-runner: could not clear the dispatch-failure budget', error);
                }
            }
            this.#lastTickAt = now;
            return dispatched;
        }
        finally {
            this.#running = false;
            this.#scheduleBoundary();
        }
    }
}
/** Statuses a manual "run now" may start from. */
export const MANUAL_RUNNABLE = ['QUEUED_WAITING', 'PAUSED_OUT_OF_WINDOW', 'FAILED'];
