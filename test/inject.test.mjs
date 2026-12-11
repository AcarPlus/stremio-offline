// inject.js'in saf kısmı (tarayıcısız): sınıf eşleme, adres çözümleme, rozet, oynatıcı adresi, ileti denetimi.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const API = 'http://127.0.0.1:11480'
const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'inject.js'), 'utf8').replaceAll('__API__', API)
const ctx = { URLSearchParams, TextEncoder, Response, Blob, CompressionStream, DecompressionStream, btoa, atob }
ctx.globalThis = ctx
vm.runInNewContext(src, ctx)
const saf = ctx.__offlineIndirSaf

test('inject: sınıf kökü rastgele ekten bağımsız eşleşir', () => {
  assert.ok(saf.classHas('action-buttons-container-XbKVa', 'action-buttons-container'))
  assert.ok(saf.classHas('foo meta-info-container-ub8AH bar', 'meta-info-container'))
  assert.ok(saf.classHas('seasons-bar-Ma8vp seasons-bar-container-nOZjG', 'seasons-bar'))
  assert.ok(saf.classHas('description-container-_VXZt', 'description-container'))
  assert.ok(!saf.classHas('meta-preview-container-o22hc', 'meta-preview'))
  assert.ok(!saf.classHas('meta-item-link-veMqr', 'meta-item'))
  assert.ok(!saf.classHas('', 'x'))
  assert.ok(!saf.classHas(null, 'x'))
})

test('inject: Stremio adresleri çözülür', () => {
  assert.deepEqual({ ...saf.parseRoute('#/detail/movie/tt1727587/tt1727587') }, { name: 'detail', type: 'movie', id: 'tt1727587', videoId: 'tt1727587', season: null })
  assert.equal(saf.parseRoute('#/detail/series/tt0903747/tt0903747%3A2%3A3').season, 2)
  assert.equal(saf.parseRoute('#/detail/series/tt0903747?season=4').season, 4)
  assert.equal(saf.parseRoute('#/detail/series/tt0903747').season, null)
  assert.equal(saf.parseRoute('#/').name, 'board')
  assert.equal(saf.parseRoute('').name, 'board')
  assert.equal(saf.parseRoute('#/player/abc/x').name, 'player')
  assert.equal(saf.parseRoute('#/library').name, 'library')
  assert.equal(saf.parseRoute('#/detail/channel/abc').name, 'detail-diger') // film/dizi değil: düğme eklenmez
})

test('inject: sezon metni', () => {
  assert.equal(saf.seasonFromText('Sezon 3'), 3)
  assert.equal(saf.seasonFromText('Season 12'), 12)
  assert.equal(saf.seasonFromText('Özel'), 0)
  assert.equal(saf.seasonFromText('Önceki'), null)
})

test('inject: gömülü İndirme Merkezi adresi', () => {
  assert.equal(saf.embedUrl(API, { type: 'movie', id: 'tt1727587' }), API + '/?embed=1#/surum/movie/tt1727587')
  assert.equal(saf.embedUrl(API, { type: 'series', id: 'tt0903747', season: 2 }), API + '/?embed=1#/sezon/tt0903747/2')
  assert.equal(saf.embedUrl(API, { type: 'series', id: 'tt0903747', season: 0 }), API + '/?embed=1#/sezon/tt0903747/0')
  assert.equal(saf.embedUrl(API, { type: 'series', id: 'tt0903747', season: null }), API + '/?embed=1#/dizi/tt0903747')
})

