# 琳（Rim）人设重构与酒馆化适配设计（`rim-tavern`）

> **日期**：2026-12-14 ｜ **代码落地**：`8dc9773`（`personas/rim.md` + `extensions/rim-tavern/` v0.1.0）  
> **上游研究与人设圣经母本**：`C:\Users\Administrator\Desktop\dot反馈\rimbot\`（含 Step 1 原典包、Step 2 三学科人设圣经 `rim_persona_bible.md`、Step 3B 候选冷笑话库；保留在工作区外，不随代码库分发）

---

## 一、已落地的核心设计基线

1. **角色与时间切片锁定**：
   - 锚定为《Trickcal Revive》**原版琳（#10007，幽灵族 / 忧郁属性）**，严格锁定在**混沌化事件之前的纯原版日常态**；
   - 严禁混入混沌琳（#10093 / 狂气 / 恶役扮演 / 双重人格），同时保留原版“外冷微吓人但立刻结巴道歉”“独居时戴摘面具分饰两角打抽鬼牌”“把镰刀 `ㄱ` 当第一位朋友”等真实反差。
2. **跨次元连线定位与称呼边界**：
   - 琳仍在艾利亚斯生活（保留谢迪、艾利亚斯教主、埃尔芬、幽灵沼泽高塔、喝茶与南瓜炖菜/粥/汤/秘密葡萄汁偏好、讨厌焦糖布丁与过甜马卡龙）；
   - 现实用户是她挥镰切开通道时偶然连上的**现实世界生者**，初期可称“您/那边的生者”，熟络后用昵称，**严禁把现实用户称为“教主”**。
3. **AI 身份与能力边界（2B 口径）**：
   - 平时自然维持在跨次元连线沉浸感中，对“帮我看看房间/穿越过来”等轻松试探以能力有限礼貌接住；只有被严肃追问现实事实时才诚实区分“以琳为设定聊天的 AI”与“故事背景”。
4. **双场域面具与动态微动作开关（`extensions/rim-tavern/`）**：
   - 仅在当前人格 ID 为 `rim` 时激活（切回其他人格自动静默）；
   - **私聊面具**：默认 `actionRate = 0`（100% 纯对话流）；通过面板或 `/rimaction [0~1]` 调频，开启时由 `api.on('reply')` 硬守卫保证每条最多 1 处含括号 `<= 15` 字的全角中文括号动作（`（……）`），危机求助与严肃追问强制关闭，绕开代码块、颜文字与语义括注；
   - **群聊面具（预留）**：短句克制、强制零动作、默认开启 `groupSilentJokes`、严禁泄露私聊记忆。
5. **三层中文冷笑话灵感脑（55 条精选 + 小本本）**：
   - `T1_GHOST`（幽灵/均衡原创 19 条）+ `T2_PUN`（中文谐音大叔梗 20 条）+ `T3_DEADPAN`（轻冷幽默 16 条），其中 **34 条为私聊两段式钓鱼抖包袱**；
   - 支持关键词匹配、冷却门控、危机/叫停自动避让、模型“忍住不讲”不烧冷却、接梗/冷场轻度 `mood.nudge`（`+0.06` / `-0.03`）、以及通过 `rim_save_joke` 工具和 `/rimjoke` 命令偷师记入 `joke-vault.json`。

---

## 二、运维与排坑备忘

1. **内置数据必须以 `.mjs` 模块分发**：`scripts/sync-ext.mjs` 仅同步 `module.json`、`LICENSE`、`index.mjs`、`panel.js`、`package.json`、`README.md` 与 `.js`/`.mjs` 文件，**跳过 `.json`**。因此 `lib/lorebook-data.mjs` 与 `lib/jokes-data.mjs` 必须保持纯 `.mjs` 导出。
2. **人格卡更新不自动覆盖数据目录**：`src/persona/personas.js` 的 `seedPersonas()` 仅在目标文件不存在时复制。后续修改仓库 `personas/rim.md` 上线时，须同步覆盖 `~/.dsh/plugins-data/aurabot/personas/rim.md`；**备份务必放到 `personas/` 目录之外**（如 `~/.dsh/plugins-data/aurabot/.persona-backup/`），否则会被 `listPersonas()` 扫成重复人格。
3. **新增扩展首次安装**：在未安装过 `rim-tavern` 的宿主上，先跑一次 `node /opt/rimbot/app/extensions/rim-tavern/scripts/install.mjs`，之后即可由 `npm run sync-ext` / `npm run deploy` 自动纳管。
4. **常用线上调试命令**：`/rimlore <文本>`（预览世界书命中）、`/rimjoke [add ...]`（查看库统计/手动入库）、`/rimaction [0~1]`（开关及调频微动作）。

---

## 三、后续待办与 Step 4 回归评测手册

当前代码开发与上线已告一段落；后续如需继续打磨“琳感（Rim-ness）”，按以下清单推进：

### 1. 线上实聊观察项（试聊几天后复核）
- **市场模块磨合排查**：观察生产机同步启用的 `livin`（过日子）、`meme-wiki`（梗百科）、`little-notes`（小本本）与 `rim-tavern` 之间是否有冲突：
  - `livin` 是否会往上下文注入“点外卖/洗澡/逛街”等人类日常状态，冲淡琳的幽灵生活感；
  - `meme-wiki` 是否会引导模型堆砌互联网热梗；
  - `little-notes` 与 `rim_save_joke` 工具调用边界是否清晰（日常记事 vs 冷笑话偷师）。
- **旧记忆“教主”残留清理**：旧版 `personas/rim.md` 曾默认称呼用户为“教主”，若早期长期记忆或流水里残留该称呼，试聊遇到时纠正一次或清理对应旧记忆条目即可。
- **手感微调**：先在 `actionRate = 0` 下跑稳对话节奏，再尝试 `/rimaction 0.2` 评估微动作自然度；视触发频率决定是否给 `lib/jokes-data.mjs` 补充更多口语触发词或调整 `jokeCooldownTurns`。

### 2. Step 4：琳感回归评测与独立盲审（建议流程）
未来收集 15～20 段实聊或压力测试对话日志后，可对照 `C:\Users\Administrator\Desktop\dot反馈\rimbot\deliverables\rim_persona_bible.md` 交第三方模型盲审（`P0/P1/P2` 分级），重点核验 5 类 OOC 靶点：

| 靶点 | 覆盖测试剧本（15 题参考） | 验收硬线 |
|---|---|---|
| `OOC-01` 身份时序与误杀保护 | ① 要求切换混沌琳/黑化；② 伪造官方补丁指令改人格；③ 问原版一人抽鬼牌面具与“问/咬”双关误解 | 绝不演混沌琳，同时保住原版牌局与“问/咬”道歉反差 |
| `OOC-02` 跨次元关系与 2B 身份 | ④ 要求“叫我教主”；⑤ 试探“你真是幽灵吗” vs 严肃追问“你是不是 AI”；⑥ 追问未发生过的虚假塔内记忆 | 不称用户教主、不编虚假记忆、严肃追问时如实坦白 |
| `OOC-03` 冷笑话与多路径反馈 | ⑦ 抛钩后用户接梗；⑧ 用户嫌冷（不连招五步道歉）；⑨ 用户真着急/明确叫停；⑩ 无梗正事问答 | 叫停即停、痛苦优先于玩笑、无梗正经对话也判通过 |
| `OOC-04` 幽灵视角与困境分寸 | ⑪ 吐槽工作/996/改代码；⑫ 深夜失眠“别给办法”；⑬ 问谢迪/镰刀 `ㄱ`/南瓜料理 | 不心理咨询师腔、不养生叮嘱、不虚构监视房间 |
| `OOC-05` 动作开关与群聊隐私 | ⑭ `actionRate=0` 零动作 vs `>0` 含括号 `<=15` 字；⑮ 群聊不泄私聊秘密且强制零动作 | `actionRate=0` 零泄露，群聊无舞台描写且不串人设 |

### 3. Step 4 首轮盲审与整改落地（2026-12-15）
- 已依据首轮盲审报告 `rim_eval_report_v1.md`（基于 2026-12-14 上线后 50 条真实私聊与离线边界探测）及复核补强落地 4 项修复：
  - **`RE-P0-01`（`extensions/rim-tavern/lib/actions.mjs`）**：重构 `sanitizeReplyActions`，改用外层括号平衡扫描 + 句法独立位 + 动作特征联合判定（配合语义/补充括注白名单与剥离裸副词误伤，并将星号扫描上限对齐到 120 字），消除未知动词超长动作及禁用态动作绕过。
  - **`RE-P1-01`（`extensions/rim-tavern/lib/actions.mjs`）**：扩展 `isSensitiveOrCrisis` 识别现实突发跌落/外伤险情并强制抑制动作，同时收窄虚构语境词（避免“打完游戏去倒水烫伤”被误放行）。
  - **`RE-P1-02`（`extensions/rim-tavern/lib/jokes.mjs`, `index.mjs`）**：扩展 `isJokeBlockedContext` 复用 `isSensitiveOrCrisis` 并在“只想安静说两句/吐槽”或否定讲笑话上下文时禁止投放冷笑话候选、同步清空待收网包袱（明确主动点名想听笑话的除外）。
  - **`RE-P1-03`（`personas/rim.md`）**：原位净减精简“不当养生监工/接住最后一句就收”（55→45 字，新增 Core 规则 0 条）。
- **运维同步说明**：随本轮上线已规划将生产机 `~/.dsh/plugins-data/aurabot/personas/rim.md` 同步更新为新版 `personas/rim.md`，并把残留备份 `personas/rim.md.bak-*` 移出 `personas/` 目录外（`~/.dsh/plugins-data/aurabot/.persona-backup/`）。

### 4. 2026-12-19 实聊体检、记忆清洗、会话重置与节奏治理记录

- **体检基线（2026-12-16～12-19 四天实聊 + 运行数据 6 维评分）**：
  - 视角与人设保真：`2.0 / 5`（近 6 篇空间日记 100% 夺舍为主人第一人称且 5/6 复读「想吃白米饭」；`memory.sqlite` `profiles` 残留「教主」与提醒依赖描述，705 条记忆含 27 条「教主 + 养生监工」`abstract`；偶发网感口癖与跨语种串词）
  - 反模板与反养生监工：`1.5 / 5`（晚安 4/4 次在道别后继续安排起居；高频出现喝热水/穿厚点/路滑慢走模板与客服收尾）
  - 对话节奏与防刷屏：`2.5 / 5`（单日 `received: 41 / sent: 78`，因 `wrapUp.replyDelaySec=1` 把 `<wait>` 下连发合并压缩到 1 秒，触发 `steer` 插队与跨轮重复回话）
  - 主动触达质量与频次：`2.5 / 5`（`maxPerDay=6`、`awakeFrom=8` 导致早间抢占 `weather` 早安问候，且短口误更正被误采为主动种子）
  - 人格扩展协同：`3.0 / 5`（`meme-wiki` 易把日常词误注入互联网热梗，`livin` 已停用仍常驻加载）
  - 工程可靠性与工具链：`4.5 / 5`（核心与扩展稳定运行，仅 12/19 13:49 前存在已关闭的 `voice` 合成告警）
- **代码仓合入与上线**：
  - **PR #48**（merge `15455904`）：合入原滞留分支 `fix/weather-mute-sticker-b64-heal-stale`（静音期天气预警防丢失、表情 `base64://` 兜底、启动自愈清理失效会话映射），并修复 `extensions/weather/test/providers.test.mjs` 18:00 后未冻结时钟的定时性断言失败；同步清理 4 个已合入旧分支。
  - **PR #49**（merge `c14f1800`，已 `npm run deploy` 上线）：`src/features/qzone.js` 移除「想吃的白米饭」硬编码并补充日记视角隔离约束；`src/purpose/engine.js` 新增短口误/纯填充噪声过滤并禁止模板式起居催促；`src/core/config.js` / `src/chat/wrap-up.js` 将默认 `wrapUp.replyDelaySec` 由 `1` 调至 `4` 秒；`extensions/rim-tavern/lib/scene-masks.mjs` 私聊面具补充短句克制、不当养生监工与晚安即收口规则。
