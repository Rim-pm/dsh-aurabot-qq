# 手机控制台扩展（`mobile-console`）架构契约

> 状态：现行契约（已取代归档的 `OPEN-APP-ARCHITECTURE.md`）
> 适用范围：独立扩展 `extensions/mobile-console`（路由前缀 `/aurabot/api/ext/mobile-console/*`）

---

## 一、设计目标与边界

1. **零内核入侵**：全部手机 App 开放接口从 `src/open-app/`、内置模块与 `bridge.js` 剥离，收敛为标准扩展 `extensions/mobile-console`，同步上游几乎零差量。
2. **双宿主与服务器部署友好**：
   - **双宿主兼容**：`registerOpen` 优先带 `{ access: 'open' }` 注册；遇到原版上游只认 `panel` 报错时自动降级为普通 `api.route`，同一份扩展包可直接在原版 Aurabot 与本 fork 运行。
   - **双模式 Bearer 鉴权**：留空默认复用宿主 `bridge.authorized(req)`；在扩展设置填写独立 `token` 后，可脱离 `bridge.http` 开关独立鉴权。
   - **反代限流感知**：开启 `security.trustedProxy` 时从 `X-Forwarded-For` 解析最左合法 IP，避免 Nginx / Caddy / Tunnel 反代后全员共用 `127.0.0.1` 限流桶。
3. **停用安全边界**：`mobile-console` 停用时，所有 `/ext/mobile-console/*` 路由从模块表注销，远端请求落入宿主管理面闸并返回 HTTP `403`，不向外暴露扩展启用状态。

---

## 二、全量接口清单（统一基路径 `/aurabot/api/ext/mobile-console`）

### 1. 基础通信与核心聚合（10 条）
- `GET /info`：运行状态、在线、登录号、模块清单与 `startedAt`
- `POST /send`：发送消息到主人或白名单目标，返回稳定 `status: 'sent' | 'dryrun' | 'disabled'`
- `GET /overview`：心情摘要、今日统计（`outbox` 返回 `{ count: 0, oldestAt: 0, unavailable: true }`；向后兼容按需附带轻量 `budget`、`magpie`、`museNotify` 摘要）
- `GET /self`：当前人格摘要（无 `raw`）、语音偏好与记忆数
- `GET /memory`：记忆总量、归档、向量状态与联想统计
- `GET /expression`：表情包数、翻唱状态、生图就绪度、Edge 语音状态
- `GET /platforms`：空间互动（含近似日报 `report.approx = true`）、抖音转存统计、小黑盒（不泄 `cookie`）
- `GET /system`：脱敏节点地址、模块运行数、扩展独立 `backupJob` 进度、白名单与群模式
- `GET /logs`：最近日志（`limit` 1..500）
- `POST /persona/use`：切换当前人格（`max: 6/分`）

### 1.1 备份管理与受控下载（5 条，完整契约见 [MOBILE-BACKUP-DESIGN.md](MOBILE-BACKUP-DESIGN.md)）
- `GET /backups`：本地备份列表（含 `full`/`config`/`archive` 类型标注）、`allowBackupDownload` 状态、脱敏云备份配置摘要与打包/推送任务状态
- `POST /backup/create`（`max: 3/分`）：触发扩展独立异步备份（支持可选 `{ configOnly?: boolean }`）
- `POST /backup/push`（`max: 2/分`）：触发云备份推送（支持 `{ pack?, configOnly?, name? }`，与本地打包互斥）
- `GET /backup/remote/list`（`max: 6/分`）：WebDAV 只读远端备份文件列表
- `GET /backup/download`（`max: 6/分`，`binary: true`）：受控流式下载（需在扩展设置显式开启 `allowBackupDownload`，默认关闭返回 HTTP `403`；支持 `GET` / `HEAD` / 单段 `Range`）

