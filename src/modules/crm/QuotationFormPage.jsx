// src/modules/crm/QuotationFormPage.jsx
// Layout: header kiri 60% + sticky summary kanan 40%
// Sectioned line items dengan currency IDR/USD per row + kurs USD manual
import { useState, useEffect, useCallback, useMemo } from 'react';
import ProductPicker from '../../components/ProductPicker';
import { ChevronLeft, Plus, Trash2, Save, Receipt, Check } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/useAuth';
import { logAudit, ACTION_TYPES, ENTITY_TYPES } from '../../lib/auditLogger';
import { useDropdownOptions } from '../../hooks/useDropdownOptions';
import { useProducts } from '../../hooks/useProducts';
import { PPN_RATE, PPN_RATE_FREIGHT_FORWARDING } from '../../lib/taxConstants';
import { getTodayWIB } from '../../lib/dateUtils';
import { formatQuotationNo, pickActiveQuotation } from './quotationVersion';

// Cegah scroll roda mouse mengubah nilai input type=number saat ter-focus.
const blurOnWheel = (e) => { if (e.currentTarget.type === 'number') e.currentTarget.blur(); };

// ─── Design tokens ────────────────────────────────────────────────────────
const C = {
  bg:        '#F6EFE3',
  bgAlt:     '#EFE6D4',
  surface:   '#FFFDF8',
  surface2:  '#FBF6EC',
  ink:       '#23291E',
  inkSoft:   '#5E6553',
  inkFaint:  '#8A8E7C',
  line:      '#E7DCC8',
  lineSoft:  '#F0E7D6',
  accent:    '#E85A1E',
  accentSoft:'#FEF2EC',
  ok:        '#2E7D4F', okBg: '#E4F0E5', okBd: '#BFDDC4',
  danger:    '#B23227', dangerBg: '#F6E0DB', dangerBd: '#E6BBB2',
  orange:    '#A45A22', orangeBg: '#F6E8D6', orangeBd: '#E7CDA9',
};

const VAT_RATE    = PPN_RATE_FREIGHT_FORWARDING; // 1.1%
const DEFAULT_USD = 16000;
const rp = (n) => 'Rp ' + (Number(n) || 0).toLocaleString('id-ID');

// ─── Pricing authority matrix (BD-06, SOP Pak Adam slide 12) ────────────────
// Returns { tone: 'green'|'orange'|'red', text } based on discount % and user role.
function pricingAuthority(discountPct, erpRole) {
  const d = Number(discountPct) || 0;
  if (d <= 0) return { tone: 'green', text: '✓ No approval required' };
  if (d <= 5) return ['sales_spv', 'manager', 'ceo', 'gm', 'admin', 'super_admin'].includes(erpRole)
    ? { tone: 'green', text: '✓ Within your authority' }
    : { tone: 'orange', text: '⚠ Requires approval from Sales SPV' };
  if (d <= 10) return ['manager', 'ceo', 'gm', 'admin', 'super_admin'].includes(erpRole)
    ? { tone: 'green', text: '✓ Within your authority' }
    : { tone: 'orange', text: '⚠ Requires approval from Sales Manager' };
  if (d <= 15) return ['ceo', 'gm', 'admin', 'super_admin'].includes(erpRole)
    ? { tone: 'green', text: '✓ Within your authority' }
    : { tone: 'orange', text: '⚠ Requires approval from BD GM / Commercial Director' };
  if (d <= 20) return ['ceo', 'super_admin'].includes(erpRole)
    ? { tone: 'green', text: '✓ Within your authority' }
    : { tone: 'red', text: '✗ Requires approval from CEO' };
  return { tone: 'red', text: '✗ Requires approval from CEO + Finance Controller + BoD' };
}
const AUTHORITY_TONE = {
  green:  { bg: '#E4F0E5', bd: '#BFDDC4', color: '#2E7D4F' },
  orange: { bg: '#F6E8D6', bd: '#E7CDA9', color: '#A45A22' },
  red:    { bg: '#F6E0DB', bd: '#E6BBB2', color: '#B23227' },
};

// Fallbacks — used only if the DB fetch (dropdown_options / taxes) fails or is empty.
const SERVICE_TYPES_FALLBACK = [
  { value: 'freight_forwarding', label: 'Freight Forwarding' },
  { value: 'customs',            label: 'Customs Clearance'  },
  { value: 'trading',            label: 'General Trading'    },
];

// Cargo mode — drives the conditional cargo fields. State-only (no DB column).
const CARGO_MODES = [
  { value: 'air',      label: 'Air Freight' },
  { value: 'sea_lcl',  label: 'Sea LCL'     },
  { value: 'sea_fcl',  label: 'Sea FCL'     },
  { value: 'trucking', label: 'Trucking'    },
  { value: 'project',  label: 'Project'     },
];
const CONTAINER_TYPES_FALLBACK = ['20 Feet', '40 Feet', '40 HC', '45 HC'];

const UNIT_LABELS_FALLBACK = [
  'Per CBM', 'Per CBM-Up', 'Per 1-3 CBM', 'Per Waybill',
  'Per KG', 'Per Ton', 'Per 20Ft', 'Per 40Ft',
  'Per Container', 'Per BL', 'Per Shipment', 'Per Trip',
  'Per Day', 'Per Document', 'Per Receipt',
  'Per Unit', 'Per Type', 'Per HS Code', 'Lumpsum',
];

const CURRENCIES = ['IDR', 'USD']; // fallback before DB currencies load

// Kurs baris = TURUNAN dari tabel kurs header (`quotations.exchange_rates`) — satu sumber
// kebenaran. IDR selalu 1. Currency lain diambil dari tabel kurs header; kosong bila currency
// itu belum didaftarkan di header → ditangkap validasi SUBMIT (draft tetap boleh disimpan).
const rateFromRates = (code, rates) => (code === 'IDR' ? 1 : (rates?.[code] ?? ''));

// Buka quotation LAMA: tabel kurs header di-seed dari kurs baris yang sudah tersimpan.
//  • kurs seragam untuk satu currency → seed senyap (total baris TIDAK berubah).
//  • kurs BEDA antar-baris → JANGAN pilih otomatis: currency itu dikosongkan + dilaporkan
//    sbg warning, user memilih satu kurs secara sadar (total baris terdampak akan berubah,
//    tapi user melihatnya — bukan diam-diam).
// Kurs yang SUDAH tersimpan di header tak pernah ditimpa oleh seed.
function seedRatesFromRows(rows, storedRates) {
  const rates    = { ...(storedRates || {}) };
  const warnings = [];
  const byCode   = {};
  rows.forEach(r => {
    const code = r.currency;
    if (!code || code === 'IDR') return;
    const v = Number(r.exchange_rate);
    if (!v) return;
    (byCode[code] = byCode[code] || new Set()).add(v);
  });
  Object.keys(byCode).forEach(code => {
    if (rates[code] != null && rates[code] !== '') return; // sudah ada di header → hormati
    const vals = [...byCode[code]].sort((a, b) => a - b);
    if (vals.length === 1) rates[code] = vals[0];
    else warnings.push({ code, values: vals });
  });
  return { rates, warnings };
}

// VAT/PPN options + service-type → default rate (customs = 11%, else 1.1%).
const VAT_OPTIONS_FALLBACK = [
  { value: 0,     label: '0%' },
  { value: 0.011, label: '1,1%' },
  { value: PPN_RATE, label: '11%' },
];
const vatDefaultFor = (st) => (/custom/i.test(st || '') ? PPN_RATE : VAT_RATE);
// Indonesian-formatted PPN label, e.g. "PPN 1,1%" / "PPN 11%" / "PPN 0%".
const vatLabel = (rate) => {
  const r = Number(rate);
  return 'PPN ' + (r * 100).toFixed(r === 0.011 ? 1 : 0).replace('.', ',') + '%';
};

// ─── Helpers ──────────────────────────────────────────────────────────────
const freshRow = () => ({
  id:          crypto.randomUUID(),
  description: '',
  cost_price:  0,
  currency:    'IDR',
  unit_price:  0,
  qty:         1,
  unit_label:  'Per 20Ft',
  exchange_rate: 1,
  total:       0,
  if_any:      false,   // "If Any": baris tetap tampil tapi di-exclude dari semua total
});

const freshSection = (name = 'ORIGIN CHARGES') => ({
  id:   crypto.randomUUID(),
  name,
  rows: [freshRow()],
});

function calcRowTotal(row) {
  const price = Number(row.unit_price) || 0;
  const qty   = Number(row.qty) || 0;
  // IDR → ×1; SEMUA currency lain (USD/EUR/SGD/JPY/MYR/…) → ×kurs per baris (exchange_rate).
  const rate  = row.currency === 'IDR' ? 1 : (Number(row.exchange_rate) || 0);
  return Math.round(price * qty * rate);
}

// ─── Atoms ────────────────────────────────────────────────────────────────
const inpStyle = (extra = {}) => ({
  width: '100%', height: 40, borderRadius: 9,
  border: `1px solid ${C.line}`, background: C.surface,
  padding: '0 12px', fontSize: 13.5, color: C.ink,
  outline: 'none', fontFamily: 'inherit', boxSizing: 'border-box',
  transition: 'border-color .14s',
  ...extra,
});

function Field({ label, req, children, full }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, gridColumn: full ? '1 / -1' : undefined }}>
      <label style={{ fontSize: 12, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', color: C.inkSoft }}>
        {label}{req && <span style={{ color: C.danger }}> *</span>}
      </label>
      {children}
    </div>
  );
}

// ─── Document number generator ────────────────────────────────────────────
// Nomor quotation DITURUNKAN dari nomor inquiry-nya: INQ/MSI/2026/007 menjadi
// QUO/MSI/2026/007. Sebelumnya ia mengambil deret sendiri lewat
// increment_document_sequence('QUO'), sehingga INQ/.../007 bisa melahirkan
// QUO/.../031 — dua nomor yang tak bisa dihubungkan tanpa membuka datanya.
//
// Konsekuensi struktural yang DISENGAJA: satu inquiry = satu quotation_no.
// Quotation KEDUA dari inquiry yang sama akan menabrak UNIQUE (quotation_no,
// revision) — itu memang jalur yang benar, karena yang kedua seharusnya
// REVISI, bukan quotation baru. Guard di `dupActive` mencegah user sampai ke
// sana, dan handler 23505 di handleSave menangkap sisanya.
//
// UNIQUE-nya TIDAK melibatkan inquiry_id/company_id — dua inquiry BERBEDA
// bisa menurunkan nomor yang SAMA (kasus nyata: quotation dibuat dari satu
// inquiry, lalu di mode edit inquiry-nya diganti via dropdown, sehingga
// inquiry_id berubah tapi quotation_no lama tetap melekat — lihat Task 3,
// 15 Des 2026). handleSave membedakan collision di INQUIRY SENDIRI (blokir,
// arahkan ke revisi) dari collision LINTAS inquiry (retry otomatis dengan
// sufiks -ALT2, -ALT3, dst — lihat blok CREATE di handleSave).
//
// Efek samping: baris 'QUO' di document_sequences jadi dorman. Tidak di-drop
// (tak berbahaya), tapi jangan dikira rusak.
//
// Segmen dipecah per '/' — BUKAN .replace('INQ','QUO'), karena nama customer
// pun bisa memuat "INQ".
function quotationNoFromInquiry(inquiryNo) {
  const parts = String(inquiryNo || '').split('/');
  // No silent fallback: nomor karangan jauh lebih berbahaya daripada simpan
  // yang gagal. Caller's try/catch yang menampilkan pesannya.
  if (parts.length < 2 || parts[0] !== 'INQ') {
    throw new Error(
      `Inquiry number "${inquiryNo || '(empty)'}" does not follow the INQ/... format, `
      + 'so the quotation number cannot be derived from it. Fix the inquiry number first.',
    );
  }
  parts[0] = 'QUO';
  return parts.join('/');
}

