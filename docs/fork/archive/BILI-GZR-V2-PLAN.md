# `bili-gzr` v2.0 彻底解耦与社区规范重构方案

> 状态：已完成并归档（分支 `feat/bili-gzr-v2` 实施完毕）
> 目标：将原 `extensions/bili-observer` 更名为 `extensions/bili-gzr`，重构为**零 `__lib`、零 fork 私有依赖、独立配置与独立数据目录、可在原版 Aurabot 1.3.0+ 直接安装运行并独立离线测试**的规范模块（`version: "2.0.0"`）。

---

## 一、已拍板的核心决策

1. **模块标识与版本**：
   - `id: "bili-gzr"`、`name: "B站观察者"`、`version: "2.0.0"`、`api: 1`、`minPluginVersion: "1.3.0"`。
   - **不覆盖原版内置 `bili` id**：在 `README.md` 与自检面板明确提示「原版 Aurabot 用户安装前请先关闭内置 `bili` 模块」，避免双写冲突。
2. **替换旧扩展**：
   - 仓库内用 `extensions/bili-gzr/` 替代 `extensions/bili-observer/`（Phase 5 确认全部测试迁移完成后删除旧 `extensions/bili-observer/`）。
   - 本机运行副本切换时，须先停用/移走 `~/.dsh/plugins-data/aurabot/modules/bili-observer`，再安装/同步 `modules/bili-gzr`，避免两套模块同时运行抢占账号与配额。
3. **纯粹观察者内核**：
   - 彻底清理 `posture` / `social` 切换以及已下线的 `postComment`、`postDanmaku`、`setSign`、`setFace`、`sniffImageType`、`/config`、`/config/save`、`bili-posture.json` 等历史死代码。
   - 网络写操作**仅保留两类私有写入**：`likeVideo`（仅对 `worth`，每日上限默认 5）与 `favVideo`（`worth` 进夹 A、`ok` 进夹 B，每日上限默认 10）。
4. **权限顺手加固**：
   - `bili_subscribe` / `bili_unsubscribe` 从 `turnHasOwner` 统一升级为 `api.core?.hub?.turnSendersAllOwner?.(sessionId)` + `level === 'full'` 兜底（对齐 `src/modules/API.md` 鉴权规范）。
5. **宿主侧最小适配**：
   - 扩展自身 100% 独立，不重构 `src/core/config.js` 的上游兼容壳；本 fork 宿主侧仅做 `src/modules/diary/sources.js`、`src/modules/autotelic/index.js`、相关注释与测试对齐。

---

## 二、目标目录结构与 `module.json` 规范

### 1. 目标目录结构（对齐 `MODULE_SPEC.md`）

