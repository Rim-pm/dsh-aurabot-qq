# RimBot 手机控制台 App 开发规格

> 目标：给手机 App 一份「本项目有什么、怎么调、哪些能给手机看/改」的完整依据。
> 本文以 2026-12-04 本机运行配置为快照；配置会变，接口契约以代码为准。
> 所有示例中的 QQ 号、token、Cookie、密码均为占位符，不要写进仓库。

---

## 0. 结论摘要

1. **App 不要直接接 Web 管理面板的 `/aurabot/api/*`。** 管理面默认只许本机，且包含密钥、装模块、跑脚本、恢复备份等高风险能力。
2. **App 应该接独立扩展 `mobile-console` 的开放接口** `/aurabot/api/ext/mobile-console/*`（以及可选的宿主 `/aurabot/api/open/think|events`）：它用 `Authorization: Bearer <bridge token 或独立密钥>` 鉴权，跨机可用，不受本机闸限制。契约细节见 [MOBILE-CONSOLE-ARCHITECTURE.md](MOBILE-CONSOLE-ARCHITECTURE.md)。
3. 现有开放接口已经覆盖：状态、心情、收发统计、人格、记忆统计、表达、平台、系统、日志、发消息、切人格、建备份，以及记忆/表情/图库/生图/小本本/OAS 的扩展级接口。
4. **不是「没有不适合开放的」**。密钥读取、任意代码执行、模块安装/热重载、备份恢复、权限授予、账号资料修改、SnowLuma 进程控制等，都不应放进手机 App。详见第 6 节分级。
5. 建议 App 定位为「随身控制台 / 陪伴面板」，而不是「远程管理员 Shell」：只读为主 + 少量低风险写操作 + 明确二次确认。

---

## 1. 当前运行快照（本机）

| 项 | 值 |
|---|---|
| 总开关 | `enabled=true` |
| 试运行 | `dryRun=false` |
| 调试 | `debug=false` |
| QQ 网关 | `gateway=snowluma` |
| 面板监听 | `dsh web --host <本机/Tailscale 地址>`（见 `.local/rimbot.json`，该文件不入库） |
| 管理面远端 | `security.panelRemoteAccess=false`（面板仍只许本机） |
| 开放接口 | `bridge.http=true`，token 已生成，`bridge.allowTargets=whitelist` |
| 群白名单 | 1 个群，且该群是「仅模块」模式 |
| 私聊白名单 | 空（主人始终可私聊） |

> 关键点：面板本机闸不放开，App 照样能用——因为 `/aurabot/api/open/*` 是显式豁免前缀，走 Bearer 鉴权。**不需要也不建议**为了 App 打开 `panelRemoteAccess`。

---

## 2. 已启用模块清单

### 2.1 判定口径

- **加载开关**：`modules.<id>.enabled`，缺省为开。关掉后模块不加载、路由/工具/命令都不在。
- **功能开关**：模块自己的 `config.<id>.enabled` 或 `config.ext.<id>.enabled`。加载着但功能关，面板仍可能显示「模块关」。
- 内置模块没有 `panel.js`，走客户端原生页签；扩展/社区模块可带 `panel.js`。
- 当前配置只显式写了少数 `modules` 键，其余按默认「开」。

### 2.2 内置模块（`src/modules/index.js` BUILTINS）

