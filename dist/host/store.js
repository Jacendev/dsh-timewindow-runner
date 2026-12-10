/**
 * Durable state for the time-window runner.
 *
 * The whole state lives in one JSON document so a crash can never leave the
 * executor list and the task queue disagreeing. Writes are serialized through
 * one promise chain and land via `write temp file + rename`, which is atomic on
 * every platform we run on.
 */
import { mkdir, open, readdir, readFile, rename, stat, unlink, copyFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { IMMEDIATE_EXECUTOR_ID } from "../shared/types.js";
import { formatTimeOfDay, isValidCalendarDate, isValidTimeOfDay, isValidTimezone, parseTimeOfDay } from "../shared/timewindow.js";
export const STATE_VERSION = 1;
export const DEFAULT_TIMEZONE = 'Asia/Shanghai';
/** How many `.corrupt-*` quarantine siblings are kept beside the state file. */
export const MAX_CORRUPT_BACKUPS = 3;
/**
 * Cross-process lock bounds (milliseconds). The wait bound exceeds the age
 * fallback below: a live holder is never stolen from, only waited out.
 */
export const LOCK_TIMEOUT_MS = 30_000;
/** Age after which a lock with an unparseable owner token counts as abandoned. */
export const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_MS = 15;
/** Where the state file lives: `$DSH_HOME/timewindow-runner.json` by default. */
export function defaultStatePath(env = process.env) {
    const configured = env.DSH_HOME?.trim();
    const home = configured && configured.length > 0 ? configured : path.join(homedir(), '.dsh');
    return path.join(home, 'timewindow-runner.json');
}
export const DEFAULT_SEED_EXECUTORS = [
    {
        name: '夜间错峰档',
        startTime: '18:00',
        endTime: '09:00',
        timezone: DEFAULT_TIMEZONE,
        defaultOverflowPolicy: 'pause',
    },
];
export function emptyState(now = Date.now(), seed = DEFAULT_SEED_EXECUTORS) {
    return {
        version: STATE_VERSION,
        activeExecutorIdBySession: {},
        activePolicyBySession: {},
        executors: seed.map((entry, index) => createExecutor(entry, index, now)),
        tasks: [],
        seq: 0,
    };
}
/** Canonical zero-padded `HH:mm` for a parseable time, otherwise unchanged. */
function normalizeTimeOfDay(value) {
    const minutes = parseTimeOfDay(value);
    return minutes === null ? value : formatTimeOfDay(minutes);
}
/**
 * A valid `YYYY-MM-DD` bound, trimmed; anything else (absent, empty, or a
 * date that does not exist) means "no bound on that side". Invalid bounds in
 * a hand-edited file degrade to unbounded instead of dropping the executor.
 */
function normalizeDateBound(value) {
    if (typeof value !== 'string')
        return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 && isValidCalendarDate(trimmed) ? trimmed : undefined;
}
/** Build a stored executor from user input, filling timestamps. */
export function createExecutor(seed, index, now) {
    const dateStart = normalizeDateBound(seed.dateStart);
    const dateEnd = normalizeDateBound(seed.dateEnd);
    return {
        id: `tw-${index + 1}`,
        name: seed.name,
        startTime: normalizeTimeOfDay(seed.startTime),
        endTime: normalizeTimeOfDay(seed.endTime),
        ...(dateStart ? { dateStart } : {}),
        ...(dateEnd ? { dateEnd } : {}),
        timezone: seed.timezone ?? DEFAULT_TIMEZONE,
        defaultOverflowPolicy: seed.defaultOverflowPolicy ?? 'pause',
        enabled: true,
        createdAt: now,
        updatedAt: now,
    };
}
const TASK_STATUSES = [
    'QUEUED_WAITING',
    'RUNNING',
    'PAUSED_OUT_OF_WINDOW',
    'COMPLETED',
    'FAILED',
    'CANCELLED',
];
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function normalizePolicy(value, fallback) {
    return value === 'pause' || value === 'continue' ? value : fallback;
}
function normalizeExecutor(raw, index, now) {
    if (!isRecord(raw))
        return null;
    const startTime = typeof raw.startTime === 'string' ? raw.startTime : '';
    const endTime = typeof raw.endTime === 'string' ? raw.endTime : '';
    if (!isValidTimeOfDay(startTime) || !isValidTimeOfDay(endTime))
        return null;
    const timezone = typeof raw.timezone === 'string' && isValidTimezone(raw.timezone) ? raw.timezone : DEFAULT_TIMEZONE;
    const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : now;
    const dateStart = normalizeDateBound(raw.dateStart);
    const dateEnd = normalizeDateBound(raw.dateEnd);
    return {
        id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `tw-${index + 1}`,
        name: typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name.trim() : `执行器 ${index + 1}`,
        startTime: normalizeTimeOfDay(startTime),
        endTime: normalizeTimeOfDay(endTime),
        ...(dateStart ? { dateStart } : {}),
        ...(dateEnd ? { dateEnd } : {}),
        timezone,
        defaultOverflowPolicy: normalizePolicy(raw.defaultOverflowPolicy, 'pause'),
        enabled: raw.enabled !== false,
        createdAt,
        updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt,
    };
}
function normalizeTask(raw, now) {
    if (!isRecord(raw))
        return null;
    const status = TASK_STATUSES.includes(raw.status) ? raw.status : null;
    if (!status)
        return null;
    const kind = raw.kind === 'goal' ? 'goal' : 'chat';
    const createdAt = typeof raw.createdAt === 'number' ? raw.createdAt : now;
    const chatPayload = isRecord(raw.chatPayload) && typeof raw.chatPayload.prompt === 'string'
        ? { ...raw.chatPayload, prompt: raw.chatPayload.prompt }
        : undefined;
    const goalPayload = isRecord(raw.goalPayload) && typeof raw.goalPayload.objective === 'string'
        ? { ...raw.goalPayload, objective: raw.goalPayload.objective }
        : undefined;
    if (kind === 'chat' && !chatPayload)
        return null;
    if (kind === 'goal' && !goalPayload)
        return null;
    return {
        id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `task-${createdAt.toString(36)}`,
        sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
        kind,
        executorId: typeof raw.executorId === 'string' ? raw.executorId : IMMEDIATE_EXECUTOR_ID,
        overflowPolicy: normalizePolicy(raw.overflowPolicy, 'pause'),
        status,
        ...(chatPayload ? { chatPayload: chatPayload } : {}),
        ...(goalPayload ? { goalPayload: goalPayload } : {}),
        createdAt,
        ...(typeof raw.startedAt === 'number' ? { startedAt: raw.startedAt } : {}),
        ...(typeof raw.windowOpenedAt === 'number' ? { windowOpenedAt: raw.windowOpenedAt } : {}),
        ...(typeof raw.pausedAt === 'number' ? { pausedAt: raw.pausedAt } : {}),
        ...(typeof raw.completedAt === 'number' ? { completedAt: raw.completedAt } : {}),
        ...(typeof raw.attempts === 'number' ? { attempts: raw.attempts } : {}),
        ...(raw.dispatchMode === 'initial' || raw.dispatchMode === 'resume' ? { dispatchMode: raw.dispatchMode } : {}),
        ...(typeof raw.priority === 'number' ? { priority: raw.priority } : {}),
        // Persisted so a reload cannot strip a live manual "run now" exemption;
        // restart recovery clears it (requeue/markPaused/markFailed all delete it).
        ...(raw.windowBypass === true ? { windowBypass: true } : {}),
        ...(raw.startedWork === true ? { startedWork: true } : {}),
        ...(typeof raw.lastError === 'string' ? { lastError: raw.lastError } : {}),
        ...(typeof raw.seq === 'number' ? { seq: raw.seq } : {}),
    };
}
/** Repair a parsed document; unknown or corrupt rows are dropped, not trusted. */
export function normalizeState(raw, now = Date.now(), seed = DEFAULT_SEED_EXECUTORS) {
    if (!isRecord(raw))
        return emptyState(now, seed);
    const executors = Array.isArray(raw.executors)
        ? raw.executors.map((entry, index) => normalizeExecutor(entry, index, now)).filter((entry) => entry !== null)
        : [];
    // Repair duplicate or reserved ids from hand-edited/legacy files: `find`
    // would otherwise return the first match while scheduler maps keep the last.
    // Renames are remapped onto task/session references below so repaired
    // executors do not silently orphan their queued work.
    const seenExecutorIds = new Set();
    const idRenames = new Map();
    for (const [index, executor] of executors.entries()) {
        if (executor.id === IMMEDIATE_EXECUTOR_ID || seenExecutorIds.has(executor.id)) {
            const from = executor.id;
            let suffix = index + 1;
            let candidate = `tw-${suffix}`;
            while (candidate === IMMEDIATE_EXECUTOR_ID || seenExecutorIds.has(candidate)) {
                suffix += 1;
                candidate = `tw-${suffix}`;
            }
            executor.id = candidate;
            if (!idRenames.has(from))
                idRenames.set(from, candidate);
        }
        seenExecutorIds.add(executor.id);
    }
    const tasks = Array.isArray(raw.tasks)
        ? raw.tasks.map((entry) => normalizeTask(entry, now)).filter((entry) => entry !== null)
        : [];
    const activeExecutorIdBySession = {};
    if (isRecord(raw.activeExecutorIdBySession)) {
        for (const [sessionId, executorId] of Object.entries(raw.activeExecutorIdBySession)) {
            if (typeof executorId === 'string')
                activeExecutorIdBySession[sessionId] = executorId;
        }
    }
    const activePolicyBySession = {};
    if (isRecord(raw.activePolicyBySession)) {
        for (const [sessionId, policy] of Object.entries(raw.activePolicyBySession)) {
            if (policy === 'pause' || policy === 'continue')
                activePolicyBySession[sessionId] = policy;
        }
    }
    for (const [from, to] of idRenames) {
        for (const task of tasks) {
            if (task.executorId === from)
                task.executorId = to;
        }
        for (const [sessionId, executorId] of Object.entries(activeExecutorIdBySession)) {
            if (executorId === from)
                activeExecutorIdBySession[sessionId] = to;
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
/**
 * Serialized, atomic JSON store.
 *
 * Every mutation goes through `update()`, which runs the mutator against the
 * in-memory document and then writes the whole document once. Mutators never
 * see an interleaved state from another caller.
 */
export class RunnerStore {
    filePath;
    memoryOnly;
    #state;
    #now;
    #seed;
    #logger;
    #writeChain = Promise.resolve();
    #loaded = false;
    /** Settles when an in-flight `load()` finishes; mutations wait for it. */
    #loadPromise = null;
    /**
     * Exact file body as last loaded or persisted by this process. A reload
     * whose on-disk text matches it is skipped, preserving in-memory changes
     * that have not been persisted yet (e.g. restart recovery).
     */
    #lastKnownBody = null;
    /**
     * A non-ENOENT read failure leaves us without the user's queue. Until the
     * file can be read again, writing would replace a healthy document with the
     * empty fallback, so writes are refused instead.
     */
    #readFailed = false;
    constructor(options = {}) {
        this.filePath = options.filePath ?? defaultStatePath();
        this.memoryOnly = options.memoryOnly === true;
        this.#now = options.now ?? (() => Date.now());
        this.#seed = options.seed ?? DEFAULT_SEED_EXECUTORS;
        this.#logger = options.logger;
        this.#state = emptyState(this.#now(), this.#seed);
    }
    get state() {
        return this.#state;
    }
    get loaded() {
        return this.#loaded;
    }
    /** True when the state file exists but could not be read; writes are refused. */
    get readFailed() {
        return this.#readFailed;
    }
    /**
     * Read the state file. A corrupt document is preserved as a `.corrupt-*` sibling.
     * Until this settles, `loaded` stays false and `update()` calls queue behind
     * it, so work arriving during startup is applied to the loaded document
     * instead of being overwritten when the load replaces the seed state.
     */
    async load() {
        this.#loaded = false;
        const run = this.#loadInternal();
        this.#loadPromise = run.then(() => {
            this.#loaded = true;
        }, () => {
            this.#loaded = true;
        });
        try {
            return await run;
        }
        finally {
            await this.#loadPromise;
        }
    }
    async #loadInternal() {
        this.#readFailed = false;
        if (this.memoryOnly) {
            this.#state = emptyState(this.#now(), this.#seed);
            return { state: this.#state, restored: false, recovered: false };
        }
        let text;
        try {
            text = await readFile(this.filePath, 'utf8');
        }
        catch (error) {
            if (error.code !== 'ENOENT') {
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
        let parsed;
        try {
            parsed = JSON.parse(text);
        }
        catch (error) {
            return this.#quarantineCorrupt(describeError(error));
        }
        if (!isRecord(parsed)) {
            // Valid JSON of the wrong shape would be silently reseeded by
            // normalizeState and then overwritten; quarantine it like corruption.
            return this.#quarantineCorrupt('state document is not an object');
        }
        this.#state = normalizeState(parsed, this.#now(), this.#seed);
        this.#lastKnownBody = text;
        return { state: this.#state, restored: true, recovered: false };
    }
    /**
     * Preserve an unreadable document as a `.corrupt-*` sibling before starting
     * from defaults. If neither copy nor rename works, refuse further writes
     * (`readFailed`) instead of overwriting the only copy of the queue.
     */
    async #quarantineCorrupt(message) {
        const backup = `${this.filePath}.corrupt-${this.#now()}`;
        let preserved = false;
        try {
            await copyFile(this.filePath, backup);
            preserved = true;
        }
        catch (copyError) {
            try {
                await rename(this.filePath, backup);
                preserved = true;
            }
            catch (renameError) {
                this.#logger?.warn(`timewindow-runner: corrupt state could not be backed up (copy: ${describeError(copyError)}; rename: ${describeError(renameError)})`);
            }
        }
        if (!preserved) {
            this.#readFailed = true;
            this.#state = emptyState(this.#now(), this.#seed);
            return { state: this.#state, restored: false, recovered: false, error: message };
        }
        this.#logger?.warn(`timewindow-runner: corrupt state moved to ${backup}: ${message}`);
        this.#state = emptyState(this.#now(), this.#seed);
        await this.#persist(this.#state);
        await this.#pruneCorruptBackups();
        return { state: this.#state, restored: false, recovered: true, error: message };
    }
    /** Keep only the newest quarantine siblings; older ones are removed best-effort. */
    async #pruneCorruptBackups() {
        try {
            const directory = path.dirname(this.filePath);
            const prefix = `${path.basename(this.filePath)}.corrupt-`;
            const names = await readdir(directory);
            const entries = [];
            for (const name of names) {
                if (!name.startsWith(prefix))
                    continue;
                try {
                    const info = await stat(path.join(directory, name));
                    entries.push({ name, mtimeMs: info.mtimeMs });
                }
                catch {
                    // Vanished between listing and stat; nothing to prune.
                }
            }
            entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
            for (const entry of entries.slice(MAX_CORRUPT_BACKUPS)) {
                await unlink(path.join(directory, entry.name)).catch(() => undefined);
            }
        }
        catch {
            // Pruning is housekeeping only; never fail a load over it.
        }
    }
    /**
     * Mutate the state and persist it. `mutator` may return `false` to skip the
     * write entirely (used by scheduler passes that change nothing).
     *
     * Cross-process safety: each update takes an advisory lock file, reloads
     * the document from disk, then applies the mutator and persists. Without
     * the reload, a second Host sharing this file would overwrite this
     * process's earlier writes with its stale in-memory copy (lost update);
     * the lock serializes the read-modify-write window between processes.
     * Locking is best-effort: an unwritable lock location degrades to the
     * previous in-process-only serialization instead of failing the update.
     */
    async update(mutator) {
        if (this.#loadPromise)
            await this.#loadPromise;
        if (this.#readFailed && !(await this.#tryRecoverRead())) {
            throw new Error(`timewindow-runner: state file ${this.filePath} could not be read; refusing to overwrite it`);
        }
        const run = this.#writeChain.then(async () => {
            const release = await this.#acquireLock();
            try {
                await this.#reloadFromDisk();
                if (this.#readFailed) {
                    throw new Error(`timewindow-runner: state file ${this.filePath} could not be read; refusing to overwrite it`);
                }
                // Roll back on `false`/throw: a mutator that changed then bailed must
                // not leak dirty in-memory state into the next successful persist.
                // A state holding uncloneable values (should not happen — messages
                // are plain JSON) degrades to no-snapshot instead of failing here.
                let snapshot = null;
                try {
                    snapshot = structuredClone(this.#state);
                }
                catch (cloneError) {
                    this.#logger?.warn(`timewindow-runner: state snapshot failed, continuing without rollback: ${describeError(cloneError)}`);
                }
                let changed;
                try {
                    changed = mutator(this.#state);
                }
                catch (error) {
                    if (snapshot)
                        this.#state = snapshot;
                    throw error;
                }
                if (changed === false) {
                    if (snapshot)
                        this.#state = snapshot;
                    return;
                }
                if (this.memoryOnly)
                    return;
                await this.#persist(this.#state);
            }
            finally {
                await release();
            }
        });
        // Keep the chain alive even when one write fails, and surface the failure
        // to this caller only.
        this.#writeChain = run.then(() => undefined, () => undefined);
        return run;
    }
    /**
     * Self-heal a previously failed read: if the file is readable and valid
     * again (or was deleted), adopt it and clear the refusal flag. Returns
     * false while the file stays unreadable/corrupt.
     */
    async #tryRecoverRead() {
        if (this.memoryOnly) {
            this.#readFailed = false;
            return true;
        }
        let text;
        try {
            text = await readFile(this.filePath, 'utf8');
        }
        catch (error) {
            if (error.code === 'ENOENT') {
                this.#readFailed = false;
                return true;
            }
            return false;
        }
        try {
            const parsed = JSON.parse(text);
            if (!isRecord(parsed))
                return false;
            this.#state = normalizeState(parsed, this.#now(), this.#seed);
            this.#lastKnownBody = text;
            this.#readFailed = false;
            this.#logger?.warn('timewindow-runner: state file is readable again; recovered from read failure');
            return true;
        }
        catch {
            return false;
        }
    }
    /** Re-read the document so a mutator never applies to a stale cross-process copy. */
    async #reloadFromDisk() {
        if (this.memoryOnly)
            return;
        let text;
        try {
            text = await readFile(this.filePath, 'utf8');
        }
        catch {
            return; // Missing/unreadable: keep the in-memory document.
        }
        if (text === this.#lastKnownBody)
            return; // No external writer since our last load/persist.
        let parsed;
        try {
            parsed = JSON.parse(text);
        }
        catch (error) {
            // An externally corrupted document must not be silently overwritten by
            // the next persist; refuse writes until the file is valid again
            // (update-time probe) or a restart quarantines it.
            this.#readFailed = true;
            this.#logger?.warn(`timewindow-runner: state changed on disk but is unreadable: ${describeError(error)}`);
            return;
        }
        if (!isRecord(parsed)) {
            this.#readFailed = true;
            this.#logger?.warn('timewindow-runner: state changed on disk but is not an object; refusing to overwrite it');
            return;
        }
        this.#state = normalizeState(parsed, this.#now(), this.#seed);
        this.#lastKnownBody = text;
    }
    /**
     * Take the sibling `.lock` file (exclusive create). Returns a release
     * function; on lock-location errors (e.g. read-only directory) returns a
     * no-op release so the update proceeds unlocked and the real persist
     * surfaces any underlying error.
     */
    async #acquireLock() {
        if (this.memoryOnly)
            return async () => undefined;
        const lockPath = `${this.filePath}.lock`;
        const deadline = Date.now() + LOCK_TIMEOUT_MS;
        for (;;) {
            try {
                const handle = await open(lockPath, 'wx');
                const token = `${process.pid} ${Date.now()} ${Math.random().toString(36).slice(2, 10)}`;
                try {
                    await handle.writeFile(`${token}\n`, 'utf8');
                }
                catch (writeError) {
                    // Do not leak an empty lock behind a degraded (unlocked) update.
                    await handle.close().catch(() => undefined);
                    await unlink(lockPath).catch(() => undefined);
                    this.#logger?.warn(`timewindow-runner: could not write state lock: ${describeError(writeError)}`);
                    return async () => undefined;
                }
                await handle.close();
                return async () => {
                    try {
                        // Compare the full token: a same-pid instance must not release a
                        // lock it no longer owns.
                        const owner = await readFile(lockPath, 'utf8');
                        if (owner.trim() === token)
                            await unlink(lockPath);
                    }
                    catch {
                        // Already gone (stale-stolen); nothing to release.
                    }
                };
            }
            catch (error) {
                if (error.code !== 'EEXIST')
                    return async () => undefined;
                if (await this.#lockIsStale(lockPath)) {
                    await unlink(lockPath).catch(() => undefined);
                    continue;
                }
                if (Date.now() >= deadline) {
                    throw new Error(`timewindow-runner: could not acquire state lock ${lockPath}`);
                }
                await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
            }
        }
    }
    /**
     * A lock is stale only when its owner is provably gone: a parseable pid
     * that no longer exists, or (for a token nobody finished writing) an age
     * beyond the fallback bound. A live holder — including another store
     * instance in this same process — is waited out, never stolen from.
     */
    async #lockIsStale(lockPath) {
        try {
            const content = await readFile(lockPath, 'utf8');
            const pid = Number(content.trim().split(/\s+/)[0]);
            if (Number.isInteger(pid) && pid > 0) {
                if (pid === process.pid)
                    return false;
                try {
                    process.kill(pid, 0);
                    return false;
                }
                catch (killError) {
                    return killError.code === 'ESRCH';
                }
            }
            const info = await stat(lockPath);
            return Date.now() - info.mtimeMs > LOCK_STALE_MS;
        }
        catch {
            return true; // Vanished mid-check; retrying the create is safe.
        }
    }
    /** Wait for every queued write to finish. */
    async flush() {
        if (this.#loadPromise)
            await this.#loadPromise;
        await this.#writeChain;
    }
    async #persist(state) {
        const directory = path.dirname(this.filePath);
        await mkdir(directory, { recursive: true });
        const temporary = `${this.filePath}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
        const body = `${JSON.stringify(state, null, 2)}\n`;
        try {
            // fsync the temp file (and, best-effort, its directory) so a power loss
            // after the rename cannot resurrect an empty document.
            const handle = await open(temporary, 'w');
            try {
                await handle.writeFile(body, 'utf8');
                await handle.sync();
            }
            finally {
                await handle.close();
            }
            await rename(temporary, this.filePath);
            this.#lastKnownBody = body;
            try {
                const directoryHandle = await open(directory, 'r');
                try {
                    await directoryHandle.sync();
                }
                finally {
                    await directoryHandle.close();
                }
            }
            catch {
                // Directory fsync is unsupported on some platforms; the rename above
                // has already published the document.
            }
        }
        catch (error) {
            await unlink(temporary).catch(() => undefined);
            throw error;
        }
    }
}
export function describeError(error) {
    if (error instanceof Error)
        return error.message;
    return String(error);
}
