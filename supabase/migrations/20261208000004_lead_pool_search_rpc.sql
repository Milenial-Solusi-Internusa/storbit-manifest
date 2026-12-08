-- =============================================================================
-- Migration: 20261208000004_lead_pool_search_rpc
-- Phase:     Lead Pool (LeadPoolPage.jsx) menampilkan "1000 prospect" padahal
--            pool production berisi 1.196 akun (1.010 Free Agent, 186
--            berpemilik) — query lama memuat `.limit(1000)` sekaligus lalu
--            paginasi/pencarian 100% client-side di atas array yang sudah
--            terpotong. Akibat nyata: PT TPI Manufacturing
--            (aeea74dd-364d-49c2-9075-f1ecaeb0f770, lead_pool_at 2026-07-23)
--            tidak pernah ikut termuat (terurut DESC, jadi baris TERLAMA
--            yang kena potong) — pencarian "tpi" selalu "Showing 0-0 of 0"
--            walau datanya ada.
-- Depends:   accounts.is_in_lead_pool/assigned_to/lead_pool_at sudah ada.
--            profiles sudah ada, RLS `profiles_read` permissive (`USING
--            (true)`) — sama dengan yang sudah dipakai embed
--            `assigned_profile:profiles!prospects_assigned_to_fkey` selama
--            ini, jadi LEFT JOIN eksplisit di bawah berperilaku identik.
--            Nol dependency ke migrasi 20261208000001-000003 (keduanya soal
--            kolom pull_*/policy/RPC pull-request, tidak disentuh di sini).
-- Status:    LIVE staging (oovmlhilhqzejnawqkvt) DAN production
--            (untmpqceexwxzuhlmyrg) -- dijalankan & diverifikasi Den 8 Des
--            2026. Dites DI PRODUCTION: pencarian "tpi" menemukan PT TPI
--            Manufacturing (akun yang sebelumnya tak pernah termuat karena
--            batas `.limit(1000)` lama); penelusuran seluruh halaman pool
--            (±48 halaman di 1.196 baris) nol duplikat/nol baris terlewat --
--            membuktikan `lead_pool_at DESC, id DESC` sebagai penentu urutan
--            kedua bekerja seperti dirancang.
-- RELEASE-PACKAGE:  launching — src/modules/crm/LeadPoolPage.jsx (commit
--                   yang sama) memanggil RPC ini lewat
--                   `supabase.rpc('lead_pool_search', …)` untuk SETIAP
--                   pemuatan/pencarian/pindah halaman; RPC WAJIB live
--                   sebelum kode itu di-deploy, atau Lead Pool gagal keras
--                   ("function … does not exist") begitu dibuka.
-- DEPENDS-ON:       tidak ada
-- PROBE:            SELECT COALESCE((SELECT prosecdef = false FROM pg_proc
--                   WHERE proname='lead_pool_search'
--                   AND pronamespace='public'::regnamespace), false);
--                   -- prosecdef=false membuktikan SECURITY INVOKER (bukan
--                   -- DEFINER) — RLS pemanggil WAJIB tetap berlaku.
--
-- CATATAN DESAIN (keputusan Den 8 Des 2026):
--   - `SECURITY INVOKER` (BUKAN DEFINER) — sengaja, supaya RLS pemanggil
--     (`prospects_read` + `accounts_read_free_agent_sales`) berlaku APA
--     ADANYA di dalam RPC ini, persis seperti kalau query dijalankan
--     langsung dari FE. Nol perubahan siapa-bisa-lihat-apa — RPC ini HANYA
--     mengubah CARA baris yang sudah boleh dilihat itu diambil (per
--     halaman, bukan sekaligus 1000).
--   - Nama sales (`assigned_sales_name`) di-LEFT-JOIN eksplisit dari
--     `profiles` lewat `accounts.assigned_to` — SUMBER YANG SAMA dengan
--     yang sudah dipakai FE hari ini (`assigned_profile:profiles!
--     prospects_assigned_to_fkey(full_name)`, join via `assigned_to`,
--     BUKAN kolom mentah `accounts.assigned_profile` yang nol trigger
--     sinkron — lihat `03_DATA_MODEL.md` gotcha #44). LEFT JOIN (bukan
--     INNER) wajib supaya Free Agent (`assigned_to IS NULL`, nol baris
--     `profiles` yang cocok) TETAP muncul di hasil pencarian nama prospect.
--   - Urutan `lead_pool_at DESC, id DESC` — WAJIB dua kolom. 959 akun
--     dilepas BERSAMAAN 4 Des 2026 (`lead_pool_at` identik untuk banyak
--     baris) — urutan satu-kolom akan membuat OFFSET-based pagination
--     menghasilkan baris dobel/terlewat tiap kali Postgres memilih urutan
--     berbeda untuk nilai `lead_pool_at` yang sama.
--   - `p_keyword` di-escape manual (`\`→`\\`, `%`→`\%`, `_`→`\_`) +
--     `ILIKE … ESCAPE '\'` — mencegah pencarian yang mengandung `%`/`_`
--     (keduanya wildcard ILIKE) dari berperilaku tak terduga.
--   - `p_page`/`p_page_size` di-clamp (`page` minimal 1; `page_size` 1-200)
--     — pertahanan murah terhadap pemanggilan RPC langsung dengan nilai
--     aneh; `page_size` 25 (PAGE_SIZE FE) jauh di bawah batas 200.
--   - `count(*) OVER()` mengembalikan total baris yang cocok SEMUA filter
--     termasuk `p_keyword` — ini yang dipakai FE untuk "Showing X-Y of Z".
--     Angka "N prospect" di header TIDAK dari RPC ini — tetap query
--     `{count:'exact', head:true}` terpisah tanpa `p_keyword` (pola yang
--     sudah dipakai `CRMDashboardPage.jsx` untuk KPI "Prospect Aktif").
--   - Filter `company_id`: RPC menerima `p_company_id` (nullable) alih-alih
--     menghitung `isAllEntities` sendiri — logika "kapan filter company_id"
--     TETAP di FE (persis kondisi `if (!isAllEntities) …eq('company_id',…)`
--     yang sudah ada), RPC hanya menjalankan apa yang dikirim. Ini SENGAJA
--     terpisah dari scoping RLS company (`get_user_company_ids()`) yang
--     tetap berlaku independen di `prospects_read` — `p_company_id` murni
--     menyempitkan ke SATU entitas untuk user multi-entitas yang tidak
--     `isAllEntities`, konsisten dengan perilaku Lead Pool hari ini.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.lead_pool_search(
  p_company_id uuid DEFAULT NULL,
  p_keyword text DEFAULT NULL,
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 25
)
RETURNS TABLE (
  id uuid,
  name text,
  pipeline_stage character varying,
  lead_pool_reason text,
  lead_pool_at timestamp with time zone,
  pull_status text,
  pull_justification text,
  assigned_to uuid,
  assigned_sales_name text,
  total_count bigint
)
LANGUAGE plpgsql
SECURITY INVOKER
STABLE
SET search_path = public
AS $function$
DECLARE
  v_page integer := GREATEST(COALESCE(p_page, 1), 1);
  v_page_size integer := LEAST(GREATEST(COALESCE(p_page_size, 25), 1), 200);
  v_escaped text := NULL;
BEGIN
  IF p_keyword IS NOT NULL AND btrim(p_keyword) <> '' THEN
    v_escaped := replace(replace(replace(btrim(p_keyword), '\', '\\'), '%', '\%'), '_', '\_');
  END IF;

  RETURN QUERY
  SELECT
    a.id, a.name, a.pipeline_stage, a.lead_pool_reason, a.lead_pool_at,
    a.pull_status, a.pull_justification, a.assigned_to,
    p.full_name AS assigned_sales_name,
    count(*) OVER() AS total_count
  FROM public.accounts a
  LEFT JOIN public.profiles p ON p.id = a.assigned_to
  WHERE a.is_in_lead_pool = true
    AND a.deleted_at IS NULL
    AND (p_company_id IS NULL OR a.company_id = p_company_id)
    AND (
      v_escaped IS NULL
      OR a.name ILIKE ('%' || v_escaped || '%') ESCAPE '\'
      OR p.full_name ILIKE ('%' || v_escaped || '%') ESCAPE '\'
    )
  ORDER BY a.lead_pool_at DESC, a.id DESC
  LIMIT v_page_size
  OFFSET (v_page - 1) * v_page_size;
END;
$function$;

REVOKE ALL ON FUNCTION public.lead_pool_search(uuid, text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lead_pool_search(uuid, text, integer, integer) TO authenticated;

-- =============================================================================
-- ROLLBACK
-- =============================================================================
-- DROP FUNCTION IF EXISTS public.lead_pool_search(uuid, text, integer, integer);
