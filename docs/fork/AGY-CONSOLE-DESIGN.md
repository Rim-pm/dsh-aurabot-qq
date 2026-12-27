# Antigravity 会话控制台扩展（`agy-console`）架构与接口设计

> 状态：已上线（PR #52 合入 `main`，`txc-stack` 生产栈 + 本机 PM2 守护 + `RimBotAppStart v0.24.0` 三端联通）  
> 适用扩展：`extensions/agy-console` + `extensions/mobile-console`（反向挂载前缀 `/aurabot/api/ext/mobile-console/agy/*`）  
> 关联契约：[MOBILE-CONSOLE-ARCHITECTURE.md](MOBILE-CONSOLE-ARCHITECTURE.md)、[SERVER-DEPLOY.md](SERVER-DEPLOY.md)

---

## 一、目标、非目标与安全隐私边界

### 目标

1. **手机全景控制台**：通过 RimBotApp 随时查看本机 Windows 工作站上 Antigravity 各会话的实时执行状态，重点精确区分 `running`、`chat_wait`、`waiting_exp`、`waiting_task`、`waiting_subagent`、`waiting_timer`、`waiting_user`、`idle`、`stale`、`cancelled` 等 10 种状态。
2. **显式盯守闭环（Watchlist）**：以服务端为单一事实源，支持通过 **手机 App**、**QQ 主人私聊**、**Antigravity 会话内指令** 三种入口显式开启或取消盯守。
3. **QQ 强提醒与琳的参与感**：盯守会话到达完工、待拍板、疑似卡死或被取消等关键跃迁时，通过 QQ 即时通知主人；默认以**琳口吻**自然转述并写入聊天流水，让琳了解主人正在推进什么、可随时顺嘴接话互动。
4. **零内核入侵**：完全作为独立扩展 `extensions/agy-console` 构建，仅在 `extensions/mobile-console` 增加极小的休眠预占位与总览摘要联动，不修改 `src/` 内核。

### 非目标（V1）

- 不做远程派发新对话、不远程发送 prompt、不强杀或干预本机会话。
- 不上传、不存储、不下发代码正文、diff、完整报错堆栈、环境变量、密钥或本机绝对路径。
- 不绕过 Antigravity 权限边界；本机采集完全走本地只读数据，零 LLM Token 消耗。

### 隐私与脱敏红线

- **源头脱敏**：Windows 本机采集器在发起上报前即完成字段裁剪与脱敏，仅允许上报：
  - `projectName`（项目短名）
  - `title`（用户重命名或摘要短标题，脱敏且截断至 ≤ 80 字）
  - `state` 与轻量等待详情（`waitKind`、`waitTargetId`、`waitTargetTitle`、`pendingTaskCount`、`runningSubagentCount`）
  - `model`（人类可读模型名/ID）
  - 时间戳与耗时（`startedAt`、`updatedAt`、`durationSec`）
  - `lastSummary`（最后一条回复的人话短摘要，剥离代码块、路径、URL 查询串与凭据后截断至 ≤ 120 字）
- **通道与鉴权隔离**：
  - 上报面（`/aurabot/api/ext/agy-console/ingest/*`）仅经 Tailscale 内网 HTTPS 通信，使用独立 `ingestToken`（`timingSafeEqual` 校验；未配置时一律返回 `401`）。
  - 手机端（`/aurabot/api/ext/mobile-console/agy/*`）统一走 `mobile-console` Bearer 鉴权，绝不返回 `ingestToken`、本机路径或原始 QQ 号/群号（推送目标仅返回脱敏 `targetKind` / `targetLabel`）。
- **记忆边界**：不将零碎开发状态、报错细节或路径写入长期记忆库或 QQ 空间日记。

---

## 二、三端总体架构（单向 Push 闭环）

由于 **Antigravity 运行在本机 Windows**、**RimBot 运行在 Linux 服务器**，架构采用 **「本机只读采集 → 单向 HTTPS Push 上报 → 服务端状态机与盯守仲裁 → QQ 提醒 + 手机控制台」**，无需服务器反向连入 Windows，也不必在 Windows 暴露监听端口。

