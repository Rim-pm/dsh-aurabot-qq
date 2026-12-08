# OAS × RimBot 集成方案

> 状态：**P1 + P2 两端已实现**（`extensions/oas-notify` + 核心 `noMemory`；OAS `GET /home/status` 已到 `statusVersion: 2`，实例状态含 uptime/队列/`progress.done/limit`）；RimBot 已收敛为观察者 + 透明代理（见 §12.3）。
> 最后更新：2026-12-08
> 相关仓库：
> - RimBot：`<RimBot 仓库>`
> - OAS：`<OAS 目录>`
> - OAS 侧适配交接：`.local/OAS-ADAPTER-HANDOFF.md`（本机文件，不进 git）
> - OAS 侧反馈与实现记录：`.local/OAS-ADAPTER-FEEDBACK.md`（本机文件，不进 git）

## 0. 目标与非目标

### 目标

1. **通知**：OAS 出现异常或到达业务节点时，通过 RimBot 的 QQ 渠道通知主人。
2. **把关**：RimBot 侧做过滤、去重、分级、合并、黑名单；默认用她的人设说。
3. **问答**：主人通过 QQ 问 OAS 的状态，例如「现在执行到什么程度」「最近报错几次」。
4. **控制**：主人通过 QQ 使用 `oas` / `oasc` 的全部能力，但只在主人显式要求时执行。

### 非目标

- 不让模型自主执行控制命令；控制只能由主人的显式指令触发。
- 不在第一阶段做细粒度资源统计；资源掉落等 OAS 侧开发完成后再接。
- 不替代 OAS WebUI，只做 QQ 侧的入口和摘要。

## 0.1 已确认的决定（2026-12-06）

1. **通知目标和交互范围可配置**：通知、`/oas` 命令、自然语言查询共用一个「OAS 聊天」。默认主人私聊；填 `group:群号` 就只在该群生效。当前本机使用群 `<群号>`。
2. **黑名单机制**：主人看到误报后说「这个不用报了」，RimBot 自动纳入黑名单，后续同类不再推送；默认只忽略完全相同的签名，**不过期**。
3. **控制完全开放**：`oas` / `oasc` 全部子命令都支持，包括 `oas run`；但只有主人显式说明才执行，禁止 RimBot 自主滥用。
4. **二次确认默认关闭**：机制开发，但默认不启用；后续发现某些操作需要时再按命令类型开启。确认方式选 A（QQ 两步确认）。
5. **OAS 侧适配由主人完成**：RimBot 提供交接文档，说明需求和接口；主人在 OAS 侧开发后反馈。
6. **资源统计延后**：先在 OAS 侧开发，完成后再考虑 RimBot 侧展示；不是必须功能。
7. **语气用人设**：致命异常用「原文 + 人设补充」；普通告警用人设转述但保留事实；允许主动建议下一步操作。
8. **记忆边界**：只记忆行为和互动，不把报错、调试信息纳入记忆库；用核心级 `noMemory` 标记做硬隔离。
9. **行为记忆用每日汇总**：`actions.jsonl` 逐次审计，记忆每天写一条汇总；默认 23:50，离线则下次启动补写。
10. **记忆用词游戏模糊化**：记忆里不写御魂1/Orochi，统一用「游戏脚本 / 挂机 / 游戏任务」；精确实例名只留在审计日志。
11. **模块放自己的 fork**：`extensions/oas-notify` 进本仓库（`origin`），只推自己的 fork/云端，不提上游 PR。

## 1. 关键事实（已核对）

### 1.1 OAS 通知现状

- 核心是 `module/notify/notify.py` 对 `onepush==1.3.0` 的薄封装。
- `custom` provider 最终发送 JSON 到指定 URL；P0 增强后 `title/content/instance/task/kind/eventId/at` 都放在扁平 `data` 键里，非 custom provider 仍只有 `title/content`。
- 触发点主要是 `script.py` 的调度器异常、连续失败三次，以及部分业务任务。
- 已知缺口：
  - `tasks/base_task.py` 的 `push_notify()` 是空实现，部分结界卡提醒不会真正发出。
  - `tasks/DyeTrials/script_task.py` 用 `message=` 而不是 `content=`，发送会失败。
  - 配置写错时 `Notifier` 构造半途返回，之后 `push()` 可能抛 `AttributeError`。
- 结论：通知适配层要能接住 OAS 的 `{title, content}`，缺 `instance/task/kind/eventId` 时降级推断；上述缺口列入 OAS 侧适配交接。通知开关是**每实例独立**的（`script.error.notify_enable` 默认 `false`、`provider` 默认 `null`），接入前需逐实例开启并配好 custom provider。

### 1.2 `oas` / `oasc` 指令

`oas`（`deploy/launcher/oas.ps1`）偏后端生命周期：

| 命令 | 作用 | 给 RimBot 用的评估 |
|---|---|---|
| `oas start` | 启动 MuMu 并摆窗口，再确保后端运行 | 可用；会动 MuMu，建议单独确认 |
| `oas stop` | 停止后端 | 高危，需确认 |
| `oas status` | 查看后端是否运行 | 适合只读查询 |
| `oas web` | 打开 WebUI | 不适合 QQ |
| `oas run <脚本>` | 运行任意脚本 | 按主人要求开放；审计记录 |
| `oas mumu ...` | MuMu 多开窗口 | 可用，默认不主动调用 |

`oasc`（`deploy/launcher/oasc.ps1`）偏实例控制，实现集中在 `nakk/oas_control.py`：

| 命令 | 作用 | 风险 |
|---|---|---|
| `oasc status` | 查看各配置实例状态 | 低 |
| `oasc start <配置...>` | 启动指定实例 | 中 |
| `oasc stop <配置...>` | 停止指定实例 | 中 |
| `oasc stopall` | 停止全部实例 | 高 |
| `oasc disable <配置...>` | 禁用全部任务并存快照 | 高 |
| `oasc enable <配置...>` | 按快照恢复任务 | 高 |
| `oasc solo-explore/raid/climb` | 独占执行某任务 | 高 |
| `oasc runtask <任务> <配置...>` | 独占执行任意任务 | 高 |
| `oasc evo ...` | EvoZone 组队任务 | 高（写操作） |

关键实现细节：

- REST 版 `GET /{script}/start`、`/stop` 漏了 `await`，实际不生效；`oas_control.py` 因此改走 WebSocket `/ws/{配置名}`。
- `start` 在状态为 RUNNING 时会拒绝，避免后端旧进程清理缺陷；WARNING 状态允许重新拉起。
- `disable` / `enable` 使用 `nakk/state/disable_snapshot.json` 快照；`enable` 不自动启动，也不恢复 `next_run`。
- `run-task` 会禁用其余任务、把目标 `next_run` 设为当前时间前 5 分钟并重启实例，副作用很大。
- 这些脚本目前输出人类可读文本，没有 `--json`；程序化使用需要解析文本，或由 OAS 侧后续加 JSON 输出。

