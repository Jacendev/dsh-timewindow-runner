/**
 * Host integration tests: load the plugin against a fake Cordis context and
 * exercise the real interception, scheduling, RPC, and tool paths.
 */

import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

// The package entry is a thin JavaScript re-export of the compiled host
// half in `dist/`; TypeScript cannot infer types through it without a declaration file.
// @ts-expect-error -- the JS entry has no declaration file
import { apply, inject } from '../index.js';
import { RunnerController } from '../src/host/controller.ts';
import { DEFAULT_ROUTE_PREFIX, registerRoutes } from '../src/host/routes.ts';
import { RunnerStore } from '../src/host/store.ts';

interface FakeAgent {
  id: string;
  status: string;
  followups: Array<{ id: string } & Record<string, unknown>>;
  sent: unknown[];
  session: { id: string };
  inbox: {
    nextTurn: Array<{ id: string }>;
    append(target: string, message: { id: string }): void;
    remove(id: string): boolean;
  };
  followup(message: { id: string }): void;
}

function fakeAgent(id: string): FakeAgent {
  const pending: Array<{ id: string }> = [];
  const agent: FakeAgent = {
    id,
    status: 'idle',
    followups: [],
    sent: [],
    session: { id },
    inbox: {
      nextTurn: pending,
      append(_target, message) {
        pending.push(message);
      },
      remove(messageId) {
        const index = pending.findIndex((entry) => entry.id === messageId);
        if (index === -1) return false;
        pending.splice(index, 1);
        return true;
      },
    },
    followup(message) {
      agent.followups.push(message as never);
      agent.status = 'running';
    },
  };
  return agent;
}

interface FakeContext {
  services: Record<string, unknown>;
  listeners: Map<string, Array<(...args: never[]) => unknown>>;
  disposers: Array<() => void>;
  effects: Array<() => unknown>;
  intervals: Array<{ callback: () => void; delay: number }>;
  logger: { warnings: string[]; infos: string[]; warn(message: string): void; info(message: string): void };
  on(event: string, listener: (...args: never[]) => unknown): () => void;
  get(name: string): unknown;
  effect(factory: () => unknown, label?: string): unknown;
  interval(callback: () => void, delay: number): () => void;
  emit(event: string, ...args: unknown[]): Promise<unknown[]>;
}

function fakeContext(services: Record<string, unknown>): FakeContext {
  const listeners = new Map<string, Array<(...args: never[]) => unknown>>();
  const ctx: FakeContext = {
    services,
    listeners,
    disposers: [],
    effects: [],
    intervals: [],
    logger: {
      warnings: [],
      infos: [],
      warn(message: string) {
        ctx.logger.warnings.push(message);
      },
      info(message: string) {
        ctx.logger.infos.push(message);
      },
    },
    on(event, listener) {
      const bucket = listeners.get(event) ?? [];
      bucket.push(listener);
      listeners.set(event, bucket);
      return () => {
        const current = listeners.get(event) ?? [];
        const index = current.indexOf(listener);
        if (index >= 0) current.splice(index, 1);
      };
    },
    get(serviceName) {
      return services[serviceName];
    },
    effect(factory) {
      const dispose = factory();
      if (typeof dispose === 'function') ctx.disposers.push(dispose as () => void);
      return dispose;
    },
    interval(callback, delay) {
      ctx.intervals.push({ callback, delay });
      return () => undefined;
    },
    async emit(event, ...args) {
      const results: unknown[] = [];
      for (const listener of listeners.get(event) ?? []) {
        results.push(await (listener as (...input: unknown[]) => unknown)(...args));
      }
      return results;
    },
  };
  return ctx;
}

const tempDirs: string[] = [];

async function statePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'twr-host-'));
  tempDirs.push(dir);
  return path.join(dir, 'state.json');
}

after(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function invokeRoute(
  route: { handler: (req: unknown, res: unknown) => unknown },
  url: string,
  body?: unknown,
): Promise<{ status: number; payload: any }> {
  const request = {
    method: body === undefined ? 'GET' : 'POST',
    url,
    headers: {},
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body));
    },
  };
  let status = 200;
  let text = '';
  const response = {
    statusCode: 200,
    setHeader() {
      /* headers are irrelevant here */
    },
    end(payload?: string) {
      status = this.statusCode;
      text = payload ?? '';
    },
  };
  await (route.handler as (req: unknown, res: unknown) => Promise<void>)(request, response);
  return { status, payload: text ? JSON.parse(text) : undefined };
}

interface HostClock {
  now: number;
  set(iso: string): void;
}

interface Harness {
  ctx: FakeContext;
  agent: FakeAgent;
  tools: unknown[];
  routes: Array<{ kind: string; path: string; handler: (req: unknown, res: unknown) => unknown }>;
  clock: HostClock;
  call(op: string, body?: unknown): Promise<{ status: number; payload: any }>;
  close(): Promise<void>;
}

interface HarnessOptions {
  allDayExecutor?: boolean;
  executors?: Array<{
    name: string;
    startTime: string;
    endTime: string;
    dateStart?: string;
    dateEnd?: string;
    timezone?: string;
    defaultOverflowPolicy?: 'pause' | 'continue';
  }>;
  /** Fixed wall-clock time so window decisions are deterministic. */
  now?: string;
  goals?: Record<string, unknown>;
  /** State document written before the plugin boots. */
  preload?: (now: number) => unknown;
  /** Make the state directory read-only after preloading (recovery writes fail). */
  readOnlyDir?: boolean;
}

