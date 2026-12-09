/**
 * Global type definitions for the time-window runner plugin: executors, queued
 * tasks, persisted state, and the Host <-> Web RPC payloads.
 *
 * This file contains types only; it is erased when the module is loaded by a
 * runtime that strips TypeScript annotations.
 */

/** How a running task reacts when it leaves its executor's time window. */
export type OverflowPolicy = 'pause' | 'continue';

/** What kind of work a queued task carries. */
export type TaskKind = 'chat' | 'goal';

/** Lifecycle of one queued task. */
export type TaskStatus =
  | 'QUEUED_WAITING' // submitted outside the window, waiting for it to open
  | 'RUNNING' // dispatched, executing
  | 'PAUSED_OUT_OF_WINDOW' // ran out of the window under the `pause` policy
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

/** The built-in executor: everything passes straight through, no gating. */
export const IMMEDIATE_EXECUTOR_ID = 'immediate';

export interface TimeWindowExecutor {
  id: string;
  /** Human label, e.g. "夜间错峰档". */
  name: string;
  /** `HH:mm`, 24-hour, e.g. "18:00". */
  startTime: string;
  /** `HH:mm`, 24-hour, e.g. "09:00". Equal to startTime means all day. */
  endTime: string;
  /**
   * Optional absolute date range (`YYYY-MM-DD`, in `timezone`): the daily
   * window only opens for window instances whose start date falls inside it.
   * Absent means no bound on that side — the default is every day, forever.
   * An overnight window is anchored to the date it starts on, so the instance
   * starting on `dateEnd` runs to its normal end the next morning, and the
   * instance that started the day before `dateStart` does not leak into the
   * range's first morning.
   */
  dateStart?: string;
  /** See {@link TimeWindowExecutor.dateStart}. */
  dateEnd?: string;
  /** IANA zone the wall-clock times are read in. */
  timezone: string;
  /** Policy applied to new tasks unless the submission overrides it. */
  defaultOverflowPolicy: OverflowPolicy;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ChatTaskPayload {
  prompt: string;
  /**
   * The exact `UserMessage` the agent loop claimed, replayed verbatim when the
   * window opens so content blocks and attachments survive the wait.
   */
  message?: unknown;
  attachments?: unknown[];
  metadata?: Record<string, unknown>;
}

export interface GoalTaskPayload {
  /** Backfilled once the Goal exists. */
  goalId?: string;
  objective: string;
  maxSteps?: number;
  metadata?: Record<string, unknown>;
}

export interface QueuedTask {
  id: string;
  /** Owning dsh session. */
  sessionId: string;
  kind: TaskKind;
  executorId: string;
  /** Policy in force for this task (may override the executor default). */
  overflowPolicy: OverflowPolicy;
  status: TaskStatus;

  chatPayload?: ChatTaskPayload;
  goalPayload?: GoalTaskPayload;

