// Konuşma tanıma çapaları: yapay döküm + altyazı (doğrusu bilinen kesik/ek sahne ve kare hızı farkı). Ağ yok.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { capalar, esle, incelt, kelimeler } from '../lib/capa.mjs'
import { kapsamaHazirla } from '../lib/hizala.mjs'

// Tekrarsız sözcüklerden yapay replikler (her satır 5 kelime, 4 sn arayla)
const SOZ = Array.from({ length: 3000 }, (_, i) => 'k' + i.toString(36) + 'x' + ((i * 7919) % 1000).toString(36))
const satirlar = n => Array.from({ length: n }, (_, i) => ({ s: i * 4000 + 1000, e: i * 4000 + 3000, text: SOZ.slice(i * 5, i * 5 + 5).join(' ') }))

// Film: altyazı zamanı t -> k·t + kayma; EK_AN'dan sonra EK_SURE uzunluğunda (altyazıda olmayan) sahne eklenmiş
const K = 25 / 23.976; const KAYMA = 2000; const EK_AN = 200000; const EK_SURE = 45000
const filmZamani = t => K * t + KAYMA + (t >= EK_AN ? EK_SURE : 0)
function dokumYap (cues, { sapma = 120 } = {}) {
  const out = []
  cues.forEach((c, j) => {
    const ws = kelimeler(c.text)
    ws.forEach((w, i) => {
      if ((j * 5 + i) % 9 === 4) return // tanınmayan kelimeler
      const t = c.s + (c.e - c.s) * i / ws.length
      out.push({ w, t: Math.round(filmZamani(t) + ((j * 37 + i * 11) % (2 * sapma)) - sapma) })
    })
  })
  return out
}

test('kelimeler: etiket, noktalama, büyük harf temizlenir', () => {
  assert.deepEqual(kelimeler('<i>Hello,</i> World! {\\an8}It\'s ME'), ['hello', 'world', 'its', 'me'])
})

test('capalar: kare hızı ve eklenen sahne bulunur', () => {
  const en = satirlar(150)
  const C = capalar(dokumYap(en), en)
  assert.ok(C.capalar.length > 100, 'çapa sayısı ' + C.capalar.length)
  assert.ok(Math.abs(C.k - K) < 0.0005, 'k ' + C.k)
  assert.ok(C.parcalar.length >= 2, 'parça ' + C.parcalar.length)
  assert.ok(Math.abs(C.kurguFarki - EK_SURE) < 1500, 'kurgu farkı ' + C.kurguFarki)
})

test('esle: satırlar eklenen sahneyi atlayarak doğru yere taşınır', () => {
  const en = satirlar(150)
  const C = capalar(dokumYap(en), en)
  const m = esle(en, C)
  let enCok = 0
  m.forEach((c, i) => { enCok = Math.max(enCok, Math.abs(c.s - filmZamani(en[i].s))) })
  assert.ok(enCok < 800, 'en büyük hata ' + enCok)
})

test('capalar: aynı kurguda kurgu farkı ~0', () => {
  const en = satirlar(150)
  const W = en.flatMap(c => kelimeler(c.text).map((w, i) => ({ w, t: c.s + 500 + i * 400 })))
  const C = capalar(W, en)
  assert.ok(C.kurguFarki < 1000, 'kurgu farkı ' + C.kurguFarki)
})

test('capalar: ortak metin yoksa çapa yok', () => {
  const en = satirlar(50)
  const C = capalar([{ w: 'alakasiz', t: 0 }, { w: 'kelimeler', t: 10 }], en)
  assert.equal(C.capalar.length, 0)
  assert.deepEqual(esle(en, C), en)
})

test('incelt: konuşma aralıklarına göre tek kayma', () => {
  const ses = Array.from({ length: 60 }, (_, i) => ({ s: i * 5000 + 1400, e: i * 5000 + 3400 }))
  const cues = Array.from({ length: 60 }, (_, i) => ({ s: i * 5000 + 1000, e: i * 5000 + 3000, text: 'x' }))
  const r = incelt(cues, kapsamaHazirla(ses, 600000))
  assert.equal(r.kayma, 400)
  assert.equal(r.cues[3].s, 16400)
})
