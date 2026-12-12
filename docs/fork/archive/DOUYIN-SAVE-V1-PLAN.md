# `douyin-save` v1.0 极简去 `dtk` 重构与社区市场发布方案

> 状态：已完成并归档（Phase 1~4 重构与真机实测收尾完成；暂不对外发布社区市场，保持规范自包含扩展模块在 fork 内维护）
> 目标：将 `extensions/douyin-save` 重构为**零外部服务依赖、跨平台安装即用**的极简模块，完全符合官方社区市场（`aureth-labs/dsh-aurabot-qq-mods`）`MODULE_SPEC.md` 规范。

---

## 一、核心拍板结论

1. **模块标识与版本**：保留 `id: "douyin-save"`，重构完成后定版 `version: "1.0.0"`。
2. **彻底放弃 `dtk`**：全面移除 MCP/SSE 客户端、`dtk.exe`、`dtk where`、`console-account.txt` 与 WSL 按需启停逻辑；不依赖 Docker / Python / 外部进程，纯 Node.js ESM + 宿主现成能力闭环。
3. **首批功能尽量齐全**：先带上转存、BGM 提取、富元数据与封面、B 站多 P 与码率自适应、直播/主页识别、转写桥接、热评、本地历史与面板自检；后续真机实测若某些点不稳定，再按子模块平滑裁减。
4. **向后兼容本 fork**：继续暴露 `{ stats }`（含 `todaySaved` 等字段），保证 `src/open-app/core.js` 对 `use('douyin-save')?.stats?.()` 的聚合读取不断裂。

---

## 二、目标目录结构（对齐 `MODULE_SPEC.md`）

```
extensions/douyin-save/
├── module.json              # 必填：社区市场发布清单
├── LICENSE                  # 必填：MIT 许可证
├── README.md                # 必填：功能、配置、访问网址清单、数据与隐私边界
├── index.mjs                # 入口：清单、精简设置项与装配
├── panel.js                 # 面板：环境自检卡 + 试看预览 + 最近记录
├── package.json             # test / install:module 脚本（无第三方运行时依赖）
├── index.test.mjs           # 独立离线测试（不引用仓内 ../../src/）
├── scripts/
│   └── install.mjs          # 本地安装脚本（同步复制 module.json、LICENSE 与 lib/ 子目录）
└── lib/
    ├── links.mjs            # 链接提取、短链展开、平台识别、黑名单
    ├── providers/
    │   ├── index.mjs        # Hybrid 路由与统一 MediaPost 归一化模型
    │   ├── douyin.mjs       # 抖音移动端分享页 _ROUTER_DATA 免签名解析
    │   └── bilibili.mjs     # B 站公开 Web API 解析（多 P / 码率 / 音频 / 评论 / 直播 / UP 主）
    ├── media.mjs            # 媒体下载、ffmpeg 多路径探测、webp→jpg、BGM 语音条、缩图
    ├── understand.mjs       # 软依赖 api.use('video-understand') 桥接转写与画面理解
    ├── history.mjs          # 轻量本地历史（最近 50 条）+ 短时缓存 + 今日计数
    ├── actions.mjs          # save / bgm / transcript / comments / look / preview / status 编排
    └── handlers.mjs         # 面板路由、LLM 工具、/dy 命令、私聊/群聊监听、context/rule 注入
```

---

## 三、社区市场 `module.json` 规范要点

- `id`: `"douyin-save"`
- `name`: `"抖音 / B站链接转存"`
- `version`: `"1.0.0"`
- `category`: `"tool"`
- `tags`: `["抖音", "B站", "转存", "视频", "图集"]`（不超过 5 个）
- `platforms`: `["qq"]`
- `license`: `"MIT"`
- `api`: `1`
- `minPluginVersion`: `"1.3.0"`
- `requires`: `[]`（`video-understand` 走软依赖，未启用时优雅降级、不阻塞安装）
- `capabilities`：按 CI 静态扫描规则真实声明实际用到的能力（`network` / `filesystem` / `process` / `plugin-config` / `plugin-internals`）；编码时尽量收敛不必要的内部对象访问，并在 `README.md` 明确列清访问域名与数据隐私边界。

---

## 四、统一数据模型 `MediaPost` 与首批功能清单

### 1. 统一归一化结构 `MediaPost`

所有解析器（`douyin.mjs` / `bilibili.mjs`）对外统一输出：

- 基础信息：`platform`（`'douyin' | 'bilibili'`）、`kind`（`'video' | 'image_album' | 'live' | 'profile'`）、`contentId`、`url`
- 元数据：`title`、`description`、`tags`、`author`（`{ name, uid, avatar }`）、`publishedAt`、`durationMs`
- 统计与封面：`stats`（`{ likes, comments, favorites, shares, views }`）、`cover`
- 媒体流：`media`（`{ video, images, audio }`）
- 扩展态：`live`（`{ title, status, roomId, cover }`）、`profile`（`{ name, bio, followers, works }`）

### 2. 首批 10 项能力与接口设计

