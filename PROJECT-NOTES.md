# Tele2Drive — English rebuild notes

Personal fork of [XerifeTech-code/xerife-teledisco](https://github.com/XerifeTech-code/xerife-teledisco)
v0.10.0: translated to English, renamed to **Tele2Drive**, new theme/layout/icon, no YouTube links,
and a built-in form for using your own Telegram app key.

Upstream is kept as the `upstream` remote (branch `upstream/main`) so updates can be rebased in.

## Build

Requires Node 20+ and Windows. On this machine the caches must live off the system drive (C: is
nearly full):

```bash
export npm_config_cache="E:/Hermes/data/cache/npm"
export ELECTRON_CACHE="E:/Hermes/data/cache/electron"
export electron_config_cache="E:/Hermes/data/cache/electron"
export ELECTRON_BUILDER_CACHE="E:/Hermes/data/cache/electron-builder"
npm install
node node_modules/electron/install.js   # if the electron binary is missing
npm test
npx electron-builder --win nsis portable
```

Two variants are built from the same tree. Only one thing differs: whether the Telegram app key
(`src/chave-api.dat`) is bundled.

| | Personal | Public |
|---|---|---|
| command | `npm run dist:personal` | `npm run dist:public` |
| config | `package.json` → `build` | `build/public.config.js` |
| output | `dist/` | `dist-public/` |
| app key | embedded, works out of the box | **not** embedded, user pastes their own in Options |
| productName | Tele2Drive | Tele2Drive Public |
| appId | com.dimzfrantic.tele2drive | com.dimzfrantic.tele2drive.public |
| artifacts | `Tele2Drive-0.10.0-setup.exe` / `-portable.exe` | `Tele2Drive-Public-0.10.0-setup.exe` / `-portable.exe` |

`npm run dist` builds both. Different productName/appId means both can be installed side by side
(separate folders, shortcuts and uninstall entries).

Artifacts:
- `dist/Tele2Drive-0.10.0-setup.exe` — NSIS installer, also installs WinFsp
- `dist/Tele2Drive-0.10.0-portable.exe`
- `dist-public/Tele2Drive-Public-0.10.0-setup.exe`
- `dist-public/Tele2Drive-Public-0.10.0-portable.exe`

Helpers:
- `npm run clean` — removes electron-builder/NSIS staging left in `%TEMP%` (`ns*.tmp`, `t-XXXXXX`);
  `npm run clean -- --all` also removes `dist\win-unpacked`. It is chained at the end of
  `npm run dist`, and skips locked entries (a portable copy running from `%TEMP%` locks its own).
- `node build/verify-asar.js [--public]` — checks a packaged bundle: English UI, categories, and
  that the key is present (personal) or absent (public)
- `node build/check-wiring.js` — every element id used by the renderer exists in the HTML
- `python3 build/gerar-icone-tele2drive.py` — regenerates `assets/icon.png` and `assets/icon.ico`

## App key (Telegram api_id / api_hash)

`src/chave-api.dat` is gitignored and is not in upstream. It is written from `.apikey.txt`
(two lines: api_id, api_hash) with `node build/definir-chave.js <api_id> <api_hash>`.

Two ways to supply a key at runtime:
1. Built-in key: `src/chave-api.dat`, baked into the build (what this build uses).
2. User key: Options → *Telegram app key* → *Use my own api_id and api_hash*. The public build has
   no built-in key, so it starts on this path and the form opens by itself. Stored in
   `config.json` with `apiHash` encrypted by Windows DPAPI; the hash is never shown again after
   saving. Changing the key signs the user out, because the session belongs to the old api_id.

`engine._api()` prefers the user key and falls back to the built-in one.

## What changed vs upstream

- **English everywhere**: UI, log lines, error messages, installer `DetailPrint`, build metadata.
- **Rename**: `productName`/`shortcutName` Tele2Drive, `appId` `com.dimzfrantic.tele2drive`,
  portable data folder `Tele2Drive-dados`, cache folder `Tele2Drive-cache`, drive label and WebDAV
  root name `Tele2Drive`, `deviceModel` shown in Telegram → Tele2Drive.
- **Theme + layout**: Telegram-blue palette (`#2aabee` family) and a top navigation bar instead of
  the left sidebar. Footer carries the credit.
- **Icon**: generated from `build/gerar-icone-tele2drive.py` (drive body + upload badge, 16–256 px ICO).
- **No YouTube**: the footer links, the `abrirLink` IPC channel and the "open YouTube when the
  window is closed" behaviour are all gone.
- **App key form**: see above.
- **Category folders**: `Fotos→Photos`, `Vídeos→Videos`, `Músicas→Music`, `Documentos→Documents`,
  `Programas→Programs`, `Compactados→Archives`, `Outros→Other`, plus an idempotent index-only
  migration (`migrarCategorias`) that runs at startup.
- **Phone login** no longer assumes Brazil: the old code injected `+55` and validated DDD lengths.
- Tests updated for the new strings, plus a migration/idempotency test.

## Intentionally NOT changed

- `CHANNEL_TITLE` is now `Tele2Drive` (the channel is created with this name at first login), but
  `CHANNEL_MARK = '#teledisco-v1'` stays: it is the marker used to find the channel again. Changing
  it makes the app create a second channel and ignore the existing one.
- `app: 'xerife-teledisco'` inside the index JSON stays as-is: nothing reads it, and keeping it
  keeps the index format identical to upstream.
- The XOR key in `src/chave-api.js` stays as-is (it obfuscates the embedded key file).
- "Based on Xerife TeleDisco" credit stays in the footer, per LICENCA.txt.

## Publishing

`publish.ps1` replaces the upstream `publicar-github.ps1` (removed: it pushed to a repo named
`xerife-teledisco`, committed as "Xerife Tech" and published Xerife-branded release notes).

```powershell
.\publish.ps1                      # create/refresh the repo (private by default), push source
.\publish.ps1 -Visibility public
.\publish.ps1 -Release             # also upload the PUBLIC build to a v<version> release
```

It refuses to continue when a sensitive file is tracked (`chave-api.dat`, `.apikey.txt`, `dados/`,
`config.json`, `registro.log`, `dist/`, `dist-public/`), and `-Release` only uploads artifacts from
`dist-public/` — the personal build in `dist/` carries the embedded app key and must never be
published.

Live repo: <https://github.com/dimzfrantic/Tele2Drive> (public). Releases use the fixed asset names
`Tele2Drive-Public-Setup.exe` / `Tele2Drive-Public-Portable.exe`, so
`releases/latest/download/<name>` always resolves to the newest version.

Docs are English-only now: `README.md` is the Tele2Drive README, `LICENSE` is the English version
of the terms, `LICENCA.txt` is the original Portuguese text (authoritative). The Portuguese
`LEIA-ME.md` and the upstream screenshots in `docs/imagens/` were removed — they showed the old
Portuguese sidebar UI.

## Update notice

`src/atualizacao.js` asks `api.github.com/repos/dimzfrantic/Tele2Drive/releases/latest` whether a
newer release exists and the renderer shows a banner with a link to it. At most once a day
(`config.atualizacao.checadoEm`); a failed attempt still counts as an attempt, so an offline or
rate-limited machine does not hammer the API. "Skip this version" stores `config.atualizacaoIgnorada`
and the banner stays away until something newer appears.

It is deliberately **not** `electron-updater`:

- the portable build has no install location, so it cannot update itself — a real auto-updater
  would silently only ever work for the installer build;
- the NSIS target here is `oneClick: false` + `allowToChangeInstallationDirectory: true`, which
  electron-updater supports worst;
- with no code-signing certificate an interrupted self-update is worse than no self-update: the
  user is left with a half-written install and there is no telemetry to notice it.

Consequences worth remembering: nothing downloads automatically, so a release only reaches people
who click the banner. And a build from before this feature has no check at all — 0.10.0 users will
never see a banner, they have to download once by hand.

`abrirAtualizacao` refuses any URL that is not `https://github.com/<REPO>/releases/...`.

Tests: `test/test-atualizacao.js` (comparison, cache interval, skip logic, fetch contract — offline)
and `build/verify-update-banner.js` (real renderer in a hidden Electron window: banner hidden/shown,
download click, skip click).

## Known limitations

- WinFsp must be installed for the drive to accept files over 50 MB. The installer bundles
  `vendor/winfsp.msi`; in dev mode the app offers an "Install WinFsp" button. Without it the app
  falls back to `net use`, which needs an interactive credential prompt.
- `test/test-drive.js` needs WinFsp installed; the other five suites run offline.
- No code-signing certificate: SmartScreen warns only for files that carry a Mark-of-the-Web, so a
  locally built installer shows no warning — one copied from the internet will.
- Vendor binaries (`vendor/rclone.exe` 1.76.0, `vendor/winfsp.msi` 2.2.26323) are gitignored and
  must be downloaded again on a fresh clone.
- The embedded key stays extractable from the .exe (XOR obfuscation). If this build is ever shared,
  build a variant without `src/chave-api.dat` so each user must enter their own key.

## 1.0.0 — out of beta: data-safety fixes

Every fix has a regression test in `test/test-seguranca.js` (part of `npm test`).

- **index-store**: `copy` onto itself / into itself / over a parent and `move` over a parent of the
  source used to delete the source first (then crash). Now refused with EINVAL. `copy` also requires
  the destination folder to exist. `saveNow` fsyncs before the rename, keeps `indice.json.bak`, and
  retries the rename on EPERM/EBUSY; `load` falls back to the `.bak` (`loadedFrom`).
- **Merge**: the base is ignored when the local index is older than it (`local.rev < base.rev`), so
  a restored/empty local index can no longer read as "everything was deleted here". After a merge
  no messages are deleted any more (the computer that deleted a file already deleted its messages).
- **Startup with no local index**: if the index on Telegram cannot be read, sign-in fails and
  retries instead of carrying on with an empty index that the next backup would publish.
- **Channel lookup**: a network error while checking the saved channel no longer leads to searching
  for / creating another channel. The search finds the marked channel even if the user renamed it.
  If the channel id really changes, the old local index is archived as `indice-<id>.json`.
- **Index backups**: the last 5 backups stay in the channel (`config.backupsIndice`) instead of 1.
  `findLatestIndex` also checks the pinned message and the known id, and validates the JSON.
- **"Deleted on Telegram" checks** (main channel, folder channels, failed reads): refuse when more
  than 20 items and more than half look missing (`pareceErroEmMassa`); never delete the surviving
  parts of a split file; a failed read is double-checked before the index entry is removed.
- **Reads**: every chunk is length-checked against the index (except imported photos, whose size
  is approximate) and the response is destroyed if Telegram returned short — no silent truncation.
- **Uploads**: a chunked upload that ends without `req.complete` is discarded.
- **Read cache**: keys include the main channel id; logout clears the cache and the `.bak`.
- **Folder import**: English split-file captions `(part i/n)` were not recognised (regex only had
  Portuguese `parte`), so pieces from another PC were imported as junk files.
- WebDAV token compared with `timingSafeEqual`; MKCOL under a file returns 409.

- **Sealed index**: when the account has an encryption key vault and this PC has the password, the
  index backup is sealed (AES-256-GCM with the master key, gzip inside, AAD = vault id) and saved as
  `tele2drive-indice.selado.json`. Only the vault and the rev number stay readable. The different
  file name keeps pre-1.0 builds from reading the envelope as an empty index. On the first sealed
  backup the older plain backups are deleted (they still show names). A PC without the password
  sees the index as locked: nothing is mounted (when there is no local index) and backups pause
  until the password is entered, then the waiting index is loaded/merged (`_aposDesbloquear`).
- Merge also drops the base when the *remote* index is older than it (e.g. an old build on another
  PC that saved a fresh empty index).
- `test-icones` and `test-drive` skip themselves outside Windows, so `npm test` runs end to end.

Update every PC to 1.0.0: a pre-1.0 build cannot read the sealed index, so it keeps working from
its own local copy and its backups are plain until a 1.0 PC merges and seals them again.