### 2. 表情包（7 条，内容哈希 `rev` + `thumbs/` 独立缓存）
- `GET /stickers`、`GET /sticker/image`、`GET /sticker/thumb`（支持 `ETag` 与 `304`，缓存落在 `modules-data/mobile-console/thumbs/`）
- `POST /sticker/rename`、`POST /sticker/delete`、`POST /sticker/delete-batch`（`fromQQ` 默认 `false`）、`POST /sticker/upload`（`toQQ` 默认 `false`，≤8MB）

### 3. 画廊与生图（3 条）
- `GET /gallery`、`GET /gallery/image`、`POST /image/draw`（`items[].url` 返回 `/ext/mobile-console/gallery/image?file=...`）

### 4. 记忆详情（3 条）
- `GET /memories`、`GET /memory/graph-state`、`GET /persona/overview`

### 5. 小本本（7 条）
- `GET /little-notes/overview`、`GET /little-notes/notes`、`POST /little-notes/add`、`POST /little-notes/delete`、`POST /little-notes/restore`、`POST /little-notes/pin`、`POST /little-notes/lock`

### 6. OAS 联动反向挂载（10 条）
- `GET /oas/overview`、`GET /oas/status`、`GET /oas/alerts`、`GET /oas/stats`、`POST /oas/settings`、`POST /oas/mute`、`POST /oas/unmute`、`GET /oas/control/catalog`、`POST /oas/control`、`GET /oas/actions`

### 7. 组网拓扑透明代理（3 条，需配置本机回环 `tsTopoUrl`）
- `GET /network/topology`、`POST /network/ping`、`POST /network/alias`（契约见 [NETWORK-TOPOLOGY-MOBILE.md](NETWORK-TOPOLOGY-MOBILE.md)）

### 8. 消耗统计与预算护栏（3 条）
- `GET /usage`（`?range=today|yesterday|7|30|month|all&fx=0|1|refresh`）：用量汇总与分项明细（`byChat` 脱敏附 `label`）、ECB 汇率 `fx`、实时 `budget` 状态、`config`、`offPeak` 峰谷状态、乐观锁 `rev`
- `GET /budget`：轻量预算状态、护栏配置、`offPeak` 峰谷状态与 `rev`
- `POST /budget/patch`（`max: 15/分`）：预算应急调节（白名单键 + `rev` 乐观锁 409 + 兜底模型校验 + 函数式 `setConfig` 实时联动 `budgetGuard`）

### 9. 模型选择与整套方案（8 条）
- `GET /models/overview`（`?refresh=1` 可刷新能力缓存）：`availableModels`、全仓声明式 `slots`（11 个 DSH 槽位 + 6 个脱敏多模态/检索槽位，含 `configured` / `effective` / `overriddenByBudget`）、`overrides`（按私聊/群聊例外）、`presets`、当前匹配态 `active`（`exact` / `modified` / `custom`）与乐观锁 `rev`
- `POST /models/slot`（`max: 20/分`）：单个模型槽位修改（校验模型存在性、`rev` 409 乐观锁、高副作用槽位如 `memory.vector.model` 需 `acknowledgeSideEffect: true`）
- `POST /models/overrides`（`max: 20/分`）：按私聊/群聊例外模型的 `set` / `remove` / `setEffort`
- `POST /models/presets/save`（`max: 15/分`）：保存/覆盖模型方案（支持 `fromCurrent: true` 快照或指定稀疏 `slots` 子集，落盘 `modules-data/mobile-console/model-presets.json`）
- `POST /models/presets/apply`（`max: 15/分`）：应用整套方案（支持 `dryRun: true` 预览差异列表、整批 DSH 模型事务性校验、返回 `previousSnapshot` 供秒级撤销）
- `POST /models/presets/restore`（`max: 15/分`）：按 `previousSnapshot` 原子回滚上次方案切换
- `POST /models/presets/delete`（`max: 15/分`）：删除指定模型方案
- `POST /models/ping`（`max: 6/分`）：对指定 DSH 模型发起单次轻量测速（带 `allowDuringBudgetPause: true`）