| id | 名称 | 加载开关 | 功能开关 | 当前状态 | 主要控制面 | App 可读 |
|---|---|---|---|---|---|---|
| `stickers` | 表情包 | `modules.stickers` | `stickers.enabled` | 开 | 面板「表情包」/ QQ 工具 / App 开放接口 | ✅ `/ext/mobile-console/stickers` |
| `voice` | 语音 | `modules.voice` | `voice.enabled` | 开 | 面板「语音」/ 聊天中枢 | 部分（`/ext/mobile-console/expression`） |
| `mood` | 心情 | `modules.mood` | `mood.enabled` | 开 | 面板「心情」/ `/mood` 命令 | ✅ `/ext/mobile-console/overview` |
| `memory` | 记忆 | `modules.memory` | `memory.enabled` | 开 | 面板「记忆」/ QQ 工具 / App | ✅ `/ext/mobile-console/memories` 等 |
| `qq-tools` | 基础 QQ 工具 | `modules.qq-tools` | — | 开 | 仅模型工具（发消息/文件/读流水） | ❌ 不直接开放 |
| `qq-api` | QQ 接口 | `modules.qq-api` | `qqApi.enabled` | 开 | 仅模型工具（118 个 OneBot 动作） | ❌ |
| `imagegen` | 生图 | `modules.imagegen` | `imageGen.enabled` | **关** | 面板「生图」/ App 开放接口 | ✅ 图库/画图（功能关时返回未配置） |
| `diary` | 空间日记 | `modules.diary` | `diary.enabled` | 开 | 面板「空间日记」/ `/diary` 命令 | 部分（`/ext/mobile-console/platforms` 的 qzone） |
| `qzone-social` | 空间互动 | `modules.qzone-social` | `qzoneSocial.enabled` | 开 | 面板「空间日记 → 空间互动」 | 部分（同上） |
| `purpose` | 目的引擎 | `modules.purpose` | `ext.purpose.enabled` | 开 | 面板「目的引擎」/ 主动私聊 | 部分（状态未单独开放） |
| `autotelic` | 自驱引擎（实验） | `modules.autotelic` | `ext.autotelic.enabled` | **开（实验）** | 面板「自驱引擎」 | ❌ 不建议开放 |
| `song` | 翻唱 | `modules.song` | `song.enabled` | **关** | 面板「翻唱」/ `/sing` | 部分（`/ext/mobile-console/expression`） |
| `profile` | 改资料 | `modules.profile` | `profilePerms.*` | 开 | 权限页 / QQ 工具 | ❌ |
| `contacts` | 好友与白名单 | `modules.contacts` | `profilePerms.*` | 开 | 权限页 / QQ 工具 | ❌ |
| `video` | 生视频 | `modules.video` | 按 provider 就绪 | 开（未配置） | 面板「视频」/ 模型工具 | ❌ |
| `image-recovery` | 图片上下文恢复 | `modules.image-recovery` | — | 开 | 内部会话事件 | ❌ |
| `input-rejection-notice` | 连续输入拒绝提醒 | `modules.input-rejection-notice` | — | 开 | 内部，仅提醒主人 | ❌ |
| `video-understand` | 视频理解 | `modules.video-understand` | `ext.video-understand.enabled` | 开 | 内部能力 / 其他模块调用 | ❌ |

### 2.3 已安装的用户模块 / 扩展（数据目录 `modules/`）

| id | 名称 | 版本 | 加载/功能状态 | 作用 | 主要控制面 |
|---|---|---|---|---|---|
| `bili-gzr` | B 站观察者 | 仓库扩展 | 加载开；`ext['bili-gzr'].enabled=true` | 只看不写：看视频/字幕/热评/弹幕，定时刷、订阅 UP、私聊分享、点赞收藏 | 面板「B 站观察者」/ `/aurabot/api/ext/bili-gzr/*` |
| `douyin-save` | 抖音 / B 站链接转存 | 仓库扩展 | 加载开；`ext.douyin-save.auto=true`、`groupAuto=true` | 下载视频/图集发回 QQ，按需转写/读评论 | 面板「抖音」/ `/ext/mobile-console/platforms` 聚合 |
| `weather` | 天气 · 早安 | 仓库扩展 | 加载开 | 主人私聊注入天气，早安提醒 | 面板「天气」/ `/天气` |
| `heybox` | 刷小黑盒 | 1.6.3 | 加载开；`heybox.enabled=true` | 逛小黑盒、点赞/评论/发帖、扫码登录 | 面板「小黑盒」 |
| `group-admin` | 群管 | 1.1.1 | 加载开 | 禁言/踢人/头衔/公告/全体禁言 | 面板「聊天 → 群管」/ QQ 指令 |
| `little-notes` | 小本本 | 1.2.2 | 加载开；`ext.little-notes.enabled=true` | 按人按事记事、每晚整理、到点提醒 | 面板卡片 / `/ext/mobile-console/little-notes/*` |
| `livin` | 过日子 | 1.2.3 | 加载开；`ext.livin.enabled=false` | 自己挑乐子（刷抖音/游戏/逛 B 站/写小说） | 面板卡片；当前功能关 |
| `love-mode` | 快来跟我恋爱吧 | 1.5.0 | 加载开 | 六种关系模式、画像、自动匹配 | 面板卡片 |
| `meme-wiki` | 梗百科 | 0.2.7 | 加载开；`ext.meme-wiki.enabled=true` | 本地梗库，聊天命中注入上下文 | 面板卡片 |
| `real-life` | 生理模块 | 1.4.1 | **加载关**（`modules.real-life=false`） | 作息/睡眠/饥饿/生理周期/自主模式 | 面板卡片；当前不运行 |

