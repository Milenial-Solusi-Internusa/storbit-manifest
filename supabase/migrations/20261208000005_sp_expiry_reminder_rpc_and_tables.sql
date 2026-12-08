-- =============================================================================
-- Migration: 20261208000005_sp_expiry_reminder_rpc_and_tables
-- Phase:     Alert email harian SP mendekati/lewat expired_date, belum
--            terkirim (Edge Function baru sp-expiry-reminder).
-- Depends:   Edge Function sp-expiry-reminder HARUS SUDAH di-deploy dulu
--            sebelum migrasi CRON terpisah (20261208000006) dijalankan —
--            migrasi INI (RPC + tabel) aman dijalankan lebih dulu, tidak
--            memasang net.http_post apa pun.
-- Status:    DRAFT — belum dijalankan di staging maupun production.
--            Dijalankan MANUAL oleh Den.
--
-- CATATAN DESAIN (keputusan Den 8 Des 2026):
--  - "belum terkirim" = status IN pending_open (DRAFT/CONFIRMED/
--    MENUNGGU_STOK/PICKING/PACKED). DIKIRIM/SAMPAI/MENUNGGU_KONFIRMASI_DC
--    SENGAJA TIDAK termasuk — begitu barang berangkat, "belum terkirim"
--    sudah tidak berlaku secara harfiah, dan ini konsisten dengan kartu
--    "Lewat Tenggat Kirim" Dashboard Storbit yang juga berhenti di
--    pending_open (keputusan Den 18 Agu 2026, src/lib/spStatusConstants.js).
--  - expired_date diambil dari MIN(sp_items.expired_date), BUKAN header
--    sp_orders.expired_date — supaya identik dengan sumber kartu Dashboard
--    Storbit (get_storbit_dashboard_stats/get_storbit_sp_drilldown,
--    migrasi 20260826000002). Diverifikasi 8 Des 2026: untuk kedelapan SP
--    pending_open produksi, header dan MIN(sp_items) SELALU identik hari
--    ini — tapi RPC tetap memakai sp_items supaya tidak diam-diam menyimpang
--    dari dashboard kalau suatu saat keduanya berbeda.
--  - RPC TIDAK memfilter jendela tanggal apa pun (TIDAK ada parameter
--    p_today) — mengembalikan SEMUA SP pending_open, termasuk yang
--    expired_date-nya NULL (dikembalikan sebagai NULL, bukan dibuang) dan
--    yang sisa harinya masih jauh. Pembagian tahap H-7/H-3/H-1/LEWAT dan
--    perhitungan "hari ini WIB" dilakukan di Edge Function (JS), BUKAN di
--    SQL — supaya "hari ini" selalu dihitung via Intl.DateTimeFormat
--    Asia/Jakarta (sama seperti getTodayWIB() FE), bukan CURRENT_DATE
--    Postgres yang UTC.
--  - RPC SECURITY INVOKER — dipanggil Edge Function pakai service role key,
--    yang bypass RLS secara native di Postgres terlepas dari INVOKER/
--    DEFINER; INVOKER dipilih karena fungsi ini tidak butuh privilege
--    escalation apa pun (prinsip least-privilege, bukan DEFINER default).
--  - Tabel log pakai UNIQUE (sp_order_id, tahap, expired_date) — BUKAN
--    (sp_order_id, tahap) saja. Ini SENGAJA (revisi Den atas rancangan
--    awal): kalau expired_date SP diperpanjang, kombinasi lama tidak lagi
--    cocok dengan expired_date baru, sehingga tahap yang sudah lama
--    terkirim/terlewati untuk tenggat LAMA bisa terpicu lagi secara wajar
--    untuk tenggat BARU.
--  - Kolom `status` pada log membedakan 'sent' (tahap paling mendesak yang
--    diupayakan terkirim hari itu) dari 'skipped' (tahap lebih ringan yang
--    ikut tercatat terlewati supaya tidak dievaluasi ulang besok — lihat
--    komentar lengkap di Edge Function). Baris 'skipped' TIDAK PERNAH
--    dihapus; hanya baris 'sent' yang bisa dihapus Edge Function kalau
--    Resend gagal mengirim (supaya run berikutnya mencoba lagi).
--  - Nol POLICY dibuat pada kedua tabel baru — RLS ENABLE + nol policy =
--    default-deny untuk authenticated/anon; service_role bypass RLS secara
--    native, jadi tidak perlu policy APa pun untuk pemanggil satu-satunya.
-- =============================================================================

-- service_role belum punya akses ke sp_items (tabel LAMA skema status SP;
-- berbeda dari sp_order_items yang sudah di-grant migrasi 20260814000001 —
-- diverifikasi read-only 8 Des 2026, has_table_privilege('service_role',
-- 'public.sp_items','SELECT') = false sebelum migrasi ini).
GRANT SELECT ON public.sp_items TO service_role;

