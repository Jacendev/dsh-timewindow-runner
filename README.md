# dsh-timewindow-runner

A DeepSeek Harness (`dsh`) bundle that runs chat prompts and Goal tasks **only inside time windows you define** — overnight, midday, off-peak — with zero model requests while the window is closed.

English | [中文](README.zh.md)

- **Executors**: `immediate` (the built-in pass-through) plus any number of named windows such as `12:00-14:00`, `18:00-09:00` (overnight), or `00:00-00:00` (all day). An executor may also carry an optional absolute date range (e.g. Dec 1–5), so its daily window only opens inside that range; empty means no bound, and the default is still daily forever.
- **Overflow policy per task**: `pause` parks running work at the next safe checkpoint when the window closes and resumes it in the next window; `continue` let it finish. The policy applies to the date-range end too: `continue` runs past it to completion, while `pause` stays parked past the range until you run it now, extend the range, or switch executor.
- **Zero-token queueing**: a prompt submitted outside its window never reaches the model. It is stored, shown above the composer, and replayed verbatim when the window opens.
- **Goal tasks**: a Goal armed outside the window is parked and resumed later instead of burning rounds at the wrong time.
- **Durable**: `$DSH_HOME/timewindow-runner.json`, written atomically, recovered after a crash or restart.

## Plugin detail page

![Schematic preview of the Time window runner plugin detail page: title, description, enable toggle, and the preview illustration shown below the description](docs/detail-page.png)

*Schematic rendering with example copy only — it shows no account, local path, session, or prompt data. The illustration framed in the mockup is the same `docs/preview.svg` used on the actual detail page.*

## Use

1. In the composer tool row, open the clock chip and pick a time window executor (`立即执行` / `Run immediately` stays the default).
2. Choose the overflow policy for this session: `超窗暂停` (`Pause at window end`) or `超窗继续` (`Finish after window end`).
3. Submit as usual. Outside the window the chip shows a queue badge and the band above the composer lists the waiting task with its next run time, plus **Run now** and **Cancel**. **Run now** overrides the window for that task until it settles, then the normal gate applies again.
4. `Manage time windows…` in the chip opens the executor editor: add, edit, delete, and enable executors, pick a default policy, set the window times on two snapping scroll wheels (hours and minutes; keyboard arrows, PageUp/PageDown, Home/End work too), and optionally bound the executor to an absolute date range with the start/end date fields (leave empty for no limit).

The agent can do the same through the `timewindow` tool (`status`, `list`, `queue`, `run_now`, `cancel`, `set_policy`, and the executor actions).

## How it works

