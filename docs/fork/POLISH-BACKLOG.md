# 后续优化与社区化待办清单

> 说明：承接已完成的三阶段架构收口（见 [REFACTOR-BACKLOG.md](REFACTOR-BACKLOG.md)）；**模块解耦阶段已正式收官**（6 个独立扩展全部就位，核内 5 组常驻补丁台账见 [FORK-DESIGN.md](FORK-DESIGN.md) §六）。本清单仅作社区发布与可选差量参考归档。

---

## 一、扩展独立化与社区市场发布（逐个推进）

### 1. `extensions/douyin-save`（已完成 v1.0 重构 · 暂不对外发布）

- **现状**：已完成去 `dtk` 纯 JS 抖音/B 站解析、BGM 提取、富元数据/封面、B 站多 P 与码率自适应、`video-understand` 软依赖桥接、本地历史与自检面板，以及国内 `line=1` 备选线路、15 秒断流切线与群聊引用取链优化；已按 `MODULE_SPEC.md` 规范补齐 `module.json`、`LICENSE`、`README.md` 与独立离线测试。暂不发布社区市场，作为规范自包含模块在 fork 内维护。施工方案归档见 [DOUYIN-SAVE-V1-PLAN.md](archive/DOUYIN-SAVE-V1-PLAN.md)。

### 2. `extensions/weather`

- **现状**：100% 纯上游标准 API，无 fork 私有依赖，最接近直接发布。
- **待优化方向**：
  - 补齐社区市场 `module.json` 与能力声明。
  - 打磨错误提示与边界校验，核对发布前默认配置与 README 说明。

### 3. `extensions/oas-notify`（已升级 v0.3.0 · 反向挂载 `mobile-console`）

- **现状**：已完成薄入口 + `lib/store.mjs` / `lib/handlers.mjs` 分层收口，核心领域模块实现零 `api` / `api.core` 耦合；v0.3.0 已去掉对内核 `api.openRoute` 与 `openNamespace` 的依赖，改为通过 `api.use('mobile-console').registerNamespace('oas', ...)` 反向挂载并支持乱序启动与停用清理。
- **后续可选方向**：
  - 推动 `noMemory` 透传进入上游（见 §三.3），进一步消除 fork 与上游的记忆防火墙差异。

### 5. `extensions/mobile-console`（已完成 v1.0.0 彻底解耦）

- **现状**：已将全部 41 条手机控制台开放接口从 `src/open-app/` 及内置模块（`stickers` / `imagegen` / `memory` / `qzone-social` / `bridge.js` / `img.js`）完整剥离至独立扩展 `extensions/mobile-console`，支持双模式 Bearer 鉴权、`trustedProxy` 反代限流、双宿主兼容与 `registerNamespace` 反向挂载；上述内核开放路由文件已还原至与上游一致（`src/features/memory.js` 仅保留 2 行 `region: regionOf(m)` 复用星图分区规则）。详情见 [MOBILE-CONSOLE-ARCHITECTURE.md](MOBILE-CONSOLE-ARCHITECTURE.md)。

### 6. `extensions/archive`（已完成 v1.0.0 彻底解耦）

- **现状**：已将 `src/core/archive.js` 与主面板长期归档卡片完整剥离至独立扩展 `extensions/archive`，内置纯 JS 标准 ZIP 写入器与目录扫描器，新增 GFS（日/周/月）快照淘汰与自动 GC、可配外部目录、按历史日期导出，以及面向小磁盘服务器的 `serverOnly` Bearer Pull 同步协议与家用电脑 `scripts/pull.mjs`；`src/core/archive.js` 已删除，`src/host.js`、`src/core/config.js`、`client/client.js` 归档差量已清零。

### 4. `extensions/bili-observer` → `extensions/bili-gzr`（已完成 v2.0.0 重构）

- **现状**：已完成更名并彻底解耦为 `extensions/bili-gzr`（v2.0.0），实现零宿主内部库引用、零 fork 私有依赖、独立 `api.settings()` / `api.dataDir()`（带首次启动只读无损迁移）、纯粹观察者内核与独立离线测试，并已清理旧 `extensions/bili-observer/` 与 `test/helpers/bili-lib.js`。施工方案归档见 [BILI-GZR-V2-PLAN.md](archive/BILI-GZR-V2-PLAN.md)。

---

## 二、仓库规范化小收尾（已完成）

