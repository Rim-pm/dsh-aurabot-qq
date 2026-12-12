# 备份 / 归档 / 快照四套机制职责对照

> 状态：现行说明（阶段二收口补齐）
> 涉及模块：`src/core/backup.js`、`src/core/backup-push.js`、`extensions/archive`、`scripts/backup-local.js`、`scripts/snapshot-*.js`

仓库里存在四套「存盘保护」机制，名字都带备份/归档/快照，但面向的场景、存放位置和恢复链路各不相同。

---

## 一、总览对照表

| 机制 | 核心源码 | 触发方式 | 产物目录 | 去重 / 留存策略 | 恢复方式 |
|---|---|---|---|---|---|
| **1. 一键备份与云备份** | `src/core/backup.js` + `src/core/backup-push.js` | 面板「立即备份」、每日定时推送、`/backup/*` | 本地 `dataDir('backups')/*.zip`；远端 Gitee 私有仓（git 分卷）或 WebDAV | 每次打全量 zip（可选 `configOnly`）；Gitee / WebDAV 按配置份数淘汰旧备份 | 面板上传 / 选路径 / 从远端拉回 → `stageRestore` 解到 `.restore/` → 下次启动由 `applyPendingRestore` 原子替换（旧文件保留在 `backups/pre-restore-*`） |
| **2. 长期内容寻址归档** | `extensions/archive`（含 `scripts/pull.mjs`） | 扩展面板 / 每日定时（`/ext/archive/*`）或家用电脑 `pull.mjs` | 本机 `archive/objects/<sha256>` + `snapshots/<日期>.json`（`serverOnly` 模式下服务器不落盘） | 内容寻址去重 + GFS 留存（默认 14 天 / 8 周 / 12 月）+ 自动 GC 孤儿对象 | 面板按日期导出或家用电脑 `pull.mjs export` 生成标准 `aurabot-archive-*.zip` → 再走 `stageRestore` 恢复 |
| **3. 本机定时全量备份** | `scripts/backup-local.js` | Windows 计划任务或手工 `node scripts/backup-local.js [keep]` | `dataDir('backups')/aurabot-backup-YYYYMMDD-HHMM.zip` | 复用 `createBackup`（不碰网络、不推云端）；仅清理 `aurabot-backup-*.zip`，默认保留最新 **30** 份（不动 `pre-restore-*` 和仅配置包） | 同「1. 一键备份」（在面板选路径或导入恢复） |
| **4. 一次性启动快照** | `scripts/snapshot-start.js` / `snapshot-diff.js` / `snapshot-prune.js` + `createSnapshot` | 调试前运行 `npm run test:start`（或 `snapshot:start`）；结束后 `snapshot:diff` / `snapshot:prune` | **数据目录之外**：默认 `~/.dsh/aurabot-snapshots/`（可用 `AURABOT_SNAPSHOT_DIR` 覆盖）+ `latest.json` | 备份失败则拒绝启动 DSH；独立于 `dataDir`，删空 `plugins-data/aurabot` 也不丢失 | 面板「系统 → 备份 → 从路径恢复」整包恢复（不做按文件选择性恢复） |

---

## 二、共同的一致性基线

四套机制（直接或通过 `createBackup` / `runArchive`）共用两项底层约束：
1. **记忆库加锁快照**：在 `captureMemoryBackup()`（`BEGIN IMMEDIATE` 事务临界区）内取记忆库字节流，避免复制出一半新、一半旧的 SQLite 库文件。
2. **统一排除规则 `shouldSkip`**：`backups`、`.restore*`、`logs`、`tmp`、`voice-cache`、`archive`、`douyin/edge-profile`、`node_modules`、`memory.sqlite-shm` 等不进包；带 `.aurabot-source.json` 的市场模块只记录模块名，恢复时按名单重装。

---

## 三、选型决策速查

- **怕新功能 / 外部脚本把真实数据改坏，测试前垫底**：用 `npm run test:start`（启动快照，写到数据目录外，测试后可 `npm run snapshot:diff` 核对）。
- **防本机误删/改坏配置，需要每天零配置自动留 30 天备份**：用 Windows 计划任务跑 `scripts/backup-local.js`。
- **换电脑迁移 / 抗本地坏盘，需要外送异地**：用面板「云备份」（Gitee 私有仓 / WebDAV）或导出「长期归档」zip。
- **长期低冗余保存每天历史版本 / 小盘服务器配合家用电脑增量拉取**：启用 `extensions/archive`（本机选 `local` 配 GFS 留存；小盘服务器选 `serverOnly` + 家用电脑定时跑 `pull.mjs`）。
