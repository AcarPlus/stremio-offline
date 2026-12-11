// Altyazı hizalama (saf, ağsız): kayık bir altyazıyı senkron bir referans altyazıya (ör. dosyaya hash ile eşlenmiş
// İngilizce) göre hizalar. Kare hızı farkı (23.976 / 24 / 25) + genel kayma FFT ile, film içi kesik/ek sahne farkları
// (uzatılmış sürüm, reklam arası) parça parça kayma ile (dinamik programlama, alass benzeri) düzeltilir.
// Ölçüt: altyazı satırlarının referansın konuşma aralıklarıyla örtüşme süresi.

/** Ham baytları metne çevirir: BOM'lu UTF-16/UTF-8, geçerli UTF-8, değilse Türkçe Windows kod sayfası (1254). */
export function metneCevir (buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2))
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2))
  const govde = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? b.subarray(3) : b
  try { return new TextDecoder('utf-8', { fatal: true }).decode(govde) } catch { return new TextDecoder('windows-1254').decode(govde) }
}

const ZAMAN = /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/
const ms = (h, m, s, f) => ((+(h || 0) * 60 + +m) * 60 + +s) * 1000 + Math.round(+(f.padEnd(3, '0')))

/** SRT ya da WebVTT metnini satırlara ayırır: [{ s, e, text }] (ms), başlangıca göre sıralı. */
export function ayristir (metin) {
  const satirlar = String(metin).replace(/\r\n?/g, '\n').split('\n')
  const cues = []
  let cur = null
  for (const satir of satirlar) {
    const z = ZAMAN.exec(satir)
    if (z) {
      if (cur) cues.push(cur)
      cur = { s: ms(z[1], z[2], z[3], z[4]), e: ms(z[5], z[6], z[7], z[8]), lines: [] }
      continue
    }
    if (!cur) continue
    if (satir.trim() === '') { cues.push(cur); cur = null; continue }
    cur.lines.push(satir)
  }
  if (cur) cues.push(cur)
  // Satır numarası bir sonraki satırın başına yapışmışsa (boş satırsız dosyalar) sondaki salt sayı satırını at
  return cues
    .map(c => { const l = [...c.lines]; while (l.length && /^\d+$/.test(l[l.length - 1].trim())) l.pop(); return { s: c.s, e: Math.max(c.e, c.s + 1), text: l.join('\n').trim() } })
    .filter(c => c.text && c.s >= 0)
    .sort((a, b) => a.s - b.s)
}

const iki = n => String(n).padStart(2, '0')
function srtZaman (t) {
  t = Math.max(0, Math.round(t))
  return `${iki(Math.floor(t / 3600000))}:${iki(Math.floor(t / 60000) % 60)}:${iki(Math.floor(t / 1000) % 60)},${String(t % 1000).padStart(3, '0')}`
}

/** Satırları SRT metnine çevirir. */
export function srtYaz (cues) {
  return cues.map((c, i) => `${i + 1}\n${srtZaman(c.s)} --> ${srtZaman(c.e)}\n${c.text}\n`).join('\n')
}

// --- örtüşme ölçüsü ---------------------------------------------------------------------------------------------

const ADIM = 10 // ms: kapsama dizisinin çözünürlüğü

/** Referansın konuşma kapsamı: önek toplamı (10 ms dilimler). kapsam(a, b) = [a, b) aralığında kapsanan süre (ms). */
export function kapsamaHazirla (ref, ekMs = 0) {
  const son = ref.reduce((m, c) => Math.max(m, c.e), 0) + ekMs
  const n = Math.ceil(son / ADIM) + 2
  const fark = new Int32Array(n + 1)
  for (const c of ref) {
    const a = Math.max(0, Math.floor(c.s / ADIM)); const b = Math.min(n, Math.ceil(c.e / ADIM))
    if (b > a) { fark[a]++; fark[b]-- }
  }
  const P = new Float64Array(n + 1)
  let d = 0
  for (let i = 0; i < n; i++) { d += fark[i]; P[i + 1] = P[i] + (d > 0 ? ADIM : 0) }
  const at = t => { const i = Math.floor(t / ADIM); return i <= 0 ? 0 : i >= n ? P[n] : P[i] }
  return (a, b) => b <= a ? 0 : at(b) - at(a)
}

/** Satırların referansla toplam örtüşmesinin satır süresine oranı (0..1). */
export function ortusme (cues, ref) {
  const k = kapsamaHazirla(ref, 0)
  let o = 0; let top = 0
  for (const c of cues) { o += k(c.s, c.e); top += c.e - c.s }
  return top ? o / top : 0
}

// --- FFT ile genel kayma -----------------------------------------------------------------------------------------

function fft (re, im, ters) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (ters ? 2 : -2) * Math.PI / len
    const wr = Math.cos(a); const wi = Math.sin(a)
    for (let i = 0; i < n; i += len) {
      let cr = 1; let ci = 0
      for (let j = 0; j < len / 2; j++) {
        const ur = re[i + j]; const ui = im[i + j]
        const xr = re[i + j + len / 2] * cr - im[i + j + len / 2] * ci
        const xi = re[i + j + len / 2] * ci + im[i + j + len / 2] * cr
        re[i + j] = ur + xr; im[i + j] = ui + xi
        re[i + j + len / 2] = ur - xr; im[i + j + len / 2] = ui - xi
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t
      }
    }
  }
  if (ters) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n }
}

