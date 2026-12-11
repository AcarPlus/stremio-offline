// TR altyazı senkronu: hizalama (yapay, doğrusu bilinen altyazılarla) + Altyazi sınıfı (yerel sahte OpenSubtitles). Ağ yok.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { metneCevir, ayristir, srtYaz, hizala, ortusme } from '../lib/hizala.mjs'
import { Altyazi, ekstraCoz, referansSec, turkceMi, bozukHarfDuzelt, adBenzerligi, osHash, ozgunDil } from '../lib/altyazi.mjs'
import { izlenenCoz, kayitSuz, Izlenme } from '../lib/izlenme.mjs'
import { kunyeCoz } from '../lib/meta.mjs'
import zlib from 'node:zlib'
import { cevir, hazirla, geriCevir, parcala } from '../lib/ceviri.mjs'

/** Tekrarlanabilir rastgele sayı (mulberry32). */
function rastgele (tohum) {
  return () => { tohum |= 0; tohum = tohum + 0x6D2B79F5 | 0; let t = Math.imul(tohum ^ tohum >>> 15, 1 | tohum); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
}

/** ~2 saatlik yapay "konuşma": düzensiz boşluklu satırlar. */
function yapayReferans (tohum = 1, n = 1400) {
  const r = rastgele(tohum)
  const cues = []
  let t = 60000
  for (let i = 0; i < n; i++) {
    t += 300 + Math.floor(r() * (r() < 0.08 ? 25000 : 3000))
    const d = 800 + Math.floor(r() * 4000)
    cues.push({ s: t, e: t + d, text: 'satır ' + i })
    t += d
  }
  return cues
}

/** Referanstan bozuk bir "çeviri" üretir; doğru (video) zamanlarını da döndürür. */
function bozuk (ref, { olcek = 1, kayma = 0, kesikZamani = null, kesikSure = 0, tohum = 7, dusur = 0.2 } = {}) {
  const r = rastgele(tohum)
  const out = []
  for (const c of ref) {
    if (r() < dusur) continue
    const j1 = Math.round((r() - 0.5) * 300); const j2 = Math.round((r() - 0.5) * 300)
    const dogru = { s: c.s + j1, e: c.e + j2 }
    // Video, altyazının hazırlandığı sürümden kesikSure kadar uzun bir sahne içeriyor: o noktadan sonra altyazı geride kalır
    let s = dogru.s; let e = dogru.e
    if (kesikZamani != null && c.s > kesikZamani) { s -= kesikSure; e -= kesikSure }
    out.push({ s: (s - kayma) / olcek, e: (e - kayma) / olcek, text: c.text, dogru })
  }
  return out
}

function hata (sonuc, bozukCues) {
  const dogru = new Map(bozukCues.map(c => [c.text, c.dogru]))
  const farklar = sonuc.map(c => Math.abs(c.s - dogru.get(c.text).s)).sort((a, b) => a - b)
  return { medyan: farklar[farklar.length >> 1], p90: farklar[Math.floor(farklar.length * 0.9)] }
}

test('hizalama: kare hızı (25 -> 23.976) + 4.2 sn kayma geri çözülür', () => {
  const ref = yapayReferans(1)
  const tr = bozuk(ref, { olcek: 25 / 23.976, kayma: 4200 })
  const r = hizala(tr, ref)
  assert.ok(r.degisti)
  assert.ok(Math.abs(r.olcek - 25 / 23.976) < 0.001 || Math.abs(r.olcek - 23.976 / 25) < 0.001 ? true : false, 'ölçek: ' + r.olcek)
  const h = hata(r.cues, tr)
  assert.ok(h.medyan <= 250 && h.p90 <= 400, JSON.stringify(h))
  assert.ok(r.sonra > 0.85 && r.sonra > r.once + 0.3, `${r.once} -> ${r.sonra}`)
})

test('hizalama: filmin ortasında 47 sn fazladan sahne (uzatılmış sürüm) parça parça düzelir', () => {
  const ref = yapayReferans(2)
  const kesik = ref[700].s
  const tr = bozuk(ref, { kayma: -1500, kesikZamani: kesik, kesikSure: 47000, tohum: 9 })
  const r = hizala(tr, ref)
  const h = hata(r.cues, tr)
  assert.ok(h.medyan <= 250 && h.p90 <= 500, JSON.stringify(h))
  assert.ok(r.parca >= 2 && r.parca <= 4, 'parça: ' + r.parca)
})

test('hizalama: zaten senkron altyazıya dokunulmaz; boş girdiler', () => {
  const ref = yapayReferans(3)
  const tr = bozuk(ref, { tohum: 4, dusur: 0.1 })
  const r = hizala(tr, ref)
  const h = hata(r.cues, tr)
  assert.ok(h.medyan <= 200, JSON.stringify(h))
  assert.equal(hizala([], ref).degisti, false)
  assert.equal(hizala(tr, []).degisti, false)
})

test('hizalama: referansta karşılığı olmayan satırlar (çevirmen notu) uzak sahnelere taşınmaz', () => {
  const ref = yapayReferans(5)
  const tr = bozuk(ref, { kayma: 2500, tohum: 11 })
  // başa ve ortaya referansta olmayan satırlar ekle
  const ek = [{ s: 1000, e: 4000, text: 'Çeviri: X' }, { s: 1000000, e: 1003000, text: 'not' }].map(c => ({ ...c, dogru: { s: c.s + 2500 } }))
  const hepsi = [...ek, ...tr].sort((a, b) => a.s - b.s)
  const r = hizala(hepsi, ref)
  const yeni = new Map(r.cues.map(c => [c.text, c.s]))
  assert.ok(Math.abs(yeni.get('Çeviri: X') - 3500) < 2000, 'çeviri notu: ' + yeni.get('Çeviri: X'))
  assert.ok(Math.abs(yeni.get('not') - 1002500) < 2000, 'not: ' + yeni.get('not'))
  // Sıra korunur
  for (let i = 1; i < r.cues.length; i++) assert.ok(r.cues[i].s >= r.cues[i - 1].s)
})

test('SRT/VTT ayrıştırma, yazma, kod sayfası, bozuk harf', () => {
  const srt = '1\r\n00:00:01,500 --> 00:00:03,000\r\nMerhaba\r\ndünya\r\n\r\n2\r\n00:01:02,05 --> 00:01:04,000\r\n<i>İkinci</i>\r\n'
  const c = ayristir(srt)
  assert.deepEqual(c.map(x => [x.s, x.e]), [[1500, 3000], [62050, 64000]])
  assert.equal(c[0].text, 'Merhaba\ndünya')
  assert.deepEqual(ayristir(srtYaz(c)), c)
  const vtt = 'WEBVTT\n\n00:05.000 --> 00:06.250\nKısa\n\n01:00:00.000 --> 01:00:01.000 line:90%\nUzun\n'
  assert.deepEqual(ayristir(vtt).map(x => [x.s, x.e, x.text]), [[5000, 6250, 'Kısa'], [3600000, 3601000, 'Uzun']])
  // 1254 (ı ş ğ) ve UTF-8 BOM
  assert.equal(metneCevir(Buffer.from([0xfd, 0xfe, 0xf0])), 'ışğ')
  assert.equal(metneCevir(Buffer.from('﻿çalış', 'utf8')), 'çalış')
  assert.equal(bozukHarfDuzelt('Ýyi geceler, þimdi daðda'), 'İyi geceler, şimdi dağda')
  assert.equal(bozukHarfDuzelt('ışık ý'), 'ışık ý', 'doğru harf varsa dokunma')
  assert.equal(ortusme(c, c), 1)
})

test('Türkçe denetimi, extra çözümü, referans seçimi', () => {
  assert.equal(turkceMi([{ text: 'Bu ne demek? Bir şey yok.' }, { text: 'Evet, ben de geliyorum.' }]), true)
  assert.equal(turkceMi([{ text: 'Je hebt helemaal gelijk. Alles is mijn zorg.' }, { text: 'Bedankt, pa.' }]), false)
  assert.deepEqual(ekstraCoz('videoHash=0123456789abcdef&videoSize=123&filename=A%20B.mkv'), { videoHash: '0123456789abcdef', videoSize: '123', filename: 'A B.mkv' })
  assert.deepEqual(ekstraCoz('videoHash=nope&videoSize=x'), {})
  const en = [{ url: 'a', m: 'i', subtitleFileName: 'Movie.2010.720p.HDTV.srt' }, { url: 'b', m: 'i', subtitleFileName: 'Movie.2010.1080p.BluRay.x264-GRP.srt' }]
  assert.equal(referansSec(en, 'Movie.2010.1080p.BluRay.x264-GRP.mkv').url, 'b')
  assert.equal(referansSec([...en, { url: 'h', m: 'h' }], 'x').eslesme, 'hash')
  assert.equal(referansSec([], 'x'), null)
  assert.ok(adBenzerligi('Movie.2010.1080p.mkv', 'movie 2010 720p') >= 0.5)
})

test('Altyazi: liste -> hizalanmış SRT, önbellek, Türkçe olmayan eleme, internetsiz liste', async t => {
  const ref = yapayReferans(6)
  const tr = bozuk(ref, { olcek: 25 / 23.976, kayma: 3000, tohum: 3 }).map((c, i) => ({ ...c, text: i % 2 ? 'Bu bir deneme, evet.' : 'Ne oldu? Ben bilmiyorum.' }))
  const hollanda = bozuk(ref, { tohum: 5 }).map(c => ({ ...c, text: 'Je hebt helemaal gelijk.' }))
  let osIstek = 0
  let ag = true
  const srv = http.createServer((req, res) => {
    if (!ag) { req.socket.destroy(); return }
    const u = new URL(req.url, 'http://x')
    if (u.pathname.startsWith('/subtitles/')) {
      osIstek++
      const b = `http://127.0.0.1:${srv.address().port}`
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ subtitles: [
        { lang: 'eng', m: 'i', url: b + '/f/yanlis.srt' }, { lang: 'eng', m: 'h', url: b + '/f/en.srt' },
        { lang: 'tur', m: 'i', url: b + '/f/nl.srt' }, { lang: 'tur', m: 'i', url: b + '/f/tr.srt' }, { lang: 'fre', url: b + '/f/fr.srt' }
      ] }))
    }
    const dosyalar = { '/f/en.srt': srtYaz(ref), '/f/tr.srt': srtYaz(tr), '/f/nl.srt': srtYaz(hollanda) }
    if (dosyalar[u.pathname]) { res.writeHead(200); return res.end(dosyalar[u.pathname]) }
    res.writeHead(404).end()
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  t.after(() => srv.close())
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'altyazi-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const cfg = { dataDir, base: 'http://127.0.0.1:1', openSubtitlesUrl: `http://127.0.0.1:${srv.address().port}`, trAltyaziEklentileri: [] }
  const ayar = { subSync: true }
  const a = new Altyazi({ cfg, manager: null, settings: { genel: () => ayar } })

  const l = await a.liste('movie', 'tt123', 'videoHash=0123456789abcdef&videoSize=99&filename=Film.mkv')
  // Liste dönmeden adaylar hizalanır: Felemenkçe dosya elenir, Türkçe olan kalır
  assert.equal(l.subtitles.length, 1)
  assert.ok(l.subtitles.every(s => s.lang === 'tur' && /\/altyazi\/[a-f0-9]{16}\.srt$/.test(s.url)))
  const trTok = l.subtitles[0].url.match(/([a-f0-9]{16})\.srt$/)[1]
  const nl = Object.keys(a.dizin).find(t => a.dizin[t].tr.endsWith('/nl.srt'))
  assert.equal(a.dizin[nl].turkceDegil, true)
  assert.deepEqual(a.tercihler('tt123'), [l.subtitles[0].url], 'oynatıcı için en iyi sıra hatırlanır')

  const f = await a.uret(trTok)
  const cikti = ayristir(metneCevir(fs.readFileSync(f)))
  assert.ok(ortusme(cikti, ref) > 0.85, 'hizalanmış örtüşme')
  assert.ok(a.dizin[trTok].sonuc.degisti)
  assert.equal(a.dizin[trTok].eslesme, 'hash', 'referans hash eşli İngilizce')
  const l2 = await a.liste('movie', 'tt123', 'videoHash=0123456789abcdef&videoSize=99&filename=Film.mkv')
  assert.equal(l2.subtitles.length, 1)

  // internetsiz: kayıtlı dosyalar listelenir (yeni örnek dizini diskten okur)
  ag = false
  const b2 = new Altyazi({ cfg, manager: null, settings: { genel: () => ayar } })
  const l3 = await b2.liste('movie', 'tt123', 'videoHash=0123456789abcdef')
  assert.deepEqual(l3.subtitles.map(s => s.id), ['offline-tr-' + trTok])
  // ayar kapalı: liste boş; geçersiz kimlik: boş
  ayar.subSync = false
  assert.deepEqual((await a.liste('movie', 'tt123', '')).subtitles, [])
  ayar.subSync = true
  assert.deepEqual((await a.liste('movie', '../x', '')).subtitles, [])
  // sınama kipindeki gibi ağ kapalı (openSubtitlesUrl null): ağa çıkmadan kayıtlılar
  const once = osIstek
  const c = new Altyazi({ cfg: { ...cfg, openSubtitlesUrl: null }, manager: null, settings: { genel: () => ayar } })
  assert.equal((await c.liste('movie', 'tt123', '')).subtitles.length, 1)
  assert.equal(osIstek, once)
})

