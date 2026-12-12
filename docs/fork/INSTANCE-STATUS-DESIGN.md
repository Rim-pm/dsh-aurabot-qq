# 实例状态契约与 RimBot 角色收敛设计

> 日期：2026-12-08
> 状态：方案定稿（待 OAS → RimBot → App 分阶段实现）
> 关联：`docs/fork/OAS-INTEGRATION.md`、`归档/rimbot协作/RimBot侧-环境启停-工单.md`

## 1. 背景

App 已经能直接承载通知、控制等核心能力，RimBot 继续作为「App ↔ OAS 的交接员」会带来持续成本：

- **有损转译**：OAS `/home/status` 有 `schedule.pending/waiting`，RimBot 的 `oasInstances`（`src/host.js`）把它整段丢掉。
- **双份 API 要跟**：OAS 每加一个字段（次数上限、队列、uptime），RimBot 就要改映射、补测试、`sync-ext`，App 再跟着调。
- **契约摩擦**：App 90s 超时 vs RimBot 子进程 60s、退出码不可信、`ENV_LABELS` 兜底，都是「中间人转述」的额外成本。

结论：**实例状态的数据源归 OAS，App 直读（或经透明代理）；RimBot 收敛为「观察者 + 窄网关」，不再重塑 OAS 数据。**

## 2. 角色边界

| 层 | 职责 | 明确不做 |
|---|---|---|
| OAS | 唯一事实源，`/home/status` 提供完整实例状态 | 不做鉴权 / 远程暴露 |
| App | 直接消费 OAS 状态契约，自己渲染 | 不依赖 RimBot 补字段 / 兜底 |
| RimBot | 观察者（轮询/告警/审计/历史/记忆）+ 窄网关（鉴权、远程可达、host 级 `oas start/stop`） | 不按字段裁剪 / 重塑 OAS 数据；不承担业务转译 |

判断标准：**OAS 自己能说清的数据，一律不经 RimBot 改形状。**

## 3. 数据契约（OAS `/home/status`，`statusVersion: 2`）

加法式：只加字段、不改旧字段，老 App 不炸。

```jsonc
{
  "ok": true,
  "statusVersion": 2,
  "backend": { "running": true, "startedAt": 1700000000000, "version": "..." },
  "instances": [{
    "name": "御魂1",
    "state": "running",
    "stateCode": 1,

    "instanceStartedAt": 1700000000000,
    "instanceElapsedSec": 7200,

    "runningTask": "Orochi",
    "startedAt": 1700003600000,      // 兼容保留 = 当前 task 开始
    "elapsedSec": 123,               // 兼容保留 = 当前 task 时长
    "taskStartedAt": 1700003600000,  // 语义明确别名
    "taskElapsedSec": 123,

    "nextRun": "2026-12-08 22:00:00",
    "schedule": {
      "running": { "name": "Orochi", "next_run": null },
      "pending": [ { "name": "Restart", "next_run": "..." } ],
      "waiting": [ { "name": "RealmRaid", "next_run": "..." } ]
    },

    "lastError": null,

    "progress": {
      "task": "Orochi",
      "kind": "battle",              // battle | count
      "startedAt": 1700003600000,
      "elapsedSec": 123,
      "done": 12,
      "limit": 30,
      "battles": { "started": 12, "won": 11, "lost": 1 }
    }
  }]
}
```

要点：

- `instanceElapsedSec` 与 `taskElapsedSec` 分开，解决 `elapsedSec` 被误读成实例时长的问题。
- `progress.done/limit` 直接回答「设了 N 次、到第 M 次」；`kind` 区分战斗类和计数类。
- `schedule` 原样保留，即排队信息，不新开接口。

## 4. OAS 侧改动

| 文件 | 改动 |
|---|---|
| `module/server/script_process.py` | `start()` 记 `instance_started_at`；`get_status()` 带出 |
| `module/server/home_router.py` | 组装 `instanceStartedAt/instanceElapsedSec`、`taskStartedAt/taskElapsedSec`、`statusVersion:2` |
| `script.py` | `progress` 增 `kind`；`_progress_supported` 泛化；`_report_progress` 从任务实例取 `done/limit` |
| `tasks/base_task.py` | `report_progress()` 上报 `done`；提供 `progress_meta()` 钩子供任务覆盖 |
| 各 `limit_count` 任务 | 计数循环里补 `self.report_progress()`（Orochi / BondlingFairyland / EvoZone / EternitySea / FallenSun 等） |

## 5. RimBot 侧改动

推荐「透明代理 + 观察者」：

- 新增/改造只读路由（如 `GET /open/app/oas/status`），把 OAS `/home/status` 原样返回（Bearer + 2s TTL），不做字段选择。
- `/open/app/oas/overview` 收敛为观察者摘要（`backend` + `counts` + `alerts/actions`），不再返回被裁剪的 `instances`。
- 保留并强化观察者：`tickWatch`、告警管线、`actions.jsonl` 审计、`nakk/stats/runs.csv` 历史、行为记忆。
- 删除/冻结 `src/host.js` 里 `oasInstances` 的字段白名单式重塑。

## 6. App 侧改动

- 状态读透明代理（或直连），按 `statusVersion` 分支。
- 队列渲染 `schedule.pending/waiting`；进度渲染 `progress.done / progress.limit`。
- 撤掉 `ENV_LABELS`、撤掉 `OAS_ENV_START` 兜底。
- 控制仍走 RimBot（host 级）或 `oasc`，但不依赖 RimBot 返回的实例状态。

## 7. 落地阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 | 冻结契约字段表（三方共同确认） | 对表确认 |
| P1 | OAS 加实例 uptime、task 别名、progress 泛化 | `curl /home/status` 见新字段，老字段不变 |
| P2 | RimBot 加透明代理 + overview 收敛 + 改文档定位 | 代理与 OAS 逐字节一致；观察者回归 |
| P3 | App 切新字段、显示队列与 N/M、撤兜底 | 真机：队列/次数/uptime 正确 |
| P4 | 删深桥接死代码，文档收尾 | `npm run check` 绿 |

每阶段可独立上线；P1 之前 App 不受影响。

## 7.1 落地记录（2026-12-08）

- **P1 已完成**（OAS 仓 `23cb3bb3`）：`statusVersion:2`、`instanceStartedAt/instanceElapsedSec`、`taskStartedAt/taskElapsedSec`、`schedule`、`progress.kind/done/limit`；额外给 Exploration `timeLimitSec/timeRemainingSec`、RealmRaid `tickets/ticketTotal`。
- **P2 已完成**：RimBot 新增 `GET /open/app/oas/status` 原样透传；`overview.instances` 改为原样透传（删 `oasInstances`/`oasLastError` 裁剪），标记过渡保留，P4 移除。
- **待办 P3**：App 消费 `/status`、渲染队列与 `done/limit`、撤 `ENV_LABELS`/`OAS_ENV_START`。
- **待办 P4**：App 迁完后移除 `overview.instances`。

## 8. 取舍与风险

- 透明代理仍是单点，但换来零数据漂移，且鉴权/远程有落点。
- OAS 逐任务补 `report_progress` 是短期手工活，长期由 Script 统一兜 `done/limit`。
- 旧 `startedAt/elapsedSec` 保留一个版本，App 切到 `task*/instance*` 后弃用。
- 上一轮建议的「把 queue/limit/uptime 加进 RimBot」正式改判到 OAS 侧。

## 9. 开发顺序

OAS（数据源）→ RimBot（透明代理 + 观察者）→ App（消费）。前提是 P0 契约三方共同冻结，并保持加法式兼容与双跑窗口。
