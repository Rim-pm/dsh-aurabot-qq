# Antigravity 控制台（`agy-console`）

Aurabot 独立扩展：接收本机 Windows 工作站通过 Tailscale 内网 HTTPS 单向上报的 Antigravity 会话脱敏快照，在服务端维护 10 态会话视图与统一盯守列表（Watchlist），通过 QQ 即时提醒主人并向手机控制台反向挂载只读 + 盯守接口。

## 核心能力

1. **10 态会话状态机**
   - 精确区分 `running`、`chat_wait`、`waiting_exp`、`waiting_task`、`waiting_subagent`、`waiting_timer`、`waiting_user`、`idle`、`stale`、`cancelled`。
   - 避免把正在等待其他对话（`chat_wait.py`）、本地实验（`expctl`）、后台命令、子代理或定时器的会话误判为已完成。
2. **单向 Push 上报 + 自适应轮询提示**
   - 暴露三条上报路由（前缀 `/aurabot/api/ext/agy-console/ingest`），使用独立 `ingestToken` 常量时间 Bearer 校验：
     - `POST /ingest/snapshot`：周期快照心跳，响应回传 `watchedIds` 与建议间隔 `pollHintSec`（有盯守时默认 `5s`，常态 `15s`）。
     - `POST /ingest/watch`：由会话内 CLI 显式开启/取消盯守，可附带当前会话快照。
     - `POST /ingest/notify`：显式单次完成/自定义提醒直推（按 `eventId` 幂等去重）。
   - 连续超过 `offlineAfterSec`（默认 `90s`）无心跳时自动判定为工作站离线，保留最后快照且不误报完工。
3. **三端显式盯守与琳的参与感**
   - 盯守入口：手机端 `POST /ext/mobile-console/agy/watch`、QQ 主人私聊（工具 `agy_watch`/`agy_unwatch`/`agy_status` 与 `/agy` 命令）、以及会话内 `agent/agy_reporter.py watch|notify`。
   - 默认仅对被盯守会话触发 QQ 提醒（`completed` / `waiting_user` / `stale` / `cancelled`），预留 `autoNotifyMinMinutes`（默认 `0` 关闭）。
   - 默认使用 `api.ask` 琳口吻自然转述（5 秒超时回退结构化直发原文），并携带 `{ proactive: true, proactiveCause: 'agy-console' }` 写入当天聊天流水，方便主人顺嘴接话。
4. **手机端反向挂载（`mobile-console`）**
   - 装有 `mobile-console` 时自动挂载 5 条 Bearer 路由：
     - `GET /aurabot/api/ext/mobile-console/agy/overview`
     - `GET /aurabot/api/ext/mobile-console/agy/sessions`
     - `GET /aurabot/api/ext/mobile-console/agy/events`
     - `POST /aurabot/api/ext/mobile-console/agy/watch`
     - `POST /aurabot/api/ext/mobile-console/agy/settings`
   - 在 `GET /aurabot/api/ext/mobile-console/overview` 中可选附带 `agyConsole` 轻量摘要。

## 命令（仅主人私聊）

```text
/agy                查看工作站与会话概况
/agy status         同上
/agy list           列出活跃、等待、待确认与最近完成会话
/agy watch <关键词|id>    开启盯守（once 模式）
/agy unwatch <关键词|id>  取消盯守
/agy help           查看帮助
```

## 安全与隐私边界

- `ingestToken` 未配置时拒绝全部 `/ingest/*` 请求（HTTP `401`）；手机端 `POST /agy/settings` 禁止修改 `ingestToken` 或 `target`。
- 本机 `agent/agy_reporter.py` 仅使用 Python 标准库与只读数据源（SQLite `mode=ro` + `transcript.jsonl` 增量缓存），上报前即剥离代码块、路径、URL 查询串凭据与 token，零 LLM Token 消耗。
- 手机端与桌面面板绝不返回 `ingestToken`、原始 QQ 号/群号或本机绝对路径；开发状态与报错不写入长期记忆库。

## 安装与测试

```powershell
# 首次安装到本机 ~/.dsh/plugins-data/aurabot/modules/agy-console
node extensions/agy-console/scripts/install.mjs

# 仓库改后同步运行副本
npm run sync-ext -- agy-console

# 运行扩展单测
node --test "extensions/agy-console/index.test.mjs" "extensions/agy-console/test/*.test.mjs"

# 本机只读扫描验证（零上报）
python extensions/agy-console/agent/agy_reporter.py scan --limit 8
```
