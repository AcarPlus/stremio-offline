// TR altyazı senkronu: Stremio'ya "subtitles" kaynağı. Türkçe altyazıları (OpenSubtitles v3 + TR altyazı eklentileri)
// çeker, videoya hash ile eşlenmiş İngilizce altyazıyı referans alıp hizalar (lib/hizala.mjs) ve 127.0.0.1'den sunar.
// Hizalanan dosyalar data/altyazi/ altında saklanır: indirilmiş filmlerde internetsiz de listelenir.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { log } from './log.mjs'
import { UA } from './meta.mjs'
import { metneCevir, ayristir, hizala, srtYaz, ortusme, kapsamaHazirla } from './hizala.mjs'
import { capalar, esle, incelt, kelimeler as dokumKelimeleri } from './capa.mjs'

import { cevir, CEVIRI_URL } from './ceviri.mjs'
import { Gomulu } from './gomulu.mjs'
import { Ses } from './ses.mjs'

export const OPENSUBTITLES = 'https://opensubtitles-v3.strem.io'
const LISTE_MS = 6000
const DOSYA_MS = 15000
const EN_COK_ADAY = 6
const DIZIN_SINIRI = 3000
const SIRALAMA_MS = 5000 // liste dönmeden önce adayları hizalayıp en iyiyi başa almak için en çok bu kadar beklenir

// Yapım ülkesi (Cinemeta "country", ilk ülke) -> özgün dil (ISO 639-2/B; mpv ve Stremio bu kodları tanır)
const ULKE_DIL = {
  'united states': 'eng', usa: 'eng', 'united kingdom': 'eng', uk: 'eng', canada: 'eng', australia: 'eng', ireland: 'eng', 'new zealand': 'eng',
  'south korea': 'kor', korea: 'kor', japan: 'jpn', china: 'chi', 'hong kong': 'chi', taiwan: 'chi', france: 'fre', belgium: 'fre',
  germany: 'ger', 'west germany': 'ger', austria: 'ger', switzerland: 'ger', spain: 'spa', mexico: 'spa', argentina: 'spa', colombia: 'spa', chile: 'spa',
  italy: 'ita', turkey: 'tur', türkiye: 'tur', russia: 'rus', 'soviet union': 'rus', india: 'hin', brazil: 'por', portugal: 'por',
  denmark: 'dan', sweden: 'swe', norway: 'nor', finland: 'fin', iceland: 'ice', netherlands: 'dut', poland: 'pol', 'czech republic': 'cze', czechia: 'cze',
  hungary: 'hun', greece: 'gre', iran: 'per', israel: 'heb', thailand: 'tha', indonesia: 'ind', philippines: 'fil', ukraine: 'ukr', romania: 'rum',
  serbia: 'srp', egypt: 'ara', 'saudi arabia': 'ara', vietnam: 'vie'
}

/** Filmin özgün dili (Cinemeta meta'sındaki ilk yapım ülkesinden). Bilinmiyorsa null. Saf. */
export function ozgunDil (meta) {
  const ulke = String(meta?.country || '').split(',')[0].trim().toLowerCase()
  return ULKE_DIL[ulke] || null
}

/** OpenSubtitles dosya hash'i (ilk ve son 64 KiB'nin 64 bitlik toplamı + boyut). */
export async function osHash (dosya) {
  const fh = await fsp.open(dosya, 'r')
  try {
    const { size } = await fh.stat()
    const C = 65536
    if (size < C) return null
    const a = Buffer.alloc(C); const b = Buffer.alloc(C)
    await fh.read(a, 0, C, 0); await fh.read(b, 0, C, size - C)
    let h = BigInt(size)
    for (const buf of [a, b]) for (let i = 0; i < C; i += 8) h = (h + buf.readBigUInt64LE(i)) & 0xffffffffffffffffn
    return { hash: h.toString(16).padStart(16, '0'), size }
  } finally { await fh.close() }
}

