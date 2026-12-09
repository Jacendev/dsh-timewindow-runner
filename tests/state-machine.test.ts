/**
 * State-machine tests: queueing outside the window, window-open dispatch,
 * checkpoint pauses, restart recovery, store durability, and manual controls.
 *
 * The controller and scheduler run against an injected clock and an injected
 * dispatcher, so no Harness process is needed.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, utimes, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { RunnerController } from '../src/host/controller.ts';
import {
  MAX_BOUNDARY_DELAY_MS,
  Scheduler,
  countByStatus,
  markDispatched,
  nextDispatchAt,
  recoverAfterRestart,
  selectDispatchable,
  sortTasks,
} from '../src/host/scheduler.ts';
import { RunnerStore, defaultStatePath, normalizeState } from '../src/host/store.ts';
import type { QueuedTask } from '../src/shared/types.ts';

const SHANGHAI = 'Asia/Shanghai';

function shanghai(wall: string): number {
  return Date.parse(`${wall}+08:00`);
}

const tempDirs: string[] = [];

async function tempStatePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'twr-'));
  tempDirs.push(dir);
  return path.join(dir, 'timewindow-runner.json');
}

after(async () => {
  const { rm } = await import('node:fs/promises');
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Harness {
  store: RunnerStore;
  controller: RunnerController;
  scheduler: Scheduler;
  clock: { now: number; set(wall: string): void };
  dispatches: QueuedTask[];
  busy: Set<string>;
}

async function harness(options: { filePath?: string; seed?: boolean } = {}): Promise<Harness> {
  const clock = {
    now: shanghai('2026-12-08T10:00:00'),
    set(wall: string) {
      this.now = shanghai(wall);
    },
  };
  const store = new RunnerStore({
    filePath: options.filePath ?? (await tempStatePath()),
    now: () => clock.now,
    ...(options.seed === false
      ? { seed: [] }
      : {
          seed: [
            {
              name: '夜间错峰档',
              startTime: '18:00',
              endTime: '09:00',
              timezone: SHANGHAI,
              defaultOverflowPolicy: 'pause' as const,
            },
            {
              name: '午间档',
              startTime: '12:00',
              endTime: '14:00',
              timezone: SHANGHAI,
              defaultOverflowPolicy: 'continue' as const,
            },
          ],
        }),
  });
  await store.load();
  const dispatches: QueuedTask[] = [];
  const busy = new Set<string>();
  const controller = new RunnerController({
    store,
    now: () => clock.now,
    hooks: {
      isSessionBusy: (sessionId) => busy.has(sessionId),
      dispatchChat: async (task) => {
        dispatches.push({ ...task });
      },
      dispatchGoal: async (task) => {
        dispatches.push({ ...task });
      },
    },
  });
  const scheduler = new Scheduler({
    getState: () => store.state,
    update: (mutator) => store.update(mutator),
    now: () => clock.now,
    isSessionBusy: (sessionId) => busy.has(sessionId),
    dispatcher: {
      dispatchChat: async (task) => {
        dispatches.push({ ...task });
      },
      dispatchGoal: async (task) => {
        dispatches.push({ ...task });
      },
    },
  });
  return { store, controller, scheduler, clock, dispatches, busy };
}

function executorId(harness: Harness, name: string): string {
  const executor = harness.store.state.executors.find((entry) => entry.name === name);
  assert.ok(executor, `executor ${name} should exist`);
  return executor.id;
}

describe('store', () => {
  it('seeds default executors and persists the document', async () => {
    const filePath = await tempStatePath();
    const store = new RunnerStore({ filePath, now: () => shanghai('2026-12-08T10:00:00') });
    const outcome = await store.load();
    assert.equal(outcome.restored, false);
    assert.equal(store.state.executors.length, 1);
    assert.equal(store.state.executors[0]?.startTime, '18:00');

    const onDisk = JSON.parse(await readFile(filePath, 'utf8')) as { version: number; executors: unknown[] };
    assert.equal(onDisk.version, 1);
    assert.equal(onDisk.executors.length, 1);
  });

  it('restores a previously written document', async () => {
    const filePath = await tempStatePath();
    const first = new RunnerStore({ filePath, now: () => 1 });
    await first.load();
    await first.update((state) => {
      state.activeExecutorIdBySession['s1'] = state.executors[0]!.id;
      return true;
    });
    const second = new RunnerStore({ filePath, now: () => 2 });
    const outcome = await second.load();
    assert.equal(outcome.restored, true);
    assert.equal(second.state.activeExecutorIdBySession['s1'], first.state.executors[0]!.id);
  });

  it('moves a corrupt document aside and rebuilds defaults', async () => {
    const filePath = await tempStatePath();
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, '{ not json', 'utf8');
    const warnings: string[] = [];
    const store = new RunnerStore({
      filePath,
      now: () => shanghai('2026-12-08T10:00:00'),
      logger: { warn: (message) => warnings.push(message) },
    });
    const outcome = await store.load();
    assert.equal(outcome.recovered, true);
    assert.equal(store.state.executors.length, 1);
    assert.ok(warnings.some((line) => line.includes('corrupt')));
    const repaired = JSON.parse(await readFile(filePath, 'utf8')) as { version: number };
    assert.equal(repaired.version, 1);
  });

  it('quarantines valid JSON of the wrong shape instead of silently reseeding', async () => {
    const filePath = await tempStatePath();
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, '[]', 'utf8');
    const store = new RunnerStore({ filePath, now: () => shanghai('2026-12-08T10:00:00') });
    const outcome = await store.load();
    assert.equal(outcome.recovered, true);
    assert.equal(store.state.executors.length, 1);
    const siblings = await readdir(path.dirname(filePath));
    assert.ok(siblings.some((name) => name.includes('.corrupt-')), 'wrong-shape document is preserved');
    assert.equal(await readFile(filePath, 'utf8').then((text) => JSON.parse(text).version), 1);
  });

  it('rolls back in-memory mutations when a mutator bails or throws', async () => {
    const filePath = await tempStatePath();
    const store = new RunnerStore({ filePath, now: () => 1 });
    await store.load();
    await store.update((state) => {
      state.seq = 999;
      return false;
    });
    assert.equal(store.state.seq, 0);
    await assert.rejects(() =>
      store.update((state) => {
        state.seq = 555;
        throw new Error('boom');
      }),
    );
    assert.equal(store.state.seq, 0);
    const onDisk = JSON.parse(await readFile(filePath, 'utf8')) as { seq: number };
    assert.equal(onDisk.seq, 0);
  });

  it('degrades snapshot-lessly instead of failing when state holds uncloneable values', async () => {
    const store = new RunnerStore({ memoryOnly: true, now: () => 1 });
    await store.load();
    store.state.tasks.push({
      id: 'poison',
      sessionId: 's',
      kind: 'chat',
      executorId: 'immediate',
      overflowPolicy: 'pause',
      status: 'QUEUED_WAITING',
      createdAt: 1,
      chatPayload: { prompt: 'x', message: { fn: () => 1 } },
    });
    // structuredClone fails on the function value: update must still apply.
    await store.update((state) => {
      state.seq = 42;
      return true;
    });
    assert.equal(store.state.seq, 42);
  });

  it('recovers automatically once a corrupted state file is valid again', async () => {
    const filePath = await tempStatePath();
    const store = new RunnerStore({ filePath, now: () => 1 });
    await store.load();
    const valid = await readFile(filePath, 'utf8');
    await writeFile(filePath, '{ externally broken', 'utf8');
    await assert.rejects(() => store.update(() => true), /refusing to overwrite/);
    assert.equal(store.readFailed, true);
    await writeFile(filePath, valid, 'utf8');
    await store.update((state) => {
      state.seq = 7;
      return true;
    });
    assert.equal(store.readFailed, false);
    assert.equal(JSON.parse(await readFile(filePath, 'utf8')).seq, 7);
  });

  it('refuses to overwrite an externally corrupted file on reload', async () => {
    const filePath = await tempStatePath();
    const store = new RunnerStore({ filePath, now: () => 1 });
    await store.load();
    await writeFile(filePath, '{ externally broken', 'utf8');
    await assert.rejects(() => store.update(() => true), /refusing to overwrite/);
    assert.equal(store.readFailed, true);
    assert.equal(await readFile(filePath, 'utf8'), '{ externally broken');
  });

  it('remaps task and session references when a reserved executor id is repaired', () => {
    const state = normalizeState({
      executors: [{ id: 'immediate', name: 'legacy', startTime: '18:00', endTime: '09:00', timezone: SHANGHAI }],
      activeExecutorIdBySession: { s1: 'immediate' },
      tasks: [
        { id: 't1', sessionId: 's1', kind: 'chat', executorId: 'immediate', status: 'QUEUED_WAITING', overflowPolicy: 'pause', chatPayload: { prompt: 'x' }, createdAt: 1 },
      ],
    }, 1);
    assert.equal(state.executors[0]?.id, 'tw-1');
    assert.equal(state.tasks[0]?.executorId, 'tw-1');
    assert.equal(state.activeExecutorIdBySession['s1'], 'tw-1');
  });

  it('does not lose updates between two store instances sharing one file', async () => {
    const filePath = await tempStatePath();
    const first = new RunnerStore({ filePath, now: () => 1 });
    const second = new RunnerStore({ filePath, now: () => 2 });
    await first.load();
    await second.load();
    await first.update((state) => {
      state.executors.push({ ...state.executors[0]!, id: 'tw-a', name: 'A' });
      return true;
    });
    // `second` still holds its stale in-memory copy; its update must reload
    // before mutating or it would erase tw-a.
    await second.update((state) => {
      state.executors.push({ ...state.executors[0]!, id: 'tw-b', name: 'B' });
      return true;
    });
    const third = new RunnerStore({ filePath, now: () => 3 });
    await third.load();
    const ids = third.state.executors.map((executor) => executor.id);
    assert.ok(ids.includes('tw-a'));
    assert.ok(ids.includes('tw-b'));
  });

  it('prunes old corrupt backups down to the newest few', async () => {
    const filePath = await tempStatePath();
    const directory = path.dirname(filePath);
    await mkdir(directory, { recursive: true });
    for (let i = 0; i < 5; i += 1) {
      const old = path.join(directory, `timewindow-runner.json.corrupt-${1000 + i}`);
      await writeFile(old, 'old', 'utf8');
      const past = new Date(Date.now() - (60 - i) * 60_000);
      await utimes(old, past, past);
    }
    await writeFile(filePath, '{ not json', 'utf8');
    const store = new RunnerStore({ filePath, now: () => shanghai('2026-12-08T10:00:00') });
    const outcome = await store.load();
    assert.equal(outcome.recovered, true);
    const backups = (await readdir(directory)).filter((name) => name.includes('.corrupt-'));
    assert.equal(backups.length, 3);
  });

  it('drops invalid rows instead of trusting them', () => {
    const state = normalizeState({
      version: 1,
      executors: [
        { id: 'a', name: 'ok', startTime: '08:00', endTime: '09:00', timezone: 'UTC' },
        { id: 'b', name: 'bad', startTime: '25:00', endTime: '09:00' },
        'garbage',
      ],
      tasks: [
        { id: 't1', sessionId: 's', kind: 'chat', status: 'QUEUED_WAITING', chatPayload: { prompt: 'x' } },
        { id: 't2', sessionId: 's', kind: 'chat', status: 'NOT_A_STATUS' },
        { id: 't3', sessionId: 's', kind: 'goal', status: 'QUEUED_WAITING' },
      ],
      seq: 0,
    });
    assert.equal(state.executors.length, 1);
    assert.equal(state.tasks.length, 1);
    assert.equal(state.tasks[0]?.id, 't1');
  });

  it('serializes concurrent updates without losing rows', async () => {
    const store = new RunnerStore({ filePath: await tempStatePath(), now: () => 1 });
    await store.load();
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        store.update((state) => {
          state.activeExecutorIdBySession[`s${index}`] = 'e';
          return true;
        }),
      ),
    );
    assert.equal(Object.keys(store.state.activeExecutorIdBySession).length, 20);
  });

  it('resolves the default path from DSH_HOME', () => {
    assert.equal(defaultStatePath({ DSH_HOME: '/tmp/home' }), path.join('/tmp/home', 'timewindow-runner.json'));
    assert.ok(defaultStatePath({}).endsWith(path.join('.dsh', 'timewindow-runner.json')));
  });
});

describe('submission and scheduling', () => {
  it('queues a prompt submitted outside the window without dispatching', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    const task = await h.controller.submitTask({
      sessionId: 's1',
      kind: 'chat',
      executorId: night,
      prompt: '整理今天的提交记录',
    });
    assert.ok(task);
    assert.equal(task.status, 'QUEUED_WAITING');
    assert.equal(h.dispatches.length, 0);
    assert.equal(h.store.state.tasks.length, 1);
  });

  it('dispatches the queued task when the window opens', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'p1' });

    h.clock.set('2026-12-08T17:59:00');
    assert.equal(await h.scheduler.tick(), 0);
    h.clock.set('2026-12-08T18:00:00');
    assert.equal(await h.scheduler.tick(), 1);
    assert.equal(h.dispatches.length, 1);
    assert.equal(h.store.state.tasks[0]?.status, 'RUNNING');
    // `attempts` counts consecutive failures; a successful dispatch leaves none.
    assert.equal(h.store.state.tasks[0]?.attempts ?? 0, 0);
  });

  it('starts immediately when submitted inside the window', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    h.clock.set('2026-12-08T23:00:00');
    const task = await h.controller.submitTask({
      sessionId: 's1',
      kind: 'chat',
      executorId: night,
      prompt: 'go',
    });
    assert.equal(task?.status, 'RUNNING');
    assert.equal(h.dispatches.length, 1);
  });

  it('runs one task per session and preserves submission order', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    h.clock.set('2026-12-08T20:00:00');
    await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'first' });
    h.busy.add('s1');
    await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'second' });
    // Simulate the session becoming free again.
    h.busy.delete('s1');
    await h.store.update((state) => {
      const running = state.tasks.find((task) => task.status === 'RUNNING');
      if (running) running.status = 'COMPLETED';
      return true;
    });
    assert.equal(await h.scheduler.tick(), 1);
    assert.equal(h.dispatches.at(-1)?.chatPayload?.prompt, 'second');
  });

  it('skips the window gate for the immediate executor', async () => {
    const h = await harness();
    const result = await h.controller.submitTask({
      sessionId: 's1',
      kind: 'chat',
      executorId: 'immediate',
      prompt: 'hello',
    });
    assert.equal(result, null);
    assert.equal(h.store.state.tasks.length, 0);
  });

  it('rejects invalid executor input and unknown executors', async () => {
    const h = await harness();
    assert.throws(
      () => h.controller.validateExecutor({ name: 'x', startTime: '9:5', endTime: '10:00', timezone: SHANGHAI, defaultOverflowPolicy: 'pause', enabled: true }),
      /开始时间无效/,
    );
    assert.throws(
      () => h.controller.validateExecutor({ name: 'x', startTime: '09:00', endTime: '10:00', timezone: 'Mars/Base', defaultOverflowPolicy: 'pause', enabled: true }),
      /时区无效/,
    );
    await assert.rejects(
      () => h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: 'missing', prompt: 'x' }),
      /执行器不存在/,
    );
  });

  it('honours a per-submission policy override', async () => {
    const h = await harness();
    const noon = executorId(h, '午间档');
    h.clock.set('2026-12-08T10:00:00');
    const task = await h.controller.submitTask({
      sessionId: 's1',
      kind: 'goal',
      executorId: noon,
      overflowPolicy: 'pause',
      prompt: '',
      goalObjective: 'ship the release',
      maxSteps: 5,
    });
    assert.equal(task?.overflowPolicy, 'pause');
    assert.equal(task?.kind, 'goal');
    assert.equal(task?.goalPayload?.maxSteps, 5);
  });
});

describe('checkpoints', () => {
  it('parks a running task with the reason the gate records', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    h.clock.set('2026-12-08T20:00:00');
    const task = await h.controller.submitTask({
      sessionId: 's1',
      kind: 'chat',
      executorId: night,
      overflowPolicy: 'pause',
      prompt: 'long job',
    });
    assert.ok(task);
    await h.controller.markTaskStarted(task.id);
    h.clock.set('2026-12-09T09:00:00');
    const paused = await h.controller.pauseTask(task.id, '已离开窗口');
    assert.equal(paused?.status, 'PAUSED_OUT_OF_WINDOW');
    assert.equal(h.store.state.tasks[0]?.lastError, '已离开窗口');
    assert.equal(h.store.state.tasks[0]?.startedWork, true);
  });

  it('resumes a parked task as a continuation when it had started', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    h.clock.set('2026-12-08T20:00:00');
    const task = await h.controller.submitTask({
      sessionId: 's1',
      kind: 'chat',
      executorId: night,
      overflowPolicy: 'pause',
      prompt: 'long job',
    });
    await h.controller.markTaskStarted(task!.id);
    h.clock.set('2026-12-09T09:00:00');
    await h.controller.pauseTask(task!.id, 'closed');
    assert.equal(await h.scheduler.tick(), 0);

    h.clock.set('2026-12-09T18:00:00');
    assert.equal(await h.scheduler.tick(), 1);
    assert.equal(h.store.state.tasks[0]?.status, 'RUNNING');
    assert.equal(h.store.state.tasks[0]?.dispatchMode, 'resume');
  });

  it('replays the original prompt when the task never reached a model step', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    h.clock.set('2026-12-08T20:00:00');
    const task = await h.controller.submitTask({
      sessionId: 's1',
      kind: 'chat',
      executorId: night,
      overflowPolicy: 'pause',
      prompt: 'never ran',
    });
    // Parked before the first pre-step: no model step was admitted.
    h.clock.set('2026-12-09T09:00:00');
    await h.controller.pauseTask(task!.id, 'closed');
    assert.equal((await h.scheduler.tick()), 0);

    h.clock.set('2026-12-09T18:00:00');
    assert.equal(await h.scheduler.tick(), 1);
    assert.equal(h.store.state.tasks[0]?.status, 'RUNNING');
    assert.equal(h.store.state.tasks[0]?.dispatchMode, 'initial');
  });
});

describe('restart recovery', () => {
  it('requeues an interrupted running task inside the window', () => {
    const state = normalizeState({
      executors: [{ id: 'e', name: 'night', startTime: '18:00', endTime: '09:00', timezone: SHANGHAI, enabled: true }],
      tasks: [
        { id: 't1', sessionId: 's', kind: 'chat', executorId: 'e', status: 'RUNNING', overflowPolicy: 'pause', chatPayload: { prompt: 'x' }, createdAt: 1 },
      ],
    });
    const outcome = recoverAfterRestart(state, shanghai('2026-12-08T20:00:00'));
    assert.equal(outcome.requeued.length, 1);
    assert.equal(state.tasks[0]?.status, 'QUEUED_WAITING');
    assert.equal(state.tasks[0]?.priority, 1);
  });

  it('parks an interrupted running task outside the window under pause', () => {
    const state = normalizeState({
      executors: [{ id: 'e', name: 'night', startTime: '18:00', endTime: '09:00', timezone: SHANGHAI }],
      tasks: [
        { id: 't1', sessionId: 's', kind: 'chat', executorId: 'e', status: 'RUNNING', overflowPolicy: 'pause', chatPayload: { prompt: 'x' }, createdAt: 1 },
      ],
    });
    const outcome = recoverAfterRestart(state, shanghai('2026-12-08T12:00:00'));
    assert.equal(outcome.paused.length, 1);
    assert.equal(state.tasks[0]?.status, 'PAUSED_OUT_OF_WINDOW');
  });

  it('requeues a continue task even outside the window', () => {
    const state = normalizeState({
      executors: [{ id: 'e', name: 'night', startTime: '18:00', endTime: '09:00', timezone: SHANGHAI }],
      tasks: [
        { id: 't1', sessionId: 's', kind: 'chat', executorId: 'e', status: 'RUNNING', overflowPolicy: 'continue', chatPayload: { prompt: 'x' }, createdAt: 1 },
      ],
    });
    recoverAfterRestart(state, shanghai('2026-12-08T12:00:00'));
    assert.equal(state.tasks[0]?.status, 'QUEUED_WAITING');
  });

  it('can fail interrupted work instead of replaying it', () => {
    const state = normalizeState({
      executors: [{ id: 'e', name: 'night', startTime: '18:00', endTime: '09:00', timezone: SHANGHAI }],
      tasks: [
        { id: 't1', sessionId: 's', kind: 'chat', executorId: 'e', status: 'RUNNING', overflowPolicy: 'pause', chatPayload: { prompt: 'x' }, createdAt: 1 },
      ],
    });
    const outcome = recoverAfterRestart(state, shanghai('2026-12-08T20:00:00'), { requeueRunning: false });
    assert.equal(state.tasks[0]?.status, 'FAILED');
    // Callers persist recovery based on these counts; failed rows changed too.
    assert.equal(outcome.failed.length, 1);
    assert.equal(outcome.requeued.length, 0);
    assert.equal(outcome.paused.length, 0);
  });
});

describe('manual controls', () => {
  it('runs a waiting task immediately regardless of the window', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    const task = await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'run me' });
    assert.ok(task);
    await h.controller.runNow(task.id);
    assert.equal(h.dispatches.length, 1);
    assert.equal(h.store.state.tasks[0]?.status, 'RUNNING');
  });

  it('refuses to run a task while its session is busy', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    const task = await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'run me' });
    h.busy.add('s1');
    await assert.rejects(() => h.controller.runNow(task!.id), /正在执行其他任务/);
  });

  it('refuses to resurrect a cancelled task with runNow', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    const task = await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'run me' });
    await h.controller.cancelTask(task!.id);
    await assert.rejects(() => h.controller.runNow(task!.id), /不可运行/);
    assert.equal(h.store.state.tasks[0]?.status, 'CANCELLED');
    assert.equal(h.dispatches.length, 0);
  });

  it('cancels a waiting task and switches its policy', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    const task = await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'x' });
    const switched = await h.controller.setTaskPolicy(task!.id, 'continue');
    assert.equal(switched.overflowPolicy, 'continue');
    assert.deepEqual(h.controller.status().counts, { queued: 1, paused: 0, running: 0, total: 1 });
    await h.controller.cancelTask(task!.id);
    assert.equal(h.store.state.tasks[0]?.status, 'CANCELLED');
    assert.deepEqual(h.controller.status().counts, { queued: 0, paused: 0, running: 0, total: 0 });
  });

  it('marks dispatched chat work complete when the agent goes idle', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    h.clock.set('2026-12-08T22:00:00');
    await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'x' });
    await h.controller.onAgentIdle('s1');
    assert.equal(h.store.state.tasks[0]?.status, 'COMPLETED');
    assert.equal(h.controller.status().counts.total, 0);
  });

  it('cancels waiting tasks when their executor is deleted', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'x' });
    const result = await h.controller.deleteExecutor(night);
    assert.equal(result.cancelled, 1);
    assert.equal(h.store.state.executors.length, 1);
  });

  it('moves the session selection back to immediate when the executor disappears', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    await h.controller.setSessionSelection('s1', night, 'pause');
    assert.equal(h.controller.getSessionSelection('s1').executorId, night);
    await h.controller.deleteExecutor(night);
    const selection = h.controller.getSessionSelection('s1');
    assert.equal(selection.executorId, 'immediate');
    assert.equal(selection.open, true);
  });

  it('reports the next dispatch time for waiting tasks', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    h.clock.set('2026-12-08T10:00:00');
    await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'x' });
    const status = h.controller.status();
    assert.equal(status.nextRunAt, shanghai('2026-12-08T18:00:00'));
    assert.equal(status.executors.find((entry) => entry.id === night)?.nextOpenAt, shanghai('2026-12-08T18:00:00'));
    assert.equal(status.tasks[0]?.nextRunAt, shanghai('2026-12-08T18:00:00'));
  });
});

describe('selection helpers', () => {
  it('sorts by priority, then submission order', () => {
    const make = (id: string, createdAt: number, priority?: number): QueuedTask => ({
      id,
      sessionId: 's',
      kind: 'chat',
      executorId: 'e',
      overflowPolicy: 'pause',
      status: 'QUEUED_WAITING',
      createdAt,
      seq: createdAt,
      chatPayload: { prompt: id },
      ...(priority !== undefined ? { priority } : {}),
    });
    const sorted = sortTasks([make('b', 2), make('a', 1), make('c', 3, 1)]);
    assert.deepEqual(sorted.map((task) => task.id), ['c', 'a', 'b']);
  });

  it('only selects waiting tasks whose window is open', () => {
    const executors = [
      { id: 'night', name: 'n', startTime: '18:00', endTime: '09:00', timezone: SHANGHAI, defaultOverflowPolicy: 'pause' as const, enabled: true, createdAt: 0, updatedAt: 0 },
    ];
    const now = shanghai('2026-12-08T12:00:00');
    const tasks: QueuedTask[] = [
      { id: 'a', sessionId: 's', kind: 'chat', executorId: 'night', overflowPolicy: 'pause', status: 'QUEUED_WAITING', createdAt: 1, chatPayload: { prompt: 'a' } },
    ];
    assert.equal(selectDispatchable(tasks, { now, executors }).length, 0);
    const open = shanghai('2026-12-08T19:00:00');
    assert.equal(selectDispatchable(tasks, { now: open, executors }).length, 1);
  });

  it('counts statuses for the queue badge', () => {
    const tasks: QueuedTask[] = [
      { id: 'a', sessionId: 's', kind: 'chat', executorId: 'e', overflowPolicy: 'pause', status: 'QUEUED_WAITING', createdAt: 1 },
      { id: 'b', sessionId: 's', kind: 'chat', executorId: 'e', overflowPolicy: 'pause', status: 'PAUSED_OUT_OF_WINDOW', createdAt: 2 },
      { id: 'c', sessionId: 's', kind: 'chat', executorId: 'e', overflowPolicy: 'pause', status: 'RUNNING', createdAt: 3 },
      { id: 'd', sessionId: 's', kind: 'chat', executorId: 'e', overflowPolicy: 'pause', status: 'COMPLETED', createdAt: 4 },
    ];
    assert.deepEqual(countByStatus(tasks), { queued: 1, paused: 1, running: 1, total: 3 });
  });
});

describe('regression fixes', () => {
  it('rejects the reserved executor id and malformed ids, and normalizes times', async () => {
    const h = await harness();
    const base = {
      name: 'x',
      startTime: '9:00',
      endTime: '18:00',
      timezone: SHANGHAI,
      defaultOverflowPolicy: 'pause' as const,
      enabled: true,
    };
    await assert.rejects(() => h.controller.createExecutor({ ...base, id: 'immediate' }), /保留字/);
    await assert.rejects(() => h.controller.createExecutor({ ...base, id: 'bad id!' }), /ID 无效/);
    const created = await h.controller.createExecutor(base);
    assert.equal(created.startTime, '09:00');
    assert.equal(created.endTime, '18:00');
  });

  it('rejects an over-long prompt instead of bloating every state rewrite', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    await assert.rejects(
      () => h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'x'.repeat(1_000_001) }),
      /过长/,
    );
  });

  it('lets an existing legacy executor id be edited under its own id', async () => {
    const h = await harness();
    await h.store.update((state) => {
      state.executors.push({
        id: 'my executor',
        name: 'legacy',
        startTime: '18:00',
        endTime: '09:00',
        timezone: SHANGHAI,
        defaultOverflowPolicy: 'pause',
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      });
      return true;
    });
    const updated = await h.controller.updateExecutor({
      id: 'my executor',
      name: 'renamed',
      startTime: '19:00',
      endTime: '08:00',
      timezone: SHANGHAI,
      defaultOverflowPolicy: 'continue',
      enabled: true,
    });
    assert.equal(updated.name, 'renamed');
  });

  it('resets the dispatch-failure budget on runNow for a FAILED task', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    const task = await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'x' });
    await h.store.update((state) => {
      const live = state.tasks.find((entry) => entry.id === task!.id)!;
      live.status = 'FAILED';
      live.attempts = 3;
      return true;
    });
    h.controller.setHooks({
      dispatchChat: async () => {
        throw new Error('boom');
      },
      dispatchGoal: async () => {
        throw new Error('boom');
      },
    });
    await h.controller.runNow(task!.id);
    const live = h.store.state.tasks[0];
    assert.equal(live?.status, 'PAUSED_OUT_OF_WINDOW');
    assert.equal(live?.attempts, 1);
  });

  it('rechecks the per-session serial rule inside the scheduler claim', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    const task = await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'queued' });
    assert.equal(task?.status, 'QUEUED_WAITING');
    // Simulate another process having dispatched a different task for this
    // session: rewrite the state file behind this process's back.
    const doc = JSON.parse(await readFile(h.store.filePath, 'utf8')) as { tasks: Array<Record<string, unknown>> };
    const other = JSON.parse(JSON.stringify(task)) as Record<string, unknown>;
    other['id'] = 'other-task';
    other['status'] = 'RUNNING';
    doc.tasks.push(other);
    await writeFile(h.store.filePath, JSON.stringify(doc), 'utf8');
    h.clock.set('2026-12-08T20:00:00');
    assert.equal(await h.scheduler.tick(), 0);
    assert.equal(h.dispatches.length, 0);
    assert.equal(h.store.state.tasks.find((entry) => entry.id === task!.id)?.status, 'QUEUED_WAITING');
  });

  it('aims a one-shot timer at the next window boundary', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    // Clock is 10:00 Shanghai; the night window opens at 18:00.
    await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'later' });
    const timers: Array<{ callback: () => void; delay: number }> = [];
    const scheduler = new Scheduler({
      getState: () => h.store.state,
      update: (mutator) => h.store.update(mutator),
      now: () => h.clock.now,
      dispatcher: {
        dispatchChat: async (task) => {
          h.dispatches.push({ ...task });
        },
        dispatchGoal: async (task) => {
          h.dispatches.push({ ...task });
        },
      },
      setInterval: () => ({}),
      clearInterval: () => undefined,
      setTimeout: (callback, delay) => {
        const entry = { callback, delay };
        timers.push(entry);
        return entry;
      },
      clearTimeout: () => undefined,
    });
    scheduler.start();
    // Let the immediate first tick settle and schedule its boundary timer.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(timers.length, 1);
    // The 18:00 opening is 8h away, past the boundary-timer clamp; every poll
    // re-aims it, so it is set to the exact opening once within the clamp.
    assert.equal(timers[0]?.delay, MAX_BOUNDARY_DELAY_MS);
    h.clock.set('2026-12-08T18:00:00');
    timers[0]?.callback();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.dispatches.length, 1);
    scheduler.stop();
  });

  it('times out a hung dispatch instead of wedging the scheduler', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    h.clock.set('2026-12-08T20:00:00');
    await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'hang' });
    // The harness dispatcher already recorded the immediate dispatch; make a
    // second task and drive it through a scheduler whose dispatcher hangs.
    const second = await h.controller.submitTask({ sessionId: 's2', kind: 'chat', executorId: night, prompt: 'hang2' });
    assert.equal(second?.status, 'RUNNING');
    const hanging = new Scheduler({
      getState: () => h.store.state,
      update: (mutator) => h.store.update(mutator),
      now: () => h.clock.now,
      dispatchTimeoutMs: 30,
      dispatcher: {
        dispatchChat: () => new Promise<void>(() => undefined),
        dispatchGoal: () => new Promise<void>(() => undefined),
      },
    });
    // Park the second task back into the waiting state for the hanging scheduler.
    await h.store.update((state) => {
      const live = state.tasks.find((task) => task.id === second!.id);
      if (live) live.status = 'QUEUED_WAITING';
      return true;
    });
    assert.equal(await hanging.tick(), 1);
    const parked = h.store.state.tasks.find((task) => task.id === second!.id);
    assert.equal(parked?.status, 'PAUSED_OUT_OF_WINDOW');
    assert.equal(parked?.attempts, 1);
    await hanging.stop();
  });

  it('marks a dispatch as a resume only when work had already started', () => {
    const make = (startedWork?: boolean): QueuedTask => ({
      id: 't',
      sessionId: 's',
      kind: 'chat',
      executorId: 'e',
      overflowPolicy: 'pause',
      status: 'QUEUED_WAITING',
      createdAt: 1,
      chatPayload: { prompt: 'x' },
      ...(startedWork === undefined ? {} : { startedWork }),
    });
    const fresh = markDispatched(make(), 10);
    assert.equal(fresh.dispatchMode, 'initial');
    assert.equal(fresh.attempts ?? 0, 0);
    const resumed = markDispatched(make(true), 10);
    assert.equal(resumed.dispatchMode, 'resume');
  });

  it('keeps startedWork across a state reload', () => {
    const state = normalizeState({
      tasks: [
        {
          id: 't',
          sessionId: 's',
          kind: 'chat',
          status: 'RUNNING',
          startedWork: true,
          chatPayload: { prompt: 'x' },
        },
      ],
    });
    assert.equal(state.tasks[0]?.startedWork, true);
  });

  it('fails a task only after three consecutive dispatch failures', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    const task = await h.controller.submitTask({
      sessionId: 's1',
      kind: 'chat',
      executorId: night,
      prompt: 'boom',
    });
    h.controller.setHooks({
      dispatchChat: async () => {
        throw new Error('boom');
      },
      dispatchGoal: async () => {
        throw new Error('boom');
      },
    });
    await h.controller.runNow(task!.id);
    assert.equal(h.store.state.tasks[0]?.status, 'PAUSED_OUT_OF_WINDOW');
    assert.equal(h.store.state.tasks[0]?.attempts, 1);
    await h.controller.runNow(task!.id);
    assert.equal(h.store.state.tasks[0]?.attempts, 2);
    await h.controller.runNow(task!.id);
    assert.equal(h.store.state.tasks[0]?.status, 'FAILED');
    assert.equal(h.store.state.tasks[0]?.attempts, 3);
  });

  it('refuses to cancel a running task', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    h.clock.set('2026-12-08T20:00:00');
    const task = await h.controller.submitTask({
      sessionId: 's1',
      kind: 'chat',
      executorId: night,
      prompt: 'running',
    });
    assert.equal(task?.status, 'RUNNING');
    await assert.rejects(() => h.controller.cancelTask(task!.id), /正在执行中/);
  });

  it('scopes recent failures to the requested session', async () => {
    const h = await harness();
    const base = h.clock.now;
    const failed = (id: string, sessionId: string, offset: number): QueuedTask => ({
      id,
      sessionId,
      kind: 'chat',
      executorId: 'immediate',
      overflowPolicy: 'pause',
      status: 'FAILED',
      createdAt: base + offset,
      seq: offset + 1,
      chatPayload: { prompt: id },
      lastError: 'boom',
    });
    await h.store.update((state) => {
      state.tasks.push(
        failed('s1-f1', 's1', 1),
        failed('s1-f2', 's1', 2),
        failed('s1-f3', 's1', 3),
        failed('s1-f4', 's1', 4),
        failed('s2-f1', 's2', 5),
      );
      return true;
    });
    const s2 = h.controller.status('s2');
    assert.deepEqual(s2.recentFailures.map((task) => task.id), ['s2-f1']);
    const s1 = h.controller.status('s1');
    assert.equal(s1.recentFailures.length, 3);
    assert.ok(s1.recentFailures.every((task) => task.sessionId === 's1'));
  });

  it('clears finished rows for one session only', async () => {
    const h = await harness();
    const done = (id: string, sessionId: string): QueuedTask => ({
      id,
      sessionId,
      kind: 'chat',
      executorId: 'immediate',
      overflowPolicy: 'pause',
      status: 'COMPLETED',
      createdAt: 1,
      chatPayload: { prompt: id },
    });
    await h.store.update((state) => {
      state.tasks.push(done('a', 's1'), done('b', 's2'));
      return true;
    });
    assert.equal(await h.controller.clearFinished('s1'), 1);
    assert.equal(h.store.state.tasks.length, 1);
    assert.equal(h.store.state.tasks[0]?.sessionId, 's2');
  });

  it('binds a new Goal generation to its own executor and policy', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    const noon = executorId(h, '午间档');
    const first = await h.controller.enqueueGoalTask({
      sessionId: 's1',
      executorId: night,
      overflowPolicy: 'pause',
      objective: 'old goal',
      goalId: 'g-old',
    });
    const second = await h.controller.enqueueGoalTask({
      sessionId: 's1',
      executorId: noon,
      overflowPolicy: 'continue',
      objective: 'new goal',
      goalId: 'g-new',
    });
    assert.ok(first);
    assert.ok(second);
    assert.notEqual(first.id, second.id);
    assert.equal(h.controller.findTask(first.id)?.status, 'CANCELLED');
    assert.equal(second.executorId, noon);
    assert.equal(second.overflowPolicy, 'continue');
    assert.equal(second.goalPayload?.goalId, 'g-new');
    assert.equal(second.goalPayload?.objective, 'new goal');

    // The same Goal refreshes the existing task instead of spawning another.
    const third = await h.controller.enqueueGoalTask({
      sessionId: 's1',
      executorId: night,
      overflowPolicy: 'pause',
      objective: 'new goal edited',
      goalId: 'g-new',
    });
    assert.equal(third?.id, second.id);
    const live = h.controller.findTask(second.id);
    assert.equal(live?.executorId, night);
    assert.equal(live?.overflowPolicy, 'pause');
    assert.equal(live?.goalPayload?.objective, 'new goal edited');
  });

  it('settles a queued Goal task when its Goal completes or blocks', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    const first = await h.controller.enqueueGoalTask({
      sessionId: 's1',
      executorId: night,
      overflowPolicy: 'pause',
      objective: 'done elsewhere',
      goalId: 'g1',
    });
    // A phase change for another Goal generation must not settle this task.
    await h.controller.onGoalPhase('s1', 'complete', undefined, 'other-goal');
    assert.equal(h.controller.findTask(first!.id)?.status, 'QUEUED_WAITING');
    await h.controller.onGoalPhase('s1', 'complete', undefined, 'g1');
    assert.equal(h.controller.findTask(first!.id)?.status, 'COMPLETED');

    const second = await h.controller.enqueueGoalTask({
      sessionId: 's1',
      executorId: night,
      overflowPolicy: 'pause',
      objective: 'blocked elsewhere',
      goalId: 'g2',
    });
    await h.controller.onGoalPhase('s1', 'blocked', 'needs input');
    assert.equal(h.controller.findTask(second!.id)?.status, 'FAILED');
    assert.equal(h.controller.findTask(second!.id)?.lastError, 'needs input');
  });

  it('cancels a Goal task when its Goal is cleared', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    const task = await h.controller.enqueueGoalTask({
      sessionId: 's1',
      executorId: night,
      overflowPolicy: 'pause',
      objective: 'cleared',
      goalId: 'g1',
    });
    await h.controller.onGoalCleared('s1', 'g1');
    assert.equal(h.controller.findTask(task!.id)?.status, 'CANCELLED');
    assert.equal(h.controller.findTask(task!.id)?.lastError, 'Goal 已清除');
  });

  it('refuses to persist after a non-ENOENT read failure', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'twr-read-'));
    tempDirs.push(dir);
    const blocker = path.join(dir, 'blocker');
    await writeFile(blocker, 'x', 'utf8');
    const store = new RunnerStore({ filePath: path.join(blocker, 'state.json'), now: () => 1 });
    const outcome = await store.load();
    assert.ok(outcome.error);
    assert.equal(store.readFailed, true);
    await assert.rejects(() => store.update(() => true), /refusing to overwrite/);
  });
});

describe('date ranges', () => {
  const baseExecutor = {
    name: '日期午间档',
    startTime: '12:00',
    endTime: '14:00',
    timezone: SHANGHAI,
    defaultOverflowPolicy: 'pause' as const,
    enabled: true,
  };

  it('validates date bounds and rejects an inverted range', async () => {
    const h = await harness();
    assert.throws(
      () => h.controller.validateExecutor({ ...baseExecutor, dateStart: '2026-2-01' }),
      /开始日期无效/,
    );
    assert.throws(
      () => h.controller.validateExecutor({ ...baseExecutor, dateStart: '2026-02-30' }),
      /开始日期无效/,
      'a nonexistent calendar date is rejected',
    );
    assert.throws(
      () => h.controller.validateExecutor({ ...baseExecutor, dateEnd: '2026-13-01' }),
      /结束日期无效/,
    );
    assert.throws(
      () => h.controller.validateExecutor({ ...baseExecutor, dateStart: '2026-12-05', dateEnd: '2026-12-01' }),
      /开始日期不能晚于结束日期/,
    );
    assert.doesNotThrow(
      () => h.controller.validateExecutor({ ...baseExecutor, dateStart: '', dateEnd: '' }),
      'empty bounds mean unbounded (daily)',
    );
    assert.doesNotThrow(() => h.controller.validateExecutor({ ...baseExecutor, dateStart: '2026-12-01' }));
  });

  it('persists date bounds on create and clears them on update when omitted', async () => {
    const h = await harness();
    const created = await h.controller.createExecutor({
      ...baseExecutor,
      dateStart: '2026-12-01',
      dateEnd: '2026-12-05',
    });
    assert.equal(created.dateStart, '2026-12-01');
    assert.equal(created.dateEnd, '2026-12-05');
    assert.equal(h.store.state.executors.find((entry) => entry.id === created.id)?.dateStart, '2026-12-01');

    const updated = await h.controller.updateExecutor({ ...baseExecutor, id: created.id, name: '改名午间档' });
    assert.equal(updated.dateStart, undefined, 'omitted bounds clear on (full-replace) update');
    assert.equal(updated.dateEnd, undefined);
    assert.equal(h.store.state.executors.find((entry) => entry.id === created.id)?.dateStart, undefined);
  });

  it('keeps valid bounds on load and drops invalid ones', () => {
    const state = normalizeState(
      {
        executors: [
          {
            id: 'e',
            name: 'n',
            startTime: '12:00',
            endTime: '14:00',
            timezone: SHANGHAI,
            dateStart: '2026-13-01',
            dateEnd: '2026-12-05',
          },
        ],
        tasks: [],
      },
      1,
    );
    assert.equal(state.executors[0]?.dateStart, undefined, 'invalid bound degrades to unbounded');
    assert.equal(state.executors[0]?.dateEnd, '2026-12-05');
  });

  it('queues before the range starts and dispatches when it opens', async () => {
    const h = await harness();
    const noon = await h.controller.createExecutor({ ...baseExecutor, dateStart: '2026-12-01', dateEnd: '2026-12-05' });

    // Inside the daily time but before the first in-range date: queued.
    h.clock.set('2026-11-30T13:00:00');
    const task = await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: noon.id, prompt: 'x' });
    assert.equal(task?.status, 'QUEUED_WAITING');
    assert.equal(h.dispatches.length, 0);
    assert.equal(h.controller.status().nextRunAt, shanghai('2026-12-01T12:00:00'));
    assert.equal(h.controller.status().tasks[0]?.nextRunAt, shanghai('2026-12-01T12:00:00'));
    assert.equal(h.controller.executorViews().find((entry) => entry.id === noon.id)?.open, false);

    assert.equal(await h.scheduler.tick(), 0);
    h.clock.set('2026-12-01T12:00:00');
    assert.equal(await h.scheduler.tick(), 1);
    assert.equal(h.store.state.tasks[0]?.status, 'RUNNING');
  });

  it('never auto-resumes a pause task after the range ends, until the range is extended', async () => {
    const h = await harness();
    const noon = await h.controller.createExecutor({ ...baseExecutor, dateStart: '2026-12-01', dateEnd: '2026-12-05' });

    h.clock.set('2026-12-05T13:00:00');
    const task = await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: noon.id, prompt: 'long' });
    assert.equal(task?.status, 'RUNNING');
    await h.controller.markTaskStarted(task!.id);
    h.clock.set('2026-12-05T14:00:00');
    await h.controller.pauseTask(task!.id, 'closed');
    assert.equal(h.store.state.tasks[0]?.status, 'PAUSED_OUT_OF_WINDOW');

    // The next daily window exists on the clock, but the date range has passed.
    h.clock.set('2026-12-06T12:00:00');
    assert.equal(await h.scheduler.tick(), 0);
    assert.equal(h.dispatches.length, 1, 'no automatic dispatch past dateEnd');
    const status = h.controller.status();
    assert.equal(status.nextRunAt, null);
    assert.equal(status.tasks[0]?.nextRunAt, null, 'the queue reports "will not run automatically"');
    assert.equal(status.executors.find((entry) => entry.id === noon.id)?.nextOpenAt, null);

    // Extending the range is the human intervention that resumes the task.
    await h.controller.updateExecutor({ ...baseExecutor, id: noon.id, dateStart: '2026-12-01', dateEnd: '2026-12-07' });
    h.clock.set('2026-12-06T12:30:00');
    assert.equal(await h.scheduler.tick(), 1);
    assert.equal(h.store.state.tasks[0]?.status, 'RUNNING');
    assert.equal(h.store.state.tasks[0]?.dispatchMode, 'resume');
  });

  it('reports no next dispatch for an expired range', () => {
    const executors = [
      {
        id: 'e',
        name: 'n',
        startTime: '12:00',
        endTime: '14:00',
        dateStart: '2026-12-01',
        dateEnd: '2026-12-05',
        timezone: SHANGHAI,
        defaultOverflowPolicy: 'pause' as const,
        enabled: true,
        createdAt: 0,
        updatedAt: 0,
      },
    ];
    const tasks: QueuedTask[] = [
      {
        id: 'a',
        sessionId: 's',
        kind: 'chat',
        executorId: 'e',
        overflowPolicy: 'pause',
        status: 'QUEUED_WAITING',
        createdAt: 1,
        chatPayload: { prompt: 'a' },
      },
    ];
    assert.equal(nextDispatchAt(tasks, executors, shanghai('2026-11-30T13:00:00')), shanghai('2026-12-01T12:00:00'));
    assert.equal(nextDispatchAt(tasks, executors, shanghai('2026-12-06T13:00:00')), null);
    assert.equal(selectDispatchable(tasks, { now: shanghai('2026-12-06T13:00:00'), executors }).length, 0);
  });

  it('parks an interrupted pause task past the range, requeues a continue one', () => {
    const makeState = (policy: 'pause' | 'continue') =>
      normalizeState(
        {
          executors: [
            {
              id: 'e',
              name: 'n',
              startTime: '12:00',
              endTime: '14:00',
              timezone: SHANGHAI,
              dateStart: '2026-12-01',
              dateEnd: '2026-12-05',
            },
          ],
          tasks: [
            {
              id: 't1',
              sessionId: 's',
              kind: 'chat',
              executorId: 'e',
              status: 'RUNNING',
              overflowPolicy: policy,
              chatPayload: { prompt: 'x' },
              createdAt: 1,
            },
          ],
        },
        1,
      );

    const pausedState = makeState('pause');
    const paused = recoverAfterRestart(pausedState, shanghai('2026-12-06T13:00:00'));
    assert.equal(paused.paused.length, 1, 'pause + expired range stays parked for a human');
    assert.equal(pausedState.tasks[0]?.status, 'PAUSED_OUT_OF_WINDOW');

    const continuedState = makeState('continue');
    const requeued = recoverAfterRestart(continuedState, shanghai('2026-12-06T13:00:00'));
    assert.equal(requeued.requeued.length, 1, 'continue work is recovered like any interrupted run');
    assert.equal(continuedState.tasks[0]?.status, 'QUEUED_WAITING');
  });

  it('clamps the boundary timer when the range opens months away', async () => {
    const h = await harness();
    const far = await h.controller.createExecutor({
      ...baseExecutor,
      dateStart: '2027-06-01',
      dateEnd: '2027-06-05',
    });
    h.clock.set('2026-12-01T13:00:00');
    await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: far.id, prompt: 'later' });
    const timers: Array<{ callback: () => void; delay: number }> = [];
    const scheduler = new Scheduler({
      getState: () => h.store.state,
      update: (mutator) => h.store.update(mutator),
      now: () => h.clock.now,
      dispatcher: {
        dispatchChat: async (task) => {
          h.dispatches.push({ ...task });
        },
        dispatchGoal: async (task) => {
          h.dispatches.push({ ...task });
        },
      },
      setInterval: () => ({}),
      clearInterval: () => undefined,
      setTimeout: (callback, delay) => {
        const entry = { callback, delay };
        timers.push(entry);
        return entry;
      },
      clearTimeout: () => undefined,
    });
    scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(timers.length, 1);
    assert.equal(
      timers[0]?.delay,
      MAX_BOUNDARY_DELAY_MS,
      'a delay past the setTimeout ceiling (~24.9 days) must be clamped, not overflow into a spin',
    );
    assert.ok((timers[0]?.delay ?? Infinity) <= MAX_BOUNDARY_DELAY_MS);
    await scheduler.stop();
  });
});