### 10. Magpie 额度趋势监控与模型级开关（4 条，契约见 [MOBILE-MAGPIE-HANDOFF.md](MOBILE-MAGPIE-HANDOFF.md)）
- `GET /magpie/overview`（`max: 60/分`）：本机回环聚合 Magpie 网关连通态、Provider / 账号脱敏额度摘要、全部模型及 `enabled` 状态、Aurabot 槽位引用保护标注与乐观锁 `rev`（网关离线/未安装时优雅返回 `available: false`；`GET /overview` 同步可选附带轻量 `magpie` 摘要）
- `GET /magpie/history`（`max: 30/分`，`?range=24h|7d|30d&provider=`）：融合 Magpie `quota-history` 与本地环形缓存（`modules-data/mobile-console/magpie-history.json`）返回账号额度变化曲线与 `/v1/magpie/usage` 消耗柱状序列
- `POST /magpie/quota/refresh`（`max: 6/分`）：限流触发 Magpie 刷新额度并返回最新脱敏快照
- `POST /magpie/model/toggle`（`max: 20/分`）：严格参数白名单 + `rev` 409 乐观锁 + `requestId` 幂等 + 槽位引用保护，经 `execFile` 数组传参调用 `magpie provider models <provider> <+|->model` 仅做模型级启停（`prevEnabled` 供 App 撤销；不做 Provider 开关、进程控制与 Web UI 透传）

### 11. Muse 提醒反向挂载（3 条，由 `muse-notify` 挂载）
- `GET /muse-notify/overview`（`max: 60/分`）：带 2 秒短缓存并发拉取本机回环 `muse-notify` 服务 `/health`、`/v1/controls`、`/v1/reminders/pending`，输出服务连通态、SSE 状态、当前生效控制、待发提醒、`lastReminder` 与脱敏 `settingsSummary`（不含 `baseUrl` 与原始 QQ/群号）；本机服务离线/超时时优雅降级返回 `200`（`degraded: true`）；消费开关 `enabled: false` 时返回 `moduleOff: true`。
- `GET /muse-notify/reminders`（`max: 60/分`，`?state=pending|delivered|cancelled|expired&limit=30`）：在线代理 `/v1/reminders` 并按 `reminderId` 合并 `store.recentDelivered` 的 `sentText`/`style`；离线降级回退本地已投递记录并补齐 `state: 'delivered'`。
- `POST /muse-notify/control`（`max: 30/分`）：严格字段白名单与控制字符校验 + `requestId` 60 秒内存幂等（同 `requestId` 改参数回 `400`），调用 `consumer.applyControl` 执行 `snooze` / `mute_today` / `complete` / `resume`（传 `game` 时强制映射 `scope: "game:<游戏名>"` 不误用汇总 `reminderId`）；上游 `400` / `404`、断连 `502`、超时 `504` 语义映射。
- `POST /poll`、`GET /preview`、`POST /ack` 仅保留在 `muse-notify` 桌面面板与内部消费链路使用，不开放给手机端。

### 12. Antigravity 控制台反向挂载（5 条，由 `agy-console` 挂载）
- `GET /agy/overview`（`max: 60/分`）：工作站在线态、10 态计数、`watchedSessions`、`attentionSessions`、`recentEvents`、脱敏 `settings` 与 `rev`。
- `GET /agy/sessions`（`max: 60/分`，`?group=all|active|waiting|attention|done&watchedOnly=0|1&project=&limit=50`）：会话列表与等待详情。
- `GET /agy/events`（`max: 60/分`，`?limit=30&after=&before=`）：提醒事件游标分页。
- `POST /agy/watch`（`max: 30/分`）：开启/取消显式盯守（字段白名单 + 60 秒 `requestId` 幂等 + 未知会话 `404`）。
- `POST /agy/settings`（`max: 20/分`）：白名单提醒设置修改（带 `rev` 409 乐观锁，严禁修改 `ingestToken` 与 `target`）。
- 完整契约见 [AGY-CONSOLE-DESIGN.md](AGY-CONSOLE-DESIGN.md)。

