# Panduan: dari file zip sampai repo GitHub milik Anda + Claude Code (macOS)

Ikuti urutannya dari atas. Setiap kotak kode: salin, tempel di **Terminal**, tekan Enter.
Buka Terminal: tekan `⌘ + Spasi`, ketik `Terminal`, Enter.

---

## 0. Persiapan (sekali saja)

```bash
# 0a. Alat developer Apple (git, compiler). Klik "Install" di jendela yang muncul.
xcode-select --install

# 0b. Homebrew (pengelola aplikasi). Ikuti petunjuk di layar; di akhir, jalankan 2 baris "Next steps" yang ditampilkan.
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"

# 0c. Node.js 22, GitHub CLI, Python 3.12
brew install node@22 gh python@3.12
brew link --overwrite node@22

# 0d. Cek versi (Node harus 20 atau lebih baru)
node -v && npm -v && git --version && gh --version

# 0e. Claude Code (installer resmi)
curl -fsSL https://claude.ai/install.sh | bash
# Tutup Terminal, buka lagi, lalu:
claude --version
```

Atur identitas git Anda (nama dan email akun GitHub Anda):

```bash
git config --global user.name "Nama Anda"
git config --global user.email "email-github-anda@contoh.com"
```

> Kalau ingin email tetap privat, pakai alamat `ID+username@users.noreply.github.com` dari
> GitHub → Settings → Emails.

---

## 1. Ekstrak zip ke folder kerja

Anggap file ada di `Downloads` dengan nama `pavement-pinn-final.zip`.

```bash
mkdir -p ~/Projects
cd ~/Projects
unzip -q ~/Downloads/pavement-pinn-final.zip
cd pavement-pinn
ls
```

Harus terlihat `package.json`, `server`, `src`, `CLAUDE.md`, dan lainnya.

---

## 2. Pastikan semuanya jalan

```bash
npm install          # 1–3 menit pertama kali
npm run lint         # harus selesai tanpa error
npm test             # ±700 tes, hasil akhir: fail 0
npm run build        # build produksi
npm run dev          # menjalankan aplikasi
```

Buka alamat yang tercetak (biasanya `http://localhost:3000/PavementPinn/`). Hentikan dengan `Ctrl + C`.

**Opsional — layanan AI (deteksi kerusakan + fisika perkerasan):**

```bash
cd inference
python3.12 -m venv .venv
source .venv/bin/activate
pip install numpy scipy fastapi "uvicorn[standard]" pydantic pytest httpx "pillow>=11" pillow-heif opencv-python-headless openvino
python -m pytest -q                              # harus semua lulus
python -m uvicorn app.main:app --port 8100       # biarkan jalan di tab Terminal ini
```

Buka tab Terminal baru (`⌘ + T`) untuk lanjut. `torch` dan `openvino-genai` hanya perlu untuk
PINN-1 dan model bahasa lokal; tanpa keduanya fitur lain tetap jalan.

---

## 3. Jadikan repo GitHub milik Anda dan push

```bash
cd ~/Projects/pavement-pinn

# 3a. Login GitHub dari Terminal (pilih: GitHub.com → HTTPS → Login with a web browser)
gh auth login

# 3b. Repo git baru, riwayat dimulai dari Anda
git init -b main
git add -A
git status            # pastikan TIDAK ada .env, .data/, node_modules/
git commit -m "PAVEMENT-PINN: final version (audit transparency, location integrity, CV fixes)"

# 3c. Buat repo di akun Anda dan push sekaligus (ganti nama bila mau)
gh repo create pavement-pinn --private --source=. --remote=origin --push

# 3d. Buka repo di browser
gh repo view --web
```

Ingin publik? Ganti `--private` dengan `--public` (atau ubah nanti di Settings repo).
CI GitHub Actions langsung berjalan: tab **Actions** harus hijau.

---

## 4. Mulai Claude Code di project ini

```bash
cd ~/Projects/pavement-pinn
claude
```

Pertama kali: pilih login dengan akun Claude Anda. Claude Code otomatis membaca `CLAUDE.md`
(aturan project). Tekan `Shift + Tab` untuk mode **auto-accept edits** supaya Anda tidak perlu
menyetujui setiap perubahan file. Perintah shell tetap minta izin kecuali Anda izinkan
"don't ask again" untuk perintah itu.

Prompt yang siap ditempel ada di **[CLAUDE_CODE_PROMPTS.md](CLAUDE_CODE_PROMPTS.md)**.
Mulai dari Prompt 1.

---

## 5. Kalau ada masalah

| Gejala | Solusi |
| --- | --- |
| `command not found: claude` | Tutup dan buka lagi Terminal. Masih gagal: `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc` |
| `command not found: npm` | `brew install node@22 && brew link --overwrite node@22` |
| Port 3000 terpakai | `npm run dev -- --port 3001` (atau `npm run dev:restart` bila itu instance lama project ini) |
| `npm install` gagal karena izin | Jangan pakai `sudo`. Hapus `node_modules` lalu ulangi `npm install` |
| `gh repo create` gagal "name already exists" | Pakai nama lain, mis. `pavement-pinn-v2` |
| Push ditolak karena email privat (GH007) | Pakai email `noreply` GitHub di `git config user.email`, lalu `git commit --amend --reset-author --no-edit` dan push lagi |