test('inject: kütüphane özeti ve rozet', () => {
  const play = API + '/play/movie/tt1727587/' + 'a'.repeat(40) + '/5'
  const idx = saf.offlineIndex([
    { state: 'completed', type: 'movie', imdbId: 'tt1727587', displayName: 'Sintel', files: [
      { idx: 1, name: 'extra.mkv', selected: true, complete: true, length: 10, videoId: 'tt1727587:extra', playUrl: 'x' },
      { idx: 5, name: 'Sintel.mp4', selected: true, complete: true, length: 5, videoId: 'tt1727587', playUrl: play },
      { idx: 6, name: 'sec.mkv', selected: false, complete: false, length: 99 }] },
    { state: 'downloading', type: 'series', imdbId: 'tt0903747', files: [
      { idx: 0, selected: true, complete: true, length: 100, doneBytes: 100, videoId: 'tt0903747:1:1', playUrl: 'p1' },
      { idx: 1, selected: true, complete: false, length: 100, doneBytes: 25, videoId: 'tt0903747:1:2' },
      { idx: 2, selected: true, complete: false, length: 100, doneBytes: 50, videoId: 'tt0903747:1:3' }] },
    { state: 'resolving', type: 'movie', imdbId: 'tt0000001', files: [] },
    { state: 'paused', type: 'movie', imdbId: 'tt0000002', files: [{ idx: 0, selected: true, complete: false, length: 10, doneBytes: 5, videoId: 'tt0000002' }] }
  ])
  const m = idx.get('tt1727587')
  assert.equal(m.done, 2)
  assert.equal(m.play.playUrl, play, 'filmin kendi kimliğine eşlenen dosya tercih edilir')
  assert.equal(m.play.fileName, 'Sintel.mp4')
  assert.deepEqual({ ...saf.badgeInfo(m) }, { kind: 'done', text: '✓ Offline' })
  const s = idx.get('tt0903747')
  assert.equal(s.done, 1)
  assert.equal(s.active, 2)
  assert.equal(saf.badgeInfo(s).text, '✓ 1 bölüm offline')
  assert.deepEqual({ ...saf.badgeInfo({ type: 'series', done: 0, active: 2, doneBytes: 75, sizeBytes: 200 }) }, { kind: 'active', text: '⬇ İniyor %37' })
  assert.equal(saf.badgeInfo(idx.get('tt0000001')).kind, 'active')
  assert.equal(saf.badgeInfo(idx.get('tt0000002')), null, 'duraklatılmış ve bitmemiş: rozet yok')
  assert.equal(saf.badgeInfo(undefined), null)
})

test('inject: oynatıcı adresi Stremio biçiminde ve akış geri çözülür', async () => {
  const d = { playUrl: API + '/play/movie/tt1727587/' + 'a'.repeat(40) + '/5', fileName: 'Sintel.mkv', type: 'movie', imdbId: 'tt1727587', videoId: 'tt1727587', title: 'Sintel' }
  const stream = saf.streamFor(d)
  assert.equal(stream.url, d.playUrl)
  assert.equal(stream.behaviorHints.notWebReady, true)
  assert.equal(stream.behaviorHints.filename, 'Sintel.mkv')
  const enc = await saf.encodeStream(stream)
  assert.equal(atob(enc).charCodeAt(0), 0x78, 'zlib başlığı (78 xx), Stremio\'nunkiyle aynı biçim')
  const hash = saf.playerHash(enc, API, d)
  const p = hash.split('/')
  assert.equal(p[1], 'player')
  assert.equal(decodeURIComponent(p[3]), API + '/manifest.json')
  assert.equal(decodeURIComponent(p[4]), API + '/manifest.json')
  assert.deepEqual(p.slice(5), ['movie', 'tt1727587', 'tt1727587'])
  assert.equal(JSON.stringify(await saf.decodeStream(p[2])), JSON.stringify(stream))

  const ep = saf.playerHash(enc, API, { type: null, imdbId: 'tt0903747', videoId: 'tt0903747:1:2' })
  assert.deepEqual(ep.split('/').slice(5).map(decodeURIComponent), ['series', 'tt0903747', 'tt0903747:1:2'])
  assert.equal(saf.playerHash(enc, API, { videoId: null }), '#/player/' + encodeURIComponent(enc))
})

