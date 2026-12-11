// İndirme yöneticisi: ekle (dosya seçimiyle), duraklat, sürdür, iptal, sil; canlı durum;
// indirme bitince torrenti duraklatır (yükleme yapılmaz); motor yeniden başlayınca durumu eşitler.
//
// Öğe durumları:
//   resolving   torrent bilgisi (metadata) bekleniyor; süre aşımı -> error
//   downloading motorda, iniyor
//   paused      kullanıcı durdurdu (ya da eski kayıttan taşındı); motor hiçbir şey indirmiyor
//   completed   seçili dosyaların hepsi indi; torrent motorda duraklatılmış (yükleme yok)
//   error       başlatılamadı / metadata gelmedi / motor hata verdi; "sürdür" yeniden dener
//
// Her öğe yalnızca resolving/downloading iken kendi rqbit sürecinde çalışır (lib/pool.mjs); süreç
// duraklatınca, bitince, hata olunca ve silinince kapatılır. item.downloadLimit indirme başına sınırdır.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { parseTorrent, withTrackers } from './bencode.mjs'
import { mapPackFiles, parseEpisode } from './episodes.mjs'
import { VIDEO_EXT, parseStremioId } from './library.mjs'
import { log } from './log.mjs'
import { korumaIpucu, yazmaEngeliMi } from './klasor.mjs'
import { parseLimit, strictLimit, LIMIT_ERROR, GENEL } from './settings.mjs'

export const DEFAULT_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce'
]

export class UserError extends Error {
  constructor (message, status = 400) { super(message); this.status = status }
}

const isHash = s => /^[a-f0-9]{40}$/.test(s)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** magnet bağlantısından infoHash ve tracker'lar. */
export function parseMagnet (m) {
  try {
    const u = new URL(m)
    if (u.protocol !== 'magnet:') return null
    const xt = u.searchParams.getAll('xt').find(x => /^urn:btih:/i.test(x))
    if (!xt) return null
    let ih = xt.slice(9)
    if (/^[a-z2-7]{32}$/i.test(ih)) ih = base32ToHex(ih)
    return { infoHash: ih.toLowerCase(), trackers: u.searchParams.getAll('tr'), name: u.searchParams.get('dn') || '' }
  } catch { return null }
}

function base32ToHex (s) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const c of s.toUpperCase()) bits += A.indexOf(c).toString(2).padStart(5, '0')
  let hex = ''
  for (let i = 0; i + 4 <= bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16)
  return hex
}

export class Manager {
  constructor ({ cfg, pool, library, meta, settings }) {
    this.cfg = cfg
    this.pool = pool
    this.lib = library
    this.meta = meta
    this.settings = settings
    this.inflight = new Map() // infoHash -> { ac, promise }
    this.polling = false
    this.now = () => Date.now() // sınamada değiştirilebilir saat
    this.streams = new Map() // infoHash -> { open, last }: açık akış bağlantıları (oynatma)
    this.flow = new Map() // infoHash -> { bytes, grew, on }: indirilen bayt ilerlemesi (öncelik kısması için)
    // Kurallar (lib/kurallar.mjs): yeni indirme hemen başlamalı mı? null = başlasın, yoksa bekleme nedeni
    // ('kuyruk' | 'saat' | 'disk'). onComplete: indirme bitince (bildirim için).
    this.ruleGate = null
    this.onComplete = null
    // Sınırı olmayan (eski) öğeler varsayılanı alır
    let changed = false
    for (const i of this.lib.all()) if (parseLimit(i.downloadLimit) === null) { i.downloadLimit = settings.get().defaultDownloadLimit; changed = true }
    // İndirme klasörü öğe başına saklanır: önceden kayıtlı öğeler (alanı olmayan) o günkü klasörde sayılır
    for (const i of this.lib.all()) if (!i.downloadDir && cfg.downloadDir) { i.downloadDir = cfg.downloadDir; changed = true }
    // Paylaşım (seed) servis yeniden başlayınca sürmez: süreç yok, yeniden doğrulama yükü de olmasın
    for (const i of this.lib.all()) if (i.seeding) { i.seeding = false; i.inEngine = false; i.slot = null; changed = true }
    if (changed) this.lib.saveNow()
    pool.on('restarted', ih => this.onEngineRestarted(ih))
    pool.on('down', ih => { const i = this.lib.get(ih); if (i) i.live = null; this.flow.delete(ih) })
  }

  /** Öncelikli ve şu an etkin (resolving/downloading) öğe; yoksa null. */
  priorityItem () {
    return this.lib.all().find(i => i.priority && (i.state === 'downloading' || i.state === 'resolving')) || null
  }

  /**
   * Öncelikli öğe gerçekten veri alıyor mu? Motor canlı ve indirilen bayt artıyor olmalı.
   * Kısma başlaması için son 10 sn içinde ilerleme görülmesi yeter; kalkması için 20 sn hiç ilerleme olmamalı
   * (ilerleme poll() içinde izlenir; salınımı önler). Metadata beklerken ya da takılıyken kimse kısılmaz.
   */
  priorityReceiving (item) {
    return !!item && item.state === 'downloading' && !!item.inEngine && item.live?.engineState === 'live' && !!this.flow.get(item.infoHash)?.on
  }

  trackFlow (item, st) {
    const t = this.now()
    const pb = st.progress_bytes || 0
    const f = this.flow.get(item.infoHash)
    if (!f) { this.flow.set(item.infoHash, { bytes: pb, grew: 0, on: false }); return } // ilk görüş: yalnızca taban
    if (pb > f.bytes) f.grew = t
    f.bytes = pb
    if (!f.on) { if (f.grew && t - f.grew <= (this.cfg.priorityStartMs ?? 10000)) f.on = true } else if (t - f.grew > (this.cfg.priorityIdleMs ?? 20000)) f.on = false
  }

  // ------------------------------------------------------------ oynatma muafiyeti

