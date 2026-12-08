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
 * messages are plain JSON, so the bundle installs and runs without a build step
 * or a dependency graph of its own.
 */

import { createUserMessage, continuationMessage, normalizeStoredMessage } from '../shared/messages.ts';
import type { QueuedTask } from '../shared/types.ts';
import { RunnerController } from './controller.ts';
import type { AgentLike, GoalsServiceLike, HostContextLike, LoggerLike } from './interceptor.ts';
import { installInterceptor } from './interceptor.ts';
import { DEFAULT_ROUTE_PREFIX, registerRoutes } from './routes.ts';
import type { ConnectionLike, WebServerLike } from './routes.ts';
import { Scheduler, recoverAfterRestart } from './scheduler.ts';
import type { SeedExecutor } from './store.ts';
import { DEFAULT_SEED_EXECUTORS, RunnerStore, describeError } from './store.ts';
import { createTimeWindowTool } from './tool.ts';

export const name = 'dsh-timewindow-runner';

/** The agent registry is the only service this plugin cannot work without. */
export const inject = ['agents'];

interface ServicesLike extends HostContextLike {
  agents: {
    get(sessionId: string): AgentLike | undefined;
    resume(options: { resumeSessionId: string }): Promise<{ agent: AgentLike }>;
  };
  interval?(callback: () => void, delay: number): () => void;
  effect?(factory: () => unknown, label?: string): unknown;
}

export interface TimeWindowRunnerConfig {
  /** Override the state file path (defaults to `$DSH_HOME/timewindow-runner.json`). */
  statePath?: string;
  /** Seed executors used when no state file exists. */
  executors?: SeedExecutor[];
  /** Scheduler polling interval; the spec's default is 15 seconds. */
  tickMs?: number;
  /** `zh` or `en`; drives Host-side labels and notices. */
  language?: 'zh' | 'en';
  /** Replay a task that was interrupted by a Host restart (default true). */
  resumeRunningTasks?: boolean;
  /** Bound on finished tasks kept in the state file. */
  historyLimit?: number;
  /** Absolute route prefix for the Web half. */
  routePrefix?: string;
}

function loggerOf(ctx: ServicesLike): LoggerLike {
  const raw = ctx.logger as
    | { warn?: (...args: unknown[]) => void; info?: (...args: unknown[]) => void }
    | undefined;
  return {
    warn: (message, ...rest) => {
      if (typeof raw?.warn === 'function') raw.warn(message, ...rest.map(stringify));
      else console.warn(message, ...rest);
    },
    info: (message, ...rest) => {
      if (typeof raw?.info === 'function') raw.info(message, ...rest.map(stringify));
    },
  };
}

