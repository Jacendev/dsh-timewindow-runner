/**
 * Host half of `@local/dsh-timewindow-runner`.
 *
 * Responsibilities:
 * - own the durable store, the controller, and the 15-second scheduler;
 * - wire the interception gate (`interceptor.ts`);
 * - dispatch queued work into a live session (chat replay or Goal creation);
 * - expose the RPC route for the Web half and the `timewindow` agent tool.
 *
 * No Harness package is imported: services come from the Cordis context and
 * messages are plain JSON. `tsc` compiles this tree to `dist/` (committed to
 * the repo, rebuilt by `npm test`) because Node refuses type stripping for
 * files under the profile's `node_modules`, where an installed bundle lives.
 */
import { createUserMessage, continuationMessage, normalizeStoredMessage } from "../shared/messages.js";
import { RunnerController } from "./controller.js";
import { installInterceptor } from "./interceptor.js";
import { DEFAULT_ROUTE_PREFIX, registerRoutes } from "./routes.js";
import { Scheduler, recoverAfterRestart } from "./scheduler.js";
import { DEFAULT_SEED_EXECUTORS, RunnerStore, describeError } from "./store.js";
import { createTimeWindowTool } from "./tool.js";
export const name = 'dsh-timewindow-runner';
/** The agent registry and the Cordis timer service (scheduler tick). */
export const inject = ['agents', 'timer'];
function loggerOf(ctx) {
    // Accessing an uninjected Cordis service throws, so a missing logger must
    // never be fatal for the whole plugin load.
    let raw;
    try {
        raw = ctx.logger;
    }
    catch {
        raw = undefined;
    }
    return {
        warn: (message, ...rest) => {
            if (typeof raw?.warn === 'function')
                raw.warn(message, ...rest.map(stringify));
            else
                console.warn(message, ...rest);
        },
        info: (message, ...rest) => {
            if (typeof raw?.info === 'function')
                raw.info(message, ...rest.map(stringify));
        },
    };
}
function stringify(value) {
    if (value instanceof Error)
        return value.stack ?? value.message;
    if (typeof value === 'string')
        return value;
    try {
        return JSON.stringify(value);
    }
    catch {
        return String(value);
    }
}
export function apply(ctx, config = {}) {
    const logger = loggerOf(ctx);
    const language = config.language === 'en' ? 'en' : 'zh';
    const now = config.now ?? (() => Date.now());
    const store = new RunnerStore({
        ...(config.statePath ? { filePath: config.statePath } : {}),
        ...(config.executors ? { seed: config.executors } : { seed: DEFAULT_SEED_EXECUTORS }),
        now,
        logger,
    });
    const controller = new RunnerController({
        store,
        now,
        language,
        logger,
        ...(config.historyLimit !== undefined ? { historyLimit: config.historyLimit } : {}),
        ...(config.dispatchTimeoutMs !== undefined ? { dispatchTimeoutMs: config.dispatchTimeoutMs } : {}),
        hooks: {
            dispatchChat: (task) => dispatchChat(task),
            dispatchGoal: (task) => dispatchGoal(task),
            isSessionBusy: (sessionId) => isSessionBusy(sessionId),
        },
    });
    const scheduler = new Scheduler({
        getState: () => store.state,
        update: (mutator) => store.update(mutator),
        dispatcher: {
            dispatchChat: (task) => dispatchChat(task),
            dispatchGoal: (task) => dispatchGoal(task),
        },
        isSessionBusy: (sessionId) => isSessionBusy(sessionId),
        now,
        ...(config.tickMs !== undefined ? { intervalMs: config.tickMs } : {}),
        ...(config.dispatchTimeoutMs !== undefined ? { dispatchTimeoutMs: config.dispatchTimeoutMs } : {}),
        setInterval: (callback, ms) => {
            // `ctx.interval` belongs to Cordis's `timer` service. Reading it without
            // that service injected throws a fatal "cannot get property" error, so
            // probe it defensively and fall back to the host timer.
            try {
                const interval = ctx.interval;
                if (typeof interval === 'function')
                    return interval(callback, ms);
            }
            catch {
                // Timer service unavailable; the global timer below keeps the
                // scheduler alive and its handle is still cleared by scheduler.stop().
            }
            return globalThis.setInterval(callback, ms);
        },
        clearInterval: (handle) => {
            if (typeof handle === 'function')
                handle();
            else
                globalThis.clearInterval(handle);
        },
        setTimeout: (callback, ms) => {
            // Same defensive probe as the interval above, for the one-shot
            // boundary timer; fall back to the host timer when unavailable.
            try {
                const timeout = ctx.timeout;
                if (typeof timeout === 'function')
                    return timeout(callback, ms);
            }
            catch {
                // Timer service unavailable; the global timer below still fires once
                // and its handle is cleared by scheduler.stop().
            }
            return globalThis.setTimeout(callback, ms);
        },
        clearTimeout: (handle) => {
            if (typeof handle === 'function')
                handle();
            else
                globalThis.clearTimeout(handle);
        },
        logger,
    });
    /* -------------------------------------------------------------- *
     * Harness access                                               *
     * -------------------------------------------------------------- */
    function serviceFrom(source, key) {
        try {
            return source.get(key);
        }
        catch {
            return undefined;
        }
    }
    function service(key) {
        return serviceFrom(ctx, key);
    }
    /** The agent registry, reached the Cordis way (property first, registry second). */
    function agentsService() {
        try {
            const direct = ctx.agents;
            if (direct && typeof direct.get === 'function')
                return direct;
        }
        catch {
            // Fall through to the registry lookup.
        }
        return service('agents');
    }
    function isSessionBusy(sessionId) {
        try {
            return agentsService()?.get(sessionId)?.status === 'running';
        }
        catch {
            return false;
        }
    }
    async function resolveAgent(sessionId) {
        const agents = agentsService();
        if (!agents)
            throw new Error('agent registry is unavailable');
        const live = agents.get(sessionId);
        if (live)
            return live;
        const sessionController = service('sessionController');
        if (sessionController && typeof sessionController.resolveAgent === 'function') {
            const resolved = await sessionController.resolveAgent(sessionId);
            if (resolved?.agent)
                return resolved.agent;
            if (resolved?.error)
                throw new Error(resolved.error.message ?? `session ${sessionId} is unavailable`);
        }
        const handle = await agents.resume({ resumeSessionId: sessionId });
        if (!handle?.agent)
            throw new Error(`session ${sessionId} could not be resumed`);
        return handle.agent;
    }
    async function flushSession(agent) {
        const sessions = service('sessions');
        try {
            await sessions?.flush?.(agent.session);
        }
        catch (error) {
            logger.warn('timewindow-runner: session flush failed', error);
        }
    }
    /** Queue one message and let the driver wake; a stale pending copy is removed first. */
    function deliver(agent, message) {
        if (typeof agent.followup !== 'function')
            throw new Error('session agent cannot accept a prompt');
        const inbox = agent.inbox;
        try {
            if (inbox?.nextTurn?.some((pending) => pending.id === message.id))
                inbox.remove?.(message.id);
        }
        catch {
            // A missing pending entry is the normal case.
        }
        agent.followup(message);
    }
    /* -------------------------------------------------------------- *
     * Dispatch                                                     *
     * -------------------------------------------------------------- */
    async function dispatchChat(task) {
        const agent = await resolveAgent(task.sessionId);
        const payload = task.chatPayload ?? { prompt: '' };
        if (task.dispatchMode === 'resume') {
            deliver(agent, continuationMessage(task, language));
            const held = await controller.takeHeldMessages(task.id);
            for (const raw of held) {
                const message = normalizeStoredMessage(raw);
                if (message)
                    deliver(agent, message);
            }
            await flushSession(agent);
            return;
        }
        const stored = payload.message;
        const batch = Array.isArray(stored) ? stored : stored !== undefined ? [stored] : [];
        const messages = batch
            .map((raw) => normalizeStoredMessage(raw))
            .filter((message) => message !== null);
        if (messages.length === 0) {
            const text = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
            if (text.length === 0)
                throw new Error('队列中的提示词为空');
            messages.push(createUserMessage(text));
        }
        for (const message of messages)
            deliver(agent, message);
        // Steering parked before the task ever started is delivered after the
        // replayed prompt, never before a continuation message.
        const held = await controller.takeHeldMessages(task.id);
        for (const raw of held) {
            const message = normalizeStoredMessage(raw);
            if (message)
                deliver(agent, message);
        }
        await flushSession(agent);
    }
    async function dispatchGoal(task) {
        const goals = service('goals');
        if (!goals || typeof goals.create !== 'function')
            throw new Error('Goal 子系统未启用，无法执行 Goal 任务');
        const agent = await resolveAgent(task.sessionId);
        const objective = task.goalPayload?.objective ?? '';
        if (objective.trim().length === 0)
            throw new Error('Goal 目标为空');
        const existing = goals.get(agent);
        if (existing) {
            if (existing.phase === 'active') {
                // Activation is process-local: a Host restart disarms the goal even
                // though the durable phase stays active. Re-arm it so the round
                // driver runs; delivering a continuation to a disarmed goal would
                // settle the turn and then leave the task RUNNING forever.
                if (existing.activation === 'disarmed' && typeof goals.resume === 'function') {
                    try {
                        goals.resume(agent, { id: existing.id, revision: existing.revision });
                    }
                    catch (error) {
                        await controller.onGoalPhase(task.sessionId, 'blocked', describeError(error), existing.id);
                        return;
                    }
                    await flushSession(agent);
                    return;
                }
                deliver(agent, continuationMessage(task, language));
                await flushSession(agent);
                return;
            }
            if (existing.phase === 'complete') {
                await controller.onGoalPhase(task.sessionId, 'complete', '该会话的 Goal 已经完成', existing.id);
                return;
            }
            if (existing.phase === 'blocked') {
                // A blocked goal needs human attention; auto-resuming it at the next
                // window would silently override that decision.
                await controller.onGoalPhase(task.sessionId, 'blocked', existing.blockedReason?.message ?? 'Goal 被阻塞', existing.id);
                return;
            }
            if (typeof goals.resume !== 'function')
                throw new Error('Goal 服务不支持恢复');
            try {
                goals.resume(agent, { id: existing.id, revision: existing.revision });
            }
            catch (error) {
                await controller.onGoalPhase(task.sessionId, 'blocked', describeError(error), existing.id);
                return;
            }
            await controller.attachGoalId(task.id, existing.id, existing.maxGoalRounds);
            await flushSession(agent);
            return;
        }
        const maxRounds = task.goalPayload?.maxSteps;
        const created = goals.create(agent, {
            objective,
            ...(typeof maxRounds === 'number' && maxRounds > 0 ? { maxGoalRounds: maxRounds } : {}),
        });
        await controller.attachGoalId(task.id, created.id, maxRounds);
        await flushSession(agent);
    }
    /* -------------------------------------------------------------- *
     * Registration and lifecycle                                   *
     * -------------------------------------------------------------- */
    /** Run a registration factory inside the plugin's effect chain when possible. */
    function effect(factory, label, scope = ctx) {
        if (typeof scope.effect === 'function') {
            scope.effect(factory, label);
            return;
        }
        const dispose = factory();
        if (typeof dispose === 'function')
            disposers.push(dispose);
    }
    /**
     * Run a registration factory once `dependencies` are mounted.
     *
     * The web server mounts after this plugin on both supported releases, and the
     * tool registry does too on 0.3.0-rc.1, so a one-shot `ctx.get()` at apply
     * time can miss them and silently drop the route or the tool. Cordis
     * `inject()` scopes the plugin and runs the callback when the services
     * appear; a context without it (tests, older embeddings) keeps the one-shot
     * attempt.
     */
    function whenReady(dependencies, factory, label) {
        if (typeof ctx.inject === 'function') {
            try {
                ctx.inject(dependencies, (scoped) => effect(() => factory(scoped), label, scoped));
                return;
            }
            catch (error) {
                logger.warn(`timewindow-runner: could not wait for ${dependencies.join(', ')}; registering immediately`, error);
            }
        }
        effect(() => factory(ctx), label);
    }
    const disposers = [];
    effect(() => {
        disposers.push(installInterceptor({
            ctx,
            controller,
            language,
            now,
            logger,
            goals: () => service('goals'),
        }));
        return () => {
            for (const dispose of disposers.splice(0).reverse()) {
                try {
                    dispose();
                }
                catch {
                    // Teardown is best effort.
                }
            }
        };
    }, 'timewindow-runner: listeners');
    whenReady(['webServer'], (scope) => {
        const webServer = serviceFrom(scope, 'webServer') ?? service('webServer');
        if (!webServer || typeof webServer.register !== 'function')
            return () => undefined;
        // The Connection service is resolved per request: on both releases it can
        // be mounted after the route and is what authenticates every call.
        return registerRoutes({
            controller,
            webServer,
            connection: () => service('connection'),
            logger,
            language,
            basePath: DEFAULT_ROUTE_PREFIX,
        });
    }, 'timewindow-runner: rpc route');
    whenReady(['tools'], (scope) => {
        const tools = serviceFrom(scope, 'tools') ?? service('tools');
        if (!tools || typeof tools.register !== 'function')
            return () => undefined;
        return tools.register(createTimeWindowTool(controller, language));
    }, 'timewindow-runner: agent tool');
    // Load, recover interrupted work, then start the 15-second tick.
    let disposed = false;
    let canStartScheduler = true;
    void (async () => {
        try {
            const outcome = await store.load();
            if (outcome.error)
                logger.warn(`timewindow-runner: state issue: ${outcome.error}`);
            if (store.readFailed) {
                // Writes are refused until the file can be read; the scheduler would
                // only fail every claim, so keep the queue but do not start it.
                logger.warn('timewindow-runner: state file is unreadable; scheduler not started');
                canStartScheduler = false;
                return;
            }
            // Apply recovery inside the mutator: `update` may reload the document
            // from disk first (cross-process safety), which would discard recovery
            // mutations applied to the pre-update in-memory state.
            let recovered = 0;
            let paused = 0;
            let failed = 0;
            await store.update((state) => {
                const recovery = recoverAfterRestart(state, now(), {
                    requeueRunning: config.resumeRunningTasks !== false,
                });
                recovered = recovery.requeued.length;
                paused = recovery.paused.length;
                failed = recovery.failed.length;
                // Any handled RUNNING row changed status; persist even when all of
                // them were failed (`resumeRunningTasks: false` reports none queued).
                return recovered > 0 || paused > 0 || failed > 0;
            });
            if (recovered > 0 || paused > 0 || failed > 0) {
                logger.info?.(`timewindow-runner: recovered ${recovered} interrupted task(s), paused ${paused}, failed ${failed}`);
            }
        }
        catch (error) {
            logger.warn(`timewindow-runner: startup failed: ${describeError(error)}`);
        }
        finally {
            // A failed recovery write must not leave the scheduler absent forever.
            if (!disposed && canStartScheduler)
                scheduler.start();
        }
    })();
    return () => {
        disposed = true;
        // Timers stop synchronously inside stop(); awaiting the in-flight tick
        // keeps its final writes ahead of the flush below.
        void (async () => {
            try {
                await scheduler.stop();
            }
            catch {
                // Teardown is best effort.
            }
            for (const dispose of disposers.splice(0).reverse()) {
                try {
                    dispose();
                }
                catch {
                    // Teardown is best effort.
                }
            }
            await store.flush().catch(() => undefined);
        })();
    };
}