  /**
   * Bir indirmeden akış sunulurken çağrılır; dönen fonksiyon bağlantı kapanınca çağrılır (tekrar çağrılabilir).
   * Açık bağlantı varken ve kapandıktan playGraceMs (30 sn) sonrasına dek o indirme kısılmaz, sınırı askıdadır.
   */
  streamBegin (ih) {
    let s = this.streams.get(ih)
    if (!s) this.streams.set(ih, s = { open: 0, last: 0 })
    s.open++
    s.last = this.now()
    let ended = false
    return () => { if (ended) return; ended = true; s.open--; s.last = this.now() }
  }

  isPlaying (item) {
    const s = this.streams.get(item.infoHash)
    return !!s && (s.open > 0 || this.now() - s.last < (this.cfg.playGraceMs ?? 30000))
  }

  /**
   * Etkin indirme sınırı: kayıtlı sınır; öncelikli başka bir etkin indirme gerçekten veri alıyorsa min(kayıtlı, kısma hızı).
   * Oynatılan (akış sunulan) indirme muaftır: etkin sınır sınırsız. Kayıtlı sınır (item.downloadLimit) hiç değişmez.
   * throttled: öncelik yüzünden kısıldı mı.
   */
  effectiveLimit (item) {
    const s = this.settings.get()
    const own = item.downloadLimit ?? s.defaultDownloadLimit
    if (this.isPlaying(item)) return { down: 0, throttled: false }
    const p = this.priorityItem()
    const active = item.state === 'downloading' || item.state === 'resolving'
    if (!p || p === item || !active || !(s.priorityThrottle > 0) || !this.priorityReceiving(p)) return { down: own, throttled: false }
    const down = own > 0 ? Math.min(own, s.priorityThrottle) : s.priorityThrottle
    return { down, throttled: down !== own }
  }

  /** Motor havuzunun öğe motoru için sınır sorgusu. */
  limitsFor (ih) {
    const item = this.lib.get(ih)
    const s = this.settings.get()
    if (item?.seeding) return { down: 0, up: this.seedUpLimit() }
    return { down: item ? this.effectiveLimit(item).down : 0, up: s.uploadLimit }
  }

  /** Paylaşım kipi: 'kapali' | 'acik' | 'sinirli' (Ayarlar). */
  seedMode () { return this.settings.genel().seedMode || 'kapali' }

  /** Paylaşılan (bitmiş) indirmenin yükleme sınırı: sınırlı kipte seedLimit, açık kipte genel yükleme sınırı. */
  seedUpLimit () {
    const s = this.settings.get()
    return this.seedMode() === 'sinirli' ? s.seedLimit : s.uploadLimit
  }

  /** Paylaşımı durdurur (kullanıcı kapattı ya da motor düştü): süreç kapanır, öğe "tamamlandı" kalır. */
  stopSeeding (item, neden) {
    if (!item.seeding) return
    item.seeding = false
    item.inEngine = false
    item.slot = null
    item.live = null
    this.pool.stop(item.infoHash)
    this.lib.saveNow()
    log('⏹ paylaşım durdu' + (neden ? ' (' + neden + ')' : '') + ':', item.name || item.infoHash)
  }

  /** Öncelik/durum değişince çalışan süreçlerin sınırlarını eşitler. */
  syncLimits () { return this.pool.syncAll() }

  /**
   * Öncelik: aynı anda en çok bir öğe. Açılınca diğer etkin indirmeler kısma hızına iner (durmaz);
   * kapatılınca/biter/silinince/duraklatılınca kendi kayıtlı sınırlarına döner. Kalıcıdır.
   */
  async setPriority (ih, on) {
    const item = this.get(ih)
    if (on && item.state === 'completed') throw new UserError('Tamamlanmış indirmeye öncelik verilemez', 409)
    for (const i of this.lib.all()) if (i !== item && i.priority) i.priority = false
    item.priority = !!on
    this.lib.saveNow()
    await this.syncLimits()
    log(on ? '★ öncelik:' : '☆ öncelik kaldırıldı:', item.name || ih)
    return item
  }

  start () {
    this.pollTimer = setInterval(() => this.poll().catch(e => log('durum sorgusu hatası:', e.message)), this.cfg.pollMs)
  }

  /** Açılışta: inmekte olan öğeleri kendi süreçlerinde yeniden başlatır; diğerleri için süreç açılmaz. */
  startup () {
    for (const item of this.lib.all()) {
      item.inEngine = false
      item.live = null
      if (item.state === 'downloading' || item.state === 'resolving') this.activate(item)
    }
    this.lib.saveNow()
  }

  /** Öğe motoru çöküp yeniden başladı: torrent (kalıcılık kapalı) yeniden eklenir. */
  onEngineRestarted (ih) {
    const item = this.lib.get(ih)
    if (!item) { this.pool.stop(ih); return }
    if (item.seeding) { this.stopSeeding(item, 'motor yeniden başladı'); return }
    item.inEngine = false
    item.live = null
    this.flow.delete(ih)
    if ((item.state === 'downloading' || item.state === 'resolving') && !this.inflight.has(ih)) {
      log('motor yeniden başladı, indirme yeniden ekleniyor:', item.name || ih)
      this.activate(item)
    } else if (item.state !== 'downloading' && item.state !== 'resolving') this.pool.stop(ih)
  }

  engineOf (ih) {
    const e = this.pool.get(ih)
    if (!e) throw new UserError('Bu indirmenin motoru çalışmıyor', 503)
    return e
  }

  // ------------------------------------------------------------ hız sınırı

  /** İndirme başına sınır (bayt/sn, 0 = sınırsız). Çalışan sürece hemen uygulanır, kalıcıdır. */
  async setLimit (ih, value) {
    const item = this.get(ih)
    const n = strictLimit(value)
    if (n === null) throw new UserError('downloadLimit: ' + LIMIT_ERROR)
    item.downloadLimit = n
    this.lib.saveNow()
    try { await this.syncLimits() } catch (e) { log('sınır uygulanamadı:', e.message) }
    log('hız sınırı:', item.name || ih, n ? n + ' B/sn' : 'sınırsız')
    return item
  }