| 序号 | 功能 | 入口 / 行为 | 说明 |
|---:|---|---|---|
| 1 | **视频 / 图集无水印转存** | `douyin_save`、`/dy`、私聊 `auto`、群聊同人 `@` 下载 | 抖音走移动端分享页去水印直链；B 站走公开 `playurl` |
| 2 | **原声 / BGM 提取** | `douyin_bgm`、`/dy bgm` / `/dy 音乐` | 优先抽音/直链转发语音条，超长或失败退回音频文件 |
| 3 | **富元数据 + 封面图** | `douyin_look`、面板预览 | 带作者、数据统计、话题、封面；图集严守 ≤ 9 张，避开 DSH 20 张硬上限 |
| 4 | **B 站多 P 与码率自适应** | 解析 + 下载前选流 | 精准识别 `?p=N`；根据 `maxMB`（默认 200 MB）自动选择合适清晰度，避免下完超限 |
| 5 | **直播间 / 主页友好识别** | 解析路由返回 `live` / `profile` | 明确回传开播状态、标题、封面或作者简介，不再笼统报错 |
| 6 | **文字稿转写桥接** | `douyin_transcript`、`/dy 转写`、`douyin_look` | 彻底脱离 FunASR，软依赖 `api.use('video-understand')`（B 站先免费字幕，其余走宿主 ASR）；未开启时给明确提示 |
| 7 | **热评读取** | `douyin_comments`、`/dy 评论` | B 站直连公开评论接口；抖音免登录尝试公开/内嵌热评，被风控拦截时清晰降级提示；设置保留可选 Cookie |
| 8 | **轻量本地历史与缓存** | `history.json`（最近 50 条）+ 短时缓存 | 面板可回看与一键重发；保留今日保存计数 `douyin-saved.json` |
| 9 | **面板环境自检卡** | `GET /status` + `panel.js` | 一眼查看内置解析、ffmpeg 探测结果、`video-understand` 可用状态、可选 Cookie 状态 |
| 10 | **设置项瘦身** | `index.mjs` | 删除 `mcpUrl`、`apiKey`、`accountFile`、`autoStart`、`idleMinutes` 等 5 项 `dtk` 配置；新增可选 `biliCookie`、`douyinCookie`、`bgmMode` |

---

## 五、分阶段开发任务排期（在分支 `feat/douyin-save-v1` 推进）

### Phase 0：真实接口探针验证（先实测再编码）
- 实测抖音移动端分享页（视频、图集、短链、BGM、直播间、作者主页）与 B 站公开 Web API（单 P、多 P、评论、直播、UP 主）当前实际响应与风控边界；
- 把脱敏后的典型响应沉淀为离线 fixture，确保后续不猜结构。

### Phase 1：市场骨架 + 纯 JS 解析层（彻底清除 `dtk`）
- 新增 `module.json`、`LICENSE`；
- 编写 `lib/links.mjs`、`lib/providers/index.mjs`、`lib/providers/douyin.mjs`、`lib/providers/bilibili.mjs`；
- 彻底删除 `lib/dtk-client.mjs`；
- 补齐链接识别、短链展开、统一归一化与边界错误处理的离线单元测试。

### Phase 2：媒体管线 + BGM + `video-understand` 桥接 + 历史缓存
- 重构 `lib/media.mjs`：加入 `ffmpeg` 多路径自动探测、BGM 下载/转码语音条与文件兜底、B 站码率自适应选流；
- 新增 `lib/understand.mjs`（软依赖 `video-understand` 的字幕/ASR/抽帧降级调用与缺失提示）；
- 新增 `lib/history.mjs`（最近 50 条历史、短时解析缓存、今日计数）；
- 补齐对应离线单元测试。

### Phase 3：业务编排 + 工具/命令 + 面板升级
- 重构 `lib/actions.mjs` 与 `lib/handlers.mjs`，接入 `douyin_bgm`、`/dy bgm`、`/status`、`/history`、`/resend`；
- 精简 `index.mjs` 设置项，清理全部 `dtk` 残留字段；
- 升级 `panel.js`：增加环境自检卡、富元数据试看与最近历史重发。

### Phase 4：同步脚本、独立测试与真机验收
- 剥离 `index.test.mjs` 对仓内 `../../src/tools/tools.js` 的直接引用（改用内联替身，使扩展可在 `dsh-aurabot-qq-mods` 独立运行 `npm test`）；
- 升级 `extensions/douyin-save/scripts/install.mjs` 与仓库根 `scripts/sync-ext.mjs`（同步 `module.json`、`LICENSE` 及 `lib/` 递归子目录）；
- 重写 `extensions/douyin-save/README.md`（按 `MODULE_SPEC.md` 补全访问网址清单与隐私边界）；
- 执行 `npm run sync-ext -- douyin-save`、`npm run check` 与真实 QQ 端到端测试（按实测反馈裁减不稳定项）；
- Push 分支 → 提 PR → 跑通 GitHub Actions `PR Check` → Merge Commit 合入 `main`。

---

## 六、分支与提交流程约定

按 [AGENTS.md](../../../AGENTS.md) 规范，本次重构必须走 **独立分支 + PR + CI** 流程：
1. 从 `main` 切出 `feat/douyin-save-v1` 分支，按 Phase 粒度分步提交；
2. 过程中因涉及 `scripts/sync-ext.mjs` 升级（属于 `scripts/` 核心工程脚本）及扩展整包重写，不可直推 `main`；
3. 全部完成并通过本地 `npm run check` 后 `git push`，提 PR 跑通 `PR Check` CI，最后使用 **merge commit** 合入 `main`。
