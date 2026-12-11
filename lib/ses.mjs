// Sesten senkron: indirilmiş videonun ses izinden konuşma aralıkları (Silero VAD, whisper.cpp'nin
// whisper-vad-speech-segments aracı). İçinde altyazı olmayan dosyalarda zamanlama referansı budur; içinde altyazı
// olanlarda o altyazının videoyla gerçekten senkron olduğu bununla denetlenir.
// Araç ve model (~10 MB) yalnız gerekince, sabit adresten indirilir ve SHA-256 ile doğrulanır (data/araclar/vad).
// ffmpeg: Stremio'nunki. Sonuç diskte önbelleklenir (data/altyazi/ses/<anahtar>.json).
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { log } from './log.mjs'
import { findFfmpeg } from './klip.mjs'
import { UA } from './meta.mjs'

export const ARAC = {
  url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip',
  sha256: 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b',
  exe: 'whisper-vad-speech-segments.exe',
  cli: 'whisper-cli.exe'
}
// Konuşma tanıma (İngilizce, ~148 MB): yalnız içinde altyazı olmayan filmler için, ayar açıksa ve gerekince iner
export const WHISPER = {
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin',
  sha256: 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002',
  ad: 'ggml-base.en.bin'
}
export const MODEL = {
  url: 'https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin',
  sha256: '29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf',
  ad: 'ggml-silero-v5.1.2.bin'
}
const SURE_MS = 20 * 60 * 1000
export const SURUM = 1

// Dublaj / yorum / seslendirme izleri: konuşma zamanı özgün sesten farklıdır
const DUBLAJ = /dub|dublaj|commentary|yorum|описани|дубляж|многоголос|одноголос|двухголос|авторск|профессиональн|любительск|voice.?over|audio description/i
const OZGUN = /original|оригинал|orijinal|orig\b/i

/**
 * Konuşma algılanacak ses izi. Saf. Özgün dil biliniyorsa o dildeki; "original" etiketli; dublaj/yorum olmayan;
 * varsayılan; ilk. streams: ffprobe akışları. Döner: akış nesnesi ya da null.
 */
export function sesSec (streams, ozgunDil = null) {
  const ses = (streams || []).filter(s => s.codec_type === 'audio').map(s => ({
    index: s.index, lang: s.tags?.language || '', title: s.tags?.title || '', varsayilan: !!s.disposition?.default
  }))
  if (!ses.length) return null
  const puan = s => (ozgunDil && s.lang === ozgunDil ? 8 : 0) + (OZGUN.test(s.title) ? 4 : 0) + (DUBLAJ.test(s.title) ? -16 : 0) + (s.varsayilan ? 1 : 0)
  return ses.map((s, i) => ({ s, p: puan(s), i })).sort((a, b) => b.p - a.p || a.i - b.i)[0].s
}

/** whisper-vad-speech-segments çıktısı -> [{ s, e, text }] (ms). Zamanlar santisaniye. Saf. */
export function vadCoz (metin) {
  const out = []
  for (const l of String(metin).split(/\r?\n/)) {
    const m = /start\s*=\s*([\d.]+),\s*end\s*=\s*([\d.]+)/.exec(l)
    if (m) { const s = Math.round(+m[1] * 10); const e = Math.round(+m[2] * 10); if (e > s) out.push({ s, e, text: '·' }) }
  }
  return out
}

function calistir (exe, args, { cwd, dusuk } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(exe, args, { windowsHide: true, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    // Uzun işlemci işi (konuşma tanıma) bilgisayarı yavaşlatmasın
    if (dusuk) try { os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL) } catch {}
    const out = []; let err = ''
    const zaman = setTimeout(() => p.kill(), SURE_MS)
    p.stdout.on('data', b => out.push(b))
    p.stderr.on('data', b => { if (err.length < 4000) err += b })
    p.on('error', e => { clearTimeout(zaman); reject(e) })
    p.on('close', code => {
      clearTimeout(zaman)
      if (code === 0) resolve(Buffer.concat(out).toString('utf8'))
      else reject(new Error(`${path.basename(exe)} ${code}: ${err.split('\n').filter(Boolean).pop() || ''}`))
    })
  })
}

async function indir (url, hedef, sha256) {
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(120000) })
  if (!r.ok) throw new Error(`${r.status} ${url}`)
  const buf = Buffer.from(await r.arrayBuffer())
  const h = crypto.createHash('sha256').update(buf).digest('hex')
  if (h !== sha256) throw new Error('indirilen dosyanın SHA-256 değeri tutmadı: ' + path.basename(url))
  await fsp.writeFile(hedef + '.tmp', buf)
  await fsp.rename(hedef + '.tmp', hedef)
}

