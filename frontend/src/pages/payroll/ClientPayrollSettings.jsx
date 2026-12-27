import { useEffect, useState } from 'react';
import api from '../../lib/api.js';

const BASIS = { EMOLUMENT: 'Total emolument (gross + employer costs)', GROSS: 'Gross salary', NET: 'Net salary' };
const EMPTY = { mode: 'CALCULATED', employerCode: '', erPensionPct: '', itfPct: '', nsitfPct: '', groupLifePct: '', mgmtFeePct: '', invoiceBasis: 'EMOLUMENT', vatPct: '' };

/**
 * Per-client payroll settings. Every client is different, so nothing here has a built-in default:
 * a rate left blank simply doesn't apply to that client.
 */
export default function ClientPayrollSettings() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function load() {
    try {
      const { data: d } = await api.get('/payroll-sheet/config');
      setData(d);
    } catch (e) {
      setError(e.response?.data?.message || 'Could not load client payroll settings.');
    }
  }
  useEffect(() => { load(); }, []);

  if (!data) return <p className="text-sm text-slate-400">{error || 'Loading…'}</p>;

  return (
    <div className="space-y-5">
      <div>
        <p className="text-sm text-slate-500 dark:text-slate-400 max-w-3xl">
          Every client can be paid either way — calculated in the HRIS (salary structures, attendance and your PAYE / pension settings) or from an uploaded payroll sheet that the HRIS only checks and extracts.
          The choice below is the client's <b>usual</b> route: it decides which button is emphasised in Salary and Payroll Runs. The rates set the employer costs and the invoice to the client whenever payroll is calculated in the HRIS;
          figures from an uploaded sheet are read from the sheet instead. Nothing has a built-in default — leave a rate blank if it doesn't apply.
        </p>
      </div>
      {error && <div className="bg-red-50 dark:bg-red-900/30 text-red-600 text-sm px-3 py-2 rounded-lg">{error}</div>}
      {notice && <div className="bg-green-50 dark:bg-green-900/30 text-green-700 dark:text-green-300 text-sm px-3 py-2 rounded-lg">{notice}</div>}
      {data.clients.length === 0 && <div className="card p-6 text-sm text-slate-500">No clients to configure yet.</div>}
      {data.clients.map((c) => (
        <ClientCard key={c.clientId} client={c} canEdit={data.canEdit} onSaved={(msg) => { setNotice(msg); setError(''); load(); }} setError={setError} />
      ))}
    </div>
  );
}

function ClientCard({ client, canEdit, onSaved, setError }) {
  const init = () => {
    const c = client.config || {};
    return Object.fromEntries(Object.entries(EMPTY).map(([k, v]) => [k, c[k] === null || c[k] === undefined ? v : c[k]]));
  };
  const [form, setForm] = useState(init);
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const num = (v) => (v === '' || v === null ? null : Number(v));

  async function save() {
    setBusy(true);
    setError('');
    try {
      await api.put(`/payroll-sheet/config/${client.clientId}`, {
        mode: form.mode, employerCode: form.employerCode || null, invoiceBasis: form.invoiceBasis,
        erPensionPct: num(form.erPensionPct), itfPct: num(form.itfPct), nsitfPct: num(form.nsitfPct), groupLifePct: num(form.groupLifePct),
        mgmtFeePct: num(form.mgmtFeePct), vatPct: num(form.vatPct),
      });
      onSaved(`Saved payroll settings for ${client.name}.`);
    } catch (e) {
      setError(e.response?.data?.message || 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  const pctField = (key, label, hint) => (
    <div>
      <label className="label">{label}</label>
      <input type="number" min={0} max={100} step="0.01" disabled={!canEdit} className="input" placeholder="not applicable" value={form[key]} onChange={set(key)} />
      {hint && <p className="text-[11px] text-slate-400 mt-1">{hint}</p>}
    </div>
  );

  return (
    <div className="card p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold text-slate-800 dark:text-white">{client.name}</h3>
        {!client.config && <span className="badge bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">Not configured — calculated in the HRIS</span>}
      </div>

      <div className="grid sm:grid-cols-2 gap-3">
        {[['CALCULATED', 'Usually calculated in the HRIS', 'Suits clients with few staff: salary structures, attendance rules and statutory settings produce the payroll.'], ['SHEET', 'Usually an uploaded sheet', 'Suits clients with many staff: the sheet is the source of truth. The HRIS checks it, shows a preview, and extracts the figures after you confirm.']].map(([value, title, text]) => (
          <label key={value} className={`rounded-lg border p-3 cursor-pointer ${form.mode === value ? 'border-estrada-orange bg-orange-50/50 dark:bg-slate-800/50' : 'border-slate-200 dark:border-slate-800'} ${!canEdit ? 'opacity-70 cursor-not-allowed' : ''}`}>
            <span className="flex items-center gap-2 text-sm font-medium text-slate-800 dark:text-white">
              <input type="radio" name={`mode-${client.clientId}`} disabled={!canEdit} checked={form.mode === value} onChange={() => setForm({ ...form, mode: value })} /> {title}
            </span>
            <span className="block text-xs text-slate-500 dark:text-slate-400 mt-1">{text}</span>
          </label>
        ))}
      </div>

      <div>
        <label className="label">PenCom employer code (printed on the pension schedule)</label>
        <input disabled={!canEdit} className="input max-w-xs" placeholder="e.g. PR0000378795" value={form.employerCode} onChange={set('employerCode')} />
      </div>

      <>
          <div>
            <p className="text-sm font-medium text-slate-700 dark:text-slate-200 mb-2">Employer costs (percent)</p>
            <div className="grid sm:grid-cols-4 gap-3">
              {pctField('erPensionPct', 'Employer pension %', 'of Basic + Housing + Transport')}
              {pctField('itfPct', 'ITF %', 'of payable gross')}
              {pctField('nsitfPct', 'NSITF %', 'of payable gross')}
              {pctField('groupLifePct', 'Group life %', 'of payable gross')}
            </div>
          </div>
          <div>
            <p className="text-sm font-medium text-slate-700 dark:text-slate-200 mb-2">Invoice to the client</p>
            <div className="grid sm:grid-cols-3 gap-3">
              {pctField('mgmtFeePct', 'Management fee %')}
              <div>
                <label className="label">Management fee is charged on</label>
                <select disabled={!canEdit} className="input" value={form.invoiceBasis} onChange={set('invoiceBasis')}>
                  {Object.entries(BASIS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </div>
              {pctField('vatPct', 'VAT %', 'of the management fee')}
            </div>
          </div>
      </>

      {canEdit && <button onClick={save} disabled={busy} className="btn-primary">{busy ? 'Saving…' : 'Save settings'}</button>}
    </div>
  );
}
