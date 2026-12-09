// supabase/functions/sp-expiry-reminder/index.ts
// Reminder harian otomatis: SP (Sales Pesanan Storbit) yang mendekati atau
// sudah lewat expired_date (tenggat harus DIKIRIM) dan statusnya masih
// "belum terkirim". Dijadwalkan via pg_cron (migrasi TERPISAH
// 20261208000006_sp_expiry_reminder_cron — sengaja terpisah dari migrasi
// RPC+tabel supaya jadwal bisa dipasang belakangan, setelah fungsi ini
// dideploy & diuji manual) — tidak pernah dipanggil dari browser.
//
// Pola jadwal + auth + relay Resend meniru persis bnf-overdue-reminder/
// index.ts (Deno.serve native, 1 client service-role, dry_run via query
// string, kegagalan di-console.error). Template email meniru
// notify-sp-milestone/index.ts (brand color, struktur tabel).
//
// BEDA dari kedua fungsi itu: ini fungsi PERTAMA di proyek yang punya
// mekanisme dedup bertahap (sebelumnya "tidak ada state sudah pernah
// diingatkan" adalah keputusan produk sadar untuk BNF — lihat komentar di
// bnf-overdue-reminder). Di sini dedup WAJIB (satu SP+tahap+tenggat hanya
// boleh diingatkan sekali, per instruksi Den).
//
// ─── ATURAN TAHAP (keputusan Den, bukan hari persis) ────────────────────────
// Untuk setiap SP kandidat, hitung hari_sisa = expired_date - hari_ini_WIB,
// lalu cari tahap PALING MENDESAK yang SUDAH terpenuhi, urut dari paling
// ketat: hari_sisa<=0 -> LEWAT, <=1 -> H-1, <=3 -> H-3, <=7 -> H-7. Tahap itu
// (tahap_mendesak) diupayakan terkirim lewat email (status='sent' di tabel
// log). Semua tahap yang LEBIH RINGAN (cutoff lebih besar, otomatis ikut
// terpenuhi karena cutoff-nya lebih longgar) dicatat status='skipped' —
// ditandai terlewati, TIDAK dikirim email, supaya tidak dievaluasi ulang
// besok. Contoh: SP baru masuk dengan hari_sisa=2 -> tahap_mendesak=H-3
// (dikirim), H-7 dicatat skipped (2<=7 juga terpenuhi, tapi H-3 lebih
// mendesak). SP dengan hari_sisa=9 tidak mendapat tahap apa pun hari ini
// (9>7) — nol baris ditulis untuknya sampai hari_sisa turun ke 7.
//
// ─── ALUR KLAIM (anti kirim-dobel, anti "tercatat terkirim tapi gagal") ─────
// Semua baris (sent+skipped) di-upsert SEKALIGUS dengan
// ON CONFLICT (sp_order_id, tahap, expired_date) DO NOTHING RETURNING * —
// hanya baris yang BENAR-BENAR baru (belum pernah tercatat untuk kombinasi
// SP+tahap+tenggat itu) yang dikembalikan. Baris status='sent' yang
// berhasil diklaim itulah yang jadi isi email HARI INI. Kalau Resend gagal
// mengirim, baris 'sent' yang BARU diklaim (bukan yang lama) DIHAPUS lagi
// supaya run berikutnya mencoba ulang — baris 'skipped' TIDAK pernah
// dihapus (bukan klaim yang terkait sukses-gagalnya email).
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

type PendingOpenStatus = 'DRAFT' | 'CONFIRMED' | 'MENUNGGU_STOK' | 'PICKING' | 'PACKED'

type Candidate = {
  sp_order_id: string
  sp_no: string
  customer_id: string
  customer_name: string | null
  dc_nama: string | null
  status: PendingOpenStatus
  expired_date: string | null
}

type ItemRow = {
  sku: string | null
  product_name: string | null
  qty: number | null
  shipped_qty: number | null
}

type Tahap = 'LEWAT' | 'H-1' | 'H-3' | 'H-7'

