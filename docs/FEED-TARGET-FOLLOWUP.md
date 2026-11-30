# 信息投放群 · 后续工作清单

> 第一期已落地：`config.feed { enabled, groupId }` + `hub.feedChatId()` + 面板卡 + B 站观察者接入。
> 本文记录**没做完 / 待决策**的部分，方便后续接着做。设计取舍见 `CHANGELOG.md` 与 `src/chat/hub.js` 的 `feedChatId()` 注释。

## 一、把更多「内容投放」来源接进投放群

`feedChatId()` 是给「内容搬运」型来源用的（只发不聊）。聊天/生活互动不要用它，应留在私聊。

| 来源 | 当前行为 | 建议 |
| --- | --- | --- |
| B 站观察者（日报 / 分享 / 截图 / 订阅动态） | ✅ 已走 `feedChatId` | 完成 |
| 抖音 `douyin-save`（分享/转存结果） | ✅ 按「哪触发发哪」发回触发私聊，**不**改投群 | 不改（见下） |
| 小黑盒 `heybox`（逛帖分享） | ✅ 已走 `feedChatId`（用户副本改动，未入仓库） | 完成 |
| 天气 `weather`（早安问候） | 发主人私聊 | 属生活互动，**留在私聊** |
| `real-life` / `little-notes` / `lovin` / `love-mode` 等 | 视模块而定 | 逐个人工判断：内容投放 → 群；陪伴互动 → 私聊 |

> **抖音 `douyin-save` 为什么不接投放群**：它是「主人私聊发链接 → 媒体转存回同一个聊天」的请求-响应工具，没有独立的「分享」通道，也没有 `shareTo` / 抖音站内私信——那些是「刷抖音」browse 模块（社区库，本机未装）的能力。按「哪触发发哪」原则，媒体始终发回触发它的私聊，不强行改投群。若以后装上 browse 模块，再在那边按 `shareTo` 接投放群。
>
> **小黑盒 `heybox` 的接入位置**：仓库 `extensions/` 没有 `heybox`（是社区库装的用户副本），改的是 `~/.dsh/plugins-data/aurabot/modules/heybox/lib/site.mjs` 的 `shareToOwner()`：先 `hub.feedChatId?.()`，回落 `private:<ownerQQ>`。因此 `npm run sync-ext` 覆盖不到它，改动只在本机生效、不在 PR 里；升级该模块时需重新打这个补丁。

### 迁移做法（以小黑盒为例）
1. 在模块里找到硬编码的 `private:${ownerQQ}` 发送点。
2. 改成先取 `hub.feedChatId()`（没有该方法时回落 `private:${ownerQQ}`），照 B 站 `duty.js` / `dynamics.js` 的 `feedChat()` 写法。
3. 注意：这些是**用户自装模块副本**（见第二节），改的是 `~/.dsh/plugins-data/aurabot/modules/<id>/` 下的文件，不是仓库 `extensions/`。
4. 改完靠 3 秒热重载生效；补一条对应的单元/接线测试（仓库里没有源码的模块只能靠本机验证）。

## 二、用户模块副本的同步隐患（重要）

**事实**：实际运行的是 `~/.dsh/plugins-data/aurabot/modules/<id>/` 下的**用户自装副本**，与仓库 `extensions/<id>/` 是两份。改仓库不会自动同步到运行中的副本。

- 已发生：本次 B 站观察者的 4 个文件（`duty/dynamics/judge/vision`）是旧副本，已手动同步仓库版本（备份在 `E:\scratch\tmp\opencode\bili-observer.bak-*`）。
- 以后升级插件/扩展：副本不会自动更新，可能又退回旧逻辑。

**解法**（已选方案 3，已实现）：
1. 文档约定 + 手动同步：最简单，但每次升级要记得同步。
2. 符号链接 / junction：把 `modules/<id>` 指向仓库 `extensions/<id>`，一劳永逸；但要确认模块加载器（`importUser` 按 mtime 拍快照）对 junction 行为正常。
3. ✅ **同步脚本 `scripts/sync-ext.mjs`**（已实现）：把 `extensions/<id>` 覆盖到用户模块目录，只同步代码文件、跳过测试/scripts/快照，覆盖前整体备份到 `modules/.sync-backup/`（在 modules 内但以 `.` 开头，不被模块扫描器当成模块），只覆盖不删除用户自加文件。

```powershell
npm run sync-ext                 # 同步所有已安装扩展
node scripts/sync-ext.mjs --dry-run          # 只看会改什么，不写盘
node scripts/sync-ext.mjs bili-observer      # 只同步一个
```

> 用法：以后改了仓库 `extensions/` 的代码、而运行中用的是用户副本时，跑一次 `npm run sync-ext`，靠 3 秒热重载生效。备份在 `~/.dsh/plugins-data/aurabot/modules/.sync-backup/`，可随时回滚。

## 三、测试补强

- 现有：`feed-target`（config+hub 解析）、`feed-panel`（面板）、`feed-save`（保存校验）、`feed-bili`（订阅动态接线）、`feed-bili-duty`（日报摘要 + 刷视频分享/截图走投放群）。
- 已补：
  - B 站**日报摘要**（`maybeDigest`）发到投放群的集成断言（`test/feed-bili-duty.test.js`）。
  - B 站**刷视频分享 + 顺手截图**走投放群的断言（同上）。
  - 抖音 `douyin-save` 接线测试（`extensions/douyin-save/index.test.mjs`：「哪触发发哪」，投放群开着也不改投）。
- 待补：
  - 小黑盒迁移后的接线测试（改动只在用户副本，仓库无源码可测；如将来 vendor 进仓库再补）。

## 四、产品边界待确认

- **「两者兼具」**：抖音站内私信分享（`shareTo: douyin/both`）与 QQ 投放群是两条独立通道。QQ 侧进投放群后，抖音站内分享仍按原配置走——两者可并存，互不影响。若希望「QQ 群 + 抖音私信」都发，保持 `shareTo: 'both'` 即可。
- 投放群目前**只支持一个群**。多投放群（按内容类型分流）暂不做，需要时再扩展 `feed.groupId` 为数组。
- 投放消息是否要进群记忆（`memory.passiveGroups` / `groupExtraction`）？目前投放群设为「仅模块」时仍会按群记忆规则处理；如果不想让投放内容污染记忆，后续可在发送时打标或单独排除。
