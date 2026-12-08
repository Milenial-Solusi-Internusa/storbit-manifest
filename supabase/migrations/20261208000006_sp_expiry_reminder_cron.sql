-- =============================================================================
-- Migration: 20261208000006_sp_expiry_reminder_cron
-- Phase:     Alert email harian SP mendekati/lewat expired_date — jadwal cron.
-- Depends:   20261208000005_sp_expiry_reminder_rpc_and_tables (RPC + tabel)
--            SUDAH dijalankan DAN Edge Function sp-expiry-reminder SUDAH
--            di-deploy SEBELUM migrasi ini dijalankan — kalau belum,
--            net.http_post akan gagal connect ke URL yang belum ada begitu
--            jadwal ini jalan pertama kali.
-- Status:    sudah diterapkan di production 9 Des 2026 via SQL Editor.
--            Diverifikasi 9 Des 2026 — isi cron.job.command byte-for-byte
--            identik dengan SELECT net.http_post(...) di bawah, termasuk
--            timeout_milliseconds := 15000. SENGAJA file TERPISAH dari
--            migrasi RPC+tabel supaya jadwal cron bisa dipasang BELAKANGAN,
--            setelah fungsi dideploy & diuji manual (dry_run + skip_log) —
--            bukan otomatis aktif begitu migrasi tabel/RPC jalan.
--
-- CATATAN: reuse secret Vault 'aging_pipeline_key' yang sudah ada (service
-- role key, dipakai juga aging-pipeline/bnf-overdue-reminder/
-- notify-sp-milestone) — pola identik, bukan secret baru.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

SELECT cron.schedule(
  'sp-expiry-reminder-harian',
  '0 0 * * *',  -- 00:00 UTC = 07:00 WIB
  $cron$
  SELECT net.http_post(
    url := 'https://untmpqceexwxzuhlmyrg.supabase.co/functions/v1/sp-expiry-reminder',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (
        SELECT decrypted_secret FROM vault.decrypted_secrets
        WHERE name = 'aging_pipeline_key'
      )
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 15000
  );
  $cron$
);

-- Verifikasi:
-- SELECT jobid, jobname, schedule, active FROM cron.job
-- WHERE jobname = 'sp-expiry-reminder-harian';
--
-- Cek hasil eksekusi:
-- SELECT id, status_code, content::jsonb FROM net._http_response
-- ORDER BY id DESC LIMIT 5;
--
-- Test manual sebelum menunggu jadwal (dry run, tidak kirim/tulis apa pun):
-- curl -X POST 'https://untmpqceexwxzuhlmyrg.supabase.co/functions/v1/sp-expiry-reminder?dry_run=true' \
--   -H "Authorization: Bearer <SERVICE_ROLE_KEY>"
--
-- Matikan sementara:
-- SELECT cron.unschedule('sp-expiry-reminder-harian');

-- =============================================================================
-- ROLLBACK
-- =============================================================================
-- SELECT cron.unschedule('sp-expiry-reminder-harian');
-- (GRANT/CREATE EXTENSION sengaja tidak di-rollback — aman/idempotent tetap
-- ada meski cron job dimatikan, sama seperti preseden migrasi serupa)