// Satu SP di dalam email: data SP + sisa hari + detail barangnya.
type Row = Candidate & { hariSisa: number; items?: ItemRow[] }

// Urut dari paling ketat ke paling ringan — classify() memilih entri
// PERTAMA yang cutoff-nya terpenuhi sebagai tahap_mendesak.
const LADDER: Array<{ tahap: Tahap; cutoff: number }> = [
  { tahap: 'LEWAT', cutoff: 0 },
  { tahap: 'H-1', cutoff: 1 },
  { tahap: 'H-3', cutoff: 3 },
  { tahap: 'H-7', cutoff: 7 },
]

const TAHAP_URUTAN: Tahap[] = ['LEWAT', 'H-1', 'H-3', 'H-7']

// ─── Tampilan email: mengikuti Nexus Design System Core 1.64.0 ─────────────
// Token (hex dari halaman 02 Colour, mode Light): bg/surface, border,
// text/default, text/muted, accent (ink), badge coral dan sage. Font:
// Inter (isi), Source Serif 4 (judul), PT Mono (nomor dokumen); klien email
// tidak memuat font web, jadi tiap tumpukan font punya cadangan aman.
const DS = {
  page: '#F7F9F7',     // bg/surface
  card: '#FFFFFF',     // bg/page, bg/card
  border: '#DDE4DE',   // border
  text: '#4B584E',     // text/default
  muted: '#677569',    // text/muted
  ink: '#1F2528',      // accent, badge/ink/bg
  on: '#FFFFFF',       // accent/on
  sans: "Inter,'Helvetica Neue',Arial,sans-serif",
  serif: "'Source Serif 4',Georgia,'Times New Roman',serif",
  mono: "'PT Mono','Courier New',monospace",
}

// Aturan Inbox Nexus: lencana coral untuk yang sudah lewat atau hampir
// kedaluwarsa; sage (netral) untuk yang belum mendesak.
const TAHAP_META: Record<Tahap, { label: string; short: string; bg: string; text: string }> = {
  'LEWAT': { label: 'Lewat tenggat', short: 'Lewat', bg: '#F9EBEA', text: '#B63629' },
  'H-1': { label: 'Besok (H-1)', short: 'H-1', bg: '#F9EBEA', text: '#B63629' },
  'H-3': { label: 'H-3', short: 'H-3', bg: '#EFF0ED', text: '#5E6B47' },
  'H-7': { label: 'H-7', short: 'H-7', bg: '#EFF0ED', text: '#5E6B47' },
}

const STATUS_LABELS: Record<PendingOpenStatus, string> = {
  DRAFT: 'Draft',
  CONFIRMED: 'Dikonfirmasi',
  MENUNGGU_STOK: 'Menunggu stok',
  PICKING: 'Picking',
  PACKED: 'Packed',
}

const MAX_ROWS_PER_SECTION = 30

function escapeHtml(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  } as Record<string, string>)[c])
}

// Tanggal hari ini WIB (Asia/Jakarta), format YYYY-MM-DD — cermin
// src/lib/dateUtils.js getTodayWIB(). JANGAN pakai new Date().toISOString()
// (itu UTC) — bug yang sama pernah nyata di FE (SP no. 1232, 26 Agu 2026).
function getTodayWIB(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date())
}

// Selisih hari antara dua tanggal kalender murni (format YYYY-MM-DD, tanpa
// komponen jam) — dijangkar ke UTC tengah malam supaya aman dari DST (tidak
// relevan untuk Asia/Jakarta, tapi sengaja eksplisit daripada implisit).
function daysBetween(targetDate: string, fromDate: string): number {
  // Date.UTC() mengharapkan bulan 0-indexed (0=Januari) — targetDate/
  // fromDate adalah "YYYY-MM-DD" dengan bulan 1-indexed, jadi WAJIB -1.
  // Tanpa ini, bulan 12 (Desember) akan overflow jadi Januari tahun
  // berikutnya dan seluruh perhitungan hari_sisa salah.
  const [ay, am, ad] = targetDate.split('-').map(Number)
  const [by, bm, bd] = fromDate.split('-').map(Number)
  const a = Date.UTC(ay, am - 1, ad)
  const b = Date.UTC(by, bm - 1, bd)
  return Math.round((a - b) / (1000 * 60 * 60 * 24))
}