test('osHash: bilinen değer (boyut + 64 KiB blokların toplamı)', async t => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oshash-')), 'v.bin')
  t.after(() => fs.rmSync(path.dirname(f), { recursive: true, force: true }))
  const b = Buffer.alloc(200000)
  b.writeBigUInt64LE(5n, 0); b.writeBigUInt64LE(7n, 200000 - 8)
  fs.writeFileSync(f, b)
  assert.deepEqual(await osHash(f), { hash: (200000n + 12n).toString(16).padStart(16, '0'), size: 200000 })
})

test('izlenme: WatchedBitField çözümü (çapa kayması dahil), kayıt süzme, Izlenme sınıfı', t => {
  // Stremio'dan gerçek bir örnek: çapa S2E23, uzunluk 3, ilk 3 bit dolu -> S2E21..23 izlendi
  const ids = ['tt1:0:1', 'tt1:1:1', 'tt1:1:2', 'tt1:2:21', 'tt1:2:22', 'tt1:2:23', 'tt1:3:1']
  const bits = zlib.deflateSync(Buffer.from([0b111, 0, 0])).toString('base64')
  assert.deepEqual([...izlenenCoz(`tt1:2:23:3:${bits}`, ids)], ['tt1:2:21', 'tt1:2:22', 'tt1:2:23'])
  // çapa listede yoksa kaydırmadan okunur; bozuk girdi boş
  assert.deepEqual([...izlenenCoz(`tt9:9:9:3:${bits}`, ids)], ['tt1:0:1', 'tt1:1:1', 'tt1:1:2'])
  assert.equal(izlenenCoz('bozuk', ids).size, 0)
  assert.equal(izlenenCoz('a:1:!!!', ids).size, 0)
  assert.deepEqual(kayitSuz({ tt5: { type: 'series', watched: 'x', times: 2 }, '../x': {}, tt6: null }), { tt5: { type: 'series', watched: 'x', times: 2, flagged: 0 } })
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'izlenme-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const meta = { read: id => id === 'tt1' ? { videos: ids.map(id => ({ id })) } : null }
  const iz = new Izlenme({ cfg: { dataDir }, meta })
  assert.equal(iz.guncelle({ items: { tt1: { type: 'series', watched: `tt1:2:23:3:${bits}` }, tt2: { type: 'movie', times: 1 } } }), 2)
  assert.equal(iz.guncelle({ items: { tt2: { type: 'movie', times: 1 } } }), 0, 'değişmeyen kayıt yazılmaz')
  assert.equal(iz.izlendi('tt1', 'tt1:2:22'), true)
  assert.equal(iz.izlendi('tt1', 'tt1:3:1'), false)
  assert.equal(iz.izlendi('tt2', 'tt2'), true)
  assert.equal(iz.izlendi('tt3', 'tt3'), false)
  assert.equal(new Izlenme({ cfg: { dataDir }, meta }).izlendi('tt1', 'tt1:2:21'), true, 'diskten yeniden okunur')
  // meta yokken: yalnız çapa bölümü izlendi sayılır, meta arka planda istenir
  const istenen = []
  const iz2 = new Izlenme({ cfg: { dataDir }, meta: { read: () => null, fetch: async (type, id) => { istenen.push(type + ' ' + id) } } })
  assert.equal(iz2.izlendi('tt1', 'tt1:2:23'), true)
  assert.equal(iz2.izlendi('tt1', 'tt1:2:22'), false)
  assert.deepEqual(istenen, ['series tt1'], 'meta bir kez istenir')
})

