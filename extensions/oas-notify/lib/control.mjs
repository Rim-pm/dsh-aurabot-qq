import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ACTION_STATE, CONTROL_ACTIONS, CONTROL_SPECS, MAX_ACTIONS, SOLO_COMMAND } from './constants.mjs'
import { summarizeActions } from './format.mjs'
import { appendJsonl, clean, clipText, dayKey, num, paramList, parseHM, readJsonl, sanitizeParams, sleep } from './utils.mjs'

export function createControlService({ api, settings, state, saveState, actionsFile, controlOn, fetchConfigList, policyMap }) {
  function readActions() {
    return readJsonl(actionsFile)
  }

  function recordAction(row) {
    state.actSeq = num(state.actSeq, 0) + 1
    const out = { id: 'c' + state.actSeq, seq: state.actSeq, ...row }
    appendJsonl(actionsFile, out)
    const all = readActions()
    if (all.length > MAX_ACTIONS) {
      try { writeFileSync(actionsFile, all.slice(-MAX_ACTIONS).map((r) => JSON.stringify(r)).join('\n') + '\n') } catch (error) {}
    }
    return out
  }

  function invocationOf(scriptKey, shellKey, defaultName, launcher) {
    const script = clean(settings()[scriptKey], 500)
    const dir = clean(settings().oasDir, 500)
    const file = script || (dir ? join(dir, 'deploy', 'launcher', launcher) : '')
    const shell = clean(settings()[shellKey], 200) || (process.platform === 'win32' ? 'powershell' : 'pwsh')
    if (file && existsSync(file)) return { command: shell, prefix: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file] }
    return { command: defaultName, prefix: [] }
  }

  function oascInvocation() {
    return invocationOf('oascScript', 'oascShell', 'oasc', 'oasc.ps1')
  }

  function oasInvocation() {
    return invocationOf('oasScript', 'oasShell', 'oas', 'oas.ps1')
  }

  function runCommand(inv, args) {
    const spawnFn = api.spawn || spawn
    const timeoutMs = Math.max(5, num(settings().controlTimeoutSec, 60)) * 1000
    return new Promise((resolve) => {
      let out = ''
      let err = ''
      let child
      try {
        child = spawnFn(inv.command, [...inv.prefix, ...args], { windowsHide: true, env: process.env })
      } catch (error) {
        return resolve({ ok: false, code: -1, message: error.message, stdout: '', stderr: '' })
      }
      let done = false
      const finish = (result) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(result)
      }
      const timer = setTimeout(() => {
        try { child.kill?.() } catch (error) {}
        finish({ ok: false, code: -1, message: '控制命令超时', stdout: out, stderr: err })
      }, timeoutMs)
      if (timer && typeof timer.unref === 'function') timer.unref()
      child.stdout?.on('data', (d) => { out += d })
      child.stderr?.on('data', (d) => { err += d })
      child.on?.('error', (error) => finish({ ok: false, code: -1, message: error.message, stdout: out, stderr: err }))
      child.on?.('close', (code) => finish({
        ok: code === 0,
        code,
        message: (err || out || '').trim().slice(-800),
        stdout: out,
        stderr: err,
      }))
    })
  }

  const runOasc = (args) => runCommand(oascInvocation(), args)
  const runOas = (args) => runCommand(oasInvocation(), args)

  function beforeOf(name) {
    return state.watch?.[name]?.state || ''
  }

  function collect(result, target, label, before) {
    target.results.push({ ...(label ? { instance: label } : {}), ok: result.ok, message: result.ok ? '已提交' : result.message, before })
    target.stdout = (target.stdout || '') + (result.stdout || '')
    target.stderr = (target.stderr || '') + (result.stderr || '')
    return result
  }

  /** 按动作映射到 oasc / oas，返回逐实例结果；不拼 shell，参数一律数组。 */
  async function runMapped(action, params, instances, names) {
    const out = { results: [], stdout: '', stderr: '' }
    if (action === 'start' || action === 'stop' || action === 'restart' || action === 'disable' || action === 'enable') {
      const labelOf = { start: '启动完成', stop: '停止完成', disable: '已停用', enable: '已启用' }
      for (const name of instances) {
        if (action === 'restart') {
          const stop = await runOasc(['stop', name])
          out.stdout += stop.stdout || ''
          out.stderr += stop.stderr || ''
          if (!stop.ok) {
            out.results.push({ instance: name, ok: false, message: '停止失败：' + stop.message, before: beforeOf(name) })
            continue
          }
          await sleep(1000)
          const start = await runOasc(['start', name])
          out.stdout += start.stdout || ''
          out.stderr += start.stderr || ''
          out.results.push({ instance: name, ok: start.ok, message: start.ok ? '重启完成' : '启动失败：' + start.message, before: beforeOf(name) })
        } else {
          const r = await runOasc([action, name])
          out.stdout += r.stdout || ''
          out.stderr += r.stderr || ''
          out.results.push({ instance: name, ok: r.ok, message: r.ok ? (labelOf[action] || '完成') : r.message, before: beforeOf(name) })
        }
      }
      return out
    }
    if (action === 'stopall') {
      const r = await runOasc(['stopall'])
      const list = names.length ? names : Object.keys(state.watch || {})
      if (!list.length) out.results.push({ ok: r.ok, message: r.ok ? '已全部停止' : r.message, before: '' })
      else for (const name of list) out.results.push({ instance: name, ok: r.ok, message: r.ok ? '已全部停止' : r.message, before: beforeOf(name) })
      out.stdout = r.stdout
      out.stderr = r.stderr
      return out
    }
    if (action.startsWith('solo-')) {
      const command = SOLO_COMMAND[action] || action
      const args = [command, ...instances]
      // explor-raid 的脚本不收 --dry-run，别给它塞。
      if (params.dryRun === true && command !== 'explor-raid') args.push('--dry-run')
      const r = await runOasc(args)
      const list = instances.length ? instances : ['']
      for (const name of list) out.results.push({ ...(name ? { instance: name } : {}), ok: r.ok, message: r.ok ? '已提交' : r.message, before: beforeOf(name) })
      out.stdout = r.stdout
      out.stderr = r.stderr
      return out
    }
    if (action === 'runtask') {
      const args = ['runtask', clean(params.task, 120), ...instances]
      if (params.dryRun === true) args.push('--dry-run')
      const r = await runOasc(args)
      for (const name of (instances.length ? instances : [''])) out.results.push({ ...(name ? { instance: name } : {}), ok: r.ok, message: r.ok ? '已提交' : r.message, before: beforeOf(name) })
      out.stdout = r.stdout
      out.stderr = r.stderr
      return out
    }
    if (action === 'analyze') {
      const r = await runOasc(['analyze'])
      collect(r, out, '', '')
      out.results[0].message = r.ok ? '统计完成' : r.message
      return out
    }
    if (action === 'evo-status') {
      const r = await runOasc(['evo', 'status'])
      collect(r, out, '', '')
      out.results[0].message = r.ok ? '已获取进化状态' : r.message
      return out
    }
    if (action === 'evo-start' || action === 'evo-stop') {
      const args = ['evo', action === 'evo-start' ? 'start' : 'stop']
      if (params.dryRun === true) args.push('--dry-run')
      const r = await runOasc(args)
      collect(r, out, '', '')
      return out
    }
    if (action === 'evo-set') {
      const args = ['evo', 'set', ...paramList(params.pairs)]
      if (params.apply === true) args.push('--apply')
      const r = await runOasc(args)
      collect(r, out, '', '')
      out.results[0].message = r.ok ? (params.apply === true ? '已写入' : '已预览') : r.message
      return out
    }
    if (action === 'oas-run') {
      const r = await runOas(['run', clean(params.script, 300), ...paramList(params.args)])
      collect(r, out, '', '')
      out.results[0].message = r.ok ? '脚本已执行' : r.message
      return out
    }
    if (action === 'backend-start') {
      const args = ['start']
      if (params.noMumu === true) args.push('--no-mumu')
      const r = await runOas(args)
      collect(r, out, '', '')
      out.results[0].message = r.ok ? '已提交' : r.message
      return out
    }
    if (action === 'backend-stop') {
      const r = await runOas(['stop'])
      collect(r, out, '', '')
      out.results[0].message = r.ok ? '已停止' : r.message
      return out
    }
    if (action === 'backend-status') {
      const r = await runOas(['status'])
      collect(r, out, '', '')
      out.results[0].message = r.ok ? '已获取环境状态' : r.message
      return out
    }
    out.results.push({ ok: false, message: '这个动作还没接', before: '' })
    return out
  }

  function validScript(script) {
    const s = clean(script, 300)
    if (!s || !s.endsWith('.py')) return false
    if (s.startsWith('/') || /^[A-Za-z]:/.test(s) || s.includes('..')) return false
    if (/[\s;&|`$<>"'*?]/.test(s)) return false
    return true
  }

  /** 给宿主 /open/app/oas/control 用：结构化结果，一行一个实例。 */
  async function controlAction(action, params = {}, meta = {}) {
    if (!controlOn()) return { ok: false, code: 400, message: '控制命令已关闭，先在面板打开' }
    const spec = CONTROL_SPECS.get(action)
    if (!spec) return { ok: false, code: 400, message: '没有这个控制动作' }
    if (spec.enabled === false) return { ok: false, code: 400, message: '这个动作在面板里关掉了' }
    const p = params && typeof params === 'object' ? params : {}
    const instances = paramList(p.instances)
    let names = []
    const needNames = Boolean(spec.params.instances) || action === 'stopall' || action.startsWith('solo-') || action === 'runtask'
    if (needNames) {
      try {
        names = await fetchConfigList()
      } catch (error) {
        return { ok: false, code: 400, message: `先确认实例名：查不到 /config_list（${error.message}）` }
      }
      if (spec.params.instances === 'required' && !instances.length) {
        return { ok: false, code: 400, message: '要操作哪个实例？', instances: names }
      }
      const bad = instances.filter((name) => !names.includes(name))
      if (bad.length) return { ok: false, code: 400, message: `没有这些实例：${bad.join('、')}。现有：${names.join('、') || '（空）'}`, instances: names }
      // 白名单越界：一批里只要有一个不允许就整批拒绝，别执行一半。
      const policy = policyMap()
      const denied = instances.filter((name) => {
        if (!Object.hasOwn(policy, name)) return false
        const entry = policy[name]
        if (!entry || typeof entry !== 'object' || !Array.isArray(entry.actions)) return false
        return !entry.actions.includes(action)
      })
      if (denied.length) {
        const name = denied[0]
        return {
          ok: false,
          code: 400,
          error: 'instance-action-not-allowed',
          instance: name,
          action,
          allowed: Array.isArray(policy[name]?.actions) ? policy[name].actions : [],
          message: `${name}不支持「${spec.label || action}」`,
        }
      }
    }
    if (spec.params.task && !clean(p.task, 120)) return { ok: false, code: 400, message: '要跑哪个任务？' }
    if (spec.params.script && !validScript(p.script)) {
      return { ok: false, code: 400, message: '脚本路径要相对 OAS 项目目录、以 .py 结尾，不能是绝对路径或含 ..' }
    }
    const { results, stdout, stderr } = await runMapped(action, p, instances, names)
    const allOk = results.length > 0 && results.every((r) => r.ok !== false)
    let last = null
    for (const r of results) {
      last = recordAction({
        at: Date.now(),
        chatId: clean(meta.chatId, 80),
        userId: clean(meta.userId, 80),
        action,
        ...(r.instance ? { instance: r.instance } : {}),
        before: r.before || '',
        ok: r.ok !== false,
        message: r.message || '',
        source: clean(meta.source, 20) || 'app',
        requestId: clean(meta.requestId, 120),
        params: sanitizeParams(p),
      })
      if (r.ok !== false && r.instance && ACTION_STATE[action]) {
        state.watch[r.instance] = { ...(state.watch[r.instance] || {}), state: ACTION_STATE[action], at: Date.now() }
      }
      if (r.ok !== false && CONTROL_ACTIONS.has(action) && String(settings().memoryMode) === 'each') rememberAction(action)
    }
    saveState()
    const out = { ok: allOk, action, results, ...(last ? { audit: { seq: last.seq, id: last.id } } : {}) }
    if (action === 'oas-run') {
      out.stdout = clipText(stdout)
      out.stderr = clipText(stderr)
    }
    if (!allOk) out.message = '有一部分没成'
    return out
  }

  /** QQ 的 /oas start|stop|restart：复用 controlAction，返回人话。 */
  async function control(action, instances, meta = {}) {
    if (!instances.length) return '要操作哪个实例？例如 /oas start 御魂1'
    const r = await controlAction(action, { instances }, { ...meta, source: 'qq' })
    if (r.code === 400 && !r.results) return r.message
    if (!r.results) return r.message || '没执行'
    return r.results.map((x) => `${x.instance || 'OAS'}：${x.message}`).join('\n')
  }

  function rememberAction(action) {
    const memory = api.use('memory')
    if (!memory?.addEvent) return
    const label = action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'
    try {
      memory.addEvent({ text: `帮主人${label}了一个游戏脚本。`, tags: ['oas', '日常'], importance: 0.4 })
    } catch (error) {
      api.log.warn('OAS 行为记忆写入失败：', error.message)
    }
  }

  async function tickSummary(now = Date.now()) {
    if (String(settings().memoryMode || 'daily') !== 'daily') return ''
    const at = parseHM(settings().summaryAt) ?? (23 * 60 + 50)
    const d = new Date(now)
    if (d.getHours() * 60 + d.getMinutes() < at) return ''
    const today = dayKey(now)
    if (state.lastSummaryDay === today) return ''
    const text = summarizeActions(readActions(), today)
    state.lastSummaryDay = today
    saveState()
    if (!text) return ''
    const memory = api.use('memory')
    if (!memory?.addEvent) return ''
    try {
      memory.addEvent({ text, tags: ['oas', '日常'], importance: 0.4 })
    } catch (error) {
      api.log.warn('OAS 每日汇总写入失败：', error.message)
      return ''
    }
    return text
  }

  function pendingConfirmOf(action, instances, meta) {
    const token = String(Date.now()).slice(-6)
    state.pendingConfirm = { token, action, instances, at: Date.now(), chatId: clean(meta.chatId, 80), userId: clean(meta.userId, 80) }
    saveState()
    const label = action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'
    return `要${label} ${instances.join('、')}？30 秒内发 /oas confirm ${token}`
  }

  function takeConfirm(token, meta) {
    const p = state.pendingConfirm
    if (!p) return { error: '没有待确认的操作。' }
    if (Date.now() - num(p.at, 0) > 30_000) {
      state.pendingConfirm = null
      saveState()
      return { error: '确认超时，请重新发命令。' }
    }
    if (String(token) !== String(p.token)) return { error: '确认码不对。' }
    if (p.chatId && meta.chatId && p.chatId !== meta.chatId) return { error: '确认要在发起命令的聊天里。' }
    if (p.userId && meta.userId && p.userId !== meta.userId) return { error: '确认要由发起命令的人来发。' }
    state.pendingConfirm = null
    saveState()
    return { action: p.action, instances: p.instances }
  }

  return { readActions, controlAction, control, tickSummary, pendingConfirmOf, takeConfirm }
}
