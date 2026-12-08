/**
 * The Host <-> Web transport.
 *
 * A third-party plugin has no generated Remote namespace (the shipped client
 * assembly mounts only its own), so the supported channel is one exact HTTP
 * route on the Host web server. The browser half fetches it document-relative;
 * the Host registers the absolute form and applies the Connection fence first,
 * which is what authenticates the request and stops cross-site access.
 */

import type { ExecutorInput, OverflowPolicy } from '../shared/types.ts';
import { IMMEDIATE_EXECUTOR_ID } from '../shared/types.ts';
import type { RunnerController } from './controller.ts';
import { ValidationError } from './controller.ts';

export interface RouteLoggerLike {
  warn(message: string, ...rest: unknown[]): void;
}

interface ServerRequestLike {
  method?: string;
  url?: string;
  headers?: unknown;
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array>;
}

interface ServerResponseLike {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
}

export interface WebServerLike {
  register(route: { kind: 'exact' | 'prefix'; path: string; handler: (req: never, res: never) => unknown }): () => void;
}

export interface ConnectionLike {
  requestRejection(request: { headers: unknown }): 401 | 403 | undefined;
}

export interface RoutesDeps {
  controller: RunnerController;
  webServer: WebServerLike;
  connection?: ConnectionLike;
  logger?: RouteLoggerLike;
  language?: 'zh' | 'en';
  /** Absolute route prefix, e.g. `/timewindow-runner`. */
  basePath?: string;
}

export const DEFAULT_ROUTE_PREFIX = '/timewindow-runner';

const MAX_BODY_BYTES = 128 * 1024;

function sendJson(res: ServerResponseLike, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

async function readJson(req: ServerRequestLike): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBufferLike);
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大');
    chunks.push(buffer);
  }
  if (size === 0) return {};
  const text = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
  return JSON.parse(text) as unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' ? value : undefined;
}

function readPolicy(source: Record<string, unknown>, key: string): OverflowPolicy | undefined {
  const value = source[key];
  return value === 'pause' || value === 'continue' ? value : undefined;
}

/**
 * Register the RPC route and return its disposer.
 */
