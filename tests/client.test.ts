/**
 * Client store tests: the Host data store inside `src/web/client.js` is a
 * classic script, so it is evaluated in a VM with a stub module loader. This
 * exercises the per-session refresh ordering that no DOM test can reach.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import vm from 'node:vm';

interface FetchCall {
  url: string;
  method: string;
  body?: string;
  resolve(value: { status: unknown; selection: unknown }): void;
  reject(error: Error): void;
}

interface Runner {
  watch(sessionId: string): () => void;
  refresh(): Promise<void>;
  call(op: string, body?: Record<string, unknown>): Promise<unknown>;
  getSnapshot(): {
    sessionId: string | null;
    selection: { executorId?: string } | null;
    selectionSessionId: string | null;
  };
}

interface Harness {
  runner: Runner;
  calls: FetchCall[];
}

async function clientHarness(): Promise<Harness> {
  const source = await readFile(new URL('../src/web/client.js', import.meta.url), 'utf8');
  const calls: FetchCall[] = [];
  const captured: Array<{ options: { inject: () => { runner: Runner } } }> = [];
  let plugin: { apply(ctx: unknown): void } | undefined;

  const fakeFetch = (url: string, init?: { method?: string; body?: string }): Promise<unknown> => {
    if (init?.method === 'POST') {
      const body = init.body ? JSON.parse(init.body) : {};
      return Promise.resolve({
        ok: true,
        json: async () => ({
          ok: true,
          value: {
            executorId: body.executorId,
            overflowPolicy: body.overflowPolicy ?? 'pause',
            open: true,
            nextOpenAt: null,
          },
        }),
      });
    }
    let resolve!: FetchCall['resolve'];
    let reject!: FetchCall['reject'];
    const promise = new Promise<unknown>((res, rej) => {
      resolve = (value) => res({ ok: true, json: async () => ({ ok: true, value }) });
      reject = (error) => rej(error);
    });
    calls.push({ url, method: 'GET', resolve, reject });
    return promise;
  };

  const context = {
    window: {
      __ModuleLoader__: {
        load(definition: { factory(require: (id: string) => unknown): { apply(ctx: unknown): void } }) {
          plugin = definition.factory((id: string) => {
            if (id === 'react') {
              return {
                createElement: () => null,
                Fragment: 'Fragment',
                useCallback: (fn: unknown) => fn,
                useEffect: () => undefined,
                useId: () => 'id',
                useMemo: (fn: () => unknown) => fn(),
                useRef: (value: unknown) => ({ current: value }),
                useState: (value: unknown) => [typeof value === 'function' ? (value as () => unknown)() : value, () => undefined],
                useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
              };
            }
            return { createPortal: () => null };
          });
        },
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
    document: {
      visibilityState: 'visible',
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      body: {},
      head: { append: () => undefined },
      createElement: () => ({ setAttribute: () => undefined, remove: () => undefined, textContent: '' }),
    },
    fetch: fakeFetch,
    setInterval: () => 1,
    clearInterval: () => undefined,
    console,
  };
  vm.runInNewContext(source, context, { filename: 'src/web/client.js' });
  assert.ok(plugin, 'the client half must register its module');

  plugin.apply({
    effect(factory: () => unknown) {
      return factory();
    },
    locale: { register: () => () => undefined },
    slots: {
      inject: (_name: string, factory: () => unknown) => factory(),
      register: (options: { inject: () => { runner: Runner } }) => {
        captured.push({ options });
        return () => undefined;
      },
    },
  });

  assert.ok(captured.length >= 1, 'the client half must register its slots');
  const first = captured[0];
  assert.ok(first);
  return { runner: first.options.inject().runner, calls };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('client store', () => {
  it('does not let a stale session response overwrite the new session', async () => {
    const { runner, calls } = await clientHarness();
    const unwatchA = runner.watch('session-A');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, 'timewindow-runner/state?sessionId=session-A');
    unwatchA();

    const unwatchB = runner.watch('session-B');
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.url, 'timewindow-runner/state?sessionId=session-B');
    assert.notEqual(runner.getSnapshot().selectionSessionId, 'session-B');

    // The new session resolves first.
    calls[1]?.resolve({ status: { executors: [], tasks: [], counts: {} }, selection: { executorId: 'tw-B' } });
    await flush();
    assert.equal(runner.getSnapshot().selection?.executorId, 'tw-B');
    assert.equal(runner.getSnapshot().selectionSessionId, 'session-B');

    // The request for the session the user left resolves afterwards; it must
    // be dropped instead of flashing the old executor (or immediate) chip.
    calls[0]?.resolve({ status: { executors: [], tasks: [], counts: {} }, selection: { executorId: 'tw-A' } });
    await flush();
    assert.equal(runner.getSnapshot().selection?.executorId, 'tw-B');
    assert.equal(runner.getSnapshot().selectionSessionId, 'session-B');
    unwatchB();
  });

  it('applies a POST refresh even when an older poll is still in flight', async () => {
    const { runner, calls } = await clientHarness();
    const unwatch = runner.watch('session-B');
    calls[0]?.resolve({ status: { executors: [], tasks: [], counts: {} }, selection: { executorId: 'tw-B' } });
    await flush();

    // A poll starts before the mutation and stays pending.
    const pendingPoll = runner.refresh();
    assert.equal(calls.length, 2);
    // The mutation itself answers immediately, then starts a fresh refresh.
    const selection = runner.call('select', { sessionId: 'session-B', executorId: 'tw-C' });
    await flush();
    assert.equal(calls.length, 3);
    calls[2]?.resolve({ status: { executors: [], tasks: [], counts: {} }, selection: { executorId: 'tw-C' } });
    await selection;
    await flush();
    assert.equal(runner.getSnapshot().selection?.executorId, 'tw-C');

    // The pre-mutation poll now resolves with stale data; it must be ignored.
    calls[1]?.resolve({ status: { executors: [], tasks: [], counts: {} }, selection: { executorId: 'tw-B' } });
    await pendingPoll;
    await flush();
    assert.equal(runner.getSnapshot().selection?.executorId, 'tw-C');
    unwatch();
  });
});