> `.sync-backup` 是同步备份目录，不是模块。

### 2.4 当前明确关闭 / 未就绪

- `imageGen.enabled=false`：生图功能关（App 调画图会返回「画图服务还没配好」）。
- `song.enabled=false`：翻唱关。
- `douyin.enabled=false`：内置抖音页签关；但 `douyin-save` 扩展的自动转存是开的，二者不是同一个东西。
- `livin` 模块加载着，但 `ext.livin.enabled=false`。
- `real-life` 模块被 `modules.real-life=false` 关掉。
- `video` 模块加载着，但 provider 未配置，实际不可用。

---

## 3. 控制面全景

### 3.1 四条通道

| 通道 | 入口 | 鉴权 | 适合手机 App？ |
|---|---|---|---|
| Web 面板（管理面） | `/aurabot/api/*` | 本机闸 + Host 白名单 + CSRF | ❌ 默认不可跨机；风险大 |
| 开放接口 | `/aurabot/api/open/*` | `Authorization: Bearer <bridge token>` | ✅ 推荐 |
| 手机控制台扩展 | `/aurabot/api/ext/mobile-console/*` | 同上（支持独立 token 或复用 bridge） | ✅ 推荐 |
| QQ 命令 | QQ 私聊/群 | 主人/白名单/委派 | ✅ 作为兜底，不作为 App 主通道 |

### 3.2 鉴权与网络

- 所有 `/open/*` 都走 `bridge.authorized(req)`：
  - 支持 `Authorization: Bearer <token>`
  - 也支持 `x-aurabot-token: <token>` 和 `?token=`（**App 不要用 query，避免进日志**）
- 失败返回 HTTP 200 `{ ok:false, code:401, message:'密钥不对…' }`；图片接口返回 HTTP 401 空体。
- `bridge.http` 关掉时所有开放接口返回 401 语义。
- 管理面 `security.panelRemoteAccess=false` 不影响开放接口。
- 建议 App 只走 HTTPS（反向代理或 Tailscale/WireGuard），不要把 3080 直接暴露公网。

### 3.3 错误信封

```json
{ "ok": false, "code": 401, "message": "密钥不对（请求头 Authorization: Bearer 密钥）" }
```

- `ok:true` 也可能只是「请求被接受」，例如 `/open/send` 的 `status` 才是真实发送结果。
- `code` 常见：`401` 密钥、`400` 参数、`404` 不存在、`409` 版本冲突、`413` 太大、`429` 限流。
- 模块没开/没装：`{ ok:false, moduleOff:true, message:'这个功能所在的模块没开…' }`。

---

## 4. 现有 App 接口契约

Base：`https://<host>/aurabot/api`

### 4.1 核心聚合（只读）

