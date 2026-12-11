// Gömülü referans: indirilmiş video dosyasının İÇİNDEKİ altyazılardan zamanlama referansı.
// OpenSubtitles'ın İngilizcesi çoğu zaman başka bir sürüme aittir (hash eşleşmesi yoksa yalnız adla seçilir) ve ona
// göre hizalanan TR altyazı da kayar. Dosyanın içindeki altyazı ise o videoyla birlikte hazırlanmıştır: en güvenilir
// referanstır. Sıra: metin altyazı (subrip/ass/mov_text; İngilizce önce) > resim altyazının (PGS/DVD) gösterim
// zamanları > yok (eski yol: OpenSubtitles İngilizcesi). İçerideki Türkçe metin altyazılar da ayrıca çıkarılır.
// ffmpeg/ffprobe: Stremio'nun kurulum klasöründekiler (lib/klip.mjs findFfmpeg). Sonuç diskte önbelleklenir.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { log } from './log.mjs'
import { findFfmpeg } from './klip.mjs'
import { ayristir, metneCevir } from './hizala.mjs'

const METIN = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text'])
const RESIM = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle'])
const ATLA = /forced|titles only|signs|songs|commentary|karaoke|yorum|zorunlu/i
const SURE_MS = 15 * 60 * 1000 // tek dosyada en çok (60 GB'lık remux bile ~1 dk)
export const SURUM = 1

const sayi = v => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : 0 }
const ingilizceMi = l => /^(eng|en)$/i.test(l || '')
const turkceKod = l => /^(tur|tr)$/i.test(l || '')

/**
 * ffprobe akış listesinden seçim. Saf.
 * Döner: { metin: akış|null (referans metin), resim: akış|null (metin yoksa zamanlama için), tr: [akış] (Türkçe metin) }
 */
export function akisSec (streams) {
  const alt = (streams || []).filter(s => s.codec_type === 'subtitle').map(s => ({
    index: s.index,
    codec: s.codec_name,
    lang: s.tags?.language || s.tags?.LANGUAGE || '',
    title: s.tags?.title || s.tags?.TITLE || '',
    forced: !!s.disposition?.forced,
    adet: sayi(s.tags?.NUMBER_OF_FRAMES || s.tags?.['NUMBER_OF_FRAMES-eng'])
  }))
  const uygun = s => !s.forced && !ATLA.test(s.title)
  // İngilizce önce; aynı dilde satırı çok olan (tam altyazı) önce; SDH en sona (ses betimlemeleri fazladan satır)
  const puan = s => (ingilizceMi(s.lang) ? 1e7 : 0) + (/sdh|hearing/i.test(s.title) ? 0 : 5e6) + s.adet
  const sec = liste => liste.filter(uygun).sort((a, b) => puan(b) - puan(a) || a.index - b.index)[0] || null
  const metin = sec(alt.filter(s => METIN.has(s.codec)))
  const resim = sec(alt.filter(s => RESIM.has(s.codec)))
  const tr = alt.filter(s => METIN.has(s.codec) && turkceKod(s.lang) && uygun(s))
  return { metin, resim, tr }
}

/**
 * Resim altyazı paketlerinden (pts sn, süre sn|null, boyut bayt) gösterim aralıkları. Saf.
 * PGS: her görüntü bir sonraki pakete (genelde küçük "temizle" paketi) kadar ekrandadır; küçük paket boş ekrandır.
 */
export function paketAraliklari (paketler) {
  const out = []
  for (let i = 0; i < paketler.length; i++) {
    const p = paketler[i]
    if (!(p.boyut > 100)) continue
    const s = Math.round(p.pts * 1000)
    let e = p.sure > 0 ? s + Math.round(p.sure * 1000) : null
    const sonraki = paketler[i + 1]
    if (e == null && sonraki) e = Math.round(sonraki.pts * 1000)
    if (e == null || e <= s) e = s + 3000
    out.push({ s, e: Math.min(e, s + 10000), text: '·' })
  }
  return out
}

function calistir (exe, args, { ciktiAl = true } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(exe, args, { windowsHide: true, stdio: ['ignore', ciktiAl ? 'pipe' : 'ignore', 'pipe'] })
    const out = []; let err = ''
    const zaman = setTimeout(() => p.kill(), SURE_MS)
    p.stdout?.on('data', b => out.push(b))
    p.stderr.on('data', b => { if (err.length < 4000) err += b })
    p.on('error', e => { clearTimeout(zaman); reject(e) })
    p.on('close', code => {
      clearTimeout(zaman)
      if (code === 0) resolve(Buffer.concat(out))
      else reject(new Error(`${path.basename(exe)} ${code}: ${err.split('\n').filter(Boolean).pop() || ''}`))
    })
  })
}

export class Gomulu {
  constructor ({ cfg, env = process.env }) {
    this.dir = path.join(cfg.dataDir, 'altyazi', 'gomulu')
    this.env = env
    this.ff = null
    this.isler = new Map() // anahtar -> Promise
    this.kuyruk = Promise.resolve() // dosya okuyan işler sırayla (disk tek seferde bir film okur)
  }

  async ffmpeg () {
    if (!this.ff) this.ff = await findFfmpeg(this.env)
    return this.ff.available ? this.ff : null
  }