  /** Ayarlar: varsayılan indirme sınırı, yükleme sınırı; applyToAll: varsayılanı bütün indirmelere uygula. */
  async setSettings (body) {
    const patch = {}
    for (const k of ['defaultDownloadLimit', 'uploadLimit', 'priorityThrottle', 'seedLimit', 'downloadDir', 'autoUpdateCheck', ...Object.keys(GENEL)]) if (k in body) patch[k] = body[k]
    let changed
    try { changed = this.settings.set(patch) } catch (e) { throw new UserError(e.message) }
    const s = this.settings.all()
    const applyToAll = body.applyToAll === true
    if (applyToAll) {
      for (const i of this.lib.all()) i.downloadLimit = s.defaultDownloadLimit
      this.lib.saveNow()
    }
    if (changed.includes('seedMode') && this.seedMode() === 'kapali') {
      for (const i of this.lib.all()) this.stopSeeding(i, 'ayardan kapatıldı')
    }
    if (applyToAll || changed.includes('uploadLimit')) await this.pool.applyAll()
    else if (changed.some(k => k === 'priorityThrottle' || k === 'seedLimit' || k === 'seedMode')) await this.syncLimits()
    if (changed.some(k => k in GENEL) && this.onSettingsChanged) this.onSettingsChanged(changed)
    return s
  }

  stop () {
    clearInterval(this.pollTimer)
    for (const { ac } of this.inflight.values()) ac.abort(new Error('kapanıyor'))
    this.lib.saveNow()
  }

  // ------------------------------------------------------------ yardımcılar

  torrentFile (ih) { return path.join(this.cfg.torrentDir, ih + '.torrent') }

  readCachedTorrent (ih) {
    try { return fs.readFileSync(this.torrentFile(ih)) } catch { return null }
  }

  magnet (item) {
    const tr = [...new Set([...(item.trackers || []), ...(this.cfg.loopback ? [] : DEFAULT_TRACKERS)])]
    return `magnet:?xt=urn:btih:${item.infoHash}` + tr.map(t => `&tr=${encodeURIComponent(t)}`).join('')
  }

  get (ih) {
    const item = this.lib.get(ih)
    if (!item) throw new UserError('Böyle bir indirme yok', 404)
    return item
  }

  /** Torrent dosya listesinden varsayılan seçim: istenen bölüm, yoksa en büyük video. */
  defaultFiles (files, item, stremioId) {
    const vids = files.filter(f => VIDEO_EXT.test(f.name) && !/\bsample\b/i.test((f.components || [f.name]).join('/')))
    const { season, episode } = parseStremioId(stremioId)
    if (season != null && episode != null) {
      const map = mapPackFiles(files, { torrentName: item.name })
      const hit = files.find(f => { const e = map.get(f.idx); return e && e.season === season && e.episode === episode })
      if (hit) return [hit.idx]
    }
    const pool = vids.length ? vids : files
    const big = [...pool].sort((a, b) => b.length - a.length)[0]
    return big ? [big.idx] : []
  }

  /** Motorun verdiği dosya listesini öğeye işler (yollar, seçim, Stremio eşlemesi). */
  applyDetails (item, details, requested = {}) {
    item.name = details.name || item.name
    item.outputFolder = details.output_folder ? path.normalize(details.output_folder) : item.outputFolder
    const old = item.files || []
    const files = (details.files || []).map((f, idx) => {
      const components = f.components || [f.name]
      const prev = old.find(o => o.idx === idx) ||
        old.find(o => o.idx == null && o.name && o.name === components[components.length - 1])
      return {
        idx,
        name: components[components.length - 1],
        components,
        path: item.outputFolder ? path.join(item.outputFolder, ...components) : prev?.path || null,
        length: f.length,
        selected: !!f.included,
        progressBytes: prev?.progressBytes || 0,
        videoId: prev?.videoId || null,
        season: prev?.season ?? null,
        episode: prev?.episode ?? null
      }
    })
    // Eski kayıttaki yol farklıysa uyar (yeniden indirme olabilir)
    for (const o of old) {
      const n = files.find(f => f.idx === o.idx || (o.idx == null && f.name === o.name))
      if (o.path && n?.path && path.resolve(o.path) !== path.resolve(n.path)) log('uyarı: dosya yolu değişti:', o.path, '->', n.path)
    }
    item.files = files
    this.assignVideoIds(item, requested)
  }

  assignVideoIds (item, { stremioId, fileIdx } = {}) {
    if (!item.imdbId) return
    const files = item.files
    if (item.type === 'series') {
      const map = mapPackFiles(files, { torrentName: item.name })
      for (const f of files) {
        const ep = map.get(f.idx)
        if (ep && !f.videoId) { f.season = ep.season; f.episode = ep.episode; f.videoId = `${item.imdbId}:${ep.season}:${ep.episode}` }
      }
      if (stremioId && Number.isInteger(fileIdx)) {
        const f = files.find(x => x.idx === fileIdx)
        const { season, episode } = parseStremioId(stremioId)
        if (f && season != null) { f.videoId = stremioId; f.season = season; f.episode = episode }
      }
    } else {
      // Film: seçili en büyük video ana dosyadır
      if (files.some(f => f.videoId === item.imdbId)) return
      const main = Number.isInteger(fileIdx) ? files.find(f => f.idx === fileIdx)
        : files.filter(f => f.selected && VIDEO_EXT.test(f.name)).sort((a, b) => b.length - a.length)[0]
      if (main) main.videoId = item.imdbId
    }
  }

  // ------------------------------------------------------------ ekle