| 方法 | 路径 | 说明 | 关键返回 |
|---|---|---|---|
| GET | `/ext/mobile-console/info` | 运行状态、在线、登录号、模块清单 | `version, startedAt, online, login, enabled, dryRun, mood, modules[{id,name,running}]` |
| GET | `/ext/mobile-console/overview` | 首屏聚合 | `mood{value,label,reason,emotionTop}`, `outbox{count,oldestAt,unavailable}`, `stats{received,sent,voice,stickers,errors,day}` |
| GET | `/ext/mobile-console/self` | 当前人格 + 记忆摘要 | `persona{id,name,tags,chars,body}`, `prefs{voiceEngine}`, `memory{count,lastConsolidate}` |
| GET | `/ext/mobile-console/memory` | 记忆统计 | `count,archived,auto,events,lastConsolidate,vectorReady,vectorMode,assoc` |
| GET | `/ext/mobile-console/expression` | 表达概览 | `stickers{count}`, `song{enabled,ready,current,queue}`, `image{enabled,reason}`, `voice{edgeInstalled}` |
| GET | `/ext/mobile-console/platforms` | 平台概览 | `qzone{count,lastRun,history,report(approx)}`, `douyin{perms,todaySaved,queue,queueAt}`, `heybox{perms,enabled,intervalHours,maxRunsPerDay,perRun,likeDaily,commentDaily,maxPostsPerDay}` |
| GET | `/ext/mobile-console/system` | 系统/设置/备份 | `endpoint{httpUrl,wsUrl}`, `modules{total,running}`, `backup{last,count,running,done,total}`, `settings{privateWhitelist,groups[{id,mode}],memberFilter,dangerConfirm}` |
| GET | `/ext/mobile-console/logs?limit=&level=&area=` | 日志尾巴 | `entries[]`（limit 1–500） |
| GET | `/open/events?after=&limit=` | 事件轮询 | `seq`, `list[{seq,at,type,chatId,userId,nickname,text/reply}]` |

> `/open/app/overview` 等六个接口内部共用 `overview()`，有 2 秒 TTL 缓存；App 首屏可以并发拉，但不要高频轮询同一组。

### 4.2 核心写操作

| 方法 | 路径 | 说明 | 请求 | 返回 |
|---|---|---|---|---|
| POST | `/ext/mobile-console/send` | 让机器人发一条消息 | `{target?:'private:QQ'|'group:群号', text}`；不填 target 发主人 | `{ok,status:'sent'|'dryrun'|'disabled',message}` |
| POST | `/open/think` | 走人格想一轮，可选发送 | `{prompt, to?}` | `{ok,reply}` |
| POST | `/ext/mobile-console/persona/use` | 切换当前人格（本 App 本轮明确不做） | `{id}` | `{ok,current,message}`；限流 6/分 |
| POST | `/ext/mobile-console/backup/create` | 异步打包备份 | 无（可空 JSON） | `{ok,message}`；限流 3/分；进度看 `/ext/mobile-console/system` |

> `target` 受 `bridge.allowTargets` 限制：当前是 `whitelist`，只能发给主人/私聊白名单/群白名单。`disabled`/`dryrun` 时不会真发。

### 4.3 扩展内聚合接口（统一前缀 `/aurabot/api/ext/mobile-console/*`）

#### 记忆（`memory`）

| 方法 | 路径 | 参数 | 返回 |
|---|---|---|---|
| GET | `/ext/mobile-console/memories` | `q?`, `limit?`(默认 60，上限 200), `offset?` | `{ok,items,total,hasMore,stats}` |
| GET | `/ext/mobile-console/memory/graph-state` | 无 | 图状态（区域/聚类/最近同步） |
| GET | `/ext/mobile-console/persona/overview` | 无 | `{ok,list}` 人物概览 |

#### 表情包（`stickers`）

| 方法 | 路径 | 参数 | 返回 |
|---|---|---|---|
| GET | `/ext/mobile-console/stickers` | `limit?`(默认 40，上限 200), `offset?` | `{ok,items,total,hasMore,rev}` |
| GET | `/ext/mobile-console/sticker/image` | `md5` | 原图二进制；ETag/immutable |
| GET | `/ext/mobile-console/sticker/thumb` | `md5`, `w?`(160/320/480) | 缩略图；304 缓存 |
| POST | `/ext/mobile-console/sticker/rename` | `{md5,name?,tags?,rev?}` | `{ok,item,rev}`；409 冲突 |
| POST | `/ext/mobile-console/sticker/delete` | `{md5,fromQQ?,rev?}` | `{ok,rev}`；`fromQQ:true` 才连 QQ 收藏一起删 |
| POST | `/ext/mobile-console/sticker/delete-batch` | `{md5s[],fromQQ?,rev?}` | `{ok,removed,rev}` |
| POST | `/ext/mobile-console/sticker/upload` | `{data:base64,name?,tags?,toQQ?}`，≤8MB | `{ok,item,rev}`；上传限流 5/分 |