### 1.3 OAS 服务端与状态粒度

- FastAPI 服务：`server.py` 兜底默认 `0.0.0.0:22270`，但实际以 `config/deploy.yaml` 为准——本部署是 `WebuiPort: 22288`，`WebuiHost` 计划改为 `127.0.0.1`。RimBot 读配置，不写死端口。
- 可用接口：
  - `GET /config_list`：配置实例列表（实例名可能是中文且可自定义，以它为准）。
  - `GET /{script}/start`、`/{script}/stop`：**不要用**——是 GET 且漏 `await`，实际空操作；启停走 `WebSocket /ws/{script}` 或 `oasc`。
  - `GET /{script}/{task}/args`、`PUT /{script}/{task}/{group}/{argument}/value`：读写任务参数。
  - `WebSocket /ws/{script}`：推送 `{state}`、`{schedule}`，后续新增 `{status}`；可发送 `start` / `stop` / `get_state` / `get_schedule`。未知帧字段忽略。
  - `GET /{script}/state`、`GET /{script}/log`：**SSE 占位**，只返回 `"Hello, SSE!"` / `"log"`，不能消费。
  - `GET /home/status`：OAS 规划中的只读 JSON 汇总（服务端 `state` + 子进程经 `state_queue` 上报的 `status`），RimBot P1 轮询走它。
  - `POST /home/notify_test`：测试推送。
- 状态枚举：`0 未运行 / 1 运行中 / 2 异常 / 3 更新中`。
- `get_schedule_data()` 只提供 running/pending/waiting 的任务名和 `next_run`，不提供战斗场次、掉落、当前进度百分比；P2 的 `progress` 由 OAS 单独埋点后并入 `/home/status`。
- `running_task`、任务开始时间、最近错误只在子进程内存里（`script.py`），不落盘；OAS 将通过现有 `state_queue` 以 `status` 帧上报，服务端缓存后并入 `/home/status`。
- 日志 `log/YYYY-MM-DD_<配置>.txt` 里有可用信息：
  - `Scheduler: Start task` / `End task`：可算执行时长。
  - `Win battle` / `Start battle process`：可算场次和胜场。
  - `Current count: N`：EvoZone 等任务有当前场次。
  - 资源掉落没有统一格式，需要 OAS 侧补埋点。
- 现成脚本：
  - `nakk/analyze_exp_raid_log.py`：统计探索/突破的执行时长、场次、胜负、异常。
  - `nakk/evo_zone_control.py`：`log_progress()` 从日志尾部取当前场次和最后时间戳。

### 1.4 安全现状与 OAS 侧方案

- OAS 服务端目前**没有鉴权**：`--key` 参数只解析不使用，CORS 为 `*`。
- 默认监听 `0.0.0.0`，同一局域网内可直接访问。
- `start` / `stop` 是 GET，浏览器一个 `<img>` 就能触发，存在 CSRF 风险。
- OAS 侧已确认本轮方案（反馈文档第 3 节）：
  - `WebuiHost` 默认改为 `127.0.0.1`，远程访问需用户显式改回；
  - CORS 限制到本机面板来源；
  - `start` / `stop` 改 POST，或在改用 WS 后移除 REST 启停；
  - 本轮**不做** token / Basic Auth，`--key` 仍是空实现。
- 结论：RimBot 与 OAS 同机部署，默认访问 `127.0.0.1` 即可；若用户改成 `0.0.0.0`，需自行在代理层加认证。RimBot 侧的控制路由保持本机访问，不设 `access: 'open'`。

## 2. 总体架构

```
OAS 异常/业务节点
  └─ Notifier(custom)  POST {title, content}
        └─ RimBot 扩展 oas-notify
              ├─ 黑名单/降噪/分级/合并
              ├─ 写入 alerts.jsonl（不进记忆）
              ├─ 用人设转述（可选，失败回落原文）
              └─ sendText(<OAS 聊天>, ...)   // 默认 private:<ownerQQ>，可改 group:<群号>

主人 QQ
  └─ RimBot 对话 / 命令 / 工具
        ├─ 只读：状态、最近报错、执行时长、场次
        ├─ 控制：显式指令 + 二次确认 + 审计
        │     └─ oas / oasc 或 OAS HTTP/WS
        └─ 黑名单：回复「这个不用报了」/ `/oas mute ...`
```

## 3. 通知设计

### 3.1 目标与模式

- 通知目标可配置：主人私聊（默认）或指定群；该聊天同时是 `/oas` 命令和自然语言查询的唯一生效范围。
- 两种发送方式：
  1. **直接转发**：原始 `title + content` 加统一前缀后发送。可靠，不依赖模型。
  2. **人设转述**：规则层先降噪，再用 `api.think` / `api.ask` 让她用自己的口气说。
- 默认策略：
  - 致命异常（`GameStuckError`、`GameTooManyClickError`、`GamePageUnknownError`、`ScriptError`、`RequestHumanTakeover`、连续失败三次）：**先原样直发**，再补一条她的人设补充/建议。
  - 普通失败/超时：合并成摘要，按窗口发送；用人设转述，但保留事实。
  - 业务节点（高星鬼王、绘卷 95%、抽卡失败等）：默认进摘要，可配置为即时。
- 模型转述必须保留事实，不允许编造进度、掉落或错误细节；模型失败/超时回落到原文。

### 3.2 黑名单机制

目标：主人确认是误报后，不再被同类消息打扰；同时不误吞真正的异常。

**记录方式**

- 每条推送带一个短 id，例如 `#a3f2`。
- 黑名单条目：
  - `id`：短 id。
  - `signature`：实例 + 错误类型 + 任务 + 规范化后的 `title/content`。
  - `scope`：`exact`（默认，只忽略完全相同的签名）或 `kind`（忽略同类错误）。
  - `note`：主人当时的说明，例如「这个是正常的等待」。
  - `createdAt`、`hits`、`lastHitAt`。

**触发方式**

- 主人**引用**那条告警回复「这个不用报了」→ 模块用 `replyId` 找到对应告警，加入黑名单。
- 主人直接说「这个不用报了」→ 模块取最近一条发给该主人的告警（时间窗口内），加入黑名单。
- 显式命令：
  - `/oas mute last`：忽略最近一条。
  - `/oas mute <id>`：忽略指定条目。
  - `/oas mute <id> all`：忽略同类（scope=`kind`）。
  - `/oas unmute <id>`：移出黑名单。
  - `/oas blacklist`：查看当前黑名单。

**行为**

- 命中黑名单的告警仍然写入 `alerts.jsonl` 并计数，但**不推送**。
- `/oas errors` 默认只显示推送过的；加 `--all` 可看到被忽略的计数。
- 默认不过期，避免误报悄悄回来；提供定期 review 命令。
- 匹配保守：默认只匹配完全相同的签名，不因为一次误报就吞掉整个错误类型。

**误报处理流程**

