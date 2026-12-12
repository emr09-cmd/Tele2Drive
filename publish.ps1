# Publish Tele2Drive to GitHub: source code + README, and optionally the PUBLIC build on the
# Releases page (fixed file names, so releases/latest/download always points at the newest version).
#
# Usage:
#   .\publish.ps1                          # push source, PRIVATE repo, transport auto-detected
#   .\publish.ps1 -Transport ssh           # force SSH (git@github.com), no gh CLI needed
#   .\publish.ps1 -Visibility public       # same, but a public repo (gh transport only)
#   .\publish.ps1 -Release                 # also upload the PUBLIC build to a v<version> release
#
# Transports:
#   gh  - needs "gh auth login". Can create the repo, set topics and upload releases.
#   ssh - needs a key registered on GitHub. Can only PUSH: the repository has to exist already
#         (create it empty on github.com, no README, no .gitignore), and -Release is not possible
#         because GitHub exposes no release API over the git protocol.
#
# Safety rules baked in:
#   * refuses to continue if a sensitive file is tracked by git (app key, login data, logs, builds);
#   * -Release only ever uploads artifacts from dist-public\ (the build WITHOUT the app key).
#     The personal build in dist\ carries the embedded api_id/api_hash and must never be published.
param(
  [string]$Repo = 'Tele2Drive',
  [ValidateSet('private', 'public')][string]$Visibility = 'private',
  [ValidateSet('auto', 'gh', 'ssh')][string]$Transport = 'auto',
  [switch]$Release
)

$ErrorActionPreference = 'Continue'   # native tools write warnings to stderr; PS 5.1 would call that an error
Set-Location $PSScriptRoot

$sensivel = 'chave-api\.dat$|\.apikey\.txt$|(^|/)dados/|config\.json$|registro\.log$|^dist/|^dist-public/'

$pkg    = Get-Content package.json -Raw -Encoding UTF8 | ConvertFrom-Json
$versao = $pkg.version
"Tele2Drive $versao | repo $Repo | visibility $Visibility (only used if the repo must be created) | release: $($Release.IsPresent)"

# --- 1. nothing sensitive may be tracked ------------------------------------------------------
$proibidos = git ls-files | Select-String -Pattern $sensivel
if ($proibidos) { "STOPPED: sensitive file(s) tracked by git:`n$proibidos"; exit 1 }

# --- 2. pick a transport and find out who we are ----------------------------------------------
function Get-NativeOutput([string[]]$cmd) {
  $f = [IO.Path]::GetTempFileName()
  & $cmd[0] $cmd[1..($cmd.Length - 1)] *> $f
  $text = Get-Content $f -Raw
  Remove-Item $f -Force -ErrorAction SilentlyContinue
  return "$text"
}

if ($Transport -eq 'auto') {
  gh auth status 2>$null | Out-Null
  if ($LASTEXITCODE -eq 0) { $Transport = 'gh' }
  elseif ((Get-NativeOutput @('ssh', '-o', 'BatchMode=yes', '-T', 'git@github.com')) -match 'Hi ([^!]+)!') { $Transport = 'ssh' }
  else { 'STOPPED: neither "gh auth login" nor an SSH key registered on GitHub. Do one of them first.'; exit 1 }
}
"Transport: $Transport"

if ($Transport -eq 'gh') {
  gh auth status 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) { 'STOPPED: run "gh auth login" first.'; exit 1 }
  $login = gh api user --jq .login
  $id    = gh api user --jq .id
} else {
  $out = Get-NativeOutput @('ssh', '-o', 'BatchMode=yes', '-T', 'git@github.com')
  if ($out -match 'Hi ([^!]+)!') { $login = $Matches[1] }
  else { "STOPPED: SSH authentication failed:`n$out"; exit 1 }
  $id = $login
}
if (-not $login) { 'STOPPED: could not determine the GitHub account.'; exit 1 }
$full = "$login/$Repo"
"Account: $login  ($full)"

# --- 3. commit whatever is pending ------------------------------------------------------------
if (-not (Test-Path '.git')) { git init -b main | Out-Null }
# keep whatever identity the repo already has; only fill in what is missing
if (-not (git config user.name))  { git config user.name  $login }
if (-not (git config user.email)) { git config user.email "$id+$login@users.noreply.github.com" }
git add -A
$proibidos = git diff --cached --name-only | Select-String -Pattern $sensivel
if ($proibidos) { "STOPPED: sensitive file(s) staged:`n$proibidos"; exit 1 }
git diff --cached --quiet
if ($LASTEXITCODE -ne 0) { git commit -q -m "Tele2Drive $versao" }