> 写接口限流：改名/删除 30/分，上传 5/分；`rev` 为库级内容哈希 `sha1:<16hex>`，用于乐观并发，冲突返回 409。

#### 生图（`imagegen`，当前功能关）

| 方法 | 路径 | 参数 | 返回 |
|---|---|---|---|
| GET | `/ext/mobile-console/gallery` | `limit?` | `{ok,items[]}`（含文件/URL） |
| GET | `/ext/mobile-console/gallery/image` | `file` | 图片二进制 |
| POST | `/ext/mobile-console/image/draw` | `{prompt,format?:'gif',shape?,size?,count?1-4,image?base64}` | `{ok,count,files,items[{file,url}],message}`；限流 3/分；只存图库，不发 QQ |

#### 小本本（`little-notes`，扩展适配）

社区模块本身只有面板本地路由；`mobile-console` 扩展在 `/ext/mobile-console/little-notes/*` 做适配，读写同一份 `modules-data/little-notes/notes.json`，社区模块不改。

| 方法 | 路径 | 参数 | 返回 |
|---|---|---|---|
| GET | `/ext/mobile-console/little-notes/overview` | 无 | `{ok,enabled,moduleOff,settings,notebooks,total,rev}`；模块没开也回 200 |
| GET | `/ext/mobile-console/little-notes/notes` | `chatId?`(缺省私聊), `q?`, `kind?`, `about?`, `day?`, `includeDeleted?`, `limit?`(40/100), `offset?` | `{ok,items,total,hasMore,rev}` |
| POST | `/ext/mobile-console/little-notes/add` | `{chatId,text,kind?,about?,tags?,important?,due?}` | `{ok,entry,rev,evicted}` |
| POST | `/ext/mobile-console/little-notes/delete` | `{chatId,id,rev?}` | `{ok,gone:true,item,rev}` |
| POST | `/ext/mobile-console/little-notes/restore` | `{chatId,id,rev?}` | `{ok,gone:false,item,rev}` |
| POST | `/ext/mobile-console/little-notes/pin` | `{chatId,id,rev?}` | `{ok,important,item,rev}` |
| POST | `/ext/mobile-console/little-notes/lock` | `{chatId,id,rev?}` | `{ok,locked,item,rev}` |

- `rev` 是文件内容哈希 `sha1:<16hex>`；条目写带旧 `rev` 回 409 + 当前 `item`；`add` 不带 `rev`。
- `kindLabel`、`dueState`、群本 `label` 都由服务端给；`label` 不返回完整群号。
- 写接口限流：`add` 20 次/分/IP，其余四条合计 30 次/分/IP；429 带 `retryAfter` 秒。
- 设置只读；不提供改配置、手动整理、手动提醒、硬删、改正文。

### 4.4 管理面接口（**App 不要接**）

`/aurabot/api/` 下除 `/open/`、`/ext/`、`/asset/` 外，默认都是管理面：本机闸 + Host 白名单 + CSRF。代表性高风险：

- `/save`、`/panel/config`、`/state`：完整配置与密钥标志。
- `/snowluma/password`、`/bridge/token`、`/panel/pet/client-package`：直接读凭据。
- `/modules/*`、`/update/apply`、`/local/test`、`/workspace/move`：装代码/执行/搬目录。
- `/backup/restore-path`、`/backup/upload`、`/backup/remote/restore`：恢复/覆盖数据。
- `/permissions/*`：授予他人私聊/命令/能力。
- `/persona/delete`、`/sessions/reset`、`/qzone/delete`：删除/清空类。
- `/autotelic/*`、`/open/call`：任意模块函数/自驱执行。

---

## 5. App 信息架构与 UI 设计

### 5.1 推荐导航（5 个底部页签）

