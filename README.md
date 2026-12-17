# Simpul Terminal

Terminal SSH dan PowerShell untuk Windows 11 x64. Profil server, tab terminal dan transfer file SFTP dalam satu jendela. Pemakaian individu, data lokal.

- PowerShell lokal (Windows PowerShell 5.1 dan PowerShell 7 bila terpasang) lewat ConPTY.
- SSH bertab dengan verifikasi host key (fingerprint SHA256) sebelum autentikasi; key yang berubah diblokir.
- Profil server dengan grup dan pencarian. Password dan passphrase tidak disimpan.
- Panel SFTP: navigasi, upload, download, progres, cancel dan konfirmasi overwrite, dengan file sementara dan rename atomik.

## Instalasi

Unduh `SimpulTerminal-Setup.exe` dari halaman [Releases](../../releases) dan jalankan. Instalasi per pengguna tanpa hak admin. Installer belum ditandatangani, jadi Windows SmartScreen dapat menampilkan peringatan ("More info" → "Run anyway").

Data aplikasi (profil dan host key tepercaya) disimpan di `%APPDATA%\Simpul Terminal` dan tidak dihapus saat uninstall. Uninstall lewat Settings › Apps. Installer Squirrel meninggalkan folder kecil `%LOCALAPPDATA%\SimpulTerminal` (±5 MB, ditandai `.dead`) yang boleh dihapus manual.

## Shortcut

| Tombol | Aksi |
| --- | --- |
| Ctrl+Tab / Ctrl+Shift+Tab | Tab berikutnya / sebelumnya |
| Ctrl+Shift+T | Tab PowerShell baru |
| Ctrl+Shift+W | Tutup tab |
| Ctrl+Shift+R | Reconnect/Restart tab yang sudah berakhir |
| Ctrl+Shift+F | Cari host (Esc pada kolom kosong kembali ke terminal) |
| Ctrl+C / Ctrl+Shift+C | Salin seleksi (Ctrl+C tanpa seleksi mengirim interrupt) |
| Ctrl+V / Ctrl+Shift+V / Shift+Insert | Paste (multiline meminta konfirmasi) |

Di daftar tab: panah kiri/kanan, Home dan End memindah fokus; Enter atau Space membuka tab; Delete menutupnya. Di sidebar: panah atas/bawah berpindah antar host.

## Build dari source

Butuh Windows 11 x64, Node.js 26 LTS (26.13 atau lebih baru, lihat `.nvmrc`), dan npm. Visual Studio Build Tools tidak diperlukan, karena node-pty memakai prebuild N-API.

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