-- ─── RPC: seluruh SP pending_open + tenggat kirimnya ────────────────────────
CREATE OR REPLACE FUNCTION public.get_sp_expiry_candidates()
RETURNS TABLE (
  sp_order_id   uuid,
  sp_no         text,
  customer_id   uuid,
  customer_name text,
  dc_nama       text,
  status        text,
  expired_date  date
)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public
AS $function$
  SELECT
    o.id, o.sp_no, o.customer_id, a.name, dm.nama, o.status, si.expired_date
  FROM public.sp_orders o
  LEFT JOIN public.accounts  a  ON a.id  = o.customer_id
  LEFT JOIN public.dc_master dm ON dm.id = o.dc_id
  LEFT JOIN LATERAL (
    SELECT MIN(si.expired_date) AS expired_date
    FROM public.sp_items si
    WHERE si.customer_id = o.customer_id
      AND si.sp_no       = o.sp_no
      AND si.expired_date IS NOT NULL
  ) si ON true
  WHERE o.deleted_at IS NULL
    AND o.status IN ('DRAFT','CONFIRMED','MENUNGGU_STOK','PICKING','PACKED');
$function$;

REVOKE ALL ON FUNCTION public.get_sp_expiry_candidates() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_sp_expiry_candidates() TO service_role;

-- ─── Tabel dedup: satu baris per SP + tahap + tenggat yang berlaku ──────────
CREATE TABLE public.sp_expiry_reminder_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sp_order_id   uuid NOT NULL REFERENCES public.sp_orders(id) ON DELETE CASCADE,
  sp_no         text NOT NULL,
  customer_id   uuid NOT NULL,
  tahap         text NOT NULL CHECK (tahap IN ('H-7','H-3','H-1','LEWAT')),
  status        text NOT NULL CHECK (status IN ('sent','skipped')),
  expired_date  date NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sp_order_id, tahap, expired_date)
);

COMMENT ON TABLE public.sp_expiry_reminder_log IS
  'Dedup pengiriman alert expired_date SP. status=sent = tahap yang diupayakan '
  'terkirim lewat email hari itu; status=skipped = tahap lebih ringan yang '
  'terlewati tanpa email (sisa hari sudah mencapai tahap lebih mendesak). '
  'UNIQUE per (sp_order_id, tahap, expired_date) — perpanjangan expired_date '
  'membuka kembali tahap yang sudah tercatat untuk tenggat lama.';

ALTER TABLE public.sp_expiry_reminder_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sp_expiry_reminder_log FROM PUBLIC, authenticated, anon;
GRANT ALL ON public.sp_expiry_reminder_log TO service_role;

-- ─── Tabel heartbeat: satu baris per eksekusi NYATA (bukan dry_run) ─────────
CREATE TABLE public.sp_expiry_reminder_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_at       timestamptz NOT NULL DEFAULT now(),
  sp_checked   integer NOT NULL,
  sp_due       integer NOT NULL,
  emails_sent  integer NOT NULL,
  note         text
);

COMMENT ON TABLE public.sp_expiry_reminder_runs IS
  'Heartbeat tiap run NYATA (dry_run tidak menulis apa pun di sini, per '
  'desain). sp_checked = total SP pending_open dievaluasi; sp_due = jumlah '
  'SP yang berhasil diklaim status=sent (akan/sudah diupayakan dikirim) run '
  'ini; emails_sent 0 atau 1 (satu ringkasan per run). note memuat alasan '
  'kegagalan Resend atau penanda run uji (skip_log).';

ALTER TABLE public.sp_expiry_reminder_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sp_expiry_reminder_runs FROM PUBLIC, authenticated, anon;
GRANT ALL ON public.sp_expiry_reminder_runs TO service_role;

-- =============================================================================
-- VERIFIKASI (jalankan TERPISAH setelah migrasi ini)
-- =============================================================================
--   -- a. RPC mengembalikan baris yang sama dengan audit manual 8 Des 2026:
--   SELECT * FROM public.get_sp_expiry_candidates() ORDER BY sp_no;
--
--   -- b. Kedua tabel baru nol akses authenticated/anon:
--   SELECT has_table_privilege('authenticated','public.sp_expiry_reminder_log','SELECT'),
--          has_table_privilege('authenticated','public.sp_expiry_reminder_runs','SELECT');
--   -- harus false, false
--
--   -- c. service_role bisa SELECT sp_items:
--   SELECT has_table_privilege('service_role','public.sp_items','SELECT');
--   -- harus true
--
-- =============================================================================
-- ROLLBACK
-- =============================================================================
-- DROP TABLE IF EXISTS public.sp_expiry_reminder_runs;
-- DROP TABLE IF EXISTS public.sp_expiry_reminder_log;
-- DROP FUNCTION IF EXISTS public.get_sp_expiry_candidates();
-- REVOKE SELECT ON public.sp_items FROM service_role;