```text
extensions/bili-gzr/
├── module.json              # 必填：社区市场清单
├── LICENSE                  # 必填：MIT 许可证
├── README.md                # 必填：功能、配置、原版关内置 bili 指南、访问域名清单、隐私边界、迁移说明
├── package.json             # test（独立离线测试）/ install:module 脚本（零第三方运行时依赖）
├── index.mjs                # 入口：defaults / settings + setup(api) 装配（零 __lib）
├── panel.js                 # 瘦身重构：结合原生 settings + 自检/订阅/刷过列表/日报/截图库
├── index.test.mjs           # 独立离线测试入口（零 ../../src/ 引用）
├── scripts/
│   └── install.mjs          # 升级：同步 module.json / LICENSE / lib/ 递归子目录
├── lib/                     # 全部纯 ESM，彻底清除 globalThis.aurabot.lib
│   ├── util.mjs             # 安全 JSON 读写、inHourWindow、offpeak 判定、轻量文本清洗/沉默判定、CDN URL 校验、Cookie 解析
│   ├── examples.mjs         # 内联自 core/examples.js（cleanExamples / exampleLines）
│   ├── migrate.mjs          # 首次启动一次性无损迁移（老 cfg.bili & 根目录 bili* → api.settings / api.dataDir，只复制不删旧）
│   ├── bili-api.mjs         # 纯观察者 B 站客户端（WBI / buvid3 / view / playurl / subtitle / recommend / search / comments / danmaku / dynamics / favFolders + 仅 likeVideo / favVideo）
│   ├── vision.mjs           # ffmpeg 多路径探测（优先 api.core.media.ffmpegPath）+ 抽帧 + 视觉描述（api.ask / 软依赖 video-understand）
│   ├── login-pause.mjs      # 风控/登录失效当日暂停码表
│   ├── seen.mjs             # 判重表（api.dataDir('seen.json')，2000 条滚动）
│   ├── report.mjs           # 日报与月归档（api.dataDir('reports') / api.dataDir('digest')，90 天清理）
│   ├── shots.mjs            # 截图库（api.dataDir('shots')）
│   ├── judge.mjs            # UP 主动态 AI 过滤引擎（api.ask + 软探测识图）
│   ├── dynamics.mjs         # UP 主动态订阅引擎（订阅列表存 api.dataDir('subs.json')，游标存 subs-state.json）
│   └── duty.mjs             # 刷推荐流/看视频/档位/点赞收藏/日报摘要/截图（全走 api.sendText/sendImage/sendSegments/think/lazy('memory')）
└── test/                    # 拆分的独立离线单测（覆盖迁移、API、弹幕、档位、判重、日报、点赞收藏、订阅、判定、抽帧、面板）
```

### 2. `module.json` 规范要点

```json
{
  "id": "bili-gzr",
  "name": "B站观察者",
  "version": "2.0.0",
  "description": "彻底解耦的 B 站观察者扩展：只看只记，支持推荐流/搜索、字幕/弹幕/热评/抽帧理解、档位判定、日报与月归档、UP 主动态订阅与 AI 过滤；账号仅保留点赞与收藏两种私有写入。",
  "category": "tool",
  "tags": ["B站", "观察者", "订阅", "推荐流", "日报"],
  "platforms": ["qq"],
  "author": "Rim-pm",
  "license": "MIT",
  "api": 1,
  "minPluginVersion": "1.3.0",
  "requires": [],
  "capabilities": ["network", "filesystem", "process", "plugin-config", "plugin-internals"],
  "homepage": "https://github.com/Rim-pm/dsh-aurabot-qq/tree/main/extensions/bili-gzr"
}
```

---

## 三、12 个 `__lib` 与 `api.core` 依赖逐项解耦映射表

### 1. 原 `__lib(...)` 引用全部清除

