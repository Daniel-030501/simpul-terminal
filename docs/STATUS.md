# Status pengembangan

## Tahap 5: Review pra-rilis (siap ditinjau, 2026-12-17)

Repo ditinjau terhadap PRODUCT.md, DESIGN.md dan STATUS.md. Fokusnya verifikasi host key, validasi IPC, kebocoran rahasia, konten terminal remote, lifecycle sesi, dan keamanan data SFTP. Ada dua pembacaan: satu oleh saya, satu oleh reviewer independen yang tidak diberi kesimpulan saya. Tidak ada fitur baru. Versi tetap 0.2.0 (belum dirilis). Belum ada commit.

### Temuan dan perbaikan

| # | Area | Lokasi | Dampak sebelum diperbaiki | Perbaikan | Verifikasi |
| --- | --- | --- | --- | --- | --- |
| 1 | Konten remote / paste | `src/renderer/terminalInput.ts:46-63`, `TerminalView.tsx:77` | **Pastejacking.** xterm hanya mengubah `\r?\n` dan mengirim karakter kontrol apa adanya. Teks satu baris seperti `echo hi␛[201~…␏` menutup bracketed paste lalu Ctrl+O (bash: jalankan baris) mengeksekusinya **tanpa baris baru, jadi tanpa konfirmasi**. | Paste yang memuat karakter kontrol C0/C1/DEL (selain tab dan baris baru) memakai dialog konfirmasi yang sama. Judulnya "Paste text with control characters?" dan preview menampilkan ␛ ␏ dan sejenisnya. | Unit `asks before pasting control characters…`. GUI `e2e-gui`: dialog muncul, preview memperlihatkan `␛[201~␏`, Cancel tidak mengirim apa pun. Pada build tanpa perbaikan, 3 cek itu gagal dan teks masuk langsung ke terminal. |
| 2 | Host key | `src/main/trust.ts:74-91`, `ssh.ts:230` | Dua tab ke host baru yang sama (Connect dua kali, atau dua profil dengan host:port sama) sama-sama menampilkan prompt first-use. Bila tab A di-trust lalu tab B menerima **key lain**, key A **tertimpa tanpa peringatan**. Ini melanggar aturan "key berubah diblokir; reset eksplisit". | `TrustStore.add` tidak pernah mengganti key berbeda yang sudah tersimpan dan mengembalikan `mismatch`. Koneksi itu berakhir "Host key changed" dengan kedua fingerprint, sebelum autentikasi. | Unit `accepting a key never replaces a different saved key`. Integrasi ssh2 `a different key trusted in another tab while the prompt was open is not replaced`: tidak ada event auth di server, dan key A tetap. Keduanya gagal pada kode lama. |
| 3 | Konten remote / log | `src/main/ssh.ts:38-43` (sumber: deskripsi DISCONNECT ssh2, `client.js:333`) | Teks DISCONNECT dari server, yang bisa dikirim **sebelum host key diverifikasi**, menjadi alasan "Connection failed: …". Teks itu ditulis apa adanya ke xterm (bisa clear screen, prompt palsu) dan ke log main, tanpa batas panjang. | `redact()` juga membuang karakter kontrol dan memotong alasan menjadi 300 karakter. | Unit `keeps server text from driving the terminal`, gagal pada kode lama. |
| 4 | Konten remote / URL | `TerminalView.tsx:60` (sumber: xterm `OscLinkProvider.ts:114`) | Klik link OSC 8 dari remote memunculkan `confirm()` milik xterm berisi URL pilihan server, lalu `window.open` (ditolak main). | `linkHandler` no-op: output remote tidak membuka apa pun. | `lab-ssh` (bash di WSL): link dikenali saat hover, klik tidak memunculkan dialog dan tidak membuat window. Pada build tanpa perbaikan muncul dialog "Do you want to navigate to https://example.com/?". |
| 5 | Lifecycle / shortcut | `terminalInput.ts:24-36`, `App.tsx:271,306` | Menahan Ctrl+Shift+T membuka puluhan PowerShell. Menahan Ctrl+Shift+W atau Delete di tab menutup tab demi tab, termasuk sesi SSH aktif. Temuan review tahap 4. | Auto-repeat Ctrl+Shift+T/W/R/F dan Delete diabaikan, juga tidak diteruskan ke shell. Ctrl+Tab tetap boleh berulang. | Unit `drops auto-repeats of session shortcuts`. |
| 6 | SFTP / ketersediaan | `src/main/sftp.ts:145-163` | `readdir` per path membaca **seluruh** isi folder ke memori main, lalu `stat` setiap symlink, baru dipotong ke 5000. Folder berisi jutaan entri (antrean mail, cache) membebani main, sehingga terminal ikut tersendat. | Folder dibaca per batch lewat handle dan berhenti setelah 20.000 entri. Handle selalu ditutup, dan batch kosong dianggap akhir. Urutan tampilan tidak berubah untuk folder ≤ 20.000 entri. | Unit `stops reading a huge folder at the cap` (server palsu sejuta entri), gagal pada kode lama. |
| 7 | Rahasia / prompt | `TerminalView.tsx:242,253` | Password/passphrase > 1024 karakter ditolak main sebagai payload tidak valid. Kartu sudah tertutup, dan prompt menunggu 120 detik sebelum "Sign-in cancelled". | Input dibatasi `maxLength` 1024 (= batas IPC; OpenSSH juga menolak password > 1024). | Belum ada test otomatis (atribut UI). |
| 8 | Lifecycle / transfer | `src/main/main.ts:390-392` | Quit lewat jalur selain tombol × (menu Exit di dev, `app.quit()`) membunuh sesi di `before-quit`, **sebelum** penjaga transfer di event `close` window berjalan. Akibatnya file `.simpul-part` remote tertinggal. Build terpaket tanpa menu hampir tidak terdampak. | Sesi ditutup di `will-quit`, yang berjalan setelah semua window tertutup lewat penjaga transfernya. | `e2e-gui` "window close stops all shells and app" tetap lulus. Jalur quit dari menu tidak diuji otomatis. |

Temuan 3, 6, 7 dan 8 juga dilaporkan reviewer independen. Temuan 1, 2 dan 4 (sebagai cek runtime) ditemukan di pembacaan saya. Temuan 5 berasal dari review tahap 4.

### Diperiksa dan tidak bermasalah

- **Host key:** diverifikasi di `hostVerifier` sebelum auth pada setiap koneksi; Reconnect membuat transport baru. Re-key wajib memakai key yang sama. File trust rusak membuat koneksi gagal tertutup (fail closed). Forget dan Reset terpisah dari Connect.
- **IPC:** `assertSender` memeriksa webContents, main frame dan URL pada semua kanal. Id harus UUID, string dan angka dibatasi. Sesi, transfer dan prompt dicek pemiliknya. SSH hanya ke profil tersimpan, dan path key harus dari dialog native.
- **Rahasia:** tidak ada field rahasia di profil. Rahasia dibuang saat ready atau gagal, buffer key di-nol-kan, dan payload IPC tidak pernah di-log.
- **SFTP:** nama remote disanitasi (`..\x`, `a:b` dan `CON` tidak keluar dari folder tujuan). Penulisan memakai file sementara `wx`, cek ukuran, lalu rename. Overwrite hanya setelah konfirmasi; untuk upload juga butuh posix-rename. Tujuan yang berupa symlink atau folder ditolak.
- **Konten remote:** OSC 52 dan judul window tidak berpengaruh (diuji di bash sungguhan, lihat di bawah).

### Uji yang dijalankan (hasil aktual, build final)

| Uji | Hasil |
| --- | --- |
| `npm run lint` / `npm run typecheck` | 0 warning/error / OK |
| `npm test` | **110/110**. Ada 6 test baru: 4 dijalankan terhadap `trust.ts`/`ssh.ts`/`sftp.ts` versi commit terakhir dan terbukti gagal di sana; 2 lainnya menguji fungsi yang sebelumnya belum ada |
| `npm run package`, smoke `--smoke-pty` | OK, exit 0 |
| `npm run make` | OK. `SimpulTerminal-Setup.exe` 157.013.504 byte, SHA256 `f90559b2a4ca8ceebb6303dbc4c55581882cc6943890d077af68261e07d9be8f`. Belum ditandatangani, belum dipasang ulang |
| `e2e-gui` (PowerShell lokal) | **32/32**, 3 run. 3 cek baru untuk pastejacking |
| `e2e-ssh` (server ssh2 lokal) | 51/51 |
| `lab-ssh` (OpenSSH 10.2 di WSL) | **31/31**, 2 run berturut-turut. 3 cek baru: OSC 52 tidak menulis clipboard Windows, judul window tetap, klik link OSC 8 tanpa dialog dan tanpa window baru |
| `lab-sftp` (OpenSSH di WSL) | 43/43, terminal menjawab dalam 128 ms selama transfer |
| `lab-hostkey` (host key diganti di sshd, root WSL) | 19/19. Host key asli dipulihkan dan dicek (`SHA256:7fVQ…`) |
| **Uji negatif** (build sementara tanpa perbaikan 1 dan 4) | `e2e-gui` 29/32: paste kontrol masuk tanpa dialog. `lab-ssh` 30/31: dialog confirm xterm muncul. Build dikembalikan, lalu package dan make diulang |

