# Phase 4 — Face Grouping & People Management

**Status: implementasi fungsional tersedia dan diuji di stack terisolasi; Phase 4 belum ditutup.** Mesin keputusan diuji dengan geometri sintetis. Belum ada dataset evaluasi wajah berizin yang disepakati atau target kualitas numerik untuk kalibrasi model nyata. Karena itu tidak ada ambang otomatis bawaan untuk SFace. Checklist yang belum dicentang tetap menjadi syarat penyelesaian, bukan pengecualian. Phase 5 dan seterusnya tidak dibahas.

## Bukti dan batas verifikasi

- [Panduan People](people.md): konfigurasi, kebijakan izin, aturan keputusan, API, penyimpanan, reset, pemulihan, dan perintah reproduksi. [Protokol evaluasi](people-evaluation.md): pemisahan data dan cara menghitung metrik.
- `bash e2e/run.sh core`: migrasi dari database kosong, S3, browser, Gallery, dan isolasi tanpa modul AI. `bash e2e/run.sh people`: mencakup alur Phase 2 dan 3, dua pemilik dan satu pengguna biasa, operasi manual, konflik versi dan merge, undo, penghentian Qdrant, penulisan saat offline, restart API sebelum Qdrant pulih, rebuild volume kosong, reset, lalu pengelompokan dan review lewat browser. Trash, restore, penarikan izin indeks, pemrosesan ulang, dan penghapusan diverifikasi dari API. Browser seluler memeriksa paginasi dengan 48 observasi tambahan, seleksi keyboard, fokus dialog, dan Escape.
- Geometri `fixture/v2`, dimensi 3, `accept=0.95`, `review=0.8`, `margin=0.05` **khusus stack sintetis**. Uji `backend/tests/ai/people-workflow.test.ts` memindahkan 8 dari 100 observasi dan memverifikasi observasi baru yang berbeda berubah dari belum dikelompokkan menjadi Budi. Uji browser menolak saran Andi dan alur API mengonfirmasi Budi. Ini membuktikan mekanisme, bukan peningkatan akurasi populasi.
- `NINE_DRIVE_REAL_MODELS_DIR=/absolute/path/to/models bash e2e/run.sh people-real`: enam model eksternal melalui TLS. SFace `opencv-zoo/yunet-sface`, revision `2023mar-2021dec`, dimensi 128. Dua salinan satu gambar uji diproses sebelum dan sesudah opt-in. Browser memeriksa crop privat, pemilihan massal, pembuatan grup, viewer, rename dari layar seluler, dan undo. **Tidak** ada keputusan otomatis memakai data ini dan kedua salinan tidak dianggap dua sampel independen.
- `scripts/verify.sh core` dan `scripts/verify.sh ai` pada salinan bersih: 113 backend core, 106 frontend core, 160 backend AI, 38 frontend AI, 10 SDK Python lulus; satu suite MySQL dilewati di runner lokal dan dijalankan terpisah di database sekali pakai. Uji SQL memverifikasi pemindaian bersamaan, penolakan keputusan usang saat revisi berubah, pergantian urutan wajah, hasil kosong, dan pencabutan izin. Pengujian ini bukan benchmark koleksi besar.
- Analisis ulang: observasi lama langsung tidak aktif. Hasil baru diproses sebagai observasi baru, tanpa pewarisan nama berdasarkan slot. Kandidat ambigu dengan bukti yang cukup masuk Review; tanpa kalibrasi atau bukti yang cukup, observasi masuk Unassigned. Verifikasi lengkap perpindahan antar-revision dengan model nyata masih terbuka.
- Gerbang tersisa: sepakati dataset, minimum sampel, baseline, dan target sebelum memilih ambang model nyata. Jalankan evaluasi berpasangan serta E2E model terkalibrasi dengan foto dari sesi berbeda. Jangan menyatakan peningkatan akurasi berdasarkan duplikat atau vektor sintetis.

## Tujuan dan batas fase

Pengguna dapat menemukan foto seseorang di koleksi pribadinya, memperbaiki kesalahan pengelompokan, dan menggunakan koreksi tersebut untuk membantu pencocokan foto berikutnya. Sistem mengelompokkan wajah berdasarkan bukti kemiripan dalam koleksi pemilik, bukan mengidentifikasi seseorang dari sumber eksternal. Nama hanya diberikan oleh pengguna.

