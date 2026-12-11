# Stremio Offline

**Download what you watch in Stremio and play it later, with no internet connection.**

Stremio Offline is a free, open-source companion for **Stremio 5 on Windows**. It adds **Download**, **Download season** and **Downloads** right inside Stremio. Downloaded movies and episodes play in Stremio's own player, even when you're offline: on a plane, a train, or wherever the connection is poor.

🌐 **Website:** https://acarplus.github.io/stremio-offline/

> 🇹🇷 Türkçe kurulum rehberi aşağıda: [Türkçe](#türkçe)
> The user interface is currently in Turkish. English UI is planned.

---

## Features

- **Download button on every movie page.** It opens a version picker: quality, size, seeders, language and source, with sorting and filters. Each row has a *Download* and a *Download + play* option.
- **Download season.** Pick a whole season pack or individual episodes. The episode count and total size are shown before anything starts.
- **Downloads center inside Stremio.** It shows progress, speed, time left and disk usage. You can pause, resume, cancel, delete and mark one download as ★ priority.
- **Offline playback in Stremio's own player.** Downloaded titles get a badge on their poster and an *Offline play* button on their page.
- **Synced Turkish subtitles.** Turkish subtitles are often made for a different release, so they drift. For downloaded titles Stremio Offline uses the subtitles inside your own video file as the timing reference (text subtitles, or the display times of Blu-ray image subtitles), read with Stremio's own ffmpeg; Turkish subtitles already inside the file are offered first. With **Sync from audio** (on by default) the speech in the movie's own audio track is detected (Silero VAD via whisper.cpp, on the CPU, ~30 s per movie in the background; a ~10 MB tool is downloaded once): movies without any subtitles inside are synced to it, and subtitles inside the file are checked against it. With **Speech recognition (Whisper)** (on by default) English-audio movies without subtitles inside are also transcribed word by word (Whisper base.en, ~1-2 min per movie in the background; a ~150 MB model is downloaded once), so a subtitle made for another cut (for example the theatrical version of a director's cut) is moved line by line past the added or removed scenes. Otherwise it uses the English subtitle that matches your exact video file (OpenSubtitles hash match). Each Turkish subtitle is re-timed to the reference: frame-rate differences (23.976 / 24 / 25 fps), a constant delay, and extra or cut scenes. They appear in Stremio's subtitle menu as **TR senkron**. Synced files are kept, so downloaded titles have them offline too.
- **Machine-translated Turkish when none exists.** If a title has no Turkish subtitle anywhere, the English subtitle that matches your file is translated to Turkish (Google Translate) and shown as **TR makine çevirisi**. Its timing is the English one, so it stays in sync.
- **Original audio + synced Turkish by default.** When a movie or episode opens, the audio switches to the original language and the best-aligned **TR senkron** subtitle is turned on. Every time a title starts, the Turkish subtitle is selected again; a subtitle delay left over from an earlier playback is reset to zero. If you change the subtitle while watching, that playback keeps your choice.
- **Sort and series view.** Downloads can be sorted by status, date added, name, size, length, year, IMDb rating or last played. All downloaded episodes of a series show in one block, season by season, and episodes you watched in Stremio are marked **İzlendi**.
- **Preview clip.** Before downloading, grab a short sample of a version to check its picture quality. A bitrate badge helps you spot over-compressed releases.
- **Settings tab:**
  - download queue and per-download speed limits
  - a time window for downloading (for example, only at night)
  - a minimum free-disk-space guard
  - a Windows notification when a download finishes
  - automatic version selection and a Turkish audio/subtitle preference
  - shut down the PC when everything is done
  - delete watched downloads
  - start with Windows
- **Survives Stremio updates.** When Stremio updates itself and rewrites its shortcut, the background service quietly restores the integration within a few seconds.
- **Clean and reversible.** No administrator rights, no registry changes, no firewall prompts, no Windows services. Uninstalling puts everything back the way it was.

## How it works

```
┌──────────── Stremio 5 (Windows) ────────────┐
│  Movie page:  [▶ Play]  [⬇ Download]        │  ← buttons injected into Stremio's UI
│  Sidebar:     Downloads                     │
└───────────────┬─────────────────────────────┘
                │ local only (127.0.0.1)
┌───────────────▼─────────────────────────────┐
│  Stremio Offline service (Node.js, :11480)  │
│   • Stremio addon (manifest, streams)       │
│   • Downloads center + REST API             │
│   • rqbit torrent engine (one process per   │
│     download, for per-download speed limits)│
└─────────────────────────────────────────────┘
```

- **Sources:** stream lists come from the public [Torrentio](https://torrentio.strem.fun) addon, the same results you already see in Stremio.
- **Engine:** [rqbit](https://github.com/ikatkov/rqbit), a fast BitTorrent client written in Rust. Uploading stops once a download finishes.
- **Integration:** Stremio 5's shell is built on WebView2. Stremio Offline starts it with a debugging port that only accepts local connections. Through that port it adds the buttons and the Downloads center to the page. It doesn't patch or modify any Stremio files.
- **Launching Stremio:** the installer rewires your own `Stremio` shortcuts (desktop, Start menu and the pinned taskbar icon) to a small launcher. It backs up the original shortcuts first. You keep opening Stremio exactly as before, from the same icon, and the buttons are there.
- Everything runs on `127.0.0.1`. Nothing is exposed to your network, and no data is sent anywhere. The only outgoing requests are to Torrentio, to the OpenSubtitles Stremio addon and the TurkceAltyazi.org addon (subtitle lists and files; the video's OpenSubtitles hash is sent, like Stremio itself does), to Google Translate (only the English subtitle text, and only for titles with no Turkish subtitle; can be turned off in Settings), and to GitHub, to check for a new version.

## Install

**Requirements:** Windows 10 or 11, and [Stremio 5](https://www.stremio.com/downloads) installed and opened at least once.

1. Download **`StremioOffline-Kurulum.exe`** (*Kurulum* means *Setup*) from the [latest release](https://github.com/AcarPlus/stremio-offline/releases/latest).
2. Run it. It installs into your own user folder, so there's no administrator prompt.
   - If Windows SmartScreen says *"Windows protected your PC"*, click **More info → Run anyway**. The installer isn't code-signed yet.
   - If an older zip version is set up, Setup stops it and moves your download list and settings over.
3. Stremio opens with **Download** buttons and a **Downloads** section.

The installer is self-contained. It includes a portable Node.js and rqbit, so there's nothing else to install. Downloads are saved to `Videos\Stremio-Offline`.

When a new version is out, the Downloads page shows **Update now**. It downloads the new Setup from GitHub, checks its SHA-256 digest and installs it silently.

## Uninstall

Uninstall **Stremio Offline** from *Settings → Apps → Installed apps*. The service stops and your Stremio shortcuts are restored. Your downloaded videos stay in `Videos\Stremio-Offline` until you delete them yourself.

## Known limitations

- **Windows only**, and tested on Stremio 5.0.x. An Android version is planned.
- If Stremio is started some other way than its shortcuts (for example from a `stremio://` link while it's closed), it opens without the buttons. Your downloads are still there. Reopen Stremio from its icon and the launcher offers to restart it with the buttons.
- The integration depends on Stremio's page structure. If a future Stremio release changes it a lot, the buttons may move or disappear until an update. The script detects this and reports it instead of failing silently.
- The UI is Turkish for now.

## Development

```powershell
npm test                      # unit and integration tests (node --test)
node server.mjs               # run the service in the foreground
./paketle.ps1                 # build dist\StremioOffline-Kurulum.exe (needs Inno Setup 6)
```

Design notes and the API reference are in [`docs/`](docs/), mostly in Turkish ([`docs/tasarim.md`](docs/tasarim.md) and [`docs/api.md`](docs/api.md)).

## Disclaimer

Stremio Offline is an independent project. It is not affiliated with or endorsed by Stremio or Torrentio. It hosts no content and doesn't provide any. You're responsible for what you download, and for respecting copyright law in your country.

## License

[MIT](LICENSE). Bundled third-party software: Node.js (MIT) and rqbit (Apache-2.0).

---

## Türkçe

**Stremio'da izlediğin filmleri ve dizileri bilgisayara indir, internet yokken de Stremio'nun içinden izle.**

Stremio Offline, **Windows'ta Stremio 5** için ücretsiz ve açık kaynak bir eklentidir. Stremio'nun içine **İndir** ve **Sezonu indir** düğmeleri ile **İndirilenler** bölümünü ekler.

### Kurulum

1. [Son sürüm](https://github.com/AcarPlus/stremio-offline/releases/latest) sayfasından **`StremioOffline-Kurulum.exe`** dosyasını indir.
2. Çift tıkla. Kendi kullanıcı klasörüne kurulur, yönetici şifresi istemez. *"Windows bilgisayarınızı korudu"* uyarısı çıkarsa **Ek bilgi → Yine de çalıştır** de. Eski zip sürümü kuruluysa kurulum onu kapatır, indirme listeni ve ayarlarını taşır.
3. Stremio açılır. Film sayfasında **İndir** düğmesi, sol menüde **İndirilenler** görünür.

Stremio'yu her zamanki gibi kendi simgesinden aç: masaüstü, Başlat menüsü ya da görev çubuğu. Düğmeler oradan açınca da gelir. Stremio kendini güncelleyince arka plandaki servis birkaç saniye içinde ayarı geri getirir.

İndirilen dosyalar `Videolar\Stremio-Offline` klasörüne kaydedilir.

Yeni sürüm çıkınca İndirilenler sayfasında **Şimdi güncelle** düğmesi görünür. Yeni kurulum programı GitHub'dan indirilir, SHA-256 özetiyle doğrulanır ve sessizce kurulur.

### Kaldırma

*Ayarlar → Uygulamalar → Yüklü uygulamalar* listesinden **Stremio Offline**'ı kaldır. Servis kapanır, Stremio kısayolları eski haline döner. İndirdiğin videolar silinmez.

### Neler yapabilir?

- Sürüm seçici: kalite, boyut, seeder, dil ve kaynak. İndirmeden önce **klip** ile görüntü kalitesine bakabilirsin.
- Sezonun tamamını ya da seçtiğin bölümleri indirebilirsin.
- İndirme Merkezi: duraklat, sürdür, sil, ★ öncelik ver, hız sınırı koy.
- İnmiş içeriğin posterinde rozet olur. Stremio oynatıcısında internetsiz izlersin.
- Ayarlar:
  - indirme kuyruğu
  - saat aralığı (örneğin yalnız gece indir)
  - disk alt sınırı
  - indirme bitince bildirim
  - Türkçe dublaj ve altyazı tercihi
  - hepsi bitince bilgisayarı kapat
  - izlenenleri sil
  - Windows ile başlat
