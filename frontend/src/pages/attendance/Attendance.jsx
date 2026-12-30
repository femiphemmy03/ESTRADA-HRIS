import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import api, { downloadFile } from '../../lib/api.js';
import { useAuth } from '../../context/AuthContext.jsx';
import StatusBadge from '../../components/shared/StatusBadge.jsx';

// ---------------------------------------------------------------------------------------------
// Every time and date on this page is shown in LAGOS time, whatever the device's own setting is.
// (The HRIS already records and judges attendance in Lagos time; showing it in the browser's zone
// is what made times look an hour off on devices not set to Lagos.)
// ---------------------------------------------------------------------------------------------
const TZ = 'Africa/Lagos';
const fmtTime = (d) => (d ? new Date(d).toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }) : '—');
const fmtDate = (d) => new Date(d).toLocaleDateString('en-GB', { timeZone: TZ, weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
const lagosYmd = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(d));

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SUMMARY_ROLES = ['SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER', 'PAYROLL_OFFICER', 'TEAM_LEAD'];
const EDIT_ROLES = ['SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER'];
const EXPORT_ROLES = ['SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER', 'PAYROLL_OFFICER'];

export default function Attendance() {
  const { user } = useAuth();
  const isPrivileged = SUMMARY_ROLES.includes(user?.role);
  const isSuper = user?.role === 'SUPER_ADMIN';
  const [tab, setTab] = useState('Daily Log');

  return (
    <div className="space-y-6">
      <h1 className="text-xl font-bold text-slate-900 dark:text-white">Attendance</h1>
      <TimeCheck />
      {/* The Super Admin is the control room, not an employee: no clocking in or out. */}
      {!isSuper && <CheckInOutCard />}

      {isPrivileged ? (
        <>
          <div className="flex gap-2 border-b border-slate-200 dark:border-slate-800 overflow-x-auto">
            {['Daily Log', 'Monthly Summary', 'Holidays'].map((t) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px whitespace-nowrap ${tab === t ? 'border-estrada-red text-estrada-red' : 'border-transparent text-slate-500'}`}
              >
                {t}
              </button>
            ))}
          </div>
          {tab === 'Daily Log' && <AttendanceTable />}
          {tab === 'Monthly Summary' && <MonthlySummary />}
          {tab === 'Holidays' && <Holidays canEdit={EDIT_ROLES.includes(user?.role)} />}
        </>
      ) : (
        <MyAttendanceHistory />
      )}
    </div>
  );
}

// Shows the clock the HRIS judges attendance by, next to the device's own setting.
function TimeCheck() {
  const [info, setInfo] = useState(null);
  const [, tick] = useState(0);

  useEffect(() => {
    const load = () => api.get('/attendance/time-check').then((r) => setInfo({ ...r.data, fetchedAt: Date.now() })).catch(() => {});
    load();
    const t = setInterval(() => { tick((n) => n + 1); }, 15000);
    const refetch = setInterval(load, 120000);
    return () => { clearInterval(t); clearInterval(refetch); };
  }, []);

  if (!info) return null;
  const serverNow = new Date(Date.parse(info.serverUtc) + (Date.now() - info.fetchedAt));
  const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const drift = Math.round((Date.now() - serverNow.getTime()) / 60000);
  return (
    <p className="text-xs text-slate-500 dark:text-slate-400">
      🕒 HRIS time (Lagos): <b>{serverNow.toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' })}</b>, {fmtDate(serverNow)}.
      All attendance is recorded and shown in Lagos time.
      {deviceZone !== TZ && <span className="text-amber-600"> Your device is set to {deviceZone}; this page ignores that.</span>}
      {Math.abs(drift) >= 2 && <span className="text-amber-600"> Your device clock is {Math.abs(drift)} min {drift > 0 ? 'ahead of' : 'behind'} the server — this does not affect attendance.</span>}
    </p>
  );
}

function CheckInOutCard() {
  const [status, setStatus] = useState('');
  const [loading, setLoading] = useState(false);
  const [today, setToday] = useState(null);

  useEffect(() => {
    api.get('/attendance/me').then((r) => {
      const t = r.data.attendances.find((a) => lagosYmd(a.date) === lagosYmd());
      setToday(t || null);
    }).catch(() => {});
  }, []);

  function getPosition() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject(new Error('Geolocation not supported by this browser'));
      navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 10000 });
    });
  }

  async function run(path, okMessage, failMessage) {
    setLoading(true);
    setStatus('');
    try {
      const pos = await getPosition();
      const { data } = await api.post(path, { latitude: pos.coords.latitude, longitude: pos.coords.longitude });
      setToday(data.attendance);
      setStatus(okMessage);
    } catch (err) {
      setStatus(err.response?.data?.message || err.message || failMessage);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="card p-6">
      <h2 className="font-semibold text-slate-800 dark:text-white mb-1">Today</h2>
      <p className="text-sm text-slate-400 mb-4">Your GPS location is used only to confirm you are on-site.</p>
      <div className="flex flex-wrap items-center gap-4">
        <button onClick={() => run('/attendance/check-in', 'Checked in successfully.', 'Check-in failed')} disabled={loading || today?.checkInAt} className="btn-primary">
          {today?.checkInAt ? `Checked in at ${fmtTime(today.checkInAt)}` : loading ? 'Locating…' : 'Check In'}
        </button>
        <button onClick={() => run('/attendance/check-out', 'Checked out successfully.', 'Check-out failed')} disabled={loading || !today?.checkInAt || today?.checkOutAt} className="btn-secondary">
          {today?.checkOutAt ? `Checked out at ${fmtTime(today.checkOutAt)}` : loading ? 'Locating…' : 'Check Out'}
        </button>
        {today?.status && <StatusBadge status={today.status} />}
      </div>
      {status && <p className="text-sm text-slate-500 mt-3">{status}</p>}
    </div>
  );
}

function MyAttendanceHistory() {
  const [rows, setRows] = useState([]);
  useEffect(() => { api.get('/attendance/me').then((r) => setRows(r.data.attendances)).catch(() => {}); }, []);
  return (
    <div className="card overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="bg-slate-50 dark:bg-slate-800/50 text-slate-500 dark:text-slate-400">
          <tr>
            <th className="text-left px-4 py-3">Date</th>
            <th className="text-left px-4 py-3">Check In</th>
            <th className="text-left px-4 py-3">Check Out</th>
            <th className="text-left px-4 py-3">Hours</th>
            <th className="text-left px-4 py-3">Mode</th>
            <th className="text-left px-4 py-3">Status</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="px-4 py-3">{fmtDate(r.date)}</td>
              <td className="px-4 py-3">{fmtTime(r.checkInAt)}</td>
              <td className="px-4 py-3">{fmtTime(r.checkOutAt)}</td>
              <td className="px-4 py-3">{r.hoursWorked ?? '—'}</td>
              <td className="px-4 py-3 text-xs">{r.workMode === 'REMOTE' ? '🏠 Remote' : '🏢 Onsite'}</td>
              <td className="px-4 py-3"><StatusBadge status={r.status} /></td>
            </tr>
          ))}
          {rows.length === 0 && <tr><td className="px-4 py-6 text-slate-400" colSpan={6}>No attendance records yet.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

function AttendanceTable() {
  const [searchParams] = useSearchParams();
  const [rows, setRows] = useState([]);
  const [sites, setSites] = useState([]);
  const [loading, setLoading] = useState(true);
  const todayStr = lagosYmd();
  const [filters, setFilters] = useState({ from: todayStr, to: todayStr, siteId: '', status: searchParams.get('status') || '' });

  async function load() {
    setLoading(true);
    try {
      const { data } = await api.get('/attendance', { params: { from: filters.from || undefined, to: filters.to || undefined, siteId: filters.siteId || undefined } });
      setRows(filters.status ? data.attendances.filter((r) => r.status === filters.status) : data.attendances);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { api.get('/clients/sites/all').then((r) => setSites(r.data.sites)).catch(() => {}); }, []);
  useEffect(() => { load(); }, [filters.from, filters.to, filters.siteId, filters.status]); // eslint-disable-line

  const presentCount = rows.filter((r) => r.checkInAt || ['PRESENT', 'LATE', 'OVERTIME', 'EARLY_DEPARTURE', 'HALF_DAY'].includes(r.status)).length;
  const lateCount = rows.filter((r) => r.status === 'LATE').length;
  const absentCount = rows.filter((r) => r.status === 'ABSENT').length;
  const noClockOut = rows.filter((r) => r.checkInAt && !r.checkOutAt && lagosYmd(r.date) < todayStr).length;

  return (
    <div className="space-y-4">
      <div className="card p-4 flex flex-wrap items-end gap-3">
        <div><label className="label">From</label><input type="date" className="input" value={filters.from} onChange={(e) => setFilters({ ...filters, from: e.target.value })} /></div>
        <div><label className="label">To</label><input type="date" className="input" value={filters.to} onChange={(e) => setFilters({ ...filters, to: e.target.value })} /></div>
        <div>
          <label className="label">Site</label>
          <select className="input" value={filters.siteId} onChange={(e) => setFilters({ ...filters, siteId: e.target.value })}>
            <option value="">All sites</option>
            {sites.map((s) => <option key={s.id} value={s.id}>{s.client?.name} — {s.name}</option>)}
          </select>
        </div>
        <div>
          <label className="label">Status</label>
          <select className="input" value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })}>
            <option value="">All statuses</option>
            {['PRESENT', 'LATE', 'ABSENT', 'HALF_DAY', 'EARLY_DEPARTURE', 'OVERTIME', 'MISSING_CHECKOUT', 'ON_LEAVE', 'WEEKEND', 'PUBLIC_HOLIDAY'].map((s) => <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>)}
          </select>
        </div>
        <button onClick={() => setFilters({ from: todayStr, to: todayStr, siteId: '', status: '' })} className="btn-secondary text-sm">Reset to today</button>
      </div>

      {!loading && (
        <div className="flex flex-wrap gap-3 text-sm">
          <span className="badge bg-green-100 text-green-700">{presentCount} present</span>
          <span className="badge bg-amber-100 text-amber-700">{lateCount} late</span>
          {absentCount > 0 && <span className="badge bg-red-100 text-red-700">{absentCount} marked absent</span>}
          {noClockOut > 0 && <span className="badge bg-red-100 text-red-700">{noClockOut} no clock out</span>}
          <span className="text-xs text-slate-400 self-center">For absences and a full month per employee, use the Monthly Summary tab.</span>
        </div>
      )}

      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 dark:bg-slate-800/50 text-slate-500 dark:text-slate-400">
            <tr>
              <th className="text-left px-4 py-3">Employee</th><th className="text-left px-4 py-3">Site</th><th className="text-left px-4 py-3">Date</th>
              <th className="text-left px-4 py-3">Check In</th><th className="text-left px-4 py-3">Check Out</th><th className="text-left px-4 py-3">Hours</th>
              <th className="text-left px-4 py-3">Mode</th><th className="text-left px-4 py-3">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {loading ? (
              <tr><td className="px-4 py-6 text-slate-400" colSpan={8}>Loading…</td></tr>
            ) : rows.length === 0 ? (
              <tr><td className="px-4 py-6 text-slate-400" colSpan={8}>No attendance records for this filter.</td></tr>
            ) : rows.map((r) => (
              <tr key={r.id}>
                <td className="px-4 py-3">{r.employee?.firstName} {r.employee?.lastName} <span className="text-slate-400">({r.employee?.employeeCode})</span></td>
                <td className="px-4 py-3">{r.site?.name || '—'}</td>
                <td className="px-4 py-3">{fmtDate(r.date)}</td>
                <td className="px-4 py-3">{fmtTime(r.checkInAt)}</td>
                <td className="px-4 py-3">{fmtTime(r.checkOutAt)}</td>
                <td className="px-4 py-3">{r.hoursWorked ?? '—'}</td>
                <td className="px-4 py-3 text-xs">{r.workMode === 'REMOTE' ? '🏠 Remote' : '🏢 Onsite'}</td>
                <td className="px-4 py-3"><StatusBadge status={r.status} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Monthly Summary: one row per employee; click a name for the full month.
// ---------------------------------------------------------------------------------------------
function MonthlySummary() {
  const { user } = useAuth();
  const nowYmd = lagosYmd();
  const [month, setMonth] = useState(Number(nowYmd.slice(5, 7)));
  const [year, setYear] = useState(Number(nowYmd.slice(0, 4)));
  const [sites, setSites] = useState([]);
  const [siteId, setSiteId] = useState('');
  const [q, setQ] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [open, setOpen] = useState(null);

  async function load() {
    setLoading(true);
    try {
      const { data: d } = await api.get('/attendance/monthly-report', { params: { month, year, siteId: siteId || undefined } });
      setData(d);
      setError('');
    } catch (e) {
      setError(e.response?.data?.message || 'Could not load the summary.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { api.get('/clients/sites/all').then((r) => setSites(r.data.sites)).catch(() => {}); }, []);
  useEffect(() => { load(); }, [month, year, siteId]); // eslint-disable-line

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (data?.report || []).filter((r) => !needle || `${r.name} ${r.employeeCode}`.toLowerCase().includes(needle));
  }, [data, q]);

  const totals = useMemo(() => rows.reduce((t, r) => ({
    present: t.present + r.present, absent: t.absent + r.absent, late: t.late + r.late, overtime: t.overtime + r.overtime,
    earlyDeparture: t.earlyDeparture + r.earlyDeparture, noClockOut: t.noClockOut + r.noClockOut, onLeave: t.onLeave + r.onLeave,
  }), { present: 0, absent: 0, late: 0, overtime: 0, earlyDeparture: 0, noClockOut: 0, onLeave: 0 }), [rows]);

  async function exportExcel() {
    setExporting(true);
    try {
      await downloadFile('/attendance/monthly-report/export', { month, year, siteId: siteId || undefined }, `attendance-summary-${month}-${year}.xlsx`);
    } catch {
      alert('Export failed — please try again.');
    } finally {
      setExporting(false);
    }
  }

  const num = (v, warn) => <td className={`px-3 py-2 text-right ${v > 0 && warn ? warn : ''}`}>{v}</td>;

  return (
    <div className="space-y-4">
      <div className="card p-4 flex flex-wrap items-end gap-3">
        <div>
          <label className="label">Month</label>
          <select className="input w-40" value={month} onChange={(e) => setMonth(Number(e.target.value))}>{MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}</select>
        </div>
        <div><label className="label">Year</label><input type="number" className="input w-24" value={year} onChange={(e) => setYear(Number(e.target.value))} /></div>
        <div>
          <label className="label">Site</label>
          <select className="input" value={siteId} onChange={(e) => setSiteId(e.target.value)}>
            <option value="">All sites</option>
            {sites.map((s) => <option key={s.id} value={s.id}>{s.client?.name} — {s.name}</option>)}
          </select>
        </div>
        <div><label className="label">Search</label><input className="input" placeholder="Name or code…" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        {EXPORT_ROLES.includes(user?.role) && <button onClick={exportExcel} disabled={exporting} className="btn-primary text-sm ml-auto">{exporting ? 'Exporting…' : 'Export Excel'}</button>}
      </div>

      {error && <div className="bg-red-50 dark:bg-red-900/30 text-red-600 text-sm px-3 py-2 rounded-lg">{error}</div>}
      {data?.excludedNoSite > 0 && (
        <div className="bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-300 text-sm px-3 py-2 rounded-lg">
          {data.excludedNoSite} active employee(s) have no site assigned, so they can't clock in and aren't counted here.
        </div>
      )}

      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 dark:bg-slate-800/50 text-slate-500 dark:text-slate-400">
            <tr>
              <th className="text-left px-3 py-2">Employee</th><th className="text-left px-3 py-2">Site</th>
              <th className="text-right px-3 py-2">Working days</th><th className="text-right px-3 py-2">Present</th><th className="text-right px-3 py-2">Absent</th>
              <th className="text-right px-3 py-2">Late</th><th className="text-right px-3 py-2">Overtime</th><th className="text-right px-3 py-2">Early departure</th>
              <th className="text-right px-3 py-2">No clock out</th><th className="text-right px-3 py-2">On leave</th><th className="text-right px-3 py-2">Hours</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {loading ? (
              <tr><td className="px-3 py-6 text-slate-400" colSpan={11}>Loading…</td></tr>
            ) : rows.length === 0 ? (
              <tr><td className="px-3 py-6 text-slate-400" colSpan={11}>No employees to show for this filter.</td></tr>
            ) : rows.map((r) => (
              <tr key={r.employeeId} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                <td className="px-3 py-2">
                  <button onClick={() => setOpen(r)} className="text-left text-estrada-red hover:underline font-medium">{r.name}</button>
                  <span className="block text-[11px] text-slate-400">{r.employeeCode}</span>
                </td>
                <td className="px-3 py-2 text-xs">{r.siteName || '—'}</td>
                <td className="px-3 py-2 text-right">{r.workingDays}</td>
                <td className="px-3 py-2 text-right font-semibold">{r.present}</td>
                {num(r.absent, 'text-red-600 font-semibold')}
                {num(r.late, 'text-amber-600')}
                {num(r.overtime)}
                {num(r.earlyDeparture, 'text-amber-600')}
                {num(r.noClockOut, 'text-red-600 font-semibold')}
                {num(r.onLeave)}
                <td className="px-3 py-2 text-right">{r.totalHours.toFixed(1)}</td>
              </tr>
            ))}
          </tbody>
          {rows.length > 0 && (
            <tfoot className="bg-slate-50 dark:bg-slate-800/50 font-semibold text-slate-700 dark:text-slate-200">
              <tr>
                <td className="px-3 py-2" colSpan={3}>Total ({rows.length} employees)</td>
                <td className="px-3 py-2 text-right">{totals.present}</td><td className="px-3 py-2 text-right">{totals.absent}</td><td className="px-3 py-2 text-right">{totals.late}</td>
                <td className="px-3 py-2 text-right">{totals.overtime}</td><td className="px-3 py-2 text-right">{totals.earlyDeparture}</td><td className="px-3 py-2 text-right">{totals.noClockOut}</td>
                <td className="px-3 py-2 text-right">{totals.onLeave}</td><td />
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      <p className="text-xs text-slate-400 max-w-3xl">
        <b>Present</b> = the employee signed in (a clock-out, when there is one, gives the hours). Late, overtime, early departure and no clock out are counted <i>within</i> the present days.
        <b> Absent</b> = a working day with no sign-in, no approved leave and no public holiday. Today is never counted absent or "no clock out" until the day ends.
        Shift times, grace period and overtime / half-day hours come from the attendance rule set in Administration. Click a name for the full month.
      </p>

      {open && <EmployeeMonth employee={open} month={month} year={year} canEdit={EDIT_ROLES.includes(user?.role)} onClose={() => setOpen(null)} onChanged={load} />}
    </div>
  );
}

const KIND = {
  PRESENT: ['Present', 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'],
  MANUAL: ['Present (entered by HR)', 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'],
  ABSENT: ['Absent', 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300'],
  LEAVE: ['On leave', 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300'],
  HOLIDAY: ['Public holiday', 'bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300'],
  OFF: ['Day off', 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'],
  TODAY: ['Today', 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'],
  UPCOMING: ['Upcoming', 'bg-slate-50 text-slate-400 dark:bg-slate-800/50'],
};

function EmployeeMonth({ employee, month, year, canEdit, onClose, onChanged }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null); // date being edited
  const [form, setForm] = useState({ checkIn: '', checkOut: '' });
  const [saving, setSaving] = useState(false);

  async function load() {
    try {
      const { data: d } = await api.get(`/attendance/monthly-report/${employee.employeeId}`, { params: { month, year } });
      setData(d);
    } catch (e) {
      setError(e.response?.data?.message || 'Could not load this employee.');
    }
  }
  useEffect(() => { load(); }, [employee.employeeId, month, year]); // eslint-disable-line

  function startEdit(day) {
    setEditing(day.date);
    setForm({ checkIn: day.checkInAt ? fmtTime(day.checkInAt) : '', checkOut: day.checkOutAt ? fmtTime(day.checkOutAt) : '' });
    setError('');
  }

  async function save(day) {
    setSaving(true);
    setError('');
    try {
      await api.patch('/attendance/day', {
        employeeId: employee.employeeId, date: day.date,
        checkIn: form.checkIn || null, checkOut: form.checkOut || null,
      });
      setEditing(null);
      await load();
      onChanged?.();
    } catch (e) {
      setError(e.response?.data?.message || e.response?.data?.errors?.[0]?.message || 'Could not save the times.');
    } finally {
      setSaving(false);
    }
  }

  const s = data?.summary;
  const rule = data?.rule;
  const flagChips = (d) => {
    const f = d.flags || {};
    return (
      <div className="flex flex-wrap gap-1">
        {f.late && <span className="badge bg-amber-100 text-amber-700">Late +{f.lateMinutes}m</span>}
        {f.earlyDeparture && <span className="badge bg-amber-100 text-amber-700">Left early −{f.earlyMinutes}m</span>}
        {f.overtime && <span className="badge bg-indigo-100 text-indigo-700">Overtime</span>}
        {f.halfDay && <span className="badge bg-slate-200 text-slate-700">Half day</span>}
        {f.noClockOut && <span className="badge bg-red-100 text-red-700">No clock out</span>}
        {f.inProgress && <span className="badge bg-blue-100 text-blue-700">In progress</span>}
        {d.holiday && d.kind !== 'HOLIDAY' && <span className="badge bg-purple-100 text-purple-700">{d.holiday}</span>}
        {!d.working && d.kind === 'PRESENT' && <span className="badge bg-slate-100 text-slate-500">Day off worked</span>}
      </div>
    );
  };

  return (
    <div className="fixed inset-0 bg-black/40 flex items-start justify-center z-50 p-4 overflow-y-auto">
      <div className="card w-full max-w-5xl p-6 space-y-5 my-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-bold text-slate-900 dark:text-white">{employee.name} — {MONTHS[month - 1]} {year}</h2>
            <p className="text-xs text-slate-400">{employee.employeeCode}{employee.siteName ? ` · ${employee.siteName}` : ''}{employee.clientName ? ` · ${employee.clientName}` : ''}</p>
          </div>
          <button onClick={onClose} className="btn-secondary text-xs">Close</button>
        </div>

        {error && <div className="bg-red-50 dark:bg-red-900/30 text-red-600 text-sm px-3 py-2 rounded-lg">{error}</div>}
        {!data && !error && <p className="text-sm text-slate-400">Loading…</p>}

        {s && (
          <>
            <p className="text-base font-medium text-slate-800 dark:text-white bg-slate-50 dark:bg-slate-800/50 rounded-lg px-4 py-3">{s.sentence}</p>
            <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-3 text-sm">
              {[['Working days', s.workingDays], ['Present', s.present], ['Absent', s.absent], ['Late', s.late], ['Overtime', s.overtime], ['Early departure', s.earlyDeparture], ['No clock out', s.noClockOut]].map(([label, v]) => (
                <div key={label} className="rounded-lg border border-slate-200 dark:border-slate-800 px-3 py-2">
                  <p className="text-xs text-slate-500 dark:text-slate-400">{label}</p>
                  <p className="text-lg font-bold text-slate-900 dark:text-white">{v}</p>
                </div>
              ))}
            </div>
            <p className="text-xs text-slate-400">
              {s.onLeave > 0 && `${s.onLeave} day(s) on leave · `}{s.holidays > 0 && `${s.holidays} public holiday(s) · `}{s.halfDays > 0 && `${s.halfDays} half day(s) · `}{s.totalHours.toFixed(1)} hours worked.
              {rule && ` Rule "${rule.name}": shift ${rule.shiftStart}–${rule.shiftEnd} (Lagos), ${rule.gracePeriodMinutes} min grace, overtime from ${rule.overtimeThresholdHours} h, half day under ${rule.halfDayHours} h.`}
            </p>

            <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 dark:bg-slate-800/50 text-slate-500 text-left">
                  <tr><th className="px-3 py-2">Date</th><th className="px-3 py-2">Status</th><th className="px-3 py-2">Sign in</th><th className="px-3 py-2">Clock out</th><th className="px-3 py-2 text-right">Hours</th><th className="px-3 py-2">Notes</th>{canEdit && <th />}</tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {data.days.map((d) => {
                    const [label, style] = KIND[d.kind] || KIND.OFF;
                    const isEditing = editing === d.date;
                    const editable = canEdit && d.date <= lagosYmd() && !['LEAVE', 'HOLIDAY', 'OFF'].includes(d.kind);
                    return (
                      <tr key={d.date} className={d.kind === 'OFF' || d.kind === 'UPCOMING' ? 'text-slate-400' : ''}>
                        <td className="px-3 py-2 whitespace-nowrap">{new Date(`${d.date}T12:00:00+01:00`).toLocaleDateString('en-GB', { timeZone: TZ, weekday: 'short', day: '2-digit', month: 'short' })}</td>
                        <td className="px-3 py-2"><span className={`badge ${style}`}>{label}</span><div className="mt-1">{flagChips(d)}</div></td>
                        {isEditing ? (
                          <>
                            <td className="px-3 py-2"><input type="time" className="input !py-1 w-28" value={form.checkIn} onChange={(e) => setForm({ ...form, checkIn: e.target.value })} /></td>
                            <td className="px-3 py-2"><input type="time" className="input !py-1 w-28" value={form.checkOut} onChange={(e) => setForm({ ...form, checkOut: e.target.value })} /></td>
                            <td className="px-3 py-2" colSpan={2}><span className="text-[11px] text-slate-400">Lagos time (24-hour). Leave clock-out empty if there is none.</span></td>
                            <td className="px-3 py-2 text-right whitespace-nowrap">
                              <button onClick={() => save(d)} disabled={saving || !form.checkIn} className="btn-primary text-xs mr-1">{saving ? 'Saving…' : 'Save'}</button>
                              <button onClick={() => setEditing(null)} className="btn-secondary text-xs">Cancel</button>
                            </td>
                          </>
                        ) : (
                          <>
                            <td className="px-3 py-2">{fmtTime(d.checkInAt)}</td>
                            <td className="px-3 py-2">{fmtTime(d.checkOutAt)}</td>
                            <td className="px-3 py-2 text-right">{d.hoursWorked ?? '—'}</td>
                            <td className="px-3 py-2 text-xs text-slate-500 max-w-[14rem] truncate" title={d.notes || ''}>{d.notes || ''}</td>
                            {canEdit && <td className="px-3 py-2 text-right">{editable && <button onClick={() => startEdit(d)} className="text-xs text-estrada-red">{d.checkInAt ? 'Fix times' : 'Enter times'}</button>}</td>}
                          </>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Holidays({ canEdit }) {
  const [year, setYear] = useState(Number(lagosYmd().slice(0, 4)));
  const [rows, setRows] = useState([]);
  const [date, setDate] = useState('');
  const [name, setName] = useState('');
  const [siteId, setSiteId] = useState('');
  const [sites, setSites] = useState([]);
  const [error, setError] = useState('');

  useEffect(() => { api.get('/clients/sites/all').then((r) => setSites(r.data.sites)).catch(() => {}); }, []);

  async function load() {
    try {
      const { data } = await api.get('/attendance/holidays', { params: { year } });
      setRows(data.holidays);
    } catch (e) {
      setError(e.response?.data?.message || 'Could not load holidays.');
    }
  }
  useEffect(() => { load(); }, [year]); // eslint-disable-line

  async function add(e) {
    e.preventDefault();
    setError('');
    try {
      await api.post('/attendance/holidays', { date, name, siteId: siteId || undefined });
      setDate('');
      setName('');
      load();
    } catch (err) {
      setError(err.response?.data?.message || 'Could not add the holiday.');
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-500 dark:text-slate-400 max-w-2xl">Public holidays are never counted as absences in the monthly summary. A holiday applies to all sites, or only to the site you choose.</p>
      {error && <div className="bg-red-50 dark:bg-red-900/30 text-red-600 text-sm px-3 py-2 rounded-lg">{error}</div>}
      <div className="card p-4 flex flex-wrap items-end gap-3">
        <div><label className="label">Year</label><input type="number" className="input w-24" value={year} onChange={(e) => setYear(Number(e.target.value))} /></div>
        {canEdit && (
          <form onSubmit={add} className="flex flex-wrap items-end gap-3 ml-auto">
            <div><label className="label">Date</label><input required type="date" className="input" value={date} onChange={(e) => setDate(e.target.value)} /></div>
            <div><label className="label">Holiday</label><input required className="input w-56" placeholder="e.g. Independence Day" value={name} onChange={(e) => setName(e.target.value)} /></div>
            <div>
              <label className="label">Applies to</label>
              <select className="input" value={siteId} onChange={(e) => setSiteId(e.target.value)}>
                <option value="">All sites</option>
                {sites.map((st) => <option key={st.id} value={st.id}>{st.client?.name} — {st.name}</option>)}
              </select>
            </div>
            <button type="submit" className="btn-primary">Add holiday</button>
          </form>
        )}
      </div>
      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 dark:bg-slate-800/50 text-slate-500 text-left"><tr><th className="px-4 py-2">Date</th><th className="px-4 py-2">Holiday</th><th className="px-4 py-2">Applies to</th>{canEdit && <th />}</tr></thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {rows.map((h) => (
              <tr key={h.id}>
                <td className="px-4 py-2">{new Date(`${h.date}T12:00:00+01:00`).toLocaleDateString('en-GB', { timeZone: TZ, weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' })}</td>
                <td className="px-4 py-2">{h.name}</td>
                <td className="px-4 py-2 text-xs">{h.siteId ? (sites.find((st) => st.id === h.siteId) ? `${sites.find((st) => st.id === h.siteId).client?.name} — ${sites.find((st) => st.id === h.siteId).name}` : 'One site') : 'All sites'}</td>
                {canEdit && <td className="px-4 py-2 text-right"><button onClick={async () => { await api.delete(`/attendance/holidays/${h.id}`); load(); }} className="text-xs text-red-600">Remove</button></td>}
              </tr>
            ))}
            {rows.length === 0 && <tr><td className="px-4 py-6 text-slate-400" colSpan={4}>No holidays set for {year}.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