- **Mulai:** [Phase 2 — Image AI Processing](phase-2-image-ai-processing.md) menyediakan hasil `face.analysis` yang tervalidasi di MySQL. [Phase 3 — Vector Infrastructure & Indexing](phase-3-vector-infrastructure-and-indexing.md) menyediakan pencarian kandidat wajah yang kompatibel dan terisolasi per pemilik.
- **Selesai:** alur upload → pengelompokan → People → koreksi → pencocokan foto baru → pemulihan terbukti melalui UI, API, pengujian kualitas, dan pengujian end-to-end. Keputusan manual dipertahankan selama sumbernya masih sah dan dapat dipetakan dengan aman.
- **Prinsip utama:** lebih baik wajah orang yang sama sementara terpisah daripada wajah dua orang berbeda tergabung secara keliru. Jika bukti tidak cukup, biarkan wajah belum dikelompokkan atau tawarkan untuk ditinjau.

## Contoh penerimaan utama

1. Pemilik mengizinkan analisis wajah, pengindeksan biometrik, dan pengelompokan People secara terpisah. Ia mengunggah koleksi berisi foto individu dan foto grup. Sebagian foto lama sudah memiliki hasil analisis.
2. Sistem membentuk kelompok tanpa nama untuk wajah dengan bukti kuat. Pengguna menamai salah satunya **Andi**. Memberi nama kelompok tidak berarti mengonfirmasi setiap anggotanya.
3. Dari 100 wajah di kelompok Andi, pengguna memilih 8 wajah yang sebenarnya milik **Budi** dan memindahkannya ke Person Budi atau membuat Person baru. Unit koreksi adalah **wajah**, bukan seluruh foto. Wajah lain pada foto yang sama tidak ikut pindah.
4. Kedelapan wajah menjadi contoh positif terkonfirmasi untuk Budi dan ditolak untuk Andi. Jumlah foto unik, sampul, dan timeline keduanya diperbarui. Sistem tidak memasukkan kembali kedelapan wajah itu ke Andi secara otomatis.
5. Ketika foto baru masuk, sistem mempertimbangkan contoh yang dikonfirmasi dan ditolak. Jika Andi dan Budi masih sama-sama masuk akal, sistem meminta tinjauan alih-alih memaksakan pilihan. Satu penolakan tidak menjadi larangan untuk semua wajah yang mirip.
6. Pengguna dapat membatalkan koreksi yang salah. Setelah restart atau rebuild, profil dan keputusan yang berlaku tetap konsisten. Perbaikan pada **foto lain yang belum dikoreksi** diukur secara terpisah dari keberhasilan mengingat delapan koreksi tersebut.

## Kontrak data dan keputusan

| Konsep | Perilaku yang wajib dipertahankan |
|---|---|
| Person | Entitas privat milik satu pengguna dengan ID stabil, nama opsional, status visibilitas, dan sampul. Dua Person boleh memiliki nama sama. Nama bukan kunci identitas. |
| Observasi wajah | Satu wajah dari satu versi hasil analisis. Dapat ditelusuri ke pemilik, file, job, versi hasil, slot, dan ruang embedding. Slot saja tidak stabil setelah analisis ulang. |
| Keanggotaan | Satu observasi aktif memiliki paling banyak satu Person aktif. Bedakan penempatan otomatis, konfirmasi manual, dan belum dikelompokkan. Satu foto dapat muncul pada beberapa Person. |
| Feedback | Keputusan pemilik atas pasangan observasi–Person, termasuk konfirmasi, penolakan, pemindahan, dan pembatalan. Simpan asal dan urutan perubahan agar keputusan efektif dapat direkonstruksi. |
| Profil adaptif | Referensi positif dan negatif yang masih sah, dipisahkan menurut pemilik dan ruang embedding. Dapat dibangun ulang tanpa melatih ulang model. |
| Kandidat review | Saran yang belum diputuskan. Bukan konfirmasi, tidak otomatis menjadi contoh tepercaya, dan dapat kedaluwarsa ketika data berubah. |

**Sumber kebenaran:** MySQL menyimpan hasil analisis, Person, keputusan pengguna, dan relasi yang diperlukan untuk pemulihan. Qdrant tetap indeks turunan untuk mencari kandidat, bukan tempat penyimpanan nama atau satu-satunya salinan feedback. Ikuti [kontrak indeks Phase 3](vector-index.md).