**Skrip uji lokal yang diperbaiki:** `lab-ssh`, `lab-sftp` dan `lab-hostkey` kini menunggu daftar profil termuat sebelum mengklik **+ New Host** atau memilih host. Startup pertama build baru lebih lambat, sehingga sebelumnya klik bisa jatuh saat tombol masih nonaktif. Inilah penyebab "after restart the host key matches" dan "cancel sign-in fails cleanly" sesekali gagal di tahap 4.

### Rilis v0.2.0 di GitHub (2026-12-17)

- Tag `v0.2.0` di commit `d3d1e25`. Release "Simpul Terminal 0.2.0" (Latest) berisi `SimpulTerminal-Setup.exe` 157.013.504 byte, SHA256 `f90559b2a4ca8ceebb6303dbc4c55581882cc6943890d077af68261e07d9be8f`. Tidak ditandatangani, tanpa auto-update (nupkg/RELEASES tidak diunggah).
- Installer dibuat dari source yang sama dengan `d3d1e25` (tidak ada file source atau konfigurasi build yang lebih baru dari installer).
- Sebelum diunggah, installer itu dipasang di mesin dev: smoke exit 0, entri Apps "Simpul Terminal 0.2.0", `e2e-gui` 32/32 dari exe terinstal, lalu di-uninstall (sisa Squirrel dihapus manual). File yang diunduh ulang dari GitHub memiliki SHA256 yang sama.
- Upgrade dari 0.1.0 ke 0.2.0 (memasang di atas instalasi lama) belum diuji.

### Belum diuji / sisa risiko

1. Jalur quit selain tombol × (perbaikan 8), dan pembatasan panjang input rahasia (perbaikan 7), belum diuji otomatis.
2. Drag-and-drop teks ke terminal tidak dibaca sampai tuntas di xterm. Dugaan: diabaikan (xterm hanya memproses input `insertText`). Belum diuji.
3. Download tanpa overwrite tetap memiliki jeda cek-lalu-rename (ditandai `shortcut:`). Dialog konflik bisa menampilkan ukuran/tanggal yang sudah berubah bila file diubah saat dialog terbuka.
4. Hambatan tahap 4 masih berlaku: signing, Windows bersih/VM, skala lewat setting Windows sungguhan, keyboard fisik dan pembaca layar.

## Tahap 4: Alur harian + build Windows (siap ditinjau, 2026-12-17)

Audit alur harian: reconnect, shortcut, fokus dan keyboard, state kosong/gagal, overflow tab, serta skala 125%/150%. Temuan diperbaiki di renderer saja, tanpa perubahan di main/preload/IPC. Versi aplikasi naik ke **0.2.0** karena 0.1.0 sudah dirilis. Belum ada commit.

### Perubahan

1. **Overflow tab rusak lalu diperbaiki.** Dengan ±8 tab atau lebih, deretan tab mendorong tombol **+** dan **Files** keluar layar (kolom grid workspace melebar mengikuti konten). Kolom kini `minmax(0, 1fr)`: tab menggulir horizontal (scrollbar tipis 4 px dan roda mouse), sementara **+** dan **Files** tetap terlihat. Tab aktif digulir ke dalam pandangan saat dipilih atau statusnya berubah. Menu overflow (daftar tab) tidak dibuat; scroll + shortcut dianggap cukup untuk MVP.
2. **Shortcut aplikasi** (hanya Ctrl+Tab dan kombinasi Ctrl+Shift, sehingga Ctrl+huruf tetap sampai ke shell):
   - Ctrl+Tab / Ctrl+Shift+Tab: tab berikut/sebelumnya.
   - Ctrl+Shift+T: tab PowerShell baru. Ctrl+Shift+W: tutup tab.
   - Ctrl+Shift+R: Reconnect/Restart, hanya bila sesi sudah berakhir.
   - Ctrl+Shift+F: fokus ke Search hosts.
   - Shortcut diabaikan selama ada dialog terbuka. Tooltip dan `aria-keyshortcuts` mencantumkannya.
3. **Navigasi keyboard.**
   - Daftar tab mengikuti pola WAI-ARIA tabs dengan aktivasi manual: roving tabindex, panah/Home/End memindah fokus, Enter/Space membuka, Delete menutup. Tombol × tidak lagi menjadi tab stop sendiri.
   - Sidebar: panah atas/bawah berpindah antara kolom cari dan host. Esc pada kolom cari yang kosong mengembalikan fokus ke terminal. Sebelumnya tidak ada jalan keluar dari terminal dengan keyboard selain mouse, karena Tab dikirim ke shell.
4. **Restart untuk shell lokal.** Tab PowerShell yang keluar (`exit`) atau gagal start kini memiliki panel akhir "Process exited: code N" / "Failed" dengan tombol **Restart**, sama seperti Reconnect pada SSH. Panel host-key mismatch tetap tanpa tombol primer.
5. Setup.exe kini bernama produk "Simpul Terminal" pada metadata file. Sebelumnya bernama "SSH and PowerShell terminal for Windows", diambil dari `description` package.json.
6. **Node 26 LTS disepakati.** `engines.node` `>=26.13.0 <27` dan `.nvmrc` `26`. README memuat tabel shortcut dan catatan sisa uninstall.

Test unit baru: pemetaan shortcut (`appShortcut`). Total **104/104**.

### Versi build

| Item | Nilai |
| --- | --- |
| Aplikasi | 0.2.0 (FileVersion/ProductVersion 0.2.0, ProductName/CompanyName "Simpul Terminal") |
| Toolchain | Node 26.13.0, npm 12.2.1, Windows 11 Home 10.0.26300 x64 |
| Dependency utama | electron 45.7.0, @electron-forge/cli 8.1.1, vite 8.4.4, react 19.3.1, typescript 6.0.3, node-pty 1.1.0, ssh2 1.17.0, @xterm/xterm 6.0.0, vitest 5.1.2, oxlint 1.98.0 (tidak berubah dari tahap 3) |
| Exe packaged | `out\Simpul Terminal-win32-x64\SimpulTerminal.exe` |
| Installer | `out\make\squirrel.windows\x64\SimpulTerminal-Setup.exe`, 157.012.992 byte, SHA256 `df8f7a7eeb84d61063c9bc3bd33e21a83b9a5b191222daeec92d33b3d3bc9e72` |
| Paket Squirrel | `SimpulTerminal-0.2.0-full.nupkg` (156.095.414 byte) dan `RELEASES` di folder yang sama. Tidak dipakai: auto-update tidak dipasang |
| Exe terinstal | `%LOCALAPPDATA%\SimpulTerminal\app-0.2.0\SimpulTerminal.exe` (dibuka lewat stub `%LOCALAPPDATA%\SimpulTerminal\SimpulTerminal.exe` dari shortcut) |
| Signing | **Tidak ditandatangani.** `Get-AuthenticodeSignature`: NotSigned untuk Setup.exe dan exe terinstal. Signing key tidak diakses |

Rilis belum dipublikasikan. Release `v0.1.0` di GitHub tetap berisi installer 0.1.0.

### Uji yang sudah dijalankan (hasil aktual, mesin dev, bukan Windows bersih)

| Uji | Hasil |
| --- | --- |
| `npm ci` | OK, 12 s |
| `npm run lint` / `npm run typecheck` | 0 warning/error / OK |
| `npm test` | 104/104 |
| `npm run make` | OK, 81 s |
| `npm audit --omit=dev` | 0 kerentanan runtime. Advisory `tar`/`glob` di electron-winstaller (khusus build) masih ada, lihat tahap 1 |
| Smoke `--smoke-pty` (packaged dan terinstal) | exit 0 pada keduanya |
| `e2e-gui` (packaged) | 29/29, 4 run berturut-turut. 8 cek baru: Ctrl+Shift+T, `exit` → panel Restart, Ctrl+Shift+R, Ctrl+Shift+F lalu Esc, 12 tab menggulir dengan tab aktif dan **+** tetap terlihat, panah + Enter di daftar tab, Ctrl+Shift+W. Cek lama tetap: Unicode, Ctrl+C, paste multiline, dua tab, resize, cleanup proses saat tab dan window ditutup |
| `e2e-ssh` (server ssh2 lokal) | 51/51 |
| `lab-ssh` (OpenSSH 10.2 di WSL) | 28/28 pada packaged. Satu run 27/28 dan satu run berhenti di tengah: WSL sedang mati karena idle, lalu pulih tanpa perubahan kode |
| `lab-sftp` (OpenSSH di WSL) | 43/43, terminal menjawab dalam 127 ms selama transfer |
| **Host key berubah di sshd sungguhan** (`lab-hostkey`, root WSL) | 19/19. Rinciannya di bawah |
| Instalasi `Setup.exe --silent` | exit 0, 12 s, tanpa admin. Entri Apps "Simpul Terminal 0.2.0", publisher "Simpul Terminal", shortcut Desktop dan Start Menu |
| Dari aplikasi terinstal | smoke exit 0, `e2e-gui` 29/29 (satu run sebelumnya 26/29 karena PowerShell lambat, seperti tahap 3), `lab-ssh` 28/28 |
| Startup dan memori (terinstal) | Window muncul ±0,6 s. Idle: 4 proses, working set 340 MB, private 199 MB. Ukuran instalasi 510 MB (termasuk salinan nupkg 156 MB) |
| Ikon | Ikon Simpul pada exe terinstal, stub, Setup.exe, shortcut dan entri Apps (diekstrak 32 dan 16 px) |
| Uninstall (`Update.exe --uninstall`, dua kali) | exit 0. Entri Apps, shortcut dan proses hilang. Sisa: `%LOCALAPPDATA%\SimpulTerminal` (`.dead`, `Update.exe`, `app-0.2.0\squirrel.exe`, `v8_context_snapshot.bin`, ±4,8 MB) dan folder Start Menu kosong. Instalasi ulang di atas sisa ini berjalan normal. Sisa dihapus manual setelah uji |
| Skala 125% dan 150% | Flag `--force-device-scale-factor` (bukan setting display Windows), window 1280×800 DIP (125%) dan 1280×688 DIP (150%, area kerja layar 1080p). Empty state, dialog New Host, PowerShell + Unicode, 12 tab, panel Restart, prompt host key, panel Files SSH, Disconnected dan Connection failed: tidak ada teks terpotong atau tombol tertutup |