```text
[Windows 本机（工作站）]                      [Linux 服务器（RimBot）]
Antigravity 本地只读数据源                    extensions/agy-console
  ├─ conversation_summaries.db (WAL ro)         ├─ POST /ingest/snapshot
  ├─ annotations/<cid>.pbtxt                    ├─ POST /ingest/watch
  ├─ config/projects/*.json                     ├─ POST /ingest/notify
  └─ brain/<cid>/transcript.jsonl (增量缓存)    ├─ 统一状态存储 & 盯守表 (Watchlist)
             │                                  ├─ 跃迁仲裁 / 去重 / 静默时段
    agent/agy_reporter.py                       ├─ QQ 提醒层（琳人设转述 + proactive 流水）
    （零外部依赖 · 零 LLM Token）               ├─ 主人私聊只读 context + agy_* 工具 + /agy
             │                                  └─ mobile-console 反向挂载
  Tailscale 内网 HTTPS ────────────────────────▶   (/aurabot/api/ext/mobile-console/agy/*)
  (Bearer ingestToken)                                 ├─ GET  /overview  （含首页轻量摘要）
  ◀── 响应回传 { watchedIds, pollHintSec }             ├─ GET  /sessions
                                                       ├─ GET  /events
                                                       ├─ POST /watch
                                                       └─ POST /settings
                                                                │
                                                                ▼
                                                          RimBotApp 手机端
```

### 为什么采用「单向 Push + 响应 Piggyback 控制hint」

- **无需反向隧道**：本机出站访问服务器的 `tailscale serve` HTTPS 入口即可，零额外防火墙/端口配置。
- **实时与省电兼顾**：每次 `POST /ingest/snapshot` 的响应中回传 `watchedIds`（当前服务端生效的盯守集合）和 `pollHintSec`（建议上报间隔）：
  - 常态无盯守会话时按 **15s** 节奏轻上报（数据无变化可仅发轻心跳）；
  - 存在被盯守会话（或刚刚从手机端/QQ 新增盯守）时自动提速至 **5s**。
- **离线优雅降级**：若服务端连续超过 `offlineAfterSec`（默认 **90s**）未收到心跳，自动将 `workstationOnline` 置为 `false`，手机端明确展示「工作站离线」以及最后一次快照时间，不报 500、不误触发完工提醒。

---

## 三、本机只读双源采集与 10 态会话状态机

独立后台进程脱离 Antigravity 会话运行，无法获取动态注入的 `ANTIGRAVITY_CSRF_TOKEN`。本方案实测采用 **免 Token 本地只读双源采集**：

### 1. 本机只读数据源

| 数据源 | 路径 | 读取方式 | 作用 |
|---|---|---|---|
| 会话汇总库 | `~/.gemini/antigravity/conversation_summaries.db` | SQLite WAL 只读（`file:...?mode=ro`） | 获取 `conversation_id`、`title`、`status`（`CASCADE_RUN_STATUS_RUNNING` / `IDLE`）、`not_fully_idle`、`parent_conversation_id`、`project_id`、`step_count`、`last_modified_time`、`last_user_input_time`、`killed` |
| 用户标注 | `~/.gemini/antigravity/annotations/<cid>.pbtxt` | 按 `mtime` 缓存轻解析 | 覆盖自定义 `title`，识别 `archived` / `pinned` |
| 项目元数据 | `~/.gemini/config/projects/*.json` | 启动加载 + 变更重读 | 将 `project_id` 映射为 `projectName` |
| 执行轨迹 | `~/.gemini/antigravity/brain/<cid>/.system_generated/logs/transcript.jsonl` | 仅对近期活跃或非 IDLE 会话按 `(mtime_ns, size)` 增量缓存 | 复用 `my-chat-wait` 的 `inspect_transcript()` 解析引擎，精准识别后台任务、定时器、等待类型、模型名、`lastSummary`，并过滤 `IsDaemon` 常驻服务 |