const TR_KELIME = new Set('bir ve bu da de ne için değil evet hayır ben sen o biz siz onlar var yok mi mı mu mü şey çok daha gibi ama sadece şimdi burada orada neden nasıl tamam lütfen teşekkürler efendim bana sana onu beni seni bunu şu ile olarak kadar olan oldu olur benim senin bak hadi tamam'.split(' '))

/** Metin Türkçe mi (yaygın kelime oranı). Yanlış etiketli (ör. Felemenkçe) dosyaları ayıklamak için. */
export function turkceMi (cues) {
  let top = 0; let tr = 0
  for (const c of cues) {
    for (const w of c.text.toLocaleLowerCase('tr').replace(/<[^>]+>/g, ' ').split(/[^a-zçğıöşü]+/)) {
      if (!w) continue
      top++
      if (TR_KELIME.has(w)) tr++
    }
  }
  return top > 0 && tr / top >= 0.04
}

/** 1252 olarak bozulmuş Türkçe (ý þ ð Ý Þ Ð) düzeltmesi: yalnız dosyada doğru harfler hiç yoksa. */
export function bozukHarfDuzelt (metin) {
  if (/[ışğİŞĞ]/.test(metin) || !/[ýþðÝÞÐ]/.test(metin)) return metin
  const m = { ý: 'ı', þ: 'ş', ð: 'ğ', Ý: 'İ', Þ: 'Ş', Ð: 'Ğ' }
  return metin.replace(/[ýþðÝÞÐ]/g, c => m[c])
}

const kelimeler = s => new Set(String(s || '').toLowerCase().replace(/\.[a-z0-9]{2,4}$/, '').split(/[^a-z0-9]+/).filter(w => w.length > 1))

/** İki sürüm adının benzerliği (Jaccard). Referans İngilizce hash ile bulunamazsa dosya adına en yakını seçilir. */
export function adBenzerligi (a, b) {
  const A = kelimeler(a); const B = kelimeler(b)
  if (!A.size || !B.size) return 0
  let k = 0
  for (const w of A) if (B.has(w)) k++
  return k / (A.size + B.size - k)
}

/** Referans İngilizce seçimi: hash eşli (m === 'h') önce; yoksa dosya adına en benzeyen. */
export function referansSec (ingilizce, dosyaAdi) {
  if (!ingilizce.length) return null
  const h = ingilizce.find(x => x.m === 'h')
  if (h) return { ...h, eslesme: 'hash' }
  if (dosyaAdi) {
    let enIyi = null; let p = -1
    for (const x of ingilizce) {
      const b = adBenzerligi(dosyaAdi, x.subtitleFileName || x.movieReleaseName)
      if (b > p) { p = b; enIyi = x }
    }
    if (p > 0.2) return { ...enIyi, eslesme: 'ad' }
  }
  return { ...ingilizce[0], eslesme: 'tahmin' }
}

/** Stremio'nun "extra" yol parçası (videoHash=..&videoSize=..&filename=..) -> nesne. */
export function ekstraCoz (ham) {
  const p = new URLSearchParams(String(ham || ''))
  const o = {}
  for (const k of ['videoHash', 'videoSize', 'filename']) { const v = p.get(k); if (v) o[k] = v }
  if (o.videoHash && !/^[a-f0-9]{16}$/i.test(o.videoHash)) delete o.videoHash
  if (o.videoSize && !/^\d+$/.test(o.videoSize)) delete o.videoSize
  return o
}

async function getir (url, ms, json) {
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(ms) })
  if (!r.ok) throw new Error(`${r.status} ${url}`)
  return json ? r.json() : Buffer.from(await r.arrayBuffer())
}

