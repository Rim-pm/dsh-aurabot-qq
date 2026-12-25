# 抖音 / B站链接转存 (`douyin-save` v1.0.0)

Aurabot 扩展模块：纯 Node.js ESM 实现，**零外部容器、零 Python/Docker 进程、跨平台安装即用**。  
主人发来**抖音**或**B站**链接时，自动解析并把无水印**视频**、**图集**或**原声 BGM** 发回 QQ；支持**多 P 选流**、**直播间 / 主页识别**、**热评读取**、**本地最近记录重发**，并软依赖宿主内置模块 `video-understand` 提供视频文字稿转写。

---

## 支持的链接格式

| 平台 | 支持形态 | 说明 |
|---|---|---|
| 抖音 | `v.douyin.com/…` 短链、`douyin.com/video/…`、`douyin.com/note/…`、`douyin.com/slides/…`、`iesdouyin.com/share/…`、`?modal_id=…` | 自动展开短链并去水印，播放直链自动补 `line=1` 国内备选线路；媒体下载带 15 秒空闲断流超时自动切线；图集单次最多发 9 张，webp 自动转 jpg |
| 抖音直播 / 主页 | `live.douyin.com/…`、`webcast/reflow/…`、`douyin.com/user/…` | 返回直播间状态 / 主页简介卡片，不再笼统报错 |
| B 站 | `b23.tv/…`、`bili2233.cn/…` 短链、`bilibili.com/video/BV…`、`/video/av…`、`m.bilibili.com/…`、`?p=N` | 精准识别分 P；按 `maxMB` 自适应选流（优先免合并直链，DASH 走 `ffmpeg` 合并） |
| B 站直播 / UP 主 | `live.bilibili.com/…`、`space.bilibili.com/…` | 返回开播状态、人气与 UP 主粉丝/作品简介 |

---

## 使用方式

### 1. 对话工具（仅主人私聊 `full` 权限可见）

| 工具 | 作用 |
|---|---|
| `douyin_save` | 转存视频 / 图集到当前聊天；直播间 / 主页返回状态卡片 |
| `douyin_bgm` | 提取原声 / BGM，短音发语音条，超长或不支持时发音频文件 |
| `douyin_transcript` | 获取视频文字稿（B 站先免费拉字幕，其余走 `video-understand` ASR） |
| `douyin_comments` | 读取视频热评（带点赞数；抖音受风控拦截时给出降级提示） |
| `douyin_look` | 静默查看富元数据、文字稿、热评与图集缩图，不向聊天刷文件 |

### 2. 确定性命令（`/dy` / `/抖音`）

- `/dy <链接>`：直接转存视频 / 图集
- `/dy bgm <链接>`（也支持 `/dy 音乐 <链接>`、`/dy 原声 <链接>`）：提取原声 BGM
- `/dy 转写 <链接>`：提取并发送文字稿
- `/dy 评论 <链接>`：读取前 N 条热评
- `/dy ban <群号或QQ>` / `/dy unban <群号或QQ>` / `/dy bans`：快捷管理群聊下载黑名单（仅主人）

### 3. 自动触发与群聊规则

- **私聊自动转存**（设置 `auto`，默认关）：主人私聊发链接即自动转存；若句子包含「转写 / 评论 / BGM / 原声」自动让路给模型；同一链接 2 分钟内不重复发（说「再发一遍」放行）。
- **群聊 `@` 下载**（设置 `groupAuto`，默认关）：支持三种触发方式——同条直接带链接并 `@` 说「下载 / 发我 / 存一下」、先发链接同人 30 分钟内再 `@` 说下载、或引用带链接的历史/他人消息再 `@` 说下载；支持 `groupBlacklist`（群号或 QQ）。
- **纯下载群**（设置 `groupDirectGroups`，默认空）：填写群号（空格或逗号分隔）后，不依赖 `groupAuto`；这些群里任何人 `@` 她并提供抖音 / B站链接（同条带链、引用带链消息，或发链后紧接着裸 `@` / 说下载词）即直接下载发群，无需说关键词；其余消息保持静默且返回 `{ handled: true, noMemory: true }`，不进入聊天流水、记忆或空间日记。建议同时在面板「聊天 → 群聊」把该群设为「仅模块」，关闭戳一戳等默认互动。
- **非白名单群默认纯下载**（设置 `groupDefaultDirect`，默认关）：开启后通过 `onebot` 原始事件监听未进白名单的群，无需手工加群即可让 `@` 发链直接下载发群，且不触发 AI 聊天、记忆、日记或污染最近 50 条历史；内置 60 秒同群同链去重、每群每小时上限（`groupDefaultMaxPerHour`）、全局群下载并发闸（`groupMaxConcurrent`）及首次触发/入群私聊提醒主人（`groupDefaultNotifyOwner`，附 `/dy ban <群号>` 快捷拉黑命令）。