> 补充：父子会话关联同时参考 `conversation_summaries.db` 的 `parent_conversation_id` 字段与 `conversation_parents` 表。归档或已被标记 `killed` 的会话默认不进入活跃列表（仅在最近完成窗口内按 `killed` 语义展示 `cancelled`）。

### 2. 10 态规范状态机（`AgySessionState`）

按以下优先级从高到低判定（确保「正在等其他对话 / 实验 / 子代理」绝不会被误判为「已完成」）：

| 优先级 | 状态值 | 中文标签 | UI 分组 | 判定依据 | 关键附带字段 |
|---:|---|---|---|---|---|
| 1 | `cancelled` | 已取消 | `done` | `killed == 1` 或轨迹标记被用户中止/取消 | `endedAt` |
| 2 | `stale` | 疑似卡死 | `attention` | 状态为 `RUNNING`，但 `last_modified_time` 与 `transcript.jsonl` 均超过 `staleSeconds`（默认 `600s`，`chat_wait`/`waiting_exp` 默认放宽或豁免）无变化 | `staleForSec` |
| 3 | `running` | 运行中 | `active` | `status == 'CASCADE_RUN_STATUS_RUNNING'`（且未命中 `stale`） | `model`、`durationSec` |
| 4 | `chat_wait` | 等待对话 | `waiting` | 非 `RUNNING`，且 `pendingTasks` 命中 `chat_wait.py`（跨对话等待或夜跑队列） | `wait.kind`、`wait.targetId`、`wait.targetTitle` |
| 5 | `waiting_exp` | 等待实验 | `waiting` | 非 `RUNNING`，且 `pendingTasks` 命中 `expctl` | `wait.kind`、`wait.label` |
| 6 | `waiting_task` | 等待任务 | `waiting` | 非 `RUNNING`，且存在其他非 `IsDaemon` 后台命令任务 | `pendingTaskCount`、`wait.label` |
| 7 | `waiting_subagent` | 等待子代理 | `waiting` | 非 `RUNNING`，且存在 `parent_conversation_id == cid` 且活跃中的子会话 | `runningSubagentCount` |
| 8 | `waiting_timer` | 等待定时 | `waiting` | 非 `RUNNING`，且 `pendingTasks` 为非 daemon 的 `Timer:` 或 `Cron:` | `wait.kind`、`wait.label` |
| 9 | `waiting_user` | 等你拍板 | `attention` | 非 `RUNNING`、无挂起异步/子代理，且最后一步为 `ask_question` 或明确停在待确认态 | `lastSummary` |
| 10 | `idle` | 已结束 | `done` | 彻底空闲且无任何挂起任务/子代理，经 `10s` 防抖复核仍为空闲 | `endedAt`、`lastSummary` |

---

## 四、三种显式盯守（Watch）入口与提醒触发规则

### 1. 单一事实源与盯守模式

- 盯守列表（`Watchlist`）统一持久化在服务器 `extensions/agy-console` 的本地数据目录中，避免多端各自维护导致状态漂移。
- 每条盯守记录支持两种模式：
  - `once`（默认）：触发一次终态/关注态提醒后自动归档为 `triggered`；
  - `persistent`：持续盯守该会话的多轮交互，每次由活跃转入终态/待拍板都会按去重策略提醒。
- 支持可选备注 `note` 与来源标签 `source`: `'app' | 'qq' | 'cli'`。

### 2. 三种显式入口

1. **手机 RimBotApp**
   - 在控制台会话列表/详情页一键点击「盯住 / 取消盯守」，调用 `POST /aurabot/api/ext/mobile-console/agy/watch`。
2. **QQ 主人私聊**
   - 自然语言工具：`agy_watch`、`agy_unwatch`、`agy_status`（如「帮我盯着 ChronoMark 那个对话」「现在电脑上有什么在跑」「别盯那个了」）。
   - 若关键词命中多个候选会话且无法唯一确定，**先列清单请主人确认**，严禁盲盯错对象。
   - 确定性命令兜底：`/agy`、`/agy status`、`/agy watch <关键词|id>`、`/agy unwatch <关键词|id>`、`/agy list`。