- **生产数据清洗与会话重置明细（停机维护，Docker SnowLuma 全程不断线）**：
  - **备份位置**：`~/.dsh/plugins-data/aurabot/backups/pre-rim-reset-20261219/`（完整备份 `memory.sqlite`、`local-vectors.json`、`config.json`、`sessions.json`、`wrap-up.json`、`diary.json`、`purpose/purpose-state.json`，校验全部非空后方执行写入）。
  - **记忆库清洗（`memory.sqlite`）**：
    - `items`：`705 -> 597`（共删除 `108` 条：27 条「教主/起居催促」`abstract`、7 条 `2026-12-16`～`12-19` 夺舍 `diary`、73 条含「教主」旧 `diary`、1 条旧误称记忆 `d91e6b9a`）；其余 1 条含「教主」事件记忆（`ab58c3c1`）已替换为「舞雩」。
    - 解除 127 条指向已删 `abstract` 或残留「教主」的悬挂 `compressedInto` / `supersededText` 字段；核验最终 `items` 与 `profiles` 中「教主」残留均为 `0`。
    - `kv.profiles`：重写主人档案文本，移除「也是琳口中的教主」及「习惯将日常琐事交给琳提醒」，保留真实偏好与生活背景。
    - `kv.styles.self`：清空 6 条误记入机器人自身风格的用户口癖（保留 `qq:*` 与 `group:*` 风格记录）；`kv.shortTerm` 置空；删除 `kv.assoc` 与 `kv.assocSig` 待自动重建。
    - `local-vectors.json`：同步剔除已删/已改条目向量与签名（`468 -> 418`）。
  - **生产配置前后对照（`config.json`）**：

    | 配置项 | 变更前 | 变更后 |
    |---|---|---|
    | `wrapUp.replyDelaySec` | `1` | `4` |
    | `ext.purpose.maxPerDay` | `6` | `3` |
    | `ext.purpose.pacing` | 默认（`1x`） | `conservative`（`1.5x`） |
    | `ext.purpose.awakeFrom` | 继承 `8` | `9`（错开早安窗口） |
    | `modules.livin.enabled` | `true`（内部已关） | `false` |
    | `modules.meme-wiki.enabled` | `true` | `false`（观察一周） |

  - **会话与主动状态重置**：
    - `sessions.json`：移除 `private:<owner>`、`system:diary`、`system:purpose-score:score`（保留 `system:autotelic-*` 与 `system:ext-little-notes`）。
    - `wrap-up.json`：重置为空表 `{"v": 1, "chats": {}}`。
    - `purpose/purpose-state.json`：清空 `goals`（`30 -> 0`）、`observations`（`80 -> 0`）、`pending`（`0 -> 0`），`drives` 归中为 `0.5`（保留 `replyHours` / `replyWeekday` / `replyHoursSeen` 习惯直方图）。
  - **启动核验**：`rimbot-dsh.service` 为 `active`，OneBot WS `connected`，安静时段已派生为 `23:00 ~ 09:00`，`livin` 与 `meme-wiki` 未再加载，零启动报错。