// ─── Section component ────────────────────────────────────────────────────
function SectionCard({ section, onUpdateName, onAddRow, onRemoveRow, onUpdateRow, onRemoveSection, canRemove, currencies, unitLabels, products }) {
  const currencyCodes = (currencies && currencies.length) ? currencies.map(c => c.code) : CURRENCIES;
  const unitOptions = (unitLabels && unitLabels.length) ? unitLabels : UNIT_LABELS_FALLBACK;
  const cellInp = (extra = {}) => ({
    width: '100%', height: 34, borderRadius: 7, border: `1px solid ${C.line}`,
    background: C.surface, padding: '0 8px', fontSize: 12.5, color: C.ink,
    outline: 'none', fontFamily: 'inherit', boxSizing: 'border-box', ...extra,
  });

  return (
    <div style={{ background: C.surface, borderRadius: 12, border: `1px solid ${C.line}`, overflow: 'hidden', boxShadow: '0 1px 4px rgba(35,41,30,.05)' }}>
      {/* Section header bar */}
      <div style={{ background: C.surface2, padding: '10px 14px', display: 'flex', alignItems: 'center', gap: 10, borderBottom: `1px solid ${C.line}` }}>
        <input
          value={section.name}
          onChange={e => onUpdateName(section.id, e.target.value)}
          style={{
            flex: 1, height: 32, borderRadius: 7, border: `1px solid ${C.line}`,
            background: C.surface, padding: '0 10px', fontSize: 12, fontWeight: 700,
            textTransform: 'uppercase', letterSpacing: '.5px', color: C.inkSoft,
            outline: 'none', fontFamily: 'inherit', boxSizing: 'border-box',
          }}
        />
        <button
          onClick={() => onAddRow(section.id)}
          style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '5px 12px', borderRadius: 6, border: `1px solid ${C.line}`, background: C.surface, color: C.inkSoft, fontSize: 12, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap' }}
        >
          <Plus size={12} /> Add Row
        </button>
        {canRemove && (
          <button
            onClick={() => onRemoveSection(section.id)}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: C.danger, padding: 4, display: 'flex', alignItems: 'center' }}
          >
            <Trash2 size={15} />
          </button>
        )}
      </div>

      {/* Rows table */}
      <div style={{ overflowX: 'auto' }}>
        <table className="q-item-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
          <thead>
            <tr style={{ borderBottom: `1px solid ${C.lineSoft}` }}>
              <th style={{ padding: '7px 8px', textAlign: 'left', fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', color: '#1B4D8A', whiteSpace: 'nowrap', background: '#F08C7D' }}>Description</th>
              <th className="no-print" style={{ padding: '7px 8px', textAlign: 'right', fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', color: '#1B4D8A', whiteSpace: 'nowrap', background: '#F08C7D' }}>Cost Price</th>
              <th style={{ padding: '7px 8px', textAlign: 'center', fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', color: '#1B4D8A', whiteSpace: 'nowrap', background: '#F08C7D' }}>Currency</th>
              <th style={{ padding: '7px 8px', textAlign: 'right', fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', color: '#1B4D8A', whiteSpace: 'nowrap', background: '#F08C7D' }}>Kurs</th>
              <th style={{ padding: '7px 8px', textAlign: 'right', fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', color: '#1B4D8A', whiteSpace: 'nowrap', background: '#F08C7D' }}>Sell Price</th>
              <th style={{ padding: '7px 8px', textAlign: 'center', fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', color: '#1B4D8A', whiteSpace: 'nowrap', background: '#F08C7D' }}>Unit Label</th>
              <th style={{ padding: '7px 8px', textAlign: 'center', fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', color: '#1B4D8A', whiteSpace: 'nowrap', background: '#F08C7D' }}>QTY</th>
              <th style={{ padding: '7px 8px', textAlign: 'right', fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', color: '#1B4D8A', whiteSpace: 'nowrap', background: '#F08C7D' }}>Total IDR</th>
              <th className="no-print" style={{ padding: '7px 8px', textAlign: 'center', fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', color: '#1B4D8A', whiteSpace: 'nowrap', background: '#F08C7D' }}>If Any</th>
              <th style={{ padding: '7px 8px', background: '#F08C7D' }}></th>
            </tr>
          </thead>
          <tbody>
            {section.rows.map((row) => (
              <tr key={row.id} style={{ borderBottom: `1px solid ${C.lineSoft}` }}>
                <td style={{ padding: '6px 6px', minWidth: 160 }}>
                  <ProductPicker
                    value={row.description}
                    products={products}
                    inputStyle={cellInp()}
                    onChangeText={(v) => onUpdateRow(section.id, row.id, 'description', v)}
                    onPick={(p) => {
                      onUpdateRow(section.id, row.id, 'description', p.name);
                      const unitVal = p.unit || p.uom;
                      if (unitVal) onUpdateRow(section.id, row.id, 'unit_label', unitVal);
                      const price = Number(p.default_price) || 0;
                      if (price > 0) onUpdateRow(section.id, row.id, 'unit_price', price);
                    }}
                  />
                </td>
                <td className="no-print" style={{ padding: '6px 6px', width: 100 }}>
                  <input type="number" min="0" value={row.cost_price}
                    onWheel={blurOnWheel}
                    onFocus={(e) => e.target.select()}
                    onChange={(e) => onUpdateRow(section.id, row.id, 'cost_price', e.target.value.replace(/^0+(?=\d)/, ''))}
                    style={cellInp({ textAlign: 'right', borderColor: '#E6BBB2', background: '#FFF6F5' })} />
                </td>
                <td style={{ padding: '6px 6px', width: 72 }}>
                  <select value={row.currency} onChange={e => onUpdateRow(section.id, row.id, 'currency', e.target.value)}
                    style={cellInp({ padding: '0 4px', cursor: 'pointer', textAlign: 'center' })}>
                    {currencyCodes.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </td>
                <td style={{ padding: '6px 6px', width: 96 }}>
                  {row.currency !== 'IDR' ? (
                    // Kurs = turunan tabel kurs header (satu sumber kebenaran) → read-only di baris.
                    <input type="number" value={row.exchange_rate ?? ''} readOnly
                      title="The rate comes from the exchange-rate table in the quotation header. Change it there."
                      placeholder="fill in the header"
                      style={cellInp({ textAlign: 'right', background: C.surface2, color: C.inkSoft, cursor: 'default' })} />
                  ) : (
                    <span style={{ display: 'block', textAlign: 'center', color: C.inkFaint, fontSize: 11 }}>—</span>
                  )}
                </td>
                <td style={{ padding: '6px 6px', width: 110 }}>
                  <input type="number" min="0" value={row.unit_price}
                    onWheel={blurOnWheel}
                    onFocus={(e) => e.target.select()}
                    onChange={(e) => onUpdateRow(section.id, row.id, 'unit_price', e.target.value.replace(/^0+(?=\d)/, ''))}
                    style={cellInp({ textAlign: 'right' })} />
                </td>
                <td style={{ padding: '6px 6px', width: 130 }}>
                  <select value={row.unit_label} onChange={e => onUpdateRow(section.id, row.id, 'unit_label', e.target.value)}
                    className="q-unit-select"
                    style={cellInp({ padding: '0 4px', cursor: 'pointer', textAlign: 'center' })}>
                    {unitOptions.map(u => <option key={u} value={u}>{u}</option>)}
                  </select>
                </td>
                <td style={{ padding: '6px 6px', width: 60 }}>
                  <input type="number" min="0" step="any" value={row.qty}
                    className="qty-input"
                    onWheel={blurOnWheel}
                    onFocus={(e) => e.target.select()}
                    onChange={(e) => onUpdateRow(section.id, row.id, 'qty', e.target.value.replace(/^0+(?=\d)/, ''))}
                    style={cellInp({ textAlign: 'center' })} />
                </td>
                <td style={{ padding: '6px 10px', width: 120, fontWeight: 700, textAlign: 'right', whiteSpace: 'nowrap', color: row.if_any ? C.inkFaint : (row.currency !== 'IDR' ? C.orange : C.ink) }}>
                  {rp(row.total)}
                  {row.currency !== 'IDR' && (
                    <div style={{ fontSize: 10, color: C.inkFaint, fontWeight: 400 }}>
                      {row.currency} {(Number(row.unit_price) || 0).toLocaleString('id-ID')} × {row.qty} × kurs {(Number(row.exchange_rate) || 0).toLocaleString('id-ID')}
                    </div>
                  )}
                  {row.if_any && (
                    <div style={{ fontSize: 9.5, color: C.inkFaint, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.3px' }}>if any · excl. total</div>
                  )}
                </td>
                <td className="no-print" style={{ padding: '6px 6px', width: 52, textAlign: 'center' }}>
                  <input
                    type="checkbox"
                    checked={!!row.if_any}
                    onChange={e => onUpdateRow(section.id, row.id, 'if_any', e.target.checked)}
                    title="If Any — the line still shows, but is not added to any total"
                    style={{ accentColor: '#1B4D8A', width: 15, height: 15, cursor: 'pointer' }}
                  />
                </td>
                <td style={{ padding: '6px 6px', width: 32 }}>
                  {section.rows.length > 1 && (
                    <button onClick={() => onRemoveRow(section.id, row.id)}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', color: C.danger, padding: 2, display: 'flex', alignItems: 'center' }}>
                      <Trash2 size={13} />
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Section subtotal */}
      <div style={{ padding: '8px 14px', borderTop: `1px solid ${C.lineSoft}`, display: 'flex', justifyContent: 'flex-end', background: C.surface2 }}>
        <span style={{ fontSize: 12.5, fontWeight: 700, color: C.inkSoft }}>
          Section total: {rp(section.rows.reduce((s, r) => s + (r.if_any ? 0 : (Number(r.total) || 0)), 0))}
        </span>
      </div>
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────
export default function QuotationFormPage({ onBack, showToast, quotation = null, duplicateFrom = null, prefillFromPrf = null, prefillInquiryId = null }) {
  const { profile, erpRole, user } = useAuth();
  const isEdit = !!quotation;

  const [header, setHeader] = useState({
    inquiry_id:       '',
    // prf_id — diisi HANYA saat form dibuka dari PRFDetailPage (Buat Quotation).
    // Jalur lain (kosong/edit/duplicate) membiarkannya '' → tersimpan null.
    prf_id:           '',
    // currency_code — default 'IDR' (= default kolom DB; jalur non-PRF tak berubah).
    currency_code:    'IDR',
    service_type:     'freight_forwarding',
    route:            '',
    valid_until:      '',
    pricing_done_at:  '',
    discount_pct:     0,
    payment_terms_id: '',
    notes:            '',
    terms:            '',
    internal_notes:   '',
    // Tabel kurs manual per-quotation: {"USD":16200}. IDR implisit = 1 (tak disimpan di sini).
    exchange_rates:   {},
    usd_rate:         DEFAULT_USD,
    vat_rate:         VAT_RATE,
    quote_date:       getTodayWIB(),
    // New header fields — state-only (no columns in `quotations` yet, NOT saved to DB).
    attention_to:     '',
    pickup_address:   '',
    delivery_address: '',
    cargo_mode:       '',
    gw:               '',
    dimension:        '',
    cw:               '',
    cbm:              '',
    container_type:   '',
    container_qty:    '',
  });

  const [clientName,      setClientName]      = useState('');
  const [selectedInquiry, setSelectedInquiry] = useState(null);

  const [sections, setSections] = useState([freshSection('ORIGIN CHARGES')]);

  const [inquiries,    setInquiries]    = useState([]);
  const [paymentTerms, setPaymentTerms] = useState([]);
  const [currencies,   setCurrencies]   = useState([]);
  // Peringatan seed kurs quotation lama: [{ code, values:[16000,16200] }] — user pilih sadar.
  const [rateWarnings, setRateWarnings] = useState([]);
  const [saving,       setSaving]       = useState(false);
  const [errors,       setErrors]       = useState({});
  // Hasil probe "inquiry ini sudah punya quotation?" (mode CREATE saja).
  // Menyimpan inquiryId-nya sekalian supaya hasil basi tak pernah menempel di
  // inquiry lain — lihat derivasi `dupActive` di bawah. Terisi → simpan
  // diblokir, karena nomor quotation kini diturunkan dari nomor inquiry: yang
  // kedua pasti menabrak UNIQUE (quotation_no, revision). Jalan keluarnya bukan
  // "coba lagi" melainkan REVISI dari quotation yang sudah ada.
  const [dupProbe, setDupProbe] = useState({ inquiryId: null, active: null });

  // ── DB-driven dropdowns (fallback to hardcoded const on error/empty) ──────
  const { options: serviceTypeOpts } = useDropdownOptions('service_type', SERVICE_TYPES_FALLBACK);
  const { options: unitOpts }        = useDropdownOptions('unit_label', UNIT_LABELS_FALLBACK);
  const { options: containerTypeOpts } = useDropdownOptions('container_type', CONTAINER_TYPES_FALLBACK);
  // unit_label stored value === label (string), so render the label as both.
  const unitLabels = useMemo(
    () => unitOpts.map((o) => (typeof o === 'string' ? o : o.label)),
    [unitOpts]
  );

  // Products catalog for line-item description autocomplete (company-scoped).
  const { products } = useProducts();

  // VAT rates from `taxes` (company-scoped). Union with the standard fallback so
  // the 0 / 1,1% / 11% defaults are always present even if a company's taxes row
  // for a rate is missing/inactive; extra company rates are appended.
  const [vatOptions, setVatOptions] = useState(VAT_OPTIONS_FALLBACK);
  useEffect(() => {
    if (!profile?.company_id) return;
    let cancelled = false;
    supabase.from('taxes')
      .select('rate, is_active, deleted_at, company_id')
      .eq('company_id', profile.company_id)
      .eq('is_active', true)
      .is('deleted_at', null)
      .eq('tax_type', 'percentage')
      .lte('rate', 1)
      .order('rate', { ascending: true })
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) { setVatOptions(VAT_OPTIONS_FALLBACK); return; }
        const merged = new Map();
        VAT_OPTIONS_FALLBACK.forEach((o) => merged.set(Number(o.value), o.label));
        (data || []).forEach((t) => {
          const r = Number(t.rate);
          if (!Number.isFinite(r) || merged.has(r)) return;
          merged.set(r, vatLabel(r).replace('PPN ', ''));
        });
        setVatOptions([...merged.entries()].sort((a, b) => a[0] - b[0]).map(([value, label]) => ({ value, label })));
      });
    return () => { cancelled = true; };
  }, [profile?.company_id]);

  /* Pratinjau nomor untuk header form (mode CREATE). Sengaja memakai try/catch:
     `quotationNoFromInquiry` MELEMPAR untuk format tak sah — itu perilaku yang
     benar saat menyimpan, tapi di pratinjau ia cukup diam supaya form tetap
     bisa dibuka. Penolakan sesungguhnya tetap terjadi di handleSave. */
  const previewQuotationNo = useMemo(() => {
    const inq = inquiries.find(i => i.id === header.inquiry_id);
    if (!inq?.inquiry_no) return '';
    try { return quotationNoFromInquiry(inq.inquiry_no); } catch { return ''; }
  }, [inquiries, header.inquiry_id]);

  /* ── Guard duplikat: inquiry terpilih sudah punya quotation? ──────────────
     Hanya di mode CREATE (termasuk duplicate & prefill-dari-PRF) — mode EDIT
     memang menulis ulang baris yang sudah ada, jadi tak mungkin bentrok.

     Ini diperiksa DI DEPAN, bukan cuma diandalkan handler 23505, supaya user
     tidak mengisi form panjang lalu ditolak di detik terakhir. Handler 23505
     tetap dipasang sebagai jaring: dua orang bisa menyimpan bersamaan. */
  useEffect(() => {
    if (isEdit || !header.inquiry_id) return undefined;
    let cancelled = false;
    supabase
      .from('quotations')
      .select('id, quotation_no, revision, status, created_at, deleted_at')
      .eq('inquiry_id', header.inquiry_id)
      .is('deleted_at', null)
      .limit(1000)
      .then(({ data }) => {
        if (!cancelled) setDupProbe({ inquiryId: header.inquiry_id, active: pickActiveQuotation(data || []) });
      });
    return () => { cancelled = true; };
  }, [isEdit, header.inquiry_id]);

  /* Hasil probe DITURUNKAN saat render, bukan di-reset lewat setState sinkron di
     dalam effect. Dua alasan: (1) lint react-hooks/set-state-in-effect memang
     melarangnya; (2) lebih benar — hasil probe hanya berlaku untuk inquiry yang
     SEDANG dipilih, jadi pindah inquiry langsung membatalkannya tanpa menunggu
     fetch berikutnya selesai. Tanpa perbandingan id ini ada jendela sempit di
     mana peringatan milik inquiry lama menempel di inquiry baru. */
  const dupActive = (!isEdit && header.inquiry_id && dupProbe.inquiryId === header.inquiry_id)
    ? dupProbe.active
    : null;

  // Load dropdowns
  useEffect(() => {
    if (!profile?.company_id) return;
    supabase
      .from('inquiries')
      .select('id, inquiry_no, status, service_type, route, prospect:accounts!inquiries_prospect_id_fkey(id, name), customer:accounts!inquiries_customer_id_fkey(id, name)')
      .eq('company_id', profile.company_id)
      .in('status', ['OPEN', 'IN_REVIEW'])
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .then(({ data }) => {
        const fresh = data || [];
        const freshIds = new Set(fresh.map(i => i.id));
        // Jangan timpa entri yang sudah di-inject oleh effect lain (quotation
        // sedang di-edit, atau prefill PRF/Deal) — fetch ini cuma memuat status
        // OPEN/IN_REVIEW, jadi entri non-OPEN WAJIB bertahan lewat race ini,
        // siapa pun (fetch ini atau effect inject) yang resolve belakangan.
        setInquiries(list => [...fresh, ...list.filter(i => !freshIds.has(i.id))]);
      });

    supabase.from('payment_terms').select('id, name')
      .eq('company_id', profile.company_id).is('deleted_at', null)
      .then(({ data }) => setPaymentTerms(data || []));

    supabase.from('currencies').select('code, name')
      .eq('is_active', true).order('code')
      .then(({ data }) => setCurrencies(data || []));
  }, [profile?.company_id]);

  // ── Edit mode — populate header + sections from existing quotation ──────
  useEffect(() => {
    if (!isEdit || !quotation) return;
    // Populate header
    setHeader({
      inquiry_id:       quotation.inquiry_id       || '',
      service_type:     quotation.service_type     || 'freight_forwarding',
      route:            quotation.route             || '',
      valid_until:      quotation.valid_until       || '',
      pricing_done_at:  quotation.pricing_done_at?.slice(0, 16) || '',
      discount_pct:     quotation.discount_pct      ?? 0,
      payment_terms_id: quotation.payment_terms_id  || '',
      notes:            quotation.notes             || '',
      terms:            quotation.terms             || '',
      internal_notes:   quotation.internal_notes    || '',
      exchange_rates:   quotation.exchange_rates    || {},
      usd_rate:         quotation.usd_rate          || DEFAULT_USD,
      vat_rate:         quotation.vat_rate          ?? VAT_RATE,
      quote_date:       quotation.quote_date || quotation.created_at?.slice(0, 10) || getTodayWIB(),
      // New header fields — populated from DB on edit.
      attention_to:     quotation.attention_to     || '',
      pickup_address:   quotation.pickup_address   || '',
      delivery_address: quotation.delivery_address || '',
      cargo_mode:       quotation.cargo_mode       || '',
      gw:               quotation.gw               || '',
      dimension:        quotation.dimension        || '',
      cw:               quotation.cw               || '',
      cbm:              quotation.cbm              || '',
      container_type:   quotation.container_type   || '',
      container_qty:    quotation.container_qty    ?? '',
    });
    setClientName(quotation.prospect?.name || quotation.customer?.name || '');

    // Load existing items and reconstruct sections
    supabase
      .from('quotation_items')
      .select('id, sort_order, group_name, description, currency, cost_price, unit_price, unit_label, qty, exchange_rate, total, notes, if_any')
      .eq('quotation_id', quotation.id)
      .order('sort_order', { ascending: true })
      .then(({ data }) => {
        if (!data || data.length === 0) return;
        const order = [];
        const map   = {};
        data.forEach(row => {
          const key = row.group_name || 'CHARGES';
          if (!map[key]) { map[key] = []; order.push(key); }
          map[key].push({
            id:          crypto.randomUUID(),
            description: row.description || '',
            cost_price:  row.cost_price  || 0,
            currency:    row.currency    || 'IDR',
            unit_price:  row.unit_price  || 0,
            unit_label:  row.unit_label  || 'Per 20Ft',
            qty:         row.qty         || 1,
            exchange_rate: row.exchange_rate ?? 1,
            total:       row.total       || 0,
            if_any:      !!row.if_any,
          });
        });
        setSections(order.map(name => ({
          id:   crypto.randomUUID(),
          name,
          rows: map[name],
        })));
        // Seed tabel kurs header dari kurs baris quotation lama (lihat seedRatesFromRows).
        const { rates, warnings } = seedRatesFromRows(
          order.flatMap(name => map[name]),
          quotation.exchange_rates,
        );
        setHeader(h => ({ ...h, exchange_rates: rates }));
        setRateWarnings(warnings);
      });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEdit, quotation?.id]);

  // ── Edit mode — pastikan dropdown Inquiry (dikunci, lihat JSX di bawah) tetap
  // menampilkan nilainya, bukan blank. Dropdown dasar (baris ~535) hanya memuat
  // status OPEN/IN_REVIEW — begitu quotation dibuat, inquiry-nya biasanya sudah
  // QUOTED (trigger trg_inquiry_quoted) sehingga TAK ADA di daftar itu. Pola
  // identik inject PRF-prefill/inquiry-prefill di bawah: resolve by id, inject
  // ke `inquiries` bila belum ada opsinya. Race dengan fetch dasar ditutup di
  // callback fetch dasar itu sendiri (merge, bukan replace — lihat komentar di sana).
  useEffect(() => {
    if (!isEdit || !quotation?.inquiry_id) return;
    let cancelled = false;
    supabase.from('inquiries')
      .select('id, inquiry_no, status, prospect:accounts!inquiries_prospect_id_fkey(id, name), customer:accounts!inquiries_customer_id_fkey(id, name)')
      .eq('id', quotation.inquiry_id)
      .maybeSingle()
      .then(({ data: inq }) => {
        if (cancelled || !inq) return;
        setInquiries(list => (list.some(i => i.id === inq.id) ? list : [inq, ...list]));
      });
    return () => { cancelled = true; };
  }, [isEdit, quotation?.inquiry_id]);

  // ── Duplicate mode — prefill a NEW (create) quotation from a source row ──────
  // Copies header + line items from `duplicateFrom`, but stays in CREATE mode so
  // Save generates a fresh quotation_no + DRAFT status. Number/status/dates/id are
  // NOT copied (new quotation). Same source items reconstructed into sections.
  useEffect(() => {
    if (isEdit || !duplicateFrom) return;
    const src = duplicateFrom;
    setHeader({
      inquiry_id:       src.inquiry_id        || '',
      service_type:     src.service_type      || 'freight_forwarding',
      route:            src.route             || '',
      valid_until:      '',
      pricing_done_at:  '',
      discount_pct:     src.discount_pct      ?? 0,
      payment_terms_id: src.payment_terms_id  || '',
      notes:            src.notes             || '',
      terms:            src.terms             || '',
      internal_notes:   src.internal_notes    || '',
      exchange_rates:   src.exchange_rates    || {},
      usd_rate:         src.usd_rate          || DEFAULT_USD,
      vat_rate:         src.vat_rate          ?? VAT_RATE,
      quote_date:       getTodayWIB(),
      attention_to:     src.attention_to      || '',
      pickup_address:   src.pickup_address    || '',
      delivery_address: src.delivery_address  || '',
      cargo_mode:       src.cargo_mode        || '',
      gw:               src.gw                || '',
      dimension:        src.dimension         || '',
      cw:               src.cw                || '',
      cbm:              src.cbm               || '',
      container_type:   src.container_type    || '',
      container_qty:    src.container_qty     ?? '',
    });
    setClientName(src.prospect?.name || src.customer?.name || '');
    // Synthesise selectedInquiry so the CREATE payload keeps prospect/customer link.
    setSelectedInquiry({
      id:       src.inquiry_id || null,
      prospect: src.prospect_id ? { id: src.prospect_id, name: src.prospect?.name } : null,
      customer: src.customer_id ? { id: src.customer_id, name: src.customer?.name } : null,
    });

    supabase
      .from('quotation_items')
      .select('id, sort_order, group_name, description, currency, cost_price, unit_price, unit_label, qty, exchange_rate, total, notes, if_any')
      .eq('quotation_id', src.id)
      .order('sort_order', { ascending: true })
      .then(({ data }) => {
        if (!data || data.length === 0) return;
        const order = [];
        const map   = {};
        data.forEach(row => {
          const key = row.group_name || 'CHARGES';
          if (!map[key]) { map[key] = []; order.push(key); }
          map[key].push({
            id:          crypto.randomUUID(),
            description: row.description || '',
            cost_price:  row.cost_price  || 0,
            currency:    row.currency    || 'IDR',
            unit_price:  row.unit_price  || 0,
            unit_label:  row.unit_label  || 'Per 20Ft',
            qty:         row.qty         || 1,
            exchange_rate: row.exchange_rate ?? 1,
            total:       row.total       || 0,
            if_any:      !!row.if_any,
          });
        });
        setSections(order.map(name => ({ id: crypto.randomUUID(), name, rows: map[name] })));
        // Duplicate: sama seperti edit — seed dari kurs baris sumber bila header belum punya.
        const { rates, warnings } = seedRatesFromRows(
          order.flatMap(name => map[name]),
          src.exchange_rates,
        );
        setHeader(h => ({ ...h, exchange_rates: rates }));
        setRateWarnings(warnings);
      });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEdit, duplicateFrom?.id]);

  // ── PRF mode — prefill a NEW (create) quotation from an answered PRF ─────
  // Identitas (prf_id + inquiry_id) + currency/valid_until + item. Item punya
  // DUA bentuk (lihat cabang di bawah): N baris per cost item untuk PRF modul
  // Penawaran Vendor, atau SATU baris agregat untuk PRF jalur lama yang sudah
  // punya suggested_rate (harga jual PRF sbg unit_price, Σ cost item sbg
  // cost_price) — bentuk kedua ini yang berlaku sebelum batch ini. Field
  // service_type/route/vat diambil dari INQUIRY (pola handleInquiryChange),
  // BUKAN dari PRF — sumbu service_type beda (TD-108); gw/dimension/cw/cbm/
  // container dibiarkan kosong (mode-dependent, TD-107). prf.pricing_notes
  // TIDAK PERNAH dibawa ke field mana pun (catatan internal margin procurement,
  // quotation dikirim ke customer). Trigger DB trg_quotation_prf_consistency =
  // penjaga konsistensi prf_id ↔ inquiry_id saat INSERT.
  useEffect(() => {
    if (isEdit || duplicateFrom || !prefillFromPrf) return;
    const p = prefillFromPrf;
    let cancelled = false;
    (async () => {
      // Dropdown hanya memuat inquiry status OPEN — inquiry milik PRF bisa saja
      // sudah non-OPEN, jadi resolve langsung by id (select identik dropdown).
      let inq = null;
      if (p.inquiry_id) {
        const { data } = await supabase
          .from('inquiries')
          .select('id, inquiry_no, service_type, route, pickup_address, delivery_address, prospect:accounts!inquiries_prospect_id_fkey(id, name), customer:accounts!inquiries_customer_id_fkey(id, name)')
          .eq('id', p.inquiry_id)
          .maybeSingle();
        inq = data || null;
      }
      if (cancelled) return;
      if (inq) {
        // Inject ke opsi dropdown bila belum ada (pola inject edit-mode InquiryFormPage)
        // supaya select menampilkan inquiry terpilih, bukan blank.
        setInquiries(list => (list.some(i => i.id === inq.id) ? list : [inq, ...list]));
        setSelectedInquiry(inq);
        setClientName(inq.prospect?.name || inq.customer?.name || '');
      }
      setHeader(h => ({
        ...h,
        prf_id:        p.prf_id || '',
        inquiry_id:    p.inquiry_id || '',
        currency_code: p.rate_currency || 'IDR',
        valid_until:   p.valid_until || '',
        service_type:  inq?.service_type || h.service_type,
        route:         inq?.route || h.route,
        vat_rate:      vatDefaultFor(inq?.service_type || h.service_type),
        // Alamat: PRF lebih diprioritaskan daripada inquiry karena hanya versi
        // PRF yang divalidasi per incoterm (PRFFormPage.validate); PRF mengisinya
        // dari inquiry secara fill-empty-only, jadi koreksi manual di PRF memang
        // disengaja dan tak boleh ditimpa balik oleh nilai inquiry.
        // inland_* SENGAJA tidak dipakai — itu field cabang moda Inland, bukan
        // alamat dokumen.
        pickup_address:   p.pickup_address   || inq?.pickup_address   || '',
        delivery_address: p.delivery_address || inq?.delivery_address || '',
      }));

      // ── Item: DUA cabang, dan urutannya yang menentukan ──────────────────
      // Cabang dipilih dari `has_suggested_rate`, BUKAN dari "cost_items kosong".
      // Sebabnya konkret: PRF jalur lama terbukti bisa punya cost item juga
      // (PRF/MSI/2026/VII/001 & /005 di produksi), sehingga mencabangkan di
      // cost_items akan menyeret mereka ke jalur N-baris dan MEMBUANG
      // suggested_rate mereka tanpa suara. `?? ` di bawah menjaga pemanggil lama
      // yang belum mengirim flag ini tetap jatuh ke perilaku benar.
      const hasSuggested = p.has_suggested_rate
        ?? (p.suggested_rate != null && Number(p.suggested_rate) > 0);
      const costItems = Array.isArray(p.cost_items) ? p.cost_items : [];

      if (!hasSuggested && costItems.length) {
        // (A) N baris — satu per cost item PRF, dikelompokkan per item_group.
        // Kurs diambil dari tabel kurs header PRF (p.exchange_rates), BUKAN
        // prf_cost_items.exchange_rate per baris, supaya Σ cost_price N baris
        // sama dengan costTotalIdr yang dipakai gerbang di PRFDetailPage.
        // TANPA pembulatan saat ingest: cost_price numeric(15,2), dan pembulatan
        // memang sudah terjadi belakangan di totalCost (per baris).
        const rates = (p.exchange_rates && typeof p.exchange_rates === 'object') ? p.exchange_rates : {};
        const rateOf = (c) => ((c || 'IDR') === 'IDR' ? 1 : (Number(rates[c]) || 1));
        const order = [];
        const byGroup = new Map();
        costItems.forEach((ci) => {
          // item_group PRF ('Origin Charges') → nama section quotation
          // ('ORIGIN CHARGES'); kosong/null → 'CHARGES'.
          const key = String(ci.item_group || '').trim().toUpperCase() || 'CHARGES';
          if (!byGroup.has(key)) { byGroup.set(key, []); order.push(key); }
          const r = {
            ...freshRow(),
            description: ci.component || '',
            qty:         1,   // cost item PRF adalah NILAI TOTAL, bukan harga satuan
            currency:    'IDR',
            exchange_rate: 1,
            // Harga jual dikosongkan di SETIAP baris — tak ada markup otomatis.
            // suggested_rate tak pernah menyentuh cabang ini (lihat guard di atas),
            // jadi tak ada angka jual yang bisa disebar per komponen.
            unit_price:  '',
            cost_price:  Number(ci.amount) * rateOf(ci.currency),
          };
          r.total = calcRowTotal(r);
          byGroup.get(key).push(r);
        });
        setSections(order.map((name) => ({ id: crypto.randomUUID(), name, rows: byGroup.get(name) })));
      } else {
        // (B) SATU baris agregat — perilaku sebelum batch ini, tidak diubah.
        // Dipakai untuk PRF jalur lama (suggested_rate terisi) DAN sebagai
        // fallback saat tak ada cost_items sama sekali.
        // Teks generik menyebut layanan (netral, TANPA pricing_notes).
        const svcLabel = SERVICE_TYPES_FALLBACK.find(s => s.value === inq?.service_type)?.label || 'Freight Forwarding';
        const row = {
          ...freshRow(),
          description: `Jasa ${svcLabel}`,
          qty:         1,
          currency:    p.rate_currency || 'IDR',
          // Jalur PRF baru (modul Penawaran Vendor): suggested_rate NULL — harga
          // jual belum ditentukan procurement, sales mengisi sendiri. Dibiarkan
          // '' (bukan 0) supaya field tampil KOSONG, bukan angka 0 yang terbaca
          // sebagai harga jual valid di sebelah cost_price yang sudah terisi
          // nyata. Jalur PRF lama (suggested_rate terisi) tidak berubah.
          unit_price:  p.suggested_rate != null ? Number(p.suggested_rate) : '',
          cost_price:  Number(p.cost_total) || 0,
        };
        row.total = calcRowTotal(row);
        setSections([{ id: crypto.randomUUID(), name: 'CHARGES', rows: [row] }]);
      }
    })();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEdit, duplicateFrom, prefillFromPrf?.prf_id]);

  // ── Inquiry mode — "Buat Quotation" dari Detail Deal (TANPA PRF) ─────────
  // Hanya memilihkan inquiry-nya: hasil akhirnya identik dengan user memilih
  // inquiry itu sendiri di dropdown (handleInquiryChange) — service_type/route/
  // vat_rate ikut terisi, ITEM TETAP KOSONG. Item memang tak bisa diisi di sini:
  // satu-satunya sumber baris item adalah cost item PRF, dan jalur ini tak punya PRF.
  // Didahului guard `prefillFromPrf` supaya tak pernah bentrok dengan effect di atas.
  useEffect(() => {
    if (isEdit || duplicateFrom || prefillFromPrf || !prefillInquiryId) return undefined;
    let cancelled = false;
    // Dropdown hanya memuat inquiry status OPEN — deal yang sudah non-OPEN tetap
    // harus bisa dibuatkan quotation, jadi resolve by id lalu inject (pola sama
    // dengan jalur PRF di atas).
    supabase.from('inquiries')
      .select('id, inquiry_no, service_type, route, prospect:accounts!inquiries_prospect_id_fkey(id, name), customer:accounts!inquiries_customer_id_fkey(id, name)')
      .eq('id', prefillInquiryId)
      .maybeSingle()
      .then(({ data: inq }) => {
        if (cancelled || !inq) return;
        setInquiries(list => (list.some(i => i.id === inq.id) ? list : [inq, ...list]));
        setSelectedInquiry(inq);
        setClientName(inq.prospect?.name || inq.customer?.name || '');
        setHeader(h => ({
          ...h,
          inquiry_id:   inq.id,
          service_type: inq.service_type || h.service_type,
          route:        inq.route || h.route,
          vat_rate:     vatDefaultFor(inq.service_type || h.service_type),
        }));
      });
    return () => { cancelled = true; };
  }, [isEdit, duplicateFrom, prefillFromPrf, prefillInquiryId]);

  const setH = (k) => (e) => setHeader(h => ({ ...h, [k]: e.target.value }));

  const handleInquiryChange = (e) => {
    const id = e.target.value;
    setHeader(h => ({ ...h, inquiry_id: id }));
    if (!id) { setClientName(''); setSelectedInquiry(null); return; }
    const inq = inquiries.find(i => i.id === id);
    if (!inq) return;
    setSelectedInquiry(inq);
    setClientName(inq.prospect?.name || inq.customer?.name || '');
    setHeader(h => ({
      ...h,
      inquiry_id:   id,
      service_type: inq.service_type || h.service_type,
      route:        inq.route        || h.route,
      vat_rate:     vatDefaultFor(inq.service_type || h.service_type),
    }));
  };

  // Changing service type resets PPN to its default (customs 11%, else 1.1%);
  // the user can still override via the TARIF PPN dropdown afterwards.
  const handleServiceTypeChange = (e) => {
    const st = e.target.value;
    setHeader(h => ({ ...h, service_type: st, vat_rate: vatDefaultFor(st) }));
  };

  // ── Section / row mutations ─────────────────────────────────────────────
  const addSection = () => setSections(s => [...s, freshSection('DESTINATION CHARGES')]);

  const removeSection = (secId) => {
    setSections(s => s.length > 1 ? s.filter(sec => sec.id !== secId) : s);
  };

  const updateSectionName = (secId, name) => {
    setSections(s => s.map(sec => sec.id === secId ? { ...sec, name } : sec));
  };

  const addRow = (secId) => {
    setSections(s => s.map(sec => sec.id === secId ? { ...sec, rows: [...sec.rows, freshRow()] } : sec));
  };

  const removeRow = (secId, rowId) => {
    setSections(s => s.map(sec => {
      if (sec.id !== secId) return sec;
      return sec.rows.length > 1 ? { ...sec, rows: sec.rows.filter(r => r.id !== rowId) } : sec;
    }));
  };

  const updateRow = (secId, rowId, key, value) => {
    setSections(s => s.map(sec => {
      if (sec.id !== secId) return sec;
      return {
        ...sec,
        rows: sec.rows.map(row => {
          if (row.id !== rowId) return row;
          const updated = { ...row, [key]: value };
          // Ganti currency → kurs baris di-refresh dari tabel kurs header (read-only, satu sumber).
          if (key === 'currency') {
            updated.exchange_rate = rateFromRates(value, header.exchange_rates);
          }
          // Recalc sell total only — cost_price does not affect it
          if (['unit_price', 'qty', 'currency', 'exchange_rate'].includes(key)) {
            updated.total = calcRowTotal(updated);
          }
          return updated;
        }),
      };
    }));
  };

  // Opsi currency header — sumber SAMA dgn dropdown per-baris (DB `currencies`, fallback CURRENCIES).
  const currencyCodes = (currencies && currencies.length) ? currencies.map(c => c.code) : CURRENCIES;

  // Currency yang masih dipakai baris (non-IDR) → dipakai guard hapus + validasi submit.
  const usedCurrencies = useMemo(() => {
    const m = {};
    sections.forEach(sec => sec.rows.forEach(r => {
      if (r.currency && r.currency !== 'IDR') m[r.currency] = (m[r.currency] || 0) + 1;
    }));
    return m;
  }, [sections]);

  // Write-through: kurs header berubah → SEMUA baris ber-currency itu ikut ter-update
  // (exchange_rate + total). Menjaga quotation_items.exchange_rate tetap koheren dgn header,
  // sehingga Detail & PDF (yang membaca kolom itu) tak perlu diubah.
  const syncRowsForCurrency = (code, rate) => {
    setSections(s => s.map(sec => ({
      ...sec,
      rows: sec.rows.map(row => {
        if (row.currency !== code) return row;
        const updated = { ...row, exchange_rate: rate };
        updated.total = calcRowTotal(updated);
        return updated;
      }),
    })));
  };

  const addRateCurrency = (code) => {
    if (!code) return;
    setHeader(h => ({ ...h, exchange_rates: { ...h.exchange_rates, [code]: '' } }));
    setRateWarnings(w => w.filter(x => x.code !== code)); // user sudah menangani currency ini
  };

  const updateRate = (code, value) => {
    const rate = value === '' ? '' : Number(value);
    setHeader(h => ({ ...h, exchange_rates: { ...h.exchange_rates, [code]: rate } }));
    syncRowsForCurrency(code, rate);
  };

  // Guard hapus: currency yang masih dipakai baris → cegah (konsisten dgn aturan submit-blocking;
  // kalau dibolehkan, kurs baris jadi kosong dan baru ketahuan saat submit).
  const removeRate = (code) => {
    const n = usedCurrencies[code] || 0;
    if (n > 0) {
      showToast?.(`The ${code} rate is still used by ${n} line item(s). Change those lines’ currency before removing the rate.`, 'error');
      return;
    }
    setHeader(h => {
      const next = { ...h.exchange_rates };
      delete next[code];
      return { ...h, exchange_rates: next };
    });
  };

  // ── Derived totals ──────────────────────────────────────────────────────
  const sectionTotals = useMemo(() => sections.map(sec => ({
    id:    sec.id,
    name:  sec.name,
    // Baris "If Any" di-exclude dari section total (dan otomatis subtotal/tax/grand).
    total: sec.rows.reduce((s, r) => s + (r.if_any ? 0 : (Number(r.total) || 0)), 0),
  })), [sections]);

  const subtotal       = useMemo(() => sectionTotals.reduce((s, sec) => s + sec.total, 0), [sectionTotals]);
  const discountPct    = Number(header.discount_pct) || 0;
  const discountAmount = useMemo(() => Math.round(subtotal * discountPct / 100), [subtotal, discountPct]);
  const tax            = useMemo(() => Math.round((subtotal - discountAmount) * (Number(header.vat_rate) || 0)), [subtotal, discountAmount, header.vat_rate]);
  const grandTotal     = useMemo(() => (subtotal - discountAmount) + tax, [subtotal, discountAmount, tax]);

  // Cost totals — internal only, never printed
  const totalCost = useMemo(() => {
    return sections.reduce((acc, sec) =>
      acc + sec.rows.reduce((s, row) => {
        if (row.if_any) return s;   // If Any di-exclude dari cost/margin juga
        const cost  = Number(row.cost_price) || 0;
        const qty   = Number(row.qty) || 0;
        const kurs  = row.currency === 'IDR' ? 1 : (Number(row.exchange_rate) || 0);
        return s + Math.round(cost * qty * kurs);
      }, 0)
    , 0);
  }, [sections]);

  const grossProfit   = subtotal - totalCost;
  const marginPct     = subtotal > 0 ? (grossProfit / subtotal * 100).toFixed(1) : '0.0';

  // ── Validation ──────────────────────────────────────────────────────────
  // Draft: syarat minimum saja — kurs boleh belum lengkap (user simpan dulu, lengkapi nanti).
  const validate = () => {
    const e = {};
    if (!header.inquiry_id) e.inquiry_id = 'Select inquiry';
    setErrors(e);
    return Object.keys(e).length === 0;
  };

  // Currency baris yang belum punya kurs sah di tabel kurs header (kosong/0/NaN).
  const missingRates = useMemo(
    () => Object.keys(usedCurrencies).filter(c => !(Number(header.exchange_rates?.[c]) > 0)),
    [usedCurrencies, header.exchange_rates],
  );

  // Submit: selain syarat draft, kurs SEMUA currency baris wajib ada di tabel kurs header.
  const validateSubmit = () => {
    if (!validate()) return false;
    if (missingRates.length > 0) {
      showToast?.(
        `Add the ${missingRates.join(', ')} rate to the header rate table before submitting.`,
        'error',
      );
      return false;
    }
    return true;
  };

  // ── Save (create or update) ───────────────────────────────────────────
  const handleSave = useCallback(async (submitNow) => {
    // G-3: blokir hanya SUBMIT; Simpan Draft tetap boleh walau kurs belum lengkap.
    if (submitNow ? !validateSubmit() : !validate()) return;
    setSaving(true);
    try {
      // Item rows in DB-column shape (no quotation_id — RPC / create-insert add it).
      const baseItemRows = () => {
        let sortOrder = 0;
        return sections.flatMap(sec =>
          sec.rows.map(row => ({
            sort_order:    ++sortOrder,
            group_name:    sec.name,
            description:   row.description,
            qty:           Number(row.qty)       || 1,
            unit:          row.unit_label,
            unit_price:    Number(row.unit_price) || 0,
            unit_label:    row.unit_label,
            currency:      row.currency,
            exchange_rate: row.currency === 'IDR' ? 1 : (Number(row.exchange_rate) || 1),
            total:         Number(row.total)      || 0,
            cost_price:    Number(row.cost_price) || 0,
            if_any:        !!row.if_any,
          }))
        );
      };

      if (isEdit) {
        // ── Guard: quotation.id must exist ────────────────────────────
        if (!quotation?.id) throw new Error('Quotation ID not found — cannot update.');

        // ── Guard: inquiry tidak boleh berbeda dari baris yang dimuat ──────
        // Dropdown Inquiry sudah dikunci (disabled) di JSX saat isEdit — ini
        // jaring terakhir, defense-in-depth. Payload yang inquiry_id-nya beda
        // TIDAK PERNAH dikirim ke RPC save_quotation sama sekali. Akar masalah
        // yang ditutup: quotation_no hanya diturunkan dari inquiry saat CREATE
        // (lihat quotationNoFromInquiry di atas); save_quotation tidak pernah
        // re-derive-nya saat UPDATE, jadi mengganti inquiry lewat edit dulu bisa
        // melepaskan sebuah quotation_no untuk mengunci slot inquiry yang SALAH
        // (kasus nyata QUO/MSI/2026/1343 vs INQ/MSI/2026/1340, 15 Des 2026).
        if ((header.inquiry_id || '') !== (quotation.inquiry_id || '')) {
          throw new Error('Inquiry cannot be changed on an existing quotation. Create a new quotation for a different inquiry instead.');
        }

        // ── Atomic save via RPC: update header + replace items in one txn ──
        // internal_notes / currency_code / margin_floor are read from the (real)
        // quotation prop, NOT form defaults, so they aren't overwritten by ''/0.
        // exchange_rates (tabel kurs header) punya UI sendiri → dibaca dari header state.
        // prospect/customer: SELALU dari quotation yang dimuat (inquiry tak bisa
        // diganti lewat edit lagi) — selectedInquiry tak pernah terisi di mode ini.
        const p_header = {
          quotation_no:     quotation.quotation_no,
          quote_date:       header.quote_date             || null,
          inquiry_id:       header.inquiry_id              || null,
          prospect_id:      selectedInquiry?.prospect?.id ?? quotation.prospect_id ?? null,
          customer_id:      selectedInquiry?.customer?.id ?? quotation.customer_id ?? null,
          service_type:     header.service_type,
          valid_until:      header.valid_until             || null,
          pricing_done_at:  header.pricing_done_at         || null,
          payment_terms_id: header.payment_terms_id        || null,
          currency_code:    quotation.currency_code        || 'IDR',
          exchange_rates:   header.exchange_rates          || {},
          notes:            header.notes                   || null,
          terms:            header.terms                   || null,
          internal_notes:   header.internal_notes          || null,
          subtotal,
          tax_amount:       tax,
          total_amount:     grandTotal,
          status:           submitNow ? 'SUBMITTED' : (quotation.status || 'DRAFT'),
          usd_rate:         Number(header.usd_rate)         || DEFAULT_USD,
          vat_rate:         Number(header.vat_rate)         || 0,
          route:            header.route                   || null,
          discount_pct:     Number(header.discount_pct)     || 0,
          margin_floor:     quotation.margin_floor ?? 0,
          attention_to:     header.attention_to             || null,
          pickup_address:   header.pickup_address           || null,
          delivery_address: header.delivery_address         || null,
          cargo_mode:       header.cargo_mode               || null,
          gw:               header.gw                       || null,
          dimension:        header.dimension                || null,
          cw:               header.cw                       || null,
          cbm:              header.cbm                      || null,
          container_type:   header.container_type           || null,
          container_qty:    header.container_qty !== '' ? Number(header.container_qty) : null,
        };

        const { error: rpcError } = await supabase.rpc('save_quotation', {
          p_quotation_id: quotation.id,
          p_header,
          p_items: baseItemRows(),
        });
        if (rpcError) throw rpcError;   // RAISE dari RPC (mis. RLS tolak) → pesan asli

        logAudit(supabase, {
          action: ACTION_TYPES.UPDATE_QUOTATION,
          entityType: ENTITY_TYPES.QUOTATION,
          entityId: quotation.id,
          entityLabel: quotation.quotation_no,
        }, { id: profile?.id, email: user?.email, role: erpRole, companyId: profile?.company_id });
        showToast?.(submitNow ? 'Quotation di-submit' : 'Quotation updated');
      } else {
        // ── CREATE new quotation (insert; verify a row came back; retry with
        // a disambiguating suffix on cross-inquiry number collision) ───────
        // Nomor diturunkan dari inquiry yang dipilih — nol round-trip tambahan,
        // `inquiries` state sudah membawa inquiry_no di ketiga jalur fetch-nya.
        const selectedInquiry = inquiries.find(i => i.id === header.inquiry_id);
        const baseQuotationNo = quotationNoFromInquiry(selectedInquiry?.inquiry_no);

        const buildInsertPayload = (quotation_no) => ({
          quotation_no,
          company_id:       profile.company_id,
          quote_date:       header.quote_date             || null,
          inquiry_id:       header.inquiry_id            || null,
          // prf_id hanya terisi saat form dibuka dari PRF. Konsistensi prf_id ↔
          // inquiry_id dijaga trigger DB trg_quotation_prf_consistency (mismatch →
          // insert ditolak; error di bawah dilempar → toast pesan asli ke user).
          prf_id:           header.prf_id                || null,
          // Default 'IDR' = perilaku lama (kolom DB default 'IDR'); non-PRF tak berubah.
          currency_code:    header.currency_code         || 'IDR',
          prospect_id:      selectedInquiry?.prospect?.id || null,
          customer_id:      selectedInquiry?.customer?.id || null,
          service_type:     header.service_type,
          route:            header.route                 || null,
          valid_until:      header.valid_until            || null,
          pricing_done_at:  header.pricing_done_at        || null,
          discount_pct:     Number(header.discount_pct)   || 0,
          payment_terms_id: header.payment_terms_id       || null,
          notes:            header.notes                  || null,
          terms:            header.terms                  || null,
          internal_notes:   header.internal_notes         || null,
          exchange_rates:   header.exchange_rates         || {},
          usd_rate:         Number(header.usd_rate)        || DEFAULT_USD,
          vat_rate:         Number(header.vat_rate)        || 0,
          subtotal,
          tax_amount:       tax,
          total_amount:     grandTotal,
          status:           submitNow ? 'SUBMITTED' : 'DRAFT',
          created_by:       profile.id,
          attention_to:     header.attention_to             || null,
          pickup_address:   header.pickup_address           || null,
          delivery_address: header.delivery_address         || null,
          cargo_mode:       header.cargo_mode               || null,
          gw:               header.gw                       || null,
          dimension:        header.dimension                || null,
          cw:               header.cw                       || null,
          cbm:              header.cbm                      || null,
          container_type:   header.container_type           || null,
          container_qty:    header.container_qty !== '' ? Number(header.container_qty) : null,
        });

        // 23505 pada constraint (quotation_no, revision) = bentrok nomor. Bisa
        // berarti DUA hal berbeda, dan keduanya wajib ditangani beda:
        //   (a) inquiry INI SENDIRI baru saja dapat quotation (race — tab lain
        //       atau klik ganda) → user wajib buka quotation itu & buat revisi,
        //       BUKAN diam-diam dikasih nomor -ALT yang menyamarkan duplikasi.
        //   (b) nomor dasar sudah dipakai inquiry LAIN (kasus nyata: quotation
        //       dibuat dari satu inquiry, lalu di mode edit inquiry-nya diganti
        //       — lihat komentar `quotationNoFromInquiry` di atas) → aman diberi
        //       nomor alternatif, karena inquiry ini sendiri belum punya apa-apa.
        // Pembeda: re-cek inquiry INI (bukan nomor-nya) — HANYA sekali, di
        // percobaan pertama (nomor dasar, sebelum ada sufiks -ALT sama sekali).
        const isDupNoError = (e) => e?.code === '23505'
          && /quotations_quotation_no_revision_key/i.test(`${e?.message ?? ''} ${e?.details ?? ''}`);

        let quot = null;
        let finalQuotationNo = baseQuotationNo;
        const MAX_ALT_ATTEMPTS = 5; // nomor dasar + kandidat -ALT2 .. -ALT6
        for (let attempt = 0; attempt <= MAX_ALT_ATTEMPTS; attempt += 1) {
          finalQuotationNo = attempt === 0 ? baseQuotationNo : `${baseQuotationNo}-ALT${attempt + 1}`;
          const { data, error } = await supabase
            .from('quotations').insert(buildInsertPayload(finalQuotationNo)).select('id').single();
          if (!error) { quot = data; break; }
          if (!isDupNoError(error)) throw error;

          if (attempt === 0) {
            const { data: existing } = await supabase
              .from('quotations')
              .select('id, quotation_no, revision, status, created_at, deleted_at')
              .eq('inquiry_id', header.inquiry_id)
              .is('deleted_at', null)
              .limit(1000);
            if (pickActiveQuotation(existing || [])) {
              showToast?.(
                'This inquiry already has a quotation with that number. '
                + 'Open the existing quotation and create a revision instead.',
                'error',
              );
              return;
            }
          }
          // Bukan kasus (a) → lanjut ke kandidat -ALT berikutnya.
        }

        if (!quot) {
          showToast?.(
            'Could not generate a unique quotation number for this inquiry after '
            + `${MAX_ALT_ATTEMPTS + 1} attempts. Please contact IT.`,
            'error',
          );
          return;
        }
        if (!quot?.id) throw new Error('Failed to create the quotation — no rows returned (check access permissions).');

        const itemRows = baseItemRows().map(r => ({ ...r, quotation_id: quot.id }));
        const { error: iErr } = await supabase.from('quotation_items').insert(itemRows);
        if (iErr) throw iErr;

        logAudit(supabase, {
          action: ACTION_TYPES.CREATE_QUOTATION,
          entityType: ENTITY_TYPES.QUOTATION,
          entityId: quot.id,
          entityLabel: finalQuotationNo,
        }, { id: profile?.id, email: user?.email, role: erpRole, companyId: profile?.company_id });

        const altNote = finalQuotationNo !== baseQuotationNo
          ? ` as ${finalQuotationNo} (base number was already taken by another inquiry)`
          : '';
        showToast?.(submitNow ? `Quotation submitted${altNote}` : `Quotation draft saved${altNote}`);
      }

      onBack();
    } catch (err) {
      // 23505 = unique_violation. Kode SAJA TIDAK CUKUP: quotations juga punya
      // quotations_pkey — tanpa cek nama constraint, bentrok id akan salah
      // dilaporkan sebagai bentrok nomor. Pola identik dengan tiga jalur create
      // lain (ProspectFormPage / CustomerListPage / App.jsx).
      const isDupNo = err?.code === '23505'
        && /quotations_quotation_no_revision_key/i.test(`${err?.message ?? ''} ${err?.details ?? ''}`);
      if (isDupNo) {
        showToast?.(
          'This inquiry already has a quotation with that number. '
          + 'Open the existing quotation and create a revision instead.',
          'error',
        );
      } else {
        showToast?.(err.message, 'error');
      }
    } finally {
      setSaving(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEdit, quotation, header, sections, selectedInquiry, subtotal, tax, grandTotal, profile, onBack, showToast]);

  const selStyle = inpStyle({ padding: '0 10px', cursor: 'pointer' });

  return (
    <div style={{ fontFamily: 'Inter, sans-serif', color: C.ink }}>
      <style>{`@media print { .no-print { display: none !important; } }
        .qty-input::-webkit-inner-spin-button, .qty-input::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
        .qty-input { -moz-appearance: textfield; }
        @media (max-width: 1023px) {
          .q-item-table { min-width: 800px; }
          .q-unit-select { -webkit-appearance: none; -moz-appearance: none; appearance: none; min-width: 116px; }
          .qty-input { min-width: 54px; }
        }`}</style>
      {/* Page header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 28 }}>
        <button onClick={onBack}
          style={{ display: 'flex', alignItems: 'center', gap: 6, background: 'none', border: `1px solid ${C.line}`, borderRadius: 8, padding: '7px 14px', fontSize: 13, color: C.inkSoft, cursor: 'pointer' }}>
          <ChevronLeft size={15} /> Kembali
        </button>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ width: 36, height: 36, borderRadius: 9, background: C.accentSoft, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Receipt size={17} color={C.accent} />
          </div>
          <div>
            <h1 style={{ margin: 0, fontSize: 18, fontWeight: 800 }}>
              {isEdit ? 'Edit Quotation' : 'Create Quotation'}
            </h1>
            {/* Pratinjau nomor NYATA begitu inquiry dipilih — nomornya kini
                diturunkan dari nomor inquiry, jadi ia sudah bisa diketahui
                sebelum disimpan. Placeholder lama menjanjikan deret 'QUO'
                sendiri yang sudah tidak dipakai lagi. */}
            <p style={{ margin: 0, fontSize: 12.5, color: C.inkSoft }}>
              {isEdit
                ? formatQuotationNo(quotation.quotation_no, quotation.revision)
                : (previewQuotationNo || 'Select an inquiry — the quotation number follows it')}
            </p>
          </div>
        </div>
      </div>

      {/* Two-column layout */}
      <div className="nx-stack" style={{ display: 'flex', gap: 24, alignItems: 'flex-start' }}>

        {/* ── LEFT — form (60%) ──────────────────────────────────────────── */}
        <div style={{ flex: '0 0 60%', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 20 }}>

          {/* Header card */}
          <div style={{ background: C.surface, borderRadius: 14, border: `1px solid ${C.line}`, padding: 24, boxShadow: '0 1px 6px rgba(35,41,30,.06)' }}>
            <p style={{ margin: '0 0 18px', fontSize: 11.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.5px', color: C.inkSoft }}>Header Quotation</p>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px 20px' }}>

              <Field label="Inquiry" req full>
                <select
                  value={header.inquiry_id}
                  onChange={handleInquiryChange}
                  disabled={isEdit}
                  style={isEdit ? inpStyle({ padding: '0 10px', background: C.surface2, color: C.inkSoft, cursor: 'not-allowed' }) : selStyle}
                >
                  <option value="">— Select Inquiry —</option>
                  {inquiries.map(inq => (
                    <option key={inq.id} value={inq.id}>
                      {inq.inquiry_no} — {inq.prospect?.name || inq.customer?.name || '?'}
                      {inq.status === 'IN_REVIEW' ? ' (awaiting buy price)' : ''}
                    </option>
                  ))}
                </select>
                {isEdit && (
                  <span style={{ fontSize: 11.5, color: C.inkFaint }}>
                    The inquiry cannot be changed after the quotation is created. Create a new quotation for a different inquiry.
                  </span>
                )}
                {errors.inquiry_id && <span style={{ fontSize: 11.5, color: C.danger }}>{errors.inquiry_id}</span>}
              </Field>

              <Field label="Prospect / Customer" full>
                <input value={clientName} readOnly
                  style={inpStyle({ background: C.surface2, color: C.inkSoft, cursor: 'default' })}
                  placeholder="Auto-filled from inquiry" />
              </Field>

              <Field label="Service Type">
                <select value={header.service_type} onChange={handleServiceTypeChange} style={selStyle}>
                  {serviceTypeOpts.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
                </select>
              </Field>

              <Field label="Routing">
                <input value={header.route} onChange={setH('route')} style={inpStyle()}
                  placeholder="cth: Jakarta – Singapore" />
              </Field>

              <Field label="Date">
                <input type="date" value={header.quote_date} onChange={setH('quote_date')} style={inpStyle()} />
              </Field>

              <Field label="Valid Until">
                <input type="date" value={header.valid_until} onChange={setH('valid_until')} style={inpStyle()} min={getTodayWIB()} />
              </Field>

              <Field label="Pricing Completed">
                <input
                  type="datetime-local"
                  value={header.pricing_done_at}
                  onChange={setH('pricing_done_at')}
                  style={inpStyle()}
                  title="When did the pricing team finish entering prices?"
                />
              </Field>

              <Field label="Rate (to IDR)" full>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {Object.keys(header.exchange_rates || {}).length === 0 && (
                    <div style={{ fontSize: 12, color: C.inkFaint }}>
                      Belum ada kurs. Tambahkan currency yang dipakai baris item (IDR selalu 1).
                    </div>
                  )}
                  {Object.entries(header.exchange_rates || {}).map(([code, rate]) => (
                    <div key={code} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ minWidth: 46, fontWeight: 700, fontSize: 13 }}>{code}</span>
                      <input
                        type="number" min="0" step="any" value={rate ?? ''}
                        onWheel={blurOnWheel}
                        onFocus={(e) => e.target.select()}
                        onChange={(e) => updateRate(code, e.target.value.replace(/^0+(?=\d)/, ''))}
                        style={inpStyle({ textAlign: 'right', flex: 1 })}
                        placeholder="cth: 16200"
                      />
                      <button type="button" onClick={() => removeRate(code)} title={`Remove ${code} rate`}
                        style={{ border: `1px solid ${C.line}`, background: C.surface, color: C.danger, borderRadius: 8, height: 34, padding: '0 10px', cursor: 'pointer', fontSize: 12, fontWeight: 700 }}>
                        Hapus
                      </button>
                    </div>
                  ))}
                  <select
                    value=""
                    onChange={(e) => { addRateCurrency(e.target.value); e.target.value = ''; }}
                    style={selStyle}
                    title="Add a currency to the rate table. Rates are entered manually per quotation (no automatic rates)."
                  >
                    <option value="">+ Add Currency…</option>
                    {currencyCodes
                      .filter(c => c !== 'IDR' && !(c in (header.exchange_rates || {})))
                      .map(c => <option key={c} value={c}>{c}</option>)}
                  </select>

                  {rateWarnings.map(w => (
                    <div key={w.code} style={{ fontSize: 12, fontWeight: 700, color: C.warn, background: '#FBEEDD', border: '1px solid #E6CE94', borderRadius: 8, padding: '8px 10px' }}>
                      Kurs {w.code} pada quotation ini berbeda antar-baris ({w.values.map(v => Number(v).toLocaleString('id-ID')).join(' vs ')}).
                      Pilih satu kurs {w.code} di atas — total baris yang kursnya berubah akan ikut menyesuaikan.
                    </div>
                  ))}
                  {missingRates.length > 0 && (
                    <div style={{ fontSize: 12, fontWeight: 700, color: C.danger }}>
                      Missing rates: {missingRates.join(', ')} — Submit will be blocked (Save Draft still works).
                    </div>
                  )}
                </div>
              </Field>

              <Field label="Discount (%)" full>
                <input
                  type="number" min="0" max="100" step="0.1"
                  value={header.discount_pct}
                  onWheel={blurOnWheel}
                  onFocus={(e) => e.target.select()}
                  onChange={(e) => setHeader(h => ({ ...h, discount_pct: e.target.value.replace(/^0+(?=\d)/, '') }))}
                  style={inpStyle({ textAlign: 'right' })}
                  placeholder="0"
                />
                {(() => {
                  const a = pricingAuthority(header.discount_pct, erpRole);
                  const t = AUTHORITY_TONE[a.tone];
                  return (
                    <div style={{ marginTop: 8, padding: '8px 12px', borderRadius: 8, background: t.bg, border: `1px solid ${t.bd}`, color: t.color, fontSize: 12.5, fontWeight: 700 }}>
                      {a.text}
                    </div>
                  );
                })()}
              </Field>

              <Field label="Payment Terms">
                <select value={header.payment_terms_id} onChange={setH('payment_terms_id')} style={selStyle}>
                  <option value="">— Select Payment Terms —</option>
                  {paymentTerms.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              </Field>

              <Field label="Tarif PPN">
                <select
                  value={header.vat_rate}
                  onChange={(e) => setHeader(h => ({ ...h, vat_rate: Number(e.target.value) }))}
                  style={selStyle}
                >
                  {vatOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </Field>

              <Field label="Notes" full>
                <textarea value={header.notes} onChange={setH('notes')} rows={2}
                  style={{ ...inpStyle({ height: 'auto', padding: '8px 12px', resize: 'vertical' }) }}
                  placeholder="Notes for the customer…" />
              </Field>

              <Field label="Terms & Conditions / Above Rates" full>
                <textarea
                  value={header.terms || ''}
                  onChange={setH('terms')}
                  rows={6}
                  style={{ ...inpStyle({ height: 'auto', padding: '8px 12px', resize: 'vertical', fontSize: 12.5 }) }}
                  placeholder={`Contoh:\n• Carrier's local charges as per invoice\n• Warehouse storage charges as per invoice\n• Import Duty and Tax under Customer account`}
                />
              </Field>

              {/* Sales-only — never printed to the customer PDF */}
              <Field label="Internal Notes (Sales) — not shown in the customer PDF" full>
                <textarea value={header.internal_notes} onChange={setH('internal_notes')} rows={2}
                  style={{ ...inpStyle({ height: 'auto', padding: '8px 12px', resize: 'vertical', borderColor: '#E6BBB2', background: '#FFF6F5' }) }}
                  placeholder="Internal sales-team notes (not sent to the customer)…" />
              </Field>

              {/* New fields — state-only (belum ada kolom di tabel quotations) */}
              <Field label="Attention To" full>
                <input value={header.attention_to} onChange={setH('attention_to')} style={inpStyle()}
                  placeholder="Name of the customer PIC addressed" />
              </Field>

              <Field label="Pick Up Address" full>
                <textarea value={header.pickup_address} onChange={setH('pickup_address')} rows={2}
                  style={{ ...inpStyle({ height: 'auto', padding: '8px 12px', resize: 'vertical' }) }}
                  placeholder="Pickup address (optional)…" />
              </Field>

              <Field label="Delivery Address" full>
                <textarea value={header.delivery_address} onChange={setH('delivery_address')} rows={2}
                  style={{ ...inpStyle({ height: 'auto', padding: '8px 12px', resize: 'vertical' }) }}
                  placeholder="Final delivery address (optional)…" />
              </Field>

              <Field label="Cargo Mode" full>
                <select value={header.cargo_mode} onChange={setH('cargo_mode')} style={selStyle}>
                  <option value="">— Select Cargo Mode —</option>
                  {CARGO_MODES.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
                </select>
              </Field>

              {(header.cargo_mode === 'air' || header.cargo_mode === 'sea_lcl' || header.cargo_mode === 'trucking') && (
                <Field label="GW (Gross Weight)">
                  <input value={header.gw} onChange={setH('gw')} style={inpStyle()} placeholder="cth: 1.200 kg" />
                </Field>
              )}
              {(header.cargo_mode === 'air' || header.cargo_mode === 'trucking') && (
                <Field label="Dimension">
                  <input value={header.dimension} onChange={setH('dimension')} style={inpStyle()} placeholder="cth: 120×80×100 cm" />
                </Field>
              )}
              {header.cargo_mode === 'air' && (
                <Field label="CW (Chargeable Weight)">
                  <input value={header.cw} onChange={setH('cw')} style={inpStyle()} placeholder="cth: 1.500 kg" />
                </Field>
              )}
              {header.cargo_mode === 'sea_lcl' && (
                <Field label="CBM">
                  <input value={header.cbm} onChange={setH('cbm')} style={inpStyle()} placeholder="cth: 12,5" />
                </Field>
              )}
              {header.cargo_mode === 'sea_fcl' && (
                <Field label="Container Type">
                  <select value={header.container_type} onChange={setH('container_type')} style={selStyle}>
                    <option value="">— Select Container —</option>
                    {containerTypeOpts.map(o => {
                      const v = typeof o === 'string' ? o : o.value;
                      const l = typeof o === 'string' ? o : o.label;
                      return <option key={v} value={v}>{l}</option>;
                    })}
                  </select>
                </Field>
              )}
              {header.cargo_mode === 'sea_fcl' && (
                <Field label="Quantity">
                  <input type="number" min="0" value={header.container_qty}
                    onWheel={blurOnWheel}
                    onFocus={(e) => e.target.select()}
                    onChange={(e) => setHeader(h => ({ ...h, container_qty: e.target.value.replace(/^0+(?=\d)/, '') }))}
                    style={inpStyle({ textAlign: 'right' })} placeholder="0" />
                </Field>
              )}
            </div>
          </div>

          {/* Sales Rep — readonly info (current user) */}
          <div style={{ background: C.surface, borderRadius: 14, border: `1px solid ${C.line}`, padding: '16px 24px', boxShadow: '0 1px 6px rgba(35,41,30,.06)' }}>
            <p style={{ margin: '0 0 12px', fontSize: 11.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.5px', color: C.inkSoft }}>Sales Rep</p>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '4px 20px' }}>
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', color: C.inkFaint, marginBottom: 2 }}>Nama</div>
                <div style={{ fontSize: 13.5, color: C.ink, fontWeight: 600 }}>{profile?.full_name || '—'}</div>
              </div>
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', color: C.inkFaint, marginBottom: 2 }}>Email</div>
                <div style={{ fontSize: 13.5, color: C.ink }}>{user?.email || '—'}</div>
              </div>
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', color: C.inkFaint, marginBottom: 2 }}>Phone</div>
                <div style={{ fontSize: 13.5, color: C.ink }}>{profile?.phone || '—'}</div>
              </div>
            </div>
          </div>
        </div>

        {/* ── RIGHT — sticky summary (40%) ───────────────────────────────── */}
        <div style={{ flex: '0 0 40%', minWidth: 0, position: 'sticky', top: 24, display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ background: C.surface, borderRadius: 14, border: `1px solid ${C.line}`, padding: 24, boxShadow: '0 2px 12px rgba(35,41,30,.08)' }}>
            <p style={{ margin: '0 0 16px', fontSize: 11.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.5px', color: C.inkSoft }}>Summary</p>

            {/* Per-section subtotals */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
              {sectionTotals.map(sec => (
                <div key={sec.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5 }}>
                  <span style={{ color: C.inkSoft, fontWeight: 600 }}>{sec.name || 'Section'}</span>
                  <span style={{ fontWeight: 700 }}>{rp(sec.total)}</span>
                </div>
              ))}
            </div>

            <div style={{ height: 1, background: C.line, marginBottom: 14 }} />

            {/* Cost / profit section — no-print */}
            <div className="no-print" style={{ marginBottom: 14, padding: '12px', borderRadius: 8, background: C.dangerBg, border: `1px solid ${C.dangerBd}` }}>
              <p style={{ margin: '0 0 10px', fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.4px', color: C.danger }}>Internal — not printed</p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5 }}>
                  <span style={{ color: C.inkSoft }}>Total Cost</span>
                  <span style={{ fontWeight: 700, color: C.inkSoft }}>{rp(totalCost)}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5 }}>
                  <span style={{ color: C.inkSoft }}>Total Revenue</span>
                  <span style={{ fontWeight: 700 }}>{rp(subtotal)}</span>
                </div>
                <div style={{ height: 1, background: C.dangerBd }} />
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
                  <span style={{ fontWeight: 700, color: grossProfit >= 0 ? C.ok : C.danger }}>Gross Profit</span>
                  <span style={{ fontWeight: 800, color: grossProfit >= 0 ? C.ok : C.danger }}>
                    {rp(grossProfit)} ({marginPct}%)
                  </span>
                </div>
              </div>
            </div>

            <div style={{ height: 1, background: C.line, marginBottom: 14 }} />

            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 14 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13.5 }}>
                <span style={{ color: C.inkSoft }}>Subtotal</span>
                <span style={{ fontWeight: 700 }}>{rp(subtotal)}</span>
              </div>
              {discountPct > 0 && (
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13.5 }}>
                  <span style={{ color: C.orange }}>Diskon ({discountPct}%)</span>
                  <span style={{ fontWeight: 700, color: C.orange }}>−{rp(discountAmount)}</span>
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13.5 }}>
                <span style={{ color: C.inkSoft }}>{vatLabel(header.vat_rate)}</span>
                <span style={{ fontWeight: 700 }}>{rp(tax)}</span>
              </div>
              <div style={{ height: 1, background: C.line }} />
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 16 }}>
                <span style={{ fontWeight: 800 }}>GRAND TOTAL</span>
                <span style={{ fontWeight: 800, color: C.accent }}>{rp(grandTotal)}</span>
              </div>
            </div>

            {/* Inquiry ini sudah punya quotation → kedua tombol simpan mati.
                Nomor quotation kini diturunkan dari nomor inquiry, jadi yang
                kedua PASTI menabrak UNIQUE (quotation_no, revision). Jalan
                keluarnya revisi dari quotation yang sudah ada, bukan mencoba
                menyimpan ulang di sini. */}
            {dupActive && (
              <div style={{ background: C.accentSoft, border: `1px solid ${C.accent}`, borderRadius: 9, padding: '11px 13px', marginBottom: 12 }}>
                <div style={{ fontSize: 12.5, fontWeight: 700, color: C.accent, marginBottom: 4 }}>
                  This inquiry already has a quotation
                </div>
                <div style={{ fontSize: 12, color: C.inkSoft, lineHeight: 1.5 }}>
                  {formatQuotationNo(dupActive.quotation_no, dupActive.revision)} is already linked to
                  this inquiry. Open it and create a revision instead of starting a new quotation.
                </div>
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <button onClick={() => handleSave(false)} disabled={saving || !!dupActive}
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7, padding: '11px', borderRadius: 9, border: `1px solid ${C.line}`, background: C.surface2, color: C.inkSoft, fontSize: 13.5, fontWeight: 700, cursor: (saving || dupActive) ? 'not-allowed' : 'pointer', opacity: (saving || dupActive) ? .7 : 1 }}>
                <Save size={15} /> Save Draft
              </button>
              <button onClick={() => handleSave(true)} disabled={saving || !header.inquiry_id || !!dupActive}
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7, padding: '11px', borderRadius: 9, border: 'none', background: (!header.inquiry_id || dupActive) ? C.line : C.accent, color: '#fff', fontSize: 13.5, fontWeight: 700, cursor: (saving || !header.inquiry_id || dupActive) ? 'not-allowed' : 'pointer', boxShadow: (header.inquiry_id && !dupActive) ? '0 2px 8px rgba(47,107,63,.25)' : 'none', opacity: saving ? .7 : 1, transition: 'background .14s' }}>
                <Check size={15} /> Submit Quotation
              </button>
            </div>

            <p style={{ margin: '14px 0 0', fontSize: 11, color: C.inkFaint, textAlign: 'center', lineHeight: 1.5 }}>
              Submit is disabled until an inquiry is selected.<br />Submitting will change the inquiry status to QUOTED.
            </p>
          </div>

          {/* Quick stats */}
          <div style={{ background: C.surface2, borderRadius: 10, border: `1px solid ${C.lineSoft}`, padding: '12px 16px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: C.inkSoft, marginBottom: 6 }}>
              <span>{sections.length} section</span>
              <span>{sections.reduce((s, sec) => s + sec.rows.length, 0)} baris</span>
            </div>
          </div>
        </div>
      </div>

      {/* ── Sections — full width (below header + summary) ──────────────── */}
      <div style={{ marginTop: 20, display: 'flex', flexDirection: 'column', gap: 20 }}>
        {sections.map(sec => (
          <SectionCard
            key={sec.id}
            section={sec}
            onUpdateName={updateSectionName}
            onAddRow={addRow}
            onRemoveRow={removeRow}
            onUpdateRow={updateRow}
            onRemoveSection={removeSection}
            canRemove={sections.length > 1}
            currencies={currencies}
            unitLabels={unitLabels}
            products={products}
          />
        ))}

        {/* Add section button */}
        <button
          onClick={addSection}
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7, padding: '11px', borderRadius: 10, border: `2px dashed ${C.line}`, background: 'transparent', color: C.inkSoft, fontSize: 13, fontWeight: 600, cursor: 'pointer', transition: 'border-color .14s, color .14s' }}
          onMouseEnter={e => { e.currentTarget.style.borderColor = C.accent; e.currentTarget.style.color = C.accent; }}
          onMouseLeave={e => { e.currentTarget.style.borderColor = C.line; e.currentTarget.style.color = C.inkSoft; }}
        >
          <Plus size={15} /> Add Section
        </button>
      </div>
    </div>
  );
}