**Urutan prioritas:** hak akses dan izin yang masih berlaku → keputusan manual efektif → bukti dari profil adaptif → saran otomatis. Konflik yang tidak dapat diselesaikan dengan aman masuk review. Skor kosinus bukan probabilitas identitas. Tidak ada satu threshold universal untuk semua model.

## Definition of Done

### 4A. Face Grouping Engine

- [x] Hanya observasi wajah valid dari file aktif milik pengguna yang memenuhi seluruh syarat izin yang diproses. Hasil tanpa wajah tidak membuat Person kosong.
- [x] Koleksi lama dapat diproses dari hasil yang sudah tersimpan tanpa mengunduh ulang file asli atau menjalankan inferensi ulang. Progres dapat dilanjutkan setelah interupsi.
- [x] Hasil baru diproses secara incremental di background tanpa menahan upload, akses file, atau penyelesaian job Phase 2.
- [x] Kandidat berasal dari ruang `face.analysis` yang sama persis: pemilik, model, revision, dan dimensi. Tidak membandingkan vektor berbeda ruang sekalipun panjangnya sama.
- [x] Aturan membuat kelompok awal, menambahkan wajah ke kelompok yang ada, dan mempertahankan wajah tanpa kelompok didokumentasikan serta diuji. Wajah tanpa bukti memadai tidak dipaksa masuk ke Person terdekat.
- [ ] Keputusan membedakan bukti kuat, ambigu, dan tidak memadai. Ambang dan selisih minimum antarkandidat dikalibrasi per ruang menggunakan prosedur 4F. Ruang tanpa kalibrasi tidak melakukan penggabungan otomatis.
- [x] Kemiripan berantai A–B dan B–C tidak otomatis menggabungkan A dan C. Satu contoh keliru tidak cukup untuk menggabungkan dua Person yang sudah dikonfirmasi pengguna.
- [x] Pada foto grup, setiap wajah dievaluasi sendiri. Konflik ketika beberapa wajah pada foto yang sama mengarah ke satu Person tidak diselesaikan dengan penggabungan paksa.
- [x] Pemrosesan berulang, retry, dan dua proses yang menangani hasil sama tidak menggandakan observasi, keanggotaan, Person, atau kandidat review.

### 4B. People Data Management

- [x] Pengguna dapat melihat kelompok tanpa nama, memberi atau mengubah nama, dan membuat Person baru dari satu atau beberapa wajah yang dipilih. Perubahan nama tidak mengubah ID atau bukti pencocokan.
- [x] Setiap Person memiliki daftar wajah dan daftar foto unik. Dua observasi dari satu file tidak menggandakan jumlah foto atau entri timeline untuk Person yang sama.
- [x] Sampul dipilih otomatis dari wajah yang masih boleh diakses. Pengguna dapat memilih sampul manual, mengembalikannya ke otomatis, dan memperoleh pengganti yang aman bila sumber hilang.
- [x] **Merge:** pengguna memilih Person tujuan, melihat dampaknya, dan mengonfirmasi. Nama, sampul, referensi, dan konflik feedback ditangani eksplisit. Merge tidak diam-diam menghapus penolakan atau mengonfirmasi semua anggota otomatis.
- [x] **Split:** pengguna dapat memisahkan sebagian wajah dari kelompok tanpa memindahkan wajah lain. Tujuannya dapat berupa Person baru, Person yang sudah ada, atau daftar belum dikelompokkan.
- [x] Person dapat disembunyikan dan ditampilkan kembali. Menyembunyikan bukan menghapus data, mencabut izin, atau menolak kecocokan. Person tersembunyi tidak muncul di daftar dan pencarian nama normal.
- [x] Perubahan yang saling bergantung bersifat atomik. Operasi dari tampilan kedaluwarsa tidak boleh menimpa koreksi yang lebih baru. Konflik memberi kesempatan untuk memuat ulang dan meninjau ulang.

### 4C. User Feedback & Adaptive Learning

#### Arti setiap tindakan

| Tindakan pengguna | Keputusan yang disimpan | Dampak pada pencocokan |
|---|---|---|
| **Ya, ini Andi** | Konfirmasi manual untuk Andi | Menjadi referensi positif tepercaya selama sumber masih valid. |
| **Bukan Andi** | Penolakan untuk pasangan wajah–Andi | Lepas dari Andi bila perlu. Jangan tempatkan kembali ke Andi secara otomatis. Tidak otomatis berarti Budi. |
| **Pindahkan dari Andi ke Budi** | Tolak Andi dan konfirmasi Budi dalam satu operasi | Perbarui kedua profil. Wajah lain pada foto yang sama tidak terpengaruh. |
| **Buat Person baru** | Konfirmasi wajah terpilih untuk Person baru | Jika dipindahkan dari Person yang salah, simpan juga penolakan terhadap asalnya. |
| **Lewati** | Tidak ada keputusan identitas | Tidak dihitung sebagai contoh positif atau negatif. |
| **Undo** | Batalkan efek tindakan yang dipilih secara konsisten | Pulihkan keputusan sebelumnya yang masih sah dan hitung ulang profil yang terdampak. |

