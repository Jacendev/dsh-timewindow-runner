/**
 * Business logic for the time-window runner: executor CRUD, task submission,
 * manual dispatch, cancellation, policy changes, checkpoint pauses, and the
 * view models the Web UI renders.
 *
 * Nothing here touches Harness APIs directly: dispatching a task is an injected
 * hook, which keeps the whole controller unit testable.
 */
import { IMMEDIATE_EXECUTOR_ID } from "../shared/types.js";
import { canDispatchNow, compareCalendarDates, describeWindow, executorPhase, formatTimeOfDay, isValidCalendarDate, isValidTimeOfDay, isValidTimezone, parseTimeOfDay, } from "../shared/timewindow.js";
import { DEFAULT_DISPATCH_TIMEOUT_MS, MANUAL_RUNNABLE, clearDispatchAttempts, countByStatus, isWaitingTask, markCancelled, markCompleted, markDispatched, markFailed, markPaused, nextDispatchAt, recordDispatchFailure, requeue, sortTasks, withDispatchTimeout, } from "./scheduler.js";
import { DEFAULT_TIMEZONE, describeError } from "./store.js";
export class ValidationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ValidationError';
    }
}
const FINISHED = ['COMPLETED', 'FAILED', 'CANCELLED'];
/** Upper bound for a queued prompt/objective, in characters. */
export const MAX_PROMPT_LENGTH = 1_000_000;
/** Keep the delivery order of the queue stable and the file small. */
function taskTitle(task) {
    const raw = task.kind === 'goal' ? task.goalPayload?.objective ?? '' : task.chatPayload?.prompt ?? '';
    const line = raw.split(/\r?\n/).map((entry) => entry.trim()).find((entry) => entry.length > 0) ?? '';
    const collapsed = line.replace(/\s+/g, ' ');
    return collapsed.length > 90 ? `${collapsed.slice(0, 87)}…` : collapsed || (task.kind === 'goal' ? '(goal)' : '(prompt)');
}
function promptText(task) {
    return task.kind === 'goal' ? task.goalPayload?.objective ?? '' : task.chatPayload?.prompt ?? '';
}
export class RunnerController {
    #store;
    #hooks;
    #now;
    #language;
    #logger;
    #historyLimit;
    #dispatchTimeoutMs;
    constructor(options) {
        this.#store = options.store;
        this.#hooks = options.hooks ?? {};
        this.#now = options.now ?? (() => Date.now());
        this.#language = options.language ?? 'zh';
        this.#logger = options.logger;
        this.#historyLimit = options.historyLimit ?? 200;
        this.#dispatchTimeoutMs = options.dispatchTimeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS;
    }
    /** Replace hooks after construction (the Host wires them once agents exist). */
    setHooks(hooks) {
        this.#hooks = { ...this.#hooks, ...hooks };
    }
    get state() {
        return this.#store.state;
    }
    /** True once the state file has loaded (and could be read); see `status().ready`. */
    isReady() {
        return this.#store.loaded && !this.#store.readFailed;
    }
    /* ---------------------------------------------------------------- *
     * Executors                                                        *
     * ---------------------------------------------------------------- */
    executor(id) {
        return this.#store.state.executors.find((executor) => executor.id === id);
    }
    executorViews(now = this.#now()) {
        const tasks = this.#store.state.tasks;
        return this.#store.state.executors.map((executor) => {
            const phase = executorPhase(now, executor);
            const pendingCount = tasks.filter((task) => task.executorId === executor.id && isWaitingTask(task)).length;
            return {
                ...executor,
                open: phase?.open ?? false,
                nextOpenAt: phase?.nextOpenAt ?? null,
                closesAt: phase?.closesAt ?? null,
                pendingCount,
                scheduleLabel: describeWindow(executor, this.#language),
            };
        });
    }
    validateExecutor(input) {
        if (!input || typeof input !== 'object')
            throw new ValidationError('执行器数据缺失');
        if (typeof input.name !== 'string' || input.name.trim().length === 0) {
            throw new ValidationError('名称不能为空');
        }
        if (input.name.trim().length > 60)
            throw new ValidationError('名称不能超过 60 个字符');
        if (!isValidTimeOfDay(input.startTime))
            throw new ValidationError(`开始时间无效：${input.startTime}`);
        if (!isValidTimeOfDay(input.endTime))
            throw new ValidationError(`结束时间无效：${input.endTime}`);
        // Date-range bounds are optional (absent/empty = unbounded on that side);
        // a bound that is present must be a real `YYYY-MM-DD` calendar date.
        const dateStart = typeof input.dateStart === 'string' ? input.dateStart.trim() : input.dateStart;
        const dateEnd = typeof input.dateEnd === 'string' ? input.dateEnd.trim() : input.dateEnd;
        if (dateStart !== undefined && dateStart !== null && dateStart !== '') {
            if (typeof dateStart !== 'string' || !isValidCalendarDate(dateStart)) {
                throw new ValidationError(`开始日期无效：${String(input.dateStart)}（应为 YYYY-MM-DD）`);
            }
        }
        if (dateEnd !== undefined && dateEnd !== null && dateEnd !== '') {
            if (typeof dateEnd !== 'string' || !isValidCalendarDate(dateEnd)) {
                throw new ValidationError(`结束日期无效：${String(input.dateEnd)}（应为 YYYY-MM-DD）`);
            }
        }
        if (typeof dateStart === 'string' &&
            dateStart &&
            typeof dateEnd === 'string' &&
            dateEnd &&
            compareCalendarDates(dateStart, dateEnd) > 0) {
            throw new ValidationError('开始日期不能晚于结束日期');
        }
        if (typeof input.timezone !== 'string' || !isValidTimezone(input.timezone)) {
            throw new ValidationError(`时区无效：${input.timezone}`);
        }
        if (input.defaultOverflowPolicy !== 'pause' && input.defaultOverflowPolicy !== 'continue') {
            throw new ValidationError('超窗策略必须是 pause 或 continue');
        }
        if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
            throw new ValidationError('enabled 必须是布尔值');
        }
        if (input.id !== undefined) {
            const id = typeof input.id === 'string' ? input.id.trim() : '';
            if (id === IMMEDIATE_EXECUTOR_ID) {
                throw new ValidationError(`执行器 ID 不能使用保留字 ${IMMEDIATE_EXECUTOR_ID}`);
            }
            // Legacy/hand-edited ids already in the file stay editable under their
            // existing id; the charset/length rules gate only newly chosen ids.
            const isExisting = id.length > 0 && this.executor(id) !== undefined;
            if (!isExisting && (!id || id.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id))) {
                throw new ValidationError('执行器 ID 无效（仅允许字母、数字、下划线和连字符，长度不超过 64）');
            }
        }
    }
    /** Canonical zero-padded `HH:mm`, so every consumer can compare strings safely. */
    #normalizeTime(value) {
        const minutes = parseTimeOfDay(value);
        return minutes === null ? value : formatTimeOfDay(minutes);
    }
    /** Trimmed `YYYY-MM-DD` bound, or undefined when the bound is absent/empty. */
    #normalizeDate(value) {
        if (typeof value !== 'string')
            return undefined;
        const trimmed = value.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }
    async createExecutor(input) {
        this.validateExecutor(input);
        const now = this.#now();
        const dateStart = this.#normalizeDate(input.dateStart);
        const dateEnd = this.#normalizeDate(input.dateEnd);
        const created = {
            id: input.id?.trim() || `tw-${Math.random().toString(36).slice(2, 10)}`,
            name: input.name.trim(),
            startTime: this.#normalizeTime(input.startTime),
            endTime: this.#normalizeTime(input.endTime),
            ...(dateStart ? { dateStart } : {}),
            ...(dateEnd ? { dateEnd } : {}),
            timezone: input.timezone || DEFAULT_TIMEZONE,
            defaultOverflowPolicy: input.defaultOverflowPolicy,
            enabled: input.enabled ?? true,
            createdAt: now,
            updatedAt: now,
        };
        await this.#store.update((state) => {
            let attempts = 0;
            while (state.executors.some((executor) => executor.id === created.id) && attempts < 16) {
                created.id = `tw-${Math.random().toString(36).slice(2, 10)}`;
                attempts += 1;
            }
            state.executors.push(created);
        });
        return created;
    }
    async updateExecutor(input) {
        this.validateExecutor(input);
        let updated;
        await this.#store.update((state) => {
            const executor = state.executors.find((entry) => entry.id === input.id);
            if (!executor)
                return false;
            executor.name = input.name.trim();
            executor.startTime = this.#normalizeTime(input.startTime);
            executor.endTime = this.#normalizeTime(input.endTime);
            // Update is a full replace: an absent/empty bound clears that side.
            const dateStart = this.#normalizeDate(input.dateStart);
            if (dateStart)
                executor.dateStart = dateStart;
            else
                delete executor.dateStart;
            const dateEnd = this.#normalizeDate(input.dateEnd);
            if (dateEnd)
                executor.dateEnd = dateEnd;
            else
                delete executor.dateEnd;
            executor.timezone = input.timezone || DEFAULT_TIMEZONE;
            executor.defaultOverflowPolicy = input.defaultOverflowPolicy;
            executor.enabled = input.enabled ?? executor.enabled;
            executor.updatedAt = this.#now();
            updated = { ...executor };
            return true;
        });
        if (!updated)
            throw new ValidationError('执行器不存在');
        return updated;
    }
    async setExecutorEnabled(id, enabled) {
        if (typeof enabled !== 'boolean')
            throw new ValidationError('enabled 必须是布尔值');
        let updated;
        await this.#store.update((state) => {
            const executor = state.executors.find((entry) => entry.id === id);
            if (!executor)
                return false;
            executor.enabled = enabled;
            executor.updatedAt = this.#now();
            updated = { ...executor };
            return true;
        });
        if (!updated)
            throw new ValidationError('执行器不存在');
        return updated;
    }
    /**
     * Remove an executor and cancel the tasks that referenced it. Tasks that are
     * already running keep their record so history stays readable.
     */
    async deleteExecutor(id) {
        let cancelled = 0;
        const now = this.#now();
        await this.#store.update((state) => {
            const index = state.executors.findIndex((entry) => entry.id === id);
            if (index === -1)
                throw new ValidationError('执行器不存在');
            state.executors.splice(index, 1);
            for (const task of state.tasks) {
                if (task.executorId !== id)
                    continue;
                if (isWaitingTask(task)) {
                    markCancelled(task, now);
                    task.lastError = '执行器已删除';
                    cancelled += 1;
                }
            }
            for (const [sessionId, executorId] of Object.entries(state.activeExecutorIdBySession)) {
                if (executorId === id)
                    delete state.activeExecutorIdBySession[sessionId];
            }
            return true;
        });
        return { cancelled };
    }
    /* ---------------------------------------------------------------- *
     * Per-session selection                                            *
     * ---------------------------------------------------------------- */
    getSessionSelection(sessionId) {
        const state = this.#store.state;
        const executors = state.executors;
        const requested = state.activeExecutorIdBySession[sessionId];
        const executor = requested ? executors.find((entry) => entry.id === requested) : undefined;
        const fallbackPolicy = (executor?.defaultOverflowPolicy ?? 'pause');
        const policy = state.activePolicyBySession[sessionId] ?? fallbackPolicy;
        if (!executor || !executor.enabled) {
            return {
                sessionId,
                executorId: IMMEDIATE_EXECUTOR_ID,
                overflowPolicy: policy,
                open: true,
                nextOpenAt: null,
            };
        }
        const phase = executorPhase(this.#now(), executor);
        return {
            sessionId,
            executorId: executor.id,
            overflowPolicy: policy,
            open: phase?.open ?? true,
            nextOpenAt: phase?.nextOpenAt ?? null,
        };
    }
    async setSessionSelection(sessionId, executorId, overflowPolicy) {
        if (executorId !== IMMEDIATE_EXECUTOR_ID && !this.executor(executorId)) {
            throw new ValidationError('执行器不存在');
        }
        if (overflowPolicy !== undefined && overflowPolicy !== 'pause' && overflowPolicy !== 'continue') {
            throw new ValidationError('超窗策略必须是 pause 或 continue');
        }
        await this.#store.update((state) => {
            if (executorId === IMMEDIATE_EXECUTOR_ID)
                delete state.activeExecutorIdBySession[sessionId];
            else
                state.activeExecutorIdBySession[sessionId] = executorId;
            const executor = state.executors.find((entry) => entry.id === executorId);
            const policy = overflowPolicy ?? executor?.defaultOverflowPolicy;
            if (policy)
                state.activePolicyBySession[sessionId] = policy;
        });
        return this.getSessionSelection(sessionId);
    }
    /* ---------------------------------------------------------------- *
     * Tasks                                                            *
     * ---------------------------------------------------------------- */
    taskViews(filter = {}, now = this.#now()) {
        const byId = new Map(this.#store.state.executors.map((executor) => [executor.id, executor]));
        const includeFinished = filter.includeFinished === true;
        return sortTasks(this.#store.state.tasks.filter((task) => {
            if (filter.sessionId && task.sessionId !== filter.sessionId)
                return false;
            if (filter.statuses && !filter.statuses.includes(task.status))
                return false;
            if (!includeFinished && FINISHED.includes(task.status))
                return false;
            return true;
        })).map((task) => {
            const executor = byId.get(task.executorId);
            const waiting = isWaitingTask(task);
            const nextRunAt = waiting && executor ? this.#nextRunFor(executor, now) : null;
            return {
                id: task.id,
                sessionId: task.sessionId,
                kind: task.kind,
                status: task.status,
                executorId: task.executorId,
                executorName: executor?.name ?? task.executorId,
                overflowPolicy: task.overflowPolicy,
                title: taskTitle(task),
                prompt: promptText(task),
                createdAt: task.createdAt,
                ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
                ...(task.pausedAt !== undefined ? { pausedAt: task.pausedAt } : {}),
                ...(task.completedAt !== undefined ? { completedAt: task.completedAt } : {}),
                ...(task.lastError !== undefined ? { lastError: task.lastError } : {}),
                nextRunAt,
                ...(task.kind === 'goal' && task.goalPayload
                    ? {
                        goal: {
                            objective: task.goalPayload.objective,
                            ...(task.goalPayload.maxSteps !== undefined ? { maxSteps: task.goalPayload.maxSteps } : {}),
                        },
                    }
                    : {}),
            };
        });
    }
    /**
     * When `executor` next opens (now when already open), or null when it
     * never opens again — e.g. its date range has passed. Date-range aware via
     * `executorPhase`, so an expired range reports "will not run automatically"
     * instead of tomorrow's daily time.
     */
    #nextRunFor(executor, now) {
        if (!executor.enabled)
            return null;
        const phase = executorPhase(now, executor);
        if (!phase)
            return null;
        return phase.open ? now : phase.nextOpenAt;
    }
    findTask(id) {
        return this.#store.state.tasks.find((task) => task.id === id);
    }
    /** True when this session already owns a dispatched task. */
    #sessionHasRunningTask(sessionId) {
        return this.#store.state.tasks.some((task) => task.sessionId === sessionId && task.status === 'RUNNING');
    }
    /**
     * Queue a task (or start it right away when its window is open).
     * Returns null for the built-in `immediate` executor: the caller should let
     * the prompt through untouched.
     */
    async submitTask(input) {
        if (!input || typeof input !== 'object')
            throw new ValidationError('任务数据缺失');
        if (!input.sessionId)
            throw new ValidationError('缺少会话 ID');
        if (input.executorId === IMMEDIATE_EXECUTOR_ID)
            return null;
        const executor = this.executor(input.executorId);
        if (!executor)
            throw new ValidationError('执行器不存在');
        if (!executor.enabled)
            throw new ValidationError('执行器已禁用');
        const prompt = input.kind === 'goal' ? input.goalObjective ?? '' : input.prompt ?? '';
        if (typeof prompt !== 'string' || prompt.trim().length === 0) {
            throw new ValidationError(input.kind === 'goal' ? '目标不能为空' : '提示词不能为空');
        }
        // The whole state file is rewritten on every mutation, so an unbounded
        // prompt would make every later write pay for it.
        if (prompt.length > MAX_PROMPT_LENGTH) {
            throw new ValidationError(`提示词过长（上限 ${MAX_PROMPT_LENGTH} 个字符）`);
        }
        let created;
        let unavailable;
        // The open/serial decision must happen inside the serialized mutator —
        // including the clock and the effective policy, both read from the live
        // executor there: checking outside the lock races a concurrent claim by
        // the scheduler or another submission (and a window boundary).
        await this.#store.update((state) => {
            const liveExecutor = state.executors.find((entry) => entry.id === executor.id);
            if (!liveExecutor) {
                unavailable = 'missing';
                return false;
            }
            if (!liveExecutor.enabled) {
                unavailable = 'disabled';
                return false;
            }
            const now = this.#now();
            const policy = input.overflowPolicy === 'pause' || input.overflowPolicy === 'continue'
                ? input.overflowPolicy
                : liveExecutor.defaultOverflowPolicy;
            const open = canDispatchNow(now, liveExecutor, { policy }) &&
                !state.tasks.some((task) => task.sessionId === input.sessionId && task.status === 'RUNNING') &&
                !this.#hooks.isSessionBusy?.(input.sessionId);
            state.seq += 1;
            const task = {
                id: `task-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
                sessionId: input.sessionId,
                kind: input.kind === 'goal' ? 'goal' : 'chat',
                executorId: liveExecutor.id,
                overflowPolicy: policy,
                status: open ? 'RUNNING' : 'QUEUED_WAITING',
                createdAt: now,
                seq: state.seq,
                ...(input.kind === 'goal'
                    ? {
                        goalPayload: {
                            objective: prompt,
                            ...(input.goalId ? { goalId: input.goalId } : {}),
                            ...(typeof input.maxSteps === 'number' ? { maxSteps: input.maxSteps } : {}),
                        },
                    }
                    : { chatPayload: { prompt, ...(input.message !== undefined ? { message: input.message } : {}) } }),
            };
            if (open)
                markDispatched(task, now);
            state.tasks.push(task);
            this.#prune(state);
            created = task;
            return true;
        });
        if (unavailable === 'missing')
            throw new ValidationError('执行器不存在');
        if (unavailable === 'disabled')
            throw new ValidationError('执行器已禁用');
        if (!created)
            throw new ValidationError('任务入队失败');
        if (created.status === 'RUNNING') {
            await this.#dispatch(created);
        }
        return created;
    }
    /** Manual "run now": dispatch regardless of the window. */
    async runNow(id) {
        const now = this.#now();
        let claimed;
        let failure;
        // Recheck everything inside the serialized mutator: the task may have
        // settled, been cancelled, or lost its session to another task since any
        // outside-lock check. Runnable states mirror `retryTask` (a cancelled
        // task must not be resurrected by run-now).
        await this.#store.update((state) => {
            const live = state.tasks.find((entry) => entry.id === id);
            if (!live) {
                failure = new ValidationError('任务不存在');
                return false;
            }
            if (live.status === 'RUNNING') {
                failure = new ValidationError('任务正在执行中');
                return false;
            }
            if (!MANUAL_RUNNABLE.includes(live.status)) {
                failure = new ValidationError(live.status === 'COMPLETED' ? '任务已完成' : '任务不可运行');
                return false;
            }
            const sessionBusy = state.tasks.some((task) => task.id !== live.id && task.sessionId === live.sessionId && task.status === 'RUNNING') || this.#hooks.isSessionBusy?.(live.sessionId);
            if (sessionBusy) {
                failure = new ValidationError('该会话正在执行其他任务，请稍后再试');
                return false;
            }
            const wasFailed = live.status === 'FAILED';
            requeue(live, now);
            // A FAILED task whose budget is exhausted gets a fresh budget on manual
            // run (like `retryTask`), otherwise its first new dispatch error would
            // fail it again immediately. PAUSED/QUEUED tasks keep accumulating
            // consecutive failures across manual attempts.
            if (wasFailed)
                live.attempts = 0;
            // "Run now" overrides the window: the gate must let this task through
            // until it settles instead of parking it again at the first pre-step.
            live.windowBypass = true;
            live.priority = 1;
            markDispatched(live, now);
            claimed = { ...live };
            return true;
        });
        if (failure)
            throw failure;
        if (!claimed)
            throw new ValidationError('任务不存在');
        await this.#dispatch(claimed);
        return claimed;
    }
    async cancelTask(id) {
        const now = this.#now();
        let cancelled;
        await this.#store.update((state) => {
            const task = state.tasks.find((entry) => entry.id === id);
            if (!task)
                return false;
            // Cancelling does not interrupt a live turn: the UI hides the action for
            // RUNNING rows, and the RPC/tool must not pretend otherwise.
            if (task.status === 'RUNNING') {
                throw new ValidationError('任务正在执行中，无法取消');
            }
            if (task.status === 'COMPLETED' || task.status === 'CANCELLED')
                return false;
            markCancelled(task, now);
            cancelled = { ...task };
            return true;
        });
        if (!cancelled)
            throw new ValidationError('任务不存在或已结束');
        return cancelled;
    }
    async setTaskPolicy(id, policy) {
        if (policy !== 'pause' && policy !== 'continue')
            throw new ValidationError('超窗策略必须是 pause 或 continue');
        let updated;
        await this.#store.update((state) => {
            const task = state.tasks.find((entry) => entry.id === id);
            if (!task)
                return false;
            if (FINISHED.includes(task.status))
                return false;
            task.overflowPolicy = policy;
            updated = { ...task };
            return true;
        });
        if (!updated)
            throw new ValidationError('任务不存在或已结束');
        return updated;
    }
    /**
     * Drop finished rows. When `sessionId` is given only that session's history
     * is cleared; the queue drawer's "dismiss" must never erase another
     * session's records.
     */
    async clearFinished(sessionId) {
        const before = this.#store.state.tasks.length;
        await this.#store.update((state) => {
            state.tasks = state.tasks.filter((task) => !FINISHED.includes(task.status) || (sessionId !== undefined && task.sessionId !== sessionId));
            return true;
        });
        return before - this.#store.state.tasks.length;
    }
    /* ---------------------------------------------------------------- *
     * Dispatch                                                         *
     * ---------------------------------------------------------------- */
    /** Dispatch one task and record the outcome. */
    async #dispatch(task) {
        try {
            if (task.kind === 'goal') {
                if (!this.#hooks.dispatchGoal)
                    throw new Error('Goal 派发未就绪');
                const dispatchGoal = this.#hooks.dispatchGoal;
                await withDispatchTimeout(() => dispatchGoal(task), this.#dispatchTimeoutMs, `dispatch of ${task.id}`);
            }
            else {
                if (!this.#hooks.dispatchChat)
                    throw new Error('对话派发未就绪');
                const dispatchChat = this.#hooks.dispatchChat;
                await withDispatchTimeout(() => dispatchChat(task), this.#dispatchTimeoutMs, `dispatch of ${task.id}`);
            }
        }
        catch (error) {
            const message = describeError(error);
            this.#logger?.warn(`timewindow-runner: dispatch of ${task.id} failed`, error);
            // Bookkeeping must not mask the original dispatch outcome: if recording
            // the failure itself fails (e.g. lock timeout), log and let the caller
            // see the task as queued/running rather than "submission failed".
            try {
                await this.#store.update((state) => recordDispatchFailure(state.tasks, task.id, this.#now(), message));
            }
            catch (bookkeepingError) {
                this.#logger?.warn(`timewindow-runner: could not record dispatch failure for ${task.id}`, bookkeepingError);
            }
            return;
        }
        // A successful dispatch clears the consecutive-failure budget. This is
        // bookkeeping only: a failure here must not be mistaken for a dispatch
        // failure of a task that is already running.
        try {
            await this.#store.update((state) => clearDispatchAttempts(state.tasks, task.id));
        }
        catch (error) {
            this.#logger?.warn('timewindow-runner: could not clear the dispatch-failure budget', error);
        }
    }
    /* ---------------------------------------------------------------- *
     * Interception and lifecycle hooks                                 *
     * ---------------------------------------------------------------- */
    /** The task this session is currently executing, if any. */
    runningTask(sessionId) {
        return this.#store.state.tasks.find((task) => task.sessionId === sessionId && task.status === 'RUNNING');
    }
    /**
     * A prompt was submitted outside its window: record it without spending a
     * model request. Returns the queued task.
     */
    async enqueueChatTask(input) {
        const task = await this.submitTask({
            sessionId: input.sessionId,
            kind: 'chat',
            executorId: input.executorId,
            overflowPolicy: input.overflowPolicy,
            prompt: input.prompt,
            message: input.message,
        });
        if (!task)
            throw new ValidationError('执行器已放行该任务');
        return task;
    }
    /**
     * A Goal was armed outside its window (created by the user or by the goal
     * tool): record it and park it until the window opens.
     */
    async enqueueGoalTask(input) {
        const existing = this.#store.state.tasks.find((task) => task.sessionId === input.sessionId &&
            task.kind === 'goal' &&
            (task.status === 'QUEUED_WAITING' || task.status === 'PAUSED_OUT_OF_WINDOW' || task.status === 'RUNNING'));
        if (existing) {
            const currentGoalId = existing.goalPayload?.goalId;
            const differentGoal = input.goalId !== undefined && currentGoalId !== undefined && input.goalId !== currentGoalId;
            if (!differentGoal) {
                // Same generation: keep the task, but mirror the latest request so a
                // changed executor/policy/objective does not stay stale.
                await this.#store.update((state) => {
                    const live = state.tasks.find((task) => task.id === existing.id);
                    if (!live || !live.goalPayload)
                        return false;
                    let changed = false;
                    if (live.status !== 'RUNNING') {
                        if (live.executorId !== input.executorId) {
                            live.executorId = input.executorId;
                            changed = true;
                        }
                        if (live.overflowPolicy !== input.overflowPolicy) {
                            live.overflowPolicy = input.overflowPolicy;
                            changed = true;
                        }
                    }
                    if (live.goalPayload.objective !== input.objective) {
                        live.goalPayload.objective = input.objective;
                        changed = true;
                    }
                    if (input.maxRounds !== undefined && live.goalPayload.maxSteps !== input.maxRounds) {
                        live.goalPayload.maxSteps = input.maxRounds;
                        changed = true;
                    }
                    if (input.goalId !== undefined && live.goalPayload.goalId !== input.goalId) {
                        live.goalPayload.goalId = input.goalId;
                        changed = true;
                    }
                    return changed;
                });
                return this.findTask(existing.id) ?? null;
            }
            // A different Goal supersedes the queued one. A running task is settled
            // by the goal lifecycle; a waiting task is dropped so the new Goal is
            // bound to its own executor, window, and policy.
            if (existing.status !== 'RUNNING') {
                const now = this.#now();
                await this.#store.update((state) => {
                    const live = state.tasks.find((task) => task.id === existing.id);
                    if (!live || live.status === 'RUNNING' || FINISHED.includes(live.status))
                        return false;
                    markCancelled(live, now);
                    live.lastError = '已被新的 Goal 替代';
                    return true;
                });
            }
        }
        return this.submitTask({
            sessionId: input.sessionId,
            kind: 'goal',
            executorId: input.executorId,
            overflowPolicy: input.overflowPolicy,
            prompt: '',
            goalObjective: input.objective,
            ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
            ...(input.maxRounds !== undefined ? { maxSteps: input.maxRounds } : {}),
        });
    }
    /** Keep steering input that a pause caught between steps, for the resume. */
    async holdMessages(taskId, messages) {
        if (messages.length === 0)
            return;
        await this.#store.update((state) => {
            const task = state.tasks.find((entry) => entry.id === taskId);
            if (!task || task.kind !== 'chat' || !task.chatPayload)
                return false;
            const metadata = task.chatPayload.metadata ?? {};
            const existing = Array.isArray(metadata.heldMessages) ? metadata.heldMessages : [];
            task.chatPayload.metadata = { ...metadata, heldMessages: [...existing, ...messages] };
            return true;
        });
    }
    /** Steering input parked with a paused task, consumed by the resume dispatch. */
    async takeHeldMessages(taskId) {
        let held = [];
        await this.#store.update((state) => {
            const task = state.tasks.find((entry) => entry.id === taskId);
            if (!task || task.kind !== 'chat' || !task.chatPayload)
                return false;
            const metadata = task.chatPayload.metadata ?? {};
            if (!Array.isArray(metadata.heldMessages) || metadata.heldMessages.length === 0)
                return false;
            held = metadata.heldMessages;
            task.chatPayload.metadata = { ...metadata, heldMessages: [] };
            return true;
        });
        return held;
    }
    /** Park one running task at a checkpoint and record why. */
    async pauseTask(id, reason) {
        const now = this.#now();
        let paused;
        await this.#store.update((state) => {
            const task = state.tasks.find((entry) => entry.id === id);
            if (!task || task.status !== 'RUNNING')
                return false;
            markPaused(task, now);
            if (reason)
                task.lastError = reason;
            paused = { ...task };
            return true;
        });
        return paused;
    }
    /** Record that the agent loop admitted a model step for this task. */
    async markTaskStarted(taskId) {
        const known = this.findTask(taskId);
        if (!known || known.status !== 'RUNNING' || known.startedWork === true)
            return;
        await this.#store.update((state) => {
            const task = state.tasks.find((entry) => entry.id === taskId);
            if (!task || task.status !== 'RUNNING' || task.startedWork === true)
                return false;
            task.startedWork = true;
            return true;
        });
    }
    /** The agent went idle: the work a chat task dispatched has settled. */
    async onAgentIdle(sessionId) {
        const now = this.#now();
        await this.#store.update((state) => {
            const task = state.tasks.find((entry) => entry.sessionId === sessionId && entry.status === 'RUNNING' && entry.kind === 'chat');
            if (!task)
                return false;
            markCompleted(task, now);
            return true;
        });
    }
    /**
     * Reflect a Goal phase change onto the task that owns it. Waiting tasks are
     * included so a Goal that completes or blocks while its task is still queued
     * settles instead of dispatching into an impossible state.
     */
    async onGoalPhase(sessionId, phase, reason, goalId) {
        const now = this.#now();
        await this.#store.update((state) => {
            const task = state.tasks.find((entry) => entry.sessionId === sessionId &&
                entry.kind === 'goal' &&
                (entry.status === 'RUNNING' ||
                    entry.status === 'QUEUED_WAITING' ||
                    entry.status === 'PAUSED_OUT_OF_WINDOW') &&
                (goalId === undefined ||
                    entry.goalPayload?.goalId === undefined ||
                    entry.goalPayload.goalId === goalId));
            if (!task)
                return false;
            if (phase === 'complete') {
                markCompleted(task, now);
                return true;
            }
            if (phase === 'blocked') {
                markFailed(task, now, reason ?? 'Goal 被阻塞');
                return true;
            }
            if (phase === 'paused') {
                // A queued task still waits for its window; only a live run is parked.
                if (task.status !== 'RUNNING')
                    return false;
                markPaused(task, now);
                task.lastError = reason ?? 'Goal 已暂停';
                return true;
            }
            return false;
        });
    }
    /** A Goal tombstone: the task that owned it can never run again. */
    async onGoalCleared(sessionId, goalId) {
        const now = this.#now();
        await this.#store.update((state) => {
            const task = state.tasks.find((entry) => entry.sessionId === sessionId &&
                entry.kind === 'goal' &&
                (entry.status === 'RUNNING' ||
                    entry.status === 'QUEUED_WAITING' ||
                    entry.status === 'PAUSED_OUT_OF_WINDOW') &&
                (goalId === undefined ||
                    entry.goalPayload?.goalId === undefined ||
                    entry.goalPayload.goalId === goalId));
            if (!task)
                return false;
            markCancelled(task, now);
            task.lastError = 'Goal 已清除';
            return true;
        });
    }
    /** Record the Goal id back onto the task after it is created. */
    async attachGoalId(taskId, goalId, maxRounds) {
        await this.#store.update((state) => {
            const task = state.tasks.find((entry) => entry.id === taskId);
            if (!task || task.kind !== 'goal' || !task.goalPayload)
                return false;
            task.goalPayload.goalId = goalId;
            if (maxRounds !== undefined)
                task.goalPayload.maxSteps = maxRounds;
            return true;
        });
    }
    /** Next opening for one executor, or null when it never opens again. */
    nextOpenFor(executorId, now = this.#now()) {
        const executor = this.executor(executorId);
        if (!executor || !executor.enabled)
            return null;
        const phase = executorPhase(now, executor);
        if (!phase)
            return null;
        return phase.open ? now : phase.nextOpenAt;
    }
    /** Human label such as "夜间错峰档 · 每日 18:00-09:00". */
    executorLabel(executorId) {
        const executor = this.executor(executorId);
        return executor ? `${executor.name} · ${describeWindow(executor, this.#language)}` : executorId;
    }
    /* ---------------------------------------------------------------- *
     * Status                                                           *
     * ---------------------------------------------------------------- */
    status(sessionId, now = this.#now()) {
        // Failures must stay visible: a task that failed to dispatch is not the
        // same thing as a task that is simply waiting for its window. Scoped to
        // one session when asked, so another session's failures cannot crowd this
        // session's retry entry out of the list.
        const failed = this.taskViews({ statuses: ['FAILED'], includeFinished: true }, now).filter((task) => sessionId === undefined || task.sessionId === sessionId);
        // Scoped views: another session's tasks, counts, or next dispatch must not
        // leak into this session's status (the agent tool relies on this).
        const scopedTasks = sessionId === undefined
            ? this.#store.state.tasks
            : this.#store.state.tasks.filter((task) => task.sessionId === sessionId);
        return {
            now,
            executors: this.executorViews(now),
            tasks: this.taskViews(sessionId === undefined ? { includeFinished: false } : { sessionId, includeFinished: false }, now),
            counts: countByStatus(scopedTasks),
            defaultExecutorId: this.#defaultExecutorId(),
            ready: this.#store.loaded && !this.#store.readFailed,
            nextRunAt: nextDispatchAt(scopedTasks, this.#store.state.executors, now),
            recentFailures: failed.slice(-3).reverse(),
        };
    }
    #defaultExecutorId() {
        const firstEnabled = this.#store.state.executors.find((executor) => executor.enabled);
        return firstEnabled?.id ?? IMMEDIATE_EXECUTOR_ID;
    }
    /** Expand a cancelled/failed task back into the queue. */
    async retryTask(id) {
        const now = this.#now();
        let retried;
        await this.#store.update((state) => {
            const task = state.tasks.find((entry) => entry.id === id);
            if (!task)
                return false;
            if (!MANUAL_RUNNABLE.includes(task.status))
                return false;
            requeue(task, now);
            delete task.priority;
            // A retry starts the task over: replay the prompt instead of asking the
            // model to continue work from the failed generation.
            delete task.startedWork;
            task.attempts = 0;
            retried = { ...task };
            return true;
        });
        if (!retried)
            throw new ValidationError('任务不存在或不可重试');
        return retried;
    }
    #prune(state) {
        const finished = state.tasks.filter((task) => FINISHED.includes(task.status));
        const excess = finished.length - this.#historyLimit;
        if (excess <= 0)
            return;
        const drop = new Set(finished.slice(0, excess).map((task) => task.id));
        state.tasks = state.tasks.filter((task) => !drop.has(task.id));
    }
}