export function registerRoutes(deps: RoutesDeps): () => void {
  const { controller, webServer } = deps;
  // Normalize once: the registered prefix and the op slice must agree, and a
  // trailing slash in the config must not shift every operation name by one.
  const basePath = (deps.basePath ?? DEFAULT_ROUTE_PREFIX).replace(/\/+$/, '') || DEFAULT_ROUTE_PREFIX;
  const language = deps.language ?? 'zh';
  const logger = deps.logger;
  let warnedMissingConnection = false;

  const authorize = (req: ServerRequestLike, res: ServerResponseLike): boolean => {
    if (!deps.connection) {
      // Fail closed: the connection fence is what authenticates the request.
      if (!warnedMissingConnection) {
        warnedMissingConnection = true;
        logger?.warn('timewindow-runner: connection service unavailable; rejecting route requests');
      }
      res.statusCode = 403;
      res.end();
      return true;
    }
    try {
      const rejection = deps.connection.requestRejection({ headers: req.headers });
      if (rejection === undefined) return false;
      res.statusCode = rejection;
      res.end();
      return true;
    } catch (error) {
      logger?.warn('timewindow-runner: route authorization failed', error);
      res.statusCode = 403;
      res.end();
      return true;
    }
  };

  const sessionState = (sessionId: string | undefined): Record<string, unknown> => {
    const status = controller.status(sessionId);
    return {
      status,
      selection: sessionId ? controller.getSessionSelection(sessionId) : null,
      defaultExecutorId: status.defaultExecutorId,
      immediateExecutorId: IMMEDIATE_EXECUTOR_ID,
    };
  };

  const dispatchOperation = async (op: string, raw: unknown, query: URLSearchParams): Promise<unknown> => {
    const body = asRecord(raw);
    switch (op) {
      case 'state': {
        const sessionId = readString(body, 'sessionId') ?? query.get('sessionId') ?? undefined;
        return sessionState(sessionId ?? undefined);
      }
      case 'select': {
        const sessionId = readString(body, 'sessionId');
        const executorId = readString(body, 'executorId');
        if (!sessionId) throw new ValidationError('缺少会话 ID');
        if (!executorId) throw new ValidationError('缺少执行器');
        return controller.setSessionSelection(sessionId, executorId, readPolicy(body, 'overflowPolicy'));
      }
      case 'create-executor': {
        const input = body.executor as ExecutorInput;
        return controller.createExecutor(input);
      }
      case 'update-executor': {
        const input = body.executor as ExecutorInput & { id: string };
        return controller.updateExecutor(input);
      }
      case 'delete-executor': {
        const id = readString(body, 'id');
        if (!id) throw new ValidationError('缺少执行器 ID');
        return controller.deleteExecutor(id);
      }
      case 'toggle-executor': {
        const id = readString(body, 'id');
        if (!id) throw new ValidationError('缺少执行器 ID');
        return controller.setExecutorEnabled(id, body.enabled !== false);
      }
      case 'run-now': {
        const id = readString(body, 'taskId');
        if (!id) throw new ValidationError('缺少任务 ID');
        return controller.runNow(id);
      }
      case 'cancel': {
        const id = readString(body, 'taskId');
        if (!id) throw new ValidationError('缺少任务 ID');
        return controller.cancelTask(id);
      }
      case 'retry': {
        const id = readString(body, 'taskId');
        if (!id) throw new ValidationError('缺少任务 ID');
        return controller.retryTask(id);
      }
      case 'set-policy': {
        const id = readString(body, 'taskId');
        const policy = readPolicy(body, 'overflowPolicy');
        if (!id) throw new ValidationError('缺少任务 ID');
        if (!policy) throw new ValidationError('缺少超窗策略');
        return controller.setTaskPolicy(id, policy);
      }
      case 'clear-finished': {
        const sessionId = readString(body, 'sessionId') ?? query.get('sessionId') ?? undefined;
        return { cleared: await controller.clearFinished(sessionId) };
      }
      case 'tasks':
        return controller.taskViews({ includeFinished: body.includeFinished === true });
      default:
        throw new ValidationError(`未知操作：${op}`);
    }
  };

  const handler = async (req: ServerRequestLike, res: ServerResponseLike): Promise<void> => {
    if (authorize(req, res)) return;
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      res.statusCode = 405;
      res.setHeader('allow', 'GET, POST');
      res.end();
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(String(req.url ?? '/'), 'http://localhost');
    } catch {
      sendJson(res, 400, { ok: false, error: 'bad url' });
      return;
    }
    const op = parsed.pathname.slice(basePath.length + 1).replace(/\/+$/, '') || 'state';
    try {
      const body = method === 'POST' ? await readJson(req) : {};
      const value = await dispatchOperation(op, body, parsed.searchParams);
      sendJson(res, 200, { ok: true, value });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = error instanceof ValidationError ? 400 : 500;
      if (status === 500) logger?.warn(`timewindow-runner: ${op} failed`, error);
      sendJson(res, status, { ok: false, error: message });
    }
  };

  return webServer.register({
    kind: 'prefix',
    // The web server matches `path === prefix || path.startsWith(`${prefix}/`)`,
    // so the registered prefix never carries a trailing slash.
    path: basePath,
    handler: handler as never,
  });
}

/** Localized banner text shared with the client dictionary. */
export function nextRunLabel(nextRunAt: number | null, language: 'zh' | 'en' = 'zh'): string {
  if (nextRunAt === null) return language === 'zh' ? '不会自动执行' : 'will not run automatically';
  const time = new Date(nextRunAt).toLocaleString(language === 'zh' ? 'zh-CN' : 'en-US', {
    hour: '2-digit',
    minute: '2-digit',
    month: '2-digit',
    day: '2-digit',
  });
  return language === 'zh' ? `${time} 自动执行` : `runs ${time}`;
}