function stringify(value: unknown): string {
  if (value instanceof Error) return value.stack ?? value.message;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function apply(ctx: ServicesLike, config: TimeWindowRunnerConfig = {}): void {
  const logger = loggerOf(ctx);
  const language = config.language === 'en' ? 'en' : 'zh';
  const routePrefix = config.routePrefix ?? DEFAULT_ROUTE_PREFIX;

  const store = new RunnerStore({
    ...(config.statePath ? { filePath: config.statePath } : {}),
    ...(config.executors ? { seed: config.executors } : { seed: DEFAULT_SEED_EXECUTORS }),
    logger,
  });

  const controller = new RunnerController({
    store,
    now: () => Date.now(),
    language,
    logger,
    ...(config.historyLimit !== undefined ? { historyLimit: config.historyLimit } : {}),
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
    ...(config.tickMs !== undefined ? { intervalMs: config.tickMs } : {}),
    setInterval: (callback, ms) => {
      if (typeof ctx.interval === 'function') return ctx.interval(callback, ms);
      return globalThis.setInterval(callback, ms);
    },
    clearInterval: (handle) => {
      if (typeof handle === 'function') (handle as () => void)();
      else globalThis.clearInterval(handle as ReturnType<typeof setInterval>);
    },
    logger,
  });

  /* -------------------------------------------------------------- *
   * Harness access                                               *
   * -------------------------------------------------------------- */

  function service<T>(key: string): T | undefined {
    try {
      return ctx.get(key) as T | undefined;
    } catch {
      return undefined;
    }
  }

  /** The agent registry, reached the Cordis way (property first, registry second). */
  function agentsService(): ServicesLike['agents'] | undefined {
    const direct = (ctx as { agents?: ServicesLike['agents'] }).agents;
    if (direct && typeof direct.get === 'function') return direct;
    return service<ServicesLike['agents']>('agents');
  }

  function isSessionBusy(sessionId: string): boolean {
    try {
      return agentsService()?.get(sessionId)?.status === 'running';
    } catch {
      return false;
    }
  }

  async function resolveAgent(sessionId: string): Promise<AgentLike> {
    const agents = agentsService();
    if (!agents) throw new Error('agent registry is unavailable');
    const live = agents.get(sessionId);
    if (live) return live;
    const sessionController = service<{ resolveAgent(id: string): Promise<{ agent?: AgentLike; error?: { message?: string } }> }>('sessionController');
    if (sessionController && typeof sessionController.resolveAgent === 'function') {
      const resolved = await sessionController.resolveAgent(sessionId);
      if (resolved?.agent) return resolved.agent;
      if (resolved?.error) throw new Error(resolved.error.message ?? `session ${sessionId} is unavailable`);
    }
    const handle = await agents.resume({ resumeSessionId: sessionId });
    if (!handle?.agent) throw new Error(`session ${sessionId} could not be resumed`);
    return handle.agent;
  }

  async function flushSession(agent: AgentLike): Promise<void> {
    const sessions = service<{ flush?(session: unknown): Promise<unknown> }>('sessions');
    try {
      await sessions?.flush?.(agent.session);
    } catch (error) {
      logger.warn('timewindow-runner: session flush failed', error);
    }
  }

  /** Queue one message and let the driver wake; a stale pending copy is removed first. */
  function deliver(agent: AgentLike, message: { id: string }): void {
    if (typeof agent.followup !== 'function') throw new Error('session agent cannot accept a prompt');
    const inbox = agent.inbox as
      | { nextTurn?: readonly { id: string }[]; remove?(id: string): boolean }
      | undefined;
    try {
      if (inbox?.nextTurn?.some((pending) => pending.id === message.id)) inbox.remove?.(message.id);
    } catch {
      // A missing pending entry is the normal case.
    }
    agent.followup(message);
  }

  /* -------------------------------------------------------------- *
   * Dispatch                                                     *
   * -------------------------------------------------------------- */

  async function dispatchChat(task: QueuedTask): Promise<void> {
    const agent = await resolveAgent(task.sessionId);
    const payload = task.chatPayload ?? { prompt: '' };
    if (task.dispatchMode === 'resume') {
      deliver(agent, continuationMessage(task, language));
      const held = await controller.takeHeldMessages(task.id);
      for (const raw of held) {
        const message = normalizeStoredMessage(raw);
        if (message) deliver(agent, message);
      }
      await flushSession(agent);
      return;
    }

    const stored = payload.message;
    const batch: unknown[] = Array.isArray(stored) ? stored : stored !== undefined ? [stored] : [];
    const messages = batch
      .map((raw) => normalizeStoredMessage(raw))
      .filter((message): message is NonNullable<typeof message> => message !== null);
    if (messages.length === 0) {
      const text = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
      if (text.length === 0) throw new Error('队列中的提示词为空');
      messages.push(createUserMessage(text));
    }
    for (const message of messages) deliver(agent, message);
    await flushSession(agent);
  }

  async function dispatchGoal(task: QueuedTask): Promise<void> {
    const goals = service<GoalsServiceLike>('goals');
    if (!goals || typeof goals.create !== 'function') throw new Error('Goal 子系统未启用，无法执行 Goal 任务');
    const agent = await resolveAgent(task.sessionId);
    const objective = task.goalPayload?.objective ?? '';
    if (objective.trim().length === 0) throw new Error('Goal 目标为空');

    const existing = goals.get(agent);
    if (existing) {
      if (existing.phase === 'active') {
        deliver(agent, continuationMessage(task, language));
        await flushSession(agent);
        return;
      }
      if (existing.phase === 'complete') {
        throw new Error('该会话的 Goal 已经完成，无法继续推进');
      }
      if (typeof goals.resume !== 'function') throw new Error('Goal 服务不支持恢复');
      goals.resume(agent, { id: existing.id, revision: existing.revision });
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
  function effect(factory: () => unknown, label: string): void {
    if (typeof ctx.effect === 'function') {
      ctx.effect(factory, label);
      return;
    }
    const dispose = factory();
    if (typeof dispose === 'function') disposers.push(dispose as () => void);
  }

  const disposers: Array<() => void> = [];

  effect(() => {
    disposers.push(
      installInterceptor({
        ctx,
        controller,
        language,
        logger,
        goals: () => service<GoalsServiceLike>('goals'),
      }),
    );
    return () => {
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose();
        } catch {
          // Teardown is best effort.
        }
      }
    };
  }, 'timewindow-runner: listeners');

  effect(() => {
    const webServer = service<WebServerLike>('webServer');
    if (!webServer || typeof webServer.register !== 'function') return () => undefined;
    const connection = service<ConnectionLike>('connection');
    return registerRoutes({
      controller,
      webServer,
      ...(connection ? { connection } : {}),
      logger,
      language,
      basePath: routePrefix,
    });
  }, 'timewindow-runner: rpc route');

  effect(() => {
    const tools = service<{ register(definition: unknown, options?: unknown): () => void }>('tools');
    if (!tools || typeof tools.register !== 'function') return () => undefined;
    return tools.register(createTimeWindowTool(controller, language));
  }, 'timewindow-runner: agent tool');

  // Load, recover interrupted work, then start the 15-second tick.
  void (async () => {
    const outcome = await store.load();
    if (outcome.error) logger.warn(`timewindow-runner: state issue: ${outcome.error}`);
    const recovery = recoverAfterRestart(store.state, Date.now(), {
      requeueRunning: config.resumeRunningTasks !== false,
    });
    if (recovery.requeued.length > 0 || recovery.paused.length > 0) {
      logger.info?.(
        `timewindow-runner: recovered ${recovery.requeued.length} interrupted task(s), paused ${recovery.paused.length}`,
      );
      await store.update(() => true);
    }
    scheduler.start();
  })().catch((error: unknown) => {
    logger.warn(`timewindow-runner: startup failed: ${describeError(error)}`);
  });

  return () => {
    scheduler.stop();
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose();
      } catch {
        // Teardown is best effort.
      }
    }
    void store.flush();
  };
}