1. 收到告警 → 主人判断是误报。
2. 引用回复「这个不用报了」，或发 `/oas mute last`。
3. 模块回复「已加入黑名单：御魂1 / GameStuckError / Orochi。以后同类不再推送；发 /oas unmute <id> 可以恢复。」
4. 后续同签名告警只记录不推送。

### 3.3 降噪规则

- 去重键：实例 + 错误类型 + 任务 + 配置名。
- 同一键在窗口内重复出现时，不重复推送，只累计次数。
- 同一批到达的告警合并成一条，避免刷屏。
- 可配置静默关键词、忽略的任务、只关注的任务。
- 重复次数达到阈值时升级为即时推送，并附带「已经连续 N 次」。
- 恢复通知可选：状态从异常回到运行中时发一条。

### 3.4 消息格式

建议结构：

```
【OAS·异常】御魂1  #a3f2
任务：Orochi
错误：GameStuckError
时间：2026-12-06 14:32:10
最近 10 分钟同类：3 次
原始信息：<config_name> GameStuckError or GameTooManyClickError
```

人设转述可以更自然，但保留关键事实和短 id：

```
【OAS·异常】#a3f2 御魂1 的 Orochi 卡住了，最近十分钟已经第三次。
原始信息：<config_name> GameStuckError or GameTooManyClickError
要不要我帮你停一下？
```

### 3.5 人设与主动建议

- 告警默认用她的人设说；致命异常先保证原文送达，再补一句人设化说明。
- 主动建议允许，但只建议、不自动执行：
  - 「要不要我帮你停掉御魂1？回 /oas stop 御魂1 或说『停了吧』。」
  - 「要我帮你重启吗？」
- 建议必须基于当前状态，不能凭空猜。
- 如果主人明确说「以后这种情况直接帮我停」，可以配置成自动动作；默认不开。

## 4. 问答设计

### 4.1 只读命令

先做固定命令，稳定、可测试：

- `/oas status [实例]`：后端是否运行、实例状态、当前任务、队列、下次执行。
- `/oas errors [n] [--all]`：最近 n 条告警，按时间倒序，带次数统计。
- `/oas report [实例] [今天|最近]`：执行时长、场次、胜场、失败次数。
- `/oas blacklist` / `/oas unmute <id>`：黑名单管理。
- `/oas help`：可用命令。

### 4.2 自然语言

用 `api.tool` 提供**只读**工具，让模型在主人私聊里调用：

- `oas_status(instance?)`
- `oas_recent_errors(limit?, since?, includeMuted?)`
- `oas_task_report(instance?, period?)`

执行层用 `turnSendersAllOwner(sessionId)` 限主人，不靠模型判断身份。

回答原则：

- 工具返回结构化事实，模型只负责组织语言。
- 没有数据就说没有，不猜进度、不编掉落。
- 问「执行到什么程度」时，先给能确认的：状态、当前任务、已运行时长、场次、队列；细粒度进度如果 OAS 没有，就明确说「OAS 目前不提供」。

### 4.3 进度数据的分层

| 数据 | 来源 | 现阶段可行性 |
|---|---|---|
| 后端是否运行 | `oas status` / 端口探测 | 可以 |
| 实例状态 | WebSocket `/ws/{name}` | 可以 |
| 当前任务 | `running_task`（内存）/ 日志 | 部分可以，建议加状态接口 |
| 队列 / 下次执行 | `get_schedule_data()` | 可以 |
| 已运行时长 | 日志 Start/End 时间戳 | 可以 |
| 战斗场次 / 胜场 | 日志 `Win battle` / `Start battle process` | 探索、突破等可解析 |
| 当前场次 | 日志 `Current count` | 部分任务可以 |
| 资源掉落 | 日志无统一格式 | 需要 OAS 补埋点 |

建议：

- 第一阶段先做「状态 + 队列 + 最近报错 + 日志可解析的场次/时长」。
- 资源统计按主人要求在 OAS 侧先开发，完成后再接 RimBot；不阻塞 P1。
- 如果确实需要更细的进度，优先在 OAS 加只读 `/status` 或让相关脚本支持 `--json`，而不是在 RimBot 里硬解析日志。

## 5. 控制设计

### 5.1 完全开放，但只在你明确要求时执行

- 支持 `oas` / `oasc` 的全部子命令，包括 `oas run`、`oasc runtask`、`oasc disable/enable/solo-*`、`oasc evo` 等。
- 但控制动作**不能由模型自主发起**：
  - 只读查询可以做成模型可调用的工具。
  - 控制动作只通过主人显式命令（`/oas ...`）或模块的消息拦截层触发。
  - 模型可以建议，但不能直接执行；它只能告诉你该发什么命令，或等待你确认。
- 执行方式：用参数数组启动进程，不经过 shell 字符串拼接，避免命令注入。
- 所有控制动作记录审计日志；失败返回原始错误，不假装成功。
- 二次确认机制会实现，但**默认全部关闭**；后续按命令类型单独开启，不搞一刀切。

### 5.2 什么是「二次确认」

二次确认就是「先问一句，确认后再动手」。例如：

```
你：/oas stop 御魂1
RimBot：要停止「御魂1」吗？它当前正在跑 Orochi。
        60 秒内回复 /oas confirm 确认，回复其他内容取消。
你：/oas confirm
RimBot：已发送停止指令……（结果）
```

可选方案：

- **A. QQ 两步确认（推荐）**：命令 → 确认提示 → `/oas confirm` → 执行。简单、直观，适合高风险命令。
- **B. 复用 RimBot 审批机制**：像 DSH 工具授权一样，在 QQ 弹确认，批准后执行。集成更重，但和现有安全体系一致。
- **C. 不确认**：显式命令直接执行。快，但打错字或模型误读时没有缓冲。

已选方案：**A（QQ 两步确认）**。

默认策略：

- 二次确认**默认全部关闭**，所有命令先按显式指令直接执行。
- 后续发现某个命令容易误触或副作用大，再单独给该命令开启确认。
- 确认开启后，建议按风险分档：
  - 只读命令（`status`、`errors`、`report`）：不确认。
  - 中风险（`start` / `stop` / `restart` 单个实例）：可开启确认。
  - 高风险（`stopall`、`disable/enable`、`solo-*`、`runtask`、`oas run`、后端 `start/stop`）：可开启确认。
- 确认开关按命令类型配置，默认 `false`。

### 5.3 命令清单与风险分级

| 命令 | 风险 | 确认（默认关） |
|---|---|---|
| `/oas status`、`/oas errors`、`/oas report` | 低 | 可开 |
| `/oas start <实例>` | 中 | 可开 |
| `/oas stop <实例>` | 中 | 可开 |
| `/oas restart <实例>` | 中 | 可开 |
| `/oas stopall` | 高 | 可开 |
| `/oas backend start/stop` | 高 | 可开 |
| `/oasc disable/enable` | 高 | 可开 |
| `/oasc solo-*`、`/oasc runtask` | 高 | 可开 |
| `/oasc evo ...` 写操作 | 高 | 可开 |
| `/oas run <脚本>` | 高 | 可开 |