test('özgün dil ve künye çözümü', () => {
  assert.equal(ozgunDil({ country: 'South Korea' }), 'kor')
  assert.equal(ozgunDil({ country: 'United States, United Kingdom' }), 'eng')
  assert.equal(ozgunDil({ country: 'Atlantis' }), null)
  assert.equal(ozgunDil(null), null)
  assert.deepEqual(kunyeCoz({ runtime: '127 min', year: '1993', imdbRating: '8.2' }), { sureDk: 127, yil: 1993, puan: 8.2 })
  assert.deepEqual(kunyeCoz({ runtime: '2h 7min', releaseInfo: '2010–2015' }), { sureDk: 127, yil: 2010, puan: null })
  assert.deepEqual(kunyeCoz({}), { sureDk: null, yil: null, puan: null })
})

// Sahte çeviri ucu: her satırı "TR:" önekiyle döndürür; ilk istekte (birleşikse) satırları birleştirip bölmeyi sınar
function sahteCeviri (bozIlk = false) {
  let n = 0
  const istekler = []
  const fetchFn = async (url, o) => {
    const q = decodeURIComponent(o.body.replace(/^q=/, ''))
    istekler.push(q)
    let satir = q.split('\n').map(x => 'TR:' + x)
    if (bozIlk && n++ === 0 && satir.length > 1) satir = [satir.slice(0, 2).join(' '), ...satir.slice(2)]
    // Google yanıtı gibi: cümle parçaları, satır sonları parçaların içinde
    const metin = satir.join('\n')
    return { ok: true, json: async () => [metin.split(/(?<=\n)/).map(x => [x, 'orj'])] }
  }
  return { fetchFn, istekler }
}