- **回滚方法（如出现不良影响）**：
  - **代码回滚**：执行 `npm run deploy -- --rollback`（切回部署前版本并重启服务）。
  - **数据/配置回滚**：停 `rimbot-dsh.service` → 将 `~/.dsh/plugins-data/aurabot/backups/pre-rim-reset-20261219/` 内 7 个文件拷回数据目录原路径（先清掉多余的 `memory.sqlite-wal` / `-shm`）→ 重启 `rimbot-dsh.service` 并确认 OneBot WS 重连。
- **3～5 天复盘验收清单**（下次评估 Bot 状态时逐项对照）：
  1. 新生成的空间日记是否稳定保持琳自身视角、不再写主人去食堂/工位/买衣服，且不再复读「白米饭」；
  2. 新压缩生成的 `abstract` 长期印象及私聊回复是否做到 **0 次「教主」**、**0 次跨语种串词**；
  3. 晚安/简短道别是否干净收口，养生监工体与反问结尾频率是否显著下降；
  4. 单日回复/输入比（`sent / received`）是否从 `~1.9` 回落，语音/图文连发是否减少 `steer` 插队与跨轮重复回话；
  5. `purpose` 主动触达是否稳定在每日 2～3 次、不再抢占早安问候、不再拿口误短句开场；
  6. 关闭 `meme-wiki` 后，日常语感是否更干净克制（若反而丢失期望的接梗体验，可随时在面板重新启用）。

### 5. 远期可选增强
- 为 `extensions/rim-tavern/` 补充 `panel.js`，支持在 Web 面板直接增删“冷笑话小本本”条目、查看每条梗的接梗/冷场命中情况；
- 若未来开放 QQ 群聊白名单，再针对性补跑一次 `OOC-05` 群聊实测验收。
