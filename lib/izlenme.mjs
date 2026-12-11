// İzlenme bilgisi: Stremio'nun kendi kütüphanesindeki "izlendi" kayıtları (inject.js localStorage'dan okuyup
// POST /api/izlenme ile gönderir). Dizide Stremio bölüm bölüm izlenmeyi WatchedBitField olarak saklar:
//   "<çapa video kimliği>:<çapa uzunluğu>:<base64(zlib(bit dizisi))>"; bit i = meta'daki i. video (Cinemeta sırası).
// Çapa, liste büyüdüğünde (yeni bölüm) bitlerin kaymasını düzeltmek içindir (stremio-core watched_bitfield.rs).
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { log } from './log.mjs'

/** WatchedBitField çözümü (saf): izlenen video kimlikleri kümesi. Bozuk girdide boş küme. */
export function izlenenCoz (serialized, videoIds) {
  const out = new Set()
  if (typeof serialized !== 'string' || !Array.isArray(videoIds) || !videoIds.length) return out
  const c = serialized.split(':')
  if (c.length < 3) return out
  const tampon = c.pop()
  const capaUzunluk = parseInt(c.pop(), 10)
  const capa = c.join(':')
  let bytes
  try { bytes = zlib.inflateSync(Buffer.from(tampon, 'base64')) } catch { return out }
  const capaIdx = videoIds.indexOf(capa)
  // Çapa bulunamazsa stremio-core da kaydırmadan okur
  const kayma = capaIdx >= 0 && Number.isInteger(capaUzunluk) ? capaUzunluk - capaIdx - 1 : 0
  for (let i = 0; i < videoIds.length; i++) {
    const p = i + kayma
    if (p >= 0 && p < bytes.length * 8 && (bytes[p >> 3] & (1 << (p % 8)))) out.add(videoIds[i])
  }
  return out
}

/** Gelen kaydı süzer: { imdbId: { type, watched, times, video } } (yalnız tt kimlikleri, makul boyut). */
export function kayitSuz (girdi) {
  const out = {}
  if (!girdi || typeof girdi !== 'object') return out
  for (const [id, v] of Object.entries(girdi)) {
    if (!/^tt\d+$/.test(id) || !v || typeof v !== 'object') continue
    out[id] = {
      type: v.type === 'series' ? 'series' : 'movie',
      watched: typeof v.watched === 'string' && v.watched.length < 20000 ? v.watched : null,
      times: Number.isFinite(v.times) ? Math.max(0, Math.floor(v.times)) : 0,
      flagged: v.flagged ? 1 : 0
    }
  }
  return out
}

export class Izlenme {
  constructor ({ cfg, meta }) {
    this.meta = meta
    this.file = path.join(cfg.dataDir, 'izlenme.json')
    this.kayit = {}
    this.cozum = new Map() // imdbId -> { anahtar, set }
    this.metaDenendi = new Map()
    try { this.kayit = kayitSuz(JSON.parse(fs.readFileSync(this.file, 'utf8'))) } catch {}
  }

  /** POST /api/izlenme gövdesi: { items: { tt..: { type, watched, times, flagged } } }. Döner: değişen kayıt sayısı. */
  guncelle (govde) {
    const yeni = kayitSuz(govde?.items)
    let degisen = 0
    for (const [id, v] of Object.entries(yeni)) {
      if (JSON.stringify(this.kayit[id]) !== JSON.stringify(v)) { this.kayit[id] = v; degisen++ }
    }
    if (degisen) {
      try { fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.kayit)); fs.renameSync(this.file + '.tmp', this.file) } catch (e) { log('izlenme kaydı yazılamadı:', e.message) }
    }
    return degisen
  }

  /** Bu film / bölüm Stremio'da izlendi olarak işaretli mi? */
  izlendi (imdbId, videoId) {
    const k = imdbId && this.kayit[imdbId]
    if (!k) return false
    if (!videoId || videoId === imdbId) return k.times > 0 || k.flagged > 0
    if (!k.watched) return false
    const videos = this.meta?.read?.(imdbId)?.videos
    if (!Array.isArray(videos)) {
      // Dizinin bölüm listesi (Cinemeta meta) henüz diskte yok: arka planda al (10 dk'da bir dener).
      // O arada yalnız çapa bölümü bilinir: Stremio çapayı son izlenen bölüm olarak yazar.
      const t = this.metaDenendi.get(imdbId) || 0
      if (Date.now() - t > 600000 && typeof this.meta?.fetch === 'function') {
        this.metaDenendi.set(imdbId, Date.now())
        this.meta.fetch('series', imdbId).catch(() => {})
      }
      return k.watched.split(':').slice(0, -2).join(':') === videoId
    }
    const anahtar = k.watched + '|' + videos.length
    let c = this.cozum.get(imdbId)
    if (!c || c.anahtar !== anahtar) {
      c = { anahtar, set: izlenenCoz(k.watched, videos.map(v => v.id)) }
      this.cozum.set(imdbId, c)
    }
    return c.set.has(videoId)
  }
}
