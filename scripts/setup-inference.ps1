# Prepare the local Python inference service for Windows.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$inference = Join-Path $root 'inference'
$venv = Join-Path $inference '.venv'
Set-Location $root
$env:UV_CACHE_DIR = Join-Path $root '.data\uv-cache'

$pythonInstall = Join-Path $root '.data\python'
New-Item -ItemType Directory -Force -Path $pythonInstall | Out-Null
$python = Get-ChildItem -LiteralPath $pythonInstall -Filter 'python.exe' -File -Recurse -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -match 'cpython-3\.11[^\\]*\\python\.exe$' } |
  Select-Object -First 1 -ExpandProperty FullName
if (-not $python) {
  uv python install 3.11 --install-dir $pythonInstall --cache-dir $env:UV_CACHE_DIR
  if ($LASTEXITCODE -ne 0) { throw 'Could not install managed Python 3.11. Check network access and rerun.' }
  $python = Get-ChildItem -LiteralPath $pythonInstall -Filter 'python.exe' -File -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match 'cpython-3\.11[^\\]*\\python\.exe$' } |
    Select-Object -First 1 -ExpandProperty FullName
}
if (-not $python) { throw 'Managed Python 3.11 was not found after installation.' }

if (-not (Test-Path (Join-Path $venv 'Scripts\python.exe'))) {
  uv venv $venv --python $python --cache-dir $env:UV_CACHE_DIR
  if ($LASTEXITCODE -ne 0) { throw 'Could not create inference/.venv with managed Python 3.11.' }
}

uv pip install --python (Join-Path $venv 'Scripts\python.exe') -r (Join-Path $inference 'requirements.lock') --cache-dir $env:UV_CACHE_DIR
if ($LASTEXITCODE -ne 0) { throw 'Could not install inference dependencies.' }

Write-Host 'Inference environment is ready. Start the app with scripts\NYALAKAN-PavementPINN.cmd.'