const KABA = 100 // ms: genel kayma aramasında dilim boyu

function sinyal (cues, n, olcek) {
  const x = new Float64Array(n)
  for (const c of cues) {
    const a = Math.max(0, Math.floor(c.s * olcek / KABA)); const b = Math.min(n, Math.ceil(c.e * olcek / KABA))
    for (let i = a; i < b; i++) x[i] = 1
  }
  return x
}

/** Verilen ölçek için en iyi genel kaymayı (ms) ve puanını bulur: çapraz ilinti, FFT. */
function genelKayma (tr, ref, olcek) {
  const sonR = ref.reduce((m, c) => Math.max(m, c.e), 0)
  const sonT = tr.reduce((m, c) => Math.max(m, c.e), 0) * olcek
  const L = Math.ceil(Math.max(sonR, sonT) / KABA) + 1
  let n = 1; while (n < 2 * L) n <<= 1
  const ar = sinyal(ref, n, 1); const ai = new Float64Array(n)
  const br = sinyal(tr, n, olcek); const bi = new Float64Array(n)
  fft(ar, ai, false); fft(br, bi, false)
  // ilinti[k] = Σ A[t] B[t-k]  ->  IFFT(A · conj(B))
  for (let i = 0; i < n; i++) {
    const r = ar[i] * br[i] + ai[i] * bi[i]; const im = ai[i] * br[i] - ar[i] * bi[i]
    ar[i] = r; ai[i] = im
  }
  fft(ar, ai, true)
  let enIyi = -1; let k0 = 0
  for (let k = 0; k < n; k++) if (ar[k] > enIyi) { enIyi = ar[k]; k0 = k }
  const kayma = (k0 >= n / 2 ? k0 - n : k0) * KABA
  return { kayma, puan: enIyi }
}

// Yaygın kare hızı dönüşümleri (altyazının hazırlandığı hız -> videonun hızı)
const HIZLAR = [23.976, 24, 25, 29.97, 30]
export const OLCEKLER = [...new Set([1, ...HIZLAR.flatMap(a => HIZLAR.map(b => +(a / b).toFixed(6)))])].filter(o => o > 0.94 && o < 1.06)

// --- parça parça kayma (bölünme) -----------------------------------------------------------------------------------

/**
 * Her satıra bir kayma seçer: toplam örtüşme − (kayma değişimi sayısı × ceza). Ayrık kayma kümesi üzerinde DP.
 * Sıra korunur: bir satır öncekinin gerisine düşecek şekilde geriye kayamaz (yalnız aradaki boşluk kadar);
 * ileriye atlama (videoda fazladan sahne) serbesttir. Böylece birkaç satırın uzak bir sahneye "yapışması" engellenir.
 * Döner: satır başına kayma (ms).
 */
function parcaKayma (cues, kapsam, { aralik = 900000, adim = 200, ceza = 4000, tolerans = 200 } = {}) {
  const K = Math.floor(2 * aralik / adim) + 1
  const N = cues.length
  if (!N) return []
  const kay = k => -aralik + k * adim
  let onceki = new Float64Array(K)
  let simdiki = new Float64Array(K)
  const pm = new Float64Array(K) // önceki satırın önek en büyüğü
  const pa = new Int32Array(K) // ... ve yeri
  const kaynak = new Int16Array(N * K).fill(-1) // -1: aynı kaymada kalındı; değilse önceki satırın kayma dizini
  // Başlangıç genel hizalamadır (kayma 0); oradan ayrılmak da bir değişim sayılır (cezalı)
  const orta = Math.floor(K / 2)
  for (let k = 0; k < K; k++) onceki[k] = kapsam(cues[0].s + kay(k), cues[0].e + kay(k)) - (k === orta ? 0 : ceza)
  for (let i = 1; i < N; i++) {
    pm[0] = onceki[0]; pa[0] = 0
    for (let k = 1; k < K; k++) { if (onceki[k] > pm[k - 1]) { pm[k] = onceki[k]; pa[k] = k } else { pm[k] = pm[k - 1]; pa[k] = pa[k - 1] } }
    const c = cues[i]
    const u = Math.floor((Math.max(0, c.s - cues[i - 1].e) + tolerans) / adim) // geriye en çok bu kadar dizin
    for (let k = 0; k < K; k++) {
      let v = onceki[k]
      const j = k + u < K ? k + u : K - 1
      const sw = pm[j] - ceza
      if (sw > v && pa[j] !== k) { v = sw; kaynak[i * K + k] = pa[j] }
      const d = kay(k)
      simdiki[k] = v + kapsam(c.s + d, c.e + d)
    }
    const t = onceki; onceki = simdiki; simdiki = t
  }
  let k = 0; let m = -Infinity
  for (let j = 0; j < K; j++) if (onceki[j] > m || (onceki[j] === m && Math.abs(j - orta) < Math.abs(k - orta))) { m = onceki[j]; k = j }
  const sonuc = new Array(N)
  for (let i = N - 1; i >= 0; i--) {
    sonuc[i] = kay(k)
    if (i > 0 && kaynak[i * K + k] >= 0) k = kaynak[i * K + k]
  }
  return sonuc
}