  anahtar (dosya) {
    let st
    try { st = fs.statSync(dosya) } catch { return null }
    return crypto.createHash('sha1').update([path.resolve(dosya).toLowerCase(), st.size, Math.round(st.mtimeMs)].join('|')).digest('hex').slice(0, 16)
  }

  /** Önbellekte hazır mı (dosyayı okumadan). */
  hazir (dosya) {
    const k = this.anahtar(dosya)
    if (!k) return null
    try { const j = JSON.parse(fs.readFileSync(path.join(this.dir, k + '.json'), 'utf8')); return j.surum === SURUM ? j : null } catch { return null }
  }

  /**
   * Dosyanın gömülü referansı. Döner: { anahtar, kaynak, ref: [{s,e,text}] | null, enMetin: bool, tr: [{ad, cues}] }
   * Bulunamazsa ref null (eski yol kullanılır). Aynı dosya için tek iş; işler sırayla.
   */
  al (dosya) {
    const k = this.anahtar(dosya)
    if (!k) return Promise.resolve(null)
    const h = this.hazir(dosya)
    if (h) return Promise.resolve(h)
    if (this.isler.has(k)) return this.isler.get(k)
    const is = this.kuyruk.then(() => this.cikar(dosya, k)).catch(e => {
      log('gömülü altyazı okunamadı:', path.basename(dosya), e.message)
      return null
    }).finally(() => this.isler.delete(k))
    this.kuyruk = is.then(() => {}, () => {})
    this.isler.set(k, is)
    return is
  }

  async cikar (dosya, k) {
    const ff = await this.ffmpeg()
    if (!ff) return null
    const t0 = Date.now()
    const probe = JSON.parse((await calistir(ff.ffprobe, ['-v', 'error', '-show_entries', 'stream=index,codec_type,codec_name:stream_tags:stream_disposition=forced', '-of', 'json', dosya])).toString('utf8'))
    const sec = akisSec(probe.streams)
    const sonuc = { surum: SURUM, anahtar: k, dosya: path.basename(dosya), kaynak: null, ref: null, enMetin: false, tr: [] }
    const metinler = [sec.metin, ...sec.tr].filter(Boolean).filter((s, i, a) => a.findIndex(x => x.index === s.index) === i)
    if (metinler.length) {
      // Tek geçişte bütün metin altyazılar (dosya bir kez okunur)
      await fsp.mkdir(this.dir, { recursive: true })
      const gecici = metinler.map(s => path.join(this.dir, `${k}.${s.index}.tmp.srt`))
      const args = ['-v', 'error', '-nostdin', '-y', '-i', dosya]
      metinler.forEach((s, i) => args.push('-map', '0:' + s.index, '-c:s', 'srt', '-f', 'srt', gecici[i]))
      try {
        await calistir(ff.ffmpeg, args, { ciktiAl: false })
        metinler.forEach((s, i) => {
          let cues = []
          try { cues = ayristir(metneCevir(fs.readFileSync(gecici[i]))).map(c => ({ ...c, text: c.text.replace(/\{\\[^}]*\}/g, '') })) } catch {}
          if (sec.metin && s.index === sec.metin.index && cues.length >= 30) {
            sonuc.ref = cues; sonuc.enMetin = ingilizceMi(s.lang)
            sonuc.kaynak = `gömülü altyazı (${s.lang || '?'}${s.title ? ', ' + s.title : ''})`
          }
          if (sec.tr.some(t => t.index === s.index) && cues.length >= 30) sonuc.tr.push({ ad: s.title || 'Türkçe', cues })
        })
      } finally { for (const g of gecici) await fsp.rm(g, { force: true }).catch(() => {}) }
    }
    const resim = sonuc.ref ? null : sec.resim
    if (resim) {
      const csv = (await calistir(ff.ffprobe, ['-v', 'error', '-select_streams', String(resim.index), '-show_entries', 'packet=pts_time,duration_time,size', '-of', 'csv=p=0', dosya])).toString('utf8')
      const paketler = csv.split(/\r?\n/).filter(Boolean).map(l => { const [pts, sure, boyut] = l.split(','); return { pts: +pts, sure: +sure || null, boyut: +boyut } }).filter(p => Number.isFinite(p.pts))
      const cues = paketAraliklari(paketler)
      if (cues.length >= 30) { sonuc.ref = cues; sonuc.kaynak = `gömülü resim altyazı (${resim.lang || '?'}, zamanlama)` }
    }
    log(`gömülü referans: ${sonuc.dosya}: ${sonuc.kaynak || 'yok'}${sonuc.tr.length ? `, ${sonuc.tr.length} Türkçe` : ''} (${Date.now() - t0} ms)`)
    await fsp.mkdir(this.dir, { recursive: true })
    const f = path.join(this.dir, k + '.json')
    await fsp.writeFile(f + '.tmp', JSON.stringify(sonuc))
    await fsp.rename(f + '.tmp', f)
    return sonuc
  }

  /** Arka planda bütün indirilmiş dosyaların referansını hazırlar (sırayla; oynatma anında beklenmesin diye). */
  async isit (dosyalar) {
    for (const d of dosyalar) {
      if (this.hazir(d)) continue
      await this.al(d)
    }
  }
}
