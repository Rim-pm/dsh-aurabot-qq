# Fork 设计与使用说明（相对上游的定制差异）

> 说明：上游根目录的 `README.md`、`README_EN.md`、`docs/DESIGN.md`、`docs/USER-MANUAL.md`、`docs/BILI-DANMAKU.md`、`docs/AUTOTELIC-TAKEOVER.md` 保持与上游同步；本文件集中沉淀本 fork 独有或与上游不同的设计与运维口径。

---

## 一、九个独立社区化扩展（`extensions/*`）

| 扩展 | 定位 | 独立运行目录 | 备注 |
|---|---|---|---|
| `extensions/bili-gzr` | B 站观察者（v2.0.0） | `modules/bili-gzr` | 只看只记，无内置 `src/bili/` 与 `src/modules/bili/`；仅保留点赞与收藏私有写入 |
| `extensions/douyin-save` | 抖音 / B 站链接转存（v1.0.0） | `modules/douyin-save` | 纯 JS 解析 + 无水印转存 + BGM 提取，软依赖 `video-understand` |
| `extensions/weather` | 天气 · 早安（v1.1.0） | `modules/weather` | Open-Meteo + wttr.in 双源容错，早安问候与突变天气提醒 |
| `extensions/oas-notify` | OAS 联动（v0.3.0） | `modules/oas-notify` | 接收 OAS 通知、黑名单降噪、主动观察与受控执行；支持原版降级与可选手机控制台反向挂载 |
| `extensions/muse-notify` | Muse 提醒（v1.0.0） | `modules/muse-notify` | 通过本机回环 SSE 消费 Muse 打卡与定时子任务提醒，琳口吻私聊推送，支持自然语言与 `/提醒` 控制 |
| `extensions/mobile-console` | 手机控制台（v1.0.0） | `modules/mobile-console` | `/aurabot/api/ext/mobile-console/*` Bearer 开放接口网关、反代限流、缩略图缓存与扩展命名空间注册 |
| `extensions/archive` | 长期归档（v1.0.0） | `modules/archive` | 内容寻址去重归档、GFS 快照淘汰、按日期导出，以及服务器轻盘 `serverOnly` + 家用电脑 `pull.mjs` 增量拉取 |
| `extensions/rim-tavern` | 琳 · 酒馆人格外挂（v0.1.0） | `modules/rim-tavern` | 按需世界书、私聊/群聊面具、动态微动作硬守卫与中文冷笑话灵感脑，非侵入增强 `rim` 人格 |
| `extensions/agy-console` | Antigravity 会话控制台（v1.0.0） | `modules/agy-console` | 10 态会话监控、本机零 Token 上报器、三端盯守提醒，反向挂载到 `mobile-console` |

- 仓库内 `extensions/<id>/` 是源码，运行副本在 `~/.dsh/plugins-data/aurabot/modules/<id>/`，改后需执行 `npm run sync-ext -- <id>`。
- 本 fork 的 B 站写权限（`biliSign` / `biliAvatar` / `biliComment`）及弹幕发送（`src/bili/danmaku.js`、`src/modules/bili/danmaku.js`）均已彻底裁剪；`src/modules/video-understand/bili.js` 保留纯只读 B 站辅助。

---

## 二、私聊收尾 / 等待机制（`wrapUp`）

- 实现在 `src/chat/wrap-up.js` 与 `src/chat/hub.js`，状态持久化于 `~/.dsh/plugins-data/aurabot/wrap-up.json`。
- **标记 + 定时器 + 会话状态**：不依赖外部工具或未读池，仅在私聊生效（默认开）：
  - `<wait>` / `<wait:30>`：等待对方接着说（默认 `waitSec=300`，上限 `maxWaitSec=1800`）。窗口内来消息缩短合并延迟（默认 `replyDelaySec=4`，兼容语音/图文连发合并、降低 `steer` 拆条重复回话），超时未回复则记录兜底摘要到下一轮（不主动发 QQ）。
  - `<close>`：结束当前段落并清理等待，状态保留 12 小时（`closeSec=43200`）。期间对方再来时带上「摘要：…」「下次：…」或最近原话作为 resume 提示。
- **保护门控**：
  - `questionGuard`：她自己收尾那句是问句，或对方最后一句在提问/求助时，`<close>` 不触发收尾。
  - `proactiveMute`：收尾后到对方下次开口前，主动搭话、目的引擎与扩展主动推送在 `pushToSession` 入口统一拦截。
  - `own` 门控与出站清洗：只有她自己这一轮的回复才改写 `wrapUp` 状态；正文/语音/工具出站都会剥除标记，避免协议标记漏发到 QQ。

---

## 三、信息投放群（`feed`，只发不聊）

- 配置位于 `config.feed = { enabled, groupId }`，与聊天白名单 `allow.groups` 解耦。
- 宿主通过 `hub.feedChatId()` 统一解析投放目标：开启且填了有效群号就发到投放群，否则回退主人私聊。
- 投放群可配合面板「设为仅模块群」实现只收内容推送（如 `bili-gzr` 日报/分享/订阅动态）、不参与 AI 群聊。

---

## 四、管理面安全加固与本机网卡判定

