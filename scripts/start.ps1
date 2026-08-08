[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

function Fail([string]$Message) { Write-Error $Message; exit 1 }
function Require-Command([string]$Name) { if ($null -eq (Get-Command $Name -ErrorAction SilentlyContinue)) { Fail "$Name was not found in PATH." } }

Require-Command "node"
Require-Command "opencode"
if ([string]::IsNullOrWhiteSpace($env:TOOLSTATION_PASSWORD)) { Fail "Set TOOLSTATION_PASSWORD before starting." }

$nodeVersion = (& node --version).Trim().TrimStart("v")
if ([version]$nodeVersion -lt [version]"24.18.1") { Fail "Node.js >= 24.18.1 is required; found $nodeVersion." }
$opencodeVersion = (& opencode --version 2>$null | Select-Object -First 1)
if ($opencodeVersion -notmatch "1\.18\.14") { Write-Warning "Expected opencode 1.18.14; found $opencodeVersion." }

if (-not (Test-Path -LiteralPath (Join-Path $root "config.json"))) { Write-Warning "config.json is missing. Identity scanning will have an empty blacklist." }
$data = Join-Path $root "data"
New-Item -ItemType Directory -Path $data -Force | Out-Null
$probe = Join-Path $data ".write-test-$PID"
Set-Content -LiteralPath $probe -Value "ok" -Encoding UTF8
Remove-Item -LiteralPath $probe -Force

$word = $null
try { $word = New-Object -ComObject Word.Application; $word.Quit() } catch { Write-Warning "Microsoft Word COM is unavailable; docx layout and PDF export will be unavailable." }

foreach ($port in @(4096, 5178)) {
  if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { Fail "Port $port is already in use." }
}

$opencode = Start-Process -FilePath "opencode" -ArgumentList @("serve", "--hostname", "127.0.0.1", "--port", "4096") -PassThru -WindowStyle Hidden
try {
  $ready = $false
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 500
    try { Invoke-RestMethod -Uri "http://127.0.0.1:4096/global/health" -TimeoutSec 2 | Out-Null; $ready = $true; break } catch { }
  }
  if (-not $ready) { Fail "opencode did not become healthy on 127.0.0.1:4096." }
  $env:OPENCODE_SERVER_URL = "http://127.0.0.1:4096"
  Write-Host "Tool station: http://127.0.0.1:5178"
  Write-Host "LAN clients: http://<A-machine-ip>:5178"
  Write-Host "Password is set in the environment and is not printed. Press Ctrl+C to stop."
  & node "src/server.ts"
}
finally {
  if ($null -ne $opencode -and -not $opencode.HasExited) { Stop-Process -Id $opencode.Id -Force -ErrorAction SilentlyContinue }
}
