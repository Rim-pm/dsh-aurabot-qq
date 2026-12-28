# AGENTS.md

给在本仓库里干活的 agent / 协作者看的约定。更偏「怎么跑、怎么合、别踩什么坑」；
产品说明见 `README.md`，生产部署见 `docs/fork/SERVER-DEPLOY.md`，本机工作站与历史跑通记录见 `RIMBOT.md`。

## 环境分工与运行边界（必读）

- **本机（Windows）= 开发 / 测试 / 发版工作站（非运行宿主）**：负责改代码、跑测试、合上游、开 PR、按需构建容器镜像；禁止在本机拉起生产 QQ / SnowLuma、禁止在未确认离线态下启 `dsh web`（防止与线上抢号或污染会话）、禁止在本机重新登录或吊销已迁去服务器的共享模型 provider 登录态（会顶掉远端 `refresh` 令牌）。
- **生产服务器（Linux）= 统一容器栈宿主**：现行生产形态为统一可移植容器栈（Docker Compose：`rimbot-dsh` + `snowluma` + `magpie` + Tailscale Sidecar；运行态数据位于容器宿主机 `/srv/txc-stack/data/dsh/`，由独立控制面仓统一编排、体检与运维；架构见 `docs/fork/SERVER-DEPLOY.md`）。禁止直接 SSH 上服务器手工修改容器内代码，也不要对容器栈宿主执行旧的宿主机 `systemd` 发版脚本；目标主机、路径与代理端口只写在本机私有配置（已 gitignore），严禁写进仓库。
- **现行容器栈发布流（QQ 全程不断线）**：
  - **纯扩展迭代（`extensions/<id>/*`）**：本机 `npm run sync-ext -- <id>` + `npm run check` → 推 `origin/main` → 经控制面将扩展目录热同步至运行态 `/srv/txc-stack/data/dsh/plugins-data/aurabot/modules/<id>/`（保持属主 `1000:1000`）→ 仅重启 `rimbot-dsh` 容器并做健康自检。
  - **内核/前端迭代（`src/*`、`client/*`、`package.json`）**：走分支 + PR + CI 合入 `origin/main` → 在控制面仓更新 `rimbot-dsh` Dockerfile 的 `RIMBOT_COMMIT` → 本机按需唤醒 WSL2 构建镜像并二进制直推云主机（不在云主机系统盘直接 `docker build`，日常无需常驻 WSL2）→ 仅重建 `rimbot-dsh` 容器；回滚即切回旧 `RIMBOT_COMMIT` 或旧镜像标签。
  - *注：旧 `npm run deploy`（直接 SSH 推送 `/opt/rimbot/app` 并重启宿主机 `rimbot-dsh.service`）仅适用于历史宿主机 `systemd` 部署。*
- **按需 SSH 反向代理规范**：国内服务器访问受限站点时，可用 `npm run server:proxy`（`ssh -R`）临时借道本机代理，但必须遵守三条红线：
  1. 远端只绑 `127.0.0.1`，严禁开 `GatewayPorts` 暴露给公网；
  2. 仅对单条命令临时注入 `HTTP_PROXY`/`HTTPS_PROXY`，严禁写入服务器全局 `/etc/environment`、`.bashrc` 或 `systemd` 服务环境；
  3. 常驻业务与常规代码发布不得依赖本机代理（发版已走本地 SSH `git push`）。

## 项目形状