- **本机网卡识别**：`requestIsLocal` / Host 白名单 / Origin 同源额外识别本机各网卡 IP（10 秒缓存）。使用 `dsh web --host <本机IP>` 从本机访问面板时不再误判为远端 403，无需为此放开 `panelRemoteAccess`。
- **模块接口默认仅限本机**：模块注册的根路径路由未显式声明 `{ access: 'open' }` 时一律按管理面路由处理（本机闸 + Host 闸 + CSRF 闸）；声明 `open` 时必须由模块自行鉴权。
- **反代配置约束**：反代部署必须在面板「安全防护」页配置 `security.trustedProxy` 与 `security.publicHostname`，且只放行精确面板路径。

---

## 五、本地运维与备份入口

- 日常启动 `npm run start` 读取 `.local/rimbot.json` 或 `RIMBOT_HOST`。
- 完整备份/归档体系（云备份、长期归档 `extensions/archive`、本机定时全量备份 `scripts/backup-local.js`）对照见 [BACKUP-SYSTEMS.md](BACKUP-SYSTEMS.md)。

---

## 六、核内补丁台账（5 组常驻差量）

当前主要业务与外围控制台能力已全部外移至 `extensions/*`（共 9 个独立扩展）；留存在 `src/` 与 `client/` 内的定制改动收拢为以下 5 组清晰主题。日常同步上游直接通过 `git merge` 做三方合并；未来若上游发生大版本重构，可按本台账逐组审计、重放或裁剪：

| 补丁组 | 涉及文件 | 作用与保留原因 |
|---|---|---|
| **1. 安全与网络加固** | `src/host.js`、`src/core/modules.js`、`src/core/net.js` | 本机网卡自动识别、模块路由默认仅限本机 + `access: 'open'` 放行口径、IPv4-mapped IPv6 归一化、mihomo IPv6 fake-ip（`fdfe:dcba:9876::/64`）SSRF 放行 |
| **2. 模块机制与命令增强** | `src/core/modules.js`、`src/chat/hub.js`、`src/chat/commands.js`、`src/modules/API.md`、`src/modules/aurabot.d.ts` | `claim()` 返回 `{ handled: true, noMemory: true }` 跳过聊天流水防火墙、停用模块重新启用加载判定修复、async `context` 钩子防护、中文命令前缀按最长匹配，以及同步更新模块契约文档与类型声明（`noMemory`、`access: 'open'`、同步 `context`） |
| **3. 聊天体验定制（`wrapUp` & `feed`）** | `src/chat/wrap-up.js`、`src/chat/hub.js`、`src/chat/guard.js`、`src/chat/reply.js`、`src/persona/personas.js`、`src/purpose/module.js`、`src/core/config.js`、`client/client.js` | 私聊 `<wait>` / `<close>` 收尾与主动静音门控（`wrapUp`），以及与聊天白名单解耦的信息投放群（`feed` / `hub.feedChatId()` / `FeedTarget`） |
| **4. 稳定性与测试防护** | `src/features/qzone.js`、`src/features/stickers.js`、`src/purpose/engine.js`、`src/core/llm.js`、`src/core/store.js`、`src/chat/hub.js`、`src/host.js`、`src/core/reply-status.js`、`src/core/bridge.js`、`src/snowluma/manager.js`、`src/core/community.js`、`src/core/backup.js`、`src/core/budget.js`、`src/core/usage.js`、`src/core/official-reference.js` | 空间日记故障跨天 `backlog` 补写、日记提示词视角隔离并移除「白米饭」硬编码、`purpose` 过滤短口误噪声并约束反模板起居催促、`stickers.js` 在 `files.imageByPath: false` 时 `add_custom_face` 改传 `base64://`、`AbortSignal`/deadline 透传、`NODE_TEST_CONTEXT` 写真实数据目录拦截、`healWorkspace()` 工作区会话自愈与永久失效映射自动清理（`hub.js` + `host.js`）、`ready: booted.then(() => settled)` 启动收尾等待、`reply-status` 同步写盘防竞态、`/open/events` 环形缓冲（`bridge-events.json`）与单调递增 `seq` 持久化、SnowLuma 主动停止区分、静默安装日志去重、`SKIP` 排除 `'archive'` 防递归，以及月预算护栏与熔断（`budget`：`month` 用量统计、预警降级兜底模型、硬阈值暂停后台任务/可选阻断新对话、主人通知与面板配置） |
| **5. B 站只读裁剪与前端差异** | `src/modules/index.js`、`src/modules/video-understand/*`、`src/modules/diary/sources.js`、`src/modules/autotelic/index.js`、`src/modules/profile/index.js`、`src/modules/group-admin/index.js`（已删除）、`src/features/memory.js`、`src/chat/access.js`、`src/core/config.js`、`src/core/usage.js`、`client/client.js` | 移除内置 `bili` 与 B 站写权限、保留 `video-understand/bili.js` 纯只读实现、最小桥接 `bili-gzr`（`diaryShots` / `history` / 工具归类）、移除孤立的 `group-admin` 内置文件（改由社区库提供，测试走 `test/helpers/group-admin.mjs`）、`memory.js` `list()` 附带 `region: regionOf(m)` 复用星图分区规则供手机控制台筛选、移除 `CONTENT_PLATFORMS` 并保留抖音与小黑盒独立页签 |
