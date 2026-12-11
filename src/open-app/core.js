export function mountCoreOpenApp(kit, deps) {
  const { open, openWrite } = kit
  const {
    getConfig, setConfig, readBody, query, use, hub, overview, readPersona, safeId,
    listBackups, redactTokens, groupResponseMode, logger, log, backup,
  } = deps

  // 切换人设（写）：与面板 /persona/use 同口径——人格不存在、或她正忙时不切。
  openWrite('/app/persona/use', async (req) => {
    const b = await readBody(req)
    const id = safeId(b.id)
    const cfg = getConfig()
    if (!readPersona(id)) return { ok: false, message: '没有这个人格' }
    if (id !== safeId(cfg.persona.current) && hub.busy()) return { ok: false, message: '她正在回复或在忙后台的事，等这一轮结束再切' }
    setConfig({ ...cfg, persona: { ...cfg.persona, current: id } })
    log.info(`手机端切换人格 → ${id}`)
    return { ok: true, current: id, message: '切换好了，下一轮回复起生效' }
  }, { max: 6 })

  // 创建备份（写）：异步打包，立刻返回；进度/结果用 /open/app/system 的 backup.last 看。
  openWrite('/app/backup/create', async () => backup.start(), { max: 3, json: false })

  // overview() 很贵（内部 await snowluma.running()，已连接时还会 get_login_info 5s 超时），
  // 六个接口都要用它——App 首屏并发拉六个接口不能把 get_login_info 打六遍，所以加 2s TTL 缓存。
  // 2 秒窗口对首屏够用，下拉刷新间隔必然 > 2s，不会读到明显陈旧的数据。
  let ovCache = { at: 0, p: null }
  const overviewOnce = () => {
    if (ovCache.p && Date.now() - ovCache.at < 2000) return ovCache.p
    ovCache = { at: Date.now(), p: overview().catch((e) => { ovCache = { at: 0, p: null }; throw e }) }
    return ovCache.p
  }
  // 权限位只认三档，没设过的按默认「仅主人」——与 profilePermDefault 同口径。
  const permLevel = (v) => (v === 'off' || v === 'owner' || v === 'all' ? v : 'owner')
  const DOUYIN_APP_PERMS = [['douyinBrowse', 'browse'], ['douyinLike', 'like'], ['douyinComment', 'comment'], ['douyinShareOwner', 'shareOwner'], ['douyinDm', 'dm']]
  const HEYBOX_APP_PERMS = [['heyboxBrowse', 'browse'], ['heyboxLike', 'like'], ['heyboxComment', 'comment'], ['heyboxPost', 'post']]
  const appPerms = (perms, pairs) => Object.fromEntries(pairs.map(([k, out]) => [out, permLevel(perms[k])]))

  open('/app/overview', async () => {
    const o = await overviewOnce()
    const m = o.mood || {}
    const s = o.stats || {}
    const b = o.outbox || {}
    return {
      ok: true,
      mood: { value: m.value ?? 0, label: m.label ?? '', reason: m.reason ?? '', emotionTop: m.emotionTop ?? null },
      outbox: { count: b.count ?? 0, oldestAt: b.oldestAt ?? 0 },
      stats: { received: s.received ?? 0, sent: s.sent ?? 0, voice: s.voice ?? 0, stickers: s.stickers ?? 0, errors: s.errors ?? 0, day: s.day ?? '' },
    }
  })

  open('/app/self', async () => {
    const o = await overviewOnce()
    const p = readPersona(o.persona?.current)
    // 人格文件不存在时回空态错误，别抛——answer() 会把抛错转成 {ok:false,message}
    if (!p) return { ok: false, message: '当前人格不存在' }
    const body = String(p.body || '')
    const mem = use('memory')?.stats?.()
    return {
      ok: true,
      // 只回 App 用得上的字段；raw 是整份 md 原文（含 frontmatter），体积翻倍且用不上
      persona: { id: p.id, name: p.name, tags: p.tags || [], chars: body.length, body },
      prefs: { voiceEngine: o.config?.voice?.engine || 'auto' },
      memory: { count: mem?.count ?? 0, lastConsolidate: o.memory?.lastConsolidate ?? 0 },
    }
  })

  open('/app/memory', async () => {
    const o = await overviewOnce()
    const s = use('memory')?.stats?.() || {}
    // archived 用 stats.outdated（= items.length - live.length）；不要调 memory.archived()，那个会 map 全部过期全文
    return {
      ok: true,
      count: s.count ?? 0,
      archived: s.outdated ?? 0,
      auto: s.auto ?? 0,
      events: s.events ?? 0,
      lastConsolidate: o.memory?.lastConsolidate ?? 0,
      vectorReady: Boolean(s.vectorReady),
      vectorMode: s.vectorMode || '',
      assoc: s.assoc ?? 0,
    }
  })

  open('/app/expression', async () => {
    const o = await overviewOnce()
    const sg = o.song
    // 生图状态只回答「现在能不能画」，不泄漏服务地址/密钥；enabled=false 时 reason 是面板同款人话。
    const img = use('imagegen')
    let imageEnabled = false
    let imageReason = '生图模块没开'
    if (img) {
      try {
        imageEnabled = Boolean(img.enabled?.())
        imageReason = imageEnabled ? '' : String(img.notReadyReason?.() || '')
      } catch (error) { imageReason = '' }
    }
    // 「模块没装/没启用」与「装了但 song.enabled=false」归一成同一个空态
    return {
      ok: true,
      stickers: { count: o.stickers?.count ?? 0 },
      song: {
        enabled: Boolean(sg?.enabled),
        ready: Boolean(sg?.ready),
        current: sg?.current ?? null,
        queue: Array.isArray(sg?.queue) ? sg.queue : [],
      },
      image: { enabled: imageEnabled, reason: imageReason },
      voice: { edgeInstalled: Boolean(o.voice?.edgeInstalled) },
    }
  })

  open('/app/platforms', async () => {
    const o = await overviewOnce()
    const perms = o.config?.profilePerms || {}
    const hb = o.config?.heybox || {}
    const q = o.qzoneSocial
    // 抖音保存数 / 队列在扩展里：没装或没启用就都是 null，不拿 0 冒充。
    let dy = null
    try { dy = await use('douyin-save')?.stats?.() } catch (error) { log.debug('读抖音统计失败：', error.message) }
    return {
      ok: true,
      qzone: { count: q?.count ?? 0, lastRun: q?.lastRun ?? 0, history: Array.isArray(q?.history) ? q.history : [], report: q?.report ?? null },
      douyin: {
        perms: appPerms(perms, DOUYIN_APP_PERMS),
        todaySaved: dy?.todaySaved ?? null,
        queue: dy?.queue ?? null,
        queueAt: dy?.queueAt ?? null,
      },
      // 白名单取键：heybox 配置里有 cookie/cookieSet，展开会泄「cookie」字样
      heybox: {
        perms: appPerms(perms, HEYBOX_APP_PERMS),
        enabled: Boolean(hb.enabled),
        intervalHours: hb.intervalHours ?? 4,
        maxRunsPerDay: hb.maxRunsPerDay ?? 6,
        perRun: hb.perRun ?? 3,
        likeDaily: hb.likeDaily ?? 10,
        commentDaily: hb.commentDaily ?? 3,
        maxPostsPerDay: hb.maxPostsPerDay ?? 3,
      },
    }
  })

  open('/app/system', async () => {
    const o = await overviewOnce()
    const c = o.config || {}
    const list = o.modules || []
    const g = c.group || {}
    // 群列表照面板取法（client/client.js:2466）：白名单 ∪ 仅模块 ∪ 有覆盖设置 ∪ 被动记忆去重。
    // 完全没留痕迹的群无法枚举，这是仓库本身的信息上限，不造。
    const groupIds = [...new Set([
      ...(c.allow?.groups || []),
      ...(g.moduleOnlyGroups || []),
      ...Object.keys(g.overrides || {}),
      ...(c.memory?.passiveGroups || []),
    ].map(String))]
    const backups = listBackups()
    const backupJob = backup.state()
    const ep = o.onebot?.endpoint || {}
    return {
      ok: true,
      // 只用 overview 里已剥掉 httpToken/wsToken 的两个键，再按面板口径脱敏
      endpoint: redactTokens({ httpUrl: ep.httpUrl || '', wsUrl: ep.wsUrl || '' }),
      modules: { total: list.length, running: list.filter((m) => m.running !== null).length },
      backup: {
        last: backups[0] ?? null,
        count: backups.length,
        // App 需要知道「现在在不在打包」；只回进度数字，不回文件名/路径/错误详情。
        running: Boolean(backupJob?.running),
        done: Number(backupJob?.done || 0),
        total: Number(backupJob?.total || 0),
      },
      settings: {
        privateWhitelist: (c.allow?.private || []).map(String),
        groups: groupIds.map((id) => ({ id, mode: groupResponseMode(c, id) })),
        memberFilter: { enabled: c.memberFilter?.enabled !== false, rules: Array.isArray(c.memberFilter?.rules) ? c.memberFilter.rules : [] },
        dangerConfirm: c.security?.dangerConfirm !== false,
      },
    }
  })

  open('/app/logs', async (req) => {
    const q = query(req)
    // 上限钳到环形缓冲大小（logger RING=500），别让 limit=999999 把整个缓冲倒出来
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 300))
    return { ok: true, entries: logger.recent(limit, { level: q.level || '', area: q.area || '' }) }
  })
}