| 页签 | 内容 | 对应面板分组 |
|---|---|---|
| 概览 | 在线状态、心情、今日收发、待发队列、最近事件 | 概览 |
| 她 | 当前人格、记忆统计/检索、目的引擎、心情历史 | 人设 |
| 表达 | 表情库、图库、语音/翻唱状态 | 表达 |
| 平台 | 空间、抖音转存、小黑盒、B 站 | 平台 |
| 系统 | 模块状态、备份、日志、连接与密钥 | 系统 |

### 5.2 页面 → 接口映射

| 页面 | 首屏接口 | 交互 |
|---|---|---|
| 概览 | `/ext/mobile-console/overview` + `/ext/mobile-console/info` | 下拉刷新；事件流 `/open/events` 轮询 |
| 她 · 人格 | `/ext/mobile-console/self` | 只读；本轮不做人格切换 |
| 她 · 记忆 | `/ext/mobile-console/memory` + `/ext/mobile-console/memories` | 搜索 `q`、分页 `offset`；只读优先 |
| 她 · 人物 | `/ext/mobile-console/persona/overview` | 只读 |
| 她 · 心情 | `/ext/mobile-console/overview` | 当前值/标签；历史需后端补接口 |
| 表达 · 表情 | `/ext/mobile-console/stickers` + thumb/image | 分页、改名、删除、上传 |
| 表达 · 图库 | `/ext/mobile-console/gallery` + image | 分页、看图；画图需功能开 |
| 表达 · 语音/翻唱 | `/ext/mobile-console/expression` | 只读状态 |
| 平台 · 空间 | `/ext/mobile-console/platforms` | 只读统计/最近 |
| 平台 · 抖音 | `/ext/mobile-console/platforms` | 只读保存数/队列 |
| 平台 · 小黑盒 | `/ext/mobile-console/platforms` | 只读权限/频率 |
| 系统 · 模块 | `/ext/mobile-console/info` + `/ext/mobile-console/system` | 只读；启停留到本地面板 |
| 系统 · 备份 | `/ext/mobile-console/system` | 创建备份 `POST /ext/mobile-console/backup/create` |
| 系统 · 日志 | `/ext/mobile-console/logs` | 级别/区域筛选、自动刷新 |
| 系统 · 连接 | `/ext/mobile-console/info` | 显示在线/登录号/版本；不显示 token |

### 5.3 设计原则

1. **状态优先**：首屏先回答「她在不在、开没开、试运行吗、今天说了多少」。
2. **只读默认**：所有写操作都要明确入口 + 二次确认；删除/发送/花钱用红色/警示色。
3. **不显示密钥**：token、Cookie、密码、API Key 一律不展示；只显示「已设置/未设置」。
4. **失败可解释**：401 引导重新配对；429 退避；`moduleOff` 显示「模块未开启」而不是报错。
5. **移动适配**：底部导航、44pt 触控区、安全区、横屏只用于图库/日志；长列表分页/无限滚动。
6. **暗色优先**：深色背景 + 状态色（绿=在线、黄=试运行、红=关闭/离线、蓝=信息）。
7. **中文排版**：正文 15–17sp，行高 1.5；日志用等宽字体；数字用 tabular numerals。
8. **图片缓存**：缩略图优先（`/thumb`），原图按需；利用 ETag/immutable，避免重复下载。
9. **可访问性**：颜色不作为唯一状态表达；图标配文字；支持系统字体缩放。
10. **隐私**：记忆/人格/日志属于私密内容，建议 App 加生物识别锁；切后台遮罩截图。

### 5.4 刷新与实时

- 前台每 3–5 秒轮询 `/open/events?after=<seq>`，增量追加活动流。
- 概览/统计 15–30 秒刷新一次即可（后端有 2 秒 TTL）。
- 日志页 5 秒刷新；离开页面停止。
- 当前没有 SSE/WebSocket；如需实时推送，后端补 `/open/events/stream` 或 App 用本地通知。

### 5.5 建议技术栈

