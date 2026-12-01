# ⛔ Keputusan Rebuild Nexus by MSI — kode ini akan diarsipkan

> **Wajib dibaca sebelum mengerjakan apa pun di repo ini.**
> Sumber resmi: dokumen *Keputusan Strategi Rebuild Nexus by MSI* (25 November 2026, Den Bagus M Jaelani, IT Dev & Support) dan *NEXUS ERP Program Master Project Proposal 2027–2029 Rev 12*. File ini hanya ringkasan; bila berbeda, dokumen sumber yang berlaku.

## Keputusan

1. **Kode di repo ini akan diarsipkan.** Enam modul inti (CRM, Procurement, Logistic, Console, Warehouse, Finance) dibangun ulang **dari awal** dalam program ERP 2027–2029 oleh tim developer PKWT internal (1 Tech Lead + 4 Fullstack Developer), mengikuti standar yang disusun System Analyst. Modul lama di-retire bertahap, modul per modul.
2. **Sampai modul penggantinya selesai dan tervalidasi, repo ini tetap sistem produksi aktif.** Arsip terjadi per modul setelah penggantinya live, bukan sekarang.
3. **Yang diwariskan ke rebuild hanya dokumentasinya, bukan kodenya.** Grand Design MSI Group, Buku Aturan Nexus, model RBAC, dan dokumen di repo ini (`docs/`, `CLAUDE.md`, `PROGRESS.md`, `supabase/schema_snapshot.sql`, dll.) menjadi **bahan audit dan rujukan** untuk System Analyst dan tim developer. Komponen, `src/kit/`, struktur folder, pola kode, dan migrasi di repo ini **tidak** disalin ke kode baru.
4. **Platform tetap sama:** React, Vite, Supabase, Vercel. Yang ditulis ulang adalah struktur kode dan arsitekturnya.
5. **Standar design system dan arsitektur untuk rebuild disusun System Analyst** (target bergabung 11 Januari 2027). Konvensi tampilan di repo ini (palet, `src/kit/`, Batch DS) bukan rujukan untuk kode baru.

## Aturan kerja di repo ini selama masa transisi

| Kategori | Contoh | Keputusan |
|---|---|---|
| **Dihentikan (freeze)** | Arsitektur atau fitur baru, Batch FS fase lanjutan, Batch DS gelombang baru, refactor struktur folder | Tidak dilanjutkan |
| **Dijaga tetap jalan** | Bug operasional, celah keamanan, isu integritas data | Diperbaiki secara reaktif, oleh developer pemeliharaan yang terpisah dari tim pembangunan modul baru |
| **Prioritas tim IT** | Rekrutmen System Analyst dan developer, penyusunan Grand Design dan Buku Aturan, budget 2027 | Fokus utama |

Akibatnya: rencana, batch, roadmap, dan TD di dokumen repo ini yang menyangkut **pengembangan baru** dibaca sebagai **catatan historis dan bahan audit**, bukan daftar kerja yang masih berjalan. Yang masih berlaku sebagai aturan kerja hanya yang menyangkut stabilitas, keamanan, dan integritas data produksi.

## Jadwal program (ringkas)

| Waktu | Kegiatan |
|---|---|
| Desember 2026 | Rekrutmen Tech Lead + 4 Fullstack Developer dimulai |
| 4 Januari 2027 | Kick off program ERP 2027–2029 |
| 11 Januari 2027 | System Analyst bergabung; audit Nexus (memakai dokumentasi repo ini) dan perancangan standar |
| Maret 2027 | Tim lengkap; penyiapan standar teknis (pola RLS, komponen antarmuka, konvensi kode) |
| April–Juni 2027 | Pembangunan enam modul, dua pasangan developer paralel |
| Juli–Agustus 2027 | Integrasi, UAT per modul, migrasi data bertahap, retire modul lama |
