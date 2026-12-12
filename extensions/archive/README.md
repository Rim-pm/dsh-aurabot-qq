# 长期归档（`extensions/archive`）

内容寻址去重归档扩展：按文件 SHA-256 去重存储、支持 GFS（日/周/月）快照淘汰、按任意历史日期导出标准恢复包，以及面向小磁盘服务器的跨机 Pull 同步。

## 两种使用模式

### 1. 本机归档模式（`mode = local`）

- 默认将对象库放在 `<dataRoot>/archive/`（也可通过 `archiveDir` 改到其它大盘 / NAS 路径）。
- 自动跳过日志、缓存、`node_modules`、`memory.sqlite-shm` 与市场模块源码，并通过 `captureMemoryBackup()` 对 SQLite 记忆库取加锁一致性快照。
- 默认开启 `autoPrune`（14 天每日 + 8 周每周 + 12 月每月），淘汰旧快照后自动回收无引用孤儿对象。
- 在扩展面板点击任意历史日期的「导出该日 zip」，生成的压缩包可在主面板「系统 → 备份」直接导入恢复。

### 2. 服务器轻盘 + 家用电脑增量拉取（`mode = serverOnly`）

当 RimBot 部署在磁盘有限的服务器时：

1. **服务器端**：在扩展设置将运行模式切换为 `serverOnly`（仅同步服务），填写 `syncToken`（或复用「扩展 → 联动」Bearer 密钥）。服务器不会囤积 `archive/objects/`，零常驻磁盘占用。
2. **家用电脑端**：只需 Node.js ≥ 22（无需安装 DSH / Aurabot），定时运行：

```powershell
node extensions/archive/scripts/pull.mjs pull --url https://你的服务器 --token 你的密钥 --dir D:\RimBot-Archive
```

   - 拉取期间服务端在内存保持 SQLite 一致性快照；家用电脑只下载本地 `objects/` 缺失的对象（未改动文件自动跳过），拉完自动关闭服务端会话并执行 GFS 淘汰与 GC。
3. **离线导出恢复**：需要迁移或恢复时，在家用电脑执行：

```powershell
node extensions/archive/scripts/pull.mjs export --dir D:\RimBot-Archive --date 2026-12-12 --out D:\RimBot-Exports
```

   然后将生成的 `.zip` 上传到服务器「系统 → 备份」导入恢复即可。

## 安装与测试

```powershell
# 安装或同步到运行目录
npm run sync-ext -- archive
# 或直接安装：node extensions/archive/scripts/install.mjs

# 仅跑本扩展离线测试
cd extensions/archive && npm test
```
