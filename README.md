# Simpul Terminal

Terminal SSH dan PowerShell untuk Windows 11 x64. Profil server, tab terminal dan transfer file SFTP dalam satu jendela. Pemakaian individu, data lokal.

- PowerShell lokal (Windows PowerShell 5.1 dan PowerShell 7 bila terpasang) lewat ConPTY.
- SSH bertab dengan verifikasi host key (fingerprint SHA256) sebelum autentikasi; key yang berubah diblokir.
- Profil server dengan grup dan pencarian. Password dan passphrase tidak disimpan.
- Panel SFTP: navigasi, upload, download, progres, cancel dan konfirmasi overwrite, dengan file sementara dan rename atomik.

## Instalasi

Unduh `SimpulTerminal-Setup.exe` dari halaman [Releases](../../releases) dan jalankan. Instalasi per pengguna tanpa hak admin. Installer belum ditandatangani, jadi Windows SmartScreen dapat menampilkan peringatan ("More info" → "Run anyway").

Data aplikasi (profil dan host key tepercaya) disimpan di `%APPDATA%\Simpul Terminal` dan tidak dihapus saat uninstall.

## Build dari source

Butuh Windows 11 x64, Node.js 22.12 atau lebih baru, dan npm. Visual Studio Build Tools tidak diperlukan, karena node-pty memakai prebuild N-API.

```powershell
npm ci
npm start          # mode pengembangan
npm run lint
npm run typecheck
npm test
npm run make       # installer di out\make\squirrel.windows\x64\
```

## Dokumentasi

| Lokasi | Isi |
| --- | --- |
| `docs/PRODUCT.md` | Cakupan dan kriteria penerimaan |
| `docs/DESIGN.md` | Arah UI, aksesibilitas, warna dan perilaku |
| `docs/STATUS.md` | Status per tahap, versi, hasil uji dan hambatan |

Source: `src/main` (Electron, proses, SSH/SFTP, penyimpanan), `src/preload` (API terbatas lewat contextBridge), `src/renderer` (React dan xterm.js), `src/shared` (kontrak IPC). Font terminal JetBrains Mono dibundel dengan lisensi SIL OFL 1.1 (`assets/fonts/JetBrainsMono-OFL.txt`).
