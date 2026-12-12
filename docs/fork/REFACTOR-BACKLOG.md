# 重构待办清单（阶段二 / 阶段三）

> 说明：第一阶段聚焦收口 `/open/app/*` 与 `src/host.js` 膨胀问题；以下项目记入阶段二与阶段三，后续分批推进。

---

## 阶段二：拆大扩展与核心减重（降低上游合并冲突面）✅ 已完成

> 阶段二 5 项已在分支 `refactor/phase2-cleanup` 全部落地并通过验证。

1. **拆分 `extensions/douyin-save/index.mjs`（1,224 行单文件）** ✅
   - 已拆为 `lib/dtk-client.mjs`、`lib/media.mjs`、`lib/actions.mjs`、`lib/handlers.mjs` 与 85 行 `index.mjs` 入口（单文件均 ≤ 340 行），并同步更新 `scripts/install.mjs` 与运行副本。

2. **给 `src/chat/hub.js` 减重：收拢 `wrap-up` 闭包胶水** ✅
   - 已将 `wrap-up` 控制器下沉到 `src/chat/wrap-up.js` 的 `createWrapUpController(...)`，`hub.js` 净减 214 行，仅保留薄调用点。

3. **清理 `bili-observer` 半拆分遗留与代码重复** ✅
   - 已删除重复的 `extensions/bili-observer/bili/examples.js`，改由 `__lib('core/examples.js')` 引用核心单份。
   - `src/modules/video-understand/bili.js` 保持纯只读并补充导出 `cookieHeader`/`ensureBuvid`/`signed`，`extensions/bili-observer/bili/{api,vision}.js` 通过 `__lib` 复用只读客户端与抽帧函数。
   - 13 个 fork 独占观察者测试已归拢至 `test/bili-observer/`，与上游同名的 5 个测试保留在 `test/` 根目录。

4. **彻底清理已弃用的 `RimTTS` 残留代码** ✅
   - 已删除 `src/voice/rimtts.js`、`test/voice-rimtts.test.js`、`docs/RIM-TTS.md`，清理 `tts.js`、`modules/voice/index.js`、`host.js`、`hub.js`、`config.js`、`client/client.js`、`package.json`、`RIMBOT.md` 耦合位，并更新 `test/panel-stage2.test.js` 为退场回归断言。

5. **收口 `src/host.js` 中的 `/archive/*` 路由并梳理备份体系** ✅
   - 已将 `/archive/*` 路由与定时调度抽离为 `src/core/archive.js` 的 `mountArchiveRoutes(...)`，`host.js` 改为 1 处挂载与 `schedule`/`dispose` 调用。
   - 已补齐四套备份/归档/快照职责对照文档 `docs/fork/BACKUP-SYSTEMS.md`。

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
