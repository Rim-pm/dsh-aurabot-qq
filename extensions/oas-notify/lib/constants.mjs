export const KINDS = new Set(['fatal', 'error', 'warning', 'info'])
export const KIND_LABEL = { fatal: '致命', error: '错误', warning: '警告', info: '消息' }
export const STATE_LABEL = { inactive: '未运行', running: '运行中', warning: '异常', updating: '更新中' }
export const CONTROL_ACTIONS = new Set(['start', 'stop', 'restart'])
export const MAIN_MODES = new Set(['on', 'paused', 'off'])
export const ROUTE_MODES = new Set(['qq', 'app', 'both', 'split'])
export const MAX_TEXT = 2000
export const MAX_ALERTS = 1000
export const MAX_ACTIONS = 2000
// 收工提示：下次执行必须明显在将来，才算「今天的都做完了」；连续两次空闲才确认，
// 避开任务之间的空档。只聚合本轮真正跑过任务的实例，没跑过的不参与，避免被闲置实例卡住。
export const DONE_FUTURE_MS = 60 * 60_000
export const DONE_CONFIRM_MS = 20_000
export const DONE_RECENT_ERROR_MS = 10 * 60_000
export const DONE_MAX_AGE_MS = 24 * 3600_000

// App 控制目录（契约 §3.6 / 交接 §3.6）。App 没有硬编码动作，全靠这份清单渲染；
// 以后加指令只要参数形态是 instances / task / script / args / pairs 之一，App 零改动。
// group 只认这六个：instance / solo / task / evo / backend / console。
export const CATALOG = [
  { id: 'start', label: '启动', group: 'instance', risk: 'medium', confirm: 'optional', params: { instances: 'required' }, enabled: true, hint: '没在跑的实例' },
  { id: 'stop', label: '停止', group: 'instance', risk: 'high', confirm: 'required', params: { instances: 'required' }, enabled: true, confirmText: '正在跑的场次会中断，这一场的进度不保留' },
  { id: 'restart', label: '重开', group: 'instance', risk: 'high', confirm: 'required', params: { instances: 'required' }, enabled: true },
  { id: 'stopall', label: '全部停止', group: 'instance', risk: 'high', confirm: 'required', params: {}, enabled: true },
  { id: 'disable', label: '停用', group: 'instance', risk: 'high', confirm: 'required', params: { instances: 'required' }, enabled: true },
  { id: 'enable', label: '启用', group: 'instance', risk: 'high', confirm: 'required', params: { instances: 'required' }, enabled: true },
  { id: 'solo-explore', label: '只跑探索', group: 'solo', risk: 'high', confirm: 'required', params: { instances: 'optional' }, enabled: true },
  { id: 'solo-raid', label: '只跑突破', group: 'solo', risk: 'high', confirm: 'required', params: { instances: 'optional' }, enabled: true },
  { id: 'solo-climb', label: '只爬塔', group: 'solo', risk: 'high', confirm: 'required', params: { instances: 'optional' }, enabled: true },
  { id: 'solo-evo', label: '只跑进化', group: 'solo', risk: 'high', confirm: 'required', params: { instances: 'optional' }, enabled: true },
  // 适用范围交给 instance-policy.json，源码不写死实例名；命令名 explor-raid 见 SOLO_COMMAND。
  { id: 'solo-explor-raid', label: '探索+突破连跑', group: 'solo', risk: 'high', confirm: 'required', params: { instances: 'optional' }, enabled: true, hint: '先探索、再突破（oasc explor-raid）' },
  { id: 'runtask', label: '跑指定任务', group: 'task', risk: 'high', confirm: 'required', params: { task: { required: true, options: ['Exploration', 'RealmRaid', 'Awake'] }, instances: 'required' }, enabled: true, hint: '任务名 + 实例' },
  { id: 'analyze', label: '分析', group: 'task', risk: 'low', confirm: 'none', params: {}, enabled: true },
  { id: 'evo-status', label: '进化状态', group: 'evo', risk: 'low', confirm: 'none', params: {}, enabled: true },
  { id: 'evo-start', label: '开始进化', group: 'evo', risk: 'high', confirm: 'required', params: { dryRun: 'optional' }, enabled: true },
  { id: 'evo-stop', label: '停止进化', group: 'evo', risk: 'high', confirm: 'required', params: { dryRun: 'optional' }, enabled: true },
  { id: 'evo-set', label: '改进化参数', group: 'evo', risk: 'high', confirm: 'required', params: { pairs: 'optional', apply: 'optional' }, enabled: true },
  { id: 'oas-run', label: '执行脚本', group: 'console', risk: 'extreme', confirm: 'required', params: { script: 'required', args: 'optional' }, enabled: true },
  // 「后端」在面板里指 RimBot 自己的服务，这三条实际动的是 mumu + OAS，label 不能照抄「后端」。
  { id: 'backend-start', label: '启动环境', group: 'backend', risk: 'high', confirm: 'required', params: { noMumu: 'optional' }, enabled: true },
  { id: 'backend-stop', label: '收尾', group: 'backend', risk: 'extreme', confirm: 'required', params: {}, enabled: true, confirmText: '会中断正在跑的场次，然后关掉 OAS 和 YYS；mumu 保留，下次从这里启动就行' },
  { id: 'backend-status', label: '环境状态', group: 'backend', risk: 'low', confirm: 'none', params: {}, enabled: true },
]
export const CONTROL_SPECS = new Map(CATALOG.map((x) => [x.id, x]))
// id 是给 App 看的，命令名是 OAS 的。只有不一致的才登记，别把整张表抄一遍。
export const SOLO_COMMAND = { 'solo-explor-raid': 'explor-raid' }
export const ACTION_STATE = { start: 'running', enable: 'running', stop: 'inactive', disable: 'inactive', restart: 'running' }

