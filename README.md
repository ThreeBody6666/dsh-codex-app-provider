# dsh-codex-app-provider

让 DeepSeek Harness 的主会话**直接和 Codex 对话**的持久 LLM provider。\n\n> 兼容 DSH **0.3.0-rc.1+**：session record API 已切到 `@deepseek-ai/dsh-session-store`。

- **provider id**：`codex-app`
- **一个长驻 `codex app-server` 子进程**：懒启动、单例、崩溃后自动重启
- **一个 DSH session = 一个 Codex thread**：thread id 写进 DSH session 日志，重启/续聊都 `thread/resume` 回同一个 thread
- **对话只存在 Codex 自己的 rollout 里**：`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`，DSH 侧只存映射，不另存一份对话
- 文本增量、推理、token usage、工具活动、审批、中断都接到 DSH 的 chunk / 会话事件上

---

## 1. 安装

插件是 host 主体 + 一个可选的 client 设置页（`dsh.client`），装进目标 profile 即可。

> **Windows 上请优先用 tarball 安装**。`dsh plugin add <目录>` 会让 pnpm 生成一个
> 指向 `F:/…` 的 junction，在 `nodeLinker: hoisted` 的 profile 里该 junction 的
> target 会被解析到 profile 目录内部而失效（实测报
> `ENOENT … profiles\<name>\F:\AI\dsh-codex-app-provider`）。打包后安装可绕开。

```powershell
# 从 GitHub 安装（推荐，直接跟 main）
dsh plugin --profile web add github:ThreeBody6666/dsh-codex-app-provider

# 或先打包再装
cd F:\AI\dsh-codex-app-provider
npm pack --pack-destination $env:TEMP
dsh plugin --profile web add "$env:TEMP\dsh-codex-app-provider-0.2.0.tgz"
```

装完**重启该 profile**（`dsh.bundle.patch` 变更只在启动时组合）。

如果坚持用目录安装且 pnpm 生成了坏 junction，删掉
`<profile>\node_modules\<包名>` 后改用 tarball 重装即可。

确认已进入 profile 配置树：

```powershell
dsh --profile web --dump-config | Select-String -Context 0,3 'codex-app'
```

应看到：

```yaml
# == dsh-codex-app-provider
- id: codex-app
  name: dsh-codex-app-provider
```

然后到 **Settings → Models** 里选 `Codex (App Server)`，或直接用配置指定默认模型（见下）。

---

## 2. 配置项

`cordis.patch.yml` 默认不写任何 config，全部走下面的默认值。需要改时在 profile 的 `cordis.patch.yml` 里覆盖（`config` 是整段替换，不是深合并）：

```yaml
- id: codex-app
  config:
    command: codex
    codexHome: 'C:/Users/me/.codex'
    cwd: 'F:/work/project'
    sandboxMode: inherit
    approvalPolicy: inherit
```

| 键 | 默认 | 含义 |
|---|---|---|
| `command` | `codex` | Codex 可执行文件。可以是裸名（走 `PATH`）、绝对路径 `.exe`、`.cmd`。见下方「可执行文件解析」 |
| `codexHome` | 未设置 | `CODEX_HOME`。不设就用 Codex 自己的默认值（Windows 上是 `%USERPROFILE%\.codex`）。**历史可见性取决于这个目录** |
| `cwd` | 未设置 | Codex thread 的工作目录。不设就用 DSH session 的 `cwd`（推荐） |
| `displayName` | `Codex (App Server)` | 模型选择器里显示的名字 |
| `defaultContextWindow` | `200000` | app-server 还没上报真实窗口前使用的保守值。真实值来自 `thread/tokenUsage/updated.modelContextWindow`，一旦上报就按模型缓存 |
| `maxOutputTokens` | `0` | 0 = 不向 DSH 物化 `maxTokens`。设为正数会作为 `defaultMaxTokens` 暴露 |
| `startupTimeoutMs` | `30000` | `initialize` 握手超时 |
| `requestTimeoutMs` | `120000` | 单个控制请求（`thread/*`、`turn/start`、`model/list`）超时 |
| `shutdownGraceMs` | `3000` | dispose 时 SIGTERM→SIGKILL 的宽限 |
| `recordLimitBytes` | `8192` | 单条活动记录（命令输出、diff、plan）的截断长度 |
| `sandboxMode` | `inherit` | `inherit` / `read-only` / `workspace-write` / `danger-full-access`，部署级覆盖 |
| `approvalPolicy` | `inherit` | `inherit` / `ask` / `never`，部署级覆盖 |