const DEFAULT_TEST_NOW = '2026-12-08T10:00:00+08:00';

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const agent = fakeAgent('session-1');
  const tools: unknown[] = [];
  const routes: Harness['routes'] = [];
  const clock: HostClock = {
    now: Date.parse(options.now ?? DEFAULT_TEST_NOW),
    set(iso: string) {
      this.now = Date.parse(iso);
    },
  };
  const filePath = await statePath();
  const stateDir = path.dirname(filePath);
  if (options.preload) {
    await writeFile(filePath, JSON.stringify(options.preload(clock.now)), 'utf8');
  }
  if (options.readOnlyDir) {
    await chmod(stateDir, 0o555);
  }
  const ctx = fakeContext({
    agents: {
      get: (id: string) => (id === agent.id ? agent : undefined),
      resume: async () => ({ agent }),
    },
    sessions: { flush: async () => true },
    tools: {
      register(definition: unknown) {
        tools.push(definition);
        return () => undefined;
      },
    },
    webServer: {
      register(route: Harness['routes'][number]) {
        routes.push(route);
        return () => undefined;
      },
    },
    connection: { requestRejection: () => undefined },
    ...(options.goals ? { goals: options.goals } : {}),
  });

  const executors =
    options.executors ??
    (options.allDayExecutor
      ? [{ name: '全天档', startTime: '00:00', endTime: '00:00', timezone: 'Asia/Shanghai', defaultOverflowPolicy: 'pause' as const }]
      : [{ name: '夜间档', startTime: '18:00', endTime: '09:00', timezone: 'Asia/Shanghai', defaultOverflowPolicy: 'pause' as const }]);

  const dispose = apply(ctx as never, {
    statePath: filePath,
    language: 'zh',
    now: () => clock.now,
    executors,
  }) as unknown as () => void;
  // Wait for the asynchronous bootstrap (load + recovery + scheduler start)
  // instead of sleeping a guessed duration: the scheduler registers its
  // interval only after the load settles.
  const deadline = Date.now() + 3000;
  while (ctx.intervals.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  const call = async (op: string, body?: unknown) => {
    const route = routes[0];
    if (!route) throw new Error('route should be registered');
    return invokeRoute(route, `/timewindow-runner/${op}`, body);
  };

  return {
    ctx,
    agent,
    tools,
    routes,
    clock,
    call,
    close: async () => {
      dispose();
      if (options.readOnlyDir) {
        await chmod(stateDir, 0o755).catch(() => undefined);
      }
    },
  };
}

