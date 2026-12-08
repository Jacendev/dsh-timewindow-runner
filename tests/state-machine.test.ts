/**
 * State-machine tests: queueing outside the window, window-open dispatch,
 * checkpoint pauses, restart recovery, store durability, and manual controls.
 *
 * The controller and scheduler run against an injected clock and an injected
 * dispatcher, so no Harness process is needed.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { RunnerController } from '../src/host/controller.ts';
import {
  Scheduler,
  countByStatus,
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
    assert.equal(h.store.state.tasks[0]?.attempts, 1);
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
  it('keeps running under the continue policy after the window closes', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    h.clock.set('2026-12-08T20:00:00');
    const task = await h.controller.submitTask({
      sessionId: 's1',
      kind: 'chat',
      executorId: night,
      overflowPolicy: 'continue',
      prompt: 'long job',
    });
    assert.equal(task?.status, 'RUNNING');
    h.clock.set('2026-12-09T09:30:00');
    assert.equal(h.controller.checkpoint('s1').action, 'continue');
    assert.equal(h.store.state.tasks[0]?.status, 'RUNNING');
  });

  it('parks a running task at a checkpoint under the pause policy', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    h.clock.set('2026-12-08T20:00:00');
    await h.controller.submitTask({
      sessionId: 's1',
      kind: 'chat',
      executorId: night,
      overflowPolicy: 'pause',
      prompt: 'long job',
    });
    h.clock.set('2026-12-09T09:00:00');
    const result = h.controller.checkpoint('s1');
    assert.equal(result.action, 'pause');
    await h.store.flush();
    assert.equal(h.store.state.tasks[0]?.status, 'PAUSED_OUT_OF_WINDOW');
    assert.equal(result.nextOpenAt, shanghai('2026-12-09T18:00:00'));
  });

  it('resumes the parked task when the window reopens', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    h.clock.set('2026-12-08T20:00:00');
    await h.controller.submitTask({
      sessionId: 's1',
      kind: 'chat',
      executorId: night,
      overflowPolicy: 'pause',
      prompt: 'long job',
    });
    h.clock.set('2026-12-09T09:00:00');
    h.controller.checkpoint('s1');
    await h.store.flush();
    assert.equal(await h.scheduler.tick(), 0);

    h.clock.set('2026-12-09T18:00:00');
    assert.equal(await h.scheduler.tick(), 1);
    assert.equal(h.store.state.tasks[0]?.status, 'RUNNING');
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
    recoverAfterRestart(state, shanghai('2026-12-08T20:00:00'), { requeueRunning: false });
    assert.equal(state.tasks[0]?.status, 'FAILED');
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

  it('marks dispatched work complete or failed from the Host callback', async () => {
    const h = await harness();
    const night = executorId(h, '夜间错峰档');
    h.clock.set('2026-12-08T22:00:00');
    await h.controller.submitTask({ sessionId: 's1', kind: 'chat', executorId: night, prompt: 'x' });
    await h.controller.markTaskResult('s1', 'completed');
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