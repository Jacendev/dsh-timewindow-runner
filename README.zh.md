# dsh-timewindow-runner

DeepSeek Harness（`dsh`）插件：让普通对话任务与 Goal 任务**只在自定义时间窗口内**执行——夜间错峰、午间、非高峰期——窗口外提交零 token 消耗。

[English](README.md) | 中文

- **执行器**：内置 `immediate`（立即执行，完全透传），可添加任意数量的窗口，例如 `12:00-14:00`、`18:00-09:00`（跨午夜）、`00:00-00:00`（全天）。执行器还可设定一个可选的绝对日期范围（如 12月1日–5日），每日窗口只在该范围内开启；留空即不限日期，默认依然是每天循环。
- **超窗策略（按任务生效）**：`pause` 在离开窗口后的**安全检查点**暂停，并在下一个窗口自动恢复；`continue` 一旦开始就跑到结束。该策略同样作用于日期范围的结束：`continue` 会越过范围跑完，`pause` 则在范围结束后一直挂起，直到手动「立即执行」、延长日期范围或切换执行器。
- **零消耗排队**：窗口外提交的提示词不会发给模型，而是落盘排队、显示在输入框上方，窗口开启时按原样回放。
- **Goal 任务**：窗口外创建的 Goal 会被挂起，避免在错误的时间消耗轮次，进窗后自动恢复推进。
- **持久化**：`$DSH_HOME/timewindow-runner.json`，原子写入，崩溃或重启后可恢复。

## 插件详情页

![时间窗口执行器插件详情页示意效果图：标题、说明、启用开关，以及说明下方展示的特性预览图](docs/detail-page.zh.png)

*示意效果图，仅使用示例文案 — 图中不含账号、本地路径、会话或提示词信息。图框内是实际详情页使用的同一张特性图（`docs/preview.svg`）。*

## 使用

1. 在输入框工具栏点击时钟按钮，选择时间窗口执行器（默认仍是 `立即执行`）。
2. 选择本次会话的超窗策略：`超窗暂停` 或 `超窗继续`。
3. 照常提交。窗口外提交时，时钟按钮显示队列角标，输入框上方列出等待中的任务、预计执行时间，以及「立即执行 / 取消」。「立即执行」会让该任务在结束前都绕过窗口门控，结束后恢复正常的窗口检查。
4. 下拉里的「管理时间窗口…」可以新增、编辑、删除、启停执行器，设置默认超窗策略；开始/结束时间用两个带吸附的滚轮（小时/分钟）选择，也支持方向键、PageUp/PageDown、Home/End；还可用开始/结束日期字段（留空即不限）给执行器设定绝对日期范围。

模型也可以通过 `timewindow` 工具完成同样的操作（`status`、`list`、`queue`、`run_now`、`cancel`、`set_policy` 以及执行器增删改）。

## 实现要点

- **拦截点**：`agent/pre-step`（waterfall）。窗口关闭时该监听器捕获被 claim 的消息、写入队列，并返回 `{ kind: 'reject' }`：这一轮以 `blocked` 结束，**不产生任何模型请求**。`pre-step` 只在两次 step 之间运行，因此暂停永远不会截断正在流式输出的回复。
- **恢复**：窗口开启后，scheduler 对对话任务调用 `agent.followup()` 回放原始消息；对 Goal 任务则通过 `ctx.goals` 创建或恢复 Goal。
- **存储**：单文件 JSON + 串行写锁 + 临时文件 `rename` 原子替换；损坏文件会被移到一边并重建默认配置。
- **通信**：第三方 bundle 没有生成的 Remote 命名空间，因此 Web 端通过一个受 Connection 校验的 HTTP 路由（`/timewindow-runner/*`）与 Host 通信。

## 安装

从仓库直接安装：

```
插件 → 添加插件 → https://github.com/Jacendev/dsh-timewindow-runner
```

或使用插件管理器：

```
plugin_manager install_bundle https://github.com/Jacendev/dsh-timewindow-runner
```

插件管理器接受托管仓库 URL（如上）、`github:Jacendev/dsh-timewindow-runner` 简写、npm 包名、tarball，以及绝对路径。相对路径与 `~/` 形式会被拒绝；用本地克隆开发时请传绝对路径。