export class Altyazi {
  constructor ({ cfg, manager, settings }) {
    this.cfg = cfg
    this.manager = manager
    this.settings = settings
    this.dir = path.join(cfg.dataDir, 'altyazi')
    // dizin2: referans artık önce dosyanın içindeki altyazı (lib/gomulu.mjs). Eski dizin (OpenSubtitles İngilizcesine
    // göre hizalanmış, yanlış sürüme kayabilen dosyalar) bir kez silinir; altyazılar yeniden üretilir.
    this.dizinDosyasi = path.join(this.dir, 'dizin2.json')
    this.gomulu = cfg.gomulu === false ? null : new Gomulu({ cfg })
    this.ses = cfg.ses === false ? null : new Ses({ cfg })
    this.osBase = cfg.openSubtitlesUrl === undefined ? OPENSUBTITLES : cfg.openSubtitlesUrl // null: ağ yok (sınama)
    this.eklentiler = Array.isArray(cfg.trAltyaziEklentileri) ? cfg.trAltyaziEklentileri : []
    this.ceviriUrl = cfg.ceviriUrl === undefined ? CEVIRI_URL : cfg.ceviriUrl // null: makine çevirisi yok (sınama)
    this.dizin = {}
    this.uretimler = new Map()
    this.sonListeler = new Map() // video kimliği -> en iyiden kötüye altyazı adresleri (oynatıcıda otomatik seçim için)
    this.hashler = new Map()
    try { this.dizin = JSON.parse(fs.readFileSync(this.dizinDosyasi, 'utf8')) || {} } catch {}
    this.eskiyiTemizle()
  }

  eskiyiTemizle () {
    const eski = path.join(this.dir, 'dizin.json')
    if (!fs.existsSync(eski)) return
    try {
      for (const f of fs.readdirSync(this.dir)) if (/^[a-f0-9]{16}\.srt$/.test(f)) fs.rmSync(path.join(this.dir, f), { force: true })
      fs.rmSync(eski, { force: true })
      log('eski altyazı önbelleği silindi (yeni referans düzeni)')
    } catch (e) { log('eski altyazı önbelleği silinemedi:', e.message) }
  }

  /** İndirilmiş dosyaların gömülü referanslarını arka planda hazırlar (oynatma anında beklenmesin). */
  async isit () {
    if (!this.gomulu || !this.acik()) return
    const dosyalar = []
    for (const item of this.manager?.lib?.all?.() || []) {
      for (const f of item.files || []) if (f.selected && f.videoId && this.manager.fileOnDisk(f)) dosyalar.push(f.path)
    }
    for (const d of dosyalar) {
      if (!this.gomulu.hazir(d)) await this.gomulu.al(d)
      if (this.sesAcik() && !this.ses.hazir(d)) await this.ses.al(d)
      // İçinde zamanlama altyazısı olmayanlarda konuşma tanıma da önceden yapılır (film başına ~1-2 dk, düşük öncelik)
      if (this.konusmaAcik() && !this.gomulu.hazir(d)?.ref && !this.ses.dokumHazir(d)) await this.ses.dokum(d)
    }
  }

  /** Konuşma tanıma (Ayarlar: subWhisper): içinde altyazı olmayan İngilizce filmlerde kelime çapaları. */
  konusmaAcik () { return this.sesAcik() && this.settings?.genel?.().subWhisper !== false }

  /** OpenSubtitles İngilizcesi ile filmin dökümü arasındaki çapalar (en az 40) ya da null. */
  async capaHazirla (g, en) {
    if (!this.konusmaAcik() || !g.dosya) return null
    const d = await this.ses.dokum(g.dosya)
    if (!d?.kelimeler?.length) return null
    const C = capalar(d.kelimeler.flatMap(x => dokumKelimeleri(x.w).map(w => ({ w, t: x.t }))), en)
    return C.capalar.length >= 40 ? C : null
  }

