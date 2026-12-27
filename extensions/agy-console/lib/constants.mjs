// 常量、10 态枚举、默认配置与面板设置表单定义。

export const SESSION_STATES = new Set([
  'running',
  'chat_wait',
  'waiting_exp',
  'waiting_task',
  'waiting_subagent',
  'waiting_timer',
  'waiting_user',
  'idle',
  'stale',
  'cancelled',
])

export const STATE_GROUP_MAP = {
  running: 'active',
  chat_wait: 'waiting',
  waiting_exp: 'waiting',
  waiting_task: 'waiting',
  waiting_subagent: 'waiting',
  waiting_timer: 'waiting',
  waiting_user: 'attention',
  stale: 'attention',
  idle: 'done',
  cancelled: 'done',
}

export const STATE_LABELS = {
  running: '运行中',
  chat_wait: '等待对话',
  waiting_exp: '等待实验',
  waiting_task: '等待任务',
  waiting_subagent: '等待子代理',
  waiting_timer: '等待定时',
  waiting_user: '等你拍板',
  stale: '疑似卡死',
  idle: '已结束',
  cancelled: '已取消',
}

export const ACTIVE_STATES = new Set([
  'running',
  'chat_wait',
  'waiting_exp',
  'waiting_task',
  'waiting_subagent',
  'waiting_timer',
])

export const WAITING_STATES = new Set([
  'chat_wait',
  'waiting_exp',
  'waiting_task',
  'waiting_subagent',
  'waiting_timer',
])

export const ATTENTION_STATES = new Set(['waiting_user', 'stale'])
export const DONE_STATES = new Set(['idle', 'cancelled'])

export const WAIT_KINDS = new Set([
  'chat_wait',
  'night_queue',
  'expctl',
  'task',
  'subagent',
  'timer',
  'cron',
])

export const SESSION_GROUPS = new Set(['all', 'active', 'waiting', 'attention', 'done'])
export const WATCH_MODES = new Set(['once', 'persistent'])
export const WATCH_SOURCES = new Set(['app', 'qq', 'cli'])
export const WATCH_STATUSES = new Set(['watching', 'triggered', 'cancelled'])
export const STYLE_MODES = new Set(['persona', 'direct'])
export const EVENT_TYPES = new Set([
  'completed',
  'waiting_user',
  'stale',
  'cancelled',
  'manual_notify',
])

export const defaults = {
  enabled: true,
  ingestToken: '',
  target: '',
  pushEnabled: true,
  style: 'persona',
  logProactive: true,
  quietFrom: '',
  quietTo: '',
  offlineAfterSec: 90,
  staleSeconds: 600,
  idleDebounceSec: 10,
  autoNotifyMinMinutes: 0,
  pollNormalSec: 15,
  pollWatchedSec: 5,
}

export const settingFields = [
  { key: 'enabled', label: '启用 Antigravity 控制台', type: 'switch', hint: '关闭后停止接收上报、暂停盯守提醒与手机端摘要' },
  { key: 'ingestToken', label: '工作站上报密钥（Bearer）', type: 'password', hint: '留空则拒绝一切 /ingest/* 上报；仅通过 Tailscale 内网 HTTPS 传递' },
  { key: 'target', label: '推送目标（留空默认主人私聊）', type: 'text', placeholder: '留空即主人私聊，或填 private:QQ号 / group:群号', hint: '默认主人私聊；自然语言工具与 /agy 命令仅在主人私聊生效' },
  { key: 'pushEnabled', label: '启用 QQ 提醒推送', type: 'switch', hint: '关闭后仍记录状态与事件日志，但不主动发 QQ' },
  {
    key: 'style',
    label: '提醒表达口吻',
    type: 'select',
    options: [
      { value: 'persona', label: '琳口吻转述（5 秒超时回退原文）' },
      { value: 'direct', label: '直接原文（结构化直发）' },
    ],
  },
  { key: 'logProactive', label: '记入聊天流水', type: 'switch', hint: '开启后提醒会作为主动互动写入当天聊天流水，方便你直接回复接话' },
  { key: 'quietFrom', label: '静默开始时间（HH:MM）', type: 'text', placeholder: '例如 01:00，留空不启用', hint: '上海时间；静默期间仅记录事件日志不主动打扰' },
  { key: 'quietTo', label: '静默结束时间（HH:MM）', type: 'text', placeholder: '例如 08:00，留空不启用', hint: '支持跨午夜，例如 01:00 ~ 08:00' },
  { key: 'offlineAfterSec', label: '工作站离线判定（秒）', type: 'number', min: 30, max: 600, step: 10, hint: '超过该时长未收到心跳即显示「工作站离线」' },
  { key: 'staleSeconds', label: '疑似卡死阈值（秒）', type: 'number', min: 120, max: 7200, step: 60, hint: 'running 状态长时间无进度变化时标记为 stale' },
  { key: 'idleDebounceSec', label: '完工防抖时长（秒）', type: 'number', min: 0, max: 120, step: 5, hint: '从活跃态进入 idle 后等待确认的防抖窗口，防止瞬态误报' },
  { key: 'autoNotifyMinMinutes', label: '长任务自动提醒阈值（分钟）', type: 'number', min: 0, max: 240, step: 1, hint: '0 = 关闭（仅提醒显式盯守的会话）；大于 0 时连续运行达标也会提醒' },
  { key: 'pollNormalSec', label: '常态上报建议间隔（秒）', type: 'number', min: 5, max: 120, step: 5, hint: '无盯守会话时回传给采集器的建议周期' },
  { key: 'pollWatchedSec', label: '盯守上报建议间隔（秒）', type: 'number', min: 2, max: 60, step: 1, hint: '存在盯守会话时回传给采集器的加速周期' },
]