test('çeviri: hazırlama, parçalama, satır sayısı tutmazsa bölüp yeniden deneme', async () => {
  assert.equal(hazirla('<i>Hello</i>\nthere  {\\an8}you'), 'Hello <br> there you')
  assert.equal(geriCevir('Merhaba <br> oradaki'), 'Merhaba\noradaki')
  assert.equal(geriCevir('Merhaba < br/>oradaki'), 'Merhaba\noradaki')
  assert.deepEqual(parcala(['aaaa', 'bbbb', 'cccc'], 10), [[0, 1], [2]])
  const { fetchFn, istekler } = sahteCeviri()
  assert.deepEqual(await cevir(['One', '', 'Two\nlines'], { fetchFn }), ['TR:One', '', 'TR:Two\nlines'])
  assert.equal(istekler.length, 1, 'boş satır gönderilmez, tek istekte toplu')
  const boz = sahteCeviri(true)
  const metin = Array.from({ length: 9 }, (_, i) => 'line ' + i)
  assert.deepEqual(await cevir(metin, { fetchFn: boz.fetchFn }), metin.map(x => 'TR:' + x))
  assert.ok(boz.istekler.length > 1, 'bozuk yanıt bölünerek yeniden çevrildi')
})

test('Altyazi: Türkçe hiç yoksa İngilizcenin makine çevirisi (zamanlar aynı), ayar kapalıysa yok', async t => {
  const ref = yapayReferans(8, 60)
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    const b = `http://127.0.0.1:${srv.address().port}`
    if (u.pathname.startsWith('/subtitles/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ subtitles: [{ lang: 'eng', m: 'h', url: b + '/f/en.srt' }, { lang: 'fre', url: b + '/f/fr.srt' }] }))
    }
    if (u.pathname === '/f/en.srt') { res.writeHead(200); return res.end(srtYaz(ref)) }
    if (u.pathname === '/ceviri' && req.method === 'POST') {
      let body = ''
      req.on('data', c => { body += c }).on('end', () => {
        const q = new URLSearchParams(body).get('q')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify([[[q.split('\n').map(x => 'çeviri ' + x).join('\n'), q]]]))
      })
      return
    }
    res.writeHead(404).end()
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  t.after(() => srv.close())
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'altyazi-mt-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const port = srv.address().port
  const ayar = { subSync: true }
  const a = new Altyazi({ cfg: { dataDir, base: 'http://127.0.0.1:1', openSubtitlesUrl: `http://127.0.0.1:${port}`, trAltyaziEklentileri: [], ceviriUrl: `http://127.0.0.1:${port}/ceviri` }, manager: null, settings: { genel: () => ayar } })
  const l = await a.liste('movie', 'tt777', 'videoHash=0123456789abcdef&videoSize=99&filename=Film.mkv')
  assert.equal(l.subtitles.length, 1)
  assert.match(l.subtitles[0].label, /makine çevirisi/)
  assert.deepEqual(a.tercihler('tt777'), [l.subtitles[0].url], 'otomatik seçim için listede')
  const tok = l.subtitles[0].url.match(/([a-f0-9]{16})\.srt$/)[1]
  const cikti = ayristir(metneCevir(fs.readFileSync(await a.uret(tok))))
  assert.equal(cikti.length, ref.length)
  assert.ok(cikti.every((c, i) => c.s === ref[i].s && c.e === ref[i].e), 'zamanlar İngilizceyle aynı')
  assert.ok(cikti.every((c, i) => c.text === 'çeviri ' + ref[i].text.replace(/\n/g, ' <br> ').replace(/\s+/g, ' ').trim() || c.text.startsWith('çeviri ')))
  // internetsiz/yeniden başlatma: diskteki çeviri listelenir
  assert.equal(a.kayitlilar('tt777', null).length, 1)
  ayar.subMt = false
  const b2 = new Altyazi({ cfg: { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'altyazi-mt2-')), base: 'http://127.0.0.1:1', openSubtitlesUrl: `http://127.0.0.1:${port}`, trAltyaziEklentileri: [], ceviriUrl: `http://127.0.0.1:${port}/ceviri` }, manager: null, settings: { genel: () => ayar } })
  assert.equal((await b2.liste('movie', 'tt777', 'videoHash=0123456789abcdef')).subtitles.length, 0)
  fs.rmSync(path.dirname(b2.dir), { recursive: true, force: true })
})