| 原 `__lib` 依赖 | 原引入符号 | 解耦后替代实现 |
|---|---|---|
| `modules/video-understand/bili.js`（fork 独有） | `UA`, `parseCookie`, `wbiSign`, `findVideoId`, `createBiliApi`, `frameTimes`, `pickVideoStream`, `hasProxy`, `withoutProxy`, `frameArgs`, `grabFrame`, `describeFrames` | 独立实现进 `lib/bili-api.mjs` 与 `lib/vision.mjs`；视觉描述改走标准 `api.ask`（附带软探测 `api.use('video-understand')` 或 `api.dsh` 可选降级） |
| `core/examples.js`（fork 独有） | `cleanExamples`, `exampleLines` | 直接内联进 `lib/examples.mjs`（含 `EXAMPLES_MAX`、`EXAMPLE_TEXT_MAX`、`EXAMPLE_WHY_MAX`） |
| `core/store.js` | `dataDir`, `ensureDir`, `existsSync`, `readJson`, `writeJson` | 替换为 `node:fs`（原子写 tmp+rename）+ 标准 `api.dataDir(...)`，全部数据落在 `modules-data/bili-gzr/` |
| `core/config.js` | `publicConfig`, `mergeFromPanel` | 删除自定义 `/config` 与 `/config/save`；配置全走 `api.settings()` / `api.saveSettings()`，密码字段由 `settings` 声明 `type: 'password'` 自动脱敏 |
| `tools/tools.js` | `defineTool`, `str` | 直接使用标准 `api.defineTool(...)` 与 JSON Schema `{ type: 'string', description }` |
| `core/img.js` | `findFfmpeg` | 优先调用 1.3.0 官方接口 `api.core?.media?.ffmpegPath?.()`，缺失时回退扩展自带 PATH/常见路径探测 |
| `core/net.js` | `assertPublicUrl` | 在 `lib/util.mjs` 内联 B 站 CDN 安全校验（仅允许 `http:` / `https:`、拒绝本地回环与内网私网 IP 段，不碰宿主私有实现） |
| `core/offpeak.js` | `offpeakSkipReason` | 在 `lib/util.mjs` 内联谷时判定（读取 `api.config()?.offpeak` 与 `settings.offpeak`，缺省优雅跳过） |
| `core/time-window.js` | `inHourWindow` | 在 `lib/util.mjs` 内联小时窗判断，空值保护 `api.config()?.speakUp?.awakeFrom ?? 8` / `awakeTo ?? 23` |
| `chat/reply.js` | `isSilence`, `cleanOutboundText` | 在 `lib/util.mjs` 内联轻量 DSML/控制标签清洗与沉默词判定 |
| `chat/session-backoff.js` | `isSessionBackoff` | 在 `lib/util.mjs` 使用鸭子类型判断（`Boolean(err && Number.isFinite(err.retryAt))`） |
| `core/llm.js` | `canSeeImages`, `canUnderstandImages` | 通过 `api.core?.listModels?.()` 做软探测（识别视觉模型能力与手动声明）；API 缺失或不可用时安全降级为「不声明识图能力 / 跳过看图」 |

### 2. `api.core` / `hub` / `dsh` / `local` 替换与空值保护

| 原调用 | 替换与降级策略 |
|---|---|
| `hub.sendText` / `sendImage` / `sendSegments` | 全部替换为标准 `api.sendText` / `api.sendImage` / `api.sendSegments` |
| `hub.runSystemTurn('bili', ...)` | 优先用标准 `api.think(prompt, { title, timeoutMs })`；如需保留 `system:bili` 独立模型通道，软探测 `api.core?.hub?.runSystemTurn` 可用时调用，缺失则回落 `api.think` |
| `hub.turnHasOwner` / `turnSendersAllOwner` | 订阅增删统一用 `api.core?.hub?.turnSendersAllOwner?.(sessionId)` + 工具层 `level === 'full'` 兜底；截图工具继续使用 `turnSendersAllOwner` + `level === 'full'` |
| `hub.feedChatId()` | 可选链调用 `api.core?.hub?.feedChatId?.()`，缺失或返回空时回落 `ownerQQ ? 'private:' + ownerQQ : ''` |
| `api.core.local`（ASR 转写） | 优先软依赖 `api.use('video-understand')`（同 `douyin-save`），其次软探测 `api.core?.local?.active?.('asr')`；两者均不可用时静默跳过并记「因无字幕跳过 N 条」 |
| `api.config()` 跨字段读取 | 全部做好可选链与默认值兜底：`api.config()?.speakUp?.awakeFrom ?? 8`、`awakeTo ?? 23`、`api.config()?.group?.interests || []`、`api.config()?.ownerName || '主人'`、`api.config()?.ownerQQ` |
| `api.lazy('memory')` | 保持标准用法：`memory?.addEvent?.({ kind: 'seen', ... })` |

---

## 四、配置与数据分层 + 一次性无损迁移设计（`lib/migrate.mjs`）

### 1. 配置与数据分层

