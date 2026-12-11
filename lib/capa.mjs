// Konuşma tanıma çapaları: filmin sesinin yazıya dökümü (Whisper, kelime zamanlı) ile bir altyazının metni
// karşılaştırılır; ikisinde de bir kez geçen 3 kelimelik diziler "çapa" olur (altyazı zamanı -> filmdeki zaman).
// Çapalar arasında zaman eşlemesi kurulur: kare hızı farkı, kesik/eklenmiş sahneler (yönetmen kurgusu vb.) tam
// yerinden düzeltilir. Saf (ağsız, dosyasız).

import { OLCEKLER } from './hizala.mjs'

const N = 3

/** Metni karşılaştırılabilir kelimelere böler. */
export function kelimeler (s) {
  return String(s).toLowerCase().replace(/<[^>]+>|\{[^}]*\}/g, ' ').replace(/[’']/g, '').replace(/[^\p{L}\p{N} ]+/gu, ' ').split(/\s+/).filter(Boolean)
}

/** Altyazı satırlarından kelime zamanları (satır süresine eşit dağıtılır). */
function altyaziKelimeleri (cues) {
  const out = []
  for (const c of cues) {
    const ws = kelimeler(c.text)
    ws.forEach((w, i) => out.push({ w, t: c.s + (c.e - c.s) * i / Math.max(1, ws.length), ilk: i === 0 }))
  }
  return out
}

function diziler (A) {
  const m = new Map()
  for (let i = 0; i + N <= A.length; i++) {
    const k = A[i].w + ' ' + A[i + 1].w + ' ' + A[i + 2].w
    const v = m.get(k)
    if (v) v.push(i); else m.set(k, [i])
  }
  return m
}

const medyan = a => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null }

/**
 * Döküm kelimeleri ([{ w, t }], t ms) ile altyazı satırlarından çapalar.
 * Döner: { capalar: [{ ts, ta }] (ts: altyazı zamanı, ta: film zamanı), k (hız oranı), parcalar: [{ bas, son, k, c, n }]
 * (aynı kaymalı bölümler; film zamanı = k·t + c), kurguFarki (ms; sürümler arası eklenen/kesilen sahne toplamı) }.
 */