3. **Antigravity 会话内显式触发**
   - 当主人在某个会话里说「让 Rim 看着 / 完了叫琳」时，通过 `agy_reporter.py watch --id <cid>`（默认读取 `$ANTIGRAVITY_CONVERSATION_ID`）直接向服务器注册盯守，可附带当前会话快照避免等下一轮心跳。
   - 若是任务收尾需要立刻汇报一句结果，可调用 `agy_reporter.py notify --id <cid> --event-id <id> --status completed --summary "..."` 直推单次提醒。
   - 阶段 2 可配套提供一个轻量全局 skill，让所有项目对话零摩擦复用这两个命令。

### 3. 状态跃迁提醒矩阵

V1 **默认仅对被盯守会话触发 QQ 提醒**（避免普通短问答刷屏）：

| 状态跃迁 | 是否触发 QQ 提醒 | 提醒级别 | 默认文案要点 |
|---|---|---|---|
| 活跃/等待态 → `idle` | ✅（`once` 触发后自动完成盯守） | `completed` | 标题、耗时、脱敏短摘要 |
| 活跃/等待态 → `waiting_user` | ✅ | `attention` | 提示会话停下来等主人拍板/回复 |
| 活跃态 → `stale` | ✅（同一次停滞段仅报一次） | `warning` | 提示长时间无进展疑似卡死 |
| 活跃/等待态 → `cancelled` | ✅ | `cancelled` | 提示会话已取消/中断 |
| `running` ↔ `chat_wait` / `waiting_exp` 等 | ❌（仅手机控制台实时更新） | — | 不打扰 QQ |
| 未盯守会话 | ❌（预留 `autoNotifyMinMinutes`，默认 `0` = 关闭） | — | 开启后仅对连续运行 ≥ N 分钟的长任务触发 |

- **防重与防抖**：所有由 `active/waiting → idle` 的完成判定在服务端与本机双层防抖（默认 `10s`），并对 `(conversationId, eventType, transitionKey)` 做去重；`POST /ingest/notify` 按 `eventId` 幂等去重（保留 24h）。
- **静默时段**：可配置 `quietFrom` / `quietTo`（如 `01:00` ~ `08:00`），静默时段内默认只压低普通完成提醒或改为次日晨间摘要（面板可配是否透传 `warning`/`attention`）。

---

## 五、琳的参与感、聊天交互与记忆防火墙

对齐 [extensions/muse-notify](../../extensions/muse-notify/README.md) 的成熟实践：

1. **琳人设自然转述**：
   - 默认 `style: 'persona'`：调用 `api.ask` 结合当前人格与简短事件事实生成一句自然口语提醒（**5 秒超时自动回退结构化直发原文**）；
   - 面板与手机端支持切换 `style: 'direct'`（结构化直发原文）。
2. **主动聊天流水（可顺嘴接话）**：
   - 推送时默认携带 `{ proactive: true, proactiveCause: 'agy-console' }` 记入当天聊天流水（可在面板开关），主人收到 QQ 消息后直接回复「它刚改了啥？」「那顺便帮我盯着另一个」，琳能自然接续语境。
3. **主人私聊同步只读上下文（`api.context`）**：
   - 仅在 `chat.kind === 'private'` 且 `isOwner(chat.userId)` 时同步注入精简状态块（禁止 async）：
     - 工作站在线/离线状态（离线时附最后心跳距今时长）；
     - 当前 `running` 与 `chat_wait` / `waiting_*` 会话（最多 6 条）；
     - 当前正在盯守的会话；
     - 最近已完成/待拍板会话（最多 3 条）。
   - 配合私有 `api.rule` 与工具执行层 `turnSendersAllOwner(sessionId)` 复核，严禁群聊或其他用户窥探或操作。
4. **记忆与隐私防火墙**：
   - 注入上下文与发送提醒的全部文本均为源头脱敏后的短字段；
   - 不写入代码、路径、报错堆栈，也不把调试流水沉淀进长期记忆或空间日记。

---

## 六、服务端上报协议（`/aurabot/api/ext/agy-console/ingest/*`）