  /**
   * opts: { infoHash | magnet, trackers[], files: [idx] | null, type, id (Stremio kimliği), title, source }
   * Hemen döner; metadata ve motor ekleme arka planda yürür.
   */
  add (opts) {
    let ih = String(opts.infoHash || '').toLowerCase()
    let trackers = Array.isArray(opts.trackers) ? opts.trackers.filter(t => typeof t === 'string' && /^(udp|https?|wss?):\/\//.test(t)) : []
    if (opts.magnet) {
      const m = parseMagnet(String(opts.magnet))
      if (!m) throw new UserError('Geçersiz magnet bağlantısı')
      ih = m.infoHash
      trackers = [...new Set([...trackers, ...m.trackers])]
    }
    if (!isHash(ih)) throw new UserError('Geçersiz infoHash')
    const files = Array.isArray(opts.files) ? [...new Set(opts.files.map(Number))].filter(n => Number.isInteger(n) && n >= 0) : null
    if (files && !files.length) throw new UserError('En az bir dosya seçilmeli')
    const sid = opts.id ? String(opts.id) : ''
    const { imdbId, season, episode } = parseStremioId(sid)
    const type = ['movie', 'series'].includes(opts.type) ? opts.type : null

    const existing = this.lib.get(ih)
    if (existing) {
      if (files?.length) {
        const sel = new Set(existing.files.filter(f => f.selected).map(f => f.idx))
        const missing = files.filter(i => !sel.has(i))
        if (missing.length) this.select(ih, [...sel, ...missing], { stremioId: sid, fileIdx: files.length === 1 ? files[0] : undefined }).catch(e => log('seçim güncellenemedi:', e.message))
      }
      return { item: existing, existed: true }
    }

    const item = {
      infoHash: ih,
      name: '',
      title: String(opts.title || '').split('\n')[0] || '',
      type,
      imdbId: /^tt\d+$/.test(imdbId || '') ? imdbId : null,
      displayName: '',
      source: opts.source && typeof opts.source === 'object' ? opts.source : (opts.title ? { title: String(opts.title) } : {}),
      trackers,
      state: 'resolving',
      error: null,
      inEngine: false,
      addedAt: Date.now(),
      completedAt: null,
      outputFolder: null,
      downloadDir: this.cfg.downloadDir, // indirme klasörü sonradan değişse de bu öğe eski yerinde kalır
      files: [],
      wantedFiles: files,
      downloadLimit: this.settings.get().defaultDownloadLimit,
      slot: null,
      request: { stremioId: sid || null, fileIdx: files?.length === 1 ? files[0] : null },
      autoPaused: null, // kuralın duraklattığı öğe: 'kuyruk' | 'saat' | 'disk' (kullanıcı duraklatınca null)
      elleSurdur: !!opts.elle // oynatmak için başlatılan ya da elle sürdürülen: saat/kuyruk kuralı dokunmaz
    }
    if (files && sid && season != null && files.length === 1) {
      item.files = [{ idx: files[0], name: '', path: null, length: 0, selected: true, progressBytes: 0, videoId: sid, season, episode }]
    }
    this.lib.set(item)
    log('⬇ eklendi:', item.title || ih)
    if (item.imdbId && type) this.meta.fetch(type, item.imdbId).then(m => { if (m?.name) { item.displayName = m.name; this.lib.saveNow() } })
    const bekle = !item.elleSurdur && this.ruleGate ? this.ruleGate(item) : null
    if (bekle) {
      item.state = 'paused'
      item.autoPaused = bekle
      this.lib.saveNow()
      log('⏳ sıraya alındı (' + bekle + '):', item.title || ih)
    } else this.activate(item)
    return { item, existed: false }
  }

  /** Öğeyi motora ekler (gerekirse metadata çözer). Aynı anda tek çalışma. */
  activate (item) {
    const ih = item.infoHash
    if (this.inflight.has(ih)) return this.inflight.get(ih).promise
    const ac = new AbortController()
    const timeoutMs = this.cfg.metadataTimeoutSec * 1000
    let timedOut = false
    let retry = false
    const timer = setTimeout(() => { timedOut = true; ac.abort(new Error('metadata zaman aşımı')) }, timeoutMs)
    item.state = 'resolving'
    item.error = null
    item.seeding = false // paylaşılan öğeye dosya eklendiyse aynı süreçte indirmeye döner
    this.lib.save()
    const promise = (async () => {
      let eng
      try {
        eng = await this.pool.ensure(item)
        this.lib.save()
        await eng.whenReady(timeoutMs)
        const req = item.request || {}
        let wanted = item.wantedFiles ?? (item.files?.length ? item.files.filter(f => f.selected && f.idx != null).map(f => f.idx) : null)
        if (wanted && !wanted.length) wanted = null
        let res
        const outputFolder = item.outputFolder || undefined
        if (await eng.has(ih)) {
          // Motorda zaten var (ör. hata sonrası aynı süreçte yeniden deneme): seçimi uygula, sürdür
          if (wanted) await eng.updateOnlyFiles(ih, wanted)
          await eng.resume(ih)
          res = { details: await eng.details(ih) }
        } else {
          let bytes = this.readCachedTorrent(ih)
          if (bytes) {
            if (!wanted) {
              const t = parseTorrent(bytes)
              item.name = item.name || t.name
              wanted = this.defaultFiles(t.files, item, req.stremioId)
            }
            res = await eng.add(withTrackers(bytes, item.trackers), { onlyFiles: wanted, outputFolder, signal: ac.signal })
          } else {
            const magnet = this.magnet(item)
            if (!wanted) {
              const pre = await eng.add(magnet, { listOnly: true, signal: ac.signal })
              const files = (pre.details?.files || []).map((f, idx) => ({ idx, name: f.name, components: f.components, length: f.length }))
              item.name = pre.details?.name || item.name
              wanted = this.defaultFiles(files, item, req.stremioId)
            }
            res = await eng.add(magnet, { onlyFiles: wanted, outputFolder, signal: ac.signal })
            try {
              bytes = await eng.metadata(ih)
              parseTorrent(bytes)
              fs.writeFileSync(this.torrentFile(ih), bytes)
            } catch (e) { log('torrent dosyası saklanamadı:', e.message) }
          }
          await eng.addExtraPeers(ih)
        }
        clearTimeout(timer)
        if (ac.signal.aborted) throw ac.signal.reason
        this.applyDetails(item, res.details, { stremioId: req.stremioId, fileIdx: req.fileIdx })
        item.wantedFiles = null
        item.inEngine = true
        if (item.pauseRequested) {
          this.pool.stop(ih)
          item.inEngine = false
          item.state = 'paused'
        } else {
          item.state = 'downloading'
        }
        item.pauseRequested = false
        this.lib.saveNow()
        log('▶ motora eklendi:', item.name || ih)
      } catch (e) {
        clearTimeout(timer)
        if (!this.lib.get(ih)) return // iptal edildi
        // Duraklatma ya da zaman aşımı: süreç kapatılır (torrent motorda kalmaz)
        if (item.pauseRequested || timedOut) { this.pool.stop(ih); item.inEngine = false }
        if (item.pauseRequested && !timedOut) {
          item.state = 'paused'
          item.pauseRequested = false
        } else if (timedOut) {
          item.state = 'error'
          item.error = `Torrent bilgisi ${this.cfg.metadataTimeoutSec} sn içinde alınamadı (kaynak bulunamadı olabilir). "Sürdür" ile yeniden denenebilir.`
          log('✖ metadata zaman aşımı:', item.title || ih)
        } else if (e.status === 503 && eng && !eng.stopped && this.pool.get(ih) === eng) {
          // Motor o sırada yeniden başlıyordu: hata sayma, birazdan yeniden dene
          retry = true
          log('motor hazır değil, ekleme yeniden denenecek:', item.title || ih)
        } else {
          item.state = 'error'
          item.error = e.message || String(e)
          if (yazmaEngeliMi(item.error)) {
            // rqbit indirme klasörüne dosya açamadı: en olası neden Windows'un Denetimli klasör erişimi
            const kok = item.outputFolder || item.downloadDir || this.cfg.downloadDir
            item.error = `İndirme klasörüne yazılamadı (${kok}). ` + korumaIpucu([this.cfg.rqbitExe]) + ' Sonra "Sürdür"e bas.'
          }
          log('✖ başlatılamadı:', item.title || ih, '-', e.message || String(e))
        }
        if (item.state === 'error') { this.pool.stop(ih); item.inEngine = false }
        this.lib.saveNow()
      } finally {
        this.inflight.delete(ih)
        if (retry) setTimeout(() => { if (this.lib.get(ih) === item && item.state === 'resolving') this.activate(item) }, 3000)
      }
    })()
    this.inflight.set(ih, { ac, promise })
    return promise
  }

  // ------------------------------------------------------------ duraklat / sürdür / iptal / sil / seçim

  /** auto: kuralın nedeni ('kuyruk' | 'saat' | 'disk'); verilmezse kullanıcı duraklatmasıdır. */
  async pause (ih, { auto = null } = {}) {
    const item = this.get(ih)
    if (item.state === 'completed') throw new UserError('İndirme zaten tamamlandı', 409)
    if (!auto) { item.autoPaused = null; item.elleSurdur = false }
    if (item.state === 'paused') { if (auto && item.autoPaused) item.autoPaused = auto; this.lib.saveNow(); return item }
    if (auto) item.autoPaused = auto
    if (this.inflight.has(ih)) {
      item.pauseRequested = true
      this.inflight.get(ih).ac.abort(new Error('duraklatıldı'))
      await this.inflight.get(ih)?.promise
    }
    // Süreç kapatılır (duraklatılmış indirme için süreç tutulmaz); sürdürünce yeniden eklenip doğrulanır.
    this.pool.stop(item.infoHash)
    item.inEngine = false
    item.state = 'paused'
    item.live = null
    this.lib.saveNow()
    await this.syncLimits()
    log('⏸ duraklatıldı' + (auto ? ' (' + auto + ')' : '') + ':', item.name || ih)
    return item
  }

  /** auto: kural sürdürüyor; değilse kullanıcı sürdürmesidir (saat/kuyruk kuralı o öğeye dokunmaz). */
  async resume (ih, { auto = false } = {}) {
    const item = this.get(ih)
    // Elle sürdürme bir kural (saat/kuyruk) o an engelliyorsa, o öğe kuraldan muaf tutulur (bitene ya da elle duraklatılana dek).
    if (!auto && item.state !== 'downloading' && item.state !== 'resolving') item.elleSurdur = !!(this.ruleGate && this.ruleGate(item))
    item.autoPaused = null
    if (item.state === 'downloading' || item.state === 'resolving') return item
    if (item.state === 'completed' && this.allSelectedComplete(item)) return item
    const eng = this.pool.get(item.infoHash)
    if (item.inEngine && eng?.ready && await eng.has(item.infoHash)) {
      await eng.resume(item.infoHash)
      item.state = 'downloading'
      item.error = null
      this.lib.saveNow()
    } else {
      item.inEngine = false
      this.activate(item)
    }
    log('▶ sürdürüldü:', item.name || ih)
    return item
  }

  /** İndirmeyi durdurur, inmiş kısmı siler ve öğeyi kaldırır (tamamlanmamış öğeler için). */
  async cancel (ih) {
    const item = this.get(ih)
    if (item.state === 'completed') throw new UserError('Tamamlanmış indirme iptal edilemez; silin', 409)
    return this.remove(ih, { keepFiles: false })
  }

  /** Öğeyi kaldırır; keepFiles değilse dosyalarını da siler. */
  async remove (ih, { keepFiles = false } = {}) {
    const item = this.get(ih)
    ih = item.infoHash // anahtar büyük/küçük harf fark etmeksizin kayıttaki biçime çevrilir
    const fl = this.inflight.get(ih)
    this.lib.delete(ih) // önce kaldır: arka plandaki işler bunu görüp durur
    if (fl) { fl.ac.abort(new Error('iptal')); await fl.promise.catch(() => {}) }
    const eng = this.pool.get(ih)
    let inEngine = false
    if (eng?.ready) { try { inEngine = await eng.has(ih) } catch {} }
    if (inEngine) {
      try { keepFiles ? await eng.forget(ih) : await eng.delete(ih) } catch (e) { log('motordan kaldırılamadı:', e.message) }
    }
    this.pool.stop(ih)
    if (!keepFiles) await this.deleteFiles(item)
    await fsp.rm(this.torrentFile(ih), { force: true }).catch(() => {})
    if (item.imdbId) await this.meta.remove(item.imdbId, () => this.lib.all().some(x => x.imdbId === item.imdbId))
    await this.syncLimits().catch(() => {})
    log('🗑 kaldırıldı:', item.name || item.title || ih, keepFiles ? '(dosyalar korundu)' : '')
    return true
  }

  inside (p, dir) {
    if (!p || !dir) return false
    const rel = path.relative(path.resolve(dir), path.resolve(p))
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel)
  }