### 4. Web 面板

面板包含三张卡片：
1. **环境自检**：查看内置解析引擎状态、`ffmpeg` 探测路径、`video-understand` 启用状态、可选 Cookie 与今日计数；
2. **试看一条链接**：只读预览富元数据、封面/图集缩略图、BGM 信息、文字稿与热评；
3. **最近记录**：回看最近 50 条记录并一键重发到原聊天。

---

## 配置项与可选依赖

| 设置项 | 默认值 | 说明 |
|---|---|---|
| `auto` / `groupAuto` | `false` / `false` | 私聊自动转存 / 群聊同人 `@` 下载开关 |
| `groupDirectGroups` | `""` | 纯下载群群号列表（空格或逗号分隔）：`@` 发链免关键词即下，其余消息静默且不记流水 |
| `groupDefaultDirect` | `false` | 非白名单群默认纯下载开关（通过 `onebot` 旁路，不改白名单、不记记忆和历史） |
| `groupDefaultMaxPerHour` | `20` | 非白名单默认群每群每小时下载上限（`0` = 不限） |
| `groupMaxConcurrent` | `2` | 所有群共享下载并发上限（超出排队，队满跳过） |
| `groupDefaultNotifyOwner` | `true` | 非白名单群首次触发或机器人入群时私聊提醒主人 |
| `groupBlacklist` | `""` | 群号或 QQ 黑名单，空格或逗号分隔 |
| `videoMode` | `"video"` | `video`（视频消息，失败改文件）或 `file` |
| `bgmMode` | `"auto"` | `auto`（短音语音条，长音文件）/ `voice` / `file` |
| `maxImages` | `9` | 图集单次发送上限（1~9） |
| `maxMB` | `200` | 视频体积上限（MB），B 站选流同步参考该值 |
| `ffmpeg` | `""` | 留空自动探测（宿主 → 全局配置 → `PATH` → 常见目录） |
| `douyinCookie` / `biliCookie` | `""` | **可选项**，仅存本机；免登录可解析视频/图集，遇评论风控或需高画质时再填 |
| `readAuto` / `quietRead` | `false` / `false` | 是否允许模型主动读稿/评论；是否默认静默返回给模型 |
| `transcriptChars` / `commentCount` | `6000` / `10` | 长文转 txt 文件阈值 / 热评条数 |
| `lookComments` / `lookTranscript` / `lookImages` | `0` / `true` / `3` | `douyin_look` 默认参数 |

> **软依赖说明**：`video-understand` 为可选内置模块（`requires: []`）。未启用时不影响安装及视频/图集/BGM/评论/B 站字幕功能，仅视频语音转写会提示用户在面板「已安装」页开启 `video-understand`。

---

## 访问网址清单

本扩展仅在用户主动触发解析、试看、转存或读取评论时请求以下公开平台域名及其 CDN：

- **抖音域名**：`v.douyin.com`、`www.douyin.com`、`www.iesdouyin.com`、`live.douyin.com`、`webcast.amemv.com`、`ttwid.bytedance.com`（免登录自动获取匿名访客 `ttwid`）及抖音返回的视频/音频/图片 CDN（如 `aweme.snssdk.com`、`*.douyinpic.com`、`*.byteimg.com`、`*.amemv.com` 等）
- **B 站域名**：`b23.tv`、`bili2233.cn`、`www.bilibili.com`、`api.bilibili.com`、`api.live.bilibili.com`、`space.bilibili.com` 及 B 站媒体/字幕 CDN（如 `*.bilivideo.com`、`*.hdslb.com`）

---

## 能力声明与数据隐私边界

`module.json` 声明的能力如下：

- `network`：通过 Node.js 原生 `fetch` 请求上述抖音 / B 站公开接口与媒体 CDN；
- `filesystem`：向模块专用目录 `modules-data/douyin-save/` 读写 `douyin-saved.json`（今日计数）与 `history.json`（最近 50 条历史），以及在聊天工作区 `_douyin_tmp` / `_tmp_asr` 落盘临时媒体文件（发送或转写完成后在 `finally` 中立即删除）；
- `process`：在本地可用时调用 `ffmpeg` 完成图集 `webp → jpg` 转码、B 站 DASH 音视频合并与 BGM 音频转码；
- `plugin-config`：只读 `api.config()` 获取 `ownerQQ`、`workspaceDir` 与宿主 `bili.ffmpegPath`；
- `plugin-internals`：读取 `api.core.onebot`（发送视频消息）、`api.core.hub.canSeeImages`、`api.core.http.body`、`api.core.media.ffmpegPath` 与 `api.lib('core/img.js')`（缩图与附件登记）。

**隐私边界**：所有数据与可选 Cookie 均只保存在本地运行目录，不上传至任何第三方中转服务器；测试与面板预览不向 QQ 会话写入消息。