function classify(hariSisa: number): { tahapMendesak: Tahap; tahapRingan: Tahap[] } | null {
  for (let i = 0; i < LADDER.length; i++) {
    if (hariSisa <= LADDER[i].cutoff) {
      return { tahapMendesak: LADDER[i].tahap, tahapRingan: LADDER.slice(i + 1).map((x) => x.tahap) }
    }
  }
  return null // hari_sisa > 7 — belum masuk tahap apa pun
}

const BULAN = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des']

// "2026-12-10" -> "10 Des 2026" (format tanggal Nexus: 24 Nov 2026)
function formatTanggal(iso: string | null): string {
  if (!iso) return '—'
  const [y, m, d] = iso.split('-').map(Number)
  return `${d} ${BULAN[m - 1]} ${y}`
}

function sisaLabel(hariSisa: number): string {
  if (hariSisa < 0) return `Lewat ${Math.abs(hariSisa)} hari`
  if (hariSisa === 0) return 'Hari ini'
  return `Sisa ${hariSisa} hari`
}

function buildDetailUrl(customerId: string, spNo: string): string {
  return `https://nexus.msigroup.co.id/logistics-warehouse/warehouse/sales-order/${customerId}/${encodeURIComponent(spNo)}`
}

function badge(tahap: Tahap, text: string): string {
  const m = TAHAP_META[tahap]
  return `<span style="display:inline-block; background:${m.bg}; color:${m.text}; font-family:${DS.sans}; font-size:12px; line-height:16px; font-weight:600; padding:3px 10px; border-radius:6px; white-space:nowrap;">${escapeHtml(text)}</span>`
}

const MAX_ITEMS_PER_SP = 5

// 8230 -> "8.230" (pemisah ribuan Indonesia, tanpa bergantung pada ICU runtime)
function formatQty(n: number | null): string {
  if (n === null || n === undefined) return '—'
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.')
}

// Detail barang per SP: nama, SKU (kode), qty. Maksimal MAX_ITEMS_PER_SP baris,
// sisanya diringkas supaya email tidak memanjang.
function renderItems(items?: ItemRow[]): string {
  if (!items || items.length === 0) return ''
  const shown = items.slice(0, MAX_ITEMS_PER_SP)
  const more = items.length - shown.length
  const th = `font-family:${DS.sans}; font-size:11px; line-height:16px; font-weight:600; letter-spacing:0.08em; text-transform:uppercase; color:${DS.muted};`
  const body = shown
    .map((it) => {
      const dikirim = (it.shipped_qty ?? 0) > 0
        ? `<div style="font-size:12px; line-height:16px; font-weight:normal; color:${DS.muted};">dikirim ${escapeHtml(formatQty(it.shipped_qty))}</div>`
        : ''
      return `<tr>
  <td style="padding:8px 0 8px 12px; border-top:1px solid ${DS.border}; vertical-align:top; font-family:${DS.sans};">
    <div style="font-size:13px; line-height:18px; color:${DS.ink};">${escapeHtml(it.product_name ?? '—')}</div>
    <div style="font-family:${DS.mono}; font-size:12px; line-height:16px; color:${DS.muted};">${escapeHtml(it.sku ?? '—')}</div>
  </td>
  <td align="right" style="padding:8px 12px 8px 12px; border-top:1px solid ${DS.border}; vertical-align:top; white-space:nowrap; font-family:${DS.sans}; font-size:13px; line-height:18px; font-weight:600; color:${DS.ink};">${escapeHtml(formatQty(it.qty))}${dikirim}</td>
</tr>`
    })
    .join('')
  const moreRow = more > 0
    ? `<tr><td colspan="2" style="padding:8px 12px; border-top:1px solid ${DS.border}; font-family:${DS.sans}; font-size:12px; line-height:16px; color:${DS.muted};">+${more} barang lainnya. Lihat di Nexus.</td></tr>`
    : ''
  return `<table width="100%" cellpadding="0" cellspacing="0" style="background:${DS.page}; border:1px solid ${DS.border}; border-radius:8px;">
<tr><td style="padding:8px 0 6px 12px; ${th}">Barang</td><td align="right" style="padding:8px 12px 6px 12px; ${th}">Qty</td></tr>
${body}${moreRow}
</table>`
}

