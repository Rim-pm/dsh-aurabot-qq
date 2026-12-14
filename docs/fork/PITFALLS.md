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

## 2026-12-13 Windows 备份恢复到 Linux 时 `applyPendingRestore` 报 `EACCES`

- **现象**：把 Windows 导出的全量备份在 Linux 服务器执行 `stageRestore()` + `applyPendingRestore()` 时，`applyPendingRestore()` 抛出 `Error: EACCES: permission denied, mkdir '/home/<user>\Aurabot\qq-chats'`。
- **原因**：`src/core/backup.js` 的 `planSessionRestore()` 在映射跨机工作区路径时，把 `info.home`（如 `C:\Users\<user>`）替换成当前系统的 `homedir()`（`/home/<user>`），但没有把剩余子路径中的 Windows 反斜杠 `\` 转为 POSIX 斜杠 `/`，拼出了 `/home/<user>\Aurabot\qq-chats`，被 `mkdirSync` 当成在根目录 `/` 下新建目录而拒绝。
- **解决**：运维侧在运行 `applyPendingRestore()` 前先把暂存清单 `.restore-pending.json` 里的 `workspaceDir` 改为 POSIX 路径（如 `/home/<user>/Aurabot/qq-chats`）即可完成全部数据与会话恢复；源码层后续可单开 PR 统一做分隔符归一化。
- **涉及文件/命令**：`src/core/backup.js`（`planSessionRestore`）、数据目录 `.restore-pending.json`。

## 2026-12-13 Node 24 + npm 11 安装 DSH 跳过原生脚本且 `onnxruntime-node` 未落盘

- **现象**：① 在 Ubuntu 上先装 Node 22 后全局装 `@deepseek-ai/dsh@0.2.2-rc.5` 报 `EBADENGINE`（要求 `node >= 24.9.0`），且全局二进制不在 `/usr/local/bin`；② 升到 Node 24（自带 npm 11）后默认拦截 `install` / `postinstall` 脚本，导致 `node-pty` / `koffi` / `@deepseek-ai/dsh-subprocess-local` 的原生辅助程序未执行；③ 在仓库根目录跑 `npm install` 时 `optionalDependencies` 里的 `onnxruntime-node` 直接报 `up to date` 未写入 `node_modules`，Aurabot 启动退回关键词检索。
- **原因**：npm 11 收紧了生命周期脚本与项目内 `--allow-scripts` 限制（命令行传 `--allow-scripts` 在项目级安装会报 `EALLOWSCRIPTS`，须写入 `~/.npmrc`），且 Node 24 下全局包目录位于 `/usr/local/lib/nodejs/current/bin/`。
- **解决**：装 Node ≥ `24.9.0` 并把 `dsh` / `pnpm` / `pnpx` 软链到 `/usr/local/bin/`；全局安装 `@deepseek-ai/dsh` 时显式携带 `--allow-scripts=pnpm,@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs`。向量检索若需要本地推理，可在确认依赖版本兼容后单独安装 `onnxruntime-node` 或切换在线 Embedding。
- **涉及文件/命令**：`package.json`、`~/.npmrc`、`src/features/vector-embed.js`。

## 2026-12-13 本机已有 SnowLuma 占用 `5099` 时，SSH 转发误连本机旧版报密码错误

- **现象**：通过 `ssh -N -L 5099:127.0.0.1:5099 <server>` 转发服务器 SnowLuma WebUI 后，浏览器打开 `http://127.0.0.1:5099` 依然弹出本地旧版界面并提示访问令牌/密码错误。
- **原因**：本机 Windows 若已运行原生 SnowLuma，`127.0.0.1:5099`（IPv4）已被本地 `node.exe` 占用；`ssh -L` 只抢到了 IPv6 `[::1]:5099`，浏览器优先连 IPv4 仍命中本地进程。
- **解决**：SSH 隧道统一使用避开本机常用端口的高位本地端口（如 `23080`→`3080`、`23430`→`3430`、`25099`→`5099`、`26081`→`6081`），彻底隔离本机与服务器界面。
- **涉及文件/命令**：`ssh -N -L 23080:127.0.0.1:3080 -L 23430:127.0.0.1:3430 -L 25099:127.0.0.1:5099 -L 26081:127.0.0.1:6081 <server>`。

## 2026-12-14 `love-mode` fallback 话术导图 + 风格自学习 + 日记回环导致琳失去人感

