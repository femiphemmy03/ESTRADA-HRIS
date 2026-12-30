import { prisma } from '../lib/prisma.js';
import { lagosDateBoundary } from './timezone.js';
import { classifyDay } from './attendanceDay.js';
import { getRuleForEmployee } from './attendanceRules.js';

/**
 * MONTH-END ATTENDANCE SUMMARY (per employee)
 * -------------------------------------------
 * Worked out fresh from the sign-in / clock-out times, the employee's attendance rule and the holiday list —
 * not from a stored status — so late, overtime, early departure and "no clock out" can all be true on the same day.
 *
 *   present       = days the person signed in (a clock-out, when there is one, is counted for the hours)
 *   absent        = a working day (per the rule) in the past with no sign-in, no approved leave and no holiday
 *   late / early departure / overtime / half day / no clock out = counted WITHIN the present days
 *   on leave, holiday = not absences
 * Today is never counted absent or "no clock out" — the day isn't over yet.
 */
const DAY_MS = 86_400_000;
const WEEKDAY = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const PRESENT_LIKE = new Set(['PRESENT', 'LATE', 'EARLY_DEPARTURE', 'HALF_DAY', 'OVERTIME', 'MISSING_CHECKOUT']);
const pad = (n) => String(n).padStart(2, '0');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function lagosYmd(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(date);
}

export function monthBounds(month, year) {
  const start = lagosDateBoundary(new Date(Date.UTC(year, month - 1, 1, 12)));
  const end = lagosDateBoundary(new Date(Date.UTC(year, month, 1, 12)));
  return { start, end, days: Math.round((end - start) / DAY_MS) };
}

export function summarySentence(name, s) {
  const parts = [
    `${plural(s.present, 'day')} present`,
    `${plural(s.absent, 'day')} absent`,
    `${plural(s.late, 'day')} late`,
    `${plural(s.overtime, 'day')} overtime`,
    `${plural(s.noClockOut, 'day')} no clock out`,
  ];
  if (s.earlyDeparture) parts.push(`${plural(s.earlyDeparture, 'day')} early departure`);
  if (s.onLeave) parts.push(`${plural(s.onLeave, 'day')} on leave`);
  return `${name} ${parts.join('; ')}`;
}

/**
 * employees: [{ id, firstName, lastName, employeeCode, siteId, clientId, dateHired, site:{name}, client:{name} }]
 * Returns { rows, details } where details[employeeId] = { days, rule } (only when withDays).
 */
