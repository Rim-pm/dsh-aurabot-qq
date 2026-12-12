# AGENTS.md

给在本仓库里干活的 agent / 协作者看的约定。更偏「怎么跑、怎么合、别踩什么坑」；
产品说明见 `README.md`，本机部署笔记见 `RIMBOT.md`。

## 项目形状

- 纯 ESM，`"type": "module"`，没有构建步骤，也没有运行时依赖（`optionalDependencies` 只有 `onnxruntime-node`）。
- 入口 `src/host.js`，Web 面板在 `client/client.js`（用 `React.createElement`，不是 JSX）。
- 模块在 `src/modules/*`，内置模块清单在 `src/modules/index.js` 的 `BUILTINS`。
- 扩展在 `extensions/*`（自带 `panel.js`，路由挂 `/ext/<name>/*`）。
- 文档分层：`docs/` 根目录保持上游文档；本 fork 现行设计/契约放 `docs/fork/`，已完成的历史施工方案与 followup 归档在 `docs/fork/archive/`，索引见 `docs/fork/README.md`。
- 测试在 `test/*.test.js` 与 `extensions/**/*.test.mjs`，用 Node 内置 `node --test`。
- **扩展有两份代码**：仓库 `extensions/<id>/` 是源码，机器人实际加载的是 `~/.dsh/plugins-data/aurabot/modules/<id>/` 的用户副本。改完仓库扩展必须跑 `npm run sync-ext -- <id>`，否则运行中的还是旧副本（重启也一样）。

## 命令

```powershell
npm test          # 全量测试（约 3~4 分钟）
npm run lint      # 行尾 / 缩进 / 语法检查（秒级）
npm run sync-ext  # 把仓库扩展同步到用户模块副本（改过 extensions/* 后必跑）
npm run sync-ext:check  # 只比较不写盘：运行副本落后仓库就非零退出（没装的扩展跳过）
npm run check     # lint + sync-ext:check + test
npm run start     # 正常启动 dsh web；--host 取 .local/rimbot.json（gitignore）或 RIMBOT_HOST
npm run test:start  # 一次性快照 + 启动 dsh web（旧名 snapshot:start 仍可用）
npm run snapshot:start -- --host <ip>  # 同 test:start，显式指定监听地址
npm run snapshot:diff  # 测试后与最新快照比对；--extract <dir> 解出变化文件
npm run snapshot:list / snapshot:prune  # 查看 / 手动清理快照
```

提交前至少跑 `npm run lint`；改到逻辑就跑对应测试文件，收尾跑全量。
改过 `extensions/*` 还要跑 `npm run sync-ext -- <id>`（或全量 `npm run sync-ext`），
否则 `npm run check` 里的 `sync-ext:check` 会拦下「仓库改了、运行副本没改」的漂移。
`test/e2e.test.js` 在本机并发跑全量时偶发 flaky，单独跑全绿即可。

## 一次性快照（外部接口测试兜底）

给别的程序调接口、可能改坏真实数据时，用 `npm run test:start`（或 `snapshot:start`）先备份再启动：

- 快照写到数据目录之外（默认 `~/.dsh/aurabot-snapshots/`，可用 `AURABOT_SNAPSHOT_DIR` 改），测试删掉整个 `plugins-data/aurabot` 也不会丢。
- 备份失败不会启动 DSH；`latest.json` 指向最近一次，`snapshot:diff` 默认用它。
- 比对前先停 DSH，记忆库才不会被占用；目前只做整包恢复（面板「系统 → 备份 → 从路径恢复」），不是按文件选择性恢复。
- 快照里有账号凭证，别提交、别外发；它和数据同盘，坏盘仍靠云备份。
- 更安全的隔离仍是让测试实例用 `AURABOT_DATA_DIR` 指向副本；快照只是兜底。代码改动用 git，不在快照范围。

## 代码风格

- 2 空格缩进，不加分号，单引号；行尾统一 LF（见 `.gitattributes`）。
- 注释和文档用中文，注释只解释「为什么」，不复述代码。
- 不引第三方依赖；要新能力先看仓库里有没有现成工具（`src/core/*`）。
- 新模块/新面板要配测试；面板改结构时同步改断言，别放宽到「能渲染就行」。

## 分支与合并

- `origin` = 自己的 fork（`Rim-pm/dsh-aurabot-qq`），`upstream` = 原作者仓（`aureth-labs/dsh-aurabot-qq`）。
- 同步上游走 release/beta 线：`git fetch upstream` 后 `git merge upstream/release/1.3.x`（或 `upstream/beta`）。
- **一个 PR 只做一件事**（单一逻辑主题），避免积累多件事混杂的「杂烩 PR」；合入 `main` 一律用 **merge commit，不要 squash**，否则丢上游提交归属与分步记录；PR 正文写清「哪些差异是有意的」，尤其是与上游相反的设计（见下）。