- **现象**：线上私聊回复呈现明显的“AI 客服/情感博主”两段式结构（肯定一句 + 叮嘱或反问一句），思维链偏英文 checklist 答题，主动回合反复提到泡茶/下雨与旧提醒，夹杂不贴合人设的「喔」口癖与吃货/女仆表情包。
- **原因**：① 社区模块 `love-mode` 在约 66% 未命中军师预计算的轮次走 fallback，每轮强行注入 3000+ 字话术导图且声明`以本模式为准`，直接压制 `personas/rim.md`；② `memory.adaptStyle` 把用户打字习惯混学进 `styles.self`；③ `isPersonalMemory()` 将 `source: 'diary'` 视作私人记忆并享 1.4x 加权，且未过滤 `【系统提醒…】` 触发词，导致空间日记和过期提醒频繁回环；④ `stickers.autoAppend` 随手贴出非琳风格表情。
- **解决**：① 线上停用 `love-mode`、关闭 `memory.adaptStyle` 与 `stickers.autoAppend`、提高 `recallMinRelevance=0.25`、清理 `memory.sqlite` 遗留的大肥鱼与脏口癖记录并重置私聊会话指针（完整停服备份与一键回滚脚本保留在远端 `~/.dsh/backups/rimbot-humanize-20261214/restore.sh`）；② 代码侧修 `personas/rim.md`、`src/persona/personas.js`、`src/features/memory.js` 与 `src/modules/memory/index.js`，移出 `diary` 私人加权并增加 `stripSystemRecallQuery()`。
- **涉及文件/命令**：`personas/rim.md`、`src/persona/personas.js`、`src/features/memory.js`、`src/modules/memory/index.js`、`test/memory-humanize.test.js`。

## 2026-12-14 调整 `compactionThresholdRatio` 后远端 `/opt/rimbot/app/cordis.patch.yml` 变脏导致 `npm run deploy` 中止

- **现象**：将 `model.compactionThresholdRatio` / `compactionRetainRatio` 从默认 `0.25 / 0.05` 调整为 `0.5 / 0.1` 并重启后，`npm run deploy -- --status` 报告远端`工作区脏：1 个文件`，后续执行 `npm run deploy` 会因 `git status --porcelain` 非空而中止。
- **原因**：`src/core/compaction-tune.js` 在插件启动和保存配置时直接原地改写包根目录下的已跟踪文件 `cordis.patch.yml`。
- **解决**：更新 `scripts/lib/deploy.mjs`，在 `buildRemoteDeployScript()` 与 `buildRemoteStatusScript()` 检查工作区干净度时排除 `cordis.patch.yml`，切分支前先 `git checkout -- cordis.patch.yml` 清理，待服务重启后再由 `compaction-tune.js` 按 `config.json` 自动写回当前阈值。
- **涉及文件/命令**：`scripts/lib/deploy.mjs`、`test/deploy-script.test.js`、`src/core/compaction-tune.js`。

## 2026-12-14 国内服务器接入 Gemini 时 `openai-completions` 报 `Unknown name "store"`

- **现象**：国内服务器直连 `generativelanguage.googleapis.com` 与 `*.workers.dev` 均超时；通过绑定自有子域的 Cloudflare Worker 转发后，直接 `curl` 调 `/v1beta/openai/chat/completions` 返回 `200`，但经 DSH `api: openai-completions` 调用 `/aurabot/api/model/ping` 报 `400 INVALID_ARGUMENT: Invalid JSON payload received. Unknown name "store": Cannot find field.`。
- **原因**：`@deepseek-ai/dsh-llm-pi-ai` 的 `openai-completions` 驱动默认携带 OpenAI 专有字段 `store`，Google OpenAI 兼容层不接受该字段；同时 `@deepseek-ai/dsh-llm-pi-ai` 已原生内置 `google-generative-ai`（`@google/genai`），当配置自定义 `baseURL` 时其 `pi-ai` 适配层显式设 `apiVersion: ""`，要求 `baseURL` 本身带 `/v1beta`。
- **解决**：将服务器 `~/.dsh/profiles/web/cordis.patch.yml` 中的 `gemini` 提供方改为 `api: google-generative-ai`、`baseURL: https://<custom-domain>/<secret-prefix>/v1beta`（去掉 `/openai`，Key 仍走 `~/.dsh/.env` 的 `GEMINI_API_KEY`，权限 `600`），重启 `rimbot-dsh.service` 后原生思考签名、识图与官方美元参考价记账均恢复正常。
- **涉及文件/命令**：服务器 `~/.dsh/profiles/web/cordis.patch.yml`、`~/.dsh/.env`；`dsh --profile web --dump-config >/dev/null`、面板「模型 → 测速」（`/aurabot/api/model/ping`）。