export async function buildMonthSummary({ month, year, employees, withDays = false }) {
  const { start, end, days: dayCount } = monthBounds(month, year);
  const todayMs = lagosDateBoundary(new Date()).getTime();
  const ids = employees.map((e) => e.id);
  if (!ids.length) return { rows: [], details: {}, month, year, asOf: lagosYmd(new Date()) };

  const [records, holidays, leaves] = await Promise.all([
    prisma.attendance.findMany({ where: { employeeId: { in: ids }, date: { gte: start, lt: end } } }),
    prisma.publicHoliday.findMany({ where: { date: { gte: new Date(start.getTime() - DAY_MS), lt: new Date(end.getTime() + DAY_MS) } } }),
    prisma.leaveRequest.findMany({
      where: { employeeId: { in: ids }, status: 'APPROVED', startDate: { lt: end }, endDate: { gte: start } },
      select: { employeeId: true, startDate: true, endDate: true },
    }),
  ]);

  // Holidays match by Lagos calendar date. siteId = null means company-wide; otherwise that site only.
  const holidaysByYmd = new Map();
  holidays.forEach((h) => {
    const k = lagosYmd(h.date);
    if (!holidaysByYmd.has(k)) holidaysByYmd.set(k, []);
    holidaysByYmd.get(k).push(h);
  });
  const recByEmp = new Map();
  records.forEach((r) => {
    if (!recByEmp.has(r.employeeId)) recByEmp.set(r.employeeId, new Map());
    recByEmp.get(r.employeeId).set(r.date.getTime(), r);
  });
  const leavesByEmp = new Map();
  leaves.forEach((l) => {
    if (!leavesByEmp.has(l.employeeId)) leavesByEmp.set(l.employeeId, []);
    leavesByEmp.get(l.employeeId).push(l);
  });

  const ruleCache = new Map();
  const rows = [];
  const details = {};

  for (const emp of employees) {
    const key = `${emp.siteId || ''}|${emp.clientId || ''}`;
    if (!ruleCache.has(key)) ruleCache.set(key, await getRuleForEmployee(emp));
    const rule = ruleCache.get(key);
    const workingSet = new Set((rule?.workingDays || 'MON,TUE,WED,THU,FRI').split(',').map((d) => d.trim().toUpperCase()));
    const hiredMs = emp.dateHired ? lagosDateBoundary(new Date(emp.dateHired)).getTime() : 0;
    const empRecs = recByEmp.get(emp.id) || new Map();
    const empLeaves = leavesByEmp.get(emp.id) || [];

    const s = { workingDays: 0, present: 0, absent: 0, late: 0, overtime: 0, earlyDeparture: 0, noClockOut: 0, halfDays: 0, onLeave: 0, holidays: 0, remote: 0, totalHours: 0 };
    const days = [];

    for (let i = 0; i < dayCount; i += 1) {
      const dayMs = start.getTime() + i * DAY_MS;
      const ymd = `${year}-${pad(month)}-${pad(i + 1)}`;
      const weekday = WEEKDAY[new Date(Date.UTC(year, month - 1, i + 1)).getUTCDay()];
      const working = workingSet.has(weekday);
      const rec = empRecs.get(dayMs);
      const holiday = (holidaysByYmd.get(ymd) || []).find((h) => !h.siteId || h.siteId === emp.siteId)?.name || (rec?.status === 'PUBLIC_HOLIDAY' ? 'Public holiday' : null);
      const onLeave = empLeaves.some((l) => l.startDate.getTime() <= dayMs + DAY_MS - 1 && l.endDate.getTime() >= dayMs) || rec?.status === 'ON_LEAVE';
      const isPast = dayMs < todayMs;
      const isToday = dayMs === todayMs;
      const beforeHire = dayMs < hiredMs;

      const signedIn = !!rec?.checkInAt;
      const manualPresent = !!rec && !rec.checkInAt && PRESENT_LIKE.has(rec.status);
      const day = { date: ymd, weekday, working, kind: 'OFF', status: rec?.status || null, recordId: rec?.id || null, checkInAt: rec?.checkInAt || null, checkOutAt: rec?.checkOutAt || null, hoursWorked: null, workMode: rec?.workMode || null, notes: rec?.notes || null, flags: {}, holiday: holiday || null };

      if (signedIn || manualPresent) {
        s.present += 1;
        day.kind = 'PRESENT';
        if (rec.workMode === 'REMOTE') s.remote += 1;
        if (signedIn) {
          const f = classifyDay({ checkInAt: rec.checkInAt, checkOutAt: rec.checkOutAt, rule });
          day.hoursWorked = f.hoursWorked;
          day.flags = { late: f.late, lateMinutes: f.lateMinutes, earlyDeparture: f.earlyDeparture, earlyMinutes: f.earlyMinutes, overtime: f.overtime, halfDay: f.halfDay };
          if (f.late) s.late += 1;
          if (f.earlyDeparture) s.earlyDeparture += 1;
          if (f.overtime) s.overtime += 1;
          if (f.halfDay) s.halfDays += 1;
          s.totalHours += f.hoursWorked || 0;
          if (!rec.checkOutAt) {
            if (isPast) { s.noClockOut += 1; day.flags.noClockOut = true; } else day.flags.inProgress = true;
          }
        } else {
          day.kind = 'MANUAL';
          day.flags = { manual: true };
        }
      } else if (onLeave) {
        if (working && !beforeHire) s.onLeave += 1;
        day.kind = 'LEAVE';
      } else if (holiday) {
        if (working && !beforeHire) s.holidays += 1;
        day.kind = 'HOLIDAY';
      } else if (working && !beforeHire) {
        if (isPast) { s.absent += 1; day.kind = 'ABSENT'; } else day.kind = isToday ? 'TODAY' : 'UPCOMING';
      }
      if (working && !beforeHire && !holiday && !onLeave && (isPast || signedIn || manualPresent)) s.workingDays += 1;
      days.push(day);
    }

    const name = `${emp.firstName} ${emp.lastName}`;
    s.totalHours = Math.round(s.totalHours * 100) / 100;
    rows.push({
      employeeId: emp.id, name, employeeCode: emp.employeeCode, siteName: emp.site?.name || null, clientName: emp.client?.name || null,
      ...s, sentence: summarySentence(name, s),
    });
    if (withDays) {
      details[emp.id] = {
        days,
        rule: rule ? { name: rule.name, shiftStart: rule.shiftStart, shiftEnd: rule.shiftEnd, gracePeriodMinutes: rule.gracePeriodMinutes, overtimeThresholdHours: rule.overtimeThresholdHours, halfDayHours: rule.halfDayHours, workingDays: rule.workingDays } : null,
      };
    }
  }

  rows.sort((a, b) => a.name.localeCompare(b.name));
  return { rows, details, month, year, asOf: lagosYmd(new Date()) };
}