export function capalar (dokum, cues, { yalnizIlk = false, esik = 700 } = {}) {
  const W = dokum.filter(x => x && x.w)
  const E = altyaziKelimeleri(cues)
  const mW = diziler(W); const mE = diziler(E)
  let aday = []
  for (const [k, ie] of mE) {
    if (ie.length !== 1 || k.length < 10 || (yalnizIlk && !E[ie[0]].ilk)) continue
    const iw = mW.get(k)
    if (iw && iw.length === 1) aday.push({ ts: Math.round(E[ie[0]].t), ta: Math.round(W[iw[0]].t) })
  }
  aday.sort((a, b) => a.ts - b.ts)
  // En uzun artan alt dizi (ta): sıra dışı eşleşmeler atılır. O(n log n).
  const n = aday.length
  const uc = []; const ucI = []; const onceki = new Int32Array(n).fill(-1)
  for (let i = 0; i < n; i++) {
    let lo = 0; let hi = uc.length
    while (lo < hi) { const m = (lo + hi) >> 1; if (uc[m] < aday[i].ta) lo = m + 1; else hi = m }
    if (lo > 0) onceki[i] = ucI[lo - 1]
    uc[lo] = aday[i].ta; ucI[lo] = i
  }
  const zincir = []
  for (let i = ucI.length ? ucI[ucI.length - 1] : -1; i >= 0; i = onceki[i]) zincir.unshift(aday[i])
  // Hız oranı: aynı sahnedeki (aralarında 20-120 sn) çapa çiftlerinin eğimlerinin medyanı. Uzak çiftler arasında
  // eklenmiş sahne olabileceğinden kullanılmaz.
  const egimler = []
  for (let i = 0; i < zincir.length; i++) {
    for (let j = i + 1; j < zincir.length; j++) {
      const dt = zincir[j].ts - zincir[i].ts
      if (dt < 20000) continue
      if (dt > 120000) break
      const e = (zincir[j].ta - zincir[i].ta) / dt
      if (e > 0.9 && e < 1.1) egimler.push(e)
    }
  }
  // Kare hızı dönüşümleri belli oranlardır (25/23.976 vb.): ölçülen oran ve bunlar arasından, çapaların kaymasını
  // en düz (kayan medyana en yakın) yapan seçilir. Binde birlik hata bile yarım saatte 2 sn kaydırır.
  const olcum = medyan(egimler) ?? 1
  const adaylar = [olcum, ...OLCEKLER.filter(o => Math.abs(o - olcum) < 0.01)]
  let k = olcum; let enIyi = -1
  for (const ak of adaylar) {
    const cs = zincir.map(a => a.ta - ak * a.ts)
    let p = 0
    for (let i = 0; i < cs.length; i++) if (Math.abs(cs[i] - medyan(cs.slice(Math.max(0, i - 7), i + 8))) < 250) p++
    if (p > enIyi) { enIyi = p; k = ak }
  }
  // Parçalar: çapaların kayması (c = ta - k·ts) kayan medyanla yumuşatılır; kayma 0,7 sn'den çok değişince yeni parça
  // (arada sahne eklenmiş/kesilmiş). Parçadan sapan (>1 sn) çapa yanlış eşleşmedir, atılır. Uzun parçada hız ve kayma
  // en küçük kareler ile yeniden bulunur (genel hız oranındaki binde birlik hata bile 30 dakikada 2 sn eder).
  const parcala = k => {
  const c = a => a.ta - k * a.ts
  const ham = zincir.map(c)
  const yum = ham.map((_, i) => medyan(ham.slice(Math.max(0, i - 7), i + 8)))
  const gruplar = []
  zincir.forEach((a, i) => {
    const g = gruplar[gruplar.length - 1]
    if (g && Math.abs(yum[i] - g.yum) <= esik) g.a.push(a)
    else gruplar.push({ yum: yum[i], a: [a] })
  })
  const parcalar = []
  for (const g of gruplar) {
    const cm = medyan(g.a.map(c))
    const iyi = g.a.filter(a => Math.abs(c(a) - cm) <= 1000)
    if (iyi.length < 4) continue // birkaç çapalık parça gürültüdür
    let pk = k; let pc = cm
    const sure = iyi[iyi.length - 1].ts - iyi[0].ts
    if (sure >= 180000 && iyi.length >= 10) {
      const n = iyi.length
      const mx = iyi.reduce((t, a) => t + a.ts, 0) / n; const my = iyi.reduce((t, a) => t + a.ta, 0) / n
      let sxy = 0; let sxx = 0
      for (const a of iyi) { sxy += (a.ts - mx) * (a.ta - my); sxx += (a.ts - mx) ** 2 }
      const e = sxx ? sxy / sxx : k
      if (Math.abs(e - k) < 0.003) { pk = e; pc = my - e * mx }
    }
    const son = parcalar[parcalar.length - 1]
    // Komşu parçayla aynı kaymadaysa (araya gürültü girmiş) birleştir
    if (son && Math.abs((son.c + son.k * iyi[0].ts) - (pc + pk * iyi[0].ts)) <= 700) { son.son = iyi[iyi.length - 1].ts; son.n += iyi.length; continue }
    parcalar.push({ bas: iyi[0].ts, son: iyi[iyi.length - 1].ts, k: pk, c: pc, n: iyi.length })
  }
  return parcalar
  }
  let parcalar = parcala(k)
  // Seçilen oran aynı aileden komşusuyla (ör. 1 / 1,001 / 0,999) karışabilir: uzun parçaların kendi oranlarının
  // (en küçük kareler) ağırlıklı medyanı belirgin biçimde farklıysa ona en yakın standart oranla yeniden bölünür.
  const uzun = parcalar.filter(p => p.son - p.bas >= 180000 && p.n >= 30)
  if (uzun.length) {
    const sirali = uzun.slice().sort((a, b) => a.k - b.k); const top = sirali.reduce((t, p) => t + p.n, 0)
    let say = 0; let km = sirali[0].k
    for (const p of sirali) { say += p.n; if (say >= top / 2) { km = p.k; break } }
    const std = OLCEKLER.reduce((a, b) => Math.abs(b - km) < Math.abs(a - km) ? b : a)
    const yeniK = Math.abs(std - km) < 0.0006 ? std : km
    if (Math.abs(yeniK - k) > 0.0002) { k = yeniK; parcalar = parcala(k) }
  }
  // Kurgu farkı: büyük parçaların (≥20 çapa) kaymalarının yayılımı (ms). ~0 ise sürümler aynı kurgudur.
  const ks = parcalar.filter(p => p.n >= 20).map(p => p.c + (p.k - k) * p.bas)
  const kurguFarki = ks.length ? Math.max(...ks) - Math.min(...ks) : 0
  return { capalar: parcalar.length ? zincir.filter(a => parcalar.some(p => a.ts >= p.bas && a.ts <= p.son)) : [], k, parcalar, kurguFarki }
}

