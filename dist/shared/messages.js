/**
 * Message helpers.
 *
 * The plugin stores and replays the exact `UserMessage` the agent loop claimed,
 * so a deferred prompt keeps its content blocks, attachments, and identity.
 * Messages are plain JSON, which lets them round-trip through the state file.
 */
/** Stable id generator; the agent loop only requires an opaque unique string. */
function newMessageId() {
    const cryptoObject = globalThis.crypto;
    if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
        return cryptoObject.randomUUID();
    }
    return `tw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
/** Build one user message with an explicit source kind. */
export function createUserMessage(text, source = { kind: 'user' }) {
    const content = typeof text === 'string' ? [{ type: 'text', text }] : text;
    return { id: newMessageId(), role: 'user', content, source };
}
/** Concatenate the text blocks of one message. */
export function messageText(message) {
    if (typeof message !== 'object' || message === null)
        return '';
    const content = message.content;
    if (!Array.isArray(content))
        return '';
    return content
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
        .trim();
}
/** True when the message was typed by the human in the composer. */
export function isHumanMessage(message) {
    const source = message?.source;
    return source?.kind === 'user';
}
/** True when the goal round driver produced the message. */
export function isGoalMessage(message) {
    const source = message?.source;
    return source?.kind === 'goal';
}
/** Goal id carried by a goal round message, when present. */
export function goalIdOf(message) {
    const source = message?.source;
    return typeof source?.goalId === 'string' ? source.goalId : undefined;
}
/** Reject anything that is not a usable user message before it reaches an agent. */
export function normalizeStoredMessage(raw) {
    if (typeof raw !== 'object' || raw === null)
        return null;
    const candidate = raw;
    if (typeof candidate.id !== 'string' || candidate.id.length === 0)
        return null;
    if (candidate.role !== 'user')
        return null;
    if (!Array.isArray(candidate.content) || candidate.content.length === 0)
        return null;
    const content = candidate.content.filter((block) => typeof block === 'object' && block !== null && typeof block.type === 'string');
    if (content.length === 0)
        return null;
    const source = typeof candidate.source === 'object' && candidate.source !== null && typeof candidate.source.kind === 'string'
        ? candidate.source
        : { kind: 'user' };
    return { id: candidate.id, role: 'user', content, source };
}
/**
 * The message that resumes a task which was parked at a safe checkpoint.
 *
 * The original prompt already ran (its turn ended at the checkpoint), so the
 * continuation must ask the model to pick the work back up. It is attributed to
 * the human so the resumed turn keeps the authority of the original request.
 */
export function continuationMessage(task, language = 'zh') {
    const text = language === 'zh'
        ? [
            '（时间窗口执行器）上一个时间窗口已经结束，当前工作已在安全检查点暂停，请不要重复已经完成的步骤。',
            '现在已进入下一个时间窗口，请从上次中断的地方继续完成任务。如果任务已经完成，请给出简要的总结。',
        ].join('\n')
        : [
            '(Time window runner) The previous time window closed, so the work was paused at a safe checkpoint. Do not repeat finished steps.',
            'A new time window is open now. Continue the task from where it stopped; if it is already complete, give a short summary.',
        ].join('\n');
    return createUserMessage(text, { kind: 'user', timewindow: { kind: task.kind, resumed: true } });
}
/** First meaningful line of a prompt, bounded for lists. */
export function promptTitle(text, fallback = '') {
    const line = text
        .split(/\r?\n/)
        .map((entry) => entry.trim())
        .find((entry) => entry.length > 0);
    if (!line)
        return fallback;
    const collapsed = line.replace(/\s+/g, ' ');
    return collapsed.length > 90 ? `${collapsed.slice(0, 87)}…` : collapsed;
}