### 审批模式映射

DSH 的两个轴直接投影到 Codex 的两个轴：

| DSH sandbox 模式 | Codex `SandboxPolicy` |
|---|---|
| `read-only` | `{ type: 'readOnly', networkAccess: false }` |
| `workspace-write` | `{ type: 'workspaceWrite', writableRoots: [session.cwd], networkAccess: false }` |
| `danger-full-access` | `{ type: 'dangerFullAccess' }` |

| DSH approval policy | Codex `AskForApproval` | 审批请求的处理 |
|---|---|---|
| `never` | `never` | 不弹窗；`read-only` 下 `decline`，其余 `accept` |
| `ask` | `on-request` | 转发给 DSH 的 `approval.request()`，`allowed-once→accept`、`rejected/unavailable→decline`、`cancelled→cancel` |

`inherit` 表示按 session 日志里的 `sandbox/mode` / `approval/policy` 事件走；都没有时用 DSH 的保守默认（`workspace-write` + `ask`）。**`read-only` 永远拒绝命令执行与文件变更审批**，不受 approval policy 影响。

### 可执行文件解析

Windows 上 `codex` 是 npm 的 `.cmd`/`.ps1` shim，`spawn('codex')` 会 `ENOENT`。`resolveCodexCommand()` 按此顺序解析，且**不需要 shell**：

1. 配置里给的是绝对路径且存在 → 直接用（`.exe` 走 `shell:false`；`.cmd` 先尝试找回它背后的原生 `.exe`）
2. 裸名 → 扫 `PATH`，优先 `codex.exe`
3. 找到 `.cmd`/`.js` shim → 反查 `node_modules/@openai/codex/.../vendor/<triple>/bin/codex.exe`（原生二进制，`shell:false`，路径带空格也安全）
4. 以上都不行 → 才退回 `cmd.exe /d /s /c "…"`

启动日志会打印解析结果：

```
[codex-app] codex command resolved: C:\...\codex.exe (source=npm-shim-native, shell=false)
[codex-app] codex-cli 0.177.3
```

---

## 3. 它是怎么工作的

```
DSH session  ──(plugin:codex-app/thread 记录)──►  Codex thread id
     │                                                 │
     │  turn/start(input = 最新一条人类消息)              │
     └──────────► codex app-server (长驻单例) ──────────┘
                        │
                        ├── item/agentMessage/delta      → text-delta
                        ├── item/reasoning/*Delta        → reasoning-delta
                        ├── thread/tokenUsage/updated    → usage + contextWindow
                        ├── item/completed(tool)         → session 插件记录
                        └── turn/completed               → finish
```

**只发最新一条人类消息**。DSH 每一轮都会把完整历史拼进 `options.messages`，但 Codex 自己已经有这个 thread 的历史，重复发会重复上下文。所以 provider 只从请求里取最后一条 `source.kind === 'user'` 的消息作为 `turn/start.input`，历史由 Codex 的 thread 提供。

**不转发 DSH 的 system prompt / 工具清单**。Codex 有自己的一套 instructions 和工具，混进来会互相打架。相应地，Codex 执行工具时不经过 DSH 的 tool executor —— 这是设计选择，不是缺陷。

**会话日志里有什么**：只有 4 种 `plugin:` 记录，都不进模型可见面，都是 `ignorable: true`（DSH 的持久化读取器对未知事件类型的要求）：

| 记录类型 | 内容 |
|---|---|
| `plugin:codex-app/thread` | `threadId` / `sessionId` / `cwd` / `model` / `rolloutPath` / `lastTurnId` / `createdAt` |
| `plugin:codex-app/turn` | turn 起始与终态（`status`、`durationMs`、错误） |
| `plugin:codex-app/item` | 命令执行、文件变更、MCP 调用、plan、diff 的摘要（截断到 `recordLimitBytes`） |
| `plugin:codex-app/approval` | 每次审批的 requested / resolved 与决定 |

对话正文**不在**这里面 —— 断言见 `scripts/selftest.mjs` 的 `no conversation text is stored in the DSH session log`。

**辅助调用隔离**：`session-title`、`compaction` 这类一次性 LLM 调用（带 `options.purpose` 或没有 `sessionId`）跑在 `ephemeral: true` 的临时 thread 上，结束后 `thread/delete`，绝不污染会话 thread。