自然语言控制：

- 支持常见意图的窄解析，例如「停一下御魂1」「重启御魂1」「看看状态」。
- 解析后按该命令的确认开关决定是否先确认；默认直接执行。
- 任意/复杂命令要求显式 `/oas ...`，不做自由文本透传。

### 5.4 审计与限流

- 每次控制记录到 `actions.jsonl`：时间、发起人、命令、参数、操作前后状态、结果。
- 控制失败时返回原始错误，不假装成功。
- 限流：同一实例短时间内不重复执行同一控制命令。
- 控制结果可以同时写入 `alerts.jsonl` 的「行为」区，供后续问答。

### 5.5 实现方式

优先复用 `oas` / `oasc`：

- 优点：已经处理好 WebSocket 启停、状态检查、快照等细节，避免重复踩坑。
- 缺点：输出是人类可读文本；每次调用要起 Python 进程；依赖 `.venv` 和 `websockets`。
- 已定方案：
  - **控制统一调用 `oasc`**（固定白名单子命令、参数数组、审计），不自己实现 WS 客户端；`oasc` 已正确处理 WebSocket 启停、状态检查、快照。
  - **状态轮询走 HTTP `GET /home/status`**，不解析 `oasc` 文本；WS 仅作为后续实时推送的备选，P1 不接。
  - `oasc status --json` 由 OAS 侧在 `nakk/oas_control.py` 先做；未就绪前 RimBot 只读状态走 `/home/status`，不硬解析文本。
  - 若 OAS 尚未部署 `/home/status`，`/oas status` 可临时降级调用 `oasc status` 仅作展示，但不参与去重、黑名单或控制判断。

### 5.6 「暂停」的语义

OAS 没有真正的暂停：

- `oasc stop` 是 `terminate()`，0.7 秒后 `kill()`，会中断当前任务。
- `oasc start` 按现有调度表重新开始，不会从断点继续。

所以对主人统一说「停止/启动」，不要承诺「暂停后继续」。如果以后确实需要暂停，需要在 OAS 侧实现任务级暂停。

## 6. 模块形态

建议新增 `extensions/oas-notify/`（和 `weather`、`bili-observer` 同一种形态）：

- `index.mjs`：模块定义、路由、命令、工具、轮询、黑名单。
- `panel.js`：设置和测试面板。
- `README.md`：使用说明。
- `index.test.mjs`：至少覆盖路由解析、去重、黑名单、命令参数校验。

模块放本仓库 `extensions/oas-notify`，只推自己的 fork（`origin`），不提上游 PR；改完用 `npm run sync-ext -- oas-notify` 同步到运行副本。

设置项建议：

- OAS 项目路径（自动探测，可覆盖）、后端地址/端口（从 `config/deploy.yaml` 读 `WebuiPort`，可覆盖）。
- 实例范围：默认全部配置实例，可选白名单。
- OAS 聊天：主人私聊 / 指定群（通知、命令、自然语言共用；留空 = 主人私聊）。
- 独立开关（默认全开）：接收 OAS 通知（webhook）、主动推送、QQ 交互（命令 + 自然语言）、控制命令（`start/stop/restart`）。
- 通知模式：直发 / 摘要 / 人设转述。
- 去重窗口、合并窗口、重复升级阈值。
- 静默时段（仅对低优先级）。
- 控制开关、二次确认（默认关，按命令类型配置）。
- 黑名单作用域（默认 `exact`）。
- 行为记忆模式（`off` / `daily` / `each`，默认 `daily`）、每日汇总时间（默认 23:50）、告警/审计保留天数（默认 90）。
- 主动建议：默认只建议，不自动执行。

数据文件（放 `api.dataDir()`）：

- `alerts.jsonl`：告警历史（含被黑名单忽略的）。
- `blacklist.json`：黑名单。
- `actions.jsonl`：控制审计。
- `state.json`：上次状态、去重计数、确认令牌、最近告警 id 映射、`lastSummaryDay`。

### 6.1 P1 已实现（2026-12-06）

仓库 `extensions/oas-notify/`：

- 核心改动：`message` 钩子支持 `{ handled: true, noMemory: true }`（`src/chat/hub.js` + `src/core/modules.js` 的 `claim` 透传），宿主跳过 `logIncoming()`；老模块返回 `true/false` 不受影响。
- 模块：`index.mjs` 接收 webhook、去重/升级/合并、黑名单、`/oas status|errors|mute|unmute|blacklist`、自然语言 noMemory、`GET /home/status` 查询。
- 面板：`panel.js` 显示状态、最近告警、黑名单、测试发送。
- 数据：`alerts.jsonl`、`blacklist.json`、`state.json`；P1 不写 `actions.jsonl`（行为记忆属于 P2）。
- webhook：`POST /aurabot/api/ext/oas-notify/notify`，默认只允许本机（宿主面板闸）；同机 OAS 直接 POST，无需 token。
- 测试：`extensions/oas-notify/index.test.mjs` 10 条离线用例；核心 `test/module-chat-api.test.js` 增加 noMemory 用例。
- 未做：P2 的 `progress`/场次胜场、控制命令、行为记忆每日汇总。

> 本机冒烟：pm2 实例 `rimbot` 在 `<面板地址>`，安装扩展后只读 `GET /aurabot/api/ext/oas-notify/status` 返回 200；当时 OAS 后端未启动（`127.0.0.1:22288` 拒绝连接），所以返回 `{ ok: false, message: 'fetch failed' }`，没有发 QQ。

### 6.2 RimBot 侧 P2 已实现（2026-12-06）

- **主动观察**：`api.every` 轮询 `GET /home/status`，第一次只建基线；实例从 `running` 变成 `warning/inactive` 时合成告警走现有 webhook 管线（去重/黑名单/静默都生效）；恢复成 `running` 时可选发一条 info。
- **受控执行**：`/oas start|stop|restart <实例...>` 调 `oasc`（`<OAS 目录>/deploy/launcher/oasc.ps1` 或 PATH 里的 `oasc`），先核对 `/config_list`，写 `actions.jsonl` 审计；`restart` = stop → 等 1 秒 → start。
- **二次确认**：`confirmControl` 默认关；开着时先回 `/oas confirm <码>`，30 秒内有效。
- **行为记忆**：`memoryMode = off/daily/each`，默认 `daily` 23:50 汇总；只记「帮主人启动/停止/重启了几次游戏脚本」，不写实例名和报错。
- **progress 展示**：`/home/status` 的 `instances[].progress.battles` 有值就展示场次/胜负；OAS 侧 P2 已提供该字段（仅 Exploration / RealmRaid），无值（其他任务或未运行）时自动跳过。
- **未开放**：`stopall`、`disable/enable`、`solo-*`、`runtask`、`oas run` 等高风险命令。

### 6.3 本机联调记录（2026-12-06）

