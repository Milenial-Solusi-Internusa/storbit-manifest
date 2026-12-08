-- =============================================================================
-- Migration: 20261208000003_request_lead_pool_pull_rpc
-- Phase:     Jalur tulis "Tarik ke Pipeline" dipindah dari UPDATE langsung
--            (src/modules/crm/LeadPoolPage.jsx submitPull) ke RPC
--            SECURITY DEFINER. Alasan: policy `prospects_update` TIDAK
--            punya klausa untuk akun tanpa pemilik (hanya
--            is_manager_or_above() OR assigned_to=auth.uid() OR
--            created_by=auth.uid()) — begitu 20261208000002 membuat sales
--            lain bisa MELIHAT Free Agent, UPDATE langsung dari sales yang
--            bukan manager/bukan created_by akan cocok NOL BARIS tanpa
--            Postgres melempar error (gagal SENYAP, kelas bug yang sama
--            dengan 03_DATA_MODEL.md gotcha #34) — toast tetap bilang
--            "sent to the manager" padahal nol data tertulis.
--            RPC ini menutupnya TANPA melonggarkan prospects_update sama
--            sekali (keputusan Den 8 Des 2026: "Policy prospects_update
--            JANGAN disentuh") — otorisasi + validasi hidup di DALAM
--            fungsi, bukan di RLS tabel.
-- Depends:   accounts.pull_requested_by (20261208000001) — RPC ini
--            menulisnya. is_sales_functional() sudah LIVE (20260912000006).
--            get_user_company_ids() sudah LIVE. accounts_pull_status_check
--            (CHECK pending/approved/rejected) sudah ada.
-- Status:    BELUM DIJALANKAN di mana pun (ditulis 8 Des 2026).
-- RELEASE-PACKAGE:  launching — src/modules/crm/LeadPoolPage.jsx submitPull
--                   (commit yang sama) memanggil RPC ini lewat
--                   `supabase.rpc('request_lead_pool_pull', …)`; RPC WAJIB
--                   live sebelum kode itu di-deploy, atau pengajuan tarik
--                   akan gagal keras ("function … does not exist").
-- DEPENDS-ON:       20261208000001_accounts_pull_requested_by.sql (WAJIB —
--                   RPC menulis kolom ini, dependency SQL sungguhan) dan
--                   20261208000002_accounts_free_agent_visibility_policy.sql
--                   (urutan rilis yang diminta Den, bukan dependency SQL —
--                   RPC ini SECURITY DEFINER, membaca `accounts` sebagai
--                   pemilik fungsi sehingga tidak tunduk pada policy SELECT
--                   apa pun, termasuk policy baru di 002).
-- PROBE:            SELECT COALESCE((SELECT prosecdef FROM pg_proc
--                   WHERE proname='request_lead_pool_pull'
--                   AND pronamespace='public'::regnamespace), false);
--
-- CATATAN DESAIN (keputusan Den 8 Des 2026):
--   - Menulis HANYA pull_status/pull_justification/pull_requested_at/
--     pull_requested_by — TIDAK pernah menyentuh assigned_to/is_in_lead_pool
--     (itu tetap wewenang handleApprove, LeadPoolApprovalPage.jsx, lewat
--     prospects_update yang memang mengizinkan manager).
--   - `SELECT … FOR UPDATE` mengunci baris sepanjang transaksi — dua
--     pengajuan tarik BERSAMAAN ke akun yang sama akan diproses BERURUTAN
--     (bukan race), dan pengajuan KEDUA pasti melihat pull_status='pending'
--     dari yang pertama lalu ditolak dengan RAISE EXCEPTION yang jelas.
--   - Validasi panjang justifikasi (≥20 karakter) diulang di sini sebagai
--     pertahanan lapis-DB — FE (`PullModal`, LeadPoolPage.jsx) sudah
--     menegakkan ini di tombol submit, RPC ini adalah satu-satunya jalur
--     tulis yang tersisa sehingga tidak boleh HANYA bersandar pada FE.
--   - `SET search_path = public` + `REVOKE ALL … FROM PUBLIC` +
--     `GRANT EXECUTE … TO authenticated` — pola ACL standar RPC
--     SECURITY DEFINER di repo ini (mis. prf_release, mark_delivery_delivered).
-- =============================================================================

CREATE OR REPLACE FUNCTION public.request_lead_pool_pull(
  p_account_id uuid,
  p_justification text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_account RECORD;
BEGIN
  IF NOT is_sales_functional() THEN
    RAISE EXCEPTION 'Tidak punya izin mengajukan tarik dari Lead Pool.';
  END IF;

  IF p_justification IS NULL OR length(btrim(p_justification)) < 20 THEN
    RAISE EXCEPTION 'Justifikasi minimal 20 karakter.';
  END IF;

  SELECT id, company_id, is_in_lead_pool, assigned_to, pull_status
  INTO v_account
  FROM public.accounts
  WHERE id = p_account_id
  FOR UPDATE;

  IF v_account.id IS NULL THEN
    RAISE EXCEPTION 'Akun tidak ditemukan.';
  END IF;

  IF v_account.company_id NOT IN (SELECT get_user_company_ids()) THEN
    RAISE EXCEPTION 'Akun ini bukan milik entitas Anda.';
  END IF;

  IF v_account.is_in_lead_pool IS NOT TRUE OR v_account.assigned_to IS NOT NULL THEN
    RAISE EXCEPTION 'Akun ini tidak lagi berstatus Free Agent di Lead Pool.';
  END IF;

  IF v_account.pull_status = 'pending' THEN
    RAISE EXCEPTION 'Sudah ada request tarik yang menunggu approval untuk akun ini.';
  END IF;

  UPDATE public.accounts
  SET pull_justification = btrim(p_justification),
      pull_requested_at = now(),
      pull_requested_by = auth.uid(),
      pull_status = 'pending'
  WHERE id = p_account_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.request_lead_pool_pull(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.request_lead_pool_pull(uuid, text) TO authenticated;

-- =============================================================================
-- ROLLBACK
-- =============================================================================
-- DROP FUNCTION IF EXISTS public.request_lead_pool_pull(uuid, text);
