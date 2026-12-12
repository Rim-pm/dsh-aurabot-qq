# OAS 联动

Aurabot 用户扩展。接住 [OnmyojiAutoScript](https://github.com/runhey/OnmyojiAutoScript) 的通知，转给配置的聊天（默认主人私聊）；支持 `/oas status` 查实例状态、`/oas errors` 看最近告警、`/oas mute` 静音误报、`/oas start|stop|restart` 受控启停，以及状态变化主动告警。

## 宿主兼容性与能力差异

本扩展主要面向标准 Aurabot 模块 API 构建，同时针对本 fork 的增强能力做了优雅降级：

| 能力 | 原版 Aurabot | 本 fork | 说明 |
|---|---|---|---|
| Webhook 收通知、`/oas` 命令、状态观察、受控启停、面板 | ✅ 完整支持 | ✅ 完整支持 | 仅使用标准 `api.*` 与本地存储 |
| 告警发送与行为记忆 | ✅ 完整支持 | ✅ 完整支持 | 告警走 `sendText()`，不写聊天流水；`memory` 模块可选 |
| 自然语言查询 `noMemory` 防火墙 | ⚠️ 接管回复，但仍记入聊天流水 | ✅ 接管且跳过 `logIncoming()` | 原版把 `{ handled: true, noMemory: true }` 视为真值接管，不报错也不影响使用 |
| 手机 App 开放路由（`/ext/mobile-console/oas/*`） | ✅ 装有 `mobile-console` 时自动挂载 | ✅ 装有 `mobile-console` 时自动挂载 | 反向挂载到 `mobile-console` 扩展；未装该扩展时静默降级为纯 QQ/面板模式 |

## 隐私与记忆边界

- **网络访问范围**：本扩展仅访问用户配置的本机/内网 OAS 地址（`baseUrl` 或由 `oasDir/config/deploy.yaml` 解析出的地址，默认 `http://127.0.0.1:22288`），不访问任何第三方外网地址。
- **记忆边界**：OAS 的报错、堆栈、路径不会写进聊天流水，也不会进记忆库。告警走 `sendText()`（只发送），自然语言查询返回 `{ handled: true, noMemory: true }`。行为记忆（`off` / `daily` / `each`）只记模糊行为文本（如「帮主人启动了一个游戏脚本」），不记实例名和报错。
- **App 与审计脱敏**：`/ext/mobile-console/oas/*` 对 `target` 只返回脱敏后的 `kind` 与末四位标签（如 `群 6789`），绝不泄露完整 QQ 号或群号；控制审计仅保留参数摘要，自动剥离完整脚本路径与敏感键名。

## 能做什么

- **收通知**：OAS 的 `custom` provider POST 到本扩展的 `/aurabot/api/ext/oas-notify/notify`，按实例/任务/错误类型转给配置的聊天。
- **限定聊天**：通知、`/oas` 命令、自然语言查询共用一个「OAS 聊天」。填 `group:群号` 就只在这个群生效；填 `private:QQ` 或留空就只在主人私聊生效。
- **独立开关**：接收 OAS 通知、主动推送、QQ 交互、控制命令可以分别关；默认全开。
- **降噪**：同一 `eventId`/签名在去重窗口内只提醒一次；重复到阈值额外升级一次；可合并多条；warning/info 可设静默时段。
- **黑名单**：`/oas mute last` 忽略完全相同的签名，`/oas mute last all` 忽略该实例同类告警；不过期。
- **只读状态**：`/oas status` 走 OAS 的 `GET /home/status`；`/oas errors [--all]` 看本地告警记录；`/oas actions` 看最近控制。
- **主动观察**：定时轮询 `/home/status`，实例从运行中变成异常/未运行就告警到配置的聊天；恢复时也可以说一声。
- **收工提示**：本轮跑过任务的实例先后空闲时先记着，等最后一个也确认空闲、且下次执行都在将来（通常是明天）后，只推一条汇总；今天晚些还有排期的实例会等它跑完，没跑过也没排期的实例不参与，避免被闲置实例卡住。主动观察关着也会单独轮询，只判完成、不发异常告警。
- **受控执行**：`/oas start|stop|restart <实例...>` 调 `oasc`，先核对 `/config_list`，写 `actions.jsonl` 审计；可开二次确认（默认关）。
- **行为记忆**（可选）：`off` / `daily` / `each`，只记「帮主人启动/停止/重启了游戏脚本」，不写实例名和报错。
- **人设转述**（可选）：默认直发原文；打开后人设转述，模型失败自动回退原文。

## 安装

从仓库：

```powershell
cd extensions\oas-notify
npm run install:module
```

会把 `module.json`、`LICENSE`、`index.mjs`、`lib/`、`panel.js`、`README.md`、`package.json` 复制到
`%USERPROFILE%\.dsh\plugins-data\aurabot\modules\oas-notify\`，Aurabot 会在几秒内自动加载，不用重启。

或者装好后用仓库脚本同步（改过仓库代码后必须跑）：

```powershell
npm run sync-ext -- oas-notify
```

## 配置 OAS 侧

在要监控的 OAS 实例里：

1. 打开该实例的异常通知：`script.error.notify_enable: true`。
2. `notify_config` 选 `custom` provider，URL 指向 Aurabot 的本机接口：

   ```
   http://127.0.0.1:<Aurabot 面板端口>/aurabot/api/ext/oas-notify/notify
   ```

   方法 `POST`，内容类型 `application/json`。OAS 会把 `title/content/instance/task/kind/eventId/at` 放进 custom 的扁平 `data`。
3. OAS 默认只监听 `127.0.0.1`（端口以 `config/deploy.yaml` 的 `WebuiPort` 为准，本机常见 `22288`）。Aurabot 也建议和 OAS 同机部署。

> 如果 OAS 在另一台机器：Aurabot 的模块路由默认只允许本机访问，需要在面板打开远端访问并自己在反向代理层加认证。不推荐把控制/通知接口直接暴露到公网。

## 设置

面板里会多一个「OAS 联动」页：

| 设置 | 默认 | 说明 |
|---|---|---|
| OAS 地址 | 空 | 留空读 `oasDir/config/deploy.yaml`，再没有就用 `http://127.0.0.1:22288` |
| OAS 项目目录 | 空 | 填了就自动读 `WebuiHost` / `WebuiPort` |
| OAS 聊天（通知 + 命令） | 空 | 留空 = 主人私聊；可填 `private:QQ` / `group:群号`。通知只发这里，`/oas` 命令和自然语言也只在这个聊天里生效 |
| 主开关 | 正常 | `on` / `paused` / `off`。`paused` 仍写 `alerts.jsonl` 但不推 QQ；`off` 完全不处理也不记录。App 和面板共用 |
| 分流 | QQ 全部 | `qq` / `app` / `both` / `split`。App 永远能读到全部；`app` 不推 QQ，`split` 只推 fatal/error |
| 接收 OAS 通知 | 开 | 关掉后 webhook 仍返回成功，但不再记录或推送；主动观察不受影响 |
| 主动推送 | 开 | 关掉后告警、观察、测试都不发 QQ，只写 `alerts.jsonl`；查询回复不受影响 |
| QQ 交互 | 开 | 关掉后 `/oas` 命令和自然语言查询都不响应 |
| 控制命令 | 开 | 关掉后 `/oas start|stop|restart` 不执行；查询、黑名单和交互仍可用 |
| 通知口吻 | 直发原文 | 「人设转述」会多等模型几秒，失败回退原文 |
| 只接收这些实例 | 空 | 一行一个；留空接收全部 |
| 去重窗口 | 120 秒 | 同一签名在这个时间内重复就跳过 |
| 合并窗口 | 0 | 大于 0 时窗口内多条合成一条发 |
| 重复几次升级 | 3 | 去重窗口内重复到这个次数，额外提醒一次 |
| 静默时段 | 空 | 只压 warning/info；fatal/error 不受影响 |
| 主动观察间隔 | 60 秒 | 轮询 `/home/status`；0 = 关。连不上时自动指数退避，最长 6 小时一次，连上即恢复正常间隔 |
| 恢复运行时也说一声 | 开 | 异常/未运行恢复成运行中时发一条 info |
| 全部任务跑完说一声 | 开 | 本轮跑过任务的实例全部空闲、且下次执行都在将来（通常是明天）时只推一条汇总；今天晚些还有排期的会等它跑完；有实例异常结束就不报。主动观察关着也会单独轮询状态，约 60 秒一次 |
| 行为记忆 | 每日汇总 | `off` / `daily` / `each`；只记行为，不记实例名和报错 |
| 每日汇总时间 | 23:50 | 到点写一条当天汇总 |
| 控制前二次确认 | 关 | 开着时先回确认码，30 秒内 `/oas confirm <码>` 才执行 |
| oasc 脚本路径 | 自动 | 默认找 `<OAS 目录>/deploy/launcher/oasc.ps1`；找不到回退 PATH 的 `oasc` |
| 控制命令超时 | 60 秒 | 超时杀掉子进程并回报失败 |

## 命令

仅主人可用，且只在上面配置的「OAS 聊天」里生效：

```
/oas status                 看 OAS 实例状态
/oas errors [--all]         看最近告警（默认只看 fatal/error）
/oas actions                看最近控制记录
/oas start|stop|restart <实例...>  受控启停（先核对 /config_list）
/oas confirm <码>           开了二次确认时用
/oas mute last|#编号 [all]   静音这条（all = 该实例同类）
/oas unmute last|#编号       取消静音
/oas blacklist              看黑名单
```

控制类命令会写 `actions.jsonl`。QQ 侧仍只开放 `start/stop/restart`；完整目录（`stopall`、`disable/enable`、`solo-*`、`runtask`、`oas run`、后端启停）走 App 的 `/ext/mobile-console/oas/control`，由服务端做风险确认、限流和审计。

配置的聊天里也可以直接说「OAS 现在什么状态」「OAS 最近报错」，扩展会接管并回复，但这条不会写进聊天流水（本 fork 宿主的 `noMemory` 通道）。默认是主人私聊，填了 `group:群号` 就改到群里。

## App 接口（可选）

当宿主同时启用 `mobile-console` 扩展时，本扩展通过 `api.use('mobile-console').registerNamespace('oas', ...)` 在 `/aurabot/api/ext/mobile-console/oas/*` 挂载十条 Bearer 路由，数据来自本扩展写的 `alerts.jsonl` / `actions.jsonl` / `state.json`：

```
GET  /overview            首屏：开关、后端、实例、计数、seq、rev
GET  /status              实时实例状态透传（含实例策略过滤）
GET  /alerts              after 正序 / before 倒序 / gap / includeMuted
GET  /stats               days=7&detail=summary；runs.csv 优先
POST /settings            只写 mainMode / 四个开关 / routeMode，带 rev 乐观并发
POST /mute | /unmute      seq 静音、id 撤销
GET  /control/catalog     21 项动作目录（App 不硬编码）
POST /control             needConfirm + token + requestId 60 秒幂等
GET  /actions             控制审计，一行一个实例
```

告警始终先落盘再决定推不推：`paused` 也写，`off` 才完全不处理；`routeMode=app` 不推 QQ，`split` 只推 fatal/error。App 用 `seq` 游标增量拉取，不靠推送。

## 测试

```powershell
cd extensions\oas-notify
npm test
```

测试不联网、不发 QQ：覆盖载荷归一化、kind 推断、去重/升级、黑名单 exact/all、状态/告警格式化、webhook 发送、自然语言 noMemory、状态变化告警、控制白名单/审计、二次确认、行为记忆汇总、`mainMode`/`routeMode`、21 项控制目录、通用 `controlAction`、实例策略、`muteAlert/unmuteAlert`，以及原子存储、零 `api` 领域服务与原版宿主降级兼容测试。

## 文件

| 文件 | 作用 |
|---|---|
| `module.json` | 扩展元数据与能力声明 |
| `LICENSE` | MIT 开源协议 |
| `index.mjs` | 精简入口：模块清单、设置项与依赖注入装配 |
| `lib/constants.mjs` | 常量、控制动作目录 `CATALOG`、默认设置与面板表单字段 |
| `lib/utils.mjs` | 纯工具函数、原子 JSON/文本写入与 JSONL 读写 |
| `lib/format.mjs` | 状态、告警、控制审计格式化与命令解析（纯函数） |
| `lib/store.mjs` | 本地持久化存储：原子落盘、JSONL 滚动截断、黑名单与实例策略读取 |
| `lib/client.mjs` | OAS HTTP 只读客户端、`deploy.yaml` 探测与实例策略过滤 |
| `lib/alerts.mjs` | 载荷归一化、去重/升级、黑名单静音与推送分流 |
| `lib/watch.mjs` | 主动状态观察、指数退避与收工聚合提醒 |
| `lib/control.mjs` | `oasc`/`oas` 受控执行、二次确认与行为记忆汇总 |
| `lib/app-data.mjs` | App 视图数据归一化、游标分页与 `runs.csv` 统计 |
| `lib/app-routes.mjs` | 可选 `/ext/mobile-console/oas/*` 反向挂载 |
| `lib/handlers.mjs` | 宿主命令、消息钩子、面板路由与定时器适配 |
| `panel.js` | 面板：状态、最近告警、最近控制、黑名单、测试发送 |
| `scripts/install.mjs` | 安装到 Aurabot 用户模块目录 |
| `index.test.mjs` | 端到端装配与回归集成测试 |
| `test/*.test.mjs` | 存储层、领域服务层与原版宿主降级兼容分层单测 |
