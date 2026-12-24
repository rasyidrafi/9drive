# Phase 3 — Vector Infrastructure & Indexing

**Status: selesai dan teruji di stack terisolasi, belum diterapkan ke produksi.** Phase 3 mengukur kemiripan gambar dan wajah. Fase ini tidak menentukan apakah dua wajah adalah orang yang sama.

## Batas fase

- **Mulai:** setelah [Phase 2 — Image AI Processing](phase-2-image-ai-processing.md) memenuhi Definition of Done. Masukannya adalah hasil `image.embedding` dan `face.analysis` yang sudah divalidasi dan disimpan di MySQL. Phase 3 tidak menjalankan inferensi.
- **Cakupan:** validasi vektor untuk pengindeksan, pemisahan ruang embedding, sinkronisasi ke Qdrant, pencarian berdasarkan kemiripan, pemeliharaan indeks, isolasi data, dan pemantauan.
- **Selesai:** semua butir Definition of Done tercentang dan terverifikasi. Layanan internal dapat mengembalikan hingga N gambar atau wajah terdekat beserta skor kemiripannya, tanpa menyimpulkan identitas atau membentuk kelompok.

Checklist ini adalah batas kesepakatan Phase 3. Perubahan cakupan memerlukan persetujuan baru.

## Alur yang harus terbukti

1. Orchestrator membaca hasil yang sudah tersimpan di `ai_jobs.result`. **MySQL tetap menjadi sumber data utama.** Qdrant adalah indeks turunan yang dapat dibangun ulang.
2. Setiap hasil `image.embedding` menghasilkan satu entri gambar. Setiap wajah dalam `face.analysis` menghasilkan satu entri wajah yang dapat ditelusuri ke gambar dan hasil asalnya. Jika tidak ada wajah, tidak ada entri wajah.
3. Sebelum mengindeks, sistem memeriksa validitas vektor dan ruang embedding yang sesuai. Vektor gambar dan wajah selalu terpisah. Model atau revision berbeda tidak dianggap kompatibel hanya karena jumlah dimensinya sama.
4. Sistem menyinkronkan entri ke Qdrant yang di-host sendiri. Jika Qdrant tidak tersedia, core dan Phase 2 tetap berfungsi. Setelah Qdrant pulih, indeks dapat mengejar perubahan dari MySQL tanpa inferensi ulang.
5. Berdasarkan satu gambar atau satu wajah, layanan internal mencari hingga N kandidat terdekat dalam ruang embedding yang kompatibel dan hanya dari data yang boleh diakses pemiliknya. Hasilnya berupa referensi kandidat dan skor kemiripan, bukan keputusan identitas.

## Definition of Done

### A. Integrasi dan pengindeksan

- [x] Qdrant dapat diaktifkan secara opsional. Menonaktifkannya atau menghentikan layanannya tidak mengganggu core maupun pemrosesan dan penyimpanan hasil Phase 2.
- [x] Vektor gambar yang valid otomatis terindeks, baik dari hasil yang sudah ada maupun hasil baru.
- [x] Setiap vektor wajah yang valid otomatis terindeks secara terpisah. Kasus tanpa wajah dan banyak wajah dalam satu gambar teruji.
- [x] Validasi menolak vektor yang tidak sesuai dengan ruang embedding tujuan. Pencarian tidak membandingkan jenis vektor, model, atau revision yang tidak kompatibel.

### B. Pencarian kemiripan dan privasi

- [x] Dari satu gambar, layanan internal dapat mengembalikan hingga N gambar terdekat beserta skor, diurutkan dari yang paling mirip.
- [x] Dari satu wajah, layanan internal dapat mengembalikan hingga N wajah terdekat beserta skor, tanpa menetapkan identitas.
- [x] Isolasi antar-user terverifikasi untuk kedua jenis pencarian. Pengguna tidak dapat memilih data milik pengguna lain sebagai acuan maupun menerima hasil milik pengguna lain.

### C. Sinkronisasi, pemulihan, dan pemantauan

- [x] Perubahan hasil di MySQL memperbarui indeks tanpa duplikasi. Pemrosesan ulang yang menghasilkan lebih sedikit wajah tidak meninggalkan entri wajah lama.
- [x] Penghapusan hasil AI atau penghapusan permanen file menghapus entri terkait. Data yang tidak lagi boleh diakses tidak muncul dalam pencarian, sekalipun sinkronisasi tertunda.
- [x] Setelah gangguan Qdrant, perubahan yang tertunda dapat disinkronkan kembali tanpa kehilangan atau menggandakan entri.
- [x] Indeks dapat dibangun ulang sepenuhnya dari MySQL tanpa mengunduh gambar asli atau menjalankan inferensi ulang.
- [x] Kesehatan Qdrant, progres pengindeksan, serta entri tertunda atau gagal dapat dipantau.

## Bukti verifikasi

- `bash e2e/run.sh core`: migrasi dan fungsi penyimpanan tanpa layanan AI.
- `bash e2e/run.sh vector`: uji browser untuk persetujuan terpisah, dua pemilik dan satu pengguna non-admin, ranking dan batas hasil, revisi berbeda dengan dimensi sama, penolakan dimensi salah, banyak/nol wajah, penyusutan jumlah wajah, Trash dan penghapusan permanen. Saat Qdrant dan Redis berhenti, upload dan penyimpanan hasil tetap berhasil. Setelah pemulihan dan setelah volume indeks dikosongkan, jumlah titik diverifikasi langsung di Qdrant: 11 untuk pemilik pertama dan 5 untuk pemilik kedua.
- `bash e2e/run.sh vector-real`: model CPU eksternal menghasilkan embedding CLIP 512 dimensi dan SFace 128 dimensi melalui worker TLS. Setelah opt-in, hasil lama dan baru masuk ke indeks. Kedua pencarian menemukan salinan gambar uji dengan skor kosinus mendekati 1, tanpa menyimpulkan identitas.
- [Konfigurasi, API internal, pemantauan, dan prosedur pemulihan](vector-index.md). Hanya profil yang dikonfigurasi dan mendapat izin pemilik yang masuk indeks. Persetujuan untuk pemrosesan Phase 2 tidak otomatis memberikan izin pengindeksan.

## Di luar Phase 3

- Keputusan bahwa dua wajah mewakili orang yang sama, termasuk penetapan ambang identitas.
- Face grouping, clustering, dan pengelolaan People.
- Pencarian semantik berbasis teks.
- Integrasi hasil ke Gallery.
- Pemrosesan video.

**Contoh batas:** Phase 3 boleh mengembalikan wajah B sebagai kandidat terdekat untuk wajah A dengan skor 0,94. Skor itu bukan probabilitas bahwa keduanya orang yang sama. Keputusan untuk menggabungkan A dan B berada di fase berikutnya.
