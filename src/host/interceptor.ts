/**
 * The interception layer.
 *
 * Two things happen here, both at supported extension points:
 *
 * 1. `agent/pre-step` (waterfall) is the gate. When the session's executor
 *    window is closed and a prompt would start a model request, the listener
 *    captures the message, records it in the durable queue, and answers
 *    `{ kind: 'reject' }`. The loop then closes the turn as `blocked` without a
 *    model call — zero tokens. At a later step of a running turn the same
 *    listener is the safe checkpoint: it parks the task instead of letting the
 *    next model request start.
 * 2. `agent/status` and `goal/changed` keep the queue honest: an idle agent
 *    finishes its chat task, and Goal phase changes settle or pause the Goal
 *    task that owns them.
 *
 * Nothing here interrupts a stream: `agent/pre-step` only runs between steps,
 * after the previous step's stream has settled.
 */

import type { OverflowPolicy, QueuedTask, SessionSelection, TimeWindowExecutor } from '../shared/types.ts';
import { IMMEDIATE_EXECUTOR_ID } from '../shared/types.ts';
import { isGoalMessage, isHumanMessage, messageText, promptTitle } from '../shared/messages.ts';
import { canDispatchNow } from '../shared/timewindow.ts';
import type { RunnerController } from './controller.ts';

/* ------------------------------------------------------------------ *
 * Minimal structural views of the Harness APIs this plugin uses       *
 * ------------------------------------------------------------------ */

export interface LoggerLike {
  warn(message: string, ...rest: unknown[]): void;
  info?(message: string, ...rest: unknown[]): void;
}

export interface InboxLike {
  append(target: 'next-turn' | 'next-step', message: unknown): void;
  remove(id: string): boolean;
}

export interface GoalViewLike {
  readonly id: string;
  readonly revision: number;
  readonly objective: string;
  readonly phase: string;
  /** Process-local continuation authority (`armed`/`disarmed`). */
  readonly activation?: string;
  readonly maxGoalRounds: number;
  readonly roundsStarted?: number;
  readonly blockedReason?: { code: string; message: string };
}

/** One `goal/changed` payload; a clear tombstone has no `goal`. */
export interface GoalChangedLike {
  readonly operation?: string;
  readonly goal?: GoalViewLike;
  readonly cleared?: { id?: string; revision?: number };
}

export interface GoalsServiceLike {
  get(agent: AgentLike): GoalViewLike | undefined;
  create?(agent: AgentLike, request: { objective: string; maxGoalRounds?: number }): { id: string; revision: number };
  pause?(agent: AgentLike, ref: { id: string; revision: number }): GoalViewLike;
  resume?(agent: AgentLike, ref: { id: string; revision: number }): GoalViewLike;
}

export interface AgentLike {
  readonly id: string;
  readonly status?: string;
  readonly inbox?: InboxLike;
  readonly session?: unknown;
  followup?(message: unknown): void;
}

export interface PreStepPayloadLike {
  agent: AgentLike;
  messages: unknown[];
  turn: number;
  step: number;
  signal?: { aborted?: boolean; throwIfAborted?(): void };
}

export interface HostContextLike {
  on(event: string, listener: (...args: never[]) => unknown, options?: unknown): () => void;
  get(name: string): unknown;
  logger?: LoggerLike;
  waterfall?(name: string, ...args: unknown[]): Promise<unknown>;
}

export const REJECT_DECISION = Object.freeze({ kind: 'reject' as const });

export interface InterceptorDeps {
  ctx: HostContextLike;
  controller: RunnerController;
  language: 'zh' | 'en';
  now?: () => number;
  logger?: LoggerLike;
  /** Goal service accessor; returns undefined when the goal subsystem is absent. */
  goals?: () => GoalsServiceLike | undefined;
}

export interface GateVerdict {
  action: 'pass' | 'reject';
  reason?: string;
}

/**
 * Install the gate and the lifecycle listeners.
 * @returns a disposer that removes every listener.
 */