export class Ses {
  constructor ({ cfg, env = process.env }) {
    this.cfg = cfg
    this.env = env
    this.aracDir = path.join(cfg.dataDir, 'araclar', 'vad')
    this.dir = path.join(cfg.dataDir, 'altyazi', 'ses')
    this.ff = null
    this.kurulum = null
    this.isler = new Map()
    this.kuyruk = Promise.resolve()
    this.durum = { kurulu: [ARAC.exe, ARAC.cli, MODEL.ad].every(f => fs.existsSync(path.join(this.aracDir, f))), hata: null }
    this.whisperKurulum = null
  }

  /** Araç + model yoksa indirir (bir kez). */
  kur () {
    if (this.durum.kurulu) return Promise.resolve(true)
    if (this.kurulum) return this.kurulum
    this.kurulum = (async () => {
      await fsp.mkdir(this.aracDir, { recursive: true })
      const gecici = await fsp.mkdtemp(path.join(os.tmpdir(), 'offline-vad-'))
      try {
        const zip = path.join(gecici, 'arac.zip')
        await indir(ARAC.url, zip, ARAC.sha256)
        const acilan = path.join(gecici, 'ac')
        await fsp.mkdir(acilan)
        const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
        await calistir(tar, ['-xf', zip, '-C', acilan])
        const kaynak = path.join(acilan, 'Release')
        for (const f of await fsp.readdir(kaynak)) {
          if (f === ARAC.exe || f === ARAC.cli || (/\.dll$/i.test(f) && !/^(SDL2|llama|parakeet)\.dll$/i.test(f))) await fsp.copyFile(path.join(kaynak, f), path.join(this.aracDir, f))
        }
        await indir(MODEL.url, path.join(this.aracDir, MODEL.ad), MODEL.sha256)
        this.durum = { kurulu: true, hata: null }
        log('sesten senkron aracı kuruldu (whisper.cpp VAD + Silero modeli)')
        return true
      } finally { await fsp.rm(gecici, { recursive: true, force: true }).catch(() => {}) }
    })().catch(e => { this.durum.hata = e.message; log('sesten senkron aracı kurulamadı:', e.message); return false }).finally(() => { this.kurulum = null })
    return this.kurulum
  }

  anahtar (dosya) {
    let st
    try { st = fs.statSync(dosya) } catch { return null }
    return crypto.createHash('sha1').update([path.resolve(dosya).toLowerCase(), st.size, Math.round(st.mtimeMs), 'ses'].join('|')).digest('hex').slice(0, 16)
  }

  hazir (dosya) {
    const k = this.anahtar(dosya)
    if (!k) return null
    try { const j = JSON.parse(fs.readFileSync(path.join(this.dir, k + '.json'), 'utf8')); return j.surum === SURUM ? j : null } catch { return null }
  }

  /** Dosyanın konuşma aralıkları. Döner: { kaynak, cues } ya da null. Aynı dosyaya tek iş; işler sırayla. */
  al (dosya, ozgunDil = null) {
    const k = this.anahtar(dosya)
    if (!k) return Promise.resolve(null)
    const h = this.hazir(dosya)
    if (h) return Promise.resolve(h)
    if (this.isler.has(k)) return this.isler.get(k)
    const is = this.kuyruk.then(() => this.cikar(dosya, k, ozgunDil)).catch(e => {
      log('sesten konuşma algılanamadı:', path.basename(dosya), e.message)
      return null
    }).finally(() => this.isler.delete(k))
    this.kuyruk = is.then(() => {}, () => {})
    this.isler.set(k, is)
    return is
  }