test('inject: yalnızca servisten gelen ve geçerli iletiler kabul edilir', () => {
  const item = { playUrl: API + '/play/movie/tt1/' + 'a'.repeat(40) + '/0' }
  assert.ok(saf.isHostMessage({ source: 'offline-indir', type: 'kapat' }, API, API))
  assert.ok(saf.isHostMessage({ source: 'offline-indir', type: 'oynat', item }, API, API))
  assert.ok(!saf.isHostMessage({ source: 'offline-indir', type: 'kapat' }, 'https://kotu.example', API))
  assert.ok(!saf.isHostMessage({ source: 'baska', type: 'kapat' }, API, API))
  assert.ok(!saf.isHostMessage({ source: 'offline-indir', type: 'oynat', item: { playUrl: 'https://kotu.example/x' } }, API, API))
  assert.ok(!saf.isHostMessage({ source: 'offline-indir', type: 'sil' }, API, API))
  assert.ok(!saf.isHostMessage('kapat', API, API))
})

test('inject: İndirilenler adresi ve film sayfası düğme durumu (D2)', () => {
  assert.equal(saf.embedUrl(API, { name: 'indirilenler' }), API + '/?embed=1#/indirilenler')
  const none = saf.downloadButton(undefined, 'movie')
  assert.equal(none.state, 'none')
  assert.equal(none.text, '⬇ İndir')
  const act = saf.downloadButton({ type: 'movie', done: 0, active: 1, doneBytes: 25, sizeBytes: 100 }, 'movie')
  assert.equal(act.state, 'active')
  assert.equal(act.text, '⬇ İniyor %25')
  // E7: duraklatılmış / yarım kalmış film "İndir" yazmaz
  const par = saf.downloadButton({ type: 'movie', done: 0, active: 0, partial: 1 }, 'movie')
  assert.equal(par.state, 'partial')
  assert.equal(par.text, '⏸ Yarım kaldı')
  const idx2 = saf.offlineIndex([{ state: 'paused', type: 'movie', imdbId: 'tt1727587', files: [{ idx: 0, selected: true, complete: false, length: 100, doneBytes: 40, videoId: 'tt1727587' }] },
    { state: 'error', type: 'movie', imdbId: 'tt0000002', files: [] }])
  assert.equal(saf.downloadButton(idx2.get('tt1727587'), 'movie').state, 'partial')
  assert.equal(saf.downloadButton(idx2.get('tt0000002'), 'movie').state, 'partial')
  assert.equal(saf.badgeInfo(idx2.get('tt1727587')), null, 'poster rozeti değişmez')
  const done = saf.downloadButton({ type: 'movie', done: 1, active: 0 }, 'movie')
  assert.equal(done.state, 'done')
  assert.equal(done.text, '✓ İndirildi')
  // dizi sayfasında metin ve durum değişmez
  assert.equal(saf.downloadButton({ type: 'series', done: 3, active: 0 }, 'series').text, '⬇ Sezonu indir')
  assert.equal(saf.downloadButton({ type: 'series', done: 3, active: 0 }, 'series').state, 'none')
})

test('inject: servis betiği sürüm damgası alır (yeniden başlayan servis eski kopyayı değiştirir)', async () => {
  const { buildSource } = await import('../lib/inject.mjs')
  const a = buildSource('const API = "__API__"; const S = "__SURUM__"', 'http://127.0.0.1:1')
  const b = buildSource('const API = "__API__"; const S = "__SURUM__" // değişti', 'http://127.0.0.1:1')
  assert.match(a, /http:\/\/127\.0\.0\.1:1/)
  assert.ok(!a.includes('__SURUM__') && !a.includes('__API__'))
  assert.notEqual(a.match(/S = "(\w+)"/)[1], b.match(/S = "(\w+)"/)[1], 'içerik değişince sürüm değişir')
  assert.equal(a, buildSource('const API = "__API__"; const S = "__SURUM__"', 'http://127.0.0.1:1'), 'aynı içerik aynı sürüm')
  const real = buildSource(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'inject.js'), 'utf8'), API)
  assert.match(real, /const SURUM = '[0-9a-f]{10}'/)
  new vm.Script(real) // sözdizimi geçerli
})

