/**
 * Durable state for the time-window runner.
 *
 * The whole state lives in one JSON document so a crash can never leave the
 * executor list and the task queue disagreeing. Writes are serialized through
 * one promise chain and land via `write temp file + rename`, which is atomic on
 * every platform we run on.
 */

import { mkdir, readFile, rename, writeFile, unlink, copyFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import type {
  OverflowPolicy,
  PersistedState,
  QueuedTask,
  TaskStatus,
  TimeWindowExecutor,
} from '../shared/types.ts';
import { IMMEDIATE_EXECUTOR_ID } from '../shared/types.ts';
import { isValidTimeOfDay, isValidTimezone } from '../shared/timewindow.ts';

export const STATE_VERSION = 1 as const;
export const DEFAULT_TIMEZONE = 'Asia/Shanghai';

/** Where the state file lives: `$DSH_HOME/timewindow-runner.json` by default. */
export function defaultStatePath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME?.trim();
  const home = configured && configured.length > 0 ? configured : path.join(homedir(), '.dsh');
  return path.join(home, 'timewindow-runner.json');
}

/** One executor row used to seed a fresh state file. */
export interface SeedExecutor {
  name: string;
  startTime: string;
  endTime: string;
  timezone?: string;
  defaultOverflowPolicy?: OverflowPolicy;
}

export const DEFAULT_SEED_EXECUTORS: readonly SeedExecutor[] = [
  {
    name: '夜间错峰档',
    startTime: '18:00',
    endTime: '09:00',
    timezone: DEFAULT_TIMEZONE,
    defaultOverflowPolicy: 'pause',
  },
];

export function emptyState(now: number = Date.now(), seed: readonly SeedExecutor[] = DEFAULT_SEED_EXECUTORS): PersistedState {
  return {
    version: STATE_VERSION,
    activeExecutorIdBySession: {},
    activePolicyBySession: {},
    executors: seed.map((entry, index) => createExecutor(entry, index, now)),
    tasks: [],
    seq: 0,
  };
}

/** Build a stored executor from user input, filling timestamps. */
export function createExecutor(seed: SeedExecutor, index: number, now: number): TimeWindowExecutor {
  return {
    id: `tw-${index + 1}`,
    name: seed.name,
    startTime: seed.startTime,
    endTime: seed.endTime,
    timezone: seed.timezone ?? DEFAULT_TIMEZONE,
    defaultOverflowPolicy: seed.defaultOverflowPolicy ?? 'pause',
    enabled: true,
    createdAt: now,
    updatedAt: now,
  };
}

