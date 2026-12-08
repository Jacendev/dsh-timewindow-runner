/**
 * Host integration tests: load the plugin against a fake Cordis context and
 * exercise the real interception, scheduling, RPC, and tool paths.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { apply } from '../index.js';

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

interface Harness {
  ctx: FakeContext;
  agent: FakeAgent;
  tools: unknown[];
  routes: Array<{ kind: string; path: string; handler: (req: unknown, res: unknown) => unknown }>;
  call(op: string, body?: unknown): Promise<{ status: number; payload: any }>;
  close(): Promise<void>;
}

async function harness(options: { allDayExecutor?: boolean } = {}): Promise<Harness> {
  const agent = fakeAgent('session-1');
  const tools: unknown[] = [];
  const routes: Harness['routes'] = [];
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
  });

  const dispose = apply(ctx as never, {
    statePath: await statePath(),
    language: 'zh',
    ...(options.allDayExecutor
      ? { executors: [{ name: '全天档', startTime: '00:00', endTime: '00:00', timezone: 'Asia/Shanghai', defaultOverflowPolicy: 'pause' as const }] }
      : { executors: [{ name: '夜间档', startTime: '18:00', endTime: '09:00', timezone: 'Asia/Shanghai', defaultOverflowPolicy: 'pause' as const }] }),
  }) as unknown as () => void;
  // Let the asynchronous bootstrap (load + recovery + scheduler start) settle.
  await new Promise((resolve) => setTimeout(resolve, 30));

  const call = async (op: string, body?: unknown) => {
    const route = routes[0];
    assert.ok(route, 'route should be registered');
    const request = {
      method: body === undefined ? 'GET' : 'POST',
      url: `/timewindow-runner/${op}`,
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
  };

  return { ctx, agent, tools, routes, call, close: async () => dispose() };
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
    assert.ok(task.nextRunAt > Date.now());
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
    const finished = (await h.call('tasks', { includeFinished: true })).payload.value;
    assert.equal(finished[0]?.status, 'COMPLETED');
    await h.close();
  });
});