// Satu SP = satu baris dua kolom. Kiri: nomor SP (kode, tautan), customer,
// DC dan status. Kanan: lencana sisa hari dan tanggal expired. Tanpa tabel
// banyak kolom, supaya teks tidak terpotong di layar sempit.
function renderRows(tahap: Tahap, rows: Array<Row>): string {
  return rows
    .map(
      (r) => {
        const adaItem = !!r.items && r.items.length > 0
        const padB = adaItem ? 8 : 14
        return `<tr>
  <td style="padding:14px 0 ${padB}px; border-top:1px solid ${DS.border}; vertical-align:top; font-family:${DS.sans};">
    <a href="${buildDetailUrl(r.customer_id, r.sp_no)}" style="font-family:${DS.mono}; font-size:14px; line-height:20px; font-weight:bold; color:${DS.ink}; text-decoration:none;">SP ${escapeHtml(r.sp_no)}</a>
    <div style="font-size:14px; line-height:20px; font-weight:500; color:${DS.ink}; margin-top:4px;">${escapeHtml(r.customer_name ?? '—')}</div>
    <div style="font-size:13px; line-height:18px; color:${DS.muted}; margin-top:2px;">${escapeHtml(r.dc_nama ?? '—')} &middot; ${escapeHtml(STATUS_LABELS[r.status] ?? r.status)}</div>
  </td>
  <td align="right" style="padding:14px 0 ${padB}px 16px; border-top:1px solid ${DS.border}; vertical-align:top; white-space:nowrap; font-family:${DS.sans};">
    ${badge(tahap, sisaLabel(r.hariSisa))}
    <div style="font-size:12px; line-height:16px; color:${DS.muted}; margin-top:8px;">Expired</div>
    <div style="font-size:13px; line-height:18px; font-weight:600; color:${DS.ink};">${escapeHtml(formatTanggal(r.expired_date))}</div>
  </td>
</tr>${adaItem ? `
<tr><td colspan="2" style="padding:0 0 14px;">${renderItems(r.items)}</td></tr>` : ''}`
      },
    )
    .join('')
}

function renderSection(tahap: Tahap, rows: Array<Row>): string {
  if (rows.length === 0) return ''
  const shown = rows.slice(0, MAX_ROWS_PER_SECTION)
  const overflow = rows.length - shown.length
  return `<table width="100%" cellpadding="0" cellspacing="0" style="margin:24px 0 0;"><tr>
<td style="font-family:${DS.sans}; font-size:11px; line-height:16px; font-weight:600; letter-spacing:0.08em; text-transform:uppercase; color:${DS.muted};">${escapeHtml(TAHAP_META[tahap].label)} &middot; ${rows.length} SP</td>
</tr></table>
<table width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 0;">
${renderRows(tahap, shown)}
</table>
${overflow > 0 ? `<div style="font-family:${DS.sans}; font-size:12px; color:${DS.muted}; padding-top:10px; border-top:1px solid ${DS.border};">+${overflow} SP lainnya pada tahap ini. Lihat daftar lengkap di Nexus.</div>` : ''}`
}