- OAS 后端 `127.0.0.1:22288` 运行中；`GET /config_list` 返回 5 个字符串实例名（大号早起 / 小号早起 / 御魂1 / 御魂2 / 御魂3），`GET /home/status` 返回 `ok=true`、`progress` 字段存在（未跑任务时为 `null`）。
- RimBot 面板配置：`ext.oas-notify.oasDir = <OAS 目录>`（读 `config/deploy.yaml` 得 `127.0.0.1:22288`，并用于定位 `oasc.ps1`）；`baseUrl` 留空；`target = group:<群号>`（OAS 通知、命令、自然语言都只在这个群）。
- 测试实例：`御魂1` 的 `script.error.notify_enable = true`，`notify_config` custom `url` 改为 `http://<面板地址>/aurabot/api/ext/oas-notify/notify`（原 `127.0.0.1:8866/onepush` 已无监听）。
- 端到端：`POST /aurabot/api/ext/oas-notify/notify` 返回 `{ok:true,action:"send"}`，`alerts.jsonl` 写入 `#a1`；当天 `chatlog/*.jsonl` 未新增测试文本（告警走 `sendText`，不落流水）。
- 控制入口：按模块同款参数调用 `powershell -NoProfile -ExecutionPolicy Bypass -File <OAS目录>/deploy/launcher/oasc.ps1 stop 御魂1`，`exit=0`、输出「御魂1 未运行，跳过」，与反馈第 14.1 节一致。
- 进度：当前实例均 `inactive`，`progress` 为 `null`；用合成 `progress.battles` 校验 `formatStatus` 输出「场次 42 · 胜 40 · 负 2」。真实增长需启动 MuMu + 游戏跑一次 Exploration / RealmRaid，属实机验证，未在本次执行。

## 7. 记忆边界（记忆防火墙）

目标：**记忆行为和互动，不记忆报错和调试信息**。这部分按「硬隔离 + 显式写入」设计，不靠提示词约束。

### 7.1 三条硬规则

1. **OAS 告警不进聊天流水**：告警一律用 `api.sendText()` / `sendSegments()` 发送；它们只负责发送，不写流水。`api.send()` / `hub.deliver()` 会写流水，禁止用于 OAS 告警。
2. **OAS 交互走命令或 noMemory 通道**：`/oas ...` 命令在 `hub.js` 的命令分支处理，本来就不写流水；自然语言交互由模块接管，返回 `{ handled: true, noMemory: true }`，由宿主跳过 `logIncoming()`。
3. **只有显式行为事件能进记忆**：控制成功后由模块主动写一条 `memory.addEvent`，内容只描述「帮主人做了什么」，不写原始报错、堆栈、stdout、路径、token。

### 7.2 需要的小核心改动

当前模块 `message` 钩子返回 `true` 时，宿主仍会写流水（`src/chat/hub.js:3218-3223`）。为了支持自然语言 OAS 交互而不污染记忆，建议加一个向后兼容的返回约定：

```js
// 模块接管，且这条消息不写聊天流水
return { handled: true, noMemory: true }
```

宿主侧：

- 返回 `true` 或 `{ handled: true }`：保持现有行为，照常 `logIncoming()`。
- 返回 `{ handled: true, noMemory: true }`：接管，但跳过 `logIncoming()`。
- 其他模块不需要改；老模块返回布尔值仍然有效。

这个改动很小，但要配测试：

- `noMemory` 时不产生聊天流水；
- 普通 `true` 仍然产生；
- 群聊、私聊、命令分支行为不变。

如果暂时不改核心，就退化为：**OAS 相关交互一律用 `/oas ...` 命令**（命令不写流水），自然语言只做提示引导。这样也能保证不污染，只是没那么自然。

### 7.3 告警与上下文的分离

- 模块自己保存 `alerts.jsonl`，用于 `/oas errors` 和最近告警上下文。
- 需要她在对话里接上「刚才那个报错」时，用 `api.context()` 在主人私聊里注入最近告警摘要：
  - 只注入最近 N 条、最近 X 小时。
  - 只给主人私聊，不给群聊。
  - 内容是摘要，不是完整堆栈。
- 备选：确实需要写流水时，用 `【系统】` 前缀和 `who: 系统`；现有记忆提炼会跳过 `【系统` 开头的行（`src/features/memory.js:942`）。但优先用 `sendText` / `noMemory`，更干净。

### 7.4 行为记忆怎么写

先明确两种粒度：

- **逐次记忆**：每次控制成功写一条，例如「帮主人暂停了一个游戏脚本」。
- **每日汇总**：当天结束后写一条，例如「今天帮主人启动了 3 次游戏脚本，暂停了 1 次，重启了 1 次」。

建议默认用**每日汇总**：`actions.jsonl` 保留逐次审计，记忆只在每天收尾时写一条汇总。这样既记得「一起做了什么」，又不会把记忆刷成一长串操作日志。

汇总规则：

- 数据来源：`actions.jsonl` 中当天的成功动作，按 `start/stop/restart` 等动作类型计数。
- 写入时机：每天固定时间（默认 23:50）写一次；如果那时机器人不在线，下一次启动时补写前一天。
- 去重：`state.json` 记 `lastSummaryDay`，同一天只写一次。
- 内容示例：
  - `memory.addEvent({ text: '今天帮主人启动了 3 次游戏脚本，暂停了 1 次，重启了 1 次。', tags: ['oas', '日常'], importance: 0.4 })`
  - 如果当天有异常处理，可加一句「还一起处理了 2 次脚本卡住」，但不写错误类型和堆栈。
- `about` / `aboutName` 留空，作为一般事件，不写成某个人的事实。
- 配置 `memory.behaviorMode`：`off` / `daily` / `each`，默认 `daily`。

### 7.4.1 记忆用词规范（游戏模糊化）

记忆里不使用具体的游戏/任务/副本名，统一概念化：

| 不要写 | 建议写 |
|---|---|
| 御魂1、御魂2 | 游戏脚本、挂机实例 |
| Orochi、EvoZone | 游戏任务、组队任务 |
| GameStuckError、堆栈 | 脚本卡住、异常 |
| 具体掉落、层数 | 游戏进度、资源 |

- 精确信息保留在 `actions.jsonl` / `alerts.jsonl`；主人问「哪个实例」时从那里查，不靠记忆。
- 记忆只保留「一起做了什么、主人的偏好、互动关系」，不保留游戏术语和调试细节。
- 这样即使换游戏、换实例名，记忆仍然成立，也不会让人格被游戏黑话带偏。

### 7.5 黑名单与记忆

- 黑名单本身存 `blacklist.json`，不靠记忆保存。
- 主人说「这个不用报了」可以记成偏好，但默认**不写**；如果主人明确说「以后这类都别提醒我」，再写一条高层偏好。
- 不把原始报错文本写进记忆。

### 7.6 禁止事项