# --- 4. point origin at the right URL and push ------------------------------------------------
if ($Transport -eq 'ssh') {
  $url = "git@github.com:$full.git"
  if (git remote | Select-String '^origin$') { git remote set-url origin $url } else { git remote add origin $url }

  # SSH cannot create repositories: check whether it exists (an empty repo answers with no refs)
  $probe = Get-NativeOutput @('git', 'ls-remote', '--heads', $url)
  if ($probe -match 'Repository not found|Could not read from remote') {
    "STOPPED: $full does not exist yet (or the key has no access)."
    "Create it empty at https://github.com/new - name: $Repo, visibility: $Visibility,"
    "no README, no .gitignore, no license - then run this script again."
    exit 2
  }
  git push -u origin main
  if ($LASTEXITCODE -ne 0) { 'STOPPED: git push failed (see the message above).'; exit 1 }
  "PUSHED: https://github.com/$full"
  if ($Release) {
    'NOTE: -Release needs the gh transport (topics/releases are API-only). Nothing was uploaded.'
    '      Run: winget install --id GitHub.cli -e --scope user ; gh auth login ; .\publish.ps1 -Release'
  }
  exit 0
}

if (-not (git remote | Select-String '^origin$')) {
  gh repo view $full --json name 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) {
    gh repo create $full "--$Visibility" --source . --remote origin --description $pkg.description
  } else {
    git remote add origin "https://github.com/$full.git"
  }
}
git push -u origin main
if ($LASTEXITCODE -ne 0) { 'STOPPED: git push failed (see the message above).'; exit 1 }

gh repo edit $full --add-topic telegram --add-topic windows --add-topic cloud-storage `
  --add-topic virtual-drive --add-topic electron --add-topic rclone --add-topic winfsp

# --- 5. optional: publish the PUBLIC build only -----------------------------------------------
if ($Release) {
  $setup    = Get-ChildItem 'dist-public' -Filter 'Tele2Drive-Public-*-setup.exe'    -ErrorAction SilentlyContinue | Select-Object -First 1
  $portable = Get-ChildItem 'dist-public' -Filter 'Tele2Drive-Public-*-portable.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $setup -or -not $portable) { 'STOPPED: dist-public artifacts missing (run npm run dist:public).'; exit 1 }

  # hard guard: never touch dist\ (personal build, embedded app key)
  foreach ($f in @($setup, $portable)) {
    if ($f.FullName -match '\\dist\\') { "STOPPED: $($f.FullName) is the personal build. Refusing."; exit 1 }
  }

  $tmp = Join-Path $env:TEMP 'tele2drive-release'
  New-Item -ItemType Directory -Force $tmp | Out-Null
  $a1 = Join-Path $tmp 'Tele2Drive-Public-Setup.exe'
  $a2 = Join-Path $tmp 'Tele2Drive-Public-Portable.exe'
  Copy-Item $setup.FullName    $a1 -Force
  Copy-Item $portable.FullName $a2 -Force

  $tag   = "v$versao"
  $notas = @"
## Tele2Drive $versao

Turn Telegram into an unlimited drive on Windows: a drive letter in File Explorer, QR-code sign-in,
folders that become private channels, sync and multiple PCs.

This is an unofficial English fork of [Xerife TeleDisco](https://github.com/XerifeTech-code/xerife-teledisco)
by Xerife Tech. All credit for the original program goes to Xerife Tech.

**Downloads:**
- **Tele2Drive-Public-Setup.exe** - installs with a shortcut, starts with Windows and installs WinFsp.
- **Tele2Drive-Public-Portable.exe** - runs without installing; keeps data in ``Tele2Drive-dados`` next to the .exe.

These builds ship **without a Telegram app key**: on first run paste your own ``api_id``/``api_hash``
from [my.telegram.org](https://my.telegram.org) (*API development tools*).

Windows 10 and 11 (64-bit). If Windows shows "Windows protected your PC", click **More info - Run anyway**
(the program has no paid code-signing certificate).
"@
  $nf = Join-Path $tmp 'notas.md'
  [IO.File]::WriteAllText($nf, $notas, (New-Object Text.UTF8Encoding $false))

  gh release view $tag --repo $full 2>$null | Out-Null
  if ($LASTEXITCODE -eq 0) {
    gh release upload $tag $a1 $a2 --repo $full --clobber
    gh release edit $tag --repo $full --notes-file $nf
  } else {
    gh release create $tag $a1 $a2 --repo $full --title "Tele2Drive $versao" --notes-file $nf --latest
  }
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  "RELEASE: https://github.com/$full/releases/tag/$tag"
}

"READY: https://github.com/$full"