- 纯 ESM，`"type": "module"`，没有构建步骤，也没有运行时依赖（`optionalDependencies` 只有 `onnxruntime-node`）。
- 入口 `src/host.js`，Web 面板在 `client/client.js`（用 `React.createElement`，不是 JSX）。
- 模块在 `src/modules/*`，内置模块清单在 `src/modules/index.js` 的 `BUILTINS`。
- 扩展在 `extensions/*`（自带 `panel.js`，路由挂 `/ext/<name>/*`）。
- 文档分层：`docs/` 根目录保持上游文档；本 fork 现行设计/契约放 `docs/fork/`，已完成的历史施工方案与 followup 归档在 `docs/fork/archive/`，索引见 `docs/fork/README.md`。
- 测试在 `test/*.test.js` 与 `extensions/**/*.test.mjs`，用 Node 内置 `node --test`。
- **扩展有两份代码**：仓库 `extensions/<id>/` 是源码，实际加载的是各自宿主机 `~/.dsh/plugins-data/aurabot/modules/<id>/` 的用户副本。本机改完扩展跑 `npm run sync-ext -- <id>` 供本地校验；生产容器栈通过独立控制面将扩展目录热同步至运行态 `/srv/txc-stack/data/dsh/plugins-data/aurabot/modules/<id>/`（仅旧宿主机 `systemd` 模式由 `npm run deploy` 在远端自动执行 `sync-ext` 与 `sync-ext:check`）。

## 命令

```powershell
npm test                  # 全量测试（约 3~4 分钟）
npm run lint              # 行尾 / 缩进 / 语法检查（秒级）
npm run sync-ext          # 把仓库扩展同步到本机校验副本（改过 extensions/* 后必跑）
npm run sync-ext:check    # 只比较不写盘：运行副本落后仓库就非零退出（没装的扩展跳过）
npm run check             # lint + sync-ext:check + test
npm run start             # 仅限本机离线预览 UI/接口（确认 enabled: false 且 snowluma.autoStart: false）
npm run deploy            # 仅限旧宿主机 systemd 单向发版（容器栈宿主已在 deploy.mode 拦截）
npm run server:proxy      # 按需建立 SSH 反向代理让服务器临时访问受限站点（支持 --dry-run / 单条命令）
```

提交前至少跑 `npm run lint`；改到逻辑就跑对应测试文件，收尾跑全量。
改过 `extensions/*` 还要跑 `npm run sync-ext -- <id>`（或全量 `npm run sync-ext`），
否则 `npm run check` 里的 `sync-ext:check` 会拦下「仓库改了、运行副本没改」的漂移。
`test/e2e.test.js` 在本机并发跑全量时偶发 flaky，单独跑全绿即可。

## 代码风格

- 2 空格缩进，不加分号，单引号；行尾统一 LF（见 `.gitattributes`）。
- 注释和文档用中文，注释只解释「为什么」，不复述代码。
- 不引第三方依赖；要新能力先看仓库里有没有现成工具（`src/core/*`）。
- 新模块/新面板要配测试；面板改结构时同步改断言，别放宽到「能渲染就行」。

## 分支与合并

- `origin` = 自己的 fork（`Rim-pm/dsh-aurabot-qq`），`upstream` = 原作者仓（`aureth-labs/dsh-aurabot-qq`）。
- 同步上游走单一主线：`git fetch upstream` 后 `git merge upstream/main`（固定追踪 `upstream/main`，避免跨 `release/*` / `beta` / `main` 混合并引入重复冲突）。
- **一个 PR 只做一件事**（单一逻辑主题），避免积累多件事混杂的「杂烩 PR」；合入 `main` 一律用 **merge commit，不要 squash**，否则丢上游提交归属与分步记录；PR 正文写清「哪些差异是有意的」，尤其是与上游相反的设计（见下）。
- **控制 PR / CI 非必要频次**：本仓库为公开 fork，GitHub Actions 存在 fork 侧用量/频次自动停用风险。把 PR + CI 留给真正需要 Linux 洁净环境验证与独立评审记录的改动；本地先改完、自查并跑通 `npm run check` 再 push 开 PR，避免在已开 PR 上反复小修多次触发 CI，同类连续小改尽量在一个主题窗口内收口。

### 必须走分支 + PR + CI（`.github/workflows/pr-check.yml`）

- 改动 `src/`、`client/`、`scripts/`、`.github/`、`package.json` 等内核或工程基础设施代码。
- 跨多个模块 / 多个扩展的联动改造，或修改跨端/跨模块共享协议本身（例如重写公共接口契约；仅在 `docs/fork/*.md` 登记单扩展新增路由或清单条目不在此列）。
- 解决上游合并冲突时改动了上游原意或核内逻辑。
- 包含多个逻辑主题、需要独立留档审查的大改造（全新扩展或涉及复杂 Linux 系统调用边界时，也可按需自选走 PR）。

