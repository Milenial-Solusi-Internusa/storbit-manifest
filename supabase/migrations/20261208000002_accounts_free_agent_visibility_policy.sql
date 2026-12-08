-- =============================================================================
-- Migration: 20261208000002_accounts_free_agent_visibility_policy
-- Phase:     Free Agent (accounts.is_in_lead_pool=true AND assigned_to IS NULL)
--            harus terlihat SEMUA sales (is_sales_functional()) di company_id
--            yang sama — bukan hanya 1 user ber-override manual
--            (has_permission_override('crm','view_lead_pool')).
--            Fakta production (8 Des 2026, read-only via Supabase MCP, akun
--            Nurul/Sales Executive): dari 955 akun Free Agent (sisa dari rilis
--            massal 4 Des 2026, lihat 20261208000001), HANYA 40 terlihat —
--            sisanya terkunci RLS, membuat rilis massal itu tidak terpakai.
-- Depends:   is_sales_functional() sudah LIVE (migrasi 20260912000006) — cermin
--            BD_SALES_ROLES di src/lib/roles.js (bd_sales_executive,
--            bd_account_executive, bd_sales_spv_console,
--            bd_sales_spv_forwarding). get_user_company_ids() sudah LIVE.
--            accounts.is_in_lead_pool/assigned_to sudah ada sejak lama.
-- Status:    BELUM DIJALANKAN di mana pun (ditulis 8 Des 2026).
-- RELEASE-PACKAGE:  launching — FE src/modules/crm/LeadPoolPage.jsx baris
--                   fetch (filter `.or(assigned_to/created_by)` utk
--                   isSalesOnly DICABUT di commit yang sama) bergantung
--                   penuh pada policy ini: tanpa policy ini kode FE tetap
--                   RLS-blocked (nol efek kelihatan); tanpa fix FE, policy
--                   ini nol efek kelihatan (filter client lama membatalkannya
--                   duluan). Keduanya wajib live BERSAMAAN.
-- DEPENDS-ON:       20261208000001_accounts_pull_requested_by.sql — urutan
--                   rilis yang diminta Den (kolom → policy → RPC), BUKAN
--                   dependency SQL fungsional: policy ini tidak membaca atau
--                   menulis pull_requested_by sama sekali, is_sales_functional()
--                   dan get_user_company_ids() sudah lama live independen dari
--                   migrasi 001.
-- PROBE:            SELECT COALESCE((SELECT true FROM pg_policies
--                   WHERE schemaname='public' AND tablename='accounts'
--                   AND policyname='accounts_read_free_agent_sales'), false);
--
-- CATATAN DESAIN (keputusan Den 8 Des 2026):
--   - Policy BARU, BUKAN mengedit `prospects_read` di tempat. Postgres
--     menggabungkan beberapa policy PERMISSIVE untuk cmd yang sama dengan OR,
--     jadi efeknya identik dengan menambah klausa OR di `prospects_read` —
--     tapi rollback jadi satu DROP POLICY, nol risiko salah menyalin ulang
--     teks panjang `prospects_read` yang sudah ada.
--   - `prospects_read` DAN klausa `has_permission_override('crm',
--     'view_lead_pool')` di dalamnya SENGAJA TIDAK disentuh — akses Iman
--     (satu-satunya pemegang override itu hari ini, role `sales` legacy)
--     tetap jalan lewat jalur lama, independen dari policy baru ini.
--   - Sengaja TANPA `deleted_at IS NULL` — `prospects_read` yang sudah ada
--     juga tidak mengecek itu di level RLS (disaring di FE), policy baru ini
--     konsisten dengan pola yang sudah ada, bukan standar baru.
--   - `is_sales_functional()` SENGAJA TIDAK termasuk `operations` (= role
--     "warehouse" yang diminta Den eksplisit TIDAK boleh ikut melihat Free
--     Agent) maupun `finance`/`finance_controller`/`hcga_*`/`hrga`/`proc_*`/
--     `it`. Manager ke atas (level ≤6: `gm_bd`/`manager`/
--     `bd_sales_manager_console`/dst) TIDAK butuh klausa ini — sudah lihat
--     SEMUA akun lewat `is_manager_or_above()` yang sudah ada di
--     `prospects_read`.
-- =============================================================================

CREATE POLICY accounts_read_free_agent_sales ON public.accounts
FOR SELECT TO authenticated
USING (
  is_in_lead_pool = true
  AND assigned_to IS NULL
  AND company_id IN (SELECT get_user_company_ids())
  AND is_sales_functional()
);

-- =============================================================================
-- ROLLBACK
-- =============================================================================
-- DROP POLICY IF EXISTS accounts_read_free_agent_sales ON public.accounts;