export const defaults = {
  baseUrl: '',
  oasDir: '',
  target: '',
  mainMode: 'on',
  routeMode: 'qq',
  receiveEnabled: true,
  pushEnabled: true,
  chatEnabled: true,
  controlEnabled: true,
  mode: 'direct',
  instances: '',
  dedupeSec: 120,
  mergeSec: 0,
  escalateCount: 3,
  quietFrom: '',
  quietTo: '',
  watchSec: 60,
  watchRecover: true,
  doneNotify: true,
  memoryMode: 'daily',
  summaryAt: '23:50',
  confirmControl: false,
  oascScript: '',
  oascShell: '',
  oasScript: '',
  oasShell: '',
  controlTimeoutSec: 60,
}

export const settingFields = [
  { key: 'mainMode', label: '主开关', type: 'select', options: [{ value: 'on', label: '正常' }, { value: 'paused', label: '暂停（仍记账）' }, { value: 'off', label: '彻底关闭' }], hint: 'App 和面板共用。暂停仍写 alerts.jsonl，彻底关闭才完全不处理' },
  { key: 'routeMode', label: '分流', type: 'select', options: [{ value: 'qq', label: 'QQ 全部' }, { value: 'app', label: '只进 App' }, { value: 'both', label: '两边都发' }, { value: 'split', label: '智能分流（只推致命/错误）' }], hint: 'App 永远能读到全部；这里只决定 QQ 推不推' },
  { key: 'baseUrl', label: 'OAS 地址', type: 'text', placeholder: 'http://127.0.0.1:22288', hint: '留空就读下面的 OAS 目录里的 config/deploy.yaml；都没有就用 127.0.0.1:22288' },
  { key: 'oasDir', label: 'OAS 项目目录（可选）', type: 'text', placeholder: 'D:\\OnmyojiAutoScript', hint: '填了就自动读 config/deploy.yaml 的 WebuiHost / WebuiPort，也用于找 oasc.ps1' },
  { key: 'target', label: 'OAS 聊天（通知 + 命令）', type: 'text', placeholder: '留空 = 主人私聊', hint: '可填 private:QQ 或 group:群号。通知只发这里；/oas 命令和自然语言也只在这个聊天里生效' },
  { key: 'receiveEnabled', label: '接收 OAS 通知', type: 'switch', hint: '关掉后 OAS webhook 仍返回成功，但不再记录或推送；主动观察不受影响' },
  { key: 'pushEnabled', label: '主动推送', type: 'switch', hint: '关掉后告警、观察、测试都不发 QQ，只写 alerts.jsonl；/oas status 等查询回复不受影响' },
  { key: 'chatEnabled', label: 'QQ 交互', type: 'switch', hint: '关掉后 /oas 命令和自然语言查询都不响应' },
  { key: 'controlEnabled', label: '控制命令', type: 'switch', hint: '关掉后 /oas start|stop|restart 不执行；查询、黑名单和交互仍可用' },
  { key: 'mode', label: '通知口吻', type: 'select', options: [{ value: 'direct', label: '直发原文' }, { value: 'persona', label: '人设转述' }], hint: '人设转述会多等模型几秒；失败自动回退原文' },
  { key: 'instances', label: '只接收这些实例（可选）', type: 'textarea', placeholder: '御魂1\n御魂2', hint: '一行一个；留空接收全部实例。实例名以 OAS /config_list 为准' },
  { key: 'dedupeSec', label: '去重窗口（秒）', type: 'number', min: 0, max: 3600, step: 10, hint: '同一 eventId/签名在这个时间内重复出现就跳过，默认 120' },
  { key: 'mergeSec', label: '合并窗口（秒）', type: 'number', min: 0, max: 600, step: 5, hint: '大于 0 时，窗口内多条告警合成一条发；0 = 逐条发' },
  { key: 'escalateCount', label: '重复几次升级', type: 'number', min: 1, max: 20, step: 1, hint: '去重窗口内重复到这个次数，额外提醒一次，默认 3' },
  { key: 'quietFrom', label: '静默开始（HH:MM）', type: 'text', placeholder: '23:00', hint: '只压 warning/info；fatal/error 不受影响。两个都填才生效' },
  { key: 'quietTo', label: '静默结束（HH:MM）', type: 'text', placeholder: '08:00' },
  { key: 'watchSec', label: '主动观察间隔（秒）', type: 'number', min: 0, max: 3600, step: 10, hint: '轮询 /home/status，运行中变成异常/未运行就提醒；0 = 关。默认 60。连不上时自动退避，最长 6 小时一次，连上即恢复' },
  { key: 'watchRecover', label: '恢复运行时也说一声', type: 'switch', hint: '异常/未运行恢复成运行中时发一条 info' },
  { key: 'doneNotify', label: '全部任务跑完说一声', type: 'switch', hint: '本轮跑过任务的实例全部空闲、且下次执行都在将来（通常是明天）时只推一条汇总；今天晚些还有排期的会等它跑完；有实例异常结束就不报。主动观察关着也会单独轮询状态，约 60 秒一次' },
  { key: 'memoryMode', label: '行为记忆', type: 'select', options: [{ value: 'off', label: '不记' }, { value: 'daily', label: '每日汇总' }, { value: 'each', label: '每次记一条' }], hint: '只记「帮主人启动/停止/重启了游戏脚本」，不记实例名和报错' },
  { key: 'summaryAt', label: '每日汇总时间（HH:MM）', type: 'text', placeholder: '23:50' },
  { key: 'confirmControl', label: '控制前二次确认', type: 'switch', hint: '默认关；开着时先回确认码，30 秒内发 /oas confirm <码> 才执行' },
  { key: 'oascScript', label: 'oasc 脚本路径（可选）', type: 'text', placeholder: '自动找 <OAS 目录>/deploy/launcher/oasc.ps1', hint: '留空就自动找；找不到时回退到 PATH 里的 oasc' },
  { key: 'oascShell', label: '运行 oasc 的 shell（可选）', type: 'text', placeholder: 'Windows 默认 powershell，其他默认 pwsh', hint: '只有用 .ps1 时才需要' },
  { key: 'controlTimeoutSec', label: '控制命令超时（秒）', type: 'number', min: 5, max: 600, step: 5 },
]