- 注册方式：通过双宿主兼容封装使用 `{ access: 'open' }` 注册（原版上游自动降级普通 `api.route`）。
- 鉴权方式：请求头 `Authorization: Bearer <ingestToken>`（使用 `sha256` + `timingSafeEqual` 比对；若面板未配置 `ingestToken`，一律拒绝并返回 HTTP `401`）。
- 限流：按解析后的客户端 IP 独立限流，防止异常死循环打满服务。
- 通信层：仅通过 Tailscale 内网 HTTPS（`tailscale serve`）到达服务器，禁止公网裸露。

### 1. `POST /ingest/snapshot`（周期快照上报，限流 `60/分`）

请求示例：

```json
{
  "workstationId": "win-main",
  "sentAt": 1798365000000,
  "sessions": [
    {
      "id": "08cb257a-238e-4b1c-8f09-299963b09f69",
      "title": "ChronoMark D5 Paper Revision",
      "projectName": "ChronoMark",
      "state": "chat_wait",
      "model": "Gemini Neon High",
      "stepCount": 42,
      "startedAt": 1798363200000,
      "updatedAt": 1798364995000,
      "durationSec": 1795,
      "pendingTaskCount": 1,
      "runningSubagentCount": 0,
      "wait": {
        "kind": "chat_wait",
        "label": "等待前置实验收工",
        "targetId": "4046e39c-32d7-4fe2-95dd-c9bfdf92ba4a",
        "targetTitle": "CM2 Lab Experiment Handover"
      },
      "lastSummary": "正在等待前置实验会话完成并回传汇总结果。"
    }
  ]
}
```

响应示例（回传当前生效盯守 ID 与建议轮询周期）：

```json
{
  "ok": true,
  "serverTime": 1798365000210,
  "watchedIds": ["08cb257a-238e-4b1c-8f09-299963b09f69"],
  "pollHintSec": 5,
  "rev": "sha1:8f3c21a904e2b7d1"
}
```

### 2. `POST /ingest/watch`（会话内显式开启/取消盯守，限流 `30/分`）

请求示例：

```json
{
  "action": "watch",
  "conversationId": "3d892f36-af47-4d0f-9d2d-8e4753683a59",
  "mode": "once",
  "note": "完成后提醒主人审阅文档",
  "session": {
    "id": "3d892f36-af47-4d0f-9d2d-8e4753683a59",
    "title": "Antigravity Session State Monitoring",
    "projectName": "RimBot",
    "state": "running",
    "model": "Gemini Neon High",
    "updatedAt": 1798365000000
  }
}
```

响应示例：

```json
{
  "ok": true,
  "watched": true,
  "watch": {
    "conversationId": "3d892f36-af47-4d0f-9d2d-8e4753683a59",
    "title": "Antigravity Session State Monitoring",
    "mode": "once",
    "source": "cli",
    "status": "watching",
    "note": "完成后提醒主人审阅文档",
    "createdAt": 1798365000300
  },
  "watchedIds": ["3d892f36-af47-4d0f-9d2d-8e4753683a59"],
  "pollHintSec": 5
}
```

### 3. `POST /ingest/notify`（单次显式提醒直推，限流 `20/分`）

请求示例：

```json
{
  "eventId": "agy_3d892f36_20261227_done1",
  "conversationId": "3d892f36-af47-4d0f-9d2d-8e4753683a59",
  "title": "Antigravity Session State Monitoring",
  "projectName": "RimBot",
  "eventType": "completed",
  "durationSec": 480,
  "summary": "设计文档草案已落盘并通过格式检查，等你审阅确认。"
}
```

响应示例（重复 `eventId` 返回 `deduplicated: true`）：

```json
{
  "ok": true,
  "eventId": "agy_3d892f36_20261227_done1",
  "deduplicated": false,
  "delivered": true,
  "deliveryStatus": "sent",
  "style": "persona"
}
```

---

## 七、手机端开放接口契约（`/aurabot/api/ext/mobile-console/agy/*`）

