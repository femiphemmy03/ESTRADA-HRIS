import { useEffect, useState } from 'react';
import api from '../../lib/api.js';

/** Edit one employee's salary structure (the individual route). Reused from the client salary workspace. */
export default function SalaryStructureModal({ employee, onClose, onSaved }) {
  const [basicSalary, setBasicSalary] = useState('');
  const [housing, setHousing] = useState('');
  const [transport, setTransport] = useState('');
  const [payeEnabled, setPayeEnabled] = useState(false);
  const [pensionEnabled, setPensionEnabled] = useState(false);
  const [nhfEnabled, setNhfEnabled] = useState(false);
  const [otherAllowances, setOtherAllowances] = useState([]);
  const [deductions, setDeductions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.get(`/payroll/salary-structure/${employee.id}`).then(({ data }) => {
      const allowances = data.structure?.allowances || [];
      const housingEntry = allowances.find((a) => a.name.toLowerCase() === 'housing');
      const transportEntry = allowances.find((a) => a.name.toLowerCase() === 'transport');
      setBasicSalary(data.structure?.basicSalary ?? '');
      setHousing(housingEntry?.amount ?? '');
      setTransport(transportEntry?.amount ?? '');
      setOtherAllowances(allowances.filter((a) => !['housing', 'transport'].includes(a.name.toLowerCase())));
      setDeductions(data.structure?.deductions || []);
      setPayeEnabled(data.structure?.payeEnabled ?? false);
      setPensionEnabled(data.structure?.pensionEnabled ?? false);
      setNhfEnabled(data.structure?.nhfEnabled ?? false);
    }).catch((e) => setError(e.response?.data?.message || 'Could not load this salary structure.')).finally(() => setLoading(false));
  }, [employee.id]);

  const patchList = (list, setList, idx, key, value) => {
    const next = [...list];
    next[idx] = { ...next[idx], [key]: key === 'amount' ? Number(value) : value };
    setList(next);
  };

  async function save() {
    setSaving(true);
    setError('');
    try {
      await api.put('/payroll/salary-structure', {
        employeeId: employee.id,
        basicSalary: Number(basicSalary) || 0,
        allowances: [{ name: 'Housing', amount: Number(housing) || 0 }, { name: 'Transport', amount: Number(transport) || 0 }, ...otherAllowances.filter((a) => a.name)],
        deductions: deductions.filter((d) => d.name),
        payeEnabled, pensionEnabled, nhfEnabled,
      });
      onSaved();
    } catch (e) {
      setError(e.response?.data?.message || 'Could not save the salary structure.');
      setSaving(false);
    }
  }

  const check = (label, value, setter) => (
    <label className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
      <input type="checkbox" checked={value} onChange={(e) => setter(e.target.checked)} className="h-4 w-4 accent-estrada-red" /> {label}
    </label>
  );

  return (
    <div className="fixed inset-0 bg-black/40 flex items-start justify-center z-50 p-4 overflow-y-auto">
      <div className="card w-full max-w-2xl p-6 space-y-5 my-6">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-slate-900 dark:text-white">Salary — {employee.name}</h2>
            <p className="text-xs text-slate-400">{employee.code}{employee.position ? ` · ${employee.position}` : ''}</p>
          </div>
          <button onClick={onClose} className="btn-secondary text-xs">Close</button>
        </div>

        {error && <div className="bg-red-50 dark:bg-red-900/30 text-red-600 text-sm px-3 py-2 rounded-lg">{error}</div>}
        {loading ? <p className="text-sm text-slate-400">Loading…</p> : (
          <>
            <div>
              <p className="label !mb-2">Basic + Housing + Transport</p>
              <div className="grid sm:grid-cols-3 gap-3">
                <div><label className="label">Basic Salary</label><input type="number" className="input" value={basicSalary} onChange={(e) => setBasicSalary(e.target.value)} /></div>
                <div><label className="label">Housing</label><input type="number" className="input" value={housing} onChange={(e) => setHousing(e.target.value)} /></div>
                <div><label className="label">Transport</label><input type="number" className="input" value={transport} onChange={(e) => setTransport(e.target.value)} /></div>
              </div>
            </div>

            <div>
              <p className="label !mb-1">Statutory deductions</p>
              <p className="text-xs text-slate-400 mb-2">Off unless you turn them on for this person. Rates come from Statutory Settings.</p>
              <div className="flex flex-wrap gap-5">
                {check('Apply PAYE', payeEnabled, setPayeEnabled)}
                {check('Apply Pension', pensionEnabled, setPensionEnabled)}
                {check('Apply NHF', nhfEnabled, setNhfEnabled)}
              </div>
            </div>

            <div>
              <div className="flex justify-between items-center mb-2"><label className="label !mb-0">Other allowances</label><button onClick={() => setOtherAllowances([...otherAllowances, { name: '', amount: 0 }])} className="text-xs text-estrada-red">+ Add</button></div>
              {otherAllowances.map((a, i) => (
                <div key={i} className="flex gap-2 mb-2">
                  <input className="input" placeholder="Name (e.g. Feeding)" value={a.name} onChange={(e) => patchList(otherAllowances, setOtherAllowances, i, 'name', e.target.value)} />
                  <input type="number" className="input w-32" placeholder="Amount" value={a.amount} onChange={(e) => patchList(otherAllowances, setOtherAllowances, i, 'amount', e.target.value)} />
                  <button onClick={() => setOtherAllowances(otherAllowances.filter((_, j) => j !== i))} className="text-red-600 text-xs px-2">✕</button>
                </div>
              ))}
              {otherAllowances.length === 0 && <p className="text-xs text-slate-400">None.</p>}
            </div>

            <div>
              <div className="flex justify-between items-center mb-2"><label className="label !mb-0">Other deductions</label><button onClick={() => setDeductions([...deductions, { name: '', amount: 0 }])} className="text-xs text-estrada-red">+ Add</button></div>
              {deductions.map((d, i) => (
                <div key={i} className="flex gap-2 mb-2">
                  <input className="input" placeholder="Name" value={d.name} onChange={(e) => patchList(deductions, setDeductions, i, 'name', e.target.value)} />
                  <input type="number" className="input w-32" placeholder="Amount" value={d.amount} onChange={(e) => patchList(deductions, setDeductions, i, 'amount', e.target.value)} />
                  <button onClick={() => setDeductions(deductions.filter((_, j) => j !== i))} className="text-red-600 text-xs px-2">✕</button>
                </div>
              ))}
            </div>

            <div className="flex gap-2">
              <button onClick={onClose} className="btn-secondary">Cancel</button>
              <button onClick={save} disabled={saving} className="btn-primary">{saving ? 'Saving…' : 'Save salary'}</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