---

## 4. 已知限制

1. **Codex 的工具不经过 DSH**。Codex 自己执行 shell / apply_patch / MCP。DSH 的工具表不会传给它，所以「在 DSH 里用 Codex 调 DSH 工具」做不到。工具活动以会话记录形式可见，但不参与 DSH 的 tool-call 流。
2. **DSH 的 system prompt 不转发**。Codex 用自己 thread 的 instructions（含 `AGENTS.md`、skills 等）。想让 Codex 知道 DSH 侧规则，请写进工作区的 `AGENTS.md`。
3. **图片/文件附件不转发**，文本里会出现 `[image attachment omitted…]` 占位。
4. **一个 Codex thread 一个模型**。切换模型会对同一个 thread 发 `thread/resume` + `model` 覆盖；Codex 允许，但历史里旧轮次仍是旧模型生成的。
5. **fork 的 DSH session 会沿用父 session 的 thread**。因为映射记录随 fork 的 seed 一起复制。要独立历史，删掉该 session 的 `plugin:codex-app/thread` 记录或新建 session。
6. **`thread/read` 返回空 `turns`**，这是 Codex 的已知行为；要看历史必须 `thread/resume`（provider 内部就是这么做的）。
7. **`item/permissions/requestApproval` 一律授予空权限**（等价于拒绝额外授权），`item/tool/call`（动态工具）返回失败，`account/chatgptAuthTokens/refresh` 与 `attestation/generate` 返回 JSON-RPC error。这几条路径当前用不到；一旦 Codex 版本启用它们会显式报错而不是静默卡住。
8. **崩溃瞬间的 turn 会丢**：DSH 侧的那一轮会以 `STREAM_CLOSED` 失败，重试会 resume 同一个 thread，但 Codex 里那半轮已产生的输出不会回灌到 DSH。这是「历史只在 Codex」的代价。

---

## 5. 验证

### 5.1 自检（不起 DSH，直接驱动 provider）

```powershell
cd F:\AI\dsh-codex-app-provider
node scripts/selftest.mjs
```

断言三件事（外加 30 余条投影/usage/记录断言）：

1. 第二轮能正确引用第一轮内容 → 上下文连续
2. `thread/resume` 后 `turns` 非空且能读到 `agentMessage` 文本
3. rollout 文件存在、非空、含 thread id 与对话文本

脚本会建一个临时 `CODEX_HOME`（从真实 `~/.codex` 复制 `config.toml` / `auth.json` 等，不写入你的真实 home），跑完删除。加 `--keep` 保留现场。

### 5.2 韧性自检

```powershell
node scripts/resilience.mjs
```

覆盖：策略映射、kill 进程后自愈并 resume 同一 thread、abort→`turn/interrupt`、审批应答。

### 5.2b 宿主契约自检（需要宿主包可解析）

```powershell
node scripts/link-host.mjs      # 把宿主的 @deepseek-ai/* 链到本目录 node_modules（仅开发用，不入包）
node scripts/contract.mjs
```

断言：`name`/`inject`/`Config`/`apply` 形状、`Config({})` 的默认值、非法值被拒、
adapter 暴露 runtime 会调用的每个方法、`providerInfo().id` 与注册路由一致、
`CodexLlmError` 的 `code`/`failure` 是 runtime 分类器读取的 own 属性。

### 5.3 在真实宿主里跑

```powershell
# 指定 provider / model 的临时 overlay
@'
- id: agent-default-model
  config:
    provider: codex-app
    model: aihub/gpt-6.2-astra
- id: codex-app
  config:
    command: codex
    sandboxMode: read-only
    approvalPolicy: never
'@ | Set-Content $env:TEMP\codex-app.yml -Encoding utf8

dsh --profile headless --patch $env:TEMP\codex-app.yml --json "Say exactly: PING-OK"
```

期望 `{"type":"text","text":"PING-OK"}`。

### 5.4 验证「Codex 桌面端 / CLI 能看到历史」

这是本插件的核心卖点，验证方式：

1. 记下 provider 使用的 `CODEX_HOME`（启动日志里的 `codexHome=`，或你配置的 `codexHome`）。
2. 在 DSH 里聊几轮。
3. 用同一个 `CODEX_HOME` 打开 Codex 桌面端，或用同一身份的 `codex` CLI：

