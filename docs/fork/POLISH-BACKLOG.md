# 后续优化与社区化待办清单

> 说明：承接已完成的三阶段架构收口（见 [REFACTOR-BACKLOG.md](REFACTOR-BACKLOG.md)）；本清单专门记录「面向社区可复用性、代码打磨、减少上游差量」的后续逐项优化台账。

---

## 一、扩展独立化与社区市场发布（逐个推进）

### 1. `extensions/douyin-save`（当前第一优先级）

- **现状**：仅依赖上游标准模块 API，但重度绑定本机 Windows/WSL 下的 `DouYinDownload`（`dtk`）6 容器 MCP 后端，且缺少社区市场 `module.json`。
- **待优化方向**：
  - **抽离解析后端**：评估内置零依赖轻量直连解析 vs 可插拔后端（把 `dtk` MCP 降级为可选高级后端），做到默认安装即可用。
  - **消除 Windows/WSL 硬编码**：清理 `LOCALAPPDATA/DouYinDownload/dtk.exe`、`dtk where` 盘符正则、账号文件默认路径与 WSL 提示文案。
  - **精简与重组设置项**：对 19 个平铺配置项进行分组与精简，降低首次配置门槛。
  - **面板自检能力**：在 `panel.js` 增加服务连通性、API Key 有效性、ffmpeg 可用性与当前解析模式的自检面板。
  - **文档与规范补齐**：修复失效的 `../../README.md` 链接；按 `dsh-aurabot-qq-mods` 规范补齐 `module.json`（含 `id`、`version`、`api`、`minPluginVersion`、`capabilities` 等）与能力声明。

### 2. `extensions/weather`

- **现状**：100% 纯上游标准 API，无 fork 私有依赖，最接近直接发布。
- **待优化方向**：
  - 补齐社区市场 `module.json` 与能力声明。
  - 打磨错误提示与边界校验，核对发布前默认配置与 README 说明。

### 3. `extensions/oas-notify`

- **现状**：主体使用标准 API 且对 `api.openRoute` 做了 `typeof` 防御；但原版缺失 `noMemory` 记忆防火墙与手机 App 接口，且文案残留 `RimBot` 字样。
- **待优化方向**：
  - 去除个人 fork 文案耦合（如 `RimBot` 字样）。
  - 明确声明在原版与本 fork 下的能力差异（或推动 `noMemory` 透传进入上游）。
  - 补齐社区市场 `module.json` 与能力声明。

### 4. `extensions/bili-observer`

- **现状**：通过 `globalThis.aurabot.lib` 强依赖 fork 独有的 `modules/video-understand/bili.js` 与 `core/examples.js`，且与原版内置 `bili` 模块存在路由/配置冲突。
- **待优化方向**：
  - 保持为本 fork 专属扩展定位；若未来需要外发给原版用户，需将私有依赖 vendor 进扩展自身，并明确说明如何关闭/替代内置 `bili`。

---

## 二、仓库规范化小收尾（降低上游合并冲突与残留债）

1. **收敛 `src/features/little-notes-open.js`**
   - 当前仍位于 `src/features/`，但仅由 `src/open-app/adapters/little-notes.js` 引入，后续可合入 `src/open-app/adapters/` 目录，减少对 `src/features/` 的侵入。
2. **收窄上游根目录文档改动面**
   - 审视 `README.md`、`README_EN.md`、`CHANGELOG.md`、`docs/DESIGN.md`、`docs/USER-MANUAL.md`、`docs/BILI-DANMAKU.md`、`docs/AUTOTELIC-TAKEOVER.md` 中相对上游的改动，能迁回 `docs/fork/` 的尽量迁出，减少合并上游时的文档冲突。
3. **检视 `src/core/config.js` 的个人偏好策略**
   - 梳理哪些是通用安全保护、哪些属于个人强约束（如 posture/observer 强关），避免无意耦合。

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
8. **长期能力评估**：
   - `src/chat/wrap-up.js`（私聊 `<wait>` / `<close>` 收尾机制）
   - `src/core/archive.js`（内容寻址去重长期归档）
   - 运维工具脚本（`scripts/snapshot-*`、`scripts/backup-local.js`）