**Host key berubah, diuji terhadap OpenSSH di WSL** (`node scripts/lab-hostkey.mjs <exe>` dengan `LAB_PASS`, memakai `wsl -u root`):
- Host key server dicadangkan, lalu dibuat ulang (`ssh-keygen -A`) dan sshd direstart.
- Connect: status Failed, panel "Host key changed" menampilkan fingerprint lama dan baru. Tidak muncul prompt password, dan journal sshd tidak mencatat percobaan autentikasi. Ctrl+Shift+R tetap terblokir.
- **Forget trusted key…**: dialog menampilkan fingerprint tersimpan dan tidak menyambung. Reconnect berikutnya meminta trust untuk fingerprint baru, lalu Connected.
- Sesi dibunuh di server: Disconnected, lalu Ctrl+Shift+R menyambung lagi. sshd dihentikan: koneksi baru "Connection refused"; setelah sshd jalan lagi, Reconnect berhasil. Sesi yang sudah terbuka tetap hidup saat service dihentikan, sesuai perilaku OpenSSH.
- **Host key asli dipulihkan** dan diverifikasi: `SHA256:7fVQlHopyTRXQYTYGkDu7FF6VWipCyKT6h5bI4xNbiw`, sshd aktif.

### Reproduksi

```powershell
nvm use 26            # atau Node 26.13+ lain
npm ci; npm run lint; npm run typecheck; npm test
npm run make
& "out\make\squirrel.windows\x64\SimpulTerminal-Setup.exe" --silent
& "$env:LOCALAPPDATA\SimpulTerminal\app-0.2.0\SimpulTerminal.exe" --smoke-pty; $LASTEXITCODE   # 0
# GUI: Open PowerShell → Get-Location, ping -t 127.0.0.1 lalu Ctrl+C, paste dua baris (dialog),
#      exit → Restart, Ctrl+Shift+T ×12 (tab menggulir), host SSH → trust → Connected → Files
& "$env:LOCALAPPDATA\SimpulTerminal\Update.exe" --uninstall
```

Skala tanpa mengubah setting Windows: `SimpulTerminal.exe --force-device-scale-factor=1.5`.

### Belum diuji

1. **Windows bersih/VM.** Install, run dan uninstall hanya diuji di mesin dev (Node, WSL dan Windows Terminal terpasang, SAC mati). Belum ada bukti untuk mesin tanpa runtime tambahan, dan SmartScreen belum diuji dengan file yang diunduh dari internet.
2. Skala lewat setting display Windows sungguhan (125%/150%, termasuk perpindahan monitor dengan DPI berbeda). Yang diuji hanya flag Electron.
3. Keyboard fisik dan pembaca layar. Shortcut dan navigasi diuji dengan input DevTools protocol.
4. Ikon pada taskbar, Alt+Tab, dan Explorer dengan tampilan besar.
5. Installer dari halaman Release GitHub belum dipasang ulang untuk diuji.

### Hambatan dan temuan untuk tahap berikutnya

1. **Signing.** Build tidak ditandatangani. SmartScreen akan memperingatkan, dan Smart App Control memblokirnya (tahap 1). Perlu keputusan sertifikat sebelum distribusi luas.
2. **Sisa uninstall Squirrel** diterima untuk MVP dan didokumentasikan di README. Menghapusnya butuh maker lain (MSIX/WiX).
3. **`e2e-gui` masih kadang gagal** di mesin ini (2 dari ±10 run tahap ini) karena PowerShell membalas lebih lambat dari batas tunggu. Perilakunya sama seperti tahap 3, dan run ulang lulus.
4. **WSL mati saat idle**, walaupun sshd aktif, sehingga localhost relay menolak koneksi. Uji lab harus menjaga distro tetap hidup (`wsl -d Ubuntu-26.04 -- sleep …`).
5. Menu overflow tab belum ada (lihat Perubahan 1).

## Tahap 3: SFTP (siap ditinjau, 2026-12-17)

Panel **Files** pada tab SSH yang terhubung: navigasi folder, upload, download, progres, cancel dan konfirmasi overwrite. SFTP memakai koneksi SSH tab itu sendiri, yang host key-nya sudah diverifikasi saat connect. Tidak ada dependency baru: SFTP memakai ssh2 1.17.0 yang sudah ada. Uji otomatis berjalan terhadap server SFTP in-process (ssh2.Server dengan subsystem SFTP di folder sementara), dan uji GUI berjalan terhadap OpenSSH 10.2 di WSL (43/43). Belum ada commit.

### Keputusan teknis tahap ini

- **Kanal.** `SshTransport.sftp()` membuka satu kanal SFTP per koneksi saat pertama dipakai, dan hanya setelah koneksi berstatus connected (host key diverifikasi, sudah sign-in; diuji). Panel tidak membuat koneksi baru dan tidak menyimpan kredensial.
- **Batas proses.** Path lokal hanya berasal dari dialog native yang dibuka di main: file untuk upload, folder untuk download. Renderer hanya mengirim path remote (string ≤ 4096 karakter, tanpa NUL, divalidasi di IPC) dan `planId` saat menjawab konflik. Semua event (`sftp:progress`, `sftp:done`) dikirim hanya ke webContents pemilik sesi. `resolve`/`cancel` dari pemilik lain diabaikan (diuji).
- **Streaming** (`src/main/sftp.ts`). Data dipindah dalam chunk 32 KiB dengan paling banyak 16 request berjalan bersamaan (≤ 512 KiB per transfer), memakai handle SFTP langsung (open/read/write/fstat/close). `WriteStream` ssh2 tidak dipakai karena event `finish`-nya muncul sebelum handle remote benar-benar ditutup. Progres di-throttle ke ±10 event/detik. Download 200 MiB dari WSL selesai ±3 detik, dan terminal tetap menjawab `echo` dalam ±125 ms selama transfer.
- **File sementara dan finalize.** Data ditulis ke `.<nama>.<acak>.simpul-part` (remote) atau `<nama>.<acak>.simpul-part` (lokal) di folder tujuan. File dibuka dengan flag `wx`, sehingga tidak pernah menimpa file lain. Bagian nama dipotong agar total ≤ 255 byte. Setelah semua byte tiba: `fsync` (`fsync@openssh.com` bila ada), cek ukuran, tutup, lalu rename.
  - **Remote tanpa file lama:** `RENAME` SFTP biasa, yang menolak target yang sudah ada. File yang muncul selama upload tidak tertimpa: transfer gagal dan file sementara dihapus (diuji).
  - **Remote menimpa:** hanya dengan `posix-rename@openssh.com` (rename(2) atomik). Permission file lama disalin ke file baru (diuji di OpenSSH: tetap `750`). Bila server tidak punya ekstensi ini, overwrite **ditolak sebelum data dikirim** dengan pesan "cannot replace files safely", dan file lama tidak disentuh (diuji).
  - **Lokal:** `rename` NTFS (atomik, juga saat menimpa). Tanpa overwrite, keberadaan file dicek tepat sebelum rename (`shortcut:` jeda milidetik, lihat hambatan 2).
- **Konflik.** Bila tujuan sudah ada, main memarkir rencana transfer (maks. 16) dan renderer menampilkan dialog "Replace “…”?" berisi ukuran/tanggal file lama dan ukuran file baru. Cancel adalah tombol default. Jawaban hanya berlaku sekali.
- **Duplikat.** Tombol Upload/Download dikunci selama dialog atau permintaan berjalan (klik ganda → satu dialog, satu transfer; diuji di GUI). Main juga menolak transfer kedua ke tujuan yang sama selama yang pertama berjalan (diuji).
- **Cancel, tutup tab, putus.**
  - Cancel menghentikan transfer, menutup handle dan menghapus file sementara.
  - Menutup tab dengan transfer berjalan meminta konfirmasi. Main membatalkan transfer dan menghapus file sementaranya **selagi koneksi masih hidup**, baru menutup sesi.
  - Menutup window dengan transfer berjalan memunculkan message box native ("Keep open" / "Cancel transfers and close"). Pemeriksaan ini hanya untuk tombol tutup window (WM_CLOSE). `window.close()` dari halaman melewatinya, tetapi renderer tidak memanggilnya.
  - Koneksi putus: transfer memantau kanal SFTP (`end`/`close`), langsung berakhir "Connection closed", dan tidak mencoba cleanup remote pada kanal mati. ssh2 tidak pernah menjawab request yang dikirim setelah kanal tutup, jadi menunggu akan menggantung. Tanpa pemantauan ini, transfer menggantung (ditemukan oleh test). File sementara remote yang tersisa ditampilkan dengan path lengkap di daftar transfer, atau di dialog bila tabnya sudah ditutup. File sementara lokal selalu dihapus.
  - Cleanup remote dibatasi 3 detik per operasi. Bila gagal (mis. izin hapus ditolak), path file sisa juga ditampilkan (diuji).