- 不把 `alerts.jsonl` 批量写入记忆。
- 不用 `memory.add` 存原始报错、堆栈、token、路径。
- 不让人设转述时把调试细节带进记忆；转述走 `sendText`，不落流水。
- 不在群聊里注入 OAS 告警上下文。
- 记忆里只保留「发生了什么行为、主人的偏好、互动关系」，不保留「OAS 内部报错文本」。

### 7.7 验证方式

- 测试里发一条 OAS 告警，断言 `chatlog/YYYY-MM-DD.jsonl` 没有新增该内容。
- 测试里走 `/oas status`，断言命令和回执都不写流水。
- 测试里模拟 `{ handled: true, noMemory: true }`，断言不写流水。
- 测试里执行一次控制，断言只新增一条行为事件，且不含错误堆栈。

## 8. 安全原则

- RimBot 模块路由默认本机访问，不设 `access: 'open'`。
- 控制命令仅主人可用；群聊默认不开放，除非显式配置。
- 实例名必须来自 OAS `/config_list` 或本地配置白名单。
- 禁止 shell 拼接；用参数数组启动 `oas` / `oasc`。
- OAS 服务端先收口：只监听 `127.0.0.1` 或加认证，否则局域网和浏览器都能控制。
- 日志和告警里不记录 token、密码、sckey。
- 控制操作有审计，失败不静默。
- `oas run` 是任意脚本执行，按主人要求开放；确认开关可按需开启，但审计始终记录。

## 9. OAS 侧适配交接

需要 OAS 侧评审和配合的内容写在 **`.local/OAS-ADAPTER-HANDOFF.md`**（本机文件，不进 git）。内容包括：

- 通知缺口的修复（`push_notify`、`DyeTrials`、配置错误保护、SMTP 假成功）。
- 服务端安全收口（只监听本机或加认证、start/stop 改 POST 或加鉴权）。
- 只读状态接口（JSON）：实例状态、当前任务、开始时间、队列、最近错误。
- 可选：`oas` / `oasc` 脚本的 `--json` 输出。
- 可选：进度和资源统计接口。
- 可选：告警 payload 增强（实例、任务、错误类型、时间、稳定事件 id）。

评审结论（2026-12-06 已反馈，见 **`.local/OAS-ADAPTER-FEEDBACK.md`**）：

- `/home/status` 可行；`running_task`、开始时间、最近错误由子进程经 `state_queue` 的 `status` 帧上报，服务端汇总。
- 通知 payload 增强按可选字段透传，custom provider 放扁平 `data`，不破坏 onepush。
- 鉴权本轮只做「默认监听 `127.0.0.1` + CORS 收口 + start/stop 改 POST/WS」，不做 token。
- `oas` / `oasc` 是 PowerShell，`--json` 先在 `nakk/oas_control.py` 做，优先级低于 HTTP。
- 进度/资源缩减为 Exploration / RealmRaid 的时长、场次、胜场；`drops` 暂不做。

## 10. 分期建议

### P1：通知 + 黑名单 + 只读 + 记忆防火墙（已完成，见 §6.1）

- `extensions/oas-notify` 骨架。
- OAS `custom` webhook 接入。
- 去重、合并、分级、直发、人设转述（可关）。
- 黑名单：引用回复/「这个不用报了」/ `/oas mute`。
- `/oas status`、`/oas errors`、`/oas blacklist`。
- 面板：地址、实例白名单、通知目标、通知模式、测试。
- 记忆边界：告警走 `sendText`，不进流水。
- 核心小改动：`message` 钩子支持 `{ handled: true, noMemory: true }`，并配测试。

#### P1 任务清单

1. 核心：`message` 钩子支持 `{ handled: true, noMemory: true }`，补测试。
2. 模块骨架：`extensions/oas-notify/`，改完跑 `npm run sync-ext -- oas-notify`。
3. Webhook：`POST /aurabot/api/ext/oas-notify/notify`，接收 `{title, content}`，兼容增强字段 `{instance, task, kind, eventId, at}` 与 `{text}`；缺字段时降级推断。
4. 通知：去重、合并、分级、直发、人设补充，模型失败回落原文；`eventId` 当不透明字符串，仅用于去重/黑名单。
5. 黑名单：`/oas mute last|<id> [all]`、`/oas unmute`、`/oas blacklist`，支持引用回复识别。
6. 只读：`/oas status`（走 `GET /home/status`）、`/oas errors [--all]`。
7. 记忆：告警走 `sendText`；自然语言走 `noMemory`；测试断言流水不新增。
8. 面板：地址/端口、实例范围、通知目标、通知模式、黑名单管理、测试发送。
9. 文档：README、设置说明，同步 `docs/OAS-INTEGRATION.md`。

P1 验收：OAS 异常能在 QQ 收到；误报能加入黑名单；聊天流水和记忆库不出现原始报错；`npm test` 通过。

### P2：问答 + 主动观察 + 控制（两端已完成，见 §6.2 / §6.3）

- `api.tool` 只读工具，支持自然语言。
- `api.every` 轮询 `GET /home/status`，检测 `RUNNING → WARNING/INACTIVE` 并主动告警。
- 进度：只接 Exploration / RealmRaid 的 `progress`（时长、场次、胜场，并入 `/home/status`，OAS 已实现）；`drops`、御魂/EvoZone 进度等 OAS 完成后再接。
- 控制命令：`start/stop/restart` 统一调 `oasc` + 审计；二次确认机制实现但默认关闭，按命令开启。
- 按主人要求逐步开放 `stopall`、`disable/enable`、`solo-*`、`runtask`、`oas run`。
- 行为记忆：`actions.jsonl` 逐次审计；每天按 `memory.behaviorMode`（默认 `daily`）写一条汇总事件。

### P3：资源与更深进度

- OAS 侧完成资源统计/进度接口后，再接 RimBot 展示。
- 评估是否给 OAS 脚本加 `--json`、是否加只读 `/status`。
- 评估自动动作（例如主人授权后，连续失败自动停止）。

## 11. 决策记录

已确认：

- 通知目标和交互范围可配置，默认主人私聊；当前本机把 OAS 聊天设为群 `<群号>`。
- 黑名单默认只忽略「完全相同的签名」，不过期。
- 二次确认选 A（QQ 两步确认），机制实现但默认关闭。
- `oas run` 包含在开放范围，确认按需开启。
- 记忆防火墙按第 7 节执行。
- 接受 `message` 钩子的 `{ handled: true, noMemory: true }` 核心改动。
- 自然语言控制只支持常见意图，复杂命令走 `/oas ...`。
- 记忆用词游戏模糊化：不写御魂1/Orochi，统一用「游戏脚本 / 挂机 / 游戏任务」。
- 人设：致命异常用「原文 + 人设补充」；普通告警用人设转述但保留事实。
- 行为记忆默认 `daily` 汇总。
- 模块放自己的 fork，只推自己的云端，不提上游 PR。
- 默认覆盖全部 OAS 配置实例，面板可加白名单；后续按需调整。
- 主动建议默认只建议、不执行；自动动作默认关，后续按场景配置。
- 每日汇总默认 23:50；告警/审计默认保留 90 天。
- OAS 路径自动探测、端口从 `config/deploy.yaml` 读，面板可覆盖。
- 端口/host 以 `config/deploy.yaml` 为准（本部署 `22288`），不写死。
- 启停统一调用 `oasc`，不自己实现 WS 客户端；只读状态走 `GET /home/status`。
- `kind` 采用 `fatal/error/warning/info`；`eventId` 用 `oas-{instance}-{task}-{kind}-{epochMs}`，RimBot 只当不透明去重键。
- P2 的 `progress` 并入 `/home/status`，不单开接口。