// --- gömülü referans (lib/gomulu.mjs) ---------------------------------------------------------------------------
import { akisSec, paketAraliklari } from '../lib/gomulu.mjs'

test('gömülü: İngilizce tam metin altyazı seçilir; forced/commentary/SDH geride, Türkçe metinler ayrıca', () => {
  const st = (index, codec_name, language, title = '', extra = {}) => ({ index, codec_type: 'subtitle', codec_name, tags: { language, title, ...extra.tags }, disposition: { forced: extra.forced ? 1 : 0 } })
  const r = akisSec([
    { index: 0, codec_type: 'video', codec_name: 'hevc' },
    st(2, 'subrip', 'eng', 'Forced', { forced: true }),
    st(3, 'subrip', 'eng', 'SDH'),
    st(4, 'subrip', 'eng', 'British'),
    st(5, 'hdmv_pgs_subtitle', 'eng', 'Full'),
    st(6, 'subrip', 'tur', ''),
    st(7, 'subrip', 'eng', 'Commentary'),
    st(8, 'subrip', 'fre', '')
  ])
  assert.equal(r.metin.index, 4)
  assert.equal(r.resim.index, 5)
  assert.deepEqual(r.tr.map(t => t.index), [6])
  const yalnizResim = akisSec([st(1, 'hdmv_pgs_subtitle', 'spa'), st(2, 'hdmv_pgs_subtitle', 'eng')])
  assert.equal(yalnizResim.metin, null)
  assert.equal(yalnizResim.resim.index, 2)
  assert.equal(akisSec([]).metin, null)
})