- **Nama dan path.** Nama remote dibuat valid untuk Windows saat download: `<>:"/\|?*` dan karakter kontrol menjadi `_`, titik/spasi di akhir dibuang, dan nama perangkat (`CON`, `NUL`, `COM1`…) diberi awalan `_`. Path lokal > 260 karakter berfungsi (Node memakai path panjang). Daftar folder dibatasi 5000 entri ("Showing the first 5000 items"). Folder tampil lebih dulu, dan symlink ditandai "link" dan diikuti ke targetnya.
- **UI** (`src/renderer/SftpPanel.tsx`). Tombol **Files** di baris tab (hanya untuk tab SSH, aktif saat Connected) membuka panel 340 px di kanan terminal. Isinya: field path (Enter untuk pindah), Up, Refresh, Upload…, Download…, dan daftar (klik memilih; Enter atau klik ganda membuka folder atau mengunduh file).
  - State yang ditangani: memuat, folder kosong, error dengan Retry, terputus ("Not connected"), dan daftar terpotong.
  - Daftar transfer menampilkan yang terbaru di atas, sehingga kegagalan dan file sisa tidak tergulir keluar. Tiap baris berisi progress bar, "x of y", Done/Cancelled/"Failed: …" (teks, bukan hanya warna) dan Cancel. Folder dimuat ulang setelah upload ke folder itu selesai.
  - Perubahan status diumumkan lewat live region.
- **Perbaikan SSH yang ditemukan saat uji lab.** Koneksi yang direset (TCP RST) setelah sign-in sebelumnya tercatat sebagai **Failed** dengan pesan mentah "write ECONNABORTED". Sekarang statusnya **Disconnected: Connection lost** (diuji dengan reset socket dari server). `ECONNABORTED`/`EPIPE` di Windows diperlakukan sama dengan `ECONNRESET`.

### Uji yang sudah dijalankan (hasil aktual, Windows 11 Home 10.0.26300 x64)

| Uji | Hasil |
| --- | --- |
| `npm run lint` / `npm run typecheck` | 0 warning/error / OK |
| `npm test` | **98/98** (8 file). Baru: `tests/sftp.test.ts` (18), +1 `ipc`, +2 `ssh` |
| `tests/sftp.test.ts` (server SFTP ssh2 in-process di folder sementara; `RENAME` menolak target seperti OpenSSH) | Round-trip nama Unicode, file 0 byte dan file 24 MiB dengan SHA-256 sama. Request ≤ 32 KiB dan ≤ 16 berjalan bersamaan. Nama 255 byte di folder 12 tingkat. Download ke path lokal > 260 karakter. Folder dan file hilang ditolak sebelum data bergerak. Konflik: tanpa posix-rename ditolak dan file lama utuh; dengan posix-rename diganti setelah konfirmasi (pemilik lain tidak bisa menjawab, dan jawaban hanya sekali). File yang muncul selama upload dipertahankan. Konflik lokal: "tidak" mempertahankan file, "ya" mengganti. Tujuan duplikat ditolak. Cancel menghapus file sementara (cancel dari pemilik lain diabaikan). Tutup tab menunggu cleanup. Koneksi putus saat upload → "Connection closed" + path file sisa yang memang ada. Hapus ditolak → path file sisa. Putus saat download → file sementara lokal terhapus. Progres ≤ ±10/detik |
| `tests/ssh.test.ts` | +SFTP ditolak sebelum connect dan setelah host key ditolak; +reset TCP setelah sign-in → Disconnected "Connection lost" |
| `npm run package` / `npm run smoke` | OK / exit 0 |
| `node scripts/e2e-gui.mjs` / `node scripts/e2e-ssh.mjs` (regresi) | 21/21 / 51/51 |
| `node scripts/lab-ssh.mjs` (regresi tahap 2, lewat `localhost:22`) | 28/28 |
| `node scripts/lab-sftp.mjs` (baru, lihat di bawah) | **43/43** |

`npm run make` dan install/uninstall **tidak diulang** di tahap 3. Perubahan hanya di kode aplikasi (tanpa dependency atau packaging baru), dan semua uji GUI berjalan pada exe hasil `npm run package`.

### Uji lab SFTP: OpenSSH 10.2 di WSL (dijalankan 2026-12-17)

`LAB_PASS=… node scripts/lab-sftp.mjs <exe>` (`scripts/lab-sftp.mjs`, exe packaged, `--user-data-dir` sementara). File uji dibuat di `~/sftp-lab` milik akun lab `simpullab` dan di folder temp Windows, lalu dihapus di akhir. Dialog native diisi lewat pesan Win32 (`scripts/pick-file.ps1`, kini juga untuk folder picker dan tombol message box). Hasil **43/43**:

- Panel tersembunyi sampai tombol Files ditekan. Panel membuka home, Enter membuka folder, folder tampil lebih dulu, nama Unicode tampil, dan state folder kosong muncul.
- Download lewat folder picker native: nama Unicode (SHA-256 sama), file 0 byte, dan file **200 MiB** (progres terlihat, terminal menjawab `echo` dalam ±125 ms, SHA-256 sama).
- Konflik lokal: dialog Replace; Cancel mempertahankan file dan tidak memulai transfer; Replace mengganti. Klik ganda Download → satu transfer.
- Upload lewat file picker native: **64 MiB** bernama Unicode (SHA-256 sama), daftar folder diperbarui. Konflik di server → Replace lewat posix-rename, isi berganti dan permission `750` tetap.
- Cancel upload 300 MiB → "Cancelled", tidak ada `.simpul-part` dan tidak ada target.
- Field path membuka folder 12 tingkat. Nama file 255 byte terunduh. Folder yang tidak ada → "Cannot open folder: No such file…".
- Sesi di-`pkill` di server saat upload: tab Disconnected, transfer "Failed: Connection closed", path `.besar.bin.<acak>.simpul-part` ditampilkan, dan file itu memang ada di server. Panel menampilkan "Not connected".
- Tab ditutup saat upload: konfirmasi muncul, file sementara di server terhapus, dan sesi SSH berakhir.
- Window ditutup (WM_CLOSE, seperti tombol ×) saat upload: message box native muncul, "Cancel transfers and close" → aplikasi keluar, tidak ada file sementara di kedua sisi, tidak ada sesi tersisa. Password tidak muncul di output aplikasi.

Lab ini memakai **alamat VM WSL** (`hostname -I`, mis. `172.31.134.75:22`), bukan `localhost:22`. Pada percobaan awal lewat `localhost`, relay localhost WSL (mode NAT) memutus koneksi di tengah download 200 MiB, lalu berhenti meneruskan port 22 selama beberapa menit. Engine yang sama lewat alamat VM mengunduh 200 MiB dalam ±4,7 detik dengan SHA-256 sama. Selain itu, OpenSSH 10 (`PerSourcePenalties`) sempat menolak koneksi sementara setelah banyak sesi diputus paksa dan probe auth gagal. Bila `lab-*.mjs` gagal di langkah connect, tunggu beberapa menit.

### Setelah review tahap 3 (2026-12-17)

Temuan `/ponytail-review` 1–4 diperbaiki:

1. **Kunci tujuan upload** kini menyertakan sesi. Upload ke path yang sama di dua tab (bisa dua server berbeda) tidak lagi ditolak sebagai duplikat. Bila kedua tab menuju server yang sama, rename pertama yang menang dan yang lain tidak menimpanya (diuji).
2. **Cancel saat file sementara sedang dibuat.** OPEN remote tidak lagi di-race dengan cancel. Cancel menunggu balasan, lalu file sementara dihapus. Sebelumnya file kosong `.simpul-part` tertinggal di server tanpa dilaporkan (diuji dengan hook `onOpen`; test gagal pada kode lama).
3. **Transfer sangat cepat** yang selesai sebelum React merender barisnya kini tetap tercatat selesai (hasil selalu diterapkan lewat antrean state). Belum diuji otomatis.
4. **Dialog yang menggantikan dialog lain** membatalkan dialog lama, sehingga tombol Upload/Download panel tidak terkunci selamanya. Belum diuji otomatis.

Temuan 5–6 (satu baris mati dan field yang tidak dibaca) dibiarkan.

**Font JetBrains Mono.** Terminal dan teks monospace (path, fingerprint, preview paste, field path SFTP) memakai JetBrains Mono. UI tetap Segoe UI Variable. `docs/DESIGN.md` diperbarui.

- Paket `@fontsource-variable/jetbrains-mono` **5.3.1** (OFL-1.1) dibundel Vite: 5 subset woff2 variable (latin, latin-ext, cyrillic, greek, vietnamese), regular dan bold dalam satu file, tanpa italic. `app.asar` kini 1,07 MB.
- Lisensi disalin ke `assets/fonts/JetBrainsMono-OFL.txt` dan ikut ke `resources/` lewat `extraResource`.
- Renderer menunggu `document.fonts.load` sebelum render, karena xterm mengukur lebar sel sekali saat terminal dibuka. Bila font gagal dimuat, fallback ke Cascadia Mono lalu Consolas. Ligature tidak aktif di xterm.