/**
 * Satırları parçalara göre film zamanına taşır. Parça içinde: t' = k·t + c. İki parça arasında (sahne eklenmiş/
 * kesilmiş) sıçramanın hangi iki satır arasında olduğu, satırların konuşmayla (kapsam) örtüşmesine göre; eşitlikte
 * (ör. gürültülü aksiyon sahnesinde konuşma algılanamadıysa) satırlar arasındaki en uzun boşluğa göre seçilir.
 */
export function esle (cues, { parcalar: P }, kapsam = null) {
  if (!P?.length) return cues
  const f = p => t => p.k * t + p.c
  const out = new Array(cues.length)
  let i = 0
  for (let p = 0; p < P.length; p++) {
    const a = P[p]; const b = P[p + 1]
    // a parçasının içindekiler (ilk parçada öncekiler de)
    while (i < cues.length && (cues[i].s <= a.son || !b)) { out[i] = tasi(cues[i], f(a)); i++ }
    if (!b) break
    const bas = i
    while (i < cues.length && cues[i].s < b.bas) i++
    if (i === bas) continue
    const bosluk = j => j <= bas || j >= i ? 0 : cues[j].s - cues[j - 1].e
    let bol = bas; let enIyi = -Infinity
    const A = []; const B = []
    for (let x = bas; x < i; x++) {
      const u = tasi(cues[x], f(a)); const v = tasi(cues[x], f(b))
      A.push(kapsam ? kapsam(u.s, u.e) : 0); B.push(kapsam ? kapsam(v.s, v.e) : 0)
    }
    let sa = 0; let sb = B.reduce((t, v) => t + v, 0)
    for (let j = 0; j <= i - bas; j++) {
      const puan = Math.round((sa + sb) / 200) * 1e9 + bosluk(bas + j) // 200 ms'den küçük örtüşme farkı eşit sayılır
      if (puan > enIyi) { enIyi = puan; bol = bas + j }
      if (j < i - bas) { sa += A[j]; sb -= B[j] }
    }
    for (let x = bas; x < i; x++) out[x] = tasi(cues[x], x < bol ? f(a) : f(b))
  }
  return out
}

function tasi (c, f) {
  const s = Math.round(f(c.s))
  return { s, e: Math.max(s + 1, Math.round(f(c.e))), text: c.text }
}


/**
 * Konuşma tanıma zamanları ~0,3-0,5 sn şaşar (VAD'lı dökümde sistematik erken); konuşma algılama 40 ms kesin.
 * Çapalarla taşınmış satırların tümü ±1,5 sn içinde, konuşmayla örtüşmeyi en çoklayan tek kaymayla düzeltilir.
 */
export function incelt (cues, kapsam, { aralik = 1500, adim = 20 } = {}) {
  let enIyi = -1; let secilen = 0
  for (let d = -aralik; d <= aralik; d += adim) {
    let p = 0
    for (const c of cues) p += kapsam(c.s + d, c.e + d)
    if (p > enIyi + 1e-9 || (Math.abs(p - enIyi) < 1e-9 && Math.abs(d) < Math.abs(secilen))) { enIyi = p; secilen = d }
  }
  return { cues: secilen ? cues.map(c => ({ ...c, s: c.s + secilen, e: c.e + secilen })) : cues, kayma: secilen }
}