---

## 三、扩展反向挂载协议（`registerNamespace`）

`mobile-console` 导出 `registerNamespace(ns, defs, { moduleId })` 与 `unregisterNamespace(ns)`：
1. **命名空间校验**：仅允许 `/^[a-z0-9-]+$/`，禁止占用核心保留词（`info`、`send`、`overview`、`self`、`memory`、`memories`、`expression`、`platforms`、`system`、`logs`、`persona`、`backup`、`stickers`、`sticker`、`gallery`、`image`、`little-notes`、`network`、`usage`、`budget`、`models`、`magpie`）。
2. **乱序启动与热卸载**：挂载方（如 `oas-notify`、`muse-notify`）在 `setup` 时尝试挂载并监听 `api.on('module/start', id => ...)`；在 `api.onDispose` 主动注销。`mobile-console` 同步监听 `module/stop` 兜底清理。
3. **OAS、Muse 与 Antigravity 休眠预占位**：`mobile-console` 预先注册 `/oas/*`（10 条）、`/muse-notify/*`（3 条）与 `/agy/*`（5 条）精确路径槽位；对应扩展未装/停用时先验 Bearer（无密钥回 `401`），再回 `moduleOff: true` 与脱敏休眠默认态，避免误落宿主管理面返回 HTTP `403`。
4. **总览轻量摘要联动**：`GET /overview` 通过 `try { await api.use?.('muse-notify')?.getMobileSummary?.() } catch {}` 与 `try { await api.use?.('agy-console')?.getMobileSummary?.() } catch {}` 可选附带 `museNotify` / `agyConsole` 轻量摘要；扩展未运行/已关闭或返回 `undefined` 时自动省略对应键。

---

## 四、相对旧版内核方案的 4 项降级口径

| 项 | 原因 | 现行处理 |
|---|---|---|
| `stickers.rev` | 不再侵入 `src/features/stickers.js` 写操作 | 改为对表情列表关键字段算 `sha1:<16位>`；未传 `rev` 放行，传错回 `409` |
| `overview.outbox` | `outbox` 为 `src/host.js` 私有闭包 | 固定返回 `{ count: 0, oldestAt: 0, unavailable: true }` |
| `backup/create` | `backupJob` 为 `src/host.js` 私有闭包 | 扩展内维护独立 `backupJob` 互斥锁；与 Web 面板按钮不共享锁 |
| `platforms.qzone.report` | 不再改 `src/features/qzone-social.js` 持久化 | 按 `state().history`（最多 15 条）今日聚合，带 `approx: true`；今日无记录回 `null` |

---

## 五、手机 App 客户端迁移清单

1. **接口基路径**：`/aurabot/api/open/app/*` → `/aurabot/api/ext/mobile-console/*`；`/open/info` 与 `/open/send` 同步迁至 `/ext/mobile-console/info` 与 `/ext/mobile-console/send`（`/open/think`、`/open/call`、`/open/events` 仍在宿主 `/open/*`）。
2. **图片拼接路径**：表情原图/缩略图、画廊原图 URL 换至 `/aurabot/api/ext/mobile-console/...`。
3. **`stickers.rev` 兼容**：将 `rev` 按不透明字符串（`sha1:...`）原样回传，不再假定为自增整数。
4. **轻量降级展示**：`overview.outbox.unavailable === true` 时隐藏积压角标；`platforms.qzone.report?.approx === true` 可按近似值展示或忽略。
5. **扩展停用提示**：当 `mobile-console` 未启用时远端访问返回 HTTP `403`，App 将 `403` 提示为「手机控制台扩展未启用或密钥被拒绝」。