- **Flutter**：单代码库、性能稳、图片/图表/安全存储生态完整；适合长期做。
- **React Native + Expo**：如果团队更熟 Web/TS，迭代快；注意图片缓存和后台轮询。
- 不建议纯 WebView 套壳：安全存储、后台刷新、通知都受限。

---

## 6. 开放分级：哪些能给手机，哪些不能

### 6.1 分级定义

| 级别 | 含义 | 策略 |
|---|---|---|
| A 只读 | 状态、统计、列表、图片 | 默认开放（Bearer） |
| B 低风险写 | 发消息、切人格、建备份、表情改名/上传、画图 | 开放 + 二次确认 + 限流 |
| C 高风险写 | 删除、批量删、恢复、装模块、执行脚本、改权限 | **不开放给 App**，留本地面板 |
| D 凭据/管理 | token、密码、Cookie、API Key、面板安全设置 | **永不开放** |

### 6.2 明确不适合开放的内容

**D 级：凭据与管理面**
- `/snowluma/password`、`/snowluma/set-password`、`/bridge/token`、`/bridge/token/reset`
- `/panel/pet/client-package`（zip 内含 token）
- `/panel/config` 原始配置、`/state` 全量状态中的 secret 标志
- B 站 Cookie、抖音账号、网易云 Cookie、各家 API Key、WebDAV/Gitee token
- `security.panelRemoteAccess`、`trustedProxy`、`publicHostname`、网关 URL/token

**C 级：执行/安装/恢复/授权**
- `/modules/community/install|remove|update-all`、`/modules/reload|create|fork|simulate|tool`
- `/update/apply`、`/local/test`、`/workspace/move`
- `/backup/restore-path`、`/backup/upload`、`/backup/remote/restore`、`/archive/compact|export`
- `/permissions/*`（授予他人私聊/命令/能力）
- `/persona/delete`（带 withData）、`/sessions/reset`、`/qzone/delete`
- `/autotelic/*`、`/open/call`（任意模块函数）
- `/panel/pet/electron-install|launch|stop`、`/snowluma/start|stop|attach`
- `/avatar/sync-qq`、`/onebot/reconnect`

**B 级中需要克制的**
- `/ext/mobile-console/send`：只发白名单/主人；必须显示目标与「试运行/总开关关」状态。
- `/open/think`：会走模型、可能产生费用；建议仅主人私聊使用。
- `/ext/mobile-console/image/draw`：花钱；默认只存图库不发 QQ；限流 3/分；二次确认。
- 表情删除/批量删除：默认只删本地库，`fromQQ:true` 需额外确认。
- 人格切换：影响全局回复风格，需确认并提示「下一轮生效」；**本 App 本轮明确不做**。
- 备份创建：低风险但占磁盘；`/ext/mobile-console/system` 已回 `backup.running/done/total`，可显示进度。

### 6.3 建议的 App 开放白名单（v1）

**只读**
- `/ext/mobile-console/info`
- `/ext/mobile-console/overview|self|memory|expression|platforms|system|logs`
- `/open/events`
- `/ext/mobile-console/memories|memory/graph-state|persona/overview`
- `/ext/mobile-console/stickers|sticker/image|sticker/thumb`
- `/ext/mobile-console/gallery|gallery/image`
- `/ext/mobile-console/little-notes/overview|notes`

**写（需确认）**
- `/ext/mobile-console/send`（仅主人/白名单目标）
- `/ext/mobile-console/backup/create`
- `/ext/mobile-console/sticker/rename|upload`
- `/ext/mobile-console/sticker/delete|delete-batch`（默认 fromQQ=false）
- `/ext/mobile-console/image/draw`（功能开 + 限流 + 确认）
- `/ext/mobile-console/little-notes/add|delete|restore|pin|lock`（只软删；不改设置、不触发整理/提醒）

> 切换人设 `/ext/mobile-console/persona/use` 本 App 本轮明确不做，不列入白名单。

**不接**
- 其余 `/aurabot/api/*` 管理面全部不接。
- `/open/call`、`/open/think`（除非你明确要「远程让她想」；建议 v2 再评估）。

### 6.4 如果你坚持要远程管理

