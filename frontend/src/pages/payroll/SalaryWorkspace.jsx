import { useEffect, useMemo, useState } from 'react';
import api from '../../lib/api.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { naira } from '../../lib/readFile.js';
import StatusBadge from '../../components/shared/StatusBadge.jsx';
import SalaryStructureModal from './SalaryStructureModal.jsx';
import PayrollSheetModal from './PayrollSheetModal.jsx';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const EDITABLE = ['DRAFT', 'REVIEW', 'REJECTED'];
const PAY_STYLE = {
  NOT_PAID: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
  PROCESSING: 'bg-blue-100 text-blue-700',
  SUCCESS: 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300',
  FAILED: 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300',
};

/**
 * Salary workspace: pick a client and a month and see only that client's employees.
 * Two ways to produce the month's payroll, available for every client:
 *   1. Individual — set each person's salary here, then "Calculate in HRIS" (salary structures + attendance + statutory settings).
 *   2. Bulk — download a template, upload the worked payroll sheet; the HRIS checks it and extracts the figures.
 */
export default function SalaryWorkspace({ canRunPayroll, goToRuns }) {
  const { user } = useAuth();
  const now = new Date();
  const [clients, setClients] = useState([]);
  const [clientId, setClientId] = useState('');
  const [month, setMonth] = useState(now.getMonth() + 1);
  const [year, setYear] = useState(now.getFullYear());
  const [data, setData] = useState(null);
  const [q, setQ] = useState('');
  const [onlyMissing, setOnlyMissing] = useState(false);
  const [editing, setEditing] = useState(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    api.get('/clients').then((r) => {
      setClients(r.data.clients);
      if (r.data.clients.length === 1) setClientId(r.data.clients[0].id);
    }).catch(() => {});
  }, []);

  async function load() {
    if (!clientId) { setData(null); return; }
    try {
      const { data: d } = await api.get('/payroll-sheet/workspace', { params: { clientId, month, year } });
      setData(d);
      setError('');
    } catch (e) {
      setError(e.response?.data?.message || 'Could not load this client.');
    }
  }
  useEffect(() => { load(); }, [clientId, month, year]); // eslint-disable-line

  async function openRun() {
    setBusy(true);
    setError('');
    try {
      await api.post('/payroll/runs', { month: Number(month), year: Number(year), clientId });
      await load();
    } catch (e) {
      setError(e.response?.data?.message || 'Could not open the month.');
    } finally {
      setBusy(false);
    }
  }

  async function calculate() {
    setBusy(true);
    setError('');
    setNotice('');
    const post = (confirmOverwrite) => api.post(`/payroll/runs/${data.run.id}/process`, confirmOverwrite ? { confirmOverwrite: true } : {});
    try {
      try {
        await post(false);
      } catch (e) {
        if (e.response?.status !== 409) throw e;
        if (!window.confirm(e.response.data.message)) return;
        await post(true);
      }
      setNotice('Payroll calculated in the HRIS. Review it in the Payroll Runs tab, then submit for approval.');
      await load();
    } catch (e) {
      setError(e.response?.data?.message || 'Could not calculate payroll.');
    } finally {
      setBusy(false);
    }
  }

  const rows = useMemo(() => {
    if (!data) return [];
    const needle = q.trim().toLowerCase();
    return data.employees.filter((e) => (!onlyMissing || !e.structure) && (!needle || `${e.name} ${e.code}`.toLowerCase().includes(needle)));
  }, [data, q, onlyMissing]);

  const run = data?.run;
  const editable = run && EDITABLE.includes(run.status);
  const sheetFirst = data?.client.mode === 'SHEET';
  const runForModal = run && data ? { ...run, clientId, client: { id: data.client.id, name: data.client.name, payrollConfig: { mode: data.client.mode } } } : null;

  return (
    <div className="space-y-5">
      <div className="card p-4 flex flex-wrap items-end gap-3">
        <div>
          <label className="label">Client</label>
          <select className="input w-60" value={clientId} onChange={(e) => setClientId(e.target.value)}>
            <option value="">Select client…</option>
            {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <div>
          <label className="label">Month</label>
          <select className="input w-36" value={month} onChange={(e) => setMonth(Number(e.target.value))}>{MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}</select>
        </div>
        <div><label className="label">Year</label><input type="number" className="input w-24" value={year} onChange={(e) => setYear(Number(e.target.value))} /></div>
        {clients.length === 0 && <p className="text-xs text-amber-600">No clients assigned to you yet — ask the Super Admin for access.</p>}
      </div>

      {error && <div className="bg-red-50 dark:bg-red-900/30 text-red-600 text-sm px-3 py-2 rounded-lg">{error}</div>}
      {notice && <div className="bg-green-50 dark:bg-green-900/30 text-green-700 dark:text-green-300 text-sm px-3 py-2 rounded-lg">{notice}</div>}
      {!clientId && <div className="card p-8 text-center text-sm text-slate-400">Pick a client to see its employees and set this month's salaries.</div>}

      {data && (
        <>
          <div className="card p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="font-semibold text-slate-800 dark:text-white">{data.client.name} — {MONTHS[month - 1]} {year}</p>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {sheetFirst ? 'This client normally sends a worked payroll sheet.' : 'This client is normally calculated in the HRIS.'} Both routes are available.
                </p>
              </div>
              {run ? (
                <div className="text-right text-sm">
                  <StatusBadge status={run.status} />
                  <p className="text-[11px] text-slate-400 mt-1">
                    {run.sources.total === 0 ? 'No payslips yet' : `${run.sources.total} payslip(s): ${run.sources.sheet} from sheet · ${run.sources.hris} calculated`}
                    {run.sourceFileName ? ` · ${run.sourceFileName}` : ''}
                  </p>
                </div>
              ) : <span className="text-xs text-slate-400">No payroll run opened for this month yet</span>}
            </div>

            {canRunPayroll && (
              <div className="flex flex-wrap items-center gap-2">
                {!run && <button disabled={busy} onClick={openRun} className="btn-primary">Open {MONTHS[month - 1]} {year}</button>}
                {run && editable && (
                  <>
                    <button disabled={busy} onClick={() => setSheetOpen(true)} className={sheetFirst ? 'btn-primary' : 'btn-secondary'}>Template / Upload payroll sheet</button>
                    <button disabled={busy || data.summary.withSalary === 0} onClick={calculate} className={sheetFirst ? 'btn-secondary' : 'btn-primary'}>{busy ? 'Working…' : 'Calculate in HRIS'}</button>
                  </>
                )}
                {run && !editable && <p className="text-xs text-slate-500">This month is {run.status.replace(/_/g, ' ').toLowerCase()} and can no longer be changed here.</p>}
                {run && <button onClick={goToRuns} className="btn-secondary text-xs ml-auto">Go to Payroll Runs →</button>}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <Tile label="Active employees" value={data.summary.employees} />
            <Tile label="With a salary set" value={data.summary.withSalary} />
            <Tile label="No salary set" value={data.summary.withoutSalary} accent={data.summary.withoutSalary > 0} />
            <Tile label={`Net payroll (${MONTHS[month - 1]})`} value={naira(data.summary.netTotal)} />
          </div>

          <div className="card overflow-x-auto">
            <div className="p-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center gap-3">
              <input className="input max-w-xs" placeholder="Search name or code…" value={q} onChange={(e) => setQ(e.target.value)} />
              <label className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300"><input type="checkbox" checked={onlyMissing} onChange={(e) => setOnlyMissing(e.target.checked)} /> Only those with no salary</label>
              <p className="text-xs text-slate-400 ml-auto">Salaries carry over month to month — change them here when they change.</p>
            </div>
            <table className="w-full text-sm">
              <thead className="bg-slate-50 dark:bg-slate-800/50 text-slate-500 text-left">
                <tr>
                  <th className="px-3 py-2">Employee</th><th className="px-3 py-2 text-right">Basic</th><th className="px-3 py-2 text-right">Allowances</th><th className="px-3 py-2 text-right">Gross</th>
                  <th className="px-3 py-2">Statutory</th><th className="px-3 py-2 text-right">This month (net)</th><th className="px-3 py-2">Payment</th><th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {rows.map((e) => (
                  <tr key={e.id}>
                    <td className="px-3 py-2">{e.name}<span className="block text-[11px] text-slate-400">{e.code}{e.position ? ` · ${e.position}` : ''}{e.site ? ` · ${e.site}` : ''}</span></td>
                    {e.structure ? (
                      <>
                        <td className="px-3 py-2 text-right">{naira(e.structure.basicSalary)}</td>
                        <td className="px-3 py-2 text-right">{naira(e.structure.allowances)}</td>
                        <td className="px-3 py-2 text-right font-medium">{naira(e.structure.gross)}</td>
                        <td className="px-3 py-2 text-xs">{['payeEnabled', 'pensionEnabled', 'nhfEnabled'].filter((k) => e.structure[k]).map((k) => k.replace('Enabled', '').toUpperCase()).join(' · ') || <span className="text-slate-400">none</span>}</td>
                      </>
                    ) : (
                      <td colSpan={4} className="px-3 py-2 text-xs text-amber-600">No salary set{sheetFirst ? ' (not needed if the sheet covers this person)' : ''}</td>
                    )}
                    <td className="px-3 py-2 text-right">
                      {e.payslip ? (<>{naira(e.payslip.net)}<span className="block text-[11px] text-slate-400">{e.payslip.source === 'SHEET' ? 'from sheet' : 'calculated'}</span></>) : <span className="text-slate-300">—</span>}
                    </td>
                    <td className="px-3 py-2">{e.payslip ? <span className={`badge ${PAY_STYLE[e.payslip.paymentStatus]}`}>{e.payslip.paymentStatus.replace('_', ' ')}</span> : '—'}</td>
                    <td className="px-3 py-2 text-right">{canRunPayroll && <button onClick={() => setEditing(e)} className="btn-secondary text-xs">{e.structure ? 'Edit salary' : 'Set salary'}</button>}</td>
                  </tr>
                ))}
                {rows.length === 0 && <tr><td colSpan={8} className="px-3 py-8 text-center text-slate-400">No employees to show for this client.</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}

      {editing && <SalaryStructureModal employee={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); setNotice(`Salary saved for ${editing.name}.`); load(); }} />}
      {sheetOpen && runForModal && <PayrollSheetModal run={runForModal} onClose={() => setSheetOpen(false)} onImported={() => { load(); setNotice('Payroll sheet imported. Review it in the Payroll Runs tab, then submit for approval.'); }} />}
    </div>
  );
}

function Tile({ label, value, accent }) {
  return (
    <div className="card px-4 py-3">
      <p className="text-xs text-slate-500 dark:text-slate-400">{label}</p>
      <p className={`text-lg font-bold mt-0.5 ${accent ? 'text-estrada-red' : 'text-slate-900 dark:text-white'}`}>{value}</p>
    </div>
  );
}
