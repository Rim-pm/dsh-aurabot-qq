# Fork 变更记录

> 说明：上游根目录 `CHANGELOG.md` 保持与上游同步；本文件专门记录本 fork 相对上游的独有演进与修复。

---

## Fork 近期变更

- **收口：`oas-notify` 模块化与社区规范对齐（v0.2.0）**：拆出 `lib/store.mjs`（原子落盘）与 `lib/handlers.mjs`，核心服务实现零 `api` / `api.core` 耦合；补齐 `module.json`、`LICENSE`、`scripts/install.mjs` 与分层测试，明确原版 `noMemory` / `api.openRoute` 降级兼容。
- **收口：`weather`（v1.1.0）、`douyin-save`（v1.0.0）、`bili-gzr`（v2.0.0）**：三个扩展先后完成零 `__lib` 依赖、独立配置与数据目录、分层离线测试及社区规范文档对齐，并清理旧 `extensions/bili-observer/` 与 `src/bili/` 遗留。
- **新：信息投放群（`feed`，只发不聊）**：在「聊天 → 群聊 → 信息投放群」单独指定内容搬运群（`feed { enabled, groupId }`），由 `hub.feedChatId()` 统一解析，与聊天白名单解耦。
- **改：本机判定认本机网卡地址**：`requestIsLocal` / Host 允许名单 / Origin 同源额外识别本机网卡 IP（10 秒缓存），使用 `dsh web --host <本机IP>` 本机打开面板时不再误判远端 403。
- **修：模块接口默认只许本机**：模块注册的根路径接口未声明 `access: 'open'` 一律走管理面三道闸（`pet` 除外，按模块文档与凭据校验保留）。
- **新：手机 App 开放接口底座（`src/open-app/`）**：统一承载 `/aurabot/api/open/app/*` Bearer 鉴权、滑窗限流、`api.openRoute` 命名空间隔离与 `moduleOff` 降级兜底。
- **新：私聊收尾 / 等待（`wrapUp`）**：`src/chat/wrap-up.js` 实现 `<wait>` / `<close>` 状态机、问句/求助保护、主动静音与重启恢复。
- **新：内容寻址长期归档 & 一次性启动快照**：`src/core/archive.js` 与 `src/core/backup.js`（`snapshot:*` / `backup-local` / `sync-ext` 脚本工具链）。
- **修：IPv6 fake-ip SSRF 放行 & 测试沙盒防污染**：`src/core/net.js` 放行 mihomo 默认 `fdfe:dcba:9876::/64`（排除 `::0/126` 网关）；`src/core/store.js` 与 `src/chat/hub.js` 在 `NODE_TEST_CONTEXT` 下拦截意外写入真实数据目录。
- **修：核心质量与钩子防护**：`src/core/modules.js` 修复用户模块停用后无法重新启用、async `context` 返回 `[object Promise]` 防护、支持 `message` 钩子 `{ handled: true, noMemory: true }`；`src/core/llm.js` 透传 `AbortSignal` / `deadline`。