遵循 [MOBILE-CONSOLE-ARCHITECTURE.md](MOBILE-CONSOLE-ARCHITECTURE.md) 反向挂载协议：
- `extensions/agy-console` 通过 `api.use('mobile-console').registerNamespace('agy', defs, { moduleId: 'agy-console' })` 挂载；
- `extensions/mobile-console/lib/registry.mjs` 预注册 5 条 `/agy/*` 精确休眠槽位（未装/停用时先验 Bearer，再回 `moduleOff: true` 与脱敏休眠默认态）；
- `GET /aurabot/api/ext/mobile-console/overview` 向后兼容可选附带 `agyConsole` 轻量摘要。

### 路由总表（前缀 `/aurabot/api/ext/mobile-console`）

| 方法 | 路径 | Query / Body | 限流（按 IP） | 错误码与降级语义 |
|---|---|---|---|---|
| `GET` | `/overview` | 无（可选附带 `agyConsole?`） | 无 | 扩展未启用或未加载时自动省略 `agyConsole` |
| `GET` | `/agy/overview` | 无 | `60/分` | `401` 未鉴权；休眠时 `200 { ok: true, moduleOff: true, ... }`；工作站离线仍回 `200 { ok: true, workstationOnline: false, ... }` |
| `GET` | `/agy/sessions` | `?group=all\|active\|waiting\|attention\|done&watchedOnly=0\|1&project=&limit=50` | `60/分` | `401` 未鉴权；`400` 非法枚举；`moduleOff: true`；支持返回 `rev` |
| `GET` | `/agy/events` | `?limit=30&after=&before=` | `60/分` | `401` 未鉴权；`400` 非法游标；`moduleOff: true` |
| `POST` | `/agy/watch` | JSON `{ conversationId, watched, mode?, note?, requestId? }` | `30/分` | `401`；`400` 非法字段/控制字符/同 `requestId` 改参数；`404` 未知会话（若 `watched: true` 且不在最近快照/历史中）；`429` 限流；`60s` 内存幂等 |
| `POST` | `/agy/settings` | JSON `{ rev?, style?, pushEnabled?, quietFrom?, quietTo?, autoNotifyMinMinutes?, staleSeconds?, logProactive? }` | `20/分` | `401`；`400` 非法值；`409` `rev` 乐观锁冲突；`429` 限流（绝不支持通过手机端改写 `ingestToken` 或 `target` 原始号码） |

### 休眠预占位默认返回（`agy-console` 未装/停用）

- `GET /agy/overview`：`{ ok: true, moduleOff: true, reason, workstationOnline: false, lastHeartbeatAt: 0, counts: { running: 0, waiting: 0, chatWait: 0, attention: 0, watched: 0, idle: 0 }, watchedSessions: [], recentEvents: [], updatedAt }`
- 其余 4 条：`{ ok: false, moduleOff: true, message: reason }`

---

## 八、面向 RimBotApp 的 TypeScript 契约（`src/api/contracts/agy.ts`）