  async deleteFiles (item) {
    const kok = item.downloadDir || this.cfg.downloadDir
    const roots = [kok, item.outputFolder, this.cfg.downloadDir].filter(Boolean)
    for (const f of item.files || []) {
      if (!f.path) continue
      if (!roots.some(r => this.inside(f.path, r))) { log('silinmedi (indirme klasörü dışında):', f.path); continue }
      await fsp.rm(f.path, { force: true }).catch(e => log('silinemedi:', f.path, e.message))
      // Boşalan alt klasörleri indirme klasörüne kadar temizle
      let dir = path.dirname(f.path)
      while (this.inside(dir, kok)) {
        try { await fsp.rmdir(dir) } catch { break }
        dir = path.dirname(dir)
      }
    }
  }

  /** Seçili dosyaları değiştirir (ör. paketten bölüm eklemek/çıkarmak). */
  async select (ih, files, requested = {}) {
    const item = this.get(ih)
    const sel = [...new Set(files.map(Number))].filter(n => Number.isInteger(n) && n >= 0)
    if (!sel.length) throw new UserError('En az bir dosya seçilmeli')
    if (item.files.length && item.files.every(f => f.length) && sel.some(i => !item.files.find(f => f.idx === i))) throw new UserError('Geçersiz dosya numarası')
    if (!item.inEngine) {
      item.wantedFiles = sel
      for (const f of item.files) f.selected = sel.includes(f.idx)
      if (requested.stremioId) item.request = { stremioId: requested.stremioId, fileIdx: requested.fileIdx ?? null }
      if (item.state === 'completed' && !this.allSelectedComplete(item)) this.activate(item)
      this.lib.saveNow()
      return item
    }
    const eng = this.engineOf(item.infoHash)
    await eng.updateOnlyFiles(item.infoHash, sel)
    this.applyDetails(item, await eng.details(item.infoHash), requested)
    if (item.state === 'completed' && !this.allSelectedComplete(item)) {
      await eng.resume(item.infoHash)
      item.state = 'downloading'
      item.completedAt = null
    }
    this.lib.saveNow()
    return item
  }

