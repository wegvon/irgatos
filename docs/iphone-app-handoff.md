# Irgatos iPhone uygulaması — devir notu (3 Aralık 2026)

Bu not, claude.ai'daki Claude oturumunda (session_01R3qD5ChoiHNrPhcw1j9euP, 16 Kasım–3 Aralık)
yapılan işi Claude Code'a devretmek için yazıldı. Ayrıntılı durum ayrıca claude.ai'daki "Irgatos"
projesinde `claude/codync-telefon.md` dokümanında.

## Hedef ve kararlar

- Irgatos için iPhone'a özel bir uygulama. Temel: [leepokai/Codync](https://github.com/leepokai/Codync)
  (Apache 2.0) fork'u, upstream takip edilir. Irgatos değişiklikleri ince ve ayrı tutulur.
  Codync adı, logosu ve Codync Cloud kullanılmaz.
- Mimari ("yol 1"): **Irgatos, Codync uyumlu bir host'tur.** iPhone uygulaması Codync'in telefon
  protokolünü konuşur, Mac'teki Irgatos ona host gibi cevap verir. (Codync host'unu ajan motoru
  yapmak, "yol 2", reddedildi.)
- Relay Cloudflare'da, Turel'in hesabında (Worker + Durable Object).
- Telefon, uzak makinelerdeki (boss) oturumları Mac üzerinden görür.
- Dağıtım: TestFlight. Apple Developer hesabı 2 Aralık'ta açıldı.

## İki repo

| Repo | Yer | Durum |
| --- | --- | --- |
| Irgatos (Mac) | `~/Documents/GitHub/irgatos` | Telefon işi **commit edilmedi**; çalışma ağacında başka oturumların commit edilmemiş değişiklikleri de var, karıştırma. |
| iPhone fork | `~/Documents/GitHub/codync` = github.com/wegvon/codync, dal `irgatos` | `d1ef7faf` push edildi (rebrand). Sonraki eklemeler commit edilmedi. `upstream` remote var. |

## Protokol (Codync, upstream 9f67eb09)

Kaynak: fork'ta `docs/reference/remote-relay.md`.
- El sıkışma: Ed25519 + X25519 geçici anahtar, hello/welcome/reject, ChaCha20-Poly1305 çerçeveler.
- İç RPC `{id,m,b}`; abonelikler `sub` → `ev`/`end`. Olay akışı `rev`; ilk olay
  hello{hostId, rev, usage, catchUp}; hostId değişirse telefon aynasını sıfırlar.
- Eşleme linki `<scheme>://pair?v=3&name&id&sk&bk&code&urls&cloud` (bizde scheme `irgatos`),
  `pair` yöntemi, kapanış 4100.
- Kapanış kodları: 4001, 4003, 4008, 4009, 4011, 4013, 4400, 4410, 1001.
- Relay (§7): `POST /v1/host/register` (Codync-Sig + Codync-Relay-Token başlıkları),
  host soketi `/v1/relay/host?v=1`, imzalı ACL `{v,computerId,ver,devices[{dk,grant:null}],offers[{id,exp}]}`
  → `acl.ok` → `ready`; `open`/`data`/`close`; mailbox `mbox.put`/`item`/`ack`/`delivered`;
  cihaz soketi `/v1/relay/device/:id?v=1&pair=offerId`.

## Mac tarafı (irgatos repo, commit edilmemiş)

- `vendor/codync/`: upstream dosyaları **değiştirilmeden** (`host/src/remote/crypto.rs`,
  `docs/reference/fixtures/remote-relay-vectors.json`, LICENSE, NOTICE) + `FILES`, `UPSTREAM`
  (9f67eb09), `sync.sh`, README.