/** Aynı kaymalı her parçayı ±(adım) içinde 10 ms çözünürlükle inceltir. */
function incelt (cues, kaymalar, kapsam, adim = 100) {
  const out = kaymalar.slice()
  let i = 0
  while (i < cues.length) {
    let j = i
    while (j + 1 < cues.length && kaymalar[j + 1] === kaymalar[i]) j++
    let enIyi = -1; let secilen = kaymalar[i]
    for (let d = -adim; d <= adim; d += ADIM) {
      const o = kaymalar[i] + d
      let p = 0
      for (let x = i; x <= j; x++) p += kapsam(cues[x].s + o, cues[x].e + o)
      if (p > enIyi || (p === enIyi && Math.abs(d) < Math.abs(secilen - kaymalar[i]))) { enIyi = p; secilen = o }
    }
    for (let x = i; x <= j; x++) out[x] = secilen
    i = j + 1
  }
  return out
}

/**
 * Kayık altyazıyı (tr) referansa (ref) hizalar.
 * Döner: { cues, olcek, kayma (ilk satırın kayması, ms), parca (farklı kaymalı parça sayısı), once, sonra (örtüşme oranları), degisti }
 */
export function hizala (tr, ref, secenek = {}) {
  if (!tr.length || !ref.length) return { cues: tr, olcek: 1, kayma: 0, parca: 1, once: 0, sonra: 0, degisti: false }
  const once = ortusme(tr, ref)
  // 1) kare hızı + genel kayma
  let enIyi = null
  for (const olcek of OLCEKLER) {
    const g = genelKayma(tr, ref, olcek)
    if (!enIyi || g.puan > enIyi.puan * 1.0001 || (olcek === 1 && g.puan >= enIyi.puan * 0.995)) enIyi = { ...g, olcek }
  }
  const { olcek } = enIyi
  const genel = tr.map(c => ({ s: c.s * olcek + enIyi.kayma, e: c.e * olcek + enIyi.kayma, text: c.text }))
  // 2) parça parça kayma
  const aralik = secenek.aralik ?? 900000
  const kapsam = kapsamaHazirla(ref, aralik + 60000)
  let kaymalar = parcaKayma(genel, kapsam, { aralik, adim: 200, ceza: secenek.ceza ?? 10000 })
  // Gerçek kesik/ek sahne farkı birkaç tanedir. Çok parça çıktıysa referans başka bir sürüme ait ya da altyazı
  // güvenilmez demektir: parça parça kaydırma gürültüye uyar. O zaman yalnız genel (hız + kayma) hizalama kullanılır.
  let degisim = 0
  for (let i = 1; i < kaymalar.length; i++) if (kaymalar[i] !== kaymalar[i - 1]) degisim++
  const bolunmeIptal = degisim + 1 > (secenek.enCokParca ?? 6)
  if (bolunmeIptal) kaymalar = kaymalar.map(() => 0)
  kaymalar = incelt(genel, kaymalar, kapsam, 200)
  let cues = genel.map((c, i) => ({ s: c.s + kaymalar[i], e: c.e + kaymalar[i], text: c.text }))
  // 3) sıralama/üst üste binme temizliği: parça sınırında geriye kayan satırlar bir öncekini ezmesin
  cues.sort((a, b) => a.s - b.s)
  for (let i = 0; i + 1 < cues.length; i++) if (cues[i].e > cues[i + 1].s) cues[i].e = Math.max(cues[i].s + 300, cues[i + 1].s - 1)
  cues = cues.filter(c => c.e > 0).map(c => ({ s: Math.max(0, Math.round(c.s)), e: Math.max(1, Math.round(c.e)), text: c.text }))
  const parcalar = []
  for (let i = 0; i < kaymalar.length; i++) {
    const son = parcalar[parcalar.length - 1]
    if (son && son.kayma === kaymalar[i]) { son.n++; son.bitis = Math.round(genel[i].e) } else parcalar.push({ bas: Math.round(genel[i].s), bitis: Math.round(genel[i].e), kayma: kaymalar[i], n: 1 })
  }
  const parca = parcalar.length
  const sonra = ortusme(cues, ref)
  // Hizalama belirgin iyileşme getirmediyse ya da sonuç zayıfsa (referans başka sürüme ait olabilir) dokunma:
  // zaten senkron altyazı bozulmasın, yanlış referansa göre "hizalanmış" bir altyazı da çıkmasın.
  if (sonra < once + 0.02 || sonra < (secenek.enAzOrtusme ?? 0.7)) return { cues: tr, olcek: 1, kayma: 0, parca: 1, once, sonra: once, degisti: false }
  const sirali = kaymalar.slice().sort((a, b) => a - b)
  return { cues, olcek, kayma: Math.round(sirali[sirali.length >> 1] + enIyi.kayma), parca, parcalar, bolunmeIptal, once, sonra, degisti: true }
}