  /**
   * TR'yi çapalarla film zamanına taşır: önce TR -> İngilizce (aynı kurgu; hız/kayma), sonra İngilizce zaman
   * çizgisinden filme (kesik/ek sahneler dahil). Döner: hizala() biçiminde sonuç ya da null.
   */
  async capali (tr, g, gom) {
    if (!this.konusmaAcik()) return null
    const en = ayristir(metneCevir(await getir(g.en, DOSYA_MS)))
    const C = await this.capaHazirla(g, en)
    if (!C) return null
    // Kurgu farkı yoksa (tüm parçalar aynı kaymada) çapalara gerek yok: konuşma algılamalı hizalama yeter
    if (C.kurguFarki < 3000) return null
    const a = hizala(tr, en)
    if (a.sonra < 0.6) return null // TR başka bir kurguya ait: çapalar ona uymaz
    const kapsam = kapsamaHazirla(gom.ref, 600000)
    const { cues } = incelt(esle(a.cues, C, kapsam), kapsam)
    return { cues, degisti: true, olcek: +C.k.toFixed(5), kayma: cues.length ? cues[0].s - tr[0].s : 0, parca: C.parcalar.length, once: ortusme(tr, gom.ref), sonra: ortusme(cues, gom.ref), capa: C.capalar.length }
  }

  /** Sesten senkron (Ayarlar: subAudio): konuşma algılamayla referans / denetim. */
  sesAcik () { return !!this.ses && this.settings?.genel?.().subAudio !== false }

  /**
   * Yerel dosyanın zamanlama referansı: { ref, kaynak, enMetin, tr, sesRef } ya da null.
   * Sıra: dosyanın içindeki altyazı (filmin sesiyle denetlenir, kaymışsa sese göre düzeltilir) > filmin sesindeki
   * konuşma aralıkları > yok (OpenSubtitles İngilizcesi). ms verilirse en çok o kadar beklenir (iş arka planda sürer).
   */
  async gomuluRef (dosya, ms) {
    if (!this.gomulu || !dosya) return null
    const isler = Promise.all([this.gomulu.al(dosya), this.sesAcik() ? this.ses.al(dosya) : null])
    const sonuc = ms == null ? await isler : await Promise.race([isler, new Promise(resolve => setTimeout(() => resolve(null), ms))])
    if (!sonuc) return null
    const [gom, ses] = sonuc
    const r = { ref: gom?.ref || null, kaynak: gom?.kaynak || null, enMetin: !!gom?.enMetin, tr: gom?.tr || [], sesRef: false }
    if (r.ref && ses?.cues) {
      // İçerideki altyazı başka sürümden konmuş olabilir: sese göre belirgin kayma/hız farkı varsa düzeltilmiş hali kullanılır
      // Yalnız genel hız/kayma; saniyenin altındaki farklar altyazı alışkanlığıdır (satır konuşmadan biraz önce
      // girer), dokunulmaz. Yanlış sürümün altyazısı ise saniyelerce ya da kare hızı kadar kayık olur.
      const d = hizala(r.ref, ses.cues, { enAzOrtusme: 0.2, enCokParca: 1 })
      if (d.degisti && (d.olcek !== 1 || Math.abs(d.kayma) >= 1200)) {
        r.ref = d.cues
        r.kaynak += ` · sese göre düzeltildi (${(d.kayma / 1000).toFixed(1)} sn${d.olcek !== 1 ? ', hız ' + d.olcek : ''})`
      }
    } else if (!r.ref && ses?.cues) {
      r.ref = ses.cues; r.kaynak = ses.kaynak + ' · konuşma algılama'; r.sesRef = true
    }
    return r
  }

  acik () { return this.settings?.genel?.().subSync !== false }

  /** Türkçesi hiç yoksa İngilizceden makine çevirisi (Ayarlar: subMt). */
  ceviriAcik () { return !!this.ceviriUrl && this.settings?.genel?.().subMt !== false }

  dosyaYolu (token) { return path.join(this.dir, token + '.srt') }

