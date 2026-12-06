# OAS 联动

Aurabot 用户扩展。接住 [OnmyojiAutoScript](https://github.com/runhey/OnmyojiAutoScript) 的通知，私聊转给主人；支持 `/oas status` 查实例状态、`/oas errors` 看最近告警、`/oas mute` 静音误报。

**记忆边界**：OAS 的报错、堆栈、路径不会写进聊天流水，也不会进记忆库。告警走 `sendText()`（只发送），自然语言查询返回 `{ handled: true, noMemory: true }`，宿主跳过 `logIncoming()`。

## 能做什么

- **收通知**：OAS 的 `custom` provider POST 到本扩展的 `/aurabot/api/ext/oas-notify/notify`，按实例/任务/错误类型私聊转给主人。
- **降噪**：同一 `eventId`/签名在去重窗口内只提醒一次；重复到阈值额外升级一次；可合并多条；warning/info 可设静默时段。
- **黑名单**：`/oas mute last` 忽略完全相同的签名，`/oas mute last all` 忽略该实例同类告警；不过期。
- **只读状态**：`/oas status` 走 OAS 的 `GET /home/status`；`/oas errors [--all]` 看本地告警记录。
- **人设转述**（可选）：默认直发原文；打开后人设转述，模型失败自动回退原文。

## 安装

从仓库：

```powershell
cd extensions\oas-notify
node scripts\install.mjs
```

或者装好后用仓库脚本同步（改过仓库代码后必须跑）：

```powershell
npm run sync-ext -- oas-notify
```

Aurabot 会在几秒内自动加载，不用重启。

## 配置 OAS 侧

在要监控的 OAS 实例里：

1. 打开该实例的异常通知：`script.error.notify_enable: true`。
2. `notify_config` 选 `custom` provider，URL 指向 RimBot 的本机接口：

   ```
   http://127.0.0.1:<RimBot 面板端口>/aurabot/api/ext/oas-notify/notify
   ```

   方法 `POST`，内容类型 `application/json`。OAS 会把 `title/content/instance/task/kind/eventId/at` 放进 custom 的扁平 `data`。
3. OAS 默认只监听 `127.0.0.1`（端口以 `config/deploy.yaml` 的 `WebuiPort` 为准，本机常见 `22288`）。RimBot 也建议和 OAS 同机部署。

> 如果 OAS 在另一台机器：RimBot 的模块路由默认只允许本机访问，需要在面板打开远端访问并自己在反向代理层加认证。不推荐把控制/通知接口直接暴露到公网。

## 设置

面板里会多一个「OAS 联动」页：

| 设置 | 默认 | 说明 |
|---|---|---|
| OAS 地址 | 空 | 留空读 `oasDir/config/deploy.yaml`，再没有就用 `http://127.0.0.1:22288` |
| OAS 项目目录 | 空 | 填了就自动读 `WebuiHost` / `WebuiPort` |
| 通知发给谁 | 空 | 留空发主人私聊；可填 `private:QQ` / `group:群号` |
| 通知口吻 | 直发原文 | 「人设转述」会多等模型几秒，失败回退原文 |
| 只接收这些实例 | 空 | 一行一个；留空接收全部 |
| 去重窗口 | 120 秒 | 同一签名在这个时间内重复就跳过 |
| 合并窗口 | 0 | 大于 0 时窗口内多条合成一条发 |
| 重复几次升级 | 3 | 去重窗口内重复到这个次数，额外提醒一次 |
| 静默时段 | 空 | 只压 warning/info；fatal/error 不受影响 |

## 命令

仅主人可用：

```
/oas status                 看 OAS 实例状态
/oas errors [--all]         看最近告警（默认只看 fatal/error）
/oas mute last|#编号 [all]   静音这条（all = 该实例同类）
/oas unmute last|#编号       取消静音
/oas blacklist              看黑名单
```

主人私聊里也可以直接说「OAS 现在什么状态」「OAS 最近报错」，扩展会接管并回复，但这条不会写进聊天流水。

## 测试

```powershell
cd extensions\oas-notify
npm test
```

测试不联网、不发 QQ：覆盖载荷归一化、kind 推断、去重/升级、黑名单 exact/all、状态/告警格式化、webhook 发送、自然语言 noMemory。

## 文件

| 文件 | 作用 |
|---|---|
| `index.mjs` | 模块本体：webhook、去重、黑名单、命令、状态查询 |
| `panel.js` | 面板：状态、最近告警、黑名单、测试发送 |
| `scripts/install.mjs` | 安装到 Aurabot 用户模块目录 |
| `index.test.mjs` | 离线测试 |