  async cikar (dosya, k, ozgunDil) {
    if (!this.ff) this.ff = await findFfmpeg(this.env)
    if (!this.ff.available) return null
    if (!(await this.kur())) return null
    const t0 = Date.now()
    const probe = JSON.parse(await calistir(this.ff.ffprobe, ['-v', 'error', '-show_entries', 'stream=index,codec_type:stream_tags=language,title:stream_disposition=default', '-of', 'json', dosya]))
    const iz = sesSec(probe.streams, ozgunDil)
    if (!iz) return null
    const gecici = await fsp.mkdtemp(path.join(os.tmpdir(), 'offline-ses-'))
    try {
      const wav = path.join(gecici, 'ses.wav')
      await calistir(this.ff.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-i', dosya, '-map', '0:' + iz.index, '-vn', '-sn', '-dn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav])
      const esz = String(Math.max(2, Math.min(8, (os.cpus()?.length || 4) - 2)))
      const cikti = await calistir(path.join(this.aracDir, ARAC.exe), ['-vm', path.join(this.aracDir, MODEL.ad), '-f', wav, '-t', esz, '-np'], { cwd: this.aracDir })
      const cues = vadCoz(cikti)
      const sonuc = { surum: SURUM, anahtar: k, dosya: path.basename(dosya), kaynak: `film sesi (${iz.lang || '?'}${iz.title ? ', ' + iz.title : ''})`, cues: cues.length >= 50 ? cues : null }
      log(`sesten konuşma: ${sonuc.dosya}: ${cues.length} aralık, ${sonuc.kaynak} (${Date.now() - t0} ms)`)
      await fsp.mkdir(this.dir, { recursive: true })
      const f = path.join(this.dir, k + '.json')
      await fsp.writeFile(f + '.tmp', JSON.stringify(sonuc))
      await fsp.rename(f + '.tmp', f)
      return sonuc
    } finally { await fsp.rm(gecici, { recursive: true, force: true }).catch(() => {}) }
  }

  /** Konuşma tanıma modeli yoksa indirir (bir kez). */
  whisperKur () {
    const f = path.join(this.aracDir, WHISPER.ad)
    if (fs.existsSync(f)) return Promise.resolve(true)
    if (this.whisperKurulum) return this.whisperKurulum
    this.whisperKurulum = indir(WHISPER.url, f, WHISPER.sha256).then(() => { log('konuşma tanıma modeli indirildi (Whisper base.en)'); return true })
      .catch(e => { log('konuşma tanıma modeli indirilemedi:', e.message); return false }).finally(() => { this.whisperKurulum = null })
    return this.whisperKurulum
  }

  dokumHazir (dosya) {
    const k = this.anahtar(dosya)
    if (!k) return null
    try { const j = JSON.parse(fs.readFileSync(path.join(this.dir, k + '.dokum.json'), 'utf8')); return j.surum === SURUM ? j : null } catch { return null }
  }

  /**
   * Filmin sesinin kelime zamanlı İngilizce dökümü (Whisper base.en, işlemcide ~1-2 dk, düşük öncelik).
   * Döner: { dil, kelimeler: [{ w, t }] } ya da null. Özgün ses İngilizce değilse (etiketliyse) yapılmaz.
   */
  dokum (dosya) {
    const k = this.anahtar(dosya)
    if (!k) return Promise.resolve(null)
    const h = this.dokumHazir(dosya)
    if (h) return Promise.resolve(h)
    const ik = k + ':dokum'
    if (this.isler.has(ik)) return this.isler.get(ik)
    const is = this.kuyruk.then(() => this.dokumCikar(dosya, k)).catch(e => {
      log('konuşma tanıma yapılamadı:', path.basename(dosya), e.message)
      return null
    }).finally(() => this.isler.delete(ik))
    this.kuyruk = is.then(() => {}, () => {})
    this.isler.set(ik, is)
    return is
  }

  async dokumCikar (dosya, k) {
    if (!this.ff) this.ff = await findFfmpeg(this.env)
    if (!this.ff.available || !(await this.kur()) || !(await this.whisperKur())) return null
    const t0 = Date.now()
    const probe = JSON.parse(await calistir(this.ff.ffprobe, ['-v', 'error', '-show_entries', 'stream=index,codec_type:stream_tags=language,title:stream_disposition=default', '-of', 'json', dosya]))
    const iz = sesSec(probe.streams)
    if (!iz) return null
    const kaydet = async sonuc => {
      await fsp.mkdir(this.dir, { recursive: true })
      const f = path.join(this.dir, k + '.dokum.json')
      await fsp.writeFile(f + '.tmp', JSON.stringify(sonuc))
      await fsp.rename(f + '.tmp', f)
      return sonuc
    }
    if (iz.lang && !/^(eng|en|und)$/i.test(iz.lang)) return kaydet({ surum: SURUM, dil: iz.lang, kelimeler: [] })
    const gecici = await fsp.mkdtemp(path.join(os.tmpdir(), 'offline-dokum-'))
    try {
      const wav = path.join(gecici, 'ses.wav')
      await calistir(this.ff.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-i', dosya, '-map', '0:' + iz.index, '-vn', '-sn', '-dn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav])
      const esz = String(Math.max(2, Math.min(8, (os.cpus()?.length || 4) - 2)))
      // VAD eşiği düşük + dolgu: müzik altındaki konuşma da yazıya dökülsün; VAD'sız Whisper müzikte döngüye giriyor
      await calistir(path.join(this.aracDir, ARAC.cli), ['-m', path.join(this.aracDir, WHISPER.ad), '-f', wav, '-t', esz, '--vad', '-vm', path.join(this.aracDir, MODEL.ad), '-vt', '0.25', '-vp', '300', '-vsd', '500', '-ml', '1', '-sow', '-oj', '-of', path.join(gecici, 'dokum'), '-np'], { cwd: this.aracDir, dusuk: true })
      const j = JSON.parse(await fsp.readFile(path.join(gecici, 'dokum.json'), 'utf8'))
      const kel = []
      for (const x of j.transcription || []) {
        const ham = String(x.text || '').trim()
        if (!ham || /^\[.*\]$|^\(.*\)$/.test(ham)) continue
        kel.push({ w: ham, t: x.offsets?.from ?? 0 })
      }
      log(`konuşma tanıma: ${path.basename(dosya)}: ${kel.length} kelime (${Math.round((Date.now() - t0) / 1000)} sn)`)
      return kaydet({ surum: SURUM, dil: iz.lang || 'und', kelimeler: kel })
    } finally { await fsp.rm(gecici, { recursive: true, force: true }).catch(() => {}) }
  }
}
