// İngilizce altyazıdan makine çevirisi (Türkçesi hiç bulunmayan filmler için; lib/altyazi.mjs kullanır).
// Google Translate'in anahtarsız "gtx" ucu: satırlar "\n" ile birleştirilip toplu çevrilir, yanıt yine satırlara bölünür.
// Satır sayısı tutmazsa parça ikiye bölünüp yeniden denenir (tek satıra kadar). Ağ dışı: url null ise hiç çağrılmaz.
export const CEVIRI_URL = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=tr&dt=t'
const PARCA_KARAKTER = 4000
const ESZAMANLI = 3
const ISTEK_MS = 20000
const SATIR_ICI = ' <br> ' // altyazı içindeki satır sonu: çeviride korunsun diye işaret

/** Altyazı metnini çeviriye hazırlar: biçim etiketleri atılır, iç satır sonları işarete döner. Saf. */
export function hazirla (metin) {
  return String(metin || '').replace(/<\/?(i|b|u|font)[^>]*>/gi, '').replace(/\{\\[^}]*\}/g, '').replace(/\r?\n/g, SATIR_ICI).replace(/\s+/g, ' ').trim()
}

/** Çeviriden dönen satırı altyazı metnine çevirir. Saf. */
export function geriCevir (metin) {
  return String(metin || '').replace(/\s*<\s*br\s*\/?\s*>\s*/gi, '\n').replace(/[ \t]+/g, ' ').trim()
}

/** Satırları karakter sınırına göre parçalara böler. Saf. */
export function parcala (satirlar, sinir = PARCA_KARAKTER) {
  const out = []
  let p = []; let n = 0
  for (let i = 0; i < satirlar.length; i++) {
    const u = satirlar[i].length + 1
    if (p.length && n + u > sinir) { out.push(p); p = []; n = 0 }
    p.push(i); n += u
  }
  if (p.length) out.push(p)
  return out
}

async function istek (url, metin, fetchFn) {
  let son
  for (let deneme = 0; deneme < 3; deneme++) {
    try {
      const r = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: 'q=' + encodeURIComponent(metin),
        signal: AbortSignal.timeout(ISTEK_MS)
      })
      if (!r.ok) throw new Error('çeviri ' + r.status)
      const j = await r.json()
      if (!Array.isArray(j?.[0])) throw new Error('çeviri yanıtı anlaşılamadı')
      return j[0].map(s => (Array.isArray(s) && typeof s[0] === 'string' ? s[0] : '')).join('')
    } catch (e) { son = e; await new Promise(resolve => setTimeout(resolve, 800 * (deneme + 1))) }
  }
  throw son
}

/**
 * Metinleri çevirir (sıra korunur). Döner: çevrilmiş metinler dizisi (aynı uzunlukta).
 * secenek: { url, fetchFn, sinir, eszamanli }
 */
export async function cevir (metinler, secenek = {}) {
  const url = secenek.url || CEVIRI_URL
  const fetchFn = secenek.fetchFn || fetch
  const satirlar = metinler.map(hazirla)
  const sonuc = new Array(satirlar.length).fill('')
  const parcaCevir = async idx => {
    const dolu = idx.filter(i => satirlar[i])
    if (!dolu.length) return
    const cikti = (await istek(url, dolu.map(i => satirlar[i]).join('\n'), fetchFn)).split('\n')
    if (cikti.length === dolu.length) { dolu.forEach((i, k) => { sonuc[i] = geriCevir(cikti[k]) }); return }
    if (dolu.length === 1) { sonuc[dolu[0]] = geriCevir(cikti.join(' ')); return }
    const yari = Math.ceil(dolu.length / 2)
    await parcaCevir(dolu.slice(0, yari))
    await parcaCevir(dolu.slice(yari))
  }
  const kuyruk = parcala(satirlar, secenek.sinir || PARCA_KARAKTER)
  const isci = async () => { while (kuyruk.length) await parcaCevir(kuyruk.shift()) }
  await Promise.all(Array.from({ length: Math.min(secenek.eszamanli || ESZAMANLI, kuyruk.length) }, isci))
  return sonuc
}
