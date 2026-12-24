# Phase 2 — Image AI Processing

**Status: selesai di checkout aplikasi, teruji di lingkungan terisolasi.** Belum diterapkan ke produksi. Baseline sebelum implementasi: `76b1cc7`.

## Batas fase

- **Mulai:** setelah Phase 1 (isolasi core storage) selesai. Upload dan pengelolaan file harus tetap berfungsi tanpa modul AI, worker, Redis, atau layanan inferensi. Batas ini tetap berlaku sepanjang Phase 2.
- **Cakupan:** gambar saja. Dari upload yang berhasil, sistem menentukan task yang diizinkan, membuat job, menyiapkan input, lalu memvalidasi dan menyimpan hasil worker. Fase ini juga mencakup status dan pengelolaan siklus hidup job serta hasilnya.
- **Selesai:** semua butir A–E tercentang dan ada bukti pengujian pada bagian E. Job yang bisa diambil worker saja belum cukup. Penggunaan hasil untuk pencarian, pengelompokan, atau Gallery bukan syarat kelulusan.

Checklist ini adalah batas kesepakatan Phase 2. Perubahan cakupan memerlukan persetujuan baru.

## Alur yang harus terbukti

Setelah upload berhasil, gambar langsung bisa diakses tanpa menunggu AI. Jika AI nonaktif atau tidak ada task yang diizinkan, tidak ada job otomatis. Jika aktif, setiap task yang diizinkan masuk antrean secara independen, tanpa harus menunggu hasil klasifikasi umum. Jika worker yang cocok sedang offline, job tetap menunggu.

Worker mengambil job dan menerima input gambar sesuai kebutuhan task. Orchestrator memvalidasi hasil dan menyimpan **hasil aktual, bukan hanya hash**, dalam `ai_jobs.result` (JSON) di MySQL. Setiap hasil terhubung dengan file, task, model, dan revision.

| Task | Hasil yang disimpan |
| --- | --- |
| `image.classification` | Label dan skor keyakinan |
| `image.embedding` | Vektor gambar |
| `face.analysis` | Koordinat, skor keyakinan, dan vektor untuk setiap wajah yang terdeteksi |
| `image.object_detection` | Label objek, koordinat, dan skor keyakinan |
| `image.ocr` | Teks hasil ekstraksi, termasuk spasi dan baris baru |
| `image.caption` | Deskripsi gambar |

## Definition of Done

### A. Fondasi dan worker

- [x] AI terisolasi dari core dan bersifat opsional.
- [x] Keenam tipe job pada tabel didukung.
- [x] Worker dapat didaftarkan dan diautentikasi.
- [x] Banyak worker didukung. Satu kredensial dapat memiliki beberapa kombinasi eksplisit `(task, modelId, modelRevision)`.
- [x] SDK worker tidak terikat pada model tertentu.
- [x] Worker dapat mengambil job dari antrean terdistribusi hanya untuk kombinasi yang diizinkan.
- [x] Lease, heartbeat, percobaan ulang, dan pemulihan saat worker terputus tersedia.
- [x] Orchestrator memvalidasi hasil sesuai kontrak setiap task.
- [x] Hasil aktual keenam task disimpan di MySQL.
- [x] Admin dapat membuat job secara manual dan memproses koleksi yang sudah ada (backfill).
- [x] Enqueue berulang tidak menggandakan job untuk kombinasi file, task, model, dan revision yang sama.

### B. Pemrosesan otomatis

- [x] Upload gambar yang berhasil otomatis membuat job sesuai kebijakan, tanpa menunda akses ke gambar.
- [x] Setiap tipe job dapat diaktifkan atau dinonaktifkan secara independen.
- [x] Model dan revision default dapat dipilih per task.
- [x] Pemrosesan otomatis memerlukan persetujuan, dengan persetujuan terpisah untuk analisis wajah. Izin manual tidak otomatis menjadi izin berkelanjutan.
- [x] Job yang terlewat karena sistem berhenti setelah upload dapat dipulihkan tanpa duplikasi.
- [x] Kebijakan pemrosesan ulang ketika model atau revision berubah telah ditetapkan dan diterapkan.

### C. Penyiapan input gambar

- [x] Akses worker ke gambar dibatasi pada job dengan lease yang sah.
- [x] Metadata dihapus dari gambar yang dikirim ke worker.
- [x] Preview WebP hingga 384 piksel tersedia.
- [x] Resolusi input mengikuti task: `preview-1536` untuk OCR dan analisis wajah, `preview-384` untuk empat task lainnya. Angka tersebut adalah batas sisi terpanjang; gambar kecil tidak diperbesar.
- [x] Input beresolusi lebih tinggi tetap memerlukan sesi dan lease yang sah, diperiksa lagi sebelum pengiriman. Server hanya mengirim hasil enkode ulang WebP tanpa metadata, maksimal 2 MiB; gambar asli tidak dikirim atau ditulis ke disk.

### D. Pengelolaan dan pemantauan

- [x] Admin dapat mengelola worker.
- [x] Status job dapat dipantau.
- [x] Job gagal dapat dicoba ulang secara manual.
- [x] Status keenam task dapat diperiksa per gambar.
- [x] Job yang sudah selesai dapat diproses ulang secara eksplisit.
- [x] Job yang masih mengantre dapat dibatalkan.
- [x] Hasil AI dapat dihapus tanpa menghapus gambar asli.

### E. Verifikasi

- [x] Worker sintetis berhasil menjalankan alur keenam task.
- [x] Isi hasil aktual keenam task telah diperiksa langsung di MySQL.
- [x] Pemulihan worker dan isolasi kredensial telah diuji.
- [x] Uji end-to-end membuktikan alur otomatis dari upload sampai hasil tersimpan, termasuk bahwa task yang tidak diizinkan tidak dijalankan.
- [x] Keenam task telah diuji dengan model AI nyata melalui worker eksternal. Model tidak harus dibundel atau menjadi dependensi 9Drive.

**Bukti pengujian** (jalankan dari root aplikasi):

- `bash e2e/run.sh core`: migrasi MySQL, upload S3, unduh identik dan Gallery tanpa modul AI.
- `bash e2e/run.sh ai`: uji browser untuk persetujuan terpisah, upload otomatis, task yang ditolak, ukuran WebP 384/1536, lease, pembatalan, pemrosesan ulang, penghapusan hasil, serta pemeriksaan SQL. Uji pemulihan checkpoint dan pergantian revision: `backend/tests/ai/automation.test.ts`.
- [`bash e2e/run.sh real`](../worker/examples/real_models/README.md#isolated-upload-to-mysql-test): setelah Redis dihentikan, worker Python terpisah mengambil job lewat TLS untuk tiga gambar uji publik/lokal. MobileNetV2, CLIP, YOLOX-S, YuNet + SFace, dan Tesseract menghasilkan enam output yang disimpan di MySQL. Caption dipilih CLIP dari daftar kalimat, bukan dibuat bebas.

Model atau revision baru hanya berlaku untuk upload berikutnya. Gunakan backfill untuk koleksi lama. Menonaktifkan task membatalkan antrean otomatis terkait, bukan job manual; lease aktif dapat selesai. Lihat [aturan pemrosesan](core-and-ai.md#upload-processing-and-consent).

## Di luar Phase 2

- Qdrant dan pengindeksan vektor.
- Pencocokan wajah, clustering, dan pengelompokan People.
- Pencarian semantik.
- Smart albums dan integrasi hasil AI ke Gallery.
- Pemrosesan video.

Referensi teknis: [isolasi core dan AI](core-and-ai.md) · [kontrak worker](../contracts/worker/v1/PROTOCOL.md).