### PR 合并硬门禁与 Actions 停用兜底

因保留直推豁免，`main` 当前未开启 GitHub 分支保护，合并 PR 前必须人工/agent 严格验真：

- **禁止在 `Checks (0)` 时合入**：合并前必须确认对应最新 `HEAD` SHA **至少存在 1 条 `PR Check` 运行记录且结论为 `success`**，绝不把「没有失败项 / `Checks (0)`」当作通过。
- **Actions 停用熔断**：若 PR 开启后长时间 `Checks (0)`，或 `gh workflow run` 返回 `HTTP 422: Actions has been disabled`，**一律禁止跳过检查直接合并**；立即暂停并通知维护者到仓库 Actions 页一键重新启用，再通过 close/reopen PR 补跑 `PR Check`，确认绿灯后再合并。

### 允许直推 `main` 的豁免条件（默认不补跑 CI）

单一逻辑主题且本机跑通对应检查后，可直接推 `origin/main`；**默认不再执行 `gh workflow run "PR Check"` 补跑**，避免无意义的 `workflow_dispatch` 消耗：

1. **同步上游机械合并**（见下节「同步上游不开 PR」）。
2. **单个 `extensions/<id>/` 内部改动或独立迭代**：不触碰 `src/`、`client/`、`scripts/`、`.github/`、`package.json` 或跨扩展公共协议；允许附带更新该扩展自身文档及 `docs/fork/` 索引/变更记录，允许同一主题下的少量干净提交；推前必须跑通 `npm run sync-ext -- <id>` 与 `npm run check`。仅在涉及复杂 Linux/跨平台差异需要远端复核时，按需走 PR 或手动补跑。
3. **纯文档 / 运维笔记 / 人设文案调整**：仅改动 `docs/fork/**`、`RIMBOT.md`、`AGENTS.md`、`personas/**` 等非运行代码（不触碰代码与 CI 配置），本地跑通 `npm run lint` 即可直推，**不触发 `PR Check`**。

### 同步上游不开 PR

上游提交已在上游仓过 review + CI，信任传递，不重复走 PR：

```powershell
git fetch upstream
git merge upstream/main            # 固定追踪 upstream/main
npm run check                      # 冲突解决后必跑（lint + sync-ext:check + test）
git push origin main
```

- 纯机械合并（无冲突或仅琐碎冲突）推完即结束，**不再默认手动触发 `PR Check`**。
- 若冲突解决跨度大、希望在 Linux 洁净环境再兜底一次，可按需补跑 `gh workflow run "PR Check" --repo Rim-pm/dsh-aurabot-qq --ref main`。
- 例外：如果冲突解决时改动了上游原意（不只是机械合并），就退回走 PR，因为此时结果已经不是「上游审过的那份代码」了。

### 常用口令

对话中直接说以下简称，agent 按对应标准流程执行（严禁泄露私密信息、IP 或完整 token）：

- **交仓 / 走流程合入**：先在本地跑通检查（代码改动跑 `npm run check`，纯文档跑 `npm run lint`）→ 按上方规则自动选路：符合直推豁免则直推 `origin/main`（默认不触发 `PR Check`）；否则切分支提 PR，确认对应最新 `HEAD` 的 `PR Check` 实际运行且通过（严禁 `Checks (0)` 合入）后用 merge commit 合入 `main` 并切回 `main` 拉最新。
- **走 PR 合入**：无视直推豁免，一律切分支 → 本地 `npm run check` → 开 PR → 确认最新 `HEAD` 的 `PR Check` 实际运行且全绿 → merge commit 合入 `main` → 切回 `main` 拉最新。
- **发版 / 上线**：对已推到 `origin/main` 的提交按改动类型走独立控制面发版（纯扩展热同步至运行态 `modules/<id>/` 并仅重启 `rimbot-dsh` 容器；内核/前端更新 Dockerfile `RIMBOT_COMMIT` → 本机按需唤醒 WSL2 构建并直推镜像 → 仅重建 `rimbot-dsh` 容器），完成后通过控制面体检脚本做只读健康与日志核对。（旧宿主机 `systemd` 环境才使用 `npm run deploy`。）
- **收尾发版 / 合入并上线**（或 **走 PR 上线**）：先执行「交仓」（说「走 PR 上线」时强制走 PR 合入），完成后紧接着执行「发版 / 上线」。
- **回滚**：容器栈环境切回上一版本镜像标签 / `RIMBOT_COMMIT`（或恢复对应模块备份目录）并仅重启/重建 `rimbot-dsh`；旧宿主机 `systemd` 环境执行 `npm run deploy -- --rollback`。