```powershell
# 用同一个 CODEX_HOME 列出 thread（能看到 DSH 里产生的会话）
$env:CODEX_HOME = 'C:\Users\Lenovo\.codex'
codex resume            # 交互式选择历史 thread

# 或直接看 rollout 文件
Get-ChildItem "$env:CODEX_HOME\sessions" -Recurse -Filter rollout-*.jsonl |
  Sort-Object LastWriteTime | Select-Object -Last 5 FullName,Length
```

4. 选中 DSH 产生的那条 thread，应当能看到与 DSH 里一致的 user / assistant 消息。

> **注意**：桌面端和 DSH 必须指向**同一个 `CODEX_HOME`**。如果 DSH 跑在临时 home（比如自检脚本），桌面端看不到 —— 那是预期行为。
>
> `thread/resume` 返回的 `thread.path` 可能带 `\\?\` 长路径前缀；provider 内部会剥掉再比较，手工核对时也要先 normalize。

---

## 6. 目录结构

```
dsh-codex-app-provider/
├─ package.json           # dsh.bundle.patch 指向 cordis.patch.yml；host-only，无 dsh.client
├─ cordis.patch.yml       # 顶层数组：- insert: [{ id: codex-app, name: dsh-codex-app-provider }]
├─ lib/
│  ├─ index.js            # 插件入口：name / inject / Config / apply
│  ├─ app-server.js       # 换行 JSON-RPC over stdio，按 id 分发响应、按 method 分发通知、应答 server request
│  ├─ supervisor.js       # 懒启动单例 + 崩溃自愈
│  ├─ adapter.js          # LlmAdapter 实现：stream / resolveModel / listModels / 审批
│  ├─ binding.js          # session ↔ thread 映射（plugin 记录）+ 活动记录
│  ├─ policy.js           # DSH 权限模式 → Codex sandbox/approval
│  └─ codex-command.js    # codex 可执行文件解析（Windows shim → 原生 exe）
└─ scripts/
   ├─ selftest.mjs        # 两轮对话 + resume + rollout 三连断言
   ├─ resilience.mjs      # 崩溃自愈 / 中断 / 审批
   ├─ contract.mjs        # 宿主契约形状检查
   └─ link-host.mjs       # 开发用：把宿主包链进本目录（不入包）
```

---

## 7. 故障排查

| 现象 | 原因 / 处理 |
|---|---|
| `codex app-server failed to start: ENOENT` | `command` 解析失败。设置 `command` 为 `codex.exe` 绝对路径，或确认 `codex --version` 在 PATH 上可跑 |
| `MISSING_CREDENTIAL` 与 Codex 无关 | 那是 DSH 默认 provider 的报错；把 `agent-default-model` 指到 `codex-app` |
| turn 立刻 `CODEX_TURN_FAILED` 且带 401 | `CODEX_HOME` 里没有 `auth.json`。改用真实的 `~/.codex`，或把 `config.toml`+`auth.json` 放进去 |
| 回复跑题（例如总在讲某个 skill） | 检查是否把 DSH 的 context 注入当成了 prompt；`extractUserText` 已过滤 `runtime-context`/`skill-catalog`/`<system-reminder>`，若仍有问题请开 `DSH_CODEX_APP_DEBUG=1` 看投影日志 |
| 桌面端看不到历史 | 两边 `CODEX_HOME` 不一致 |
| DSH 里上下文断了 | 检查 session 日志里是否有 `plugin:codex-app/thread`；没有说明 session 被当成辅助调用（`purpose` 非空）或从未跑过主会话 |

---

## 6. 设置页与过程显示（0.2.0）

插件现在带一个 client bundle，在 **设置 → 插件 → Codex App Server** 增加一个只读标签页：

- 读取宿主 `pluginInventory`，显示本 provider 是否在 Loader 中、entryId、fiberPhase、enabled；
- 提供“刷新状态”按钮；
- 不写配置、不新增 host route、不改其他插件。

Codex 的 `commandExecution` / `fileChange` / `mcpToolCall` 仍写入 `plugin:codex-app/item` 会话记录；同时 adapter 会把它们投影成回答里的活动文本块（`▸ $ command`、`✓/✗ 命令完成`、文件改动列表），所以在对话里能看到它在跑什么，而不是只看到最终答案。

> 注意：活动是文本投影，不是 DSH 的 `tool-call` 块；这样不会让 DSH agent 去执行一个伪造的工具调用。
