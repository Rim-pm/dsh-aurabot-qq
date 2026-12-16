# Aurabot · 手机控制台扩展（`mobile-console`）

面向手机 App 与远端客户端的统一开放接口网关，独立于 Aurabot 内核运行，同时兼容本 fork 与原版上游 Aurabot。

## 特性

- **统一路径前缀**：所有接口均挂载在 `/aurabot/api/ext/mobile-console/*`，与宿主管理面隔离。
- **双模式 Bearer 鉴权**：留空默认复用宿主「扩展 → 联动」的 `bridge` Bearer 密钥；也可在扩展设置中填写独立 `token` 脱离联动开关单独鉴权。
- **反代感知限流**：开启 `security.trustedProxy` 时自动从 `X-Forwarded-For` 解析真实客户端 IP 进行滑窗限流，适配 Nginx / Caddy / Tunnel 部署。
- **表情包内容哈希乐观锁 + 透明缩略图**：缩略图优先用 `sharp`（WebP），兜底用 `ffmpeg`（WebP/PNG），缓存在扩展自有数据目录 `thumbs/`，支持 `ETag` 与 `304`。
- **扩展反转挂载协议**：通过 `api.use('mobile-console').registerNamespace(ns, defs, meta)` 允许其他扩展（如 `oas-notify`、`muse-notify`）动态挂载手机端接口，并在停用时自动回退休眠兜底。
- **组网拓扑透明代理（可选）**：在扩展设置填写本机回环 `tsTopoUrl`（仅允许 `127.0.0.1` / `localhost` / `::1` 防 SSRF）后，自动透传拓扑查询、按需测速与设备别名写入，并按客户端 IP 做 2 秒缓震。

## 安装

```bash
node extensions/mobile-console/scripts/install.mjs
```

安装后可在面板「模块 → 手机控制台」查看接入前缀、鉴权模式、已挂载命名空间，或设置独立密钥。

## 接口清单（前缀 `/aurabot/api/ext/mobile-console`）

- **基础**：`GET /info`、`POST /send`
- **总览与系统**：`GET /overview`、`GET /self`、`GET /memory`、`GET /expression`、`GET /platforms`、`GET /system`、`GET /logs`、`POST /persona/use`
- **备份管理与受控下载**：`GET /backups`、`POST /backup/create`、`POST /backup/push`、`GET /backup/remote/list`、`GET /backup/download`（默认关闭，需在扩展设置开启 `allowBackupDownload`）
- **表情包**：`GET /stickers`、`GET /sticker/image`、`GET /sticker/thumb`、`POST /sticker/rename`、`POST /sticker/delete`、`POST /sticker/delete-batch`、`POST /sticker/upload`
- **画廊与生图**：`GET /gallery`、`GET /gallery/image`、`POST /image/draw`
- **记忆**：`GET /memories`、`GET /memory/graph-state`、`GET /persona/overview`
- **小本本**：`GET /little-notes/overview`、`GET /little-notes/notes`、`POST /little-notes/add`、`POST /little-notes/delete`、`POST /little-notes/restore`、`POST /little-notes/pin`、`POST /little-notes/lock`
- **OAS 联动（由 `oas-notify` 挂载，停用时返回休眠默认态）**：`GET /oas/overview`、`GET /oas/status`、`GET /oas/alerts`、`GET /oas/stats`、`POST /oas/settings`、`POST /oas/mute`、`POST /oas/unmute`、`GET /oas/control/catalog`、`POST /oas/control`、`GET /oas/actions`
- **组网拓扑透明代理（可选，需配置本机回环 `tsTopoUrl`）**：`GET /network/topology`、`POST /network/ping`、`POST /network/alias`
- **消耗统计与预算护栏**：`GET /usage`、`GET /budget`、`POST /budget/patch`
- **模型选择与整套方案**：`GET /models/overview`、`POST /models/slot`、`POST /models/overrides`、`POST /models/presets/save`、`POST /models/presets/apply`、`POST /models/presets/restore`、`POST /models/presets/delete`、`POST /models/ping`
- **Magpie 额度与模型开关（默认指向回环 `127.0.0.1:3425`）**：`GET /magpie/overview`、`GET /magpie/history`、`POST /magpie/quota/refresh`、`POST /magpie/model/toggle`
- **Muse 提醒（由 `muse-notify` 挂载，停用时返回休眠默认态）**：`GET /muse-notify/overview`、`GET /muse-notify/reminders`、`POST /muse-notify/control`

## 测试

```bash
npm test
```