Uji setelah perubahan: lint dan typecheck bersih, `npm test` **99/99**, `npm run package` OK, smoke exit 0, `e2e` 21/21, `e2e:ssh` 51/51, `npm audit --omit=dev` 0 kerentanan. Font dicek lewat screenshot `e2e:ssh`. `lab:sftp`, `lab:ssh` dan `npm run make` tidak diulang.

### Rilis v0.1.0 di GitHub (2026-12-17)

- Repo `Daniel-030501/simpul-terminal` (public), branch `main`, commit `a2cf9fc`. Author memakai email noreply GitHub.
- Release `v0.1.0` berisi `SimpulTerminal-Setup.exe` 157.012.480 byte, SHA256 `cb2f9460b512ba9ec5c362928c87688a57dc48aa10c8f4a66fe646ed3aaa8370`. Installer tidak masuk repo, karena GitHub menolak file > 100 MB di git.
- **Tetap lokal** (di `.gitignore`): `scripts/e2e-*.mjs`, `scripts/lab-*.mjs`, `scripts/pick-file.ps1`, `CLAUDE.md` dan `CLAUDE-CODE-PROMPTS.md`. Uji GUI dan lab di dokumen ini dijalankan dengan `node scripts/…`, jadi hanya tersedia di mesin pengembang.
- Installer dari halaman Release belum dipasang ulang untuk diuji. Checksum-nya sama dengan build yang lulus smoke test.

### Setelah review kedua (2026-12-17)

1. **Cancel tidak lagi menggantung pada server yang diam.**
   - Masalahnya: sejak perbaikan sebelumnya, OPEN remote ditunggu sampai server membalas. Pada server yang tidak pernah membalas (mis. home di NFS macet), Cancel tidak berfungsi, sesi SSH tab yang ditutup tetap hidup, dan "Cancel transfers and close" tidak menutup window.
   - Sekarang OPEN dan rename final memakai `settle()`: setelah cancel, balasan ditunggu paling lama `cleanupMs` (3 detik). Bila balasan datang, file sementara dibersihkan atau rename yang sudah terjadi dianggap selesai. Bila tidak, pembersihan dicoba lalu path-nya dilaporkan.
   - Cleanup yang dijawab NO_SUCH_FILE tidak dilaporkan sebagai file sisa.
   - 2 test baru (upload saat tab ditutup dan download yang di-cancel, keduanya dengan OPEN yang tidak dijawab). Keduanya gagal (menggantung) pada kode sebelumnya.
2. Dialog yang menggantikan dialog lain dibuat ulang (`key`), sehingga fokus dan pengumuman pembaca layar berjalan lagi. Belum diuji otomatis.
3. Font terminal dibaca dari variabel CSS `--mono`, sehingga hanya ada satu sumber.
4. Perintah npm `e2e`, `e2e:ssh`, `lab:ssh` dan `lab:sftp` dihapus dari `package.json`, karena script-nya tidak ada di repo.
5. **Baru ditemukan: `PSModulePath` dari PowerShell 7.**
   - Bila aplikasi dibuka dari jendela pwsh 7, tab Windows PowerShell 5.1 mewarisi folder modul pwsh dan mencoba memuat PSReadLine milik pwsh. Di mesin dengan execution policy Restricted, hasilnya "Cannot load PSReadline module" dan line editing hilang.
   - `childEnv` kini membuang folder modul PowerShell 7 dari `PSModulePath`. pwsh menambahkannya kembali saat start. Diuji di `tests/shells.test.ts`.

**Uji setelah perubahan:**
- Lint dan typecheck bersih, `npm test` **102/102**, `npm run package` OK, smoke exit 0, `e2e:ssh` 51/51.
- Uji lab di WSL: `lab-sftp` **43/43** (terminal menjawab dalam ±150 ms selama download 200 MiB) dan `lab-ssh` **28/28**.
- **`e2e-gui` tidak stabil di mesin ini**, baik dengan perubahan ini maupun tanpanya (11 run campuran). Build final lulus 21/21. Pada run yang gagal, PowerShell membalas lebih lambat dari batas tunggu 5 detik: output yang benar baru muncul belakangan, lalu cek berikutnya ikut gagal. Build commit `a2cf9fc` lulus 3/3 pada satu periode, tetapi build tanpa perbaikan `PSModulePath` dan tanpa perubahan font juga gagal sesekali. Jadi belum ada bukti regresi aplikasi.
- Dua bug di script uji lokal itu ikut diperbaiki:
  - pembacaan lebar terminal salah setelah resize menggulir output lama keluar layar;
  - `OpenConsole.exe` milik Windows Terminal yang dibuat saat uji ikut terhitung (kini disaring berdasarkan path).
- `npm run make` tidak diulang.

### Hambatan dan temuan untuk tahap berikutnya

1. **Belum diuji:** server SFTP non-OpenSSH (tanpa `posix-rename`; jalurnya hanya diuji dengan server ssh2), Windows OpenSSH Server sebagai remote (path `/C:/…`), putus link tanpa FIN/RST saat transfer (bergantung pada keepalive ±45 detik), disk lokal penuh, nama remote yang bukan UTF-8 (ssh2 mendekodenya sebagai UTF-8, sehingga file seperti itu tidak bisa dibuka), dan file > 2 GiB. Keyboard fisik dan pembaca layar pada panel juga belum diuji manual.
2. **No-replace lokal** memakai cek-lalu-rename (jeda milidetik bila program lain membuat file bernama sama pada saat itu). Tidak bisa dihindari dengan API Node di Windows; ditandai `shortcut:` di kode.
3. **Belum ada di MVP:** upload/download folder (rekursif), multi-select, drag-and-drop, resume transfer yang terputus, rename/hapus/mkdir di panel, dan antrean transfer (semua transfer jalan bersamaan, masing-masing ≤ 512 KiB in-flight).
4. **Throughput** bergantung pada crypto JS/Node ssh2 di main process: ±45–65 MB/s di localhost WSL. Bila main tersendat pada link cepat, transfer bisa dipindah ke `utilityProcess` (tahap 4).
5. Lab `localhost:22` WSL tidak stabil untuk transfer besar (lihat di atas). `lab:ssh` tetap memakai `localhost` (kunci trust `[localhost]:22` diuji di sana).
6. Hambatan tahap 1–2 yang belum ditutup masih berlaku (SAC/code signing, uji host key berubah di sshd sungguhan, keyboard-interactive).

## Tahap 2: Profil + SSH dengan verifikasi host key (siap ditinjau, 2026-12-17)

Profil server (tambah, edit, hapus, grup, pencarian) tersimpan di JSON berversi. Koneksi SSH interaktif sungguhan memakai ssh2 di main process dan diverifikasi host key sebelum autentikasi. Uji otomatis berjalan terhadap server SSH lokal (ssh2.Server di 127.0.0.1), baik di level transport maupun lewat GUI exe hasil package. Uji lab terhadap Ubuntu OpenSSH 10.2 di WSL juga sudah dijalankan: password, key ber-passphrase, dua tab, resize dan putus (28/28, lihat "Uji lab"). Belum ada commit.

### Versi baru

| Komponen | Versi | Catatan |
| --- | --- | --- |
| ssh2 | 1.17.0 | dibundel Vite ke `.vite/build/main.js`. Dependency runtime ikut terbundel: asn1 0.2.6, bcrypt-pbkdf 1.0.2, tweetnacl 0.14.5 |
| @types/ssh2 | 1.15.6 | dev |

Binding opsional ssh2 (`sshcrypto.node`, `cpu-features`) tidak dibangun (`allowScripts: false`) dan di-external di `vite.main.config.mts`. Keduanya di-`require` di dalam try/catch, sehingga ssh2 memakai crypto JS/Node bawaan. Ukuran `app.asar` 931 KB. Installer 156.913.664 byte (naik ±100 KB).

### Keputusan teknis tahap ini

- **Penyimpanan** (`src/main/jsonStore.ts`). `profiles.json` dan `host-trust.json` berada di `app.getPath('userData')` (`%APPDATA%\Simpul Terminal`), masing-masing `{version: 1, …}`.
  - Semua baca/tulis diserialkan per file lewat antrean promise.
  - Penulisan: file sementara `.<nama>.<uuid>.tmp` di folder yang sama dibuka dengan flag `wx`, lalu `fsync`, lalu `rename`. Rename dicoba ulang hingga 5 kali bila EPERM/EBUSY/EACCES (antivirus). Bila gagal, file sementara dihapus.
  - Cache di memori baru berubah setelah tulis berhasil.
  - File yang bukan JSON, berbentuk salah, tanpa versi atau dengan versi lebih baru **tidak pernah ditimpa**. Semua baca/tulis ditolak, dan UI menampilkan path serta aksi eksplisit "Move aside and start fresh…" yang me-rename file ke `<nama>.corrupt-<ISO>.json`.
