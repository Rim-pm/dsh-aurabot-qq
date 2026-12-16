import { readFileSync, realpathSync } from 'node:fs'
import { dirname, basename, join } from 'node:path'
export function artworkMessageId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value !== 0 ? String(value) : ''
  return typeof value === 'string' && value.trim() && value.trim() !== '[object Object]' ? value.trim() : ''
}
export function artworkSegmentsIntact(message, expected) {
  if (!Array.isArray(message) || message.length !== 2) return false
  const images = message.filter(s => s?.type === 'image'), texts = message.filter(s => s?.type === 'text')
  return images.length === 1 && texts.length === 1 && images[0].data?.file === expected?.image && typeof texts[0].data?.text === 'string' && !!texts[0].data.text.trim()
}
export function createArtworkDelivery({ getConfig, resolvePurposePolicy, sendSegments, dataRoot, isMuted, isDisposed, isSimulation, isDefiniteFailure, log }) {
  return async function deliverArtwork(chatId, { artworkId, image, text } = {}, opts = {}) {
    const blocked = message => ({ ok: false, status: 'blocked', message })
    const cfg = getConfig()
    if (isDisposed?.() || !cfg.enabled || isMuted?.(chatId)) return blocked('发送关闭或已暂停')
    if (cfg.dryRun || isSimulation?.()) return { ok: true, status: 'dry-run', message: '模拟或试运行，未发送' }
    if (chatId !== 'private:' + cfg.ownerQQ || !/^[1-9]\d{4,11}$/.test(String(cfg.ownerQQ || '')) || opts.sourceModule !== 'purpose' || opts.enginePolicyName !== 'purpose') return blocked('仅目的引擎可给主人发送作品')
    const policy = resolvePurposePolicy?.()
    if (!policy || opts.enginePolicy !== policy || typeof policy.reserve !== 'function' || typeof policy.commit !== 'function') return blocked('缺少可信目的引擎策略源')
    let bytes, caption
    try {
      if (typeof artworkId !== 'string' || !/^[a-zA-Z0-9:_-]{1,160}$/.test(artworkId)) throw Error('作品编号无效')
      caption = typeof text === 'string' ? text.trim() : ''
      if (!caption || caption.length > 2000) throw Error('作品配文无效')
      const root = realpathSync(join(dataRoot(), 'modules-data', 'daily', 'images'))
      const file = realpathSync(image)
      if (dirname(file) !== root || !/^paint-[0-9-]+-[0-9]+\.png$/.test(basename(file))) throw Error('只允许发送daily相册作品')
      bytes = readFileSync(file)
      if (!bytes.length) throw Error('作品图片为空')
    } catch (error) { return { ok: false, status: 'failed', message: error.message } }
    let reserved
    try { reserved = policy.reserve({ to: chatId, sourceModule: 'purpose', itemId: String(opts.itemId || artworkId), at: Date.now() }) } catch { return blocked('策略源拒绝预占') }
    if (!reserved?.ok || !reserved.reserveId) return blocked('策略源未放行')
    let outcome = 'failed'
    try {
      const latest = getConfig()
      if (!latest.enabled || latest.dryRun || latest.ownerQQ !== cfg.ownerQQ || isMuted?.(chatId) || isDisposed?.()) return blocked('发送前配置已变化')
      const file = 'base64://' + bytes.toString('base64')
      const result = await sendSegments(chatId, [{ type: 'image', data: { file } }, { type: 'text', data: { text: caption } }], '[作品分享] ' + artworkId, { outboundDone: true, sensitive: true, throwOnError: true, strictArtwork: { image: file, isAuthorized: () => { try { return resolvePurposePolicy?.() === policy } catch { return false } } }, proactive: true, proactiveCause: 'daily-artwork-purpose', timeoutMs: 60000 })
      if (!result) return blocked('发送钩子或出口拦截')
      if (result.artworkStatus) { outcome = result.artworkStatus === 'unknown' ? 'uncertain' : 'failed'; return { ok: false, status: result.artworkStatus, message: result.message || '未确认发送' } }
      const id = artworkMessageId(result.message_id)
      if (id.startsWith('sim-')) return { ok: true, status: 'dry-run', message: '模拟捕获，未发送' }
      if (result.queued || !id) { outcome = 'uncertain'; return { ok: false, status: 'unknown', message: '网关未确认实际消息，请先核查' } }
      outcome = 'sent'; return { ok: true, status: 'sent', messageId: id, imageCount: 1 }
    } catch (error) { outcome = isDefiniteFailure?.(error) ? 'failed' : 'uncertain'; return { ok: false, status: outcome === 'failed' ? 'failed' : 'unknown', message: error.message } }
    finally { try { policy.commit(reserved.reserveId, { outcome }) } catch (error) { log?.warn?.('作品发送策略结算失败：', error.message) } }
  }
}
