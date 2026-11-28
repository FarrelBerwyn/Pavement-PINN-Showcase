@echo off
rem Nyalakan PavementPINN (AI + server + penjaga otomatis) untuk perangkat di tailnet.
cd /d "%~dp0.."
start "" /min powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0start-local.ps1"
echo PavementPINN sedang disiapkan.
echo Setelah Tailscale Serve aktif, cek URL dengan: "C:\Program Files\Tailscale\tailscale.exe" serve status