### 必须走分支 + PR + CI（`.github/workflows/pr-check.yml`）

- 改动 `src/`、`client/`、`scripts/`、`.github/`、`package.json` 或公共契约/架构文档（如 `docs/fork/OPEN-APP-ARCHITECTURE.md`）。
- 跨多个模块或扩展的联动改造，或包含多个逻辑主题的变更。

### 允许直推 `main` 的豁免条件

仅限**单提交、单一主题**；推前必须在本地跑通 `npm run check`，推后按需执行 `gh workflow run "PR Check" --repo Rim-pm/dsh-aurabot-qq --ref main` 补留 CI 记录：

1. **同步上游机械合并**（见下节「同步上游不开 PR」）。
2. **单个 `extensions/<id>/` 内部小修或独立迭代**：不触碰 `src/`、`client/` 或跨扩展公共契约，且已跑 `npm run sync-ext -- <id>`、对应测试与 `npm run lint`。
3. **纯 fork 文档 / 运维笔记调整**：仅改动 `docs/fork/**`、`RIMBOT.md`、`AGENTS.md`，不触碰代码与 CI 配置。

### 同步上游不开 PR

上游提交已在上游仓过 review + CI，信任传递，不重复走 PR：

```powershell
git fetch upstream
git merge upstream/release/1.3.x   # 换成当前 release 分支，或 upstream/beta
npm run check                      # 冲突解决后必跑（lint + sync-ext:check + test）
git push origin main
gh workflow run "PR Check" --repo Rim-pm/dsh-aurabot-qq --ref main
```

最后一步是补 CI 证据：`pr-check.yml` 只监听 `pull_request` 与 `workflow_dispatch`，没有 `push` 触发器，直接 push 不会留测试记录。`--ref main` 表示用 main 当前代码跑，所以必须在 push 之后触发。

例外：如果冲突解决时改动了上游原意（不只是机械合并），就退回走 PR，因为此时结果已经不是「上游审过的那份代码」了。

## fork 与上游的有意差异（改到这些地方先看这里）

- **B 站只观察不写**：B 站在本 fork 是 `extensions/bili-gzr` 扩展（独立 `api.settings()` 与 `api.dataDir()`），内核没有 `src/bili/`、`src/modules/bili/`；不采用上游「内容平台」页签（`CONTENT_PLATFORMS` / `ContentTab` / `Bili` / `BiliDanmaku` / `ShotCell`），`/bili/*` 根路由不存在。
- `src/modules/index.js` 的 `BUILTINS` 不含 `speakup`、`bili`；`src/features/companion.js` 与 `src/modules/speakup` 已随上游退场删除，能力在 `purpose`。
- `src/core/config.js` 的 `bili` 配置段与上游保持一致，`profilePerms` 移除 B 站写权限项；`bili-gzr` 独立使用自己的 `api.settings()`，不耦合内核 `cfg.bili`。
- `src/core/net.js` 的 SSRF 判定额外放行 mihomo 的 IPv6 fake-ip 默认段 `fdfe:dcba:9876::/64`（网关 `::0/126` 除外）：FlClash 等开 IPv6 fake-ip 后域名会多解析出一条 ULA 占位地址，上游只白名单了 v4 的 `198.18.0.0/15`。自定义 `fake-ip-range6` 不覆盖，需在面板切「宽松」或同步改这里。
- 抖音 / 小黑盒保留各自的独立页签。

## 别做的事

- 不要把本机数据写进仓库：QQ 号、token、`~/.dsh/plugins-data/` 的内容、`TESTLOG.md` 都只在本地。
- 不要为了让测试变绿而放宽断言或跳过用例；flake 就单独跑一遍确认。
- 不要顺手 `git push --force` 到 `main`，也不要在没要求时改版本号。
- **测试别污染真实聊天流水**：在真实运行的实例上发测试消息（命令、调试文本、面板手动触发 `/diary/run`），会落进当天 `chatlog/YYYY-MM-DD.jsonl`，被空间日记 `todayExcerpt`（`src/features/qzone.js`）取用写进动态。治理层已自动兜底——`node --test` 下未把 `AURABOT_DATA_DIR` 重定向到临时目录时，`hub.logChat`（`src/chat/hub.js`）拒绝写流水，`todayExcerpt` 也拒绝读真实流水。**写新测试务必先 `process.env.AURABOT_DATA_DIR = mkdtempSync(...)`**；手动在面板/QQ 上测日记，用 `/diary/preview` 而非 `/diary/run`。
