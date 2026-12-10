/**
 * The agent-facing tool.
 *
 * The same controller methods back the tool and the Web UI, so a queued task
 * created by the model and one created by the composer behave identically
 * (see `references/user-actions.md`): one operation, two callers.
 */
import { IMMEDIATE_EXECUTOR_ID } from "../shared/types.js";
import { describeWindow } from "../shared/timewindow.js";
const ACTION_DESCRIPTIONS = {
    status: 'Queue counts, executor states, and the next dispatch time.',
    list: 'List queued, paused, and running tasks.',
    executors: 'List the configured time-window executors.',
    queue: 'Queue a prompt for this session to run when its window opens.',
    run_now: 'Run a queued or paused task immediately, outside its window.',
    cancel: 'Cancel a queued or paused task.',
    set_policy: 'Change a task\'s overflow policy (pause or continue).',
    create_executor: 'Create a time-window executor.',
    update_executor: 'Update a time-window executor.',
    delete_executor: 'Delete a time-window executor and cancel its waiting tasks.',
};
export function createTimeWindowTool(controller, language = 'zh') {
    const executorSummary = (executor) => `${executor.name} [${executor.id}] ${describeWindow(executor, language)} policy=${executor.defaultOverflowPolicy} ${executor.enabled ? 'enabled' : 'disabled'}`;
    return {
        name: 'timewindow',
        description: 'Manage the composer\'s time-window executors and their queue. A task bound to a time-window executor runs only inside that window; outside it the prompt is stored without any model request. Use action "status" to inspect the queue, "queue" to defer a prompt, and the executor actions to add or change windows.',
        parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
                action: {
                    type: 'string',
                    description: Object.entries(ACTION_DESCRIPTIONS)
                        .map(([action, text]) => `${action}: ${text}`)
                        .join(' | '),
                    enum: Object.keys(ACTION_DESCRIPTIONS),
                },
                prompt: { type: 'string', description: 'Prompt to defer (action queue).' },
                executor_id: { type: 'string', description: 'Target executor id; omit to use the session\'s selected executor.' },
                task_id: { type: 'string', description: 'Task id (actions run_now, cancel, set_policy).' },
                policy: { type: 'string', description: 'Overflow policy: pause or continue.', enum: ['pause', 'continue'] },
                name: { type: 'string', description: 'Executor name (create_executor, update_executor).' },
                start_time: { type: 'string', description: 'Window start HH:mm, e.g. 18:00.' },
                end_time: { type: 'string', description: 'Window end HH:mm, e.g. 09:00.' },
                start_date: {
                    type: 'string',
                    description: 'First active date YYYY-MM-DD for create_executor/update_executor (inclusive, in the executor timezone). Omit for no lower bound; on update, omit to keep the existing bound and pass "" to clear it.',
                },
                end_date: {
                    type: 'string',
                    description: 'Last active date YYYY-MM-DD for create_executor/update_executor (inclusive). Omit for no upper bound (daily forever); on update, omit to keep the existing bound and pass "" to clear it.',
                },
                timezone: { type: 'string', description: 'IANA timezone, e.g. Asia/Shanghai.' },
                enabled: { type: 'boolean', description: 'Whether the executor may dispatch.' },
            },
            required: ['action'],
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: true,
                properties: {
                    summary: { type: 'string' },
                },
                required: ['summary'],
            },
            render: (_args, value) => {
                const summary = value?.summary ?? '';
                return [{ type: 'text', text: summary }];
            },
        },
        async execute(args, exec) {
            const action = String(args.action ?? 'status');
            const sessionId = exec.agent?.id;
            const policy = args.policy === 'continue' ? 'continue' : args.policy === 'pause' ? 'pause' : undefined;
            switch (action) {
                case 'status': {
                    if (!sessionId)
                        throw new Error('status requires a session');
                    const status = controller.status(sessionId);
                    const lines = [
                        `queued=${status.counts.queued} paused=${status.counts.paused} running=${status.counts.running}`,
                        ...status.executors.map((executor) => `${executor.open ? 'OPEN ' : 'closed'} ${executorSummary(executor)}`),
                    ];
                    if (status.nextRunAt)
                        lines.push(`next dispatch at ${new Date(status.nextRunAt).toISOString()}`);
                    return {
                        summary: lines.join('\n'),
                        counts: status.counts,
                        nextRunAt: status.nextRunAt,
                        executors: status.executors.map((executor) => ({
                            id: executor.id,
                            name: executor.name,
                            open: executor.open,
                            nextOpenAt: executor.nextOpenAt,
                            dateStart: executor.dateStart ?? null,
                            dateEnd: executor.dateEnd ?? null,
                            enabled: executor.enabled,
                        })),
                    };
                }
                case 'list': {
                    if (!sessionId)
                        throw new Error('list requires a session');
                    const tasks = controller.taskViews({ sessionId, includeFinished: false });
                    return {
                        summary: tasks.length === 0
                            ? 'No queued, paused, or running tasks.'
                            : tasks
                                .map((task) => `${task.id} ${task.status} ${task.executorName} policy=${task.overflowPolicy} ${task.title}${task.nextRunAt ? ` next=${new Date(task.nextRunAt).toISOString()}` : ''}`)
                                .join('\n'),
                        tasks: tasks.map((task) => ({
                            id: task.id,
                            status: task.status,
                            kind: task.kind,
                            executor: task.executorName,
                            policy: task.overflowPolicy,
                            title: task.title,
                            nextRunAt: task.nextRunAt,
                        })),
                    };
                }
                case 'executors': {
                    const executors = controller.executorViews();
                    return {
                        summary: executors.length === 0 ? 'No time-window executors configured.' : executors.map(executorSummary).join('\n'),
                        executors: executors.map((executor) => ({
                            id: executor.id,
                            name: executor.name,
                            startTime: executor.startTime,
                            endTime: executor.endTime,
                            dateStart: executor.dateStart ?? null,
                            dateEnd: executor.dateEnd ?? null,
                            timezone: executor.timezone,
                            defaultOverflowPolicy: executor.defaultOverflowPolicy,
                            enabled: executor.enabled,
                            open: executor.open,
                            nextOpenAt: executor.nextOpenAt,
                        })),
                    };
                }
                case 'queue': {
                    if (!sessionId)
                        throw new Error('queue requires a session');
                    const prompt = typeof args.prompt === 'string' ? args.prompt : '';
                    if (prompt.trim().length === 0)
                        throw new Error('queue requires a prompt');
                    const selection = controller.getSessionSelection(sessionId);
                    const executorId = typeof args.executor_id === 'string' && args.executor_id.length > 0
                        ? args.executor_id
                        : selection.executorId;
                    if (executorId === IMMEDIATE_EXECUTOR_ID) {
                        throw new Error('The session is set to immediate execution; queue it from the composer selector first.');
                    }
                    const task = await controller.submitTask({
                        sessionId,
                        kind: 'chat',
                        executorId,
                        ...(policy ? { overflowPolicy: policy } : {}),
                        prompt,
                    });
                    return {
                        summary: task
                            ? `Queued ${task.id} on ${controller.executorLabel(executorId)} as ${task.status}.`
                            : 'Executor passed the prompt through; nothing was queued.',
                        taskId: task?.id ?? null,
                        status: task?.status ?? null,
                    };
                }
                case 'run_now': {
                    const task = await controller.runNow(requireOwnTaskId(args, sessionId));
                    return { summary: `Dispatched ${task.id}; it is now ${task.status}.`, taskId: task.id, status: task.status };
                }
                case 'cancel': {
                    const task = await controller.cancelTask(requireOwnTaskId(args, sessionId));
                    return { summary: `Cancelled ${task.id}.`, taskId: task.id, status: task.status };
                }
                case 'set_policy': {
                    if (!policy)
                        throw new Error('set_policy requires policy=pause|continue');
                    const task = await controller.setTaskPolicy(requireOwnTaskId(args, sessionId), policy);
                    return { summary: `${task.id} now uses policy ${task.overflowPolicy}.`, taskId: task.id, policy: task.overflowPolicy };
                }
                case 'create_executor': {
                    const executor = await controller.createExecutor(executorInput(args, controller));
                    return { summary: `Created ${executorSummary(executor)}.`, executorId: executor.id };
                }
                case 'update_executor': {
                    const id = typeof args.executor_id === 'string' ? args.executor_id : '';
                    if (!id)
                        throw new Error('update_executor requires executor_id');
                    const current = controller.executor(id);
                    if (!current)
                        throw new Error(`unknown executor ${id}`);
                    const merged = { ...current, ...executorInput(args, controller, current) };
                    const executor = await controller.updateExecutor({
                        id,
                        name: merged.name,
                        startTime: merged.startTime,
                        endTime: merged.endTime,
                        dateStart: merged.dateStart,
                        dateEnd: merged.dateEnd,
                        timezone: merged.timezone,
                        defaultOverflowPolicy: merged.defaultOverflowPolicy,
                        enabled: merged.enabled,
                    });
                    return { summary: `Updated ${executorSummary(executor)}.`, executorId: executor.id };
                }
                case 'delete_executor': {
                    const id = typeof args.executor_id === 'string' ? args.executor_id : '';
                    if (!id)
                        throw new Error('delete_executor requires executor_id');
                    const result = await controller.deleteExecutor(id);
                    return { summary: `Deleted ${id}; cancelled ${result.cancelled} waiting task(s).`, executorId: id, cancelled: result.cancelled };
                }
                default:
                    throw new Error(`unknown action ${String(action)}`);
            }
        },
    };
    function requireTaskId(args) {
        const id = typeof args.task_id === 'string' ? args.task_id : '';
        if (!id)
            throw new Error(`${String(args.action)} requires task_id`);
        return id;
    }
    /**
     * Task actions are session-scoped: a prompt-injected or confused agent must
     * not cancel, run, or re-policy another session's queued work. Existence in
     * a foreign session is reported the same as "unknown".
     */
    function requireOwnTaskId(args, sessionId) {
        const id = requireTaskId(args);
        if (!sessionId)
            throw new Error(`${String(args.action)} requires a session`);
        const task = controller.findTask(id);
        if (!task || task.sessionId !== sessionId)
            throw new Error(`unknown task ${id} for this session`);
        return id;
    }
    function executorInput(args, fallback, current) {
        const policy = args.policy === 'continue' ? 'continue' : args.policy === 'pause' ? 'pause' : current?.defaultOverflowPolicy ?? 'pause';
        // Date bounds are partial on update: omitted keeps the current bound, an
        // explicit value replaces it, and "" clears it. On create, omitted/empty
        // simply means unbounded on that side.
        const resolveDateBound = (key, currentValue) => {
            const raw = args[key];
            if (typeof raw === 'string') {
                const trimmed = raw.trim();
                return trimmed.length > 0 ? trimmed : undefined;
            }
            return currentValue;
        };
        return {
            name: typeof args.name === 'string' && args.name.trim() ? args.name.trim() : current?.name ?? '新执行器',
            startTime: typeof args.start_time === 'string' ? args.start_time : current?.startTime ?? '18:00',
            endTime: typeof args.end_time === 'string' ? args.end_time : current?.endTime ?? '09:00',
            dateStart: resolveDateBound('start_date', current?.dateStart),
            dateEnd: resolveDateBound('end_date', current?.dateEnd),
            timezone: typeof args.timezone === 'string' ? args.timezone : current?.timezone ?? fallbackDefaultTimezone(fallback),
            defaultOverflowPolicy: policy,
            enabled: typeof args.enabled === 'boolean' ? args.enabled : current?.enabled ?? true,
        };
    }
}
function fallbackDefaultTimezone(controller) {
    return controller.executorViews()[0]?.timezone ?? 'Asia/Shanghai';
}
