# Saves your YouTube Music sign-in as the YTM_HEADERS secret in your private data repo.
#
# 1. In Edge/Chrome on music.youtube.com: F12 -> Network -> filter "browse" -> click Library,
#    then right-click a browse request -> Copy -> "Copy as cURL (bash)".
#    (Plain request headers, e.g. from Firefox's Raw view, work too.)
# 2. Run:  pwsh -NoProfile -ExecutionPolicy Bypass -File tools\set-ytm-secret.ps1
#
# The headers are read from the clipboard, checked, sent to GitHub with `gh secret set`, and the
# clipboard is cleared. Nothing is printed or written to disk. Needs the GitHub CLI, signed in.
param(
  [string]$Repo = 'Lonesurvivor112/trackEtcher-db',
  [string]$InputText,     # for testing: use this instead of the clipboard
  [switch]$DryRun         # check and show header names only; don't set the secret
)
$ErrorActionPreference = 'Stop'

function Convert-ToHeaders([string]$text) {
  $text = $text -replace "`r", ''
  if ($text -notmatch '^\s*curl(\.exe)?\s') { return $text }
  # "Copy as cURL (cmd)" escapes with ^ ; undo that first.
  if ($text -match '\^"') { $text = $text -replace '\^(.)', '$1' }
  $lines = New-Object System.Collections.Generic.List[string]
  $q = '\$?(["''])((?:\\.|(?!\1).)*)\1'
  foreach ($m in [regex]::Matches($text, '(?:^|\s)(?:-H|--header)\s+' + $q)) {
    $lines.Add(($m.Groups[2].Value -replace "\\(['""])", '$1'))
  }
  foreach ($m in [regex]::Matches($text, '(?:^|\s)(?:-b|--cookie)\s+' + $q)) {
    $lines.Add('cookie: ' + ($m.Groups[2].Value -replace "\\(['""])", '$1'))
  }
  return ($lines -join "`n")
}

$raw = if ($PSBoundParameters.ContainsKey('InputText')) { $InputText } else { Get-Clipboard -Raw }
if (-not $raw -or -not $raw.Trim()) { Write-Host 'The clipboard is empty. Copy the browse request first.' -ForegroundColor Yellow; exit 1 }

$headers = Convert-ToHeaders $raw
$names = @(($headers -split "`n") | Where-Object { $_ -match '^([A-Za-z0-9-]+):\s' } | ForEach-Object { $Matches[1].ToLower() } | Select-Object -Unique)

$problems = @()
if ($names -notcontains 'cookie') { $problems += 'no cookie header (are you signed in to YouTube Music in that browser?)' }
elseif ($headers -notmatch '__Secure-3PAPISID=') { $problems += 'the cookie has no __Secure-3PAPISID (sign in to YouTube Music, then copy again)' }
if ($names -notcontains 'x-goog-authuser') { $problems += 'no x-goog-authuser header (copy a "browse" request, not another one)' }
if ($problems) {
  Write-Host "That doesn't look like a YouTube Music browse request:" -ForegroundColor Yellow
  $problems | ForEach-Object { Write-Host "  - $_" -ForegroundColor Yellow }
  exit 1
}

Write-Host ("Found {0} headers, including cookie and x-goog-authuser." -f $names.Count) -ForegroundColor Green
if ($DryRun) { Write-Host ('Header names: ' + ($names -join ', ')); exit 0 }

$gh = (Get-Command gh -ErrorAction SilentlyContinue).Source
if (-not $gh) { $gh = Join-Path $env:ProgramFiles 'GitHub CLI\gh.exe' }
if (-not (Test-Path $gh)) { Write-Host 'GitHub CLI not found. Install it: winget install GitHub.cli' -ForegroundColor Yellow; exit 1 }

$headers | & $gh secret set YTM_HEADERS -R $Repo
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if (-not $PSBoundParameters.ContainsKey('InputText')) { Set-Clipboard -Value ' '; Write-Host 'Clipboard cleared.' }
