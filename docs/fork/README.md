# Fork 文档索引

> 说明：`docs/` 根目录保持上游文档；本目录（`docs/fork/`）存放本 fork 现行有效的设计契约、集成规格与运维对照；已完成的历史施工方案与 followup 归档在 [archive/](archive/)。

## 现行设计契约与参考文档

| 文档 | 内容 | 状态 |
|---|---|---|
| [MOBILE-CONSOLE-ARCHITECTURE.md](MOBILE-CONSOLE-ARCHITECTURE.md) | 独立扩展 `extensions/mobile-console`（`/ext/mobile-console/*`）契约、接口清单与反向挂载协议 | 现行契约 |
| [MOBILE-MAGPIE-HANDOFF.md](MOBILE-MAGPIE-HANDOFF.md) | 手机端 `/magpie` 二级页服务端额度监控与模型级启停接口契约、TS 类型与 App 接入交接 | 现行交接 |
| [AGY-CONSOLE-DESIGN.md](AGY-CONSOLE-DESIGN.md) | Antigravity 会话状态控制台扩展（`extensions/agy-console`）架构、10 态状态机、三端盯守协议与手机端 TS 契约 | 阶段 1 已实现 |
| [MOBILE-BACKUP-DESIGN.md](MOBILE-BACKUP-DESIGN.md) | 手机端备份管理方案设计（全量/仅配置打包、云备份联动与受控流式下载契约） | 定稿契约 |
| [FORK-DESIGN.md](FORK-DESIGN.md) | 本 fork 相对上游的定制设计与运维差异（扩展、`wrapUp`、`feed`、安全闸与核内 5 组补丁台账） | 现行说明 |
| [CHANGELOG.md](CHANGELOG.md) | 本 fork 独有演进与修复记录（上游 `CHANGELOG.md` 保持同步） | 现行记录 |
| [PITFALLS.md](PITFALLS.md) | 本 fork 排坑备忘（上游 `docs/pitfalls.md` 保持同步） | 现行记录 |
| [BACKUP-SYSTEMS.md](BACKUP-SYSTEMS.md) | 一键/云备份、长期内容寻址归档、本机定时备份三套机制对照 | 现行说明 |
| [SERVER-DEPLOY.md](SERVER-DEPLOY.md) | Linux 服务器无头部署手册（Docker SnowLuma + Magpie + DSH & Aurabot、Tailscale/私有 DERP 与拓扑监控） | 现行运维 |
| [MOBILE-APP-CONSOLE.md](MOBILE-APP-CONSOLE.md) | 手机控制台 App 的开放接口鉴权、接口清单与社区模块适配方案 | 现行规格 |
| [NETWORK-TOPOLOGY-MOBILE.md](NETWORK-TOPOLOGY-MOBILE.md) | 手机端组网拓扑可视化（方案 A 同心星轨雷达）、双通道架构与 JSON 契约 | 定稿方案 |
| [OAS-INTEGRATION.md](OAS-INTEGRATION.md) | OAS × RimBot 联动方案（`oas-notify`、记忆防火墙、主动观察与控制边界） | 现行方案 |
| [INSTANCE-STATUS-DESIGN.md](INSTANCE-STATUS-DESIGN.md) | 实例状态契约与 RimBot 角色收敛设计（透明代理 `/ext/mobile-console/oas/status`） | 方案定稿 |
| [FAILURE-RECOVERY.md](FAILURE-RECOVERY.md) | 网关抖动 / 模型故障 / 重启场景下的暂存与补处理机制梳理 | 现行梳理 |
| [rim-dossier.md](rim-dossier.md) | 琳（Rim / 림）基础人设文本资产分析与人格卡设计依据 | 参考档案 |
| [RIM-TAVERN-DESIGN.md](RIM-TAVERN-DESIGN.md) | 原版琳人设重构、`extensions/rim-tavern`（v0.1.0）设计与 Step 4 评测待办手册 | 现行设计 |
| [REFACTOR-BACKLOG.md](REFACTOR-BACKLOG.md) | 架构收口阶段一/二/三重构与治理待办台账 | 治理台账 |
| [POLISH-BACKLOG.md](POLISH-BACKLOG.md) | 后续模块打磨、社区市场发布与上游差量收敛待办台账 | 规划台账 |

## 历史施工方案与 Follow-up 归档（`archive/`）

| 文档 | 内容 |
|---|---|
| [archive/BILI-OBSERVER-PLAN.md](archive/BILI-OBSERVER-PLAN.md) | B 站模块「观察者模式」改造施工方案（已拆为 `extensions/bili-observer`） |
| [archive/BILI-GZR-V2-PLAN.md](archive/BILI-GZR-V2-PLAN.md) | `bili-gzr` v2.0 彻底解耦与社区规范重构方案（替代 `bili-observer`，已完成并归档） |
| [archive/PRIVATE-MODS-PLAN.md](archive/PRIVATE-MODS-PLAN.md) | 私聊社区模块引入核验、风险排序与命令前缀冲突修复方案 |
| [archive/BILI-JUDGE-FOLLOWUP.md](archive/BILI-JUDGE-FOLLOWUP.md) | B 站订阅判定重放实验暴露的问题与整改记录 |
| [archive/FEED-TARGET-FOLLOWUP.md](archive/FEED-TARGET-FOLLOWUP.md) | 信息投放群（`feedChatId`）后续接入待决策清单 |
| [archive/DOUYIN-SAVE-V1-PLAN.md](archive/DOUYIN-SAVE-V1-PLAN.md) | `douyin-save` v1.0 彻底去 `dtk` 极简重构与社区市场规范化方案（已完成并归档） |
| [archive/OPEN-APP-ARCHITECTURE.md](archive/OPEN-APP-ARCHITECTURE.md) | 第一阶段核内 `/open/app/*` 接口架构规范（已由 `extensions/mobile-console` 取代并归档） |
