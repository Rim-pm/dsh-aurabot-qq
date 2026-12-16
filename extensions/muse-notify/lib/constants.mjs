// 常量、默认配置与面板设置表单定义。

export const DEFAULT_BASE_URL = 'http://127.0.0.1:18447'
export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
export const CONTROL_ACTIONS = new Set(['snooze', 'mute_today', 'complete', 'resume'])
export const STYLE_MODES = new Set(['persona', 'direct'])

export const defaults = {
  enabled: true,
  baseUrl: DEFAULT_BASE_URL,
  target: '',
  style: 'persona',
  recordChatLog: true,
  pollSec: 60,
  contextTtlHours: 6,
}

export const settingFields = [
  { key: 'enabled', label: '启用 Muse 提醒消费', type: 'switch', hint: '关闭后停止连接本机 SSE 提醒流与轮询' },
  { key: 'baseUrl', label: '本机回环服务地址', type: 'text', placeholder: DEFAULT_BASE_URL, hint: '仅允许本机回环地址（127.0.0.1 / localhost / ::1），防止 SSRF' },
  { key: 'target', label: '推送目标（留空默认主人私聊）', type: 'text', placeholder: '留空即主人私聊，或填 private:QQ号 / group:群号', hint: '默认主人私聊，自然语言控制仅在主人私聊生效' },
  {
    key: 'style',
    label: '提醒表达口吻',
    type: 'select',
    options: [
      { value: 'persona', label: '琳口吻转述（5 秒超时回退原文）' },
      { value: 'direct', label: '直接原文（结构化直发）' },
    ],
  },
  { key: 'recordChatLog', label: '记入聊天流水', type: 'switch', hint: '开启后提醒会作为主动关心记入当天聊天流水，方便她后续自然接话' },
  { key: 'pollSec', label: '兜底轮询间隔（秒）', type: 'number', min: 15, max: 600, step: 5, hint: 'SSE 实时流之外的兜底扫描周期，默认 60 秒' },
  { key: 'contextTtlHours', label: '对话上下文保留时长（小时）', type: 'number', min: 1, max: 24, step: 1, hint: '已发提醒在近期对话上下文中保留的时长，跨 04:00 日切也会自动失效' },
]
