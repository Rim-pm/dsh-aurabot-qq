# Fork 变更记录

> 说明：上游根目录 `CHANGELOG.md` 保持与上游同步；本文件专门记录本 fork 相对上游的独有演进与修复。

---

## Fork 近期变更

- **改：琳私聊软萌反差、不催睡说教硬禁令、`weather` 彻底关早安播报与私聊防噪声修复**（`feat/rim-chat-experience-tuning`）：更新 `personas/rim.md` 与 `extensions/rim-tavern/lib/scene-masks.mjs`（保留群聊清冷、私聊熟络后放宽为更松弛软乎与轻撒娇反差，补充不催睡/不说教/禁「天平」总结/禁凭表情包猜性别硬约束，统一熟后用「你」）；`extensions/rim-tavern/lib/jokes.mjs` 与 `jokes-data.mjs` 去生硬「您」、优化轻松闲聊冷笑话鼓励提示并移除「晚安」误触发词；`extensions/weather/lib/handlers.mjs` 在 `morningOn=false` 时同步停用道早穿衣规则与提示词注入（保留突变天气预警）；`src/chat/hub.js` 在网关明确不支持私聊贴表情后记住跳过避免重复空打，`src/purpose/engine.js` 在 `extractTopic` / `hypothesesForEvent` / `pruneGoals` 彻底剥离并清理纯媒体占位目标。
- **新：`douyin-save` 纯下载群与非白名单群默认静默下载模式及防刷护栏**：新增 `groupDirectGroups`（免关键词 `@` 发链即下，其余消息返回 `{ handled: true, noMemory: true }` 不进 AI 聊天、记忆或日记）；新增方案 A `groupDefaultDirect`（通过 `onebot` 旁路监听非白名单群，不污染白名单与最近 50 条历史）；新增 `lib/group-guard.mjs` 提供共享并发闸（`groupMaxConcurrent`）、单群每小时上限（`groupDefaultMaxPerHour`）、60 秒同链去重（「再发/重发」放行）及首次触发/入群私聊提醒主人（`groupDefaultNotifyOwner`），并在 `/dy` 命令下新增 `ban` / `unban` / `bans` 快捷管理黑名单。
- **修：空间日记视角隔离、私聊 `<wait>` 防拆条、`purpose` 反噪声/反催促与 `rim-tavern` 面具加固**（`fix/rim-diary-persona-pacing-purpose`）：`src/features/qzone.js` 移除「想吃的白米饭」硬编码并明确非「我」发言严禁写成自身经历；`src/core/config.js` / `src/chat/wrap-up.js` 将默认 `wrapUp.replyDelaySec` 由 `1` 调至 `4` 秒以合并语音/图文连发；`src/purpose/engine.js` 过滤短口误更正/纯语气填充噪声并禁止模板式起居催促；`extensions/rim-tavern/lib/scene-masks.mjs` 私聊面具补充短句、不当养生监工与晚安即收口约束。
- **新：`mobile-console` 接入 Magpie 额度趋势监控与模型级启停开关**（PR [#39](https://github.com/Rim-pm/dsh-aurabot-qq/pull/39)，`f7078930`）：在 `extensions/mobile-console/lib/magpie.mjs` 挂载 `GET /magpie/overview`、`GET /magpie/history`（融合 Magpie 45 天变化采样与扩展端 `magpie-history.json` 环形快照及 `/v1/magpie/usage` 消耗分桶）、`POST /magpie/quota/refresh`（`6/分/IP` 限流）与 `POST /magpie/model/toggle`（`20/分/IP`、严格白名单 + `execFile` 数组传参 + `rev` 409 + `requestId` 幂等 + Aurabot 槽位引用保护）；`GET /overview` 向后兼容可选附带轻量 `magpie` 健康摘要，`registry.mjs` 保留 `magpie` 命名空间，补齐 `test/magpie.test.mjs`、`integration.test.mjs` 与交接文档 `docs/fork/MOBILE-MAGPIE-HANDOFF.md`。
- **新：组网「中枢外联」探针契约与 `mobile-console` 透传测试闭环**（`4635c4e7`）：在 `docs/fork/NETWORK-TOPOLOGY-MOBILE.md` 与 `docs/fork/SERVER-DEPLOY.md` 补充 `GET /network/topology` 可选 `egress` 与 `POST /network/ping`（`all` 并发探测 `egressResults`、`single` 支持 `egress:*` 白名单单条测速）契约及 Worker `/health` 配置说明；在 `extensions/mobile-console/test/network.test.mjs` 补齐透传与缓存失效回归单测；配套 Cloudflare Worker `/health`、服务器 `/opt/ts-topo/egress.json`（`chmod 600`）双层实测上线与 `RimBotAppStart v0.11.0` 完成跨端联调闭环。
- **新：月预算护栏与熔断及 Gemini 官方参考价**（`6bdef9a`）：新增 `src/core/budget.js` 与 `config.budget`（默认关闭），支持按北京时间自然月（`calendar`）或近 30 天统计美元消耗，在预警线自动切兜底模型并私聊通知主人、在硬熔断线暂停非必要后台任务（放行 `model-ping` 与看图）及可选阻断新对话；`src/core/usage.js` 新增 `month` 统计区间与实时记账监听；`src/core/official-reference.js` 补齐 Google AI Studio 最新模型参考价；面板概览页新增「本月」用量与告警横幅、模型页新增预算配置卡，补齐 `test/budget.test.js`。
- **新：原版琳人设重构与 `extensions/rim-tavern`（v0.1.0）独立扩展**（`8dc9773`）：基于《Trickcal Revive》Pre-Chaos 原版琳原典考据与跨学科建模重塑 `personas/rim.md`（锚定跨次元连线定位、不称现实用户“教主”、2B 口径 AI 边界与反模板语感）；新增零内核侵入扩展 `extensions/rim-tavern/`，提供按需世界书（`LB-01`～`LB-10` + 混沌/教主边界守卫）、私聊/群聊 Scene Masks、默认关闭且出站 `<=15` 字硬守卫的中文括号微动作开关，以及三层 55 条精选中文冷笑话灵感脑（支持两段式钓鱼抖包袱、心情联动与 `rim_save_joke` 小本本）。设计细节与 Step 4 回归待办见 `docs/fork/RIM-TAVERN-DESIGN.md`。
- **改：琳人格语感与私聊节奏去 AI 味、记忆召回降噪**（`f7ab1e8`）：重塑 `personas/rim.md`（补充日常对话语感示例、打破固定两段体与养生叮嘱腔），收敛 `src/persona/personas.js` 私聊节奏提示以尊重当前人格；修复 `src/features/memory.js` 与 `src/modules/memory/index.js`——将 `source === 'diary'` 移出 `isPersonalMemory` 并在普通闲聊中对空间日记适度降权（`0.7×`），新增 `stripSystemRecallQuery()` 剥离 `【系统提醒…】` 前缀避免主动回合误召回提醒类记忆，补齐 `test/memory-humanize.test.js`。
- **修：部署脚本豁免运行时自动调优的 `cordis.patch.yml`**：`scripts/lib/deploy.mjs` 在检查远端脏工作区时忽略由 `compaction-tune.js` 运行时改写的 `cordis.patch.yml`，避免在面板/配置调整会话压缩阈值后阻塞 `npm run deploy`。
- **新：`mobile-console` 独立扩展（v1.0.0）与 `oas-notify` 反向挂载（v0.3.0）**：将原核内 `src/open-app/`、`api.openRoute` 及 `bridge.js`/`stickers`/`imagegen`/`memory`/`qzone-social` 中的手机 App 耦合全部迁出为独立扩展 `extensions/mobile-console`（统一前缀 `/aurabot/api/ext/mobile-console/*`），支持独立 Bearer 密钥、`trustedProxy` 反代限流、双宿主兼容与扩展反向挂载；7 个内核文件还原至与上游一致。
- **收口：`oas-notify` 模块化与社区规范对齐（v0.2.0）**：拆出 `lib/store.mjs`（原子落盘）与 `lib/handlers.mjs`，核心服务实现零 `api` / `api.core` 耦合；补齐 `module.json`、`LICENSE`、`scripts/install.mjs` 与分层测试，明确原版 `noMemory` 降级兼容。
- **收口：`weather`（v1.1.0）、`douyin-save`（v1.0.0）、`bili-gzr`（v2.0.0）**：三个扩展先后完成零 `__lib` 依赖、独立配置与数据目录、分层离线测试及社区规范文档对齐，并清理旧 `extensions/bili-observer/` 与 `src/bili/` 遗留。
- **新：信息投放群（`feed`，只发不聊）**：在「聊天 → 群聊 → 信息投放群」单独指定内容搬运群（`feed { enabled, groupId }`），由 `hub.feedChatId()` 统一解析，与聊天白名单解耦。
- **改：本机判定认本机网卡地址**：`requestIsLocal` / Host 允许名单 / Origin 同源额外识别本机网卡 IP（10 秒缓存），使用 `dsh web --host <本机IP>` 本机打开面板时不再误判远端 403。
- **修：模块接口默认只许本机**：模块注册的根路径接口未声明 `access: 'open'` 一律走管理面三道闸（`pet` 除外，按模块文档与凭据校验保留）。
- **归档：手机 App 开放接口底座（`src/open-app/`）**：原 `/aurabot/api/open/app/*` 已由 `extensions/mobile-console` 彻底取代并清理出内核。
- **新：私聊收尾 / 等待（`wrapUp`）**：`src/chat/wrap-up.js` 实现 `<wait>` / `<close>` 状态机、问句/求助保护、主动静音与重启恢复。
- **新：内容寻址长期归档 & 一次性启动快照**：`src/core/archive.js` 与 `src/core/backup.js`（`snapshot:*` / `backup-local` / `sync-ext` 脚本工具链）。
- **修：IPv6 fake-ip SSRF 放行 & 测试沙盒防污染**：`src/core/net.js` 放行 mihomo 默认 `fdfe:dcba:9876::/64`（排除 `::0/126` 网关）；`src/core/store.js` 与 `src/chat/hub.js` 在 `NODE_TEST_CONTEXT` 下拦截意外写入真实数据目录。
- **修：核心质量与钩子防护**：`src/core/modules.js` 修复用户模块停用后无法重新启用、async `context` 返回 `[object Promise]` 防护、支持 `message` 钩子 `{ handled: true, noMemory: true }`；`src/core/llm.js` 透传 `AbortSignal` / `deadline`。