## fork 与上游的有意差异（改到这些地方先看这里）

- **B 站只观察不写**：B 站在本 fork 是 `extensions/bili-gzr` 扩展（独立 `api.settings()` 与 `api.dataDir()`），内核没有 `src/bili/`、`src/modules/bili/`；不采用上游「内容平台」页签（`CONTENT_PLATFORMS` / `ContentTab` / `Bili` / `BiliDanmaku` / `ShotCell`），`/bili/*` 根路由不存在。
- `src/modules/index.js` 的 `BUILTINS` 不含 `speakup`、`bili`；`src/features/companion.js` 与 `src/modules/speakup` 已随上游退场删除，能力在 `purpose`。
- `src/core/config.js` 的 `bili` 配置段与上游保持一致，`profilePerms` 移除 B 站写权限项；`bili-gzr` 独立使用自己的 `api.settings()`，不耦合内核 `cfg.bili`。
- `src/core/net.js` 的 SSRF 判定额外放行 mihomo 的 IPv6 fake-ip 默认段 `fdfe:dcba:9876::/64`（网关 `::0/126` 除外）：FlClash 等开 IPv6 fake-ip 后域名会多解析出一条 ULA 占位地址，上游只白名单了 v4 的 `198.18.0.0/15`。自定义 `fake-ip-range6` 不覆盖，需在面板切「宽松」或同步改这里。
- 抖音 / 小黑盒保留各自的独立页签。
- `src/modules/group-admin/index.js` 已删除（群管由社区库提供，测试走 `test/helpers/group-admin.mjs`）；完整核内 5 组补丁台账见 `docs/fork/FORK-DESIGN.md` §六。

## 别做的事

- 不要把本机或服务器私密信息写进仓库：QQ 号、token、服务器 IP / SSH 主机别名、代理端口、`.local/rimbot.json`、`~/.dsh/plugins-data/` 的内容、`TESTLOG.md` 都只在本地。
- 不要在本机启动生产 QQ / SnowLuma，也不要在未确认离线态下启动 `dsh web` 或操作已迁往服务器的共享模型 provider 登录态。
- 不要直接 SSH 上服务器手工修改容器内代码或 `/opt/rimbot/app`（也不要对统一容器栈宿主运行旧 `systemd` 的 `npm run deploy`；日常只读巡检统一走独立控制面体检脚本）。
- 不要把 `npm run server:proxy` 的临时代理端口写入服务器全局环境、shell 启动脚本或 `systemd` 服务配置。
- 不要为了让测试变绿而放宽断言或跳过用例；flake 就单独跑一遍确认。
- 不要顺手 `git push --force` 到 `main`，也不要在没要求时改版本号。
- **测试别污染真实聊天流水**：无论本机或线上实例，发测试消息（命令、调试文本、面板手动触发 `/diary/run`）都会落进当天 `chatlog/YYYY-MM-DD.jsonl`，被空间日记 `todayExcerpt`（`src/features/qzone.js`）取用写进动态。治理层已自动兜底——`node --test` 下未把 `AURABOT_DATA_DIR` 重定向到临时目录时，`hub.logChat`（`src/chat/hub.js`）拒绝写流水，`todayExcerpt` 也拒绝读真实流水。**写新测试务必先 `process.env.AURABOT_DATA_DIR = mkdtempSync(...)`**；在运行中实例上测回复或日记，优先开 `dryRun` 并用 `/diary/preview` 而非 `/diary/run`。