1. **收敛 `src/features/little-notes-open.js` 与 `src/open-app/`** ✅
   - 已先收拢至 `src/open-app/`，随后在 `feat/mobile-console-ext` 中连同 `src/open-app/` 一并迁出至独立扩展 `extensions/mobile-console`，内核零保留。
2. **收窄上游根目录文档改动面** ✅
   - 已将相对上游的定制说明、变更记录与排坑笔记迁出至 [FORK-DESIGN.md](FORK-DESIGN.md)、[CHANGELOG.md](CHANGELOG.md)、[PITFALLS.md](PITFALLS.md)，并将根目录 `README.md`、`README_EN.md`、`CHANGELOG.md` 与 `docs/` 根目录上游文档恢复与 `upstream/main` 一致。
3. **清理 `src/` 中遗留的旧 `bili-observer` 耦合** ✅
   - 已将 `src/core/config.js` 的 `bili` 配置段与 `src/autotelic/takeover.js` 对齐上游，移除孤立的 `src/core/examples.js`，并清理 `src/modules/diary/sources.js` 的旧 `bili-observer` 回退；`profilePerms` 保持移除 B 站写权限、`feed` / `wrapUp` / `backup.archive` 保留在核内。

---

## 三、可抽离反哺上游的通用修复与增强（逐步消减 fork 差量）

以下改动通用性强、侵入面小，后续可按单主题抽成独立 PR 反哺上游，减少长期维护差量：

1. **远端管理面路由安全加固**（`src/host.js`）：管理面路由默认加闸与双栈 IPv4-mapped IPv6 归一化。
2. **模块热重载与异步钩子防护**（`src/core/modules.js`）：修复停用模块重新启用的加载 bug（`errors.get(id)` 判据），以及拦截 async `context` 钩子返回 `[object Promise]`。
3. **消息钩子 `noMemory` 防火墙**（`src/core/modules.js` + `src/chat/hub.js`）：`claim()` 支持返回 `{ handled: true, noMemory: true }` 跳过聊天流水。
4. **LLM 调用控制增强**（`src/core/llm.js`）：透传 `AbortSignal` / `deadline` 与 `max-tokens` 预算放宽。
5. **SnowLuma 退出状态区分**（`src/snowluma/manager.js`）：区分主动 `stop()` 与异常退出，减少误报。
6. **IPv6 fake-ip SSRF 放行**（`src/core/net.js`）：SSRF 白名单放行 mihomo IPv6 fake-ip 段 `fdfe:dcba:9876::/64`。
7. **测试沙盒防污染兜底**（`src/core/store.js`）：`NODE_TEST_CONTEXT` 下拦截意外写回真实数据目录。
8. **记忆召回信噪比修复**（`src/features/memory.js` + `src/modules/memory/index.js`）：`isPersonalMemory` 排除 `diary` 并在普通闲聊中降权空间日记，`stripSystemRecallQuery()` 剥离系统提醒前缀避免触发“提醒”误召回。
9. **长期能力评估**：
   - `src/chat/wrap-up.js`（私聊 `<wait>` / `<close>` 收尾机制）
   - 运维工具脚本（`scripts/backup-local.js`）

---

## 四、琳人感与对话质感后续精调方向（参考酒馆 / SillyTavern 实践）

1. **用原作语料升级行为锚点与 Few-shot** ✅（`8dc9773` 已落地）
   - 已基于原典考据与跨学科建模重写 `personas/rim.md`，并通过独立扩展 `extensions/rim-tavern/` 落地按需世界书（`LB-01`～`10`）、私聊/群聊面具、动态短微动作开关与 55 条三层中文冷笑话系统；
   - 后续 Step 4 盲审、市场模块（`livin` / `meme-wiki` / `little-notes`）磨合观察与可选增强清单已归档至 [RIM-TAVERN-DESIGN.md](RIM-TAVERN-DESIGN.md)。
2. **私聊模型与思考档位实测对比**：评估 `chatModels.privateDefault` 当前 `deepseek-v4.1-flash (medium)` 与 `low` 或文风更松弛的模型（如 `Doubao-Seed-2.1-Pro` / `glm-5.3`）的实际体感与延迟。
3. **动态情绪与末尾锚点适配**：按需将 `src/features/mood.js` 中偏向活泼外放的 `MOOD_STYLE` 适配为贴合琳的克制语感，并在动态上下文末尾（Depth 0 位置）补充轻量的语气锚点，防止多轮天气/备忘录注入冲淡人设。
