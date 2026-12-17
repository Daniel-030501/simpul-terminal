# Desain Simpul Terminal

## Identitas

Nama aplikasi **Simpul Terminal**. Simpul mengacu pada titik yang menghubungkan dan mengelompokkan server. Ikonnya membentuk huruf S sebagai satu jalur dengan titik akhir. Gunakan aset resmi proyek untuk title bar, installer, dan halaman About. Logo harus terbaca pada ikon Explorer 16–32 px.

## Jendela utama

- Gunakan title bar Windows standar pada MVP. Jaga tombol minimize, maximize, close, snapping, dan area drag tetap natural.
- Sidebar 236–272 px di kiri berisi Search hosts, grup, dan daftar profil. Host dipilih lewat klik, tersambung lewat Enter atau aksi Connect. Tampilkan alias serta username/host secara ringkas. Grup seperti Lab, Linux, dan Windows boleh dipakai dalam fixture.
- Baris tab di atas terminal. Tab menampilkan nama profil, status dengan teks atau ikon berlabel, dan Close. Saat penuh, tab dapat digulir atau dibuka melalui menu overflow. Terminasi tab aktif menggeser fokus ke tab terdekat.
- Area terbesar milik terminal. Panel SFTP hanya ditampilkan atas aksi pengguna dan dapat disembunyikan. Status koneksi berada pada status bar atau dalam tab, sesuai tindakan yang tersedia.
- Empty state cukup dengan dua aksi, New Host dan Open PowerShell. Di form profil, field Host, Port, Username, dan Authentication menggunakan label nyata dan pesan yang dapat ditindaklanjuti. Contoh error “Connection timed out” dan aksi “Reconnect”.

## Tampilan dan interaksi

| Token | Nilai |
| --- | --- |
| Window | #171D1C |
| Sidebar | #202725 |
| Terminal | #111615 |
| Surface | #27302D |
| Border | #35423D |
| Text | #EAF0EC |
| Muted text | #AAB8B0 |
| Accent and focus | #9DE0C0 |
| Warning | #F0C279 |

Gunakan Segoe UI Variable dengan fallback Segoe UI untuk kontrol. Gunakan JetBrains Mono (dibundel di aplikasi, lisensi OFL-1.1) dengan fallback Cascadia Mono lalu Consolas untuk terminal dan teks monospace (path, fingerprint, preview paste). Ligature tidak dipakai di terminal. Mulai pada 13–14 px, padding 8–12 px, dan pemisah tipis. Batasi corner radius kontrol ke 4–6 px.

Pakai warna mint untuk action utama, keyboard focus dan indikator kecil. Gunakan layer datar, teks pendek, dan outline fokus konsisten. Tinggalkan dekorasi bergaya landing page seperti kartu besar, banner, gradient ungu, header promosi, ilustrasi di area kerja dan badge berulang. Inspirasi dari kebiasaan kerja administrator, dengan aset dan layout Simpul sendiri.

Jaga urutan Tab dan shortcut supaya input terminal tetap benar. Label semua ikon interaktif, gunakan live region untuk perubahan status penting, dan pakai teks selain warna untuk error atau keberhasilan. Kembalikan fokus ke kontrol pemicu setelah dialog ditutup. Uji dengan mouse dan keyboard pada tema gelap.