  allSelectedComplete (item) {
    const sel = item.files.filter(f => f.selected)
    return sel.length > 0 && sel.every(f => f.length > 0 && f.progressBytes >= f.length)
  }

  // ------------------------------------------------------------ canlı durum

  async poll () {
    if (this.polling) return
    this.polling = true
    try {
      for (const item of this.lib.all()) {
        if (item.state === 'completed' && item.seeding) { this.flow.delete(item.infoHash); await this.pollSeed(item); continue }
        if (item.state !== 'downloading' || !item.inEngine) { this.flow.delete(item.infoHash); continue }
        const eng = this.pool.get(item.infoHash)
        if (!eng || !eng.ready) { this.flow.delete(item.infoHash); continue }
        let st
        try { st = await eng.stats(item.infoHash) } catch (e) {
          if (e.status === 404 && this.lib.get(item.infoHash)) {
            log('torrent motordan düştü, yeniden ekleniyor:', item.name)
            item.inEngine = false
            item.live = null
            this.flow.delete(item.infoHash)
            this.activate(item)
          }
          continue
        }
        if (!this.lib.get(item.infoHash) || item.state !== 'downloading') continue
        const live = st.live
        item.live = {
          engineState: st.state,
          downloadSpeed: Math.round((live?.download_speed?.mbps || 0) * 1048576),
          uploadSpeed: Math.round((live?.upload_speed?.mbps || 0) * 1048576),
          eta: live?.time_remaining?.duration?.secs ?? null,
          peers: live?.snapshot?.peer_stats?.live ?? 0,
          uploadedBytes: st.uploaded_bytes || 0
        }
        if (st.state === 'error') {
          this.flow.delete(item.infoHash)
          item.state = 'error'
          item.error = 'Motor hatası: ' + (st.error || 'bilinmiyor')
          item.live = null
          this.lib.saveNow()
          continue
        }
        if (st.state !== 'live') { this.flow.delete(item.infoHash); continue } // initializing: diskteki veri doğrulanıyor, ilerleme güvenilmez
        this.trackFlow(item, st)
        const fp = st.file_progress || []
        for (const f of item.files) if (f.idx != null && fp[f.idx] != null) f.progressBytes = Math.min(f.length, fp[f.idx])
        if (st.finished) await this.onFinished(item)
        this.lib.save()
      }
      for (const [ih, s] of this.streams) if (!s.open && !this.isPlaying({ infoHash: ih })) this.streams.delete(ih)
      await this.syncLimits() // öncelik geçişleri ve oynatma muafiyetinin bitişi (sürdürme, bitme, yeni ekleme) burada yakalanır
    } finally { this.polling = false }
  }

  /** Paylaşılan öğenin canlı yükleme durumu; motor yoksa ya da torrent düştüyse paylaşım biter. */
  async pollSeed (item) {
    const eng = this.pool.get(item.infoHash)
    if (!eng) { this.stopSeeding(item, 'motor yok'); return }
    if (!eng.ready) return
    let st
    try { st = await eng.stats(item.infoHash) } catch (e) {
      if (e.status === 404) this.stopSeeding(item, 'torrent motordan düştü')
      return
    }
    if (!item.seeding) return
    if (st.state === 'error') { this.stopSeeding(item, 'motor hatası: ' + (st.error || 'bilinmiyor')); return }
    const live = st.live
    item.live = {
      engineState: st.state,
      downloadSpeed: 0,
      uploadSpeed: Math.round((live?.upload_speed?.mbps || 0) * 1048576),
      eta: null,
      peers: live?.snapshot?.peer_stats?.live ?? 0,
      uploadedBytes: st.uploaded_bytes || 0
    }
  }