#### Memori koreksi

- [x] Semua tindakan pada tabel bekerja untuk satu wajah. Konfirmasi, penolakan, dan pemindahan juga mendukung seleksi massal dengan ringkasan jumlah wajah serta tujuan sebelum disimpan.
- [x] Konfirmasi dan penolakan bertahan setelah restart, retry, evaluasi ulang, serta rebuild. Sistem otomatis tidak dapat membatalkan keputusan manual yang masih berlaku.
- [x] Pengguna dapat secara eksplisit merevisi keputusan terdahulu. Bila bertentangan, tampilkan dampaknya dan pastikan hanya satu keputusan efektif untuk pasangan tersebut.
- [x] Undo mencakup perubahan keanggotaan dan feedback, termasuk tindakan massal, merge, serta split. Jika ada koreksi lanjutan atau sumber sudah hilang, jangan memulihkan data yang tidak sah atau menimpa keputusan baru; jelaskan konflik kepada pengguna.
- [x] Pengiriman ulang permintaan yang sama tidak menambah bobot feedback, menggandakan tindakan, atau memindahkan wajah dua kali.

#### Pembelajaran adaptif tanpa training

- [x] Profil dapat memakai beberapa referensi positif terkonfirmasi yang mewakili variasi pose, pencahayaan, ekspresi, dan penampilan. Jumlah dan pemilihan referensi dibatasi serta didokumentasikan.
- [x] Referensi terkonfirmasi memiliki prioritas lebih tinggi daripada anggota otomatis. Prediksi sistem tidak dapat mengonfirmasi dirinya sendiri melalui pengulangan proses.
- [x] Penolakan eksplisit melarang penempatan ulang **wajah yang sama** ke Person tersebut. Untuk wajah baru, kemiripan dengan referensi negatif hanya menjadi bukti pengurang, bukan larangan menyeluruh.
- [x] Koreksi memperbarui profil Person yang terdampak dan memicu evaluasi ulang kandidat ambigu atau anggota otomatis yang relevan, tanpa memindahkan anggota terkonfirmasi secara otomatis.
- [x] Foto baru menggunakan profil terbaru yang sah. Jika profil belum selesai diperbarui, keputusan otomatis tidak boleh melanggar feedback yang baru tersimpan.
- [x] Undo, penghapusan sumber, dan pencabutan izin menghilangkan pengaruh referensi yang tidak lagi berlaku. Tidak ada pembelajaran lintas pemilik atau perubahan bobot model dasar.
- [ ] Pengujian 4F membedakan kemampuan mengingat koreksi lama dari kemampuan memperbaiki keputusan pada wajah baru. Peningkatan harus dapat diukur, bukan diasumsikan.

### 4D. People UI & Review Experience

- [x] Halaman **People** mengikuti desain Folio dan hanya tersedia bagi pemilik yang berhak. Sediakan kondisi belum aktif, belum ada wajah, sedang memproses, siap, gagal, dan layanan sementara tidak tersedia.
- [x] Grid menampilkan sampul, nama opsional, dan jumlah foto unik. Pengguna dapat mencari berdasarkan nama yang diberikan sendiri serta melihat kelompok tanpa nama dan Person tersembunyi melalui tampilan khusus.
- [x] Detail Person menampilkan timeline foto yang dapat dibuka melalui viewer yang sudah ada. Pada foto grup, pengguna dapat mengetahui dengan jelas wajah yang sedang dikoreksi.
- [x] Rename, ganti sampul, merge, split, hide/unhide, konfirmasi, tolak, pindahkan, dan undo dapat dilakukan melalui UI tanpa mengedit database.
- [x] Halaman **Review** menampilkan kandidat ambigu dan konteks yang cukup untuk menjawab “Apakah ini Andi?” dengan **Ya**, **Bukan**, **Pilih orang lain**, **Buat baru**, atau **Lewati**. Review tidak mengganggu upload dengan dialog paksa.
- [x] Kandidat yang sudah diputuskan atau kehilangan akses tidak terus ditawarkan. Melewati kandidat tidak langsung memunculkan pertanyaan yang sama berulang kali.
- [x] Perubahan memperbarui daftar, jumlah foto, sampul, detail, dan antrean review. Kegagalan simpan tidak ditampilkan sebagai sukses; pengguna dapat mencoba lagi tanpa duplikasi.
- [x] Alur utama diuji pada layar desktop dan seluler, termasuk navigasi keyboard, fokus dialog, label aksesibel, dan pemuatan bertahap untuk koleksi besar.