```ts
// RimBotAppStart: src/api/contracts/agy.ts
// 对应后端：extensions/agy-console 与 extensions/mobile-console (/overview + /agy/*)

export type AgySessionState =
  | 'running'
  | 'chat_wait'
  | 'waiting_exp'
  | 'waiting_task'
  | 'waiting_subagent'
  | 'waiting_timer'
  | 'waiting_user'
  | 'idle'
  | 'stale'
  | 'cancelled'

export type AgySessionGroup = 'active' | 'waiting' | 'attention' | 'done'

export type AgyWaitKind =
  | 'chat_wait'
  | 'night_queue'
  | 'expctl'
  | 'task'
  | 'subagent'
  | 'timer'
  | 'cron'

export type AgyWatchMode = 'once' | 'persistent'
export type AgyWatchSource = 'app' | 'qq' | 'cli'
export type AgyWatchStatus = 'watching' | 'triggered' | 'cancelled'
export type AgyNotifyStyle = 'persona' | 'direct'
export type AgyEventType =
  | 'completed'
  | 'waiting_user'
  | 'stale'
  | 'cancelled'
  | 'manual_notify'

export interface AgyWaitDetail {
  kind: AgyWaitKind
  label: string
  targetId?: string
  targetTitle?: string
}

export interface AgySessionItem {
  id: string
  title: string
  projectName: string
  state: AgySessionState
  group: AgySessionGroup
  model: string
  stepCount: number
  startedAt: number
  updatedAt: number
  durationSec: number
  endedAt?: number
  staleForSec?: number
  pendingTaskCount: number
  runningSubagentCount: number
  wait: AgyWaitDetail | null
  lastSummary: string
  watched: boolean
  watchMode?: AgyWatchMode
  watchSource?: AgyWatchSource
}

export interface AgyWatchEntry {
  conversationId: string
  title: string
  projectName: string
  mode: AgyWatchMode
  source: AgyWatchSource
  status: AgyWatchStatus
  note?: string
  createdAt: number
  updatedAt: number
  triggeredAt?: number
}

export interface AgyEventItem {
  seq: number
  eventId: string
  conversationId: string
  title: string
  projectName: string
  eventType: AgyEventType
  summary: string
  durationSec?: number
  delivered: boolean
  deliveryStatus: 'sent' | 'dryrun' | 'disabled' | 'quiet' | 'failed'
  style: AgyNotifyStyle
  createdAt: number
}

export interface AgySettingsSummary {
  pushEnabled: boolean
  style: AgyNotifyStyle
  targetKind: 'private' | 'group'
  targetLabel: string
  quietFrom: string
  quietTo: string
  autoNotifyMinMinutes: number
  staleSeconds: number
  offlineAfterSec: number
  logProactive: boolean
}

export interface AgyCounts {
  running: number
  waiting: number
  chatWait: number
  attention: number
  watched: number
  idle: number
}

/** 挂在 GET /aurabot/api/ext/mobile-console/overview 的可选摘要字段 agyConsole */
export interface AgyMobileSummary {
  workstationOnline: boolean
  lastHeartbeatAt: number
  runningCount: number
  chatWaitCount: number
  attentionCount: number
  watchedCount: number
  headline: string | null
}

export interface AgyOverviewResponse {
  ok: true
  moduleOff?: boolean
  reason?: string
  workstationOnline: boolean
  workstationId?: string
  lastHeartbeatAt: number
  pollHintSec: number
  counts: AgyCounts
  watchedSessions: AgySessionItem[]
  attentionSessions: AgySessionItem[]
  recentEvents: AgyEventItem[]
  settings: AgySettingsSummary
  rev: string
  updatedAt: number
}

export interface AgySessionsResponse {
  ok: boolean
  moduleOff?: boolean
  message?: string
  workstationOnline?: boolean
  lastHeartbeatAt?: number
  items: AgySessionItem[]
  total: number
  counts: AgyCounts
  rev: string
  updatedAt: number
}

export interface AgyEventsResponse {
  ok: boolean
  moduleOff?: boolean
  message?: string
  items: AgyEventItem[]
  latestSeq: number
  oldestSeq: number
  hasMore: boolean
}

export interface AgyWatchRequest {
  conversationId: string
  watched: boolean
  mode?: AgyWatchMode
  note?: string
  requestId?: string
}

export interface AgyWatchResponse {
  ok: boolean
  moduleOff?: boolean
  message?: string
  watched?: boolean
  watch?: AgyWatchEntry | null
  rev?: string
}

export interface AgySettingsPatchRequest {
  rev?: string
  pushEnabled?: boolean
  style?: AgyNotifyStyle
  quietFrom?: string
  quietTo?: string
  autoNotifyMinMinutes?: number
  staleSeconds?: number
  logProactive?: boolean
}
```

---

## 九、扩展目录结构、发布与测试规划

### 1. `extensions/agy-console/` 建议分层