const TASK_STATUSES: readonly TaskStatus[] = [
  'QUEUED_WAITING',
  'RUNNING',
  'PAUSED_OUT_OF_WINDOW',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizePolicy(value: unknown, fallback: OverflowPolicy): OverflowPolicy {
  return value === 'pause' || value === 'continue' ? value : fallback;
}

function normalizeExecutor(raw: unknown, index: number, now: number): TimeWindowExecutor | null {
  if (!isRecord(raw)) return null;
  const startTime = typeof raw.startTime === 'string' ? raw.startTime : '';
  const endTime = typeof raw.endTime === 'string' ? raw.endTime : '';
  if (!isValidTimeOfDay(startTime) || !isValidTimeOfDay(endTime)) return null;
  const timezone = typeof raw.timezone === 'string' && isValidTimezone(raw.timezone) ? raw.timezone : DEFAULT_TIMEZONE;
  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : now;
  return {
    id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `tw-${index + 1}`,
    name: typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name.trim() : `执行器 ${index + 1}`,
    startTime,
    endTime,
    timezone,
    defaultOverflowPolicy: normalizePolicy(raw.defaultOverflowPolicy, 'pause'),
    enabled: raw.enabled !== false,
    createdAt,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt,
  };
}

function normalizeTask(raw: unknown, now: number): QueuedTask | null {
  if (!isRecord(raw)) return null;
  const status = TASK_STATUSES.includes(raw.status as TaskStatus) ? (raw.status as TaskStatus) : null;
  if (!status) return null;
  const kind = raw.kind === 'goal' ? 'goal' : 'chat';
  const createdAt = typeof raw.createdAt === 'number' ? raw.createdAt : now;
  const chatPayload = isRecord(raw.chatPayload) && typeof raw.chatPayload.prompt === 'string'
    ? { ...raw.chatPayload, prompt: raw.chatPayload.prompt }
    : undefined;
  const goalPayload = isRecord(raw.goalPayload) && typeof raw.goalPayload.objective === 'string'
    ? { ...raw.goalPayload, objective: raw.goalPayload.objective }
    : undefined;
  if (kind === 'chat' && !chatPayload) return null;
  if (kind === 'goal' && !goalPayload) return null;
  return {
    id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `task-${createdAt.toString(36)}`,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    kind,
    executorId: typeof raw.executorId === 'string' ? raw.executorId : IMMEDIATE_EXECUTOR_ID,
    overflowPolicy: normalizePolicy(raw.overflowPolicy, 'pause'),
    status,
    ...(chatPayload ? { chatPayload: chatPayload as QueuedTask['chatPayload'] } : {}),
    ...(goalPayload ? { goalPayload: goalPayload as QueuedTask['goalPayload'] } : {}),
    createdAt,
    ...(typeof raw.startedAt === 'number' ? { startedAt: raw.startedAt } : {}),
    ...(typeof raw.windowOpenedAt === 'number' ? { windowOpenedAt: raw.windowOpenedAt } : {}),
    ...(typeof raw.pausedAt === 'number' ? { pausedAt: raw.pausedAt } : {}),
    ...(typeof raw.completedAt === 'number' ? { completedAt: raw.completedAt } : {}),
    ...(typeof raw.attempts === 'number' ? { attempts: raw.attempts } : {}),
    ...(raw.startedWork === true ? { startedWork: true } : {}),
    ...(typeof raw.lastError === 'string' ? { lastError: raw.lastError } : {}),
    ...(typeof raw.seq === 'number' ? { seq: raw.seq } : {}),
  };
}

/** Repair a parsed document; unknown or corrupt rows are dropped, not trusted. */
export function normalizeState(raw: unknown, now: number = Date.now(), seed: readonly SeedExecutor[] = DEFAULT_SEED_EXECUTORS): PersistedState {
  if (!isRecord(raw)) return emptyState(now, seed);
  const executors = Array.isArray(raw.executors)
    ? raw.executors.map((entry, index) => normalizeExecutor(entry, index, now)).filter((entry): entry is TimeWindowExecutor => entry !== null)
    : [];
  const tasks = Array.isArray(raw.tasks)
    ? raw.tasks.map((entry) => normalizeTask(entry, now)).filter((entry): entry is QueuedTask => entry !== null)
    : [];
  const activeExecutorIdBySession: Record<string, string> = {};
  if (isRecord(raw.activeExecutorIdBySession)) {
    for (const [sessionId, executorId] of Object.entries(raw.activeExecutorIdBySession)) {
      if (typeof executorId === 'string') activeExecutorIdBySession[sessionId] = executorId;
    }
  }
  const activePolicyBySession: Record<string, OverflowPolicy> = {};
  if (isRecord(raw.activePolicyBySession)) {
    for (const [sessionId, policy] of Object.entries(raw.activePolicyBySession)) {
      if (policy === 'pause' || policy === 'continue') activePolicyBySession[sessionId] = policy;
    }
  }
  const highestSeq = tasks.reduce((max, task) => Math.max(max, task.seq ?? 0), 0);
  return {
    version: STATE_VERSION,
    activeExecutorIdBySession,
    activePolicyBySession,
    executors: executors.length > 0 ? executors : seed.map((entry, index) => createExecutor(entry, index, now)),
    tasks,
    seq: typeof raw.seq === 'number' && raw.seq > highestSeq ? raw.seq : highestSeq,
  };
}

export interface StoreOptions {
  filePath?: string;
  now?: () => number;
  seed?: readonly SeedExecutor[];
  /** Disable disk access entirely (used by tests and dry runs). */
  memoryOnly?: boolean;
  logger?: { warn(message: string, error?: unknown): void; info?(message: string): void };
}

export interface LoadOutcome {
  state: PersistedState;
  /** True when a previous file existed and was read successfully. */
  restored: boolean;
  /** True when a corrupt file was moved aside and defaults were used. */
  recovered: boolean;
  error?: string;
}

/**
 * Serialized, atomic JSON store.
 *
 * Every mutation goes through `update()`, which runs the mutator against the
 * in-memory document and then writes the whole document once. Mutators never
 * see an interleaved state from another caller.
 */
export class RunnerStore {
  readonly filePath: string;
  readonly memoryOnly: boolean;
  #state: PersistedState;
  #now: () => number;
  #seed: readonly SeedExecutor[];
  #logger: StoreOptions['logger'];
  #writeChain: Promise<void> = Promise.resolve();
  #loaded = false;
  /**
   * A non-ENOENT read failure leaves us without the user's queue. Until the
   * file can be read again, writing would replace a healthy document with the
   * empty fallback, so writes are refused instead.
   */
  #readFailed = false;

  constructor(options: StoreOptions = {}) {
    this.filePath = options.filePath ?? defaultStatePath();
    this.memoryOnly = options.memoryOnly === true;
    this.#now = options.now ?? (() => Date.now());
    this.#seed = options.seed ?? DEFAULT_SEED_EXECUTORS;
    this.#logger = options.logger;
    this.#state = emptyState(this.#now(), this.#seed);
  }

  get state(): PersistedState {
    return this.#state;
  }

  get loaded(): boolean {
    return this.#loaded;
  }

  /** True when the state file exists but could not be read; writes are refused. */
  get readFailed(): boolean {
    return this.#readFailed;
  }

  /** Read the state file. A corrupt document is preserved as a `.corrupt-*` sibling. */
  async load(): Promise<LoadOutcome> {
    this.#loaded = true;
    this.#readFailed = false;
    if (this.memoryOnly) {
      this.#state = emptyState(this.#now(), this.#seed);
      return { state: this.#state, restored: false, recovered: false };
    }
    let text: string;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        const message = describeError(error);
        this.#logger?.warn(`timewindow-runner: cannot read ${this.filePath}: ${message}`);
        this.#readFailed = true;
        this.#state = emptyState(this.#now(), this.#seed);
        return { state: this.#state, restored: false, recovered: false, error: message };
      }
      this.#state = emptyState(this.#now(), this.#seed);
      await this.#persist(this.#state);
      return { state: this.#state, restored: false, recovered: false };
    }

    try {
      const parsed: unknown = JSON.parse(text);
      this.#state = normalizeState(parsed, this.#now(), this.#seed);
      return { state: this.#state, restored: true, recovered: false };
    } catch (error) {
      const message = describeError(error);
      const backup = `${this.filePath}.corrupt-${this.#now()}`;
      try {
        await copyFile(this.filePath, backup);
        this.#logger?.warn(`timewindow-runner: corrupt state moved to ${backup}: ${message}`);
      } catch (copyError) {
        this.#logger?.warn(`timewindow-runner: corrupt state could not be backed up: ${describeError(copyError)}`);
      }
      this.#state = emptyState(this.#now(), this.#seed);
      await this.#persist(this.#state);
      return { state: this.#state, restored: false, recovered: true, error: message };
    }
  }

  /**
   * Mutate the state and persist it. `mutator` may return `false` to skip the
   * write entirely (used by scheduler passes that change nothing).
   */
  async update(mutator: (state: PersistedState) => boolean | void): Promise<void> {
    if (this.#readFailed) {
      throw new Error(
        `timewindow-runner: state file ${this.filePath} could not be read; refusing to overwrite it`,
      );
    }
    const run = this.#writeChain.then(async () => {
      const changed = mutator(this.#state);
      if (changed === false || this.memoryOnly) return;
      await this.#persist(this.#state);
    });
    // Keep the chain alive even when one write fails, and surface the failure
    // to this caller only.
    this.#writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Wait for every queued write to finish. */
  async flush(): Promise<void> {
    await this.#writeChain;
  }

  async #persist(state: PersistedState): Promise<void> {
    const directory = path.dirname(this.filePath);
    await mkdir(directory, { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
    const body = `${JSON.stringify(state, null, 2)}\n`;
    try {
      await writeFile(temporary, body, 'utf8');
      await rename(temporary, this.filePath);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}