- **Profil** (`src/shared/profile.ts`, `src/main/profiles.ts`). Field yang disimpan: `id, name, host, port, username, auth ('password'|'key'), keyPath?, group`. Validasi yang sama dipakai di form renderer (pesan inline) dan di batas IPC main. Field tak dikenal dibuang, sehingga password atau isi key dari renderer tidak bisa tersimpan (diuji). `keyPath` hanya diterima bila dipilih lewat dialog native (`dialog.showOpenDialog`) pada sesi aplikasi yang sama, atau bila sama dengan path yang sudah tersimpan. Menghapus profil tidak menutup tab terbuka dan tidak menghapus host key tersimpan.
- **Identitas endpoint** = `[host-kanonik]:port`: trim, lowercase, titik akhir dibuang, bracket IPv6 dilepas, tanpa resolusi DNS. Port berbeda berarti endpoint berbeda.
- **Host key** (`src/main/trust.ts`, `src/main/ssh.ts`). `hostVerifier` ssh2 dipanggil saat key exchange, sebelum userauth. Fingerprint dihitung sebagai `SHA256:` + base64 tanpa padding dari blob key (identik dengan `ssh-keygen -lf`, diuji dengan fixture).
  - Key sama persis byte-per-byte ⇒ lanjut.
  - Key berbeda ⇒ koneksi gagal "Host key changed" dengan fingerprint tersimpan dan yang ditawarkan. Reconnect tetap diblokir.
  - Belum dikenal ⇒ prompt di dalam tab pemilik dengan host:port, tipe key dan fingerprint. Trust ditulis ke disk dulu, baru koneksi dilanjutkan. Reject, timeout prompt (120 s) atau tab ditutup ⇒ gagal tanpa autentikasi.
  - File trust rusak ⇒ **gagal tertutup**: SSH diblokir dengan aksi "Reset trusted keys…". File tidak diperlakukan sebagai kosong.
  - Entri yang fingerprint-nya tidak cocok dengan key-nya (diedit tangan) dianggap file rusak.
  - "Forget host key…" (menu profil dan panel gagal) adalah aksi terpisah dengan konfirmasi yang menampilkan fingerprint tersimpan, dan tidak memulai koneksi.
- **Autentikasi.** Kredensial diminta setelah host key diterima, lewat `authHandler`.
  - Password: hingga 3 percobaan dengan pesan "not accepted".
  - Private key: dibaca dari `keyPath` saat autentikasi (maks. 256 KB). Bila terenkripsi, passphrase diminta hingga 3 kali. Buffer file di-`fill(0)` setelah di-parse.
  - Referensi password, passphrase dan key dilepas saat `ready` atau saat sesi berakhir. Batas JS: string tidak bisa di-nol-kan.
  - Prompt (`src/main/prompts.ts`) hanya dikirim ke webContents pemilik. Jawaban dari pengirim lain ditolak, tipe jawaban divalidasi, dan prompt otomatis dibatalkan saat timeout atau sesi ditutup.
- **Lifecycle SSH.** Status `connecting → connected → disconnected | failed` dikirim lewat `session:status`. Satu `end()` idempoten untuk semua jalur: tab ditutup, cancel prompt, timeout 20 s (jeda selama prompt tidak dihitung), server putus, shell exit, error socket dan window ditutup. `end()` mematikan timer, membatalkan prompt aktif, melepas listener stream dan client, lalu `client.destroy()`. Tidak ada event setelah `kill()` (diuji). Keepalive 15 s × 3. Reconnect = sesi baru dengan id baru (TerminalView di-remount), dan event dari sesi lama diabaikan karena id tidak cocok. Resize dikirim sebagai `window-change`.
- **Log.** Main hanya mencatat nama channel dan alasan gagal yang sudah diredaksi (`redact()` menghapus blok PEM dan rahasia yang diketik pada sesi itu). Payload IPC tidak pernah dicatat.
- **UI.**
  - Sidebar: Local, lalu Hosts per grup, dengan pencarian nama/host/user/grup. Enter/double-click menghubungkan. Aksi Connect/Edit/Delete/Forget host key.
  - Form New/Edit Host memakai `<dialog>` modal dengan label, pesan error inline dan Browse… untuk key.
  - Tab menampilkan status teks Connecting / Needs input / Connected / Disconnected / Failed. Status bar menampilkan `SSH · user@host:port`.
  - Panel di bawah terminal yang gagal/putus berisi Reconnect, plus detail fingerprint untuk key berubah. Perubahan status diumumkan lewat live region.

### Uji yang sudah dijalankan (hasil aktual, Windows 11 Home 10.0.26300 x64)

| Uji | Hasil |
| --- | --- |
| `npm run lint` | 0 warning/error |
| `npm run typecheck` | OK |
| `npm test` | **78/78** (7 file, ±6 s). Baru di tahap 2, lihat 5 baris berikut |
| `tests/storage.test.ts` (15) | move aside menolak file yang masih terbaca atau belum ada, file belum ada, 25 update bersamaan tanpa kehilangan dan tanpa file `.tmp` sisa, update gagal tidak mengubah file/cache, file bukan-JSON/bentuk salah/tanpa versi/versi lebih baru tidak ditimpa, move aside, CRUD profil bertahan setelah instance baru, edit id tak dikenal ditolak, field rahasia dari renderer tidak tersimpan, validasi IPC profil, id duplikat = rusak |
| `tests/trust.test.ts` (14) | fingerprint ed25519 dan RSA cocok dengan output `ssh-keygen -lf` Windows OpenSSH (fixture `tests/fixtures/*.pub`, hanya public key), tipe key, endpoint kanonik dan input ditolak, unknown → trusted → match setelah instance baru, key lain = mismatch, port lain = endpoint lain, forget hanya endpoint itu, file diedit/rusak gagal tertutup dan tidak ditulis ulang, redaksi |
| `tests/prompts.test.ts` (4) | jawaban hanya sekali dan hanya dari pemilik, tipe salah ditolak, timeout dan sesi ditutup membatalkan prompt |
| `tests/ssh.test.ts` (17, server ssh2 di 127.0.0.1/::1, key dibuat saat test) | host `[::1]` tersambung dan di-trust sebagai `[::1]:port`, rekey dari server setelah key tersimpan di-forget tidak memunculkan prompt dan sesi tetap jalan (test ini gagal bila perbaikan dimatikan), first-use accept (prompt host key muncul sebelum event `authentication` di server), reject = tanpa autentikasi dan tanpa entri trust, key cocok setelah "restart" tanpa prompt, key berubah diblokir sebelum autentikasi termasuk saat reconnect, lalu setelah forget meminta trust lagi dengan fingerprint baru, file trust rusak memblokir SSH, private key ber-passphrase (salah lalu benar), password salah 3× tanpa rahasia di status, cancel password, file key hilang, resize → window-change, shell exit dilaporkan sekali, server memutus → disconnected dan timer bersih, tutup tab saat prompt → prompt dibatalkan tanpa event lanjutan, timeout server diam, connection refused, dua sesi tidak bertukar input/output |
| `npm run make` | OK, 157 s |
| `npm run smoke` | exit 0 (ssh2 termuat di exe packaged, karena main gagal start bila tidak) |
| `node scripts/e2e-gui.mjs` (PowerShell lokal, regresi tahap 1) | 21/21. Pembacaan lebar terminal di uji resize kini polling (sebelumnya sleep 1 s gagal sekali karena prompt belum kembali setelah Ctrl+C) |
| `node scripts/e2e-ssh.mjs` (baru, GUI exe packaged ↔ server ssh2 lokal, `--user-data-dir` sementara) | **51/51**: instance kedua dengan userData yang sama langsung keluar dan instance pertama tetap jalan, `trust.reset()` dan `profiles.reset()` ditolak untuk file sehat, simpan profil dengan key path yang tidak dipilih lewat dialog ditolak dan tidak tersimpan, New Host, error inline, simpan dan tampil di grup, pencarian, prompt trust dengan fingerprint SHA256 yang benar, nol autentikasi sebelum trust, status "Needs input", password salah lalu benar, Connected dan status bar, echo input, tab kedua langsung ke password, dua tab tidak bertukar output, resize window → window-change, server memutus → kedua tab Disconnected, Reconnect, tutup window lalu buka lagi (profil dan trust bertahan, tanpa prompt host key), host key berubah → Failed dengan kedua fingerprint dan tanpa autentikasi, Reconnect tetap diblokir, Forget dengan konfirmasi berisi fingerprint lama dan tidak menghubungkan, key baru ditawarkan, reject → gagal tanpa autentikasi, hapus profil dengan konfirmasi dan tab tetap terbuka, tidak ada password di file tersimpan atau output aplikasi, host-trust.json kosong setelah forget, `profiles.json` rusak dilaporkan dan tidak diubah, New Host nonaktif, move aside → daftar kosong dan file lama tersimpan sebagai `.corrupt-*.json`. Data pengguna asli (`%APPDATA%\Simpul Terminal`) tidak tersentuh (diverifikasi) |
| Screenshot (`SHOTS_DIR=… node scripts/e2e-ssh.mjs`, viewport 1264×761) | form dengan error, prompt trust, dua tab SSH, panel key berubah. Sesuai token DESIGN.md. Warna teks error di dialog diperbaiki setelah review screenshot |
| `npm audit --omit=dev` | 0 kerentanan |

Install/uninstall installer tahap 2 tidak diulang (tidak ada perubahan packaging selain bundel ssh2; smoke dan e2e berjalan pada exe packaged).

### Uji lab: Ubuntu OpenSSH di WSL (dijalankan 2026-12-17)