function userMessage(id: string, text: string): { id: string; role: 'user'; content: unknown[]; source: { kind: string } } {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

async function preStep(h: Harness, message: unknown, step = 1): Promise<unknown> {
  const bucket = h.ctx.listeners.get('agent/pre-step') ?? [];
  assert.ok(bucket.length > 0, 'pre-step listener should be installed');
  const listener = bucket[0] as (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>;
  let delegated = false;
  const result = await listener(
    { agent: h.agent, messages: [message], turn: 1, step, signal: { aborted: false } },
    async () => {
      delegated = true;
      return { kind: 'enter', delegated: true };
    },
  );
  return { result, delegated };
}

/** Poll until `check` holds (settlement handlers are fire-and-forget async). */
async function waitForCondition(check: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

async function waitForTaskStatus(h: Harness, status: string, id?: string, timeoutMs = 3000): Promise<boolean> {
  return waitForCondition(async () => {
    const tasks = (await h.call('tasks', { includeFinished: true })).payload.value;
    const task = id ? tasks.find((entry: { id: string }) => entry.id === id) : tasks[0];
    return task?.status === status;
  }, timeoutMs);
}

describe('host plugin', () => {
  it('registers the tool, the RPC route, and the listeners', async () => {
    const h = await harness();
    assert.equal(h.tools.length, 1);
    assert.equal(h.routes.length, 1);
    assert.equal(h.routes[0]?.path, '/timewindow-runner');
    assert.ok(h.ctx.listeners.get('agent/pre-step')?.length);
    assert.ok(h.ctx.listeners.get('agent/status')?.length);
    assert.ok(h.ctx.listeners.get('goal/changed')?.length);
    assert.equal(h.ctx.intervals.length, 1);
    assert.equal(h.ctx.intervals[0]?.delay, 15_000);
    await h.close();
  });

  it('declares the timer service and survives a context where it is unavailable', async () => {
    assert.ok(inject.includes('timer'), 'the scheduler tick uses Cordis\'s timer service');
    const agent = fakeAgent('session-1');
    const ctx = fakeContext({
      agents: {
        get: (id: string) => (id === agent.id ? agent : undefined),
        resume: async () => ({ agent }),
      },
    });
    let intervalReads = 0;
    Object.defineProperty(ctx, 'interval', {
      configurable: true,
      get() {
        intervalReads += 1;
        throw new Error('cannot get property "timer" without inject');
      },
    });
    // A missing logger service must not abort plugin load either.
    Object.defineProperty(ctx, 'logger', {
      configurable: true,
      get() {
        throw new Error('cannot get property "logger" without inject');
      },
    });

    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    let scheduled = 0;
    let cleared = 0;
    globalThis.setInterval = ((_callback: () => void, _ms: number) => {
      scheduled += 1;
      return { unref() {} } as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = (() => {
      cleared += 1;
    }) as typeof clearInterval;
    try {
      const dispose = apply(ctx as never, {
        statePath: await statePath(),
        language: 'zh',
        executors: [
          { name: '夜间档', startTime: '18:00', endTime: '09:00', timezone: 'Asia/Shanghai', defaultOverflowPolicy: 'pause' },
        ],
      }) as unknown as () => void;
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.ok(intervalReads >= 1, 'the scheduler probes the timer service');
      assert.ok(ctx.listeners.get('agent/pre-step')?.length, 'listeners are installed');
      assert.equal(scheduled, 1, 'the scheduler falls back to the host timer');
      dispose();
      assert.equal(cleared, 1, 'dispose clears the fallback timer');
    } finally {
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    }
  });

  it('lets prompts through when the session uses immediate execution', async () => {
    const h = await harness();
    const outcome = (await preStep(h, userMessage('m1', '你好'))) as { delegated: boolean; result: unknown };
    assert.equal(outcome.delegated, true);
    await h.close();
  });

  it('rejects a prompt outside the window and queues it without a model call', async () => {
    const h = await harness();
    const selected = await h.call('select', { sessionId: h.agent.id, executorId: 'tw-1', overflowPolicy: 'pause' });
    assert.equal(selected.payload.ok, true, JSON.stringify(selected.payload));
    const outcome = (await preStep(h, userMessage('m2', '整理今天的提交记录'))) as { delegated: boolean; result: { kind: string } };
    assert.equal(outcome.delegated, false);
    assert.equal(outcome.result.kind, 'reject');

    const state = (await h.call('state')).payload;
    assert.equal(state.ok, true);
    assert.equal(state.value.status.counts.queued, 1);
    const [task] = state.value.status.tasks;
    assert.equal(task.title, '整理今天的提交记录');
    assert.equal(task.status, 'QUEUED_WAITING');
    assert.ok(task.nextRunAt > h.clock.now);
    await h.close();
  });

  it('passes prompts through while the window is open', async () => {
    const h = await harness({ allDayExecutor: true });
    await h.call('select', { sessionId: h.agent.id, executorId: 'tw-1', overflowPolicy: 'pause' });
    const outcome = (await preStep(h, userMessage('m3', '现在可以跑'))) as { delegated: boolean };
    assert.equal(outcome.delegated, true);
    const state = (await h.call('state')).payload;
    assert.equal(state.value.status.counts.total, 0);
    await h.close();
  });

  it('dispatches the queued prompt when its window opens', async () => {
    const h = await harness();
    await h.call('select', { sessionId: h.agent.id, executorId: 'tw-1', overflowPolicy: 'pause' });
    const outcome = (await preStep(h, userMessage('m-open', '窗口开启后执行'))) as { delegated: boolean };
    assert.equal(outcome.delegated, false);
    assert.equal(h.agent.followups.length, 0);

    // Widen the window to all day: the next tick must dispatch the queued prompt.
    const updated = await h.call('update-executor', {
      executor: { id: 'tw-1', name: '夜间档', startTime: '00:00', endTime: '00:00', timezone: 'Asia/Shanghai', defaultOverflowPolicy: 'pause', enabled: true },
    });
    assert.equal(updated.payload.ok, true, JSON.stringify(updated.payload));

    const tick = h.ctx.intervals[0]?.callback;
    assert.ok(tick);
    tick();
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.equal(h.agent.followups.length, 1);
    assert.equal(h.agent.followups[0]?.id, 'm-open', 'the original message is replayed verbatim');
    const tasks = (await h.call('tasks')).payload.value;
    assert.equal(tasks[0]?.status, 'RUNNING');
    await h.close();
  });

  it('serves the state route with executors and selection', async () => {
    const h = await harness();
    const response = await h.call('state', { sessionId: h.agent.id });
    assert.equal(response.status, 200);
    assert.equal(response.payload.ok, true);
    const value = response.payload.value;
    assert.equal(value.selection.executorId, 'immediate');
    assert.equal(value.selection.open, true);
    assert.equal(value.status.executors.length, 1);
    assert.equal(value.status.executors[0].name, '夜间档');
    await h.close();
  });

  it('validates executor input over RPC', async () => {
    const h = await harness();
    const bad = await h.call('create-executor', {
      executor: { name: '坏窗口', startTime: '25:00', endTime: '09:00', timezone: 'Asia/Shanghai', defaultOverflowPolicy: 'pause', enabled: true },
    });
    assert.equal(bad.status, 400);
    assert.match(bad.payload.error, /开始时间无效/);

    const good = await h.call('create-executor', {
      executor: { name: '午间档', startTime: '12:00', endTime: '14:00', timezone: 'Asia/Shanghai', defaultOverflowPolicy: 'continue', enabled: true },
    });
    assert.equal(good.status, 200);
    assert.equal(good.payload.value.name, '午间档');
    const listed = (await h.call('state')).payload.value.status.executors;
    assert.equal(listed.length, 2);
    await h.close();
  });

  it('exposes the agent tool with matching operations', async () => {
    const h = await harness();
    const tool = h.tools[0] as {
      name: string;
      execute(args: unknown, exec: unknown): Promise<{ summary: string }>;
    };
    assert.equal(tool.name, 'timewindow');
    const status = await tool.execute({ action: 'status' }, { agent: h.agent });
    assert.match(status.summary, /queued=0/);
    const created = await tool.execute(
      { action: 'create_executor', name: '工具档', start_time: '01:00', end_time: '02:00', timezone: 'Asia/Shanghai' },
      { agent: h.agent },
    );
    assert.match(created.summary, /工具档/);
    await h.close();
  });

  it('scopes the agent tool to the calling session', async () => {
    const h = await harness({ allDayExecutor: true });
    await h.call('select', { sessionId: h.agent.id, executorId: 'tw-1', overflowPolicy: 'pause' });
    const tool = h.tools[0] as {
      execute(args: unknown, exec: unknown): Promise<{ summary: string; taskId?: string }>;
    };
    const queued = await tool.execute({ action: 'queue', prompt: 'mine' }, { agent: h.agent });
    const taskId = queued.taskId;
    assert.ok(taskId);
    // Another session (or a prompt-injected agent) cannot touch this task.
    await assert.rejects(
      () => tool.execute({ action: 'cancel', task_id: taskId }, { agent: { id: 'other-session' } }),
      /unknown task/,
    );
    await assert.rejects(
      () => tool.execute({ action: 'run_now', task_id: taskId }, { agent: { id: 'other-session' } }),
      /unknown task/,
    );
    const foreign = await tool.execute({ action: 'status' }, { agent: { id: 'other-session' } });
    assert.match(foreign.summary, /queued=0/);
    // No session in the exec context at all: fail closed instead of leaking
    // the global queue.
    await assert.rejects(() => tool.execute({ action: 'status' }, {}), /requires a session/);
    await assert.rejects(() => tool.execute({ action: 'list' }, {}), /requires a session/);
    const own = await tool.execute({ action: 'list' }, { agent: h.agent });
    assert.match(own.summary, /mine|Queued|QUEUED|RUNNING/);
    await h.close();
  });

  it('rejects mutating RPC operations over GET', async () => {
    const h = await harness();
    const response = await h.call('cancel');
    assert.equal(response.status, 405);
    await h.close();
  });

  it('settles a chat task when the agent goes idle', async () => {
    const h = await harness({ allDayExecutor: true });
    await h.call('select', { sessionId: h.agent.id, executorId: 'tw-1', overflowPolicy: 'pause' });
    // Force a queued task in through the tool, then dispatch it with the scheduler.
    const tool = h.tools[0] as { execute(args: unknown, exec: unknown): Promise<{ summary: string }> };
    const queued = await tool.execute({ action: 'queue', prompt: '后台任务' }, { agent: h.agent });
    assert.doesNotMatch((queued as unknown as { summary: string }).summary, /immediate/);
    const taskId = (queued as unknown as { taskId: string }).taskId;
    assert.ok(taskId);
    await h.call('run-now', { taskId });
    assert.equal(h.agent.followups.length >= 1, true);
    await h.ctx.emit('agent/status', { agent: h.agent, status: 'idle' });
    assert.equal(await waitForTaskStatus(h, 'COMPLETED'), true, 'idle settlement must complete the task');
    const finished = (await h.call('tasks', { includeFinished: true })).payload.value;
    assert.equal(finished[0]?.status, 'COMPLETED');
    await h.close();
  });
});
function followupText(message: unknown): string {
  const content = (message as { content?: Array<{ type?: string; text?: string }> } | null)?.content;
  return content?.[0]?.text ?? '';
}

function chatState(now: number): unknown {
  return {
    version: 1,
    activeExecutorIdBySession: {},
    activePolicyBySession: {},
    executors: [
      {
        id: 'tw-1',
        name: '全天档',
        startTime: '00:00',
        endTime: '00:00',
        timezone: 'Asia/Shanghai',
        defaultOverflowPolicy: 'pause',
        enabled: true,
        createdAt: now,
        updatedAt: now,
      },
    ],
    tasks: [
      {
        id: 'task-c',
        sessionId: 'session-1',
        kind: 'chat',
        executorId: 'tw-1',
        overflowPolicy: 'pause',
        status: 'RUNNING',
        chatPayload: { prompt: 'recover me' },
        createdAt: now - 1000,
        seq: 1,
      },
    ],
    seq: 1,
  };
}

function goalState(now: number): unknown {
  return {
    version: 1,
    activeExecutorIdBySession: {},
    activePolicyBySession: {},
    executors: [
      {
        id: 'tw-1',
        name: '全天档',
        startTime: '00:00',
        endTime: '00:00',
        timezone: 'Asia/Shanghai',
        defaultOverflowPolicy: 'pause',
        enabled: true,
        createdAt: now,
        updatedAt: now,
      },
    ],
    tasks: [
      {
        id: 'task-g',
        sessionId: 'session-1',
        kind: 'goal',
        executorId: 'tw-1',
        overflowPolicy: 'pause',
        status: 'RUNNING',
        goalPayload: { objective: 'ship the release', goalId: 'g1' },
        createdAt: now - 1000,
        seq: 1,
      },
    ],
    seq: 1,
  };
}

describe('fixed regressions', () => {
  it('lets a manual "run now" task run outside its window', async () => {
    const h = await harness();
    await h.call('select', { sessionId: h.agent.id, executorId: 'tw-1', overflowPolicy: 'pause' });
    const parked = (await preStep(h, userMessage('m1', '立即执行我'))) as {
      delegated: boolean;
      result: { kind: string };
    };
    assert.equal(parked.delegated, false);
    assert.equal(parked.result.kind, 'reject');
    const queued = (await h.call('tasks')).payload.value[0];
    assert.equal(queued.status, 'QUEUED_WAITING');

    const dispatched = await h.call('run-now', { taskId: queued.id });
    assert.equal(dispatched.payload.ok, true, JSON.stringify(dispatched.payload));
    assert.equal(h.agent.followups.length, 1);

    const first = (await preStep(h, h.agent.followups[0])) as { delegated: boolean };
    assert.equal(first.delegated, true, 'the gate must admit the manually dispatched prompt');
    const second = (await preStep(
      h,
      { id: 'tool-1', role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'tool' } },
      2,
    )) as { delegated: boolean };
    assert.equal(second.delegated, true, 'the manual override lasts for the whole run');

    const running = (await h.call('tasks')).payload.value.find((task: { id: string }) => task.id === queued.id);
    assert.equal(running?.status, 'RUNNING');
    h.agent.status = 'idle';
    await h.ctx.emit('agent/status', { agent: h.agent, status: 'idle' });
    assert.equal(await waitForTaskStatus(h, 'COMPLETED', queued.id), true, 'idle settlement must complete the task');
    const finished = (await h.call('tasks', { includeFinished: true })).payload.value.find(
      (task: { id: string }) => task.id === queued.id,
    );
    assert.equal(finished?.status, 'COMPLETED');
    await h.close();
  });

  it('replays the prompt when the window closes before the first step', async () => {
    const h = await harness({
      now: '2026-12-08T13:00:00+08:00',
      executors: [
        { name: '午间档', startTime: '12:00', endTime: '14:00', timezone: 'Asia/Shanghai', defaultOverflowPolicy: 'pause' },
      ],
    });
    await h.call('select', { sessionId: h.agent.id, executorId: 'tw-1', overflowPolicy: 'pause' });
    const tool = h.tools[0] as {
      execute(args: unknown, exec: unknown): Promise<{ taskId?: string }>;
    };
    const queued = await tool.execute({ action: 'queue', prompt: '原始提示词' }, { agent: h.agent });
    assert.ok(queued.taskId);
    assert.equal(h.agent.followups.length, 1);
    assert.equal(followupText(h.agent.followups[0]), '原始提示词');

    // The window closes before the agent loop reaches its first pre-step.
    h.clock.set('2026-12-08T15:00:00+08:00');
    const gated = (await preStep(h, h.agent.followups[0])) as { delegated: boolean };
    assert.equal(gated.delegated, false);
    const paused = (await h.call('tasks')).payload.value.find(
      (task: { id: string }) => task.id === queued.taskId,
    );
    assert.equal(paused?.status, 'PAUSED_OUT_OF_WINDOW');

    h.agent.status = 'idle';
    h.clock.set('2026-12-09T12:00:00+08:00');
    h.ctx.intervals[0]?.callback();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.agent.followups.length, 2);
    assert.equal(
      followupText(h.agent.followups[1]),
      '原始提示词',
      'a task that never ran replays its prompt instead of a continuation message',
    );
    const running = (await h.call('tasks')).payload.value.find(
      (task: { id: string }) => task.id === queued.taskId,
    );
    assert.equal(running?.status, 'RUNNING');
    await h.close();
  });

  it('parks a started chat task at the checkpoint and keeps its steering input', async () => {
    const h = await harness({
      now: '2026-12-08T13:00:00+08:00',
      executors: [
        { name: '午间档', startTime: '12:00', endTime: '14:00', timezone: 'Asia/Shanghai', defaultOverflowPolicy: 'pause' },
      ],
    });
    await h.call('select', { sessionId: h.agent.id, executorId: 'tw-1', overflowPolicy: 'pause' });
    const tool = h.tools[0] as {
      execute(args: unknown, exec: unknown): Promise<{ taskId?: string }>;
    };
    const queued = await tool.execute({ action: 'queue', prompt: '原始任务' }, { agent: h.agent });
    assert.ok(queued.taskId);
    assert.equal(followupText(h.agent.followups[0]), '原始任务');

    // The first model step is admitted: the task has started work.
    const first = (await preStep(h, h.agent.followups[0])) as { delegated: boolean };
    assert.equal(first.delegated, true);

    // The window closes, and the user adds a steering message at the next
    // checkpoint. It is parked for the resume instead of being dropped.
    h.clock.set('2026-12-08T15:00:00+08:00');
    const steering = userMessage('steer-1', '补充要求');
    const gated = (await preStep(h, steering, 2)) as { delegated: boolean };
    assert.equal(gated.delegated, false);
    const paused = (await h.call('tasks')).payload.value.find(
      (task: { id: string }) => task.id === queued.taskId,
    );
    assert.equal(paused?.status, 'PAUSED_OUT_OF_WINDOW');

    h.agent.status = 'idle';
    h.clock.set('2026-12-09T12:00:00+08:00');
    h.ctx.intervals[0]?.callback();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.agent.followups.length, 3, 'replay, continuation, then the held steering');
    assert.match(followupText(h.agent.followups[1]), /上一个时间窗口/);
    assert.equal(followupText(h.agent.followups[2]), '补充要求');
    await h.close();
  });

  it('re-arms an active but disarmed Goal after a restart', async () => {
    const calls = { resume: 0 };
    const view = {
      id: 'g1',
      revision: 4,
      objective: 'ship the release',
      phase: 'active',
      maxGoalRounds: 10,
      roundsStarted: 1,
      activation: 'disarmed',
      createdAt: 1,
      updatedAt: 1,
    };
    const h = await harness({
      allDayExecutor: true,
      goals: {
        get: () => view,
        create: () => {
          throw new Error('create must not be called for an existing Goal');
        },
        resume: () => {
          calls.resume += 1;
          return { ...view, activation: 'armed' };
        },
        pause: () => ({ ...view, phase: 'paused' }),
      },
      preload: (at) => goalState(at),
    });
    assert.equal(await waitForCondition(() => calls.resume === 1), true, 'a disarmed active Goal must be resumed');
    assert.equal(h.agent.followups.length, 0, 're-arming must not add a competing prompt');
    const tasks = (await h.call('tasks')).payload.value;
    assert.equal(tasks[0]?.status, 'RUNNING');
    await h.close();
  });

  it('starts the scheduler even when the recovery write fails', async (t: { skip(reason?: string): void }) => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      t.skip('permission checks do not apply to root');
      return;
    }
    const h = await harness({
      allDayExecutor: true,
      readOnlyDir: true,
      preload: (at) => chatState(at),
    });
    assert.equal(h.ctx.intervals.length, 1, 'the scheduler must still start');
    assert.ok(
      h.ctx.logger.warnings.some((line) => line.includes('startup failed')),
      h.ctx.logger.warnings.join('\n'),
    );
    await h.close();
  });

  it('cancels a Goal task when its Goal is cleared', async () => {
    const view = {
      id: 'g1',
      revision: 4,
      objective: 'ship the release',
      phase: 'active',
      maxGoalRounds: 10,
      roundsStarted: 1,
      activation: 'armed',
      createdAt: 1,
      updatedAt: 1,
    };
    const h = await harness({
      allDayExecutor: true,
      goals: {
        get: () => view,
        create: () => {
          throw new Error('create must not be called');
        },
        resume: () => view,
        pause: () => ({ ...view, phase: 'paused' }),
      },
      preload: (at) => goalState(at),
    });
    assert.equal(await waitForCondition(() => h.agent.followups.length === 1), true, 'the running Goal task was dispatched');
    await h.ctx.emit('goal/changed', {
      agent: h.agent,
      change: { operation: 'clear', cleared: { id: 'g1', revision: 5 }, clearedAt: 1 },
    });
    assert.equal(await waitForTaskStatus(h, 'CANCELLED'), true, 'clearing the Goal must cancel its task');
    const finished = (await h.call('tasks', { includeFinished: true })).payload.value;
    assert.equal(finished[0]?.status, 'CANCELLED');
    await h.close();
  });
});

