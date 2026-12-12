# B站观察者 (`bili-gzr` v2.0.0)

彻底解耦的 Aurabot B 站观察者扩展：纯 Node.js ESM 实现，**零宿主内部库引用、零第三方运行时依赖、独立设置与独立数据目录**，可在原版 Aurabot 1.3.0+ 或本 fork 直接安装并离线测试。

> **⚠️ 原版 Aurabot 用户必读（防双实例冲突）**  
> 本扩展有意使用 `bili-gzr` 作为模块 ID（不覆盖原版内置 `bili`）。  
> **如果你使用的是原版 Aurabot，安装或启用 `bili-gzr` 之前，请先在面板「已安装」页关闭内置 `bili` 模块**，避免两套模块同时刷同一个 B 站账号并抢占配额。

---

## 核心能力（纯观察者）

只看只记，不评论、不回评论、不发弹幕、不改签名或头像，账号对外不产生任何公开内容；网络写操作**仅保留两类私有写入**：

- **点赞**（`likeVideo`）：仅对模型判定为「值得看（`worth`）」的视频点赞，默认每日上限 `5` 条；
- **收藏**（`favVideo`）：`worth` 进收藏夹 A、`ok` 进收藏夹 B，默认每日上限 `10` 条。

### 对话工具

| 工具 | 权限边界 | 作用 |
|---|---|---|
| `bili_watch` | 全聊天（`subsOnly=false` 时提供） | 读取指定链接 / BV / `b23.tv` 视频的标题、简介、字幕、热评、弹幕与抽帧画面 |
| `bili_subscribe` | **仅主人**（`turnSendersAllOwner` + `level === 'full'` 兜底） | 按 UID、主页链接、动态链接或昵称订阅 UP 主动态，支持类型/正则过滤 |
| `bili_unsubscribe` | **仅主人**（同上） | 取消订阅指定 UP 主 |
| `bili_subs` | 全聊天 | 查看当前订阅的 UP 主列表与最近一次拉取状态 |
| `qq_send_shot` | **仅主人**（`subsOnly=false` 时提供） | 从本地截图库挑一张或按关键词发送视频截图到当前聊天 |
| `qq_list_shots` | **仅主人**（`subsOnly=false` 时提供） | 查看本地截图库里的可用帧列表 |

### Web 面板卡片

设置表单由宿主原生 `settings` 与扩展 `panel.js` 共用同一份 `draftSettings` / `setSettings` 草稿，点击页面底部「保存设置」统一落盘：

1. **观察者状态与自检**：Cookie 登录核验、内置 `bili` 冲突提醒、`ffmpeg` 探测路径、`video-understand` 启用状态、今日计数与手动「现在刷一轮」；
2. **模型与收藏夹**：独立选择「刷 B 站用的模型」（拦截后台 `system:bili` / `system:ext-bili-gzr` 会话）与双档位收藏夹；
3. **订阅 UP 主动态**：添加/删除订阅、立即轮询、每号「AI 摘要 / 原样转」与提示词、最多 5 条判定例子、判定模型选择与最近判定记录；
4. **截图库 / 它刷过的视频 / 今天的日报 / ta 刷过什么**：截图分页预览与删除、按档位筛选历史、按日期切换日报（保留 90 天，月归档存 `digest/`）。

---

## 安装与从旧版迁移

### 1. 安装

在 `extensions/bili-gzr` 目录执行：

```sh
npm run install:module
```

默认安装到 `~/.dsh/plugins-data/aurabot/modules/bili-gzr`（遵守 `DSH_HOME`、`AURABOT_DATA_DIR`）。

### 2. 无损迁移与旧副本切换

首次启动时，`lib/migrate.mjs` 会执行一次性只读无损迁移（完成后写入 `.migrated.json` 幂等标记，**绝不删改任何旧配置或旧文件**）：

- 若旧 `cfg.bili` 存在：将未自定义的配置项（含 `sessdata` / `biliJct`）迁入 `ext['bili-gzr']`，将订阅列表迁入 `subs.json`，将 `buvid3` / `buvid4` / `dedeUserId` 迁入 `device.json`；
- 若根数据目录（或 `modules-data/bili-observer/`）存在 `bili.json`、`bili-seen.json`、`bili-subs.json`、`bili-reports/`、`bili-digest/`、`bili-shots/`，在目标不存在时只读复制到 `modules-data/bili-gzr/`。

**从 `bili-observer` 升级提示**：切换前请先停用或移走 `~/.dsh/plugins-data/aurabot/modules/bili-observer`，再启用 `bili-gzr`，避免两套扩展同时轮询和刷号。

---

## 软依赖与可选项

- **`video-understand`**（`requires: []`）：开启 `transcribe` 且视频无自带字幕时，优先调用 `api.use('video-understand')` 转写文字稿；未启用时自动尝试宿主 `local.asr`（需同时有 `ffmpeg`），两者皆不可用则静默跳过。
- **`ffmpeg` + 视觉模型**：开启 `vision` 时抽取关键帧并用 `api.ask` 描述画面；未检测到 `ffmpeg` 或模型明确不支持图片时自动退回纯文本流程。

---

## 访问网址清单

本扩展仅在用户启用或主动触发看视频 / 订阅轮询时，通过 Node.js 原生 `fetch`（或 `ffmpeg` 拉流抽帧）访问以下 B 站域名及其 CDN：

- **B 站主站与 API**：`www.bilibili.com`、`api.bilibili.com`、`b23.tv`、`space.bilibili.com`、`t.bilibili.com`
- **B 站媒体与静态资源 CDN**：`*.bilivideo.com`、`*.bilivideo.cn`、`*.hdslb.com`（抽帧前均经 `assertPublicUrl` 校验，拦截本机回环与内网 IP）

---

## 能力声明与数据隐私边界

`module.json` 声明的 5 项能力边界如下：

- `network`：仅用于请求上述 B 站接口与媒体/图片 CDN；
- `filesystem`：所有状态与产物均落在模块专属目录 `modules-data/bili-gzr/`（`state.json`、`seen.json`、`subs.json`、`subs-state.json`、`device.json`、`reports/`、`digest/`、`shots/`、`audio/` 临时转写文件并在 `finally` 清理），迁移时仅对旧目录只读复制；
- `process`：在本地 `ffmpeg` 可用时启动只读抽帧/抽音轨子进程（带超时控制与代理失败直连重试）；
- `plugin-config`：通过标准 `api.settings()` / `api.saveSettings()` 读写扩展自身设置（`sessdata` 与 `biliJct` 声明为 `password` 自动脱敏），只读读取 `api.config()` 的 `ownerQQ`、`ownerName`、`dryRun`、`speakUp`、`cost` 与迁移源 `bili`；
- `plugin-internals`：软探测 `api.core.hub.turnSendersAllOwner` / `feedChatId` / `runSystemTurn`、`api.core.media.ffmpegPath`、`api.core.listModels`、`api.core.local` 与 `api.core.http`（缺失时均安全降级）。

---

## 离线测试

在 `extensions/bili-gzr/` 目录独立运行（零宿主依赖、不联网）：

```sh
npm test
```