  dizinYaz () {
    const girdiler = Object.entries(this.dizin)
    if (girdiler.length > DIZIN_SINIRI) {
      girdiler.sort((a, b) => (a[1].t || 0) - (b[1].t || 0))
      for (const [k] of girdiler.slice(0, girdiler.length - DIZIN_SINIRI)) delete this.dizin[k]
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      fs.writeFileSync(this.dizinDosyasi + '.tmp', JSON.stringify(this.dizin))
      fs.renameSync(this.dizinDosyasi + '.tmp', this.dizinDosyasi)
    } catch (e) { log('altyazı dizini yazılamadı:', e.message) }
  }

  /** Kütüphanede bu kimliğe ait diskteki dosya (indirilmiş film/bölüm). */
  yerelDosya (id) {
    for (const item of this.manager?.lib?.all?.() || []) {
      for (const f of item.files || []) if (f.videoId === id && f.selected && this.manager.fileOnDisk(f)) return f
    }
    return null
  }

  async yerelHash (f) {
    const k = f.path + '|' + f.length
    if (!this.hashler.has(k)) this.hashler.set(k, osHash(f.path).catch(() => null))
    return this.hashler.get(k)
  }

  sunum (token, g) {
    const label = g.ceviri ? 'TR makine çevirisi · İngilizceden' : 'TR senkron · ' + (g.kaynak || 'altyazı')
    return { id: 'offline-tr-' + token, url: `${this.cfg.base}/altyazi/${token}.srt`, lang: 'tur', label }
  }

  /** Stremio subtitles isteği: hizalanmış TR altyazı listesi. */
  async liste (type, id, ekstraHam) {
    if (!this.acik() || !/^tt\d+(:\d+:\d+)?$/.test(id)) return { subtitles: [] }
    const ek = ekstraCoz(ekstraHam)
    const yerel = this.yerelDosya(id)
    if (yerel) {
      ek.filename ||= path.basename(yerel.path)
      if (!ek.videoHash) { const h = await this.yerelHash(yerel); if (h) { ek.videoHash = h.hash; ek.videoSize = String(h.size) } }
    }
    if (!this.osBase) return { subtitles: this.kayitlilar(id, ek.videoHash) }
    let os, ekl
    try {
      [os, ekl] = await Promise.all([this.openSubtitles(type, id, ek), this.eklentiAdaylari(type, id, ek)])
    } catch (e) {
      log('altyazı listesi alınamadı (internetsiz olabilir):', id, e.message)
      return { subtitles: this.kayitlilar(id, ek.videoHash) }
    }
    const en = referansSec(os.filter(x => x.lang === 'eng' && x.url), ek.filename)
    // Yerel dosyada referans dosyanın içindeki altyazıdır (hazırsa); OpenSubtitles İngilizcesi yalnız yedek
    const anahtar = yerel && this.gomulu ? this.gomulu.anahtar(yerel.path) : null
    const gom = anahtar ? await this.gomuluRef(yerel.path, SIRALAMA_MS) : null
    if (!en && !gom?.ref) return { subtitles: this.kayitlilar(id, ek.videoHash) }
    const refAdi = anahtar ? 'ref2:' + anahtar : en.url
    const adaylar = [
      ...(gom?.tr || []).map((t, i) => ({ url: `gomulu:${anahtar}:${i}`, kaynak: 'filmin içinden' + (t.ad && t.ad !== 'Türkçe' ? ' (' + t.ad + ')' : '') })),
      ...os.filter(x => x.lang === 'tur' && x.url).sort((a, b) => (b.m === 'h') - (a.m === 'h')).map(x => ({ url: x.url, kaynak: 'OpenSubtitles' + (x.m === 'h' ? ' (eşli)' : '') })),
      ...ekl
    ]
    const sonuc = []
    const gorulen = new Set()
    for (const a of adaylar) {
      if (sonuc.length >= EN_COK_ADAY || gorulen.has(a.url)) continue
      gorulen.add(a.url)
      const token = crypto.createHash('sha1').update([id, ek.videoHash || '', a.url, refAdi].join('|')).digest('hex').slice(0, 16)
      const g = this.dizin[token] ||= { id, type, videoHash: ek.videoHash || null, tr: a.url, en: en?.url || null, eslesme: en?.eslesme || null, dosya: yerel?.path || null, kaynak: a.kaynak, t: Date.now() }
      if (g.turkceDegil) continue
      sonuc.push(token)
    }
    this.dizinYaz()
    // Adayları hemen hizala (paralel, süre sınırlı): en iyi sonuç (İngilizceyle en çok örtüşen) başa gelsin.
    // İndirilmiş dosyada dosyalar diske kaydedilir: internet kesilse de hazırdır.
    const uretim = sonuc.map(t => this.uret(t).catch(() => null))
    await Promise.race([Promise.all(uretim), new Promise(resolve => setTimeout(resolve, SIRALAMA_MS))])
    const puan = t => { const g = this.dizin[t]; return g.turkceDegil ? -2 : g.sonuc ? g.sonuc.sonra : -1 }
    const sirali = sonuc.filter(t => !this.dizin[t].turkceDegil).sort((a, b) => puan(b) - puan(a))
    // Hiç Türkçe yoksa: İngilizce referansın makine çevirisi (zamanlama İngilizceninki: hash eşliyse videoyla senkron).
    // Çeviri arka planda sürer; Stremio dosyayı isteyince hazır olması beklenir, sonra diskten (internetsiz de) sunulur.
    if (!sirali.length && this.ceviriAcik() && (en || gom?.enMetin)) {
      const token = crypto.createHash('sha1').update([id, ek.videoHash || '', 'ceviri', refAdi].join('|')).digest('hex').slice(0, 16)
      this.dizin[token] ||= { id, type, videoHash: ek.videoHash || null, en: en?.url || null, eslesme: en?.eslesme || null, dosya: yerel?.path || null, kaynak: 'makine çevirisi', ceviri: true, t: Date.now() }
      this.dizinYaz()
      this.uret(token).catch(e => log('makine çevirisi yapılamadı:', id, e.message))
      sirali.push(token)
    }
    const sunulan = sirali.map(t => this.sunum(t, this.dizin[t]))
    this.sonListeler.set(id, sunulan.map(s => s.url))
    if (this.sonListeler.size > 200) this.sonListeler.delete(this.sonListeler.keys().next().value)
    return { subtitles: sunulan }
  }