- **普通设置 → `api.settings()`**（通过 `defaults` 与 `settings` 数组声明）：
  - 总开关与模式：`enabled`（默认 `false`）、`subsOnly`（默认 `false`）、`autoBrowse`（默认 `true`，**保留同名键**使 `src/autotelic/takeover.js` 原生通过 `cfg.ext['bili-gzr'].autoBrowse` 接管）、`offpeak`（默认 `false`）。
  - 登录凭证：`sessdata`（`type: 'password'`）、`biliJct`（`type: 'password'`）。
  - 刷视频参数：`intervalHours`（4）、`maxRunsPerDay`（3）、`perRun`（3）、`keywords`（多行/逗号字符串或数组兼容）、`minViews`（5000）、`maxAgeDays`（60）、`shareToOwner`（true）、`like`（true）、`maxLikesPerDay`（5）、`maxFavsPerDay`（10）、`favWorthFolderId`（0）、`favOkFolderId`（0）、`dailyDigest`（true）、`dailyDigestHour`（21）、`transcribe`（false）、`vision`（false）、`visionFrames`（6）、`browseModel`（`{ provider: '', model: '' }` 或面板选择器）、`ffmpegPath`（''）、`shotChance`（0.35）、`shotLibrary`（300）。
  - 订阅与 AI 过滤参数：`subIntervalMin`（15）、`subGapSec`（6）、`subMaxPerPoll`（3）、`subForwardImages`（true）、`subDigest`（true）、`aiFilter`（false）、`aiFilterPrompt`（''）、`aiFilterModel`、`aiFilterMinLevel`（2）、`aiFilterVision`（false）、`aiFilterMaxChars`（800）、`aiFilterTimeoutSec`（120）、`aiFilterLink`（false）。
- **结构化运行数据 → `api.dataDir()`**（即 `plugins-data/aurabot/modules-data/bili-gzr/`）：
  - `state.json`（原 `bili.json`：日计数、历史摘要、暂停状态）
  - `seen.json`（原 `bili-seen.json`：2000 条判重表）
  - `subs.json`（原 `cfg.bili.subs`：UP 主订阅列表、过滤词、规则提示词与判定例子）
  - `subs-state.json`（原 `bili-subs.json`：游标、上次轮询时间、最近 40 条判定记录）
  - `device.json`（原 `cfg.bili.buvid3` / `buvid4` / `dedeUserId` 设备指纹）
  - `reports/`、`digest/`、`shots/`、`audio/`

### 2. 一次性无损迁移（`lib/migrate.mjs`）

- **幂等标记**：首次启动检查 `api.dataDir('.migrated.json')`；若已存在则直接跳过。
- **迁移来源（只读不删）**：
  1. 若旧配置 `api.config()?.bili` 存在：将其普通字段写入 `api.saveSettings(...)`（避免覆盖用户已在 `bili-gzr` 里新填的非空配置）；将 `bili.subs` 写入 `subs.json`；将 `buvid3` / `buvid4` / `dedeUserId` 写入 `device.json`。
  2. 检查旧根数据目录（`api.dataDir('../..', ...)` 或由迁移函数注入的根数据目录）下的 `bili.json`、`bili-seen.json`、`bili-subs.json`、`bili-reports/`、`bili-digest/`、`bili-shots/`（以及可能存在的 `modules-data/bili-observer/`）：目标文件/目录尚不存在时**只读复制**到 `api.dataDir()`。
- **安全保证**：绝不删除或修改任何旧文件与旧 `cfg.bili`；迁移过程中任意单个文件失败只记录 `api.log.warn`，不阻塞模块启动；完成后写入 `.migrated.json`。

---

## 五、宿主侧最小适配清单与仓根测试盘点

### 1. 宿主侧最小适配（不改 `src/core/config.js` 兼容壳）