### 4E. Lifecycle, Privacy & Recovery

- [x] People bersifat opsional dan default **nonaktif**. Izin analisis wajah Phase 2 dan indexing biometrik Phase 3 tidak otomatis menjadi izin grouping. Jelaskan pemrosesan hasil lama dan baru, penyimpanan feedback, serta cara mencabut izin dan menghapus data.
- [x] Semua operasi membaca, mencari, mengubah, meninjau, dan menampilkan sampul memeriksa pemilik serta akses terkini di server. Hak admin tidak memberi akses ke koleksi pengguna lain. Undangan dan tautan publik tidak memberikan akses People.
- [x] Penonaktifan grouping menghentikan penggunaan profil dan keputusan baru. Pencabutan prasyarat memblokir pemrosesan terkait, termasuk saat pekerjaan masih berjalan. Pengaktifan kembali tidak boleh melewati izin yang diperlukan.
- [x] **Trash:** wajah segera hilang dari tampilan, sampul, kandidat, dan referensi aktif walaupun sinkronisasi tertunda. **Restore:** relasi dapat dipulihkan hanya jika sumber, izin, dan keputusan masih sah.
- [x] **Hapus hasil atau file permanen:** observasi, referensi, kandidat, dan turunan terkait dibersihkan. Sampul serta hitungan dihitung ulang. Person yang masih memiliki foto lain tidak ikut hilang.
- [ ] **Analisis ulang:** uji urutan wajah berubah, jumlah wajah berkurang, hasil kosong, dan revision berubah. Jangan mewariskan nama atau feedback hanya karena nomor slot sama. Pemetaan meragukan masuk review; sumber lama tidak dipakai untuk pencocokan aktif.
- [x] **Hapus data People:** pengguna dapat menghapus Person, relasi, feedback, riwayat undo, profil, sampul turunan, dan antrean review miliknya tanpa menghapus foto asli atau hasil Phase 2. Reset menyeluruh mematikan grouping agar data tidak langsung dibuat ulang. Jelaskan bahwa indeks Phase 3 memiliki kontrol penghapusan terpisah.
- [x] **Rebuild:** indeks Qdrant dan profil turunan dapat dibangun ulang tanpa inferensi baru. ID Person, nama, visibilitas, sampul manual yang valid, dan koreksi yang masih sah dipertahankan. Data yang sudah dihapus tidak muncul kembali.
- [x] Saat Qdrant atau worker offline, core tetap berfungsi. Pekerjaan yang membutuhkan layanan tersebut ditunda dan dapat dilanjutkan tanpa duplikasi. Koreksi manual atas data yang masih sah tidak hilang akibat gangguan.
- [x] Pemilik dapat memantau progres, pekerjaan tertunda/gagal, waktu sinkronisasi terakhir, dan jumlah kandidat review. Kegagalan dapat dicoba ulang. Log dan metrik tidak memuat nama, gambar, embedding, token, atau isi feedback pribadi.

### 4F. Quality Evaluation & E2E Validation

#### Gerbang kualitas sebelum implementasi mesin

- [ ] Sepakati dan catat dataset berizin, ukuran minimum sampel per skenario, versi model, pembagian data, baseline, target numerik, dan aturan lulus/gagal **sebelum** memilih threshold. Jangan menggunakan koleksi produksi tanpa izin eksplisit.
- [ ] Pisahkan data kalibrasi, contoh yang dikoreksi, dan foto evaluasi yang tidak pernah dikoreksi. Hindari kebocoran melalui salinan atau foto hampir identik dari sesi yang sama. Untuk menguji adaptasi, gunakan orang yang sama pada foto lain dari sesi berbeda.
- [ ] Sertakan orang yang sama dalam kondisi berbeda, orang berbeda yang tampak mirip, foto grup, variasi usia/pose/cahaya/ekspresi, wajah tertutup sebagian, foto tanpa wajah, dan orang baru yang belum memiliki profil.