  async onFinished (item) {
    const paylas = this.seedMode() !== 'kapali'
    if (paylas) {
      // Paylaşım açık: süreç ve torrent çalışmayı sürdürür, yükleme sınırı poll sonunda eşitlenir (seedUpLimit)
      item.seeding = true
      item.seedStartedAt = Date.now()
    } else {
      // Yükleme olmasın: önce duraklat, sonra süreci kapat (dosyalar diskten oynatılır)
      try { await this.engineOf(item.infoHash).pause(item.infoHash) } catch (e) { log('tamamlanınca duraklatılamadı:', e.message) }
      this.pool.stop(item.infoHash)
      item.inEngine = false
      item.slot = null
    }
    item.priority = false // öncelikli indirme bitti: diğerleri kendi sınırlarına döner (poll sonunda eşitlenir)
    for (const f of item.files) if (f.selected) f.progressBytes = f.length
    item.state = 'completed'
    item.completedAt = Date.now()
    item.live = null
    item.elleSurdur = false
    item.autoPaused = null
    this.lib.saveNow()
    log(paylas ? '✔ indirildi, paylaşım sürüyor (' + (this.seedUpLimit() ? this.seedUpLimit() + ' B/sn' : 'sınırsız') + '):' : '✔ indirildi (torrent duraklatıldı, yükleme yok):', item.name)
    try { this.onComplete?.(item) } catch (e) { log('bitiş bildirimi:', e.message) }
  }

  // ------------------------------------------------------------ oynatma için

  pickFile (item, idx, videoId) {
    const files = item.files || []
    if (Number.isInteger(idx)) return files.find(f => f.idx === idx) || null
    if (videoId) {
      const f = files.find(f => f.videoId === videoId && f.selected)
      if (f) return f
    }
    const vids = files.filter(f => f.selected && VIDEO_EXT.test(f.name || f.path || ''))
    return [...(vids.length ? vids : files.filter(f => f.selected))].sort((a, b) => b.length - a.length)[0] || null
  }

  fileOnDisk (f) {
    return f && f.length > 0 && f.progressBytes >= f.length && f.path && fs.existsSync(f.path)
  }

  /**
   * Oynatma için dosyayı hazırlar. Dosya tamamsa diskten, değilse motor akışından.
   * Öğe yoksa oluşturur; duraklatılmışsa sürdürür; dosya seçili değilse seçime ekler.
   */
  async playable ({ infoHash, fileIdx, type, id, create = true }) {
    const ih = String(infoHash).toLowerCase()
    let item = this.lib.get(ih)
    if (!item) {
      if (!create) throw new UserError('Böyle bir indirme yok', 404)
      item = this.add({ infoHash: ih, files: Number.isInteger(fileIdx) ? [fileIdx] : null, type, id, elle: true }).item
    }
    let file = this.pickFile(item, fileIdx, id)
    if (this.fileOnDisk(file)) return { mode: 'disk', item, file }
    if (file && file.idx != null && item.inEngine && !file.selected) {
      await this.select(ih, [...item.files.filter(f => f.selected).map(f => f.idx), file.idx], { stremioId: id, fileIdx: file.idx })
    }
    if (item.state === 'paused' || item.state === 'error' || (item.state === 'completed' && !this.fileOnDisk(file))) {
      if (item.state === 'completed') { item.state = 'paused' }
      if (Number.isInteger(fileIdx) && !item.inEngine) {
        const sel = new Set(item.files.filter(f => f.selected && f.idx != null).map(f => f.idx))
        sel.add(fileIdx)
        item.wantedFiles = [...sel]
      }
      await this.resume(ih)
    }
    const deadline = Date.now() + (this.cfg.metadataTimeoutSec + 15) * 1000
    while (!(item.inEngine && item.state === 'downloading')) {
      if (!this.lib.get(ih)) throw new UserError('İndirme kaldırıldı', 410)
      if (item.state === 'error') throw new UserError(item.error || 'İndirme başlatılamadı', 502)
      if (item.state === 'paused') throw new UserError('İndirme duraklatıldı', 409)
      if (item.state === 'completed') break
      if (Date.now() > deadline) throw new UserError('İndirme zamanında başlamadı', 504)
      await sleep(200)
    }
    file = this.pickFile(item, fileIdx, id)
    if (!file || file.idx == null) throw new UserError('Torrentte oynatılabilir dosya yok', 404)
    if (this.fileOnDisk(file)) return { mode: 'disk', item, file }
    if (!file.selected) await this.select(ih, [...item.files.filter(f => f.selected).map(f => f.idx), file.idx])
    return { mode: 'stream', item, file, url: this.engineOf(item.infoHash).streamUrl(item.infoHash, file.idx) }
  }

  // ------------------------------------------------------------ önizleme (eklemeden dosya listesi)