OAS 侧反馈已回写；后续如需变更字段，先改 `docs/OAS-INTEGRATION.md` 与交接文档，再实现，避免两边漂移。

## 12. 附录：相关代码位置

OAS：

- `module/notify/notify.py`：通知封装。
- `script.py`：异常/连续失败触发推送。
- `tasks/base_task.py`：`push_notify()` 空实现。
- `deploy/launcher/oas.ps1`：后端生命周期。
- `deploy/launcher/oasc.ps1`：实例控制入口。
- `nakk/oas_control.py`：实例控制实现（WebSocket 启停、快照、独占任务）。
- `nakk/evo_zone_control.py`：EvoZone 控制与日志进度。
- `nakk/analyze_exp_raid_log.py`：探索/突破日志统计。
- `module/server/script_router.py`：实例启停、WebSocket、配置接口。
- `module/server/script_process.py`：实例状态与进程终止。
- `module/config/config.py`：`get_schedule_data()`。

RimBot：

- `src/modules/API.md`：模块接口。
- `src/core/bridge.js`：`/aurabot/api/open/send` 等开放接口。
- `src/features/notice.js`：告警合并/重试的现有参考。
- `src/security/approval.js`：审批机制参考。
- `src/features/memory.js`：记忆提炼与 `【系统` 过滤。
- `extensions/weather/`、`extensions/bili-observer/`：扩展示例。

## 12.1 App 侧交接（P4，已实现）

> 2026-12-06：App 侧接入方案已写成交接文档，放在 App 仓库：
> `D:\Nakk\AutoClawPJs\RimBotAppStart\归档\rimbot协作\RimBot侧-OAS联动App接口-交接.md`
>
> 要点：App 只走 `/aurabot/api/open/app/oas/*`（Bearer），由宿主适配读取同一份
> `alerts.jsonl` / `actions.jsonl` / `state.json`；新增三态主开关 `on/paused/off` 与
> `routeMode`（qq/app/both/split，默认 `qq` 不改变现状）；App 用 `seq` 游标增量拉取，
> 不丢消息；控制开放完整目录（含 `stopall`、`disable/enable`、`solo-*`、`runtask`、`oas run`、
> 后端启停），高风险强制二次确认 + `requestId` 幂等；统计同时给战斗收益与资源掉落，
> 资源掉落由 OAS 侧后续量化，未就绪时 `available:false`。
>
> **2026-12-06 用户已评审通过**：后台推送按「前台轮询 + QQ 兜底」（不接 FCM/APNs）；
> 控制全部开放，App 端自行封装，服务端确认/审计/限流保留。
>
> **2026-12-06 实现落地**：
> - 宿主数据层 `src/features/oas-app.js`：设置哈希/脱敏目标、alerts 正序/倒序/gap/静音过滤、
>   actions 游标、runs.csv 统计（没有就退化为 live + actions，不拿 0 冒充）。
> - 宿主路由 `src/host.js`：`/open/app/oas/{overview,status,alerts,stats,settings,mute,unmute,control/catalog,control,actions}`，
>   Bearer、限流（settings 20/分、mute 30/分、控制按风险 30/10/5/2）、`requestId` 60 秒幂等。
> - 扩展 `extensions/oas-notify`：`mainMode`（on/paused/off，避免和通知口吻 `mode` 撞名）、
>   `routeMode`、告警行补 `seq/route/qqStatus/appVisible`、20 项控制目录、通用 `controlAction`、
>   `muteAlert/unmuteAlert`；`paused` 仍记账，`off` 完全不处理，`split` 只推 fatal/error。
> - 测试：`test/oas-app.test.js`（数据层 14 条）、`test/oas-app-api.test.js`（路由 13 条）、
>   `extensions/oas-notify/index.test.mjs`（新增 5 条）。

### 12.2 App 侧验收回执的四条口径（2026-12-08）

> 对应 App 侧 `归档/rimbot协作/RimBot侧-OAS接口实现-验收回执.md` §3。

1. **catalog 反映控制总开关**：`controlEnabled=false` 时 `catalog()` 把 20 项都置为
   `enabled:false`，并给没有 `hint` 的项补「面板里控制命令关着」。App 零改动就能置灰，
   不再出现「按钮全亮、点一个红一条」。`POST /control` 仍会先一步 400，属于双保险。
2. **`counts.unread` 口径写死**：最近 24 小时、`appVisible !== false` 的告警条数，**不是「未被确认」**。
   App 只用这个数 + 本地游标（读到 `seq.latest` 归零），不参与服务端状态，因此不改实现、只固定口径。
3. **`settings.mode` 改名 `notifyMode`**：`settings.notifyMode` 是通知口吻（`direct`/`persona`），
   顶层 `mode` 才是 `on/paused/off`。App 不读这个键，改名不影响现有渲染。
4. **聚合 `overview` 不带 `oas` 摘要**：本轮不做角标，符合当初退路；将来要加只需
   `mode` / `backendRunning` / `unread` / `lastAlertAt` 四个字段。
5. **静音在读时合并**：`/alerts` 读取时用 `blacklist.json` 覆盖 `status:'muted'`，原始投递状态保留在
   `deliveryStatus`（如 `queued`/`push-off`）。`alerts.jsonl` 不回改历史，撤销静音只删黑名单一条，
   该行随即回到默认列表。`counts.unread` 口径不变，静音行仍计入 24 小时未读。

`/open/app/oas/overview` 顶层 `mode`、`settings.routeMode` 等字段不变；`routeMode=both` 仍照常接受。
`/open/app/oas/actions` 的全局动作（`backend-status`、`stopall` 无实例等）**不再回 `instance:""`**，
而是整行省略 `instance` 键；App 按 `a.instance ?? ''` 渲染不受影响。

### 12.3 角色收敛与实例状态透传（2026-12-08）

> 背景：App 已能直连承载通知/控制，RimBot 继续做「App↔OAS 交接员」会持续有损转译（如 `oasInstances` 曾丢掉 `schedule`）。设计见 `docs/INSTANCE-STATUS-DESIGN.md`。