  createdAt: number;
  /** Set when the task was first dispatched. */
  startedAt?: number;
  /** Set when the task was dispatched for the current window generation. */
  windowOpenedAt?: number;
  pausedAt?: number;
  completedAt?: number;
  /** Consecutive dispatch failures; a successful dispatch resets it to zero. */
  attempts?: number;
  /**
   * How the next dispatch must deliver work: replay the original message
   * (`initial`) or ask the model to continue after a checkpoint pause
   * (`resume`).
   */
  dispatchMode?: 'initial' | 'resume';
  /**
   * True once the agent loop admitted at least one model step for this task.
   * A task parked before its first step must replay the original prompt, not
   * ask the model to continue work that never started.
   */
  startedWork?: boolean;
  /**
   * Set by a manual "run now": the window gate lets this task run until it
   * settles, even though its window is closed. Cleared when the task settles
   * or parks, and by restart recovery (the manual intent is stale by then).
   */
  windowBypass?: boolean;
  /** Jump-the-queue marker for work recovered after a Host restart. */
  priority?: number;
  lastError?: string;
  /** Queue ordering tiebreak for tasks created in the same millisecond. */
  seq?: number;
}

export interface PersistedState {
  version: 1;
  /** Last executor picked per session. */
  activeExecutorIdBySession: Record<string, string>;
  /** Last overflow policy picked per session. */
  activePolicyBySession: Record<string, OverflowPolicy>;
  executors: TimeWindowExecutor[];
  tasks: QueuedTask[];
  /** Monotonic counter used for `QueuedTask.seq`. */
  seq: number;
}

/* ------------------------------------------------------------------ *
 * View models shared by the Host service, the RPC surface, and the UI *
 * ------------------------------------------------------------------ */

export interface ExecutorView extends TimeWindowExecutor {
  /** True when the executor's window contains "now" (date range included). */
  open: boolean;
  /**
   * Epoch ms of the next window opening, or null when the window never opens
   * again (an all-day window, or a date range that has passed).
   */
  nextOpenAt: number | null;
  /** Epoch ms when the currently open window closes, or null. */
  closesAt: number | null;
  /** Queued + paused task count bound to this executor. */
  pendingCount: number;
  /** Deterministic description such as "每日 18:00-09:00 (Asia/Shanghai)". */
  scheduleLabel: string;
}

export interface TaskView {
  id: string;
  sessionId: string;
  kind: TaskKind;
  status: TaskStatus;
  executorId: string;
  executorName: string;
  overflowPolicy: OverflowPolicy;
  /** First line of the prompt / objective, for list rendering. */
  title: string;
  prompt: string;
  createdAt: number;
  startedAt?: number;
  pausedAt?: number;
  completedAt?: number;
  lastError?: string;
  /** When the scheduler will next dispatch this task, if it is waiting. */
  nextRunAt: number | null;
  /** Goal details, when the task carries a Goal. */
  goal?: { objective: string; maxSteps?: number };
}

export interface RunnerStatusView {
  now: number;
  /** Server-resolved "current minute" per executor is in each ExecutorView. */
  executors: ExecutorView[];
  tasks: TaskView[];
  counts: {
    queued: number;
    paused: number;
    running: number;
    total: number;
  };
  defaultExecutorId: string;
  /** `false` when the Host could not load any executor configuration. */
  ready: boolean;
  /** Epoch ms of the next window opening among waiting tasks. */
  nextRunAt: number | null;
  /** Most recent task failures, so the UI can show them instead of hiding them. */
  recentFailures: TaskView[];
  lastTickAt?: number;
  lastError?: string;
}

export interface SessionSelection {
  sessionId: string;
  executorId: string;
  overflowPolicy: OverflowPolicy;
  /** Non-null when the selected executor gates this session right now. */
  open: boolean;
  nextOpenAt: number | null;
}

/* ------------------------------------------------------------------ *
 * RPC contract                                                       *
 * ------------------------------------------------------------------ */

export interface ExecutorInput {
  id?: string;
  name: string;
  startTime: string;
  endTime: string;
  /**
   * Optional `YYYY-MM-DD` bounds of the active date range. Empty/absent means
   * unbounded on that side (the executor repeats daily). Controllers treat an
   * absent bound on update as "clear that bound".
   */
  dateStart?: string;
  dateEnd?: string;
  timezone: string;
  defaultOverflowPolicy: OverflowPolicy;
  enabled: boolean;
}

export interface SubmitTaskInput {
  sessionId: string;
  kind: TaskKind;
  executorId: string;
  overflowPolicy?: OverflowPolicy;
  prompt: string;
  goalObjective?: string;
  maxSteps?: number;
  /** Goal this task was queued for, when known at submission time. */
  goalId?: string;
  /** Full user message to replay later (chat tasks). */
  message?: unknown;
}

/** Result of an RPC call; `ok: false` carries a user-displayable reason. */
export type RpcResult<T> = { ok: true; value: T } | { ok: false; error: string };