// Strip ringkasan: empat sel, satu per tahap (label overline, angka besar).
function renderStrip(byTahap: Record<Tahap, Array<Row>>): string {
  const cells = TAHAP_URUTAN.map(
    (t, i) => `<td align="center" width="25%" style="padding:12px 4px; ${i > 0 ? `border-left:1px solid ${DS.border};` : ''} font-family:${DS.sans};">
<div style="font-size:11px; line-height:16px; font-weight:600; letter-spacing:0.08em; text-transform:uppercase; color:${DS.muted};">${escapeHtml(TAHAP_META[t].short)}</div>
<div style="font-size:24px; line-height:32px; font-weight:600; color:${DS.ink};">${byTahap[t].length}</div>
</td>`,
  ).join('')
  return `<table width="100%" cellpadding="0" cellspacing="0" style="background:${DS.page}; border:1px solid ${DS.border}; border-radius:8px; margin-top:20px;"><tr>${cells}</tr></table>`
}

function buildEmailHtml(byTahap: Record<Tahap, Array<Row>>, tanpaTanggal: number, tanggalHariIni: string): string {
  const sections = TAHAP_URUTAN.map((t) => renderSection(t, byTahap[t])).join('')
  const totalSp = TAHAP_URUTAN.reduce((s, t) => s + byTahap[t].length, 0)
  return `<table width="100%" cellpadding="0" cellspacing="0" style="background:${DS.page};">
<tr><td align="center" style="padding:24px 12px;">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">

<tr><td style="padding:0 4px 16px;">
<table cellpadding="0" cellspacing="0"><tr>
<td style="background:${DS.ink}; color:${DS.on}; font-family:${DS.sans}; font-size:16px; line-height:32px; font-weight:bold; width:32px; height:32px; text-align:center; border-radius:8px;">N</td>
<td style="padding-left:10px; font-family:${DS.sans}; font-size:15px; font-weight:600; color:${DS.ink};">Nexus</td>
</tr></table>
</td></tr>

<tr><td style="background:${DS.card}; border:1px solid ${DS.border}; border-radius:12px; padding:28px 24px;">

<div style="font-family:${DS.sans}; font-size:11px; line-height:16px; font-weight:600; letter-spacing:0.08em; text-transform:uppercase; color:${DS.muted};">Pengingat tenggat kirim &middot; ${escapeHtml(formatTanggal(tanggalHariIni))}</div>
<div style="font-family:${DS.serif}; font-size:22px; line-height:30px; font-weight:600; color:${DS.ink}; margin-top:6px;">${totalSp} SP perlu perhatian</div>
<div style="font-family:${DS.sans}; font-size:14px; line-height:20px; color:${DS.text}; margin-top:6px;">Mendekati atau melewati tenggat kirim dan belum dikirim.</div>

${renderStrip(byTahap)}

${sections}

${tanpaTanggal > 0 ? `<div style="font-family:${DS.sans}; font-size:12px; line-height:18px; color:${DS.muted}; margin-top:24px; padding-top:12px; border-top:1px solid ${DS.border};">${tanpaTanggal} SP belum punya tanggal expired, jadi tidak ikut dihitung.</div>` : ''}

<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:28px;"><tr>
<td align="center" style="background:${DS.ink}; border-radius:8px;">
<a href="https://nexus.msigroup.co.id/logistics-warehouse/warehouse/sales-order" style="display:block; font-family:${DS.sans}; font-size:14px; line-height:20px; font-weight:600; color:${DS.on}; text-decoration:none; padding:12px 16px;">Buka daftar SP di Nexus</a>
</td></tr></table>

</td></tr>

<tr><td align="center" style="padding:16px 12px 0; font-family:${DS.sans}; font-size:12px; line-height:18px; color:${DS.muted};">Email otomatis dari Nexus, MSI Group. Jangan dibalas ke alamat ini.</td></tr>

</table>
</td></tr>
</table>`
}

