# Start PavementPINN on this laptop and keep it running (Windows PowerShell).
# Private access: this launcher configures Tailscale Serve at the domain root; use its
# HTTPS MagicDNS name from an authorized device in the same tailnet. Do not enable Funnel.
#   powershell -ExecutionPolicy Bypass -File scripts\start-local.ps1
# Every 30 s the watchdog restarts the AI service (8100) or the app (3100) if one of them stopped.
$ErrorActionPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $root '.data\v5-live'
Set-Location $root
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'Node.js is required. Install Node.js 20+ and rerun this launcher.' }
if (-not (Test-Path (Join-Path $root 'node_modules'))) {
  Write-Host 'Installing Node dependencies…'
  npm ci
  if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
}
$env:VITE_BASE_PATH = '/'
Write-Host 'Building the app for root hosting (shared with Cloudflare)…'
npm run build
if ($LASTEXITCODE -ne 0) { throw 'npm run build failed.' }

$tailscale = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
$serveConfigured = $false

function Test-Up([string]$url) {
  try { (Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200 } catch { $false }
}

function Start-Inference {
  $python = Join-Path $root 'inference\.venv\Scripts\python.exe'
  if (-not (Test-Path $python)) {
    Add-Content (Join-Path $root '.data\watchdog.log') "$(Get-Date -Format s) inference unavailable: create inference\.venv first"
    return
  }
  Start-Process -FilePath $python `
    -ArgumentList '-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '8100' `
    -WorkingDirectory (Join-Path $root 'inference') -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $root '.data\inference.log') -RedirectStandardError (Join-Path $root '.data\inference.err.log')
}

function Start-App {
  $env:NODE_ENV = 'production'; $env:PORT = '3100'; $env:VITE_BASE_PATH = '/'; $env:DATA_DIR = $dataDir
  Start-Process -FilePath 'node' -ArgumentList 'dist/server.cjs' -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $root '.data\server-3100.log') -RedirectStandardError (Join-Path $root '.data\server-3100.err.log')
}

while ($true) {
  if (-not (Test-Up 'http://127.0.0.1:8100/v1/cv/health')) {
    Add-Content (Join-Path $root '.data\watchdog.log') "$(Get-Date -Format s) start inference"
    Start-Inference
    Start-Sleep -Seconds 5
  }
  if (-not (Test-Up 'http://127.0.0.1:3100/')) {
    Add-Content (Join-Path $root '.data\watchdog.log') "$(Get-Date -Format s) start app"
    Start-App
    Start-Sleep -Seconds 8
  }
  if (-not $serveConfigured -and (Test-Up 'http://127.0.0.1:3100/')) {
    if (Test-Path $tailscale) {
      & $tailscale serve --bg 3100 2>&1 | Out-File -Append (Join-Path $root '.data\tailscale-serve.log')
      if ($LASTEXITCODE -eq 0) {
        $serveConfigured = $true
        & $tailscale serve status 2>&1 | Out-File -Append (Join-Path $root '.data\tailscale-serve.log')
      } else {
        & $tailscale serve status 2>&1 | Out-File -Append (Join-Path $root '.data\tailscale-serve.log')
        Start-Sleep -Seconds 30
      }
    } else {
      Add-Content (Join-Path $root '.data\tailscale-serve.log') "$(Get-Date -Format s) Tailscale CLI not found; start Tailscale and run: tailscale serve --bg 3100"
      Start-Sleep -Seconds 30
    }
  }
  Start-Sleep -Seconds 30
}