  /** Oynatıcıda otomatik seçilecek altyazılar (son listenin sırası; yoksa diskteki kayıtlılar). */
  tercihler (id) {
    return this.sonListeler.get(id) || this.kayitlilar(id, null).map(s => s.url)
  }

  /** İnternetsizken: daha önce hizalanıp kaydedilmiş altyazılar. */
  kayitlilar (id, videoHash) {
    return Object.entries(this.dizin)
      .filter(([t, g]) => g.id === id && (!videoHash || !g.videoHash || g.videoHash === videoHash) && !g.turkceDegil && fs.existsSync(this.dosyaYolu(t)))
      .sort((a, b) => (b[1].sonuc?.sonra ?? -1) - (a[1].sonuc?.sonra ?? -1))
      .slice(0, EN_COK_ADAY)
      .map(([t, g]) => this.sunum(t, g))
  }

  async openSubtitles (type, id, ek) {
    const q = new URLSearchParams()
    if (ek.videoHash) q.set('videoHash', ek.videoHash)
    if (ek.videoSize) q.set('videoSize', ek.videoSize)
    if (ek.filename) q.set('filename', ek.filename)
    const qs = q.toString()
    const url = `${this.osBase}/subtitles/${type}/${encodeURIComponent(id)}${qs ? '/' + qs : ''}.json`
    const j = await getir(url, LISTE_MS, true)
    return Array.isArray(j?.subtitles) ? j.subtitles : []
  }