Host 模块是 `src/` 下的 TypeScript，经 `tsc` 编译为 `dist/` 下的纯 JavaScript，而编译产物已提交进本仓库，因此按上方式从 URL 安装无需构建、也无需构建授权。（使用编译后的入口是必需的：安装后的 bundle 位于 profile 的 `node_modules` 下，Node 会拒绝剥离 `.ts` 文件中的类型，直接加载源码会以 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` 失败。）Web 端是纯浏览器模块。

## 兼容性

同一份代码同时支持 **DSH 0.2.2-rc.5** 与 **0.3.0-rc.1 及之后的 0.3.x**（`package.json` 的 `engines.dsh` 声明为 `>=0.2.2-rc.5 <0.3.1-0`）。两版之间 DSH 改动了三处插件表面，插件在运行时按能力探测，而不是按版本分支：

- **请求鉴权**：0.3 把 `ctx.connection.requestRejection()` 换成了 `admit()`（拒绝码新增 503）。`requestRejection()` 存在时插件继续调用它；0.3 已没有它，因此路由显式声明 `auth: 'required'`，由 web server 在进入 handler 之前完成鉴权。插件**不调用** `admit()`：它内部会解析 `connection.authentication`，第三方上下文需要额外注入才能用。两者都不存在时 fail-closed 返回 403。
- **路由策略**：0.3 的 `webServer.register()` 新增 `auth` 字段并默认 `required`；插件显式传 `auth: 'required'`，0.2.2-rc.5 会忽略该字段，因此两版都由 Connection 鉴权。
- **服务挂载时机**：web 服务在两版都在本插件之后挂载，工具注册表在 0.3 也如此，因此 `ctx.get()` 在 `apply` 时可能取不到。插件改用 `ctx.inject([...], …)` 延迟注册路由与工具（上下文没有 `inject` 时仍走一次性注册）。
- 客户端半边不区分版本：0.2 的 React 18 与 0.3 的 React 19 都由浏览器模块表提供，插件只 `require('react')` 与 `react-dom`。

运行 0.3.x 时另需 Node.js `^24.22.3 || >=26.13.1`（0.2.2-rc.5 为 `>=24.9.0`）—— 这是 DSH 自身的要求，与插件无关。

## 配置

```yaml
- insert:
    - id: dsh-timewindow-runner
      name: '@local/dsh-timewindow-runner'
      config:
        tickMs: 15000            # 调度轮询间隔
        dispatchTimeoutMs: 30000 # 单次派发超时（挂起的派发计为失败）
        language: zh             # Host 侧文案
        resumeRunningTasks: true # 重启后是否重放被打断的任务
        historyLimit: 200        # 保留的已完成任务记录数
        statePath: ~/.dsh/timewindow-runner.json
```

## 限制

- 时间窗口是某个 IANA 时区内的墙钟区间。执行器可选的日期范围（`dateStart`/`dateEnd`，`YYYY-MM-DD`，含两端，按执行器时区）决定哪些窗口实例会开启：跨午夜窗口以开始日期为准——结束日期当晚开始的实例会跑到次日正常结束时间，而前一天开始的实例不会算作范围第一天的凌晨。两个界限相互独立：只填开始表示「自该日起每天循环」，只填结束表示「每天循环至该日」，都不填（默认）则无限每天循环。星期屏蔽与单个执行器的多个时间区间仍不支持。
- 窗口外被抑制的提示词不会写入会话日志的 `user/message`，它会在真正执行时出现在对话里；排队信息显示在输入框上方的队列条中，客户端每 3 秒轮询一次 Host，因此排队结果最多会有约 3 秒延迟。派发失败会留在队列条里并给出错误与「重试」，不会静默消失。
- 暂停后的**对话任务**如果已经跑过模型步骤，会用一条简短的「继续」消息恢复；如果它在首个模型步骤前就被挂起，则按原样重放原始提示词，因此不会重复投递。Goal 任务通过 Goal 服务恢复，Host 重启后会重新 arm。
- `pause` 的检查点发生在下一次模型推理之前；单次超长流式输出会先跑完再暂停。
- 同一会话内队列串行执行：同一时间只跑一个任务。
- 队列条位于内置 todo、Goal、收件箱队列条之上：这些面板通过负边距贴合输入卡片，插在它们之间会破坏贴边效果。
- Goal 的轮次上限来自 Goal 自身，而非执行器。

## 开发

```sh
npm test               # 先重新构建 dist/，再运行单元与集成测试
npm run build          # tsc -p tsconfig.build.json：将 src/**/*.ts 编译到 dist/**/*.js
npm run typecheck      # 对 src/ 做 tsc --noEmit（先执行 `npm install` 安装开发工具）
```

- `tests/timewindow.test.ts`：区间边界、跨午夜、下次开启时间戳、夏令时、日期范围阶段。
- `tests/state-machine.test.ts`：入队、触发、超窗暂停、日期范围到期与恢复、重启恢复、存储可靠性。
- `tests/host.test.ts`：用模拟的 Harness context 加载真实插件，覆盖拦截、调度、RPC、工具、Goal 重启恢复与手动立即执行。
- `tests/client.test.ts`：在 VM 中评估浏览器端 store，校验按会话的刷新顺序。

`tsconfig.json` 服务于编辑器与 `npm run typecheck`（`noEmit`、`erasableSyntaxOnly`）；`tsconfig.build.json` 负责产出 `dist/`，并把相对导入的 `.ts` 后缀改写为 `.js`。改动 `src/` 时请把 `dist/` 一并提交——它就是交付的 Host 运行时（`npm test` 会先重新构建，过期的副本会以 diff 形式暴露）。测试直接导入 `src/` 中的 TypeScript 源码（`node_modules` 之外类型剥离可用），唯独 Host 集成测试通过真实包入口加载，因此会实际走到 `dist/`。

## 许可

[MIT](LICENSE) © 2026 Jacendev
