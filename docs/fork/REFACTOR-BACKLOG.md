# 重构待办清单（阶段二 / 阶段三）

> 说明：第一阶段聚焦收口 `/open/app/*` 与 `src/host.js` 膨胀问题；以下项目记入阶段二与阶段三，后续分批推进。

---

## 阶段二：拆大扩展与核心减重（降低上游合并冲突面）

1. **拆分 `extensions/douyin-save/index.mjs`（1,224 行单文件）**
   - 目标：按职责拆为 `dtk-client.mjs`（MCP/HTTP 协议与进程启停）、`media.mjs`（下载、图集缩放、合并发送）、`handlers.mjs`（消息/命令/工具）、`index.mjs`（薄装配入口），单文件控制在 250～350 行内。
   - 收益：可读性提升，定位群聊队列/转存 bug 不再在一个文件里上下翻千行；改完需同步 `npm run sync-ext -- douyin-save`。

2. **给 `src/chat/hub.js` 减重：收拢 `wrap-up` 闭包胶水**
   - 现状：`src/chat/hub.js` 总计 4,790 行，相对上游有 31 个 diff hunk / +386 行，其中 `wrap-up` 定时器、落盘、摘要逻辑在 `hub.js` 内部占了 200+ 行。
   - 目标：将 `wrap-up` 控制逻辑下沉到 `src/chat/wrap-up.js` 的 `createWrapUpController(...)`，`hub.js` 仅保留几处 1～3 行调用点。
   - 收益：大幅减少后续合并 `upstream/main` 时 `hub.js` 的冲突概率。

3. **清理 `bili-observer` 半拆分遗留与代码重复**
   - 消除 `src/core/examples.js` 与 `extensions/bili-observer/bili/examples.js` 的 100% 逐字节重复（保留核心单份或让扩展通过 `__lib('core/examples.js')` 引用）。
   - 评估 `src/modules/video-understand/bili.js`（284 行）与 `extensions/bili-observer/bili/{api,vision}.js` 的只读 B 站 API / WBI 签名 / 抽帧共享方式，避免双份维护暗漂。
   - 评估根目录 `test/bili-*.test.js`（20 余个测试文件）的目录归属与命名整理。

4. **彻底清理已弃用的 `RimTTS` 残留代码**
   - 现状：`src/voice/rimtts.js`（362 行）已标记 `【已弃用 / DEPRECATED】`，但仍在 `src/host.js`（`hot` / `prewarm`）、`src/chat/hub.js`、`src/core/config.js`、`src/modules/voice/index.js`、`package.json` 占着耦合位。
   - 目标：在用户确认不再需要兼容旧 `engine=rimtts` 后，严格按 `docs/RIM-TTS.md`「弃用」清单一次清理干净。

5. **收口 `src/host.js` 中的 `/archive/*` 路由并梳理备份体系**
   - 将 `src/host.js` 中 `/archive/*` 路由与定时调度从 `host.js` 抽成独立挂载函数（如 `mountArchiveRoutes(...)`）。
   - 补齐一份简明的「四套备份/归档/快照（`backup.js`、`archive.js`、`backup-local.js`、`snapshot-*.js`）职责对照」，消除心智混淆。

---

## 阶段三：流程与仓库文档治理

1. **补全 GitHub Actions CI 检查**
   - 将 `.github/workflows/pr-check.yml` 中的 `npm test` 升级为 `npm run check`（一次覆盖 `lint` + `sync-ext:check` + `test`；未安装用户扩展时 `sync-ext:check` 自动跳过，不会在 CI 误报）。

2. **对齐 Git 分支/PR 规则与实际工作流**
   - 清理合并 1.3.2 后残留的过期本地分支 `backup/pre-merge-1.3.2`。
   - 修订 `AGENTS.md` 中的分支/PR 分层规则（例如：改动 `src/`、`client/` 或公共契约必须走分支 + PR；纯 `extensions/` 单提交允许直推或明确豁免条件），让制度可执行，避免再出现积累多件事的「杂烩 PR」。

3. **整理 `docs/` 目录层次**
   - 将 fork 现行有效的设计契约归入 `docs/fork/`（如 `MOBILE-APP-CONSOLE.md`、`OAS-INTEGRATION.md`、`INSTANCE-STATUS-DESIGN.md`、`FAILURE-RECOVERY.md`）。
   - 将已完成的历史施工方案与 followup（如 `BILI-OBSERVER-PLAN.md`、`PRIVATE-MODS-PLAN.md`、`BILI-JUDGE-FOLLOWUP.md`、`FEED-TARGET-FOLLOWUP.md`）归档到 `docs/fork/archive/`，把 fork 文档与上游文档彻底分开。