- `vendor/codync/phone-link/` — crate `irgatos-phone-link` (workspace üyesi, edition 2024):
  identity (+ `sign_request`), devices, pairing (`Codes`, `offers()`, `link()`, `qr_svg`),
  channel (`run(link, transport, source, opened)`; PAIRED'den sonra `acl_changed()`), server
  (`/channel?v=1`), relay (`RelayConfig{url,token,platform,version}`, `RelayStatus`, `run()`;
  çıktılar biased `SelectAll`; durum `relay.json`), files, tests. `PhoneLink` API: open, listen,
  stop, set_relay, relay_status, pairing_link, remove_device, hello_fields. **23 test**; biri
  relay'e karşı uçtan uca, `PHONE_LINK_RELAY` + `PHONE_LINK_RELAY_TOKEN` ile açılır.
- `vendor/codync/relay-worker/`: Codync private-relay'in Cloudflare Worker + SQLite Durable
  Object (hibernation) portu. `src/{index,room,sig,codec,acl}.ts`; `wrangler.toml` (DO `RELAY`,
  sınıf `ComputerRelay`, sqlite migration, `APP_SCHEME=irgatos`); `RELAY_TOKEN` secret.
  `npm test` wrangler dev'e karşı **6 test** (`NO_PROXY=127.0.0.1` gerekir). README'de deploy.
- `src-tauri/src/phone_link.rs`: port 47621; app data dizininde `phone-link/phone-link.json`
  `{enabled, relayUrl}` ve `phone-link-relay.token` (0600). Komutlar: phone_link_status,
  set_enabled, set_relay, pairing, remove_device, hello_fields, reply, emit, listening.
  `lib.rs`'e kayıtlı; `Cargo.toml`'lara bağımlılıklar eklendi.
- `src/features/phone-link/`: model (`codync.ts`, `projection.ts`, `phoneLink.ts` —
  `PhoneLinkServer`, `connectPhoneLink`, `VERSION = "2.47.0"`, `rooms.ts`, `routines.ts`,
  `usage.ts`, `remote.ts`, `errors.ts`), ui (`PhoneLinkSettings.tsx`, `askPhonePairing.ts`).
  **25 test.** `App.tsx`'te `connectPhoneLink(...)`; Ayarlar'da `phone-link` girdisi
  (Settings › Connections › iPhone app: aç/kapa, QR, telefonlar, relay adresi + token).
- Doğrulama (18 Kasım): tsc temiz; vitest (phone-link, settings, web-access, irgats) geçti;
  clippy yeni kodda temiz.

## iPhone fork (codync repo)

Commit edilmiş (`d1ef7faf`): `apps/project.yml` (ad Irgatos, `com.wegvon.irgatos.*`, app group,
keychain group, scheme `irgatos`, `CODYNC_POSTHOG_KEY "off"`, `CODYNC_PUSH_RELAY_URL none`),
Config plist'lerinde Clerk/cloud yok, Info.plist'ler, AppEnvironment/Analytics/SharedStore
Info.plist'ten okur, `Push.swift` relay yoksa kayıt olmaz, `L10n.branded`, ikon, NOTICE,
`IRGATOS.md` (fork farkları tablosu), `tools/irgatos-check.sh` (upstream merge sonrası kontrol).

Commit edilmemiş:
- `tools/irgatos-xcode.sh` + `Irgatos-iPhone.command`: Team ID'yi sorar, `apps/project.yml`'deki
  `DEVELOPMENT_TEAM`'e yazar, `xcodegen generate`, `apps/Codync.xcodeproj`'u açar.
- Ücretsiz Apple ID varyantı (artık gerekmiyor ama duruyor): `apps/irgatos-free.yml`,
  `apps/ios/Resources/iOS-free.entitlements`, `tools/irgatos-free.sh`,
  `Irgatos-iPhone-Ucretsiz.command`, `.gitignore` satırları.
- `IRGATOS.md` güncellemesi.

**Swift kodu henüz hiç derlenmedi.**

## Kurulum scriptleri (Turel çift tıklar)

- `irgatos/Irgatos-Telefon-Kurulum.command` — **henüz çalıştırılmadı** (relay kısmı):
  upstream remote, gh ile varsayılan dal, relay-worker `npm ci` + `wrangler login`/`deploy`,
  rastgele `RELAY_TOKEN` (ekrana basılmaz) → Cloudflare secret + Irgatos'un `phone-link`
  dizinine token ve `{enabled:true, relayUrl}`, en sonda `scripts/update-local-macos.sh`
  (Irgatos'u Cmd+Q ile kapatmayı bekler).
- `codync/Irgatos-iPhone.command` — Xcode projesi (yukarıda).

## Sıradaki adımlar

1. Turel: `Irgatos-Telefon-Kurulum.command`, sonra `Irgatos-iPhone.command` → Xcode'da Apple ID
   ekli, iPhone kabloyla, şema **iOS**, Run. iPhone'da Geliştirici Modu.
2. **İlk Swift derlemesinin hatalarını düzelt** (fork'ta, değişiklikleri ince tut;
   `IRGATOS.md` tablosunu ve `tools/irgatos-check.sh`'ı güncel tut).
3. Aynı Wi-Fi'de eşleme: Irgatos › Settings › Connections › iPhone app › Pair iPhone, QR.
   Sonra relay üzerinden (evden uzak) dene.
4. Fork değişikliklerini commit + push; GitHub'da varsayılan dalı `irgatos` yap (yapılmadıysa).
5. Irgatos tarafını commit et — yalnız telefon dosyalarını (başka oturumların değişiklikleriyle
   karıştırmadan).
6. TestFlight: App Store Connect'te uygulama kaydı, Product › Archive, Distribute › TestFlight.
7. Push: APNs anahtarı + fork'taki `relay/` push Worker'ı kendi Cloudflare hesabına; sonra
   `CODYNC_PUSH_RELAY_URL`.

## Bilinen sınırlar

- Uzak makinelere dosya gönderme ve "bu sohbette hepsine izin" yok.
- Uzak oturumlar proje başına en fazla 8.
- `n-` sohbet kimlikleri yalnız o Irgatos açılışı boyunca geçerli.

## Dikkat

- `cargo fmt` upstream `crypto.rs`'i yeniden biçimlendirir: dosya `#[rustfmt::skip]` ile işaretli
  ve upstream `rustfmt.toml` var; `cargo fmt --all` çalıştırma (ilgisiz dosyaları da bozar).
- wrangler testleri takılırsa: `NO_PROXY=127.0.0.1`, `WRANGLER_SEND_METRICS=false`, süreç grubunu öldür.
- `App.tsx`'e başka oturumlar da yazıyor (ör. `registerMainIrgatAsk`); düzenlemeden önce yeniden oku.
- Token ve gizli değerleri sohbete ya da log'a yazma.
- Mac'teki Irgatos sürümüyle telefonun beklediği sürüm: `phoneLink.ts`'teki `VERSION` ve
  `vendor/codync/UPSTREAM`; upstream merge `minHost`'u yükseltirse ikisini de güncelle.