Deno.serve(async (req) => {
  const url = new URL(req.url)
  const dryRun = url.searchParams.get('dry_run') === 'true'
  const skipLog = url.searchParams.get('skip_log') === 'true'

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )

  const todayWIB = getTodayWIB()

  const { data: candidates, error } = await supabase.rpc('get_sp_expiry_candidates')
  if (error) {
    console.error('[sp-expiry-reminder] get_sp_expiry_candidates gagal:', error)
    return new Response(JSON.stringify({ error: error.message }), { status: 500 })
  }

  const rows = (candidates ?? []) as Candidate[]
  const tanpaTanggal = rows.filter((r) => !r.expired_date).length

  // Klasifikasikan setiap SP berekspired_date. hariSisa negatif = sudah
  // lewat. SP dengan hari_sisa > 7 (classify() -> null) dilewati total —
  // nol baris ditulis, belum waktunya.
  type Classified = Candidate & { hariSisa: number; tahapMendesak: Tahap; tahapRingan: Tahap[]; items?: ItemRow[] }
  const classified: Classified[] = []
  for (const r of rows) {
    if (!r.expired_date) continue
    const hariSisa = daysBetween(r.expired_date, todayWIB)
    const hasil = classify(hariSisa)
    if (!hasil) continue
    classified.push({ ...r, hariSisa, tahapMendesak: hasil.tahapMendesak, tahapRingan: hasil.tahapRingan })
  }
  // Paling mendesak dulu (expired_date naik), lalu nomor SP.
  classified.sort((a, b) => (a.expired_date! < b.expired_date! ? -1 : a.expired_date! > b.expired_date! ? 1 : a.sp_no.localeCompare(b.sp_no)))

  // Detail barang (SKU, nama, qty) untuk SP yang akan masuk email. Kegagalan
  // di sini TIDAK boleh menahan pengingat: email tetap terkirim tanpa rincian.
  if (!dryRun && classified.length > 0) {
    const { data: itemRows, error: itemErr } = await supabase
      .from('sp_items')
      .select('sp_no, customer_id, sku, product_name, qty, shipped_qty')
      .in('sp_no', [...new Set(classified.map((c) => c.sp_no))])
      .order('sku', { ascending: true })
    if (itemErr) {
      console.error('[sp-expiry-reminder] ambil sp_items gagal (email tanpa rincian barang):', itemErr)
    } else {
      const byKey = new Map<string, ItemRow[]>()
      for (const it of itemRows ?? []) {
        const k = `${it.customer_id}|${it.sp_no}`
        const arr = byKey.get(k) ?? []
        arr.push({ sku: it.sku, product_name: it.product_name, qty: it.qty, shipped_qty: it.shipped_qty })
        byKey.set(k, arr)
      }
      for (const c of classified) c.items = byKey.get(`${c.customer_id}|${c.sp_no}`) ?? []
    }
  }

  // Baris yang akan diklaim ke sp_expiry_reminder_log: satu 'sent' per SP
  // (tahap_mendesak) + satu 'skipped' per tahap lebih ringan yang ikut
  // terpenuhi.
  type ClaimRow = {
    sp_order_id: string
    sp_no: string
    customer_id: string
    tahap: Tahap
    status: 'sent' | 'skipped'
    expired_date: string
  }
  const claimRows: ClaimRow[] = []
  for (const c of classified) {
    claimRows.push({
      sp_order_id: c.sp_order_id, sp_no: c.sp_no, customer_id: c.customer_id,
      tahap: c.tahapMendesak, status: 'sent', expired_date: c.expired_date!,
    })
    for (const t of c.tahapRingan) {
      claimRows.push({
        sp_order_id: c.sp_order_id, sp_no: c.sp_no, customer_id: c.customer_id,
        tahap: t, status: 'skipped', expired_date: c.expired_date!,
      })
    }
  }

  // ─── dry_run: hitung & tunjukkan, nol tulis, nol kirim ───────────────────
  if (dryRun) {
    const byTahapDry: Record<Tahap, Classified[]> = { 'LEWAT': [], 'H-1': [], 'H-3': [], 'H-7': [] }
    for (const c of classified) byTahapDry[c.tahapMendesak].push(c)
    return new Response(
      JSON.stringify({
        dry_run: true,
        hari_ini_wib: todayWIB,
        diperiksa: rows.length,
        tanpa_expired_date: tanpaTanggal,
        akan_dikirim: classified.length,
        per_tahap: TAHAP_URUTAN.map((t) => ({
          tahap: t,
          jumlah: byTahapDry[t].length,
          daftar: byTahapDry[t].map((c) => ({
            sp_no: c.sp_no, customer: c.customer_name, dc: c.dc_nama,
            status: c.status, expired_date: c.expired_date, hari_sisa: c.hariSisa,
            tahap_ringan_ikut_tercatat: c.tahapRingan,
          })),
        })),
      }, null, 2),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }

  // ─── skip_log: kirim sungguhan, TIDAK menulis sp_expiry_reminder_log ─────
  if (skipLog) {
    const byTahapTest: Record<Tahap, Classified[]> = { 'LEWAT': [], 'H-1': [], 'H-3': [], 'H-7': [] }
    for (const c of classified) byTahapTest[c.tahapMendesak].push(c)

    if (classified.length === 0) {
      await supabase.from('sp_expiry_reminder_runs').insert({
        sp_checked: rows.length, sp_due: 0, emails_sent: 0,
        note: 'skip_log=true (uji kirim) — nol kandidat, nol email.',
      })
      return new Response(JSON.stringify({ skip_log: true, diperiksa: rows.length, akan_dikirim: 0, dikirim: 0 }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }

    const hasil = await kirimRingkasan(byTahapTest, tanpaTanggal)
    await supabase.from('sp_expiry_reminder_runs').insert({
      sp_checked: rows.length, sp_due: classified.length, emails_sent: hasil.ok ? 1 : 0,
      note: hasil.ok
        ? `skip_log=true (uji kirim) — ${classified.length} SP, TIDAK ditulis ke sp_expiry_reminder_log.`
        : `skip_log=true (uji kirim) — Resend gagal: ${hasil.pesan}`,
    })
    return new Response(
      JSON.stringify({ skip_log: true, diperiksa: rows.length, akan_dikirim: classified.length, dikirim: hasil.ok ? 1 : 0, resend_error: hasil.ok ? undefined : hasil.pesan }),
      { status: hasil.ok ? 200 : 502, headers: { 'Content-Type': 'application/json' } },
    )
  }

  // ─── Run NYATA: klaim dulu, baru kirim ───────────────────────────────────
  if (claimRows.length === 0) {
    await supabase.from('sp_expiry_reminder_runs').insert({
      sp_checked: rows.length, sp_due: 0, emails_sent: 0, note: null,
    })
    return new Response(JSON.stringify({ diperiksa: rows.length, sp_due: 0, dikirim: 0 }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
  }

  const { data: claimed, error: claimErr } = await supabase
    .from('sp_expiry_reminder_log')
    .upsert(claimRows, { onConflict: 'sp_order_id,tahap,expired_date', ignoreDuplicates: true })
    .select('id, sp_order_id, tahap, status')

  if (claimErr) {
    console.error('[sp-expiry-reminder] klaim sp_expiry_reminder_log gagal:', claimErr)
    await supabase.from('sp_expiry_reminder_runs').insert({
      sp_checked: rows.length, sp_due: 0, emails_sent: 0,
      note: `Klaim log gagal, nol email dikirim: ${claimErr.message}`,
    })
    return new Response(JSON.stringify({ error: claimErr.message }), { status: 500 })
  }

  const claimedSent = (claimed ?? []).filter((r) => r.status === 'sent')
  if (claimedSent.length === 0) {
    // Seluruh tahap_mendesak hari ini sudah tercatat sebelumnya (mis. cron
    // dijalankan dua kali hari yang sama) — nol SP baru untuk diingatkan.
    await supabase.from('sp_expiry_reminder_runs').insert({
      sp_checked: rows.length, sp_due: 0, emails_sent: 0,
      note: 'Seluruh tahap_mendesak kandidat sudah tercatat sebelumnya untuk tenggat yang sama.',
    })
    return new Response(JSON.stringify({ diperiksa: rows.length, sp_due: 0, dikirim: 0 }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
  }

  const claimedSpIds = new Set(claimedSent.map((r) => r.sp_order_id))
  const byTahap: Record<Tahap, Classified[]> = { 'LEWAT': [], 'H-1': [], 'H-3': [], 'H-7': [] }
  for (const c of classified) {
    if (claimedSpIds.has(c.sp_order_id)) byTahap[c.tahapMendesak].push(c)
  }

  const hasil = await kirimRingkasan(byTahap, tanpaTanggal)

  if (!hasil.ok) {
    // Jangan sampai ada SP yang tercatat 'sent' padahal emailnya gagal —
    // hapus HANYA klaim 'sent' yang baru diklaim run ini (bukan 'skipped',
    // bukan klaim lama), supaya run besok mencoba lagi.
    const idsToDelete = claimedSent.map((r) => r.id)
    const { error: delErr } = await supabase.from('sp_expiry_reminder_log').delete().in('id', idsToDelete)
    if (delErr) console.error('[sp-expiry-reminder] rollback klaim gagal:', delErr)

    await supabase.from('sp_expiry_reminder_runs').insert({
      sp_checked: rows.length, sp_due: 0, emails_sent: 0,
      note: `Resend gagal, ${idsToDelete.length} klaim 'sent' dihapus untuk dicoba lagi besok: ${hasil.pesan}`,
    })
    return new Response(JSON.stringify({ diperiksa: rows.length, sp_due: claimedSent.length, dikirim: 0, resend_error: hasil.pesan }), {
      status: 502, headers: { 'Content-Type': 'application/json' },
    })
  }

  await supabase.from('sp_expiry_reminder_runs').insert({
    sp_checked: rows.length, sp_due: claimedSent.length, emails_sent: 1, note: null,
  })
  return new Response(JSON.stringify({ diperiksa: rows.length, sp_due: claimedSent.length, dikirim: 1 }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  })

  // ─── Helper lokal: kirim satu email ringkasan ke Resend ──────────────────
  async function kirimRingkasan(
    grouped: Record<Tahap, Classified[]>,
    tanpaTgl: number,
  ): Promise<{ ok: boolean; pesan: string }> {
    const recipientsRaw = Deno.env.get('SP_EXPIRY_RECIPIENTS') ?? ''
    const recipients = recipientsRaw.split(',').map((s) => s.trim()).filter(Boolean)
    if (recipients.length === 0) {
      console.error('[sp-expiry-reminder] SP_EXPIRY_RECIPIENTS belum di-set atau kosong.')
      return { ok: false, pesan: 'SP_EXPIRY_RECIPIENTS belum di-set atau kosong.' }
    }

    const resendKey = Deno.env.get('RESEND_API_KEY')
    if (!resendKey) {
      console.error('[sp-expiry-reminder] RESEND_API_KEY is not set.')
      return { ok: false, pesan: 'RESEND_API_KEY belum di-set.' }
    }
    const from = Deno.env.get('RESEND_FROM_EMAIL') ?? 'Nexus by MSI <onboarding@resend.dev>'

    const totalSp = TAHAP_URUTAN.reduce((s, t) => s + grouped[t].length, 0)
    const html = buildEmailHtml(grouped, tanpaTgl, todayWIB)

    try {
      const resendRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from,
          to: recipients,
          subject: `[Nexus] ${totalSp} SP Mendekati/Lewat Tenggat Kirim — ${todayWIB}`,
          html,
        }),
      })
      if (resendRes.ok) return { ok: true, pesan: 'ok' }
      const errBody = await resendRes.json().catch(() => null)
      console.error('[sp-expiry-reminder] Resend gagal:', errBody)
      return { ok: false, pesan: JSON.stringify(errBody ?? { status: resendRes.status }) }
    } catch (e) {
      console.error('[sp-expiry-reminder] fetch Resend gagal:', e)
      return { ok: false, pesan: String(e) }
    }
  }
})
