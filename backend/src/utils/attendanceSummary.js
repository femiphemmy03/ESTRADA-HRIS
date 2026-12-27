import { prisma } from '../lib/prisma.js';

/**
 * DAYS PRESENT FOR PAYROLL
 * ------------------------
 * Counted per attendance row in the payroll month:
 *   PRESENT, LATE, OVERTIME, EARLY_DEPARTURE, MISSING_CHECKOUT  -> 1 day (they showed up)
 *   HALF_DAY                                                    -> 0.5 day
 *   ON_LEAVE                                                    -> 1 day if the approved leave is paid
 *                                                                  (or no matching request is found), else 0
 *   PUBLIC_HOLIDAY                                              -> 1 day (nobody loses pay for a holiday)
 *   ABSENT, WEEKEND                                             -> 0
 */
const FULL_DAY = new Set(['PRESENT', 'LATE', 'OVERTIME', 'EARLY_DEPARTURE', 'MISSING_CHECKOUT', 'PUBLIC_HOLIDAY']);

function monthRangeLagos(month, year) {
  const mm = String(month).padStart(2, '0');
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear = month === 12 ? year + 1 : year;
  return {
    start: new Date(`${year}-${mm}-01T00:00:00+01:00`),
    end: new Date(`${nextYear}-${String(nextMonth).padStart(2, '0')}-01T00:00:00+01:00`),
  };
}

function countDays(rows, leaveRequests) {
  let days = 0;
  const counts = {};
  for (const r of rows) {
    counts[r.status] = (counts[r.status] || 0) + 1;
    if (FULL_DAY.has(r.status)) days += 1;
    else if (r.status === 'HALF_DAY') days += 0.5;
    else if (r.status === 'ON_LEAVE') {
      const t = r.date.getTime();
      const covering = leaveRequests.find((l) => l.startDate.getTime() <= t + 86_399_999 && l.endDate.getTime() >= t);
      days += !covering || covering.leaveType.isPaid ? 1 : 0;
    }
  }
  return { daysPresent: days, counts };
}

export async function getDaysPresent(employeeId, month, year) {
  const map = await getDaysPresentBulk([employeeId], month, year);
  return map.get(employeeId) || { daysPresent: 0, counts: {}, hasRecords: false };
}

/** Same counting for many employees with two queries in total. Returns Map(employeeId -> { daysPresent, counts, hasRecords }). */
export async function getDaysPresentBulk(employeeIds, month, year) {
  const result = new Map();
  if (!employeeIds.length) return result;
  const { start, end } = monthRangeLagos(month, year);
  const rows = await prisma.attendance.findMany({
    where: { employeeId: { in: employeeIds }, date: { gte: start, lt: end } },
    select: { employeeId: true, date: true, status: true },
  });
  const byEmp = new Map();
  rows.forEach((r) => { if (!byEmp.has(r.employeeId)) byEmp.set(r.employeeId, []); byEmp.get(r.employeeId).push(r); });

  const withLeave = [...byEmp.entries()].filter(([, list]) => list.some((r) => r.status === 'ON_LEAVE')).map(([id]) => id);
  const leaves = withLeave.length
    ? await prisma.leaveRequest.findMany({
        where: { employeeId: { in: withLeave }, status: 'APPROVED', startDate: { lt: end }, endDate: { gte: start } },
        include: { leaveType: { select: { isPaid: true } } },
      })
    : [];

  for (const id of employeeIds) {
    const list = byEmp.get(id) || [];
    const { daysPresent, counts } = countDays(list, leaves.filter((l) => l.employeeId === id));
    result.set(id, { daysPresent, counts, hasRecords: list.length > 0 });
  }
  return result;
}

/** Returns { requiredDays, daysPresent, factor, counts } or null when this employee's rule has no proration. */
export async function getProration(employee, rule, month, year) {
  if (!rule?.prorateSalary || !rule.requiredDaysPerMonth) return null;
  const { daysPresent, counts } = await getDaysPresent(employee.id, month, year);
  const requiredDays = rule.requiredDaysPerMonth;
  const factor = Math.min(1, Math.max(0, daysPresent / requiredDays));
  return { requiredDays, daysPresent, factor: Math.round(factor * 10000) / 10000, counts };
}