  async eklentiAdaylari (type, id) {
    const out = []
    await Promise.all(this.eklentiler.map(async base => {
      try {
        const j = await getir(`${String(base).replace(/\/manifest\.json$/, '').replace(/\/$/, '')}/subtitles/${type}/${encodeURIComponent(id)}.json`, LISTE_MS, true)
        for (const s of j?.subtitles || []) if (s?.url && /^(tur|tr|turkish)$/i.test(s.lang || 'tur')) out.push({ url: s.url, kaynak: new URL(base).hostname.includes('turkcealtyazi') ? 'TurkceAltyazi' : 'eklenti' })
      } catch (e) { log('TR altyazı eklentisi yanıt vermedi:', base, e.message) }
    }))
    return out
  }

  /** Hizalanmış SRT'yi üretir (bir kez; sonra diskten). Döner: dosya yolu. */
  uret (token) {
    if (fs.existsSync(this.dosyaYolu(token))) return Promise.resolve(this.dosyaYolu(token))
    const g = this.dizin[token]
    if (!g) return Promise.reject(Object.assign(new Error('altyazı bulunamadı'), { status: 404 }))
    if (this.uretimler.has(token)) return this.uretimler.get(token)
    const p = (g.ceviri ? this.ceviriUret(token, g) : (async () => {
      const gom = g.dosya ? await this.gomuluRef(g.dosya) : null
      let tr
      const gt = /^gomulu:[a-f0-9]+:(\d+)$/.exec(g.tr || '')
      if (gt) tr = gom?.tr?.[+gt[1]]?.cues
      else tr = ayristir(bozukHarfDuzelt(metneCevir(await getir(g.tr, DOSYA_MS))))
      if (!tr || tr.length < 10) throw Object.assign(new Error('altyazı okunamadı'), { status: 502 })
      if (!turkceMi(tr)) { g.turkceDegil = true; this.dizinYaz(); log('altyazı Türkçe değil, atlandı:', g.id, g.tr) }
      let en; let refAdi
      if (gom?.ref) { en = gom.ref; refAdi = gom.kaynak } else if (g.en) { en = ayristir(metneCevir(await getir(g.en, DOSYA_MS))); refAdi = 'OpenSubtitles İngilizce (' + g.eslesme + ')' } else en = []
      const t0 = Date.now()
      // Dosyanın kendi altyazısı videoyla senkrondur: daha düşük örtüşme de kabul (farklı çeviriler farklı bölünür)
      // Konuşma aralıkları (ses) satırlarla daha az örtüşür (sessiz anlar, efekt yazıları): eşik daha düşük
      // Dosyanın kendi referansı (altyazı ya da ses) videoya aittir: çok parçalı sonuç gürültü değil, farklı kurgudur
      // (ör. yönetmen kurgusunda adım adım eklenen sahneler); 12 parçaya dek izin verilir.
      let r = en.length >= 10 ? hizala(tr, en, gom?.sesRef ? { enAzOrtusme: 0.33, enCokParca: 12 } : gom?.ref ? { enAzOrtusme: 0.6, enCokParca: 12 } : {}) : { cues: tr, degisti: false, once: 0, sonra: 0 }
      // İçinde altyazı olmayan dosyada: konuşma tanıma çapaları varsa onlar (yalnız konuşma aralıklarından çok daha kesin)
      // Dosyanın hash'iyle eşleşen Türkçe zaten bu sürüme aittir: kurgu farkı aranmaz
      const capali = gom?.sesRef && g.en && !/eşli/.test(g.kaynak || '') ? await this.capali(tr, g, gom).catch(e => { log('çapalı hizalama yapılamadı:', g.id, e.message); return null }) : null
      if (capali) { r = capali; refAdi = `konuşma tanıma (${capali.capa} çapa) + ${gom.kaynak}` }
      g.sonuc = { degisti: r.degisti, olcek: r.olcek, kayma: r.kayma, parca: r.parca, once: +r.once.toFixed(3), sonra: +r.sonra.toFixed(3), referans: refAdi }
      if (gt) g.sonuc.sonra = Math.max(g.sonuc.sonra, 1) // filmin içindeki Türkçe en başa
      log(`altyazı hizalandı: ${g.id} ${g.kaynak} örtüşme ${Math.round(r.once * 100)}% -> ${Math.round(r.sonra * 100)}%` +
        (r.degisti ? ` (ölçek ${r.olcek}, kayma ${(r.kayma / 1000).toFixed(1)} sn, ${r.parca} parça${r.bolunmeIptal ? ' [çok parça: yalnız genel hizalama]' : ''}, ${Date.now() - t0} ms)` : ' (değişiklik gerekmedi)') + `, referans: ${refAdi}`)
      await fsp.mkdir(this.dir, { recursive: true })
      const f = this.dosyaYolu(token)
      await fsp.writeFile(f + '.tmp', '﻿' + srtYaz(r.cues))
      await fsp.rename(f + '.tmp', f)
      g.t = Date.now()
      this.dizinYaz()
      return f
    })()).finally(() => this.uretimler.delete(token))
    this.uretimler.set(token, p)
    return p
  }