  /** Torrentin dosya listesi ve bölüm eşlemesi; torrent eklenmez. */
  async torrentFiles (ih, { trackers = [], season = null } = {}) {
    ih = String(ih).toLowerCase()
    if (!isHash(ih)) throw new UserError('Geçersiz infoHash')
    this.filesCache ??= new Map()
    let t = this.filesCache.get(ih)
    if (!t) {
      const bytes = this.readCachedTorrent(ih)
      if (bytes) {
        const p = parseTorrent(bytes)
        t = { name: p.name, files: p.files }
      } else {
        const item = this.lib.get(ih)
        if (item?.inEngine && item.files?.length) {
          t = { name: item.name, files: item.files.map(f => ({ idx: f.idx, name: f.name, components: f.components || [f.name], length: f.length })) }
        } else {
          const magnet = this.magnet({ infoHash: ih, trackers })
          let pre
          try {
            pre = await this.pool.control.add(magnet, { listOnly: true, signal: AbortSignal.timeout(this.cfg.metadataTimeoutSec * 1000) })
          } catch (e) {
            if (e.status === 504 || e.name === 'TimeoutError' || e.name === 'AbortError') throw new UserError(`Torrent bilgisi ${this.cfg.metadataTimeoutSec} sn içinde alınamadı`, 504)
            throw e
          }
          t = { name: pre.details?.name || '', files: (pre.details?.files || []).map((f, idx) => ({ idx, name: f.name, components: f.components || [f.name], length: f.length })) }
        }
      }
      this.filesCache.set(ih, t)
      if (this.filesCache.size > 200) this.filesCache.delete(this.filesCache.keys().next().value)
    }
    const map = mapPackFiles(t.files, { torrentName: t.name })
    const files = t.files.map(f => {
      const ep = map.get(f.idx)
      return { idx: f.idx, name: f.name, path: (f.components || [f.name]).join('/'), length: f.length, video: VIDEO_EXT.test(f.name), season: ep?.season ?? null, episode: ep?.episode ?? null }
    })
    const episodes = files.filter(f => f.episode != null && (season == null || f.season === +season))
      .sort((a, b) => a.season - b.season || a.episode - b.episode || b.length - a.length)
      .filter((f, i, arr) => i === 0 || arr[i - 1].season !== f.season || arr[i - 1].episode !== f.episode)
      .map(f => ({ season: f.season, episode: f.episode, fileIdx: f.idx, name: f.name, length: f.length }))
    return {
      infoHash: ih,
      name: t.name,
      totalBytes: files.reduce((a, f) => a + f.length, 0),
      files,
      episodes,
      episodeCount: episodes.length,
      episodesBytes: episodes.reduce((a, e) => a + e.length, 0)
    }
  }

  // ------------------------------------------------------------ görünüm

  playUrl (item, file) {
    const type = item.type || 'movie'
    const id = file?.videoId || item.imdbId || 'x'
    return `${this.cfg.base}/play/${type}/${encodeURIComponent(id)}/${item.infoHash}/${file && file.idx != null ? file.idx : 'x'}`
  }

  view (item) {
    const sel = (item.files || []).filter(f => f.selected)
    const size = sel.reduce((a, f) => a + (f.length || 0), 0)
    const done = sel.reduce((a, f) => a + Math.min(f.length || 0, f.progressBytes || 0), 0)
    const active = item.state === 'downloading' && item.live
    const main = this.pickFile(item, null, item.type === 'movie' ? item.imdbId : null)
    return {
      id: item.infoHash,
      infoHash: item.infoHash,
      name: item.name || item.title || item.infoHash,
      title: item.title,
      displayName: item.displayName || '',
      type: item.type,
      imdbId: item.imdbId,
      state: item.state,
      error: item.error || null,
      addedAt: item.addedAt,
      completedAt: item.completedAt,
      sizeBytes: size,
      doneBytes: done,
      progress: size ? done / size : 0,
      percent: size ? Math.floor((done / size) * 1000) / 10 : 0,
      downloadSpeed: active ? item.live.downloadSpeed : 0,
      uploadSpeed: (active || (item.seeding && item.live)) ? item.live.uploadSpeed : 0,
      eta: active ? item.live.eta : null,
      peers: (active || (item.seeding && item.live)) ? item.live.peers : 0,
      seeding: !!item.seeding,
      seedUploadedBytes: item.seeding && item.live ? item.live.uploadedBytes || 0 : 0,
      engineState: active ? item.live.engineState : null,
      autoPaused: item.state === 'paused' ? item.autoPaused || null : null,
      lastPlayedAt: item.lastPlayedAt || null,
      watched: item.type !== 'series' && !!(this.izlenme && this.izlenme.izlendi(item.imdbId, item.imdbId)),
      downloadLimit: item.downloadLimit ?? this.settings.get().defaultDownloadLimit,
      priority: !!item.priority,
      priorityIdle: !!item.priority && (item.state === 'downloading' || item.state === 'resolving') && !this.priorityReceiving(item),
      playing: this.isPlaying(item),
      ...(() => { const e = this.effectiveLimit(item); return { effectiveLimit: e.down, throttled: e.throttled } })(),
      source: item.source || {},
      poster: item.imdbId ? this.meta.localImg(item.imdbId, 'poster', '') : '',
      // Sıralama (İndirmeler > Sırala): süre dizide bölüm süresi × seçili bölüm sayısı
      ...(() => {
        const k = item.imdbId && this.meta.kunye ? this.meta.kunye(item.imdbId) : null
        const n = item.type === 'series' ? Math.max(1, sel.length) : 1
        return { runtimeMin: k?.sureDk ? k.sureDk * n : null, year: k?.yil ?? null, rating: k?.puan ?? null }
      })(),
      playUrl: main ? this.playUrl(item, main) : null,
      files: (item.files || []).map(f => ({
        idx: f.idx,
        name: f.name,
        path: f.path,
        length: f.length,
        selected: !!f.selected,
        doneBytes: Math.min(f.length || 0, f.progressBytes || 0),
        progress: f.length ? Math.min(1, (f.progressBytes || 0) / f.length) : 0,
        complete: !!(f.length && f.progressBytes >= f.length),
        videoId: f.videoId || null,
        season: f.season ?? null,
        episode: f.episode ?? null,
        watched: !!(this.izlenme && f.videoId && this.izlenme.izlendi(item.imdbId, f.videoId)), // Stremio'da izlendi (lib/izlenme.mjs)
        playUrl: f.selected ? this.playUrl(item, f) : null
      }))
    }
  }

  async summary () {
    const items = this.lib.all().map(i => this.view(i))
    let free = null; let total = null
    try {
      const s = await fsp.statfs(this.cfg.downloadDir)
      free = s.bavail * s.bsize
      total = s.blocks * s.bsize
    } catch {}
    return {
      downloadDir: this.cfg.downloadDir,
      usedBytes: items.reduce((a, i) => a + i.doneBytes, 0),
      diskFreeBytes: free,
      diskTotalBytes: total,
      downloadSpeed: items.reduce((a, i) => a + i.downloadSpeed, 0),
      active: items.filter(i => i.state === 'downloading' || i.state === 'resolving').length,
      engine: { ready: this.pool.ready, restarts: this.pool.restarts(), error: this.pool.control.lastError, processes: this.pool.engines.size },
      settings: { ...this.settings.get(), showBadges: this.settings.genel().showBadges }
    }
  }
}