Lab: WSL2 `Ubuntu-26.04` (Ubuntu 26.04.1 LTS, kernel 6.18 WSL2), **OpenSSH_10.2p1**, akun lab `simpullab` (bukan akun pribadi), dijangkau dari Windows lewat `localhost:22`. Host key ED25519 `SHA256:7fVQlHopyTRXQYTYGkDu7FF6VWipCyKT6h5bI4xNbiw`. Key lab ed25519 ber-passphrase disimpan di `%USERPROFILE%\simpul-lab\` (di luar repo) dan dipasang di `authorized_keys` milik `simpullab`. Password dan passphrase hanya diberikan lewat environment variable saat uji, tidak ditulis ke file.

`node scripts/lab-ssh.mjs <exe> <keyPath> <fingerprint>` (`scripts/lab-ssh.mjs`, exe packaged, `--user-data-dir` sementara) menghasilkan **28/28**:

- Fingerprint di prompt sama dengan `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` di WSL. Belum ada sesi di server sebelum Trust.
- Password: salah ditolak OpenSSH lalu diminta lagi. Yang benar → Connected, `whoami` = `simpullab`.
- Resize window → `stty size` di server berubah dari `43 121` ke `34 87`. `top` (layar penuh) tampil dan keluar dengan `q`.
- Private key dipilih lewat **dialog file native sungguhan** (diisi otomatis dengan pesan Win32 lewat `scripts/pick-file.ps1`). Host:port yang sama tidak memunculkan prompt host key lagi. Passphrase salah diminta lagi, yang benar → Connected.
- Dua tab (password dan key) tidak bertukar output, dan server melihat dua sesi.
- Sesi `simpullab` di-`pkill` di server (simulasi putus) → kedua tab Disconnected. Reconnect hanya meminta password (tanpa prompt host key), lalu sesi baru bekerja.
- Menutup window mengakhiri aplikasi, dan tidak ada sesi `simpullab` tersisa di server.
- Setelah restart aplikasi, host key cocok tanpa prompt. Cancel sign-in → "Sign-in cancelled".
- Tidak ada password salah, passphrase atau isi key di file tersimpan maupun output aplikasi. `host-trust.json` memakai kunci `[localhost]:22` dengan fingerprint WSL. `profiles.json` hanya berisi field metadata.

Sebelumnya: login key ber-passphrase via ssh2 langsung (tanpa GUI) juga berhasil, dan ssh2 menegosiasikan key ED25519 yang sama dengan `ssh-keygen -lf`.

**Belum diuji di server sungguhan** (butuh root di WSL atau link jaringan nyata; jalurnya sudah dicakup test otomatis terhadap ssh2.Server):

1. Host key server berubah: `sudo rm /etc/ssh/ssh_host_* && sudo dpkg-reconfigure openssh-server && sudo systemctl restart ssh` → Connect harus Failed "Host key changed" dengan dua fingerprint → Forget trusted key… → Connect → trust ulang.
2. `sudo systemctl stop ssh` (Connect → Connection refused) dan `wsl --terminate Ubuntu-26.04` dengan sesi aktif.
3. Putus link tanpa FIN/RST: hanya terdeteksi lewat keepalive (15 s × 3 ≈ 45 s).
4. Keyboard fisik di form/prompt dan pembaca layar.

### Hambatan dan temuan untuk tahap berikutnya

1. **Lab OpenSSH** siap dipakai ulang di tahap 3 (`node scripts/lab-ssh.mjs`). Uji yang mengubah sshd (host key baru, stop service) butuh `sudo` atau `wsl -u root` dengan izin pengguna.
2. **Server dengan beberapa tipe host key.** ssh2 menegosiasikan tipe yang sama secara deterministik. Bila urutan algoritme klien/server berubah, tipe key bisa berbeda dan terbaca sebagai "Host key changed" (blokir palsu yang aman, bukan bypass). Mitigasi bila terjadi: batasi `algorithms.serverHostKey` ke tipe tersimpan.
3. **Format key.** Diuji: OpenSSH ed25519 terenkripsi (aes256-ctr/bcrypt). Belum diuji: RSA PEM lama, ECDSA, PuTTY `.ppk` (ssh2 mendukung sebagian). Key FIDO/sk dan agent (Pageant/OpenSSH agent) tidak didukung di MVP.
4. **keyboard-interactive** (mis. OTP/2FA) belum didukung. Server yang hanya menawarkan metode itu akan gagal dengan pesan "does not accept password sign-in".
5. Hambatan tahap 1 (SAC/code signing, sisa uninstall Squirrel, audit dev dependency) masih berlaku.
6. **Temuan review tahap 2** (dari `/ponytail-review`). Sudah diperbaiki 2026-12-17:
   - (1) **Single-instance lock** per userData (`app.requestSingleInstanceLock`). Instance kedua menyerahkan fokus ke window yang sudah ada lalu keluar, sehingga dua instance tidak bisa saling menimpa `profiles.json`/`host-trust.json`. Akibatnya, `node scripts/e2e-gui.mjs` (tanpa `--user-data-dir`) tidak bisa berjalan selama Simpul Terminal terinstal sedang terbuka.
   - (2) **IPv6 berkurung.** `[::1]` dinormalisasi sebelum `connect`. OpenSSH WSL juga terjangkau lewat `::1` dengan fingerprint yang sama (probe tanpa autentikasi).
   - (3) **Reset.** `JsonFile.moveAside` menolak file yang masih terbaca (atau belum ada) dan error I/O, sehingga `trust:reset`/`profiles:reset` hanya bekerja untuk file rusak atau versi lebih baru.
   - (7) **Rekey.** Key yang terverifikasi saat connect disimpan per koneksi. Pada rekey, key server harus sama persis; file trust tidak dibaca dan pengguna tidak ditanya lagi. Key berbeda saat rekey ⇒ Failed "Host key changed during the session".
   - (4) **Aturan key path** kini diuji di `e2e:ssh`: `profiles.save` dengan `keyPath` yang tidak berasal dari dialog native ditolak dan tidak tersimpan.
   - (5) **Forget saat file trust rusak** kini menampilkan "Host keys unavailable" (tidak ada yang diubah, Connect menampilkan masalah dan tombol reset), bukan "No saved host key". Belum diuji otomatis.
   - (6) Opsi `keepaliveMs` yang tidak terpakai dihapus; keepalive tetap 15 detik.

## Tahap 1: Fondasi + PowerShell lokal (siap ditinjau, 2026-12-16)

PowerShell interaktif berjalan dari aplikasi hasil package dan dari hasil instalasi Squirrel di Windows 11 x64. Belum ada commit. Checkpoint commit menunggu review.

### Versi (terkunci di `package-lock.json`)

| Komponen | Versi | Catatan |
| --- | --- | --- |
| Node / npm (mesin dev) | 26.13.0 / 12.2.1 | `engines.node >= 22.13` |
| Electron | 45.7.0 | exact pin |
| Electron Forge (cli, plugin-vite, maker-squirrel, plugin-fuses) | 8.1.1 | template resmi `--template vite --typescript` dipakai sebagai acuan |
| Vite / rolldown | 8.4.4 / 1.5.1 | |
| React / react-dom | 19.3.1 | |
| TypeScript | 6.0.3 | 7.x tidak dipakai: template Forge 8 memakai ^6 |
| @xterm/xterm / addon-fit | 6.0.0 / 0.11.0 | addon clipboard (OSC 52) dan web-links sengaja tidak dipasang |
| node-pty | 1.1.0 | prebuild N-API `win32-x64`, tanpa kompilasi |
| electron-winstaller | 5.4.4 | |
| oxlint | 1.98.0 | linter bawaan template Forge 8 (bukan ESLint) |
| vitest | 5.1.2 | |

### Keputusan teknis tahap ini

- **Native module tanpa compiler.** Mesin dev tidak punya VS Build Tools/Python. node-pty memuat `prebuilds/win32-x64/*.node` langsung. `rebuildConfig.onlyModules: []` mematikan electron-rebuild. npm 12 memblokir install script secara default: `allowScripts` di package.json **menolak** script node-pty (fallback `node-gyp rebuild`, tidak diperlukan) dan **mengizinkan** electron-winstaller (menyalin 7z.exe untuk `make`). Electron 45 mengunduh binary saat pertama dipakai.
- **Packaging node-pty.** Plugin Vite Forge 8 hanya mengemas `/.vite`. `forge.config.mts` mengganti `packagerConfig.ignore` agar `node_modules/node-pty` ikut (hanya `lib/`, `package.json`, `LICENSE`, `prebuilds/win32-x64` tanpa `.pdb`, ±2,9 MB). `asar.unpack` mengeluarkan seluruh node-pty dari ASAR (`.node`, `conpty.dll`, `OpenConsole.exe` dan worker script harus berada di disk). node-pty di-external di `vite.main.config.mts`.
- **`useConptyDll: true`.** Tanpa opsi ini, `kill()` node-pty memanggil `child_process.fork()`. Karena fuse RunAsNode mati, fork akan menjalankan ulang aplikasi. Dengan conpty.dll bawaan (ditandatangani Microsoft), fork tidak terjadi. `scripts/smoke.mjs` memeriksa tidak ada `SimpulTerminal.exe` yang tersisa.
- **Shell.** Hanya path absolut: `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`. PowerShell 7 opsional: `%ProgramFiles%\PowerShell\7\pwsh.exe` atau alias Store `%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe`. Alias Store dideteksi dengan `lstat` karena `stat/exists` gagal (EACCES pada reparse point). Renderer memilih shell lewat id, bukan path. Variabel `ELECTRON_*` dibuang dari env shell.
- **Batas proses.** Renderer sandboxed tanpa Node (diverifikasi: `require`/`process` undefined). Preload hanya mengekspos `shells.list`, `pty.open/write/resize/ack/close/onData/onExit` dan `clipboard.readText/writeText`. Main memeriksa (1) sender = main frame window aplikasi dengan URL aplikasi, (2) payload (UUID, string ≤ 64 KiB, cols 2–500, rows 1–300, shell id dari daftar tetap), (3) pemilik sesi = webContents pengirim. Lint melarang import Node/native di `src/renderer`, `src/preload` dan `src/shared`.
- **Keamanan window.** `contextIsolation`, `sandbox` + `app.enableSandbox()`, `nodeIntegration: false`, `webSecurity`. Navigasi ke luar, `window.open`, redirect dan webview ditolak. Semua permission ditolak. Menu default dimatikan di build packaged. CSP produksi ada di `index.html` (`default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'` …). `style-src 'unsafe-inline'` diperlukan xterm. CSP dev longgar hanya lewat plugin `vite serve` (`vite.renderer.config.mts`). Fuses: RunAsNode off, NODE_OPTIONS off, inspect off, ASAR integrity on, OnlyLoadAppFromAsar on.
- **Lifecycle sesi.** `SessionRegistry` (`src/main/sessions.ts`): output dibatch 16 ms / 64 KiB, flow control pause > 1 MiB belum di-ack dan resume < 256 KiB. Close/exit membuang listener dan timer satu kali. Sesi ditutup saat tab ditutup, renderer reload/navigasi, renderer crash, webContents hancur dan `before-quit`.
- **Keyboard/paste.** Ctrl+C menyalin bila ada seleksi dan mengirim interrupt bila tidak. Ctrl+Shift+C menyalin. Ctrl+V, Ctrl+Shift+V dan Shift+Insert membaca clipboard lewat main. Event `paste` DOM ditangkap di fase capture, jadi semua jalur paste melewati konfirmasi multiline. Ctrl+Tab/Ctrl+Shift+Tab berpindah tab.
- **Installer.** Squirrel per-user (`%LOCALAPPDATA%\SimpulTerminal`), unsigned (build uji). Data pengguna `%APPDATA%\Simpul Terminal` sengaja dibiarkan saat uninstall (keputusan pengguna). Di tahap 1 folder ini baru berisi cache Chromium.

### Uji yang sudah dijalankan (hasil aktual, Windows 11 Home 10.0.26300 x64)

| Uji | Hasil |
| --- | --- |
| `npm ci` (dari lockfile) | OK, 20 s, tanpa Build Tools |
| `npm run lint` | 0 warning/error. Aturan larangan import Node di renderer diverifikasi dengan file probe |
| `npm run typecheck` | OK (strict, `noUncheckedIndexedAccess`) |
| `npm test` | 27/27: validator payload IPC, guard URL sender/navigasi, registry sesi (kepemilikan, isolasi dua sesi, batching, pause/resume, close idempoten, exit, closeOwner/closeAll), aturan keyboard/paste, chunking UTF-16 |
| `npm run package` | OK, 22 s |
| `npm run smoke` (exe packaged, `--smoke-pty`) | exit 0, output `SIMPUL_PTY_OK é✓` diterima, tidak ada instance tersisa. 5–7,5 s (16,5 s pada run pertama karena pemindaian awal) |
| `npm run make` | OK, 244 s. `out/make/squirrel.windows/x64/SimpulTerminal-Setup.exe` (156.813.824 byte) |
| Install silent `Setup.exe --silent` | exit 0, 21 s. Shortcut Desktop dan Start Menu (`Programs\Simpul Terminal\`) dibuat. Entri Apps: "Simpul Terminal 0.1.0", ikon Simpul |
| Smoke pada exe terinstal (`app-0.1.0\SimpulTerminal.exe`) | exit 0 |
| `node scripts/e2e-gui.mjs` (GUI via DevTools protocol) pada exe packaged dan exe terinstal | 21/21 pada keduanya: tanpa Node di renderer, CSP memblokir inline script, Open PowerShell → Running, `Get-Location` → `C:\Users\Daniel`, output Unicode `Selamat pagi — café ✓ ñ`, Ctrl+C menghentikan `ping -t`, resize window → `$Host.UI.RawUI.WindowSize.Width` 121→74, paste 2 baris meminta konfirmasi, Cancel tidak mengirim apa pun, fokus kembali ke terminal, paste 1 baris langsung masuk, paste multiline yang diterima menjalankan kedua baris, dua tab tidak bertukar output, menutup tab memindah fokus, menutup tab menghentikan powershell/OpenConsole, tab PowerShell 7 (alias Store) menjalankan pwsh 7, menutup window menghentikan semua shell dan aplikasi |
| Hentikan paksa main process (`taskkill /F`) dengan satu tab hidup | Tidak ada proses tersisa (OpenConsole, powershell dan proses Electron lain ikut berakhir) |
| `npm start` (dev) | Renderer tampil dengan CSP dev, tab PowerShell Running, keluar bersih |
| Screenshot 1280×800 (viewport 1264×761, scale 100%) | Empty state, dua tab dan dialog paste sesuai token DESIGN.md. Ikon exe 32 px terbaca |
| Uninstall (`Update.exe --uninstall`) | exit 0. Shortcut Desktop, shortcut Start Menu dan entri Apps hilang. **Sisa**: lihat hambatan 2 |
| `npm audit --omit=dev` | 0 kerentanan pada dependency runtime |

Satu dari beberapa run e2e awal tepat setelah build baru menghasilkan 18/21 (detail kegagalan terpotong). Tiga run berikutnya dan dua run pada build lain 21/21. Dugaan: startup pertama yang lambat memicu timeout. Perhatikan bila muncul lagi.

### Uji manual yang belum dijalankan

1. Pengetikan dan seleksi dengan mouse dan keyboard sungguhan (uji otomatis memakai input DevTools protocol, bukan keyboard fisik): klik kanan, seleksi drag lalu Ctrl+C, Shift+Insert, Ctrl+Tab.
2. Scale Windows 125% dan 150%, serta maximize/snap.
3. Ikon di Explorer pada 16 px dan di taskbar/Alt+Tab.
4. Instalasi di Windows bersih/VM (hanya diuji di mesin dev).
5. Startup window dan pemakaian memori belum diukur. Waktu smoke (5–7,5 s) sudah termasuk start PowerShell dan bukan angka startup UI.
6. Pembaca layar (live region status tab, label tombol).

Langkah cepat: `npm run make` → jalankan `out\make\squirrel.windows\x64\SimpulTerminal-Setup.exe` → buka dari Start Menu → **Open PowerShell** → `Get-Location` → `ping -t 127.0.0.1` lalu Ctrl+C → paste dua baris (harus muncul dialog) → buka tab kedua → tutup kedua tab → cek `Get-Process powershell` di terminal lain (tidak ada yang baru) → uninstall dari Settings › Apps.

### Hambatan dan temuan untuk tahap berikutnya

1. **Smart App Control (SAC).** Saat SAC aktif, Windows memblokir binary tanpa tanda tangan dan tanpa reputasi: rolldown (Vite 8) dan oxlint tidak bisa dimuat, dan `SimpulTerminal.exe`/`Setup.exe` hasil build (hash baru) juga diblokir. node-pty dan `electron.exe` bawaan npm lolos. Di mesin dev ini SAC sudah dimatikan oleh pengguna. **Pengguna akhir dengan SAC aktif tidak akan bisa menjalankan build unsigned.** Code signing perlu diputuskan sebelum distribusi.
2. **Sisa uninstall Squirrel.** Setelah `--uninstall`, folder `%LOCALAPPDATA%\SimpulTerminal` masih berisi `Update.exe`, `.dead`, `app-0.1.0\squirrel.exe` dan `v8_context_snapshot.bin` (±4,8 MB), ditambah folder Start Menu kosong. Penghapusannya tidak dijadwalkan saat reboot. Sisa ini perilaku Squirrel.Windows yang dikenal dan dihapus manual pada uji ini. Putuskan di tahap 4: terima dan dokumentasikan, atau ganti maker (MSIX/WiX).
3. **Audit dev dependency.** `tar` dan `glob` di bawah electron-winstaller/rimraf memiliki advisory (moderate/high). Perbaikan otomatis menurunkan maker-squirrel ke 7.3.0 sehingga tidak diterapkan. Hanya dipakai saat build, tidak ikut ke aplikasi.
4. **Nama proses `OpenConsole.exe` dipakai juga oleh Windows Terminal.** Script uji harus mengidentifikasi proses lewat path atau baseline, jangan lewat nama. `scripts/e2e-gui.mjs` memakai baseline.
5. Template Forge 8 memakai oxfmt untuk format. oxfmt tidak dipasang (binding native-nya gagal saat scaffold) dan formatter tidak menjadi gate.
6. Tahap 2 akan menambah ssh2 (JS murni, binding opsional `cpu-features` boleh gagal) dan mengisi `src/main` dengan store, trust dan ssh sesuai rencana. Tombol **New Host** dan **Search hosts** saat ini nonaktif dengan tooltip.
