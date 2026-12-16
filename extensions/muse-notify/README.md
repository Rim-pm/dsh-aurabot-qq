# Muse 提醒（`muse-notify`）

Aurabot 社区化扩展：通过本机回环服务 `http://127.0.0.1:18447` 实时消费来自 `muse-notify` 的游戏打卡与定时子任务提醒，默认以**琳口吻**私聊推送给主人，并支持自然语言与 `/提醒` 命令控制。

## 核心特性

1. **SSE 实时消费 + 兜底轮询**
   - 长连接监听 `GET /v1/events/stream`（首次建连自动补发未过期 `pending` 提醒，断线指数退避重连并附带 `Last-Event-ID`）。
   - 配合低频 `GET /v1/reminders/pending` 兜底轮询与 `inFlight` 并发锁，保证不漏发、不重复。
2. **严格投递与 Ack 门控**
   - 默认通过 `api.ask` 用琳人设自然转述（5 秒超时自动回退结构化直发原文）。
   - 默认携带 `{ proactive: true, proactiveCause: 'muse-notify' }` 记入当天聊天流水，方便她后续自然接话（可在面板关闭）。
   - 仅当总开关开启、非试运行、OneBot 网关已连接且 `sendText` 返回有效送达结果时，才调用 `POST /v1/reminders/:id/ack`。
3. **自然语言控制 + `/提醒` 命令**
   - 仅主人私聊注入同步上下文 `api.context` 与控制工具 `muse_notify_control` / `muse_notify_status`（工具执行层复核 `turnSendersAllOwner`）。
   - 单游戏控制（如“阴阳师今天不提醒了”）自动走 `POST /v1/control` + `scope: "game:阴阳师"`，不会误伤同批次其他游戏。
   - `complete` 动作仅停止本周期提醒，**不会回写 Muse 空间**，工具返回中会提示主人注意自行更新打卡记录。
   - 确定性命令兜底：
     - `/提醒` / `/提醒 状态`
     - `/提醒 推迟 <分钟|HH:MM> [游戏名|all]`
     - `/提醒 静音 [游戏名|all]`
     - `/提醒 完成 [游戏名|all]`
     - `/提醒 恢复 [游戏名|all]`

## 安全边界

- `baseUrl` 仅允许本机回环地址（`127.0.0.1`、`localhost`、`::1`），禁止跨机配置与公网请求。
- 面板接口（`/status`、`/reminders`、`/control`、`/poll`、`/preview`）全部保持默认本机管理面权限，不开放 `access: 'open'`。
- 可选通过 `mobile-console` 反向挂载手机控制台接口（`/aurabot/api/ext/mobile-console/muse-notify/overview`、`/reminders`、`/control`），并在 `GET /overview` 附带脱敏轻量摘要；`POST /poll`、`GET /preview`、`POST /ack` 不向手机端开放。

## 安装与开发测试

```powershell
# 首次安装到本机 ~/.dsh/plugins-data/aurabot/modules/muse-notify
node extensions/muse-notify/scripts/install.mjs

# 仓库改后同步副本
npm run sync-ext -- muse-notify

# 运行扩展单测
node --test "extensions/muse-notify/index.test.mjs" "extensions/muse-notify/test/*.test.mjs"
```