test('gömülü: PGS paketlerinden gösterim aralıkları (küçük paket = ekranı temizle)', () => {
  const c = paketAraliklari([
    { pts: 43.044, sure: null, boyut: 1946 }, { pts: 46.047, sure: null, boyut: 30 },
    { pts: 71.781, sure: null, boyut: 18844 }, { pts: 75.66, sure: null, boyut: 30 },
    { pts: 80, sure: null, boyut: 5000 }, { pts: 81.5, sure: null, boyut: 6000 },
    { pts: 200, sure: 2.5, boyut: 900 }
  ])
  assert.deepEqual(c.map(x => [x.s, x.e]), [[43044, 46047], [71781, 75660], [80000, 81500], [81500, 91500], [200000, 202500]])
})

// --- sesten senkron (lib/ses.mjs) -----------------------------------------------------------------------------
import { sesSec, vadCoz } from '../lib/ses.mjs'

test('ses: özgün ses izi seçimi (dublaj/yorum geride, "original" ve özgün dil önde) ve VAD çıktısı', () => {
  const a = (index, language, title = '', def = 0) => ({ index, codec_type: 'audio', tags: { language, title }, disposition: { default: def } })
  assert.equal(sesSec([a(1, 'eng', 'English Dub / 5.1', 1), a(2, 'eng', 'Commentary by X'), a(4, 'fre', '5.1 Surround Mix')]).index, 4)
  assert.equal(sesSec([a(1, 'rus', 'AC3 5.1 (Дубляж - R5)', 1), a(3, 'rus', 'DTS (Профессиональный, двухголосый)'), a(5, 'eng', 'DTS 5.1 (Оригинал - BluRay)')]).index, 5)
  assert.equal(sesSec([a(1, 'eng', '', 1), a(2, 'kor', '')], 'kor').index, 2)
  assert.equal(sesSec([a(1, 'und'), a(2, 'und', '', 1)]).index, 2)
  assert.equal(sesSec([{ index: 0, codec_type: 'video' }]), null)
  const c = vadCoz('Detected 2 speech segments:\nSpeech segment 0: start = 5165.00, end = 5785.00\nSpeech segment 1: start = 5808.50, end = 6035.00\n')
  assert.deepEqual(c.map(x => [x.s, x.e]), [[51650, 57850], [58085, 60350]])
})