| Piece | File | Role |
|---|---|---|
| Time window math | `src/shared/timewindow.ts` | Pure functions: `HH:mm` parsing, timezone-aware minute extraction, same-day and overnight interval tests, optional date-range phases (an instance's start date must lie in range), next-boundary and window-close timestamps, DST-safe zone arithmetic. |
| Messages | `src/shared/messages.ts` | Builds, validates, and replays the exact `UserMessage` the agent loop claimed. |
| Store | `src/host/store.ts` | One JSON document, serialized writes behind a cross-process lock file (reload-before-update, so two Hosts sharing one file cannot lose each other's writes), fsynced temp-file + `rename` publication, corruption quarantine (newest 3 kept), schema repair on load. |
| Scheduler | `src/host/scheduler.ts` | Pure queue state machine plus the 15-second tick and a one-shot timer aimed at the next window boundary: selects at most one waiting task per session, in submission order, when its window is open. Restart recovery lives here. |
| Controller | `src/host/controller.ts` | Executor CRUD, submission, manual run, cancel, policy changes, queue view models, and the dispatch-failure budget. |
| Interceptor | `src/host/interceptor.ts` | The `agent/pre-step` gate, `agent/status` settlement, and `goal/changed` parking. |
| Transport | `src/host/routes.ts` | One HTTP route (`/timewindow-runner/*`) behind the Connection fence. |
| Tool | `src/host/tool.ts` | The `timewindow` agent tool, backed by the same controller methods as the UI. |
| Web | `src/web/client.js` | Composer chip, queue band, and management modal in three live slots. |

Interception happens at `agent/pre-step`, the only supported place where a step can be declined. When the window is closed the listener captures the claimed message, records it in the queue, and answers `{ kind: 'reject' }`: the loop closes the turn as `blocked` **without a model request**. Because `pre-step` only runs between steps, a checkpoint never truncates a streaming response. When the window opens the scheduler delivers the stored message through `agent.followup()` for chat tasks, or creates/resumes the Goal through `ctx.goals` for Goal tasks.

## Install

The Host modules are TypeScript in `src/`, compiled to plain JavaScript in `dist/` by `tsc` — and the compiled output is committed to this repository, so installing from the URL above needs no build step and no build permission. (The compiled entry matters: an installed bundle lives under the profile's `node_modules`, where Node refuses to strip types from `.ts` files, so loading the sources directly fails with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`.) The Web half is a plain browser module.

Install it from the repository:

```
Plugins → Add plugin → https://github.com/Jacendev/dsh-timewindow-runner
```

or, with the plugin manager available:

```
plugin_manager install_bundle https://github.com/Jacendev/dsh-timewindow-runner
```

The plugin manager takes a hosted repository URL as above, its `github:Jacendev/dsh-timewindow-runner` shorthand, an npm spec, a tarball, or an absolute path. A relative path, and a `~/` form, is refused — to develop against a local clone, pass that clone's absolute path.

`cordis.patch.yml` inserts one Host row. `locale/en.json` and `locale/zh.json` carry the Plugin Manager title, description, and detail page.

## Compatibility

One build supports both **DSH 0.2.2-rc.5** and **0.3.0-rc.1 and later 0.3.x** (`package.json` declares `engines.dsh: ">=0.2.2-rc.5 <0.3.1-0"`). Three plugin surfaces changed between those releases; the plugin probes each at runtime instead of branching on the version:

- **Request admission**: 0.3 replaced `ctx.connection.requestRejection()` with `admit()` (which can also answer 503). Where `requestRejection()` exists the plugin keeps calling it; on 0.3 it does not, so the route declares `auth: 'required'` and the web server admits the request before the handler runs. The plugin never calls `admit()`: it resolves `connection.authentication`, which a third-party context would have to inject. With neither API it refuses with 403.
- **Route policy**: 0.3's `webServer.register()` gained an `auth` field that defaults to `required`. The plugin states `auth: 'required'`; 0.2.2-rc.5 ignores the field, so Connection authenticates the route on both releases.
- **Service mount order**: the web server mounts after this plugin on both releases, and the tool registry does too on 0.3, so `ctx.get()` can miss them during `apply`. The plugin registers the route and the tool through `ctx.inject([...], …)` instead, keeping the one-shot path for contexts without `inject`.
- The browser half is version-agnostic: React 18 (0.2) and React 19 (0.3) both come from the module table, and the plugin only requires `react` and `react-dom`.

Running 0.3.x additionally needs Node.js `^24.22.3 || >=26.13.1` (0.2.2-rc.5 asks for `>=24.9.0`) — a DSH requirement, not the plugin's.

## Configuration

The patch row accepts:

```yaml
- insert:
    - id: dsh-timewindow-runner
      name: '@local/dsh-timewindow-runner'
      config:
        tickMs: 15000            # scheduling poll
        dispatchTimeoutMs: 30000 # per-dispatch timeout (a hung dispatch counts as a failure)
        language: zh             # host-side labels
        resumeRunningTasks: true # replay work interrupted by a restart
        historyLimit: 200        # finished task records kept on disk
        statePath: ~/.dsh/timewindow-runner.json
```

## Requirements and limitations

- Time windows are wall-clock ranges in an IANA timezone. An executor's optional date range (`dateStart`/`dateEnd`, `YYYY-MM-DD`, inclusive, in its timezone) bounds which instances open: an overnight instance is anchored to the date it starts on, so the one starting on `dateEnd` runs to its normal morning end, while the instance that started the day before `dateStart` does not count as the range's first morning. Each bound is independent — a start alone means "from that date, daily", an end alone means "daily until that date", and neither (the default) means daily forever. There are no weekday masks or multiple time ranges per executor.
- A prompt suppressed outside its window is not written to the session log as a `user/message`; it reappears when it actually runs. Its queue entry lives in the band above the composer, which polls the Host every 3 seconds — expect up to that delay before the queued task appears. A dispatch that fails stays visible in that band with its error and a **Retry** action instead of silently disappearing.
- A paused **chat** task that already reached a model step resumes with a short continuation message. A task parked before its first step replays its original prompt instead, so a prompt is never delivered twice. Goal tasks resume through the Goal service (and are re-armed after a Host restart), so their own round prompts continue unchanged.
- Under `pause`, the checkpoint runs before the next model step. A single long streaming step finishes before the pause applies.
- The queue is serial per session: one task runs at a time, the rest wait.
- The queued banner sits above the shipped todo, Goal, and inbox-queue docks; those panels tuck under the composer card and displace themselves if a plugin is inserted between them.
- Inside a Goal, the round limit comes from the Goal, not from the executor.

## Development

```sh
npm test               # rebuilds dist/ from src/, then runs the unit and integration tests
npm run build          # tsc -p tsconfig.build.json: compile src/**/*.ts to dist/**/*.js
npm run typecheck      # tsc --noEmit over src/ (after `npm install` for the dev tools)
```

`tests/timewindow.test.ts` covers interval boundaries, overnight windows, exact next-start timestamps, DST changes, and date-range phases. `tests/state-machine.test.ts` covers queueing, dispatch, checkpoint pause, date-range expiry and recovery, store durability, the dispatch-failure budget, and goal bookkeeping. `tests/host.test.ts` loads the real plugin against a fake Harness context and exercises interception, scheduling, RPC, the tool, goal re-arming, and the manual-run bypass. `tests/client.test.ts` evaluates the browser store in a VM and checks per-session refresh ordering.

`tsconfig.json` serves editors and `npm run typecheck` (`noEmit`, `erasableSyntaxOnly`); `tsconfig.build.json` emits `dist/` with relative `.ts` imports rewritten to `.js`. Commit `dist/` together with any `src/` change — it is the shipped Host runtime (`npm test` rebuilds it, so a stale copy shows up as a diff). Tests import the TypeScript sources in `src/` directly (type stripping works outside `node_modules`), except the host integration test, which loads the real package entry and therefore exercises `dist/`.

## License

[MIT](LICENSE) © 2026 Jacendev