test('oynatıcı: altyazı izleri, özgün ses + TR senkron yaması, kullanıcı seçimine saygı', () => {
  const izler = saf.altyaziIzleri([
    { request: {}, content: { type: 'Ready', content: [{ id: 'os_1', url: 'https://os/x.srt', lang: 'tur' }] } },
    { id: 'off_a', url: 'http://127.0.0.1:11480/altyazi/aaaaaaaaaaaaaaaa.srt', lang: 'tur' },
    { id: 'off_b', url: 'http://127.0.0.1:11480/altyazi/bbbbbbbbbbbbbbbb.srt', lang: 'tur' }
  ])
  assert.equal(izler.map(x => x.id).join(','), 'os_1,off_a,off_b')
  const tercih = { otomatik: true, sesDili: 'kor', altyazilar: ['http://127.0.0.1:11480/altyazi/bbbbbbbbbbbbbbbb.srt', 'http://127.0.0.1:11480/altyazi/aaaaaaaaaaaaaaaa.srt'] }
  const r = saf.oynatmaYamasi(null, tercih, izler)
  assert.equal(JSON.stringify(r.yama), JSON.stringify({ audioTrack: { id: 'offline-ozgun', language: 'kor' }, subtitleTrack: { id: 'off_b', embedded: false, language: 'tur' }, subtitlesEnabled: true }))
  // kayıtlı ses seçimine dokunulmaz; önceki oynatmadan kalan başka altyazı ya da kapalı altyazı TR senkronla ezilir
  const tr = JSON.stringify({ subtitleTrack: { id: 'off_b', embedded: false, language: 'tur' }, subtitlesEnabled: true })
  assert.equal(JSON.stringify(saf.oynatmaYamasi({ audioTrack: { id: 'EMBEDDED_0' }, subtitleTrack: { id: 'os_1' } }, tercih, izler).yama), tr)
  assert.equal(JSON.stringify(saf.oynatmaYamasi({ audioTrack: { id: 'x' }, subtitleTrack: { id: 'off_b' }, subtitlesEnabled: false }, tercih, izler).yama), tr)
  // bizim TR senkronlardan biri zaten seçiliyse (en iyisi olmasa da) dokunulmaz
  const r3 = saf.oynatmaYamasi({ audioTrack: { id: 'x' }, subtitleTrack: { id: 'off_a' }, subtitlesEnabled: true }, tercih, izler)
  assert.equal(r3.yama, null); assert.equal(r3.altyazi, true)
  // önceki oynatmadan kalan elle altyazı gecikmesi sıfırlanır (TR senkron zaten hizalı)
  assert.equal(JSON.stringify(saf.oynatmaYamasi({ audioTrack: { id: 'x' }, subtitleTrack: { id: 'off_a' }, subtitlesEnabled: true, subtitleDelay: 28500 }, tercih, izler).yama), JSON.stringify({ subtitleDelay: 0 }))
  assert.equal(JSON.stringify(JSON.parse(JSON.stringify(saf.oynatmaYamasi({ subtitleTrack: { id: 'EMBEDDED_1' }, subtitleDelay: -500 }, tercih, izler).yama)).subtitleDelay), '0')
  // altyazı henüz yüklenmediyse yalnız ses; ayar kapalıysa hiçbir şey
  const r2 = saf.oynatmaYamasi(null, tercih, [])
  assert.equal(r2.altyazi, false); assert.ok(r2.yama.audioTrack && !r2.yama.subtitleTrack)
  assert.equal(saf.oynatmaYamasi(null, { ...tercih, otomatik: false }, izler).yama, null)
})

test('izlenme kaydı: Stremio kütüphanesinden yalnız izlenme bilgisi olanlar; recent üstüne yazar', () => {
  const lib = { items: { tt1: { type: 'series', state: { watched: 'a:1:x', timesWatched: 0 } }, tt2: { type: 'movie', state: { timesWatched: 0 } }, tt3: { type: 'movie', removed: true, state: { timesWatched: 2 } }, x: { state: { timesWatched: 1 } } } }
  const recent = { items: { tt2: { type: 'movie', state: { timesWatched: 1 } } } }
  assert.equal(JSON.stringify(saf.izlenmeKaydi([lib, recent, null])), JSON.stringify({ tt1: { type: 'series', watched: 'a:1:x', times: 0, flagged: 0 }, tt2: { type: 'movie', watched: null, times: 1, flagged: 0 } }))
})