1. **[src/modules/diary/sources.js](../../src/modules/diary/sources.js#L101-L153)**：
   - 平台浏览记录读取支持多候选扩展 id：`['bili', 'B站', ['watch', 'share'], 'bili-gzr', 'bili-observer']`。
   - `loadShotItems()` 优先调用 `api.use('bili-gzr')?.diaryShots?.()`（返回 `{ root, items }`），其次 `api.use('bili-observer')?.diaryShots?.()`，最后回退旧 `dataDir('bili-shots')`。
2. **[src/modules/autotelic/index.js](../../src/modules/autotelic/index.js#L684)**：
   - `autotelic_modules` 工具检查列表 `want` 更新为包含 `'bili-gzr'`（替换 `'bili-observer'`）。
3. **[src/autotelic/takeover.js](../../src/autotelic/takeover.js#L29-L42)**：
   - `bili-gzr` 保持与配置键同名且配置位于 `cfg.ext['bili-gzr']`，现有 `configOf` 已原生支持读取与压制，无需更改 `CONFIG_KEY`（保留 `'bili-observer': 'bili'` 不破坏既有历史映射）；在 `test/autotelic-takeover.test.js` 补一条 `bili-gzr` 压制/还原用例。
4. **注释与说明对齐**（不改业务逻辑）：
   - `src/modules/index.js`、`src/modules/profile/index.js`、`src/core/usage.js`、`src/core/modules.js`、`client/client.js` 中对 `bili-observer` 的说明同步更新为 `bili-gzr`。

### 2. 仓根与扩展测试盘点

- **扩展独立离线测试**（`extensions/bili-gzr/index.test.mjs` + `extensions/bili-gzr/test/*.test.mjs`）：
  - **严格禁止**引用 `../../src/` 或任何 `globalThis.aurabot.lib`；可在扩展内执行 `npm test` 独立全绿。
  - 覆盖：模块定义、链接/Cookie/WBI、CDN URL 校验、无损迁移（配置/订阅/判重/日报/截图/幂等性/不删旧文件）、弹幕解析与采样、推荐流与回退、档位判定与证据兜底、判重表迁移与上限、日报/月归档/90 天清理、点赞/收藏上限与无 csrf 跳过、订阅增删与权限（`turnSendersAllOwner`）、AI 过滤与黄金集、抽帧与软依赖降级、面板结构断言。
- **仓根受影响测试文件**：
  - `test/bili-observer/*`（13 个文件）：随着 `extensions/bili-observer/` 下线，功能测试迁入 `extensions/bili-gzr/test/` 并在根测试保留或改为引用 `extensions/bili-gzr/`（彻底删除 `test/helpers/bili-lib.js` 以及测试 `posture: 'social'` 写闸门放行的废弃断言，改为断言观察者内核根本不暴露公开写方法）。
  - 仓根其余引用文件：`test/bili.test.js`、`test/bili-login-pause.test.js`、`test/bili-login-recovery.test.js`、`test/bili-media.test.js`、`test/bili-player-link.test.js`、`test/dsml-leak.test.js`、`test/feed-bili-duty.test.js`、`test/feed-bili.test.js`、`test/shots.test.js`、`test/system-session-backoff.test.js`、`test/vision.test.js`、`test/diary-media.test.js`、`test/autotelic-takeover.test.js`、`test/panel-stage3.test.js`、`test/fixtures/bili-judge/README.md`。
  - **测试安全硬规**：所有新增或迁移测试首行/before 必须设置 `process.env.AURABOT_DATA_DIR = mkdtempSync(...)`。

---

## 六、分阶段任务排期（在分支 `feat/bili-gzr-v2` 推进）

### Phase 1：市场骨架 + 基础工具层 + 存储与无损迁移
- 新建 `extensions/bili-gzr/` 目录骨架：`module.json`、`LICENSE`、`package.json`、`scripts/install.mjs`；
- 实现 `lib/util.mjs`、`lib/examples.mjs`、`lib/login-pause.mjs`、`lib/seen.mjs`、`lib/report.mjs`、`lib/shots.mjs`、`lib/migrate.mjs`；
- 编写离线单测验证：零 `__lib`、判重/日报/截图/迁移（含幂等、不删旧文件）全绿。

### Phase 2：纯观察者 B 站客户端与抽帧层
- 实现 `lib/bili-api.mjs`（整合只读客户端 + 推荐流 + 搜索 + 弹幕解压采样 + 热评 + 动态 + 收藏夹 + 仅 `likeVideo` / `favVideo` 写方法，彻底删除评论/弹幕/改资料）；
- 实现 `lib/vision.mjs`（独立抽帧 + 代理重试 + 优先 `api.core.media.ffmpegPath` + 软探测视觉模型并走 `api.ask` 描述画面）；
- 编写离线 fixture 单测，验证无公开写路径、无 `__lib`。

### Phase 3：业务引擎与入口装配
- 实现 `lib/judge.mjs`、`lib/dynamics.mjs`、`lib/duty.mjs`、`index.mjs`（声明完整 `defaults` & `settings`，工具全部走 `api.defineTool`，消息全走 `api.sendText/sendImage/sendSegments`，`bili_subscribe/unsubscribe` 加固为 `turnSendersAllOwner`，导出 `state` / `diaryShots`）；
- 编写端到端离线单测（不引用 `../../src/`），验证模块装配、工具/路由/命令、订阅推流、刷视频记账与降级。

### Phase 4：面板瘦身重构 + 宿主 2 处最小适配
- 编写 `panel.js`：复用 `draftSettings` / `setSettings` 与原生 `settings` 表单，移除 `posture` 切换与手写 `/config` 桥；保留登录状态卡、自检卡（含原版内置 `bili` 冲突提醒）、模型选择、双收藏夹下拉、UP 主订阅与例子管理、刷过的视频分页、日报切日期、截图库分页与删除；
- 适配宿主 `src/modules/diary/sources.js` 与 `src/modules/autotelic/index.js`，更新注释与 `test/diary-media.test.js` / `test/autotelic-takeover.test.js` / `test/panel-stage3.test.js`。

### Phase 5：仓根测试收拢、清理旧扩展、同步与验收
- 清理 `extensions/bili-observer/` 与 `test/helpers/bili-lib.js`，对齐仓根全部 B 站测试到 `extensions/bili-gzr/`；
- 重写 `extensions/bili-gzr/README.md`（按 `MODULE_SPEC.md` 补全功能说明、原版关闭内置 `bili` 指引、访问网址清单、数据隐私边界与迁移说明）；
- 更新 `docs/fork/README.md`、`docs/fork/POLISH-BACKLOG.md`（并将本方案归档到 `docs/fork/archive/`）；
- 在 `extensions/bili-gzr/` 下单独跑通 `npm test`；
- 处理本机运行副本切换（备份/停用旧 `modules/bili-observer` → 安装 `modules/bili-gzr` → `npm run sync-ext -- bili-gzr`）；
- 跑全仓 `npm run check`（`lint + sync-ext:check + test`）与 `test/e2e.test.js`，确认全绿后提交并提 PR 合入 `main`。

---

## 七、红线与防坑清单

1. **零内部耦合**：`extensions/bili-gzr/` 内严禁出现 `globalThis.aurabot.lib` 或 `../../src/` 引用；不引入任何第三方运行时依赖。
2. **数据安全与沙盒**：所有测试必须先把 `process.env.AURABOT_DATA_DIR` 指向临时目录；迁移代码对旧目录只读复制、绝不删改旧数据。
3. **代码风格**：2 空格缩进、不加分号、单引号、LF 行尾（写完必跑 `npm run lint`）；中文注释只解释「为什么」。
4. **防双实例冲突**：本机切到 `bili-gzr` 时务必先移除或停用旧 `~/.dsh/plugins-data/aurabot/modules/bili-observer`，再跑 `npm run sync-ext -- bili-gzr`。
5. **测试纪律**：绝不为了变绿而放宽断言或跳过用例；`test/e2e.test.js` 全量并发偶发 flaky 时单独再跑一遍确认全绿。

---

## 八、最终验收清单

- [ ] `extensions/bili-gzr/` 内无任何 `__lib`、`globalThis.aurabot` 或 `../../src/` 引用
- [ ] `extensions/bili-gzr/` 具备完整 `module.json`、`LICENSE`、`README.md`、`package.json`、`scripts/install.mjs`
- [ ] 在 `extensions/bili-gzr/` 目录独立运行 `npm test` 全绿
- [ ] `posture` / 评论 / 弹幕 / 改资料死代码已彻底清除，网络层仅保留读接口 + 点赞（≤5）+ 收藏（≤10）
- [ ] 老配置（`cfg.bili`）与老数据（`bili.json` / `bili-seen.json` / `bili-subs.json` / `bili-reports/` / `bili-digest/` / `bili-shots/`）首次启动无损迁移且幂等
- [ ] `bili_subscribe` / `bili_unsubscribe` 使用 `turnSendersAllOwner` + `level === 'full'` 鉴权
- [ ] 宿主 `src/modules/diary/sources.js` 与 `src/modules/autotelic/index.js` 适配完成且测试通过
- [ ] 旧 `extensions/bili-observer/` 与 `test/helpers/bili-lib.js` 已清理，仓根相关测试全部对齐且全绿
- [ ] `npm run check`（`lint + sync-ext:check + test`）全绿，PR 合入 `main`

---

## 九、新开执行对话交接提示词

```text
你接手执行已经定稿的 RimBot 扩展独立化重构任务：把 B 站观察者从半拆分的 `extensions/bili-observer` 更名并彻底重构为完全独立、符合社区规范的 `extensions/bili-gzr`（v2.0.0）。

仓库：d:\Nakk\OrcaPJs\RimBot（Node 22，纯 ESM，无构建步骤，node --test）
当前分支：feat/bili-gzr-v2（若不在该分支请先切换过去）

第一步：完整阅读以下文件确认规范与现状：
- AGENTS.md
- docs/fork/BILI-GZR-V2-PLAN.md
- src/modules/API.md
- 参考标杆：extensions/douyin-save/module.json、extensions/douyin-save/index.mjs、extensions/douyin-save/scripts/install.mjs

已锁定的核心决策（不要重新推翻）：
1. 模块 id 为 `bili-gzr`，version `2.0.0`，不覆盖原版内置 `bili` id（在 README 与面板提醒原版用户安装前先关闭内置 `bili`）。
2. 彻底清理 `posture` / `social` 与评论/弹幕/改资料等死代码，只保留纯观察者能力（读接口 + 点赞 + 收藏）。
3. 扩展自身 100% 零 `globalThis.aurabot.lib`、零 fork 私有依赖、独立 `api.settings()` 与 `api.dataDir()`（带首次启动只读无损迁移），并加固 `bili_subscribe`/`bili_unsubscribe` 为 `turnSendersAllOwner`。
4. 宿主侧只做最小接口适配（`src/modules/diary/sources.js`、`src/modules/autotelic/index.js`、注释与测试对齐），不大改 `src/core/config.js`。

施工要求：
- 严格按 `docs/fork/BILI-GZR-V2-PLAN.md` 的 Phase 1 → Phase 5 顺序推进，每个 Phase 完成并跑通对应测试与 `npm run lint` 后单独 commit。
- 所有测试必须先设置 `process.env.AURABOT_DATA_DIR = mkdtempSync(...)`，严禁污染真实数据目录，严禁放宽断言。
- Phase 5 收尾前提醒或协助处理本机旧运行副本 `modules/bili-observer` → `modules/bili-gzr` 的切换（避免双实例同时跑），并跑通扩展独立 `npm test` 与全仓 `npm run check`。
```
