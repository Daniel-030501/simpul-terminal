# Spesifikasi produk

Simpul Terminal adalah aplikasi desktop Windows untuk administrator yang rutin membuka beberapa sesi ke server Linux dan Windows. Alur utama adalah menemukan profil, membuka sesi, berpindah tab, dan bila perlu memindahkan file di koneksi yang sedang aktif.

## MVP dan kriteria penerimaan

| Bagian | Hasil yang bisa diuji |
| --- | --- |
| Workspace | Profil punya nama, host, port, user, pilihan autentikasi dan grup. Profil bisa dibuat, diedit, dicari, dan dihapus. Profil muncul lagi setelah restart. Hapus profil tidak menghentikan sesi aktif tanpa konfirmasi. |
| PowerShell | Tab lokal dapat menjalankan PowerShell bawaan Windows. Deteksi PowerShell 7 secara opsional. Resize dan Ctrl+C bekerja. Menutup tab memutus PTY dan listeners. |
| SSH | Terminal bisa membuka sesi interaktif ke OpenSSH lab dengan password dan private key ber-passphrase. Dua sesi bisa berjalan bersamaan tanpa bertukar input atau output. |
| Host key | Koneksi pertama menampilkan fingerprint SHA256 yang dapat dibandingkan dengan konsol server. Reject membatalkan koneksi. Setelah restart key yang sama diterima. Key berubah diblokir sebelum autentikasi sampai pengguna mereset trust secara eksplisit dan membuat koneksi baru. |
| Lifecycle | Status connecting, connected, disconnected dan failed terbaca. Timeout, pembatalan, penghentian dari server dan reconnect manual bekerja dengan sesi baru yang bersih. Merestart aplikasi mengembalikan profil tanpa otomatis login. |
| Keyboard dan teks | Tab/fokus terlihat, klik kembali ke terminal memulihkan fokus, Unicode Indonesia tampil, Ctrl+C tetap mengirim interrupt saat tidak ada seleksi, paste multiline meminta konfirmasi. Resize tidak memotong input. |
| SFTP | Panel pada sesi SSH aktif bisa list folder, upload, download, menampilkan progres, dan membatalkan. Overwrite butuh konfirmasi. Transfer terputus membersihkan file sementara sejauh endpoint masih dapat dijangkau. |
| Distribusi | Paket x64 menghasilkan installer .exe dan ikon. Install, jalankan PowerShell/SSH pada hasil install, dan uninstall di Windows bersih. Uji ini memvalidasi native module di hasil packaging. |

Uji minimum untuk desktop pada 1280×800, zoom/scale Windows 125% dan 150%, serta dengan dua tab aktif. Gunakan Ubuntu OpenSSH untuk lab wajib. Tambahkan uji interoperabilitas Windows Server jika tersedia.

## Setelah MVP

Split panes, WSL, SSH agent, jump host, dan local port forwarding masuk tahap berikutnya sesuai kebutuhan. Tetapkan ketentuan trust dan lifecycle sebelum menambah jump host atau forward. RDP, VNC, X11, serial, cloud sync, dan update otomatis tidak masuk MVP. SSH ke Windows Server memerlukan OpenSSH Server yang aktif.

## Keputusan teknis awal

- Mulai dengan satu aplikasi desktop dan penyimpanan JSON berversi. Jika pembaruan profil mengalami write bersamaan, main menyerialkan penulisan dan mengganti file dengan file sementara di direktori yang sama. Semua file pengguna berada di app data.
- Kunci host diikat ke endpoint (host dan port), bukan nama profil. Jangan mengaktifkan ulang algoritme SSH lawas sebagai solusi default.
- Penggunaan Electron membuat stack TypeScript konsisten dan mempercepat pembuatan terminal. Catat ukuran installer, memori, dan startup di Windows sebelum memberi target kinerja.
- Penyimpanan kredensial persisten perlu keputusan tersendiri. Jika kelak digunakan, evaluasi Electron safeStorage/DPAPI, dengan pesan kegagalan yang jelas dan tanpa fallback plaintext. Dokumentasikan batas perlindungan untuk proses lain yang berjalan sebagai pengguna Windows yang sama.
- Installer pengujian boleh unsigned dan diberi label. Signing executable dan installer dilakukan sebelum distribusi publik dengan proses yang sesuai pemilik proyek.