必须同时满足：
1. 反代 HTTPS + 额外认证（Basic Auth/OAuth）。
2. `security.panelRemoteAccess=true`。
3. `security.trustedProxy` 填反代地址，且反代追加 `X-Forwarded-For`。
4. `security.publicHostname` 填对外域名。
5. 只放行精确路径，不要整段 `/aurabot/api/*`。
6. App 端仍然不要把 token/密码放进普通存储。

> 即使这样，也不建议把 C/D 级能力做成 App 按钮。

---

## 7. 后端建议补充（按优先级）

1. **版本化 App API**：`/open/app/v1/*`，避免以后改契约破坏旧 App。
2. **作用域 token**：`read` / `write` / `admin`，带过期时间与设备列表；当前 token 是全权限长令牌。
3. **人格列表**：`GET /open/app/personas`（列表 + 当前），配合 `POST /open/app/persona/use`；仅当以后要做切换时再补，本 App 本轮不做。
4. **心情历史**：`GET /open/app/mood/history?range=`。
5. **目的引擎状态**：`GET /open/app/purpose`（enabled/nextAt/lastRun/预算）。
6. **平台细分**：B 站统计、QQ 空间最近日记正文、抖音队列详情。
7. **事件流**：`GET /open/events/stream`（SSE）或 WebSocket，减少轮询。
8. **写操作白名单化**：只暴露明确列出的写接口，不要复用管理面路由。
9. **审计**：App 写操作记录设备、IP、时间、结果；支持一键吊销。
10. **离线快照**：`/open/app/snapshot` 一次返回首屏所需，减少并发。

---

## 8. 开发里程碑

| 阶段 | 内容 | 验收 |
|---|---|---|
| M0 | 契约冻结 + Mock（用本文第 4 节） | App 能在假数据上跑通 5 个页签 |
| M1 | 只读壳：概览/她/表达/平台/系统/日志 | 真机连上，断网/401/429 有明确状态 |
| M2 | 安全写：发消息、建备份、表情编辑、画图 | 每次写有确认；失败可回滚/重试 |
| M3 | 体验：图片缓存、分页、事件流、暗色、i18n、生物锁 | 弱网可用；大列表不卡 |
| M4 | 加固：作用域 token、设备管理、审计、推送 | 吊销 token 后 App 立即失效 |

---

## 9. 风险与开放问题

1. **技术栈**：Flutter / Expo / 原生，需定一个。
2. **v1 是否允许写**：建议允许「发消息/切人格/备份/表情/画图」，不允许删除类。
3. **配对方式**：手动填地址+token / 扫码 / 局域网发现；token 如何安全传递。
4. **网络**：Tailscale 直连还是反代域名；是否需要公网。
5. **推送**：无推送服务时，用前台轮询还是接 APNs/FCM。
6. **多实例**：是否支持连接多个 RimBot（多地址配置）。
7. **隐私**：记忆/人格正文是否默认显示，还是需要二次解锁。

---

## 10. 附：QQ 命令速查（App 可做「命令面板」）

| 命令 | 作用 | 权限 |
|---|---|---|
| `/help` | 命令列表 | 主人/委派 |
| `/status` | 运行状态 | 主人/委派 |
| `/mood` | 当前心情 | 主人/委派 |
| `/silent [分钟]` | 本会话闭嘴 | 主人/委派 |
| `/active` | 解除静音 | 主人/委派 |
| `/model` | 查看/切换模型 | 主人/委派（委派仅私聊） |
| `/effort` | 思考强度 | 仅主人 |
| `/sing` | 点歌 | 主人/委派 |
| `/reset` | 重开会话 | 主人/委派 |
| `/remember <文本>` | 记一件事 | 仅主人 |
| `/speak` | 主动搭话名单 | 仅主人 |
| `/diary` | 立即写空间日记 | 仅主人 |
| `/on` / `/off` | 总开关 | 仅主人 |
| `/权限` | 权限管理 | 仅主人私聊 |
| `/群设置` | 群设置 | 仅主人私聊 |

> App 里做命令面板时，建议只做只读命令（status/mood/help），写命令走开放接口或跳转 QQ。