- **OAS 已出 `statusVersion: 2`**（OAS 仓 `23cb3bb3`）：`instanceStartedAt/instanceElapsedSec`、`taskStartedAt/taskElapsedSec`、`schedule`、`progress.kind/done/limit`，并额外给 Exploration 的 `timeLimitSec/timeRemainingSec`、RealmRaid 的 `tickets/ticketTotal`。
- **RimBot 只做透明代理**：新增 `GET /open/app/oas/status`，原样返回 OAS `/home/status`（Bearer + 2s TTL），不改形状。
- **`overview.instances` 改为原样透传**：删掉字段白名单式 `oasInstances`/`oasLastError`；`lastError` 不再归一成人话（对象原样回），`schedule` 等新字段不再丢。该字段标记为**过渡保留**，App 迁到 `/status` 后在 P4 移除。
- 观察者职责（watch/告警/审计/历史/记忆）不变；网关只保留鉴权、远程可达与 host 级 `oas start/stop`。

## 13. 变更记录

- 2026-12-06：初稿。记录通知、问答、控制三层方向；确认 `oas`/`oasc` 可作为控制层复用；列出待确认问题。
- 2026-12-06：按讨论更新。加入通知目标可配置、黑名单、控制完全开放但需显式指令、人设与主动建议、记忆边界、OAS 侧适配交接。
- 2026-12-06：确认二次确认默认关闭、选 A、黑名单精确匹配、`oas run` 纳入开放范围；记忆防火墙改为「告警 sendText + 命令/ noMemory 通道 + 显式行为事件」三层硬隔离，并记录核心 `message` 钩子的 `noMemory` 约定。
- 2026-12-06：确认接受 `noMemory` 核心改动；记忆用词改为游戏模糊化（游戏脚本/挂机/游戏任务）；行为记忆增加 `off/daily/each` 三种粒度，默认每日汇总，精确实例名只留在审计日志。
- 2026-12-06：确认行为记忆用 `daily`、黑名单不过期、人设采用「致命原文 + 补充 / 普通告警人设转述」、模块放自己的 fork 不提上游。
- 2026-12-06：方案收敛。确认默认覆盖全部实例、主动建议只建议不执行、每日 23:50 汇总、审计保留 90 天、OAS 路径/端口自动探测；补 P1 任务清单；OAS 侧交接改为 `.local/OAS-ADAPTER-HANDOFF.md`（不进 git）。
- 2026-12-06：按 OAS 侧反馈（`.local/OAS-ADAPTER-FEEDBACK.md`）更新对接假设：端口以 `config/deploy.yaml`（22288）为准；REST start/stop 不可用、控制走 `oasc`；SSE 占位不消费；状态走 `GET /home/status`（`state_queue` 的 `status` 帧）；P2 缩减为 Exploration/RealmRaid 的时长/场次/胜场；`progress` 并入 `/home/status`；`kind`/`eventId` 按反馈定稿。
- 2026-12-06：P1 实现。核心 `message` 钩子支持 `{ handled: true, noMemory: true }`；新增 `extensions/oas-notify`（webhook、去重/升级/合并、黑名单、`/oas status|errors|mute|unmute|blacklist`、状态查询、面板、README、离线测试）；安装到用户模块副本并做只读冒烟。
- 2026-12-06：RimBot 侧 P2 实现。主动观察 `RUNNING → WARNING/INACTIVE`、`/oas start|stop|restart` 调 `oasc` + `actions.jsonl` 审计、二次确认（默认关）、行为记忆 `off/daily/each`（默认 23:50 汇总）、`progress` 容错展示；高风险命令未开放。
- 2026-12-06：OAS P2 完成并本机联调。`/home/status` 的 `instances[].progress`（Exploration / RealmRaid 的 `battles {started,won,lost}`）已可用；面板填入 OAS 目录、`御魂1` custom URL 指向 RimBot、测试通知送达且未污染聊天流水；`oasc stop` 入口验证通过；真实 `progress.battles` 增长待启动 MuMu 跑任务。
- 2026-12-06：通知、命令、自然语言统一到 `target`（OAS 聊天）。当前改用群 `<群号>`：通知只发该群，`/oas` 命令和自然语言也只在该群生效；仍支持 `private:QQ` 或留空回退主人私聊。
- 2026-12-06：面板增加四个独立开关（默认全开）：接收 OAS 通知（关掉后 webhook 仍返回成功但不处理）、主动推送（关掉后只写 `alerts.jsonl`，状态记 `push-off`）、QQ 交互、控制命令。
- 2026-12-06：App 侧交接文档完成（`RimBotAppStart/归档/rimbot协作/RimBot侧-OAS联动App接口-交接.md`）。提出 `/open/app/oas/*` 宿主适配、三态主开关、四档分流、`seq` 游标、控制幂等与统计口径；**只出文档，未改代码**，待用户与 App 评审。
- 2026-12-06：App 侧交接并入第一轮反馈：收益两者都要（资源掉落由 OAS 侧后续量化）、`paused` 仍记账、默认 `routeMode=qq` 不改变现状、控制完整目录 + 风险分级强制确认、后台推送 v1 用前台轮询 + QQ 兜底。
- 2026-12-06：App 侧交接评审通过（v3）。用户确认后台推送 A + D、控制全部开放（App 端封装，服务端确认/审计/限流保留）；文档定稿，待实现，本轮未改代码。
- 2026-12-06：App 侧接口实现。宿主新增 `src/features/oas-app.js` 与 `/open/app/oas/*` 九条路由；扩展增加 `mainMode/routeMode`、告警 `seq/route`、20 项控制目录、通用 `controlAction`、`muteAlert/unmuteAlert`；`paused` 仍记账、`off` 完全不处理、`split` 只推 fatal/error；测试新增 `test/oas-app.test.js`、`test/oas-app-api.test.js` 与扩展 5 条用例。
- 2026-12-08：按 App 侧验收回执处理四条口径：`catalog()` 合入 `controlEnabled`（关闭时全项 `enabled:false` + hint）；`counts.unread` 口径写死为「最近 24 小时 App 可见告警数」；`settings.mode` 改名 `notifyMode`；聚合 `overview` 仍不带 `oas` 摘要（本轮不做角标）。
- 2026-12-08：真机控制验证通过。主人在 RimBotApp 里对「御魂1」启动→停止，`actions.jsonl` 审计 `c3 start`（inactive→running）、`c7 stop`（running→停止）均为 `source:"app"`、`ok:true`；`overview` 已回 `settings.notifyMode`，说明新代码在线上生效。
- 2026-12-08：收口 App 验收回执剩余两项。`/alerts` 读时合入黑名单，静音行 `status:'muted'` + 原状态留 `deliveryStatus`，`alerts.jsonl` 不回改；`/actions` 全局动作省略 `instance` 键（扩展 `recordAction`/results 与宿主 `normalizeAction` 同步），不再回空串。补 `applyBlacklist` 与全局动作用例。
- 2026-12-08：RimBot 角色收敛。OAS 出 `statusVersion:2` 后新增 `/open/app/oas/status` 透明代理，`overview.instances` 改为原样透传（删 `oasInstances`/`oasLastError` 裁剪），观察者职责不变；待 App 迁到 `/status` 后移除 `overview.instances`。