| Metrik | Cara mengukur | Kriteria penerimaan |
|---|---|---|
| False merge | Pasangan berbeda orang yang tergabung dibagi semua pasangan yang digabung otomatis | Batas maksimum disepakati per ruang; prioritas tertinggi. |
| False split | Pasangan orang yang sama tetapi terpisah dibagi semua pasangan orang yang sama pada set evaluasi | Batas maksimum disepakati; laporkan juga wajah yang belum dikelompokkan. |
| Cakupan otomatis | Observasi yang mendapat penempatan otomatis dibagi seluruh observasi valid yang dievaluasi | Batas minimum disepakati agar sistem tidak tampak akurat hanya karena selalu menolak. |
| Beban review | Kandidat yang perlu ditinjau per 100 observasi valid | Batas maksimum disepakati dan dibandingkan sebelum/sesudah feedback. |
| Manfaat adaptasi | Selisih hasil baseline dan profil adaptif pada set foto baru yang sama | Target peningkatan disepakati tanpa melanggar batas false merge atau cakupan. |
| Pelanggaran keputusan manual | Keputusan manual sah yang dibatalkan otomatis | **0**. |
| Kebocoran lintas pemilik | Referensi, hasil, sampul, atau perubahan milik pengguna lain yang dapat diakses | **0**. |

Untuk setiap rasio, laporkan pembilang dan penyebut. Penyebut nol berarti belum ada bukti, bukan keberhasilan. Laporkan hasil per ruang embedding dan per skenario penting, bukan hanya rata-rata global.

#### Bukti wajib sebelum penutupan

- [ ] Bandingkan dua proses dengan model, koleksi awal, urutan input, dan foto evaluasi yang sama: **baseline** tanpa penggunaan feedback untuk wajah baru versus **adaptif** dengan feedback. Jangan menghitung wajah yang sudah diperbaiki sebagai bukti generalisasi.
- [x] Buktikan contoh Andi–Budi melalui UI dan API: koreksi massal, penolakan, pemindahan, undo, review ambigu, serta dampaknya pada foto berikutnya. Sertakan kasus koreksi pengguna yang keliru lalu direvisi.
- [x] Jalankan uji unit untuk aturan keputusan, konflik, deduplikasi, pembaruan profil, dan isolasi ruang; uji integrasi untuk transaksi, retry, restart, event tidak berurutan, serta koreksi bersamaan dengan proses otomatis.
- [ ] Jalankan E2E terisolasi dengan MySQL, Qdrant, penyimpanan uji, browser, dan worker model nyata: upload → `face.analysis` → indeks → grouping → People → feedback → upload baru → review. Fixture sintetis boleh melengkapi pengujian kasus tepi, bukan menggantikan evaluasi model nyata.
- [x] Uji dua pemilik dan pengguna tanpa akses, termasuk percobaan memakai ID, kandidat, dan sampul asing. Ulangi saat indeks tertinggal, setelah pencabutan izin, dan setelah penghapusan.
- [x] Uji gangguan worker dan Qdrant, rebuild dari MySQL, perubahan hasil analisis, Trash/restore, penghapusan permanen, serta reset People. Verifikasi tidak ada kebangkitan data terhapus atau hilangnya koreksi yang masih sah.
- [x] Build serta pengujian core tanpa modul AI tetap lulus. Phase 2 dan 3 tetap berfungsi saat People dinonaktifkan. Seluruh verifikasi memakai stack terisolasi, bukan database atau layanan produksi.
- [ ] Lampirkan perintah reproduksi, versi model, konfigurasi keputusan, hasil metrik sebelum/sesudah, dan bukti E2E yang sudah disanitasi. Jangan mencentang butir kualitas jika target belum disepakati atau hasil belum memenuhi target.

## Di luar cakupan Phase 4

- Identifikasi dari sumber eksternal, pencocokan antar-pengguna, autentikasi wajah, atau penentuan identitas dunia nyata secara otomatis.
- Pelatihan ulang, fine-tuning, atau perubahan bobot model. Pembelajaran dalam fase ini hanya memperbarui memori koreksi dan profil lokal milik pengguna.
- Semantic search berbasis teks, smart albums, penjelajahan objek, integrasi menyeluruh metadata AI ke Gallery, dan analisis video.
- Perencanaan atau implementasi Phase 5 dan seterusnya.
