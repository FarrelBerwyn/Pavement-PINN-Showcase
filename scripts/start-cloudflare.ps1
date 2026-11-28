# Run the production app and a protected Cloudflare Quick Tunnel.
# Set CLOUDFLARE_ALLOWED_MAIL to one or more comma-separated email addresses first.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$dataDir = Join-Path $root '.data\v5-live'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

$allowedMail = $env:CLOUDFLARE_ALLOWED_MAIL
$publicTunnel = $env:CLOUDFLARE_PUBLIC -eq 'true'
if ($publicTunnel -and -not [string]::IsNullOrWhiteSpace($allowedMail)) {
  throw 'Choose either CLOUDFLARE_PUBLIC=true or CLOUDFLARE_ALLOWED_MAIL, not both.'
}
if ([string]::IsNullOrWhiteSpace($allowedMail) -and -not $publicTunnel) {
  throw 'Set CLOUDFLARE_ALLOWED_MAIL for email-gated access, or set CLOUDFLARE_PUBLIC=true to explicitly publish the app and API.'
}

$cloudflared = Get-Command cloudflared -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1
if (-not $cloudflared) {
  $localCloudflared = Join-Path $root '.data\cloudflare\cloudflared.exe'
  if (Test-Path $localCloudflared) { $cloudflared = $localCloudflared }
}
if (-not $cloudflared) {
  throw 'cloudflared is missing. Install it from https://developers.cloudflare.com/tunnel/downloads/ and rerun this script.'
}

if (-not (Test-Path (Join-Path $root 'node_modules'))) {
  npm ci
  if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
}

$env:VITE_BASE_PATH = '/'
Write-Host 'Building the app for Cloudflare root hosting…'
npm run build
if ($LASTEXITCODE -ne 0) { throw 'npm run build failed.' }

function Test-AppUp {
  try {
    $response = Invoke-WebRequest -Uri 'http://127.0.0.1:3100/api/health' -UseBasicParsing -TimeoutSec 3
    return $response.StatusCode -eq 200
  } catch { return $false }
}

function Test-InferenceUp {
  try {
    $response = Invoke-WebRequest -Uri 'http://127.0.0.1:8100/v1/cv/health' -UseBasicParsing -TimeoutSec 3
    return $response.StatusCode -eq 200
  } catch { return $false }
}

$python = Join-Path $root 'inference\.venv\Scripts\python.exe'
if (-not (Test-InferenceUp)) {
  if (Test-Path $python) {
    Write-Host 'Starting the local AI inference service…'
    Start-Process -FilePath $python -ArgumentList '-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '8100' `
      -WorkingDirectory (Join-Path $root 'inference') -WindowStyle Hidden `
      -RedirectStandardOutput (Join-Path $dataDir 'inference.log') -RedirectStandardError (Join-Path $dataDir 'inference.err.log') | Out-Null
    $inferenceDeadline = (Get-Date).AddSeconds(90)
    while ((Get-Date) -lt $inferenceDeadline -and -not (Test-InferenceUp)) { Start-Sleep -Seconds 3 }
    if (-not (Test-InferenceUp)) {
      Write-Warning 'AI service did not become healthy; the report form will remain usable in manual mode. Check .data/v5-live/inference.err.log.'
    }
  } else {
    Write-Warning 'AI service is not installed. Run scripts\setup-inference.ps1 once; photo analysis will remain unavailable until then.'
  }
}

if (-not (Test-AppUp)) {
  $env:NODE_ENV = 'production'
  $env:PORT = '3100'
  $env:DATA_DIR = $dataDir
  $env:INFERENCE_URL = 'http://127.0.0.1:8100'
  $env:VITE_BASE_PATH = '/'
  Start-Process -FilePath 'node' -ArgumentList 'dist/server.cjs' -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $dataDir 'app.log') -RedirectStandardError (Join-Path $dataDir 'app.err.log') | Out-Null
  $deadline = (Get-Date).AddSeconds(60)
  while ((Get-Date) -lt $deadline -and -not (Test-AppUp)) { Start-Sleep -Seconds 2 }
}
if (-not (Test-AppUp)) {
  Get-Content (Join-Path $dataDir 'app.err.log') -Tail 30 -ErrorAction SilentlyContinue
  throw 'App did not become healthy on port 3100.'
}

Write-Host 'Keep this window open; Ctrl+C stops the Cloudflare URL.'
if ($publicTunnel) {
  Write-Warning 'Starting a public tunnel: anyone with the generated URL can access all app pages and API endpoints.'
  & $cloudflared tunnel --url 'http://127.0.0.1:3100'
} else {
  Write-Host 'Starting protected Cloudflare Quick Tunnel. The generated URL is available only to the allowed email address(es).'
  & $cloudflared tunnel --url 'http://127.0.0.1:3100' --allowed-mail $allowedMail
}