  /** İngilizce altyazının satır satır makine çevirisi (zamanlar aynen kalır). */
  async ceviriUret (token, g) {
    // Dosyanın içindeki İngilizce (videoyla senkron) varsa o çevrilir; yoksa OpenSubtitles İngilizcesi
    const gom = g.dosya ? await this.gomuluRef(g.dosya) : null
    let en = gom?.enMetin ? gom.ref : g.en ? ayristir(metneCevir(await getir(g.en, DOSYA_MS))) : []
    if (en.length < 10) throw Object.assign(new Error('İngilizce altyazı okunamadı'), { status: 502 })
    // OpenSubtitles İngilizcesi başka sürüme ait olabilir: elde filmin sesi varsa önce ona hizalanır
    if (!gom?.enMetin && gom?.sesRef) {
      const C = await this.capaHazirla(g, en)
      if (C) { const kapsam = kapsamaHazirla(gom.ref, 600000); en = incelt(esle(en, C, kapsam), kapsam).cues }
      else { const h = hizala(en, gom.ref, { enAzOrtusme: 0.33, enCokParca: 12 }); if (h.degisti) en = h.cues }
    }
    const t0 = Date.now()
    const tr = await cevir(en.map(c => c.text), { url: this.ceviriUrl })
    const cues = en.map((c, i) => ({ ...c, text: tr[i] || c.text }))
    g.sonuc = { ceviri: true, sonra: -0.5 } // gerçek Türkçeden hep sonra sıralanır
    log(`altyazı çevrildi: ${g.id} ${en.length} satır, ${Date.now() - t0} ms (kaynak: ${gom?.enMetin ? gom.kaynak : 'OpenSubtitles ' + g.eslesme})`)
    await fsp.mkdir(this.dir, { recursive: true })
    const f = this.dosyaYolu(token)
    await fsp.writeFile(f + '.tmp', '\uFEFF' + srtYaz(cues))
    await fsp.rename(f + '.tmp', f)
    g.t = Date.now()
    this.dizinYaz()
    return f
  }

  /** GET /altyazi/<token>.srt */
  async sun (req, res, token) {
    if (!/^[a-f0-9]{16}$/.test(token)) return res.writeHead(404).end()
    let f
    try { f = await this.uret(token) } catch (e) {
      log('altyazı hazırlanamadı:', token, e.message)
      const g = this.dizin[token]
      // Hizalanamadıysa (ör. referans inmedi) özgün altyazıya yönlendir: hiç yoktan iyidir
      if (/^https?:/.test(g?.tr || '') && e.status !== 404) return res.writeHead(302, { Location: g.tr }).end()
      return res.writeHead(e.status || 502).end()
    }
    res.writeHead(200, { 'Content-Type': 'application/x-subrip; charset=utf-8', 'Cache-Control': 'no-cache' })
    if (req.method === 'HEAD') return res.end()
    fs.createReadStream(f).on('error', () => res.destroy()).pipe(res)
  }
}