export function installInterceptor(deps: InterceptorDeps): () => void {
  const { ctx, controller } = deps;
  const now = deps.now ?? (() => Date.now());
  const language = deps.language;
  let contextLogger: LoggerLike | undefined;
  try {
    contextLogger = ctx.logger as LoggerLike | undefined;
  } catch {
    // An uninjected logger service must not abort listener installation.
    contextLogger = undefined;
  }
  const logger = deps.logger ?? contextLogger;
  const disposers: Array<() => void> = [];

  const goals = (): GoalsServiceLike | undefined => {
    try {
      return deps.goals?.() ?? (ctx.get('goals') as GoalsServiceLike | undefined) ?? undefined;
    } catch {
      return undefined;
    }
  };

  function selectionFor(sessionId: string): SessionSelection {
    return controller.getSessionSelection(sessionId);
  }

  function gatingExecutor(selection: SessionSelection): TimeWindowExecutor | undefined {
    if (selection.executorId === IMMEDIATE_EXECUTOR_ID) return undefined;
    const executor = controller.executor(selection.executorId);
    if (!executor || !executor.enabled) return undefined;
    return executor;
  }

  /** The executor a running task was dispatched under, if it still exists. */
  function runningExecutor(task: QueuedTask): TimeWindowExecutor | undefined {
    const executor = controller.executor(task.executorId);
    return executor && executor.enabled ? executor : undefined;
  }

  /** Remember that the task actually reached a model step. */
  async function markStarted(taskId: string): Promise<void> {
    try {
      await controller.markTaskStarted(taskId);
    } catch (error) {
      logger?.warn('timewindow-runner: could not record task progress', error);
    }
  }

  function windowOpen(executor: TimeWindowExecutor, policy: OverflowPolicy): boolean {
    return canDispatchNow(now(), executor, { policy });
  }

  function closeReason(executor: TimeWindowExecutor): string {
    const next = controller.nextOpenFor(executor.id, now());
    // No next opening with a date end means the range itself has passed: the
    // task stays parked until a human runs it, extends the range, or switches
    // executor, instead of resuming at the next daily window.
    if (next === null && executor.dateEnd) {
      return language === 'zh'
        ? `已超过「${executor.name}」的日期范围（截至 ${executor.dateEnd}），任务挂起，等待人工处理`
        : `Past the “${executor.name}” date range (ended ${executor.dateEnd}); work is parked for manual handling`;
    }
    const when = next === null ? '' : new Date(next).toLocaleString();
    return language === 'zh'
      ? `已离开「${executor.name}」时间窗口，任务挂起${when ? `，将于 ${when} 恢复` : ''}`
      : `Left the “${executor.name}” window; work is parked${when ? ` and resumes ${when}` : ''}`;
  }

  /** Pause one Goal through its service so the round driver stops arming rounds. */
  function pauseGoal(agent: AgentLike, goalId?: string): boolean {
    const service = goals();
    if (!service || typeof service.pause !== 'function') return false;
    try {
      const view = service.get(agent);
      if (!view) return false;
      if (goalId && view.id !== goalId) return false;
      if (view.phase === 'paused' || view.phase === 'complete' || view.phase === 'blocked') return true;
      service.pause(agent, { id: view.id, revision: view.revision });
      return true;
    } catch (error) {
      logger?.warn('timewindow-runner: could not pause the goal', error);
      return false;
    }
  }

  /**
   * Decide what to do with one proposed step.
   *
   * `pass` delegates to the next listener (the normal request). `reject` closes
   * the turn without a model call; anything the step claimed has already been
   * captured into the queue or parked on the task.
   */
  async function gate(payload: PreStepPayloadLike): Promise<GateVerdict> {
    // Startup window: the seed state is not the loaded queue yet. Let the step
    // through untouched rather than gating against placeholder executors
    // (mutations themselves queue behind the load inside the store).
    if (!controller.isReady()) return { action: 'pass' };
    const agent = payload.agent;
    if (!agent || typeof agent.id !== 'string') return { action: 'pass' };
    const sessionId = agent.id;
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const step = typeof payload.step === 'number' ? payload.step : 1;

    const running = controller.runningTask(sessionId);
    const selection = selectionFor(sessionId);
    // A running task is judged by the executor and policy it was dispatched
    // under: the session selection may have moved on since then.
    const executor = running ? runningExecutor(running) : gatingExecutor(selection);
    if (!executor) return { action: 'pass' };

    const policy = running ? running.overflowPolicy : selection.overflowPolicy;
    const open = windowOpen(executor, policy);

    if (running) {
      // A continue-policy task is never gated, even after the window closes.
      if (running.overflowPolicy === 'continue') {
        await markStarted(running.id);
        return { action: 'pass' };
      }
      // A manual "run now" overrides the window until the task settles.
      if (running.windowBypass === true) {
        await markStarted(running.id);
        return { action: 'pass' };
      }
      if (open) {
        await markStarted(running.id);
        return { action: 'pass' };
      }

      if (running.kind === 'goal') {
        if (!pauseGoal(agent, running.goalPayload?.goalId)) return { action: 'pass' };
        await controller.pauseTask(running.id, closeReason(executor));
        return { action: 'reject', reason: 'goal-checkpoint' };
      }

      // Chat task: park it. Only a task that already reached a model step has
      // steering worth keeping; a task parked before its first step replays
      // its original prompt instead, so holding it would deliver it twice.
      if (running.startedWork === true) {
        const held = messages.filter((message) => messageText(message).length > 0);
        if (held.length > 0) await controller.holdMessages(running.id, held);
      }
      await controller.pauseTask(running.id, closeReason(executor));
      return { action: 'reject', reason: 'chat-checkpoint' };
    }

    // No task of ours runs here. Only the first step of a turn can carry a
    // fresh prompt; later steps belong to whatever turn the user started.
    if (open) return { action: 'pass' };
    if (step > 1) return { action: 'pass' };

    const human = messages.filter((message) => isHumanMessage(message));
    const goalRounds = messages.filter((message) => isGoalMessage(message));
    if (human.length === 0 && goalRounds.length === 0) return { action: 'pass' };

    if (goalRounds.length > 0) {
      const service = goals();
      const view = service?.get(agent);
      if (!view) return { action: 'pass' };
      const task = await controller.enqueueGoalTask({
        sessionId,
        executorId: executor.id,
        overflowPolicy: selection.overflowPolicy,
        objective: view.objective,
        maxRounds: view.maxGoalRounds,
        goalId: view.id,
      });
      if (!pauseGoal(agent, view.id)) return { action: 'pass' };
      logger?.info?.(`timewindow-runner: goal ${view.id} parked as ${task?.id ?? 'new task'}`);
      return { action: 'reject', reason: 'goal-outside-window' };
    }

    // Capture the prompt itself, keeping content blocks and attachments intact.
    const prompt = human.map((message) => messageText(message)).filter((text) => text.length > 0).join('\n\n');
    await controller.enqueueChatTask({
      sessionId,
      executorId: executor.id,
      overflowPolicy: selection.overflowPolicy,
      prompt: prompt || promptTitle(prompt),
      message: human.length === 1 ? human[0] : human,
    });
    logger?.info?.(`timewindow-runner: prompt parked for session ${sessionId}`);
    return { action: 'reject', reason: 'prompt-outside-window' };
  }

  /* ---------------------------------------------------------------- *
   * Listeners                                                        *
   * ---------------------------------------------------------------- */

  disposers.push(
    ctx.on('agent/pre-step', async (payload: PreStepPayloadLike, next: () => Promise<unknown>) => {
      try {
        const verdict = await gate(payload);
        if (verdict.action === 'reject') return REJECT_DECISION;
      } catch (error) {
        // Never trap a user's prompt because the gate itself failed.
        logger?.warn('timewindow-runner: pre-step gate failed; letting the step through', error);
      }
      return next();
    }),
  );

  disposers.push(
    ctx.on('agent/status', (payload: { agent?: AgentLike; status?: string }) => {
      if (!payload?.agent || payload.status !== 'idle') return;
      void controller.onAgentIdle(payload.agent.id).catch((error: unknown) => {
        logger?.warn('timewindow-runner: could not settle the task after idle', error);
      });
    }),
  );

  disposers.push(
    ctx.on('goal/changed', (payload: { agent?: AgentLike; change?: GoalChangedLike }) => {
      if (!controller.isReady()) return;
      const agent = payload?.agent;
      const change = payload?.change;
      if (!agent || !change) return;
      const phase = change.goal?.phase;
      void (async () => {
        if (change.operation === 'clear') {
          // A clear tombstone has no `goal`, so the phase branches cannot see
          // it; the task that owned the goal must be cancelled explicitly.
          await controller.onGoalCleared(agent.id, change.cleared?.id);
          return;
        }
        if (phase === 'complete' || phase === 'blocked' || phase === 'paused') {
          const reason = change.goal?.blockedReason?.message;
          await controller.onGoalPhase(agent.id, phase, reason, change.goal?.id);
          return;
        }
        if (change.operation !== 'create' || phase !== 'active') return;
        // A Goal was armed while the window is closed: park it immediately so
        // the round driver never starts a round.
        const selection = selectionFor(agent.id);
        const executor = gatingExecutor(selection);
        if (!executor || windowOpen(executor, selection.overflowPolicy)) return;
        if (controller.runningTask(agent.id)) return;
        const view = change.goal;
        if (!view) return;
        await controller.enqueueGoalTask({
          sessionId: agent.id,
          executorId: executor.id,
          overflowPolicy: selection.overflowPolicy,
          objective: view.objective,
          maxRounds: view.maxGoalRounds,
          goalId: view.id,
        });
        pauseGoal(agent, view.id);
      })().catch((error: unknown) => {
        logger?.warn('timewindow-runner: goal change handler failed', error);
      });
    }),
  );

  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose();
      } catch {
        // Disposal is best effort; the owning fiber is going away.
      }
    }
  };
}