describe('date ranges', () => {
  const rangedNoon = (policy: 'pause' | 'continue') => [
    {
      name: '日期午间档',
      startTime: '12:00',
      endTime: '14:00',
      timezone: 'Asia/Shanghai',
      defaultOverflowPolicy: policy,
      dateStart: '2026-12-01',
      dateEnd: '2026-12-05',
    },
  ];

  it('queues a prompt before the range and dispatches it when the range opens', async () => {
    const h = await harness({ now: '2026-11-30T13:00:00+08:00', executors: rangedNoon('pause') });
    await h.call('select', { sessionId: h.agent.id, executorId: 'tw-1', overflowPolicy: 'pause' });
    // 13:00 is inside the daily window, but 2026-11-30 is before the range.
    const outcome = (await preStep(h, userMessage('m-before', '范围外任务'))) as { delegated: boolean };
    assert.equal(outcome.delegated, false);
    const queued = (await h.call('tasks')).payload.value[0];
    assert.equal(queued.status, 'QUEUED_WAITING');
    assert.equal(queued.nextRunAt, Date.parse('2026-12-01T12:00:00+08:00'));

    h.clock.set('2026-12-01T12:00:00+08:00');
    h.ctx.intervals[0]?.callback();
    assert.equal(await waitForCondition(() => h.agent.followups.length === 1), true, 'dispatched at the range opening');
    assert.equal(followupText(h.agent.followups[0]), '范围外任务');
    await h.close();
  });

  it('parks a pause task past the range end and never auto-resumes it', async () => {
    const h = await harness({ now: '2026-12-05T13:00:00+08:00', executors: rangedNoon('pause') });
    await h.call('select', { sessionId: h.agent.id, executorId: 'tw-1', overflowPolicy: 'pause' });
    const tool = h.tools[0] as { execute(args: unknown, exec: unknown): Promise<{ taskId?: string }> };
    const queued = await tool.execute({ action: 'queue', prompt: '跨范围任务' }, { agent: h.agent });
    assert.ok(queued.taskId);
    assert.equal(h.agent.followups.length, 1);
    const first = (await preStep(h, h.agent.followups[0])) as { delegated: boolean };
    assert.equal(first.delegated, true, 'the first step started inside the range');

    // The daily time is inside the window again, but the date range has passed.
    h.clock.set('2026-12-06T12:00:00+08:00');
    const gated = (await preStep(h, userMessage('steer-range', '补充要求'), 2)) as { delegated: boolean };
    assert.equal(gated.delegated, false, 'the checkpoint parks the task past dateEnd');
    const paused = (await h.call('tasks')).payload.value.find((task: { id: string }) => task.id === queued.taskId);
    assert.equal(paused?.status, 'PAUSED_OUT_OF_WINDOW');
    assert.match(paused?.lastError ?? '', /日期范围/);
    assert.equal(paused?.nextRunAt, null, 'no automatic resume is scheduled past the range');

    h.agent.status = 'idle';
    h.clock.set('2026-12-07T12:00:00+08:00');
    h.ctx.intervals[0]?.callback();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.agent.followups.length, 1, 'the task stays stopped until a human intervenes');

    // Manual run-now is that intervention: continuation plus the held steering.
    const resumed = await h.call('run-now', { taskId: queued.taskId });
    assert.equal(resumed.payload.ok, true, JSON.stringify(resumed.payload));
    assert.equal(h.agent.followups.length, 3, 'continuation and held steering are delivered');
    assert.equal(followupText(h.agent.followups[2]), '补充要求');
    await h.close();
  });

  it('lets a continue task finish past the range end', async () => {
    const h = await harness({ now: '2026-12-05T13:00:00+08:00', executors: rangedNoon('continue') });
    await h.call('select', { sessionId: h.agent.id, executorId: 'tw-1', overflowPolicy: 'continue' });
    const tool = h.tools[0] as { execute(args: unknown, exec: unknown): Promise<{ taskId?: string }> };
    const queued = await tool.execute({ action: 'queue', prompt: '跑完任务' }, { agent: h.agent });
    assert.ok(queued.taskId);
    assert.equal(h.agent.followups.length, 1);
    const first = (await preStep(h, h.agent.followups[0])) as { delegated: boolean };
    assert.equal(first.delegated, true);

    h.clock.set('2026-12-06T12:00:00+08:00');
    const second = (await preStep(h, userMessage('steer-cont', '继续'), 2)) as { delegated: boolean };
    assert.equal(second.delegated, true, 'continue runs to the end, past the date range');
    const running = (await h.call('tasks')).payload.value.find((task: { id: string }) => task.id === queued.taskId);
    assert.equal(running?.status, 'RUNNING');
    await h.close();
  });

  it('creates and updates ranged executors through the agent tool', async () => {
    const h = await harness();
    const tool = h.tools[0] as {
      execute(args: unknown, exec: unknown): Promise<{ summary: string; executorId?: string }>;
    };
    const created = await tool.execute(
      {
        action: 'create_executor',
        name: '日期档',
        start_time: '12:00',
        end_time: '14:00',
        timezone: 'Asia/Shanghai',
        start_date: '2026-12-01',
        end_date: '2026-12-05',
      },
      { agent: h.agent },
    );
    assert.match(created.summary, /2026-12-01 至 2026-12-05/);
    const id = created.executorId;
    assert.ok(id);
    const executorOf = async () =>
      (await h.call('state')).payload.value.status.executors.find((entry: { id: string }) => entry.id === id);
    assert.equal((await executorOf()).dateStart, '2026-12-01');
    assert.equal((await executorOf()).dateEnd, '2026-12-05');

    // Omitting the dates on update keeps them; "" clears only that bound.
    await tool.execute({ action: 'update_executor', executor_id: id, name: '日期档改名' }, { agent: h.agent });
    assert.equal((await executorOf()).dateStart, '2026-12-01', 'omitted start_date is kept on update');
    assert.equal((await executorOf()).dateEnd, '2026-12-05', 'omitted end_date is kept on update');
    await tool.execute({ action: 'update_executor', executor_id: id, end_date: '' }, { agent: h.agent });
    assert.equal((await executorOf()).dateStart, '2026-12-01');
    assert.equal((await executorOf()).dateEnd, undefined, 'empty end_date clears the bound');

    await assert.rejects(
      () =>
        tool.execute(
          {
            action: 'create_executor',
            name: '倒置档',
            start_time: '12:00',
            end_time: '14:00',
            timezone: 'Asia/Shanghai',
            start_date: '2026-12-05',
            end_date: '2026-12-01',
          },
          { agent: h.agent },
        ),
      /开始日期不能晚于结束日期/,
    );
    await h.close();
  });

  it('parks a Goal armed before the range and resumes it when the range opens', async () => {
    const view = { id: 'g-range', revision: 1, objective: '范围外 Goal', phase: 'active', maxGoalRounds: 5 };
    const calls = { pause: 0 };
    const h = await harness({
      // Inside the daily time, before the first in-range date.
      now: '2026-11-30T13:00:00+08:00',
      executors: rangedNoon('pause'),
      goals: {
        get: () => view,
        create: () => {
          throw new Error('create must not be called for an armed Goal');
        },
        pause: () => {
          calls.pause += 1;
          return { ...view, phase: 'paused' };
        },
        resume: () => view,
      },
    });
    await h.call('select', { sessionId: h.agent.id, executorId: 'tw-1', overflowPolicy: 'pause' });
    await h.ctx.emit('goal/changed', { agent: h.agent, change: { operation: 'create', goal: view } });
    assert.equal(await waitForTaskStatus(h, 'QUEUED_WAITING'), true, 'the Goal is parked before the range');
    assert.equal(calls.pause, 1, 'the Goal service is paused so no round starts');

    h.agent.status = 'idle';
    h.clock.set('2026-12-01T12:00:00+08:00');
    h.ctx.intervals[0]?.callback();
    assert.equal(await waitForCondition(() => h.agent.followups.length === 1), true, 'resumed when the range opens');
    await h.close();
  });
});

describe('route registration', () => {
  it('normalizes a trailing slash in the route prefix', async () => {
    const store = new RunnerStore({ memoryOnly: true, now: () => Date.parse(DEFAULT_TEST_NOW) });
    await store.load();
    const controller = new RunnerController({ store, now: () => Date.parse(DEFAULT_TEST_NOW) });
    const routes: Array<{ path: string; handler: (req: unknown, res: unknown) => unknown }> = [];
    const dispose = registerRoutes({
      controller,
      webServer: {
        register(route: { kind: string; path: string; handler: (req: unknown, res: unknown) => unknown }) {
          routes.push(route);
          return () => undefined;
        },
      } as never,
      connection: { requestRejection: () => undefined },
      basePath: '/timewindow-runner/',
    });
    assert.equal(routes[0]?.path, '/timewindow-runner');
    const response = await invokeRoute(routes[0]!, '/timewindow-runner/tasks');
    assert.equal(response.status, 200);
    assert.equal(response.payload?.ok, true);
    assert.deepEqual(response.payload?.value, []);
    dispose();
  });

  it('rejects requests when the connection fence is missing', async () => {
    const store = new RunnerStore({ memoryOnly: true, now: () => Date.parse(DEFAULT_TEST_NOW) });
    await store.load();
    const controller = new RunnerController({ store, now: () => Date.parse(DEFAULT_TEST_NOW) });
    const routes: Array<{ path: string; handler: (req: unknown, res: unknown) => unknown }> = [];
    const dispose = registerRoutes({
      controller,
      webServer: {
        register(route: { kind: string; path: string; handler: (req: unknown, res: unknown) => unknown }) {
          routes.push(route);
          return () => undefined;
        },
      } as never,
    });
    const response = await invokeRoute(routes[0]!, `${DEFAULT_ROUTE_PREFIX}/state`);
    assert.equal(response.status, 403);
    dispose();
  });
});

describe('connection fence across DSH releases', () => {
  async function routeWith(connection: unknown, basePath = DEFAULT_ROUTE_PREFIX) {
    const store = new RunnerStore({ memoryOnly: true, now: () => Date.parse(DEFAULT_TEST_NOW) });
    await store.load();
    const controller = new RunnerController({ store, now: () => Date.parse(DEFAULT_TEST_NOW) });
    const routes: Array<{ auth?: string; path: string; handler: (req: unknown, res: unknown) => unknown }> = [];
    const dispose = registerRoutes({
      controller,
      webServer: {
        register(route: { kind: string; path: string; auth?: string; handler: (req: unknown, res: unknown) => unknown }) {
          routes.push(route);
          return () => undefined;
        },
      } as never,
      ...(connection === undefined ? {} : { connection: connection as never }),
      basePath,
    });
    return { route: routes[0]!, dispose };
  }

  it('leaves admission to the 0.3.0-rc.1 route policy instead of calling admit()', async () => {
    // 0.3 declares `auth: 'required'` on the route, so the web server has already
    // admitted the request. `admit()` must not be called from the handler: it
    // resolves `connection.authentication`, which a third-party plugin does not
    // inject, so the call throws and would refuse every valid request.
    const { route, dispose } = await routeWith({
      admit() {
        throw new Error('admit must not be called from the handler');
      },
    });
    const response = await invokeRoute(route, `${DEFAULT_ROUTE_PREFIX}/tasks`);
    assert.equal(response.status, 200);
    assert.equal(response.payload?.ok, true);
    dispose();
  });

  it('falls back to the 0.2.2-rc.5 `requestRejection()` API', async () => {
    const { route, dispose } = await routeWith({ requestRejection: () => 401 });
    assert.equal((await invokeRoute(route, `${DEFAULT_ROUTE_PREFIX}/state`)).status, 401);
    const allowed = await routeWith({ requestRejection: () => undefined });
    assert.equal((await invokeRoute(allowed.route, `${DEFAULT_ROUTE_PREFIX}/state`)).status, 200);
    allowed.dispose();
    dispose();
  });

  it('resolves the Connection service per request so a late mount still authenticates', async () => {
    let connection: unknown;
    const { route, dispose } = await routeWith(() => connection as never);
    assert.equal(
      (await invokeRoute(route, `${DEFAULT_ROUTE_PREFIX}/state`)).status,
      403,
      'an unmounted fence fails closed',
    );
    connection = { requestRejection: () => 401 as const };
    assert.equal((await invokeRoute(route, `${DEFAULT_ROUTE_PREFIX}/state`)).status, 401);
    connection = { requestRejection: () => undefined };
    assert.equal((await invokeRoute(route, `${DEFAULT_ROUTE_PREFIX}/state`)).status, 200);
    dispose();
  });

  it('refuses when the fence exposes no admission method at all', async () => {
    const { route, dispose } = await routeWith({});
    assert.equal((await invokeRoute(route, `${DEFAULT_ROUTE_PREFIX}/state`)).status, 403);
    dispose();
  });

  it('marks the route as authentication-required for 0.3.0-rc.1 route policy', async () => {
    const { route, dispose } = await routeWith({ requestRejection: () => undefined });
    assert.equal(route.auth, 'required');
    dispose();
  });
});

describe('deferred service acquisition', () => {
  async function bootWithInject(): Promise<{
    services: Record<string, unknown>;
    pending: Array<{ dependencies: string[]; run: () => void }>;
    routes: Array<{ path: string }>;
    tools: unknown[];
    close: () => Promise<void>;
  }> {
    const agent = fakeAgent('session-1');
    const services: Record<string, unknown> = {
      agents: { get: (id: string) => (id === agent.id ? agent : undefined), resume: async () => ({ agent }) },
      sessions: { flush: async () => true },
    };
    const routes: Array<{ path: string }> = [];
    const tools: unknown[] = [];
    const ctx = fakeContext(services);
    const pending: Array<{ dependencies: string[]; run: () => void }> = [];
    (ctx as unknown as { inject: unknown }).inject = (dependencies: string[], callback: (scoped: FakeContext) => void) => {
      pending.push({ dependencies, run: () => callback(ctx) });
    };
    const filePath = await statePath();
    const dispose = apply(ctx as never, {
      statePath: filePath,
      language: 'zh',
      now: () => Date.parse(DEFAULT_TEST_NOW),
      executors: [
        { name: '夜间档', startTime: '18:00', endTime: '09:00', timezone: 'Asia/Shanghai', defaultOverflowPolicy: 'pause' as const },
      ],
    }) as unknown as () => void;
    const deadline = Date.now() + 3000;
    while (ctx.intervals.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return {
      services,
      pending,
      routes,
      tools,
      close: async () => {
        dispose();
        await new Promise((resolve) => setTimeout(resolve, 20));
      },
    };
  }

  it('waits for the web server and the tool registry instead of probing once at apply', async () => {
    const harness = await bootWithInject();
    assert.equal(harness.routes.length, 0, 'the route waits for webServer');
    assert.equal(harness.tools.length, 0, 'the tool waits for tools');
    assert.deepEqual(
      harness.pending.map((entry) => entry.dependencies).sort(),
      [['tools'], ['webServer']],
      'one deferred registration per late service',
    );

    harness.services.webServer = {
      register(route: { path: string }) {
        harness.routes.push(route);
        return () => undefined;
      },
    };
    harness.services.tools = {
      register(definition: unknown) {
        harness.tools.push(definition);
        return () => undefined;
      },
    };
    for (const entry of harness.pending.splice(0)) entry.run();

    assert.equal(harness.routes.length, 1, 'the route registers once its service mounts');
    assert.equal(harness.routes[0]?.path, DEFAULT_ROUTE_PREFIX);
    assert.equal(harness.tools.length, 1, 'the tool registers once its service mounts');
    assert.equal((harness.tools[0] as { name: string }).name, 'timewindow');
    await harness.close();
  });

  it('keeps the plugin loadable when a deferred service never mounts', async () => {
    const harness = await bootWithInject();
    assert.equal(harness.routes.length, 0);
    // No service is ever mounted: the deferred callbacks stay pending and the
    // plugin still tears down cleanly.
    await harness.close();
    assert.equal(harness.pending.length, 2);
  });
});