```text
extensions/agy-console/
├── module.json                  # 扩展元数据与能力声明
├── package.json                 # 安装脚本与单测入口
├── LICENSE
├── README.md
├── index.mjs                    # 精简入口：设置项与依赖注入装配
├── panel.js                     # 桌面 Web 面板（在线态、会话表、盯守列表、事件日志、设置与测试推送）
├── lib/
│   ├── constants.mjs            # 默认配置、设置项、10 态枚举与分组映射
│   ├── store.mjs                # 原子落盘：snapshot/watchlist/events/dedupe
│   ├── state-machine.mjs        # 快照归一化、离线判别、跃迁检测与防抖去重
│   ├── format.mjs               # 直发/人设提示词、私聊上下文块、/agy 命令解析
│   ├── notify.mjs               # QQ 推送门控、api.ask 5s 回退、静默时段与 proactive 流水
│   ├── ingest-routes.mjs        # /ingest/* 路由与 ingestToken 常量时间鉴权
│   ├── app-routes.mjs           # 可选 /ext/mobile-console/agy/* 反向挂载与总览摘要
│   └── handlers.mjs             # api.context / api.rule / agy_* 工具 / /agy 命令 / 面板路由
├── agent/
│   └── agy_reporter.py          # Windows 本机零依赖采集与 CLI 工具（daemon / watch / notify / status）
├── scripts/
│   └── install.mjs              # 安装到本机 ~/.dsh/plugins-data/aurabot/modules/agy-console
├── index.test.mjs               # 端到端装配与回归测试
└── test/
    ├── state-machine.test.mjs   # 10 态映射、跃迁防抖与去重单测
    ├── ingest-routes.test.mjs   # Bearer 鉴权、限流、幂等与脱敏边界测试
    └── app-routes.test.mjs      # 反向挂载、休眠降级、乐观锁与幂等测试
```

### 2. `extensions/mobile-console/` 极小联动改动

- `lib/registry.mjs`：新增 `AGY_ID = 'agy-console'`、`AGY_SLOTS`（5 条）与 `agyOffResponse` 休眠预占位；
- `lib/core-routes.mjs`：`GET /overview` 增加 `try { agyConsole = await api.use?.('agy-console')?.getMobileSummary?.() } catch {}` 可选摘要透传；
- `index.mjs`：`panel-status` 的 `modules` 对象增加 `agyConsole: Boolean(api.has?.('agy-console'))`。

### 3. 测试与分支合入规范

- 单测全部使用 `node --test` 与临时目录（严禁污染真实 `chatlog` 或 `~/.dsh/plugins-data/`）。
- 按仓库 `AGENTS.md` 规范：因为涉及 `extensions/agy-console` 与 `extensions/mobile-console` **跨扩展联动**，正式实施阶段必须切分支提交 PR，确认最新 `HEAD` 的 `PR Check` 实际运行且全绿后，以 merge commit 合入 `main` 并执行 `npm run deploy` 上线。

---

## 十、分阶段实施路线图

| 阶段 | 交付内容 | 验收标准 |
|---|---|---|
| **阶段 1：服务端扩展与契约上线** | 完成 `extensions/agy-console`、`extensions/mobile-console` 反向挂载与预占位、全量单测、桌面面板；走 PR + CI 合并并 `npm run deploy` | `npm run check` 全绿；线上 `GET /ext/mobile-console/agy/overview` 与 `/ingest/snapshot` 鉴权/降级/盯守闭环验证通过 |
| **阶段 2：Windows 本机采集器与会话联动** | 实现 `agent/agy_reporter.py`（SQLite WAL 只读 + `transcript.jsonl` 增量缓存 + 脱敏 + 自适应 `pollHintSec`）、Windows 开机静默自启配置；新增轻量全局触发 skill 与 `my-chat-wait` / `my-night` 联调 | 手机接口实时准确看到 `running`、`chat_wait`、`waiting_subagent`、`idle`；从会话内/QQ 发起盯守后完工即收到琳 QQ 提醒 |
| **阶段 3：RimBotApp 手机端接入** | 按本文第八节 TypeScript 契约在 RimBotApp 新增首页 `agyConsole` 摘要卡片与 `/agy` 二级控制台页（分组筛选、等待目标展示、一键盯守、事件时间线、提醒设置） | 手机端可完整查看 10 态分布、一键盯守并收到一致的 QQ 提醒反馈 |
