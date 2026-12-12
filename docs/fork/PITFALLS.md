# Fork 排坑记录

> 说明：上游根目录 `docs/pitfalls.md` 保持与上游同步；本文件记录本 fork 排查并修复的问题备忘。

---

## 2026-11-19 单字模块命令吃掉了内置命令（`/记 买菜` 抢 `/记住我不吃香菜`）

- **现象**：装了 `little-notes`（命令 `记`）之后，`/记住我不吃香菜` 被当成模块命令 `记` + 参数 `住我不吃香菜`，内置 `remember` 再也调不到。`/身体测试 经期1` 这类则相反——内置 `身体` 抢了模块的长命令。
- **原因**：`parseCommand` 的中文前缀匹配按「先模块后内置、先到先得」的顺序取第一个命中，没有比较前缀长度。单字模块命令必然吃掉所有以该字开头的内置命令；反过来内置的短命令也会截断模块的长命令。
- **解决**：前缀阶段把模块与内置**放在一起比**，按最长匹配取胜；等长时模块优先（模块是用户显式装的，更可能想用它）。精确命中仍走原来的优先级（保留命令 → 模块 → 内置），所以 `/记`（精确）和 `/记 买菜`（前缀）都对。改动在 `src/chat/commands.js` 的 `parseCommand`，回归用例在 `test/commands.test.js`。
- **涉及文件/命令**：`src/chat/commands.js`、`test/commands.test.js`、`src/modules/API.md`（`api.command` 最长匹配说明）。

## 2026-11-19 用户模块关掉再打开不会重启（`running` 一直是空）

- **现象**：面板里把 `weather` 或 `livin` 的开关关掉再打开，`GET /aurabot/api/modules` 里 `enabled: true` 但 `running: ''`，模块的命令/工具/路由全部消失；改一下模块文件的 mtime 或调 `/modules/reload` 才会起来。
- **原因**：`src/core/modules.js` 的 `syncPass()` 里「上次加载失败、文件也没改就别每 3 秒重试」的判断写成了 `if (!changed && (!rec || rec.fallback)) continue`。`stop()` 会把实例从 `live` 里摘掉但不清理 `userSeen`，于是模块被关掉后 `rec` 为 `null`、`changed` 为 `false`，这一条把「重新打开」和「上次加载失败」一起跳过了，永远起不来。
- **解决**：判据只能用错误表，不能看 `rec` 在不在——改成 `if (!changed && errors.get(id)?.source === 'user') continue`。失败路径确实会 `errors.set({source:'user'})` + `userSeen.set`，语义不变。回归用例 `test/modules.test.js`「面板里关掉自己写的模块再打开：能重新起来（不要求改文件）」。
- **涉及文件/命令**：`src/core/modules.js`（`syncPass`）、`test/modules.test.js`；触发命令 `POST /aurabot/api/save {"modules":{"<id>":{"enabled":true}}}`。

## 2026-12-05 SSRF 把 mihomo IPv6 fake-ip 的占位地址当内网，QQ 图片 / B 站抽帧全挂

- **现象**：12-01 19:36 起所有走 `core/net.js` 的下载报 `不允许访问内网地址`：B 站抽帧退回文字（每天 87~104 次）、QQ 图片静默失败、表情收录失败。日志在 `~/.dsh/plugins-data/aurabot/logs/`。
- **原因**：FlClash 打开了 IPv6 fake-ip（`dns.ipv6: true` + `fake-ip-range6: fdfe:dcba:9876::/64`），域名解析多出一条 ULA 占位地址；`isPrivateIpv6` 把 ULA `fc00::/7` 判为内网，strict 模式一个中招就全拒。上游只白名单了 v4 的 `198.18.0.0/15`（`397c1eee`），IPv6 默认段没覆盖。
- **解决**：`src/core/net.js` 把 mihomo 默认 IPv6 fake-ip 段 `fdfe:dcba:9876::/64` 当占位地址放行，排除网关 `::0/126`（池子从网关+3 开始分配，字面网关地址仍按内网拦）；`test/security.test.js` 补回归；面板「严格」文案同步。自定义 `fake-ip-range6` 不覆盖，需切「宽松」或同步改这里。
- **涉及文件/命令**：`src/core/net.js`、`test/security.test.js`、`client/client.js`；`node --test test/security.test.js`。

## 2026-12-05 模块 context 钩子写成 async，宿主同步消费导致 `[object Promise]` 进系统提示词

- **现象**：love-mode（社区模块 v1.5.0）装上后「军师链」日志看起来在跑，但真实会话里 `[object Promise]` 从 11-24 起累计 403 处，love-mode 的注入标记 0 处；每轮还重复调用模型、超时、白花钱。
- **原因**：`api.context` 契约是同步的（`hub.js` 和 `modules.js` 的 `contextFor` 都直接 `fn(args)` 不 await；DSH `PromptContext.text` 也是同步）。love-mode 写成 `api.context(async ...)`，整个函数返回 Promise，`String(Promise)` 变成 `[object Promise]`；连同步能拼的 base 也一起丢了。
- **解决**：宿主 `contextFor` 检测 Promise 返回值，跳过并 warn 一次（按模块 id 去重），`API.md`/`aurabot.d.ts` 写明必须同步。回归用例 `test/module-lifecycle.test.js`。
- **涉及文件/命令**：`src/core/modules.js`、`src/modules/API.md`、`src/modules/aurabot.d.ts`、`test/module-lifecycle.test.js`；`node --test test/module-lifecycle.test.js`。
