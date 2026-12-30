import { Router } from 'express';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { prisma } from '../lib/prisma.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { distanceInMeters } from '../utils/geo.js';
import { logActivity } from '../utils/activityLog.js';
import { nowInLagos, minutesSinceMidnightLagos, lagosDateBoundary } from '../utils/timezone.js';
import { getRuleForEmployee } from '../utils/attendanceRules.js';
import { classifyDay, statusFromFlags } from '../utils/attendanceDay.js';
import { buildMonthSummary, lagosYmd } from '../utils/attendanceMonth.js';
import { getScope, canAccessEmployee } from '../utils/clientScope.js';
import { httpError } from '../utils/httpError.js';

const router = Router();
router.use(requireAuth);

const WEEKDAY_CODES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

function todayCodeLagos(date = new Date()) {
  const weekdayName = new Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Lagos', weekday: 'short' })
    .format(date)
    .toUpperCase();
  return WEEKDAY_CODES.find((c) => weekdayName.startsWith(c)) || WEEKDAY_CODES[date.getDay()];
}

function parseHHMM(str) {
  const [h, m] = str.split(':').map(Number);
  return h * 60 + m;
}

function isRemoteDay(rule, date) {
  const code = todayCodeLagos(date);
  const remoteDays = (rule.remoteDays || '').split(',').filter(Boolean);
  return remoteDays.includes(code);
}

// Converts a "YYYY-MM-DD" query-string date (as typed/picked in the browser) into the
// correct Lagos-midnight UTC instant — the same reference point attendance rows are
// stored with. Using `new Date(dateString)` directly (UTC midnight) was the bug: it
// silently never matched Lagos-boundary-stored rows, making "today" queries return
// nothing even though the data was there.
function parseLagosDateParam(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return lagosDateBoundary(new Date(Date.UTC(y, m - 1, d, 12))); // noon UTC avoids any DST/edge ambiguity
}

const checkInSchema = z.object({ latitude: z.number(), longitude: z.number() });

router.post('/check-in', async (req, res, next) => {
  try {
    const { latitude, longitude } = checkInSchema.parse(req.body);
    const employee = await prisma.employee.findUnique({ where: { userId: req.user.id }, include: { site: true } });
    if (!employee) return res.status(404).json({ message: 'Employee profile not found' });
    if (!employee.site) return res.status(400).json({ message: 'You are not assigned to a site yet' });

    const rule = await getRuleForEmployee(employee);
    if (!rule) return res.status(400).json({ message: 'No attendance rule configured for your site' });

    const now = new Date();
    const remote = isRemoteDay(rule, now);

    if (!remote) {
      const distance = distanceInMeters(latitude, longitude, employee.site.latitude, employee.site.longitude);
      if (distance > rule.gpsRadiusMeters) {
        return res.status(403).json({
          message: `You are approximately ${Math.round(distance).toLocaleString()}m from ${employee.site.name}. Allowed check-in radius is ${rule.gpsRadiusMeters}m.`,
          distanceMeters: Math.round(distance),
          allowedRadiusMeters: rule.gpsRadiusMeters,
        });
      }
    }

    const today = lagosDateBoundary(now);
    const shiftStartMin = parseHHMM(rule.shiftStart);
    const nowMin = minutesSinceMidnightLagos(now);
    const status = nowMin > shiftStartMin + rule.gracePeriodMinutes ? 'LATE' : 'PRESENT';

    const attendance = await prisma.attendance.upsert({
      where: { employeeId_date: { employeeId: employee.id, date: today } },
      update: { checkInAt: now, checkInLat: latitude, checkInLng: longitude, status, siteId: employee.siteId, workMode: remote ? 'REMOTE' : 'ONSITE' },
      create: {
        employeeId: employee.id,
        siteId: employee.siteId,
        date: today,
        checkInAt: now,
        checkInLat: latitude,
        checkInLng: longitude,
        status,
        workMode: remote ? 'REMOTE' : 'ONSITE',
      },
    });

    res.status(201).json({ attendance });
  } catch (err) { next(err); }
});

router.post('/check-out', async (req, res, next) => {
  try {
    const { latitude, longitude } = checkInSchema.parse(req.body);
    const employee = await prisma.employee.findUnique({ where: { userId: req.user.id }, include: { site: true } });
    if (!employee) return res.status(404).json({ message: 'Employee profile not found' });

    const now = new Date();
    const today = lagosDateBoundary(now);

    const existing = await prisma.attendance.findUnique({ where: { employeeId_date: { employeeId: employee.id, date: today } } });
    if (!existing || !existing.checkInAt) {
      return res.status(400).json({ message: 'You have not checked in today' });
    }

    const rule = await getRuleForEmployee(employee);
    // Late / early departure / overtime / half day are judged against the rule set by the Super Admin or Admin, in Lagos time.
    const flags = classifyDay({ checkInAt: existing.checkInAt, checkOutAt: now, rule });
    const hoursWorked = flags.hoursWorked ?? (now - new Date(existing.checkInAt)) / 36e5;
    const status = rule ? statusFromFlags(flags) : existing.status;

    const attendance = await prisma.attendance.update({
      where: { employeeId_date: { employeeId: employee.id, date: today } },
      data: {
        checkOutAt: now,
        checkOutLat: latitude,
        checkOutLng: longitude,
        hoursWorked: Math.round(hoursWorked * 100) / 100,
        status,
      },
    });

    res.json({ attendance });
  } catch (err) { next(err); }
});

router.get('/me', async (req, res, next) => {
  try {
    const employee = await prisma.employee.findUnique({ where: { userId: req.user.id } });
    if (!employee) return res.json({ attendances: [] }); // e.g. the Super Admin has no employee record and does not clock in
    const { from, to } = req.query;
    const attendances = await prisma.attendance.findMany({
      where: {
        employeeId: employee.id,
        ...(from && to ? { date: { gte: parseLagosDateParam(from), lte: parseLagosDateParam(to) } } : {}),
      },
      orderBy: { date: 'desc' },
    });
    res.json({ attendances });
  } catch (err) { next(err); }
});

// Which employees the caller may see attendance for: Super Admin all, HR roles their assigned clients, Team Lead their team.
async function employeeScopeWhere(req) {
  if (req.user.role === 'SUPER_ADMIN') return {};
  if (req.user.role === 'TEAM_LEAD') return { teamLeadId: req.user.employee?.id ?? '__none__' };
  const scope = await getScope(req.user);
  return { clientId: { in: scope.clientIds } };
}

router.get('/', requireRole('SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER', 'PAYROLL_OFFICER', 'TEAM_LEAD'), async (req, res, next) => {
  try {
    const { employeeId, siteId, from, to } = req.query;
    const scopeWhere = await employeeScopeWhere(req);
    const attendances = await prisma.attendance.findMany({
      where: {
        ...(employeeId ? { employeeId } : {}),
        ...(siteId ? { siteId } : {}),
        ...(from && to ? { date: { gte: parseLagosDateParam(from), lte: parseLagosDateParam(to) } } : {}),
        employee: scopeWhere,
      },
      include: { employee: { select: { firstName: true, lastName: true, employeeCode: true } }, site: true },
      orderBy: { date: 'desc' },
    });
    res.json({ attendances });
  } catch (err) { next(err); }
});

const manualSchema = z.object({
  employeeId: z.string(),
  date: z.string(),
  status: z.enum(['PRESENT', 'LATE', 'EARLY_DEPARTURE', 'HALF_DAY', 'ABSENT', 'WEEKEND', 'PUBLIC_HOLIDAY', 'ON_LEAVE', 'MISSING_CHECKOUT', 'OVERTIME']),
  notes: z.string().optional(),
});

router.post('/manual', requireRole('SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER'), async (req, res, next) => {
  try {
    const data = manualSchema.parse(req.body);
    const date = parseLagosDateParam(data.date);
    const attendance = await prisma.attendance.upsert({
      where: { employeeId_date: { employeeId: data.employeeId, date } },
      update: { status: data.status, notes: data.notes },
      create: { employeeId: data.employeeId, date, status: data.status, notes: data.notes },
    });
    await logActivity({ employeeId: data.employeeId, actorUserId: req.user.id, action: 'ATTENDANCE_MANUAL_EDIT', description: `Attendance manually set to ${data.status}` });
    res.json({ attendance });
  } catch (err) { next(err); }
});

// ---------------------------------------------------------
// Month-end summary per employee (Super Admin / Admin / HR / Payroll / Team Lead — each within their own scope)
// ---------------------------------------------------------
const SUMMARY_ROLES = ['SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER', 'PAYROLL_OFFICER', 'TEAM_LEAD'];
const EDIT_ROLES = ['SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER'];

const reportQuerySchema = z.object({
  month: z.coerce.number().min(1).max(12),
  year: z.coerce.number().min(2020),
  siteId: z.string().optional(),
});

const EMP_SELECT = { id: true, firstName: true, lastName: true, employeeCode: true, siteId: true, clientId: true, dateHired: true, site: { select: { name: true } }, client: { select: { name: true } } };

async function summaryEmployees(req, { siteId, employeeId } = {}) {
  const scopeWhere = await employeeScopeWhere(req);
  const base = { archived: false, employmentStatus: 'ACTIVE', ...scopeWhere, ...(employeeId ? { id: employeeId } : {}) };
  // Only people assigned to a site can clock in, so only they can be counted present or absent.
  const [employees, noSite] = await Promise.all([
    prisma.employee.findMany({ where: { ...base, siteId: siteId || { not: null } }, select: EMP_SELECT }),
    employeeId ? 0 : prisma.employee.count({ where: { ...base, siteId: null } }),
  ]);
  return { employees, noSite };
}

router.get('/monthly-report', requireRole(...SUMMARY_ROLES), async (req, res, next) => {
  try {
    const { month, year, siteId } = reportQuerySchema.parse(req.query);
    const { employees, noSite } = await summaryEmployees(req, { siteId });
    const { rows, asOf } = await buildMonthSummary({ month, year, employees });
    res.json({ report: rows, month, year, asOf, excludedNoSite: noSite });
  } catch (err) { next(err); }
});

router.get('/monthly-report/export', requireRole('SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER', 'PAYROLL_OFFICER'), async (req, res, next) => {
  try {
    const { month, year, siteId } = reportQuerySchema.parse(req.query);
    const { employees } = await summaryEmployees(req, { siteId });
    const { rows } = await buildMonthSummary({ month, year, employees });

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(`Attendance ${month}-${year}`);
    sheet.columns = [
      { header: 'Employee Code', key: 'employeeCode', width: 16 },
      { header: 'Name', key: 'name', width: 26 },
      { header: 'Client', key: 'clientName', width: 22 },
      { header: 'Site', key: 'siteName', width: 22 },
      { header: 'Working Days', key: 'workingDays', width: 13 },
      { header: 'Days Present', key: 'present', width: 13 },
      { header: 'Days Absent', key: 'absent', width: 12 },
      { header: 'Days Late', key: 'late', width: 11 },
      { header: 'Days Overtime', key: 'overtime', width: 14 },
      { header: 'Early Departures', key: 'earlyDeparture', width: 16 },
      { header: 'No Clock Out', key: 'noClockOut', width: 13 },
      { header: 'Half Days', key: 'halfDays', width: 10 },
      { header: 'On Leave', key: 'onLeave', width: 10 },
      { header: 'Public Holidays', key: 'holidays', width: 15 },
      { header: 'Remote Days', key: 'remote', width: 12 },
      { header: 'Total Hours', key: 'totalHours', width: 12 },
      { header: 'Summary', key: 'sentence', width: 90 },
    ];
    sheet.getRow(1).font = { bold: true };
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    rows.forEach((r) => sheet.addRow(r));

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=attendance-summary-${month}-${year}.xlsx`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) { next(err); }
});

// One employee, one month: the summary line + every day with times (Lagos), flags and what applied.
router.get('/monthly-report/:employeeId', requireRole(...SUMMARY_ROLES), async (req, res, next) => {
  try {
    const { month, year } = reportQuerySchema.parse(req.query);
    const { employees } = await summaryEmployees(req, { employeeId: req.params.employeeId });
    if (!employees.length) throw httpError(404, 'Employee not found, not active, not assigned to a site, or not in your scope.');
    const { rows, details } = await buildMonthSummary({ month, year, employees, withDays: true });
    res.json({ summary: rows[0], ...details[employees[0].id], month, year });
  } catch (err) { next(err); }
});

// ---------------------------------------------------------
// Correct a day's sign-in / clock-out time (Super Admin, Admin, HR Manager)
// ---------------------------------------------------------
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24-hour, Lagos time)');
const dayFixSchema = z.object({
  employeeId: z.string(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  checkIn: hhmm.nullable().optional(),
  checkOut: hhmm.nullable().optional(),
  notes: z.string().max(300).optional(),
});

router.patch('/day', requireRole(...EDIT_ROLES), async (req, res, next) => {
  try {
    const data = dayFixSchema.parse(req.body);
    const employee = await prisma.employee.findUnique({ where: { id: data.employeeId }, include: { site: true } });
    if (!employee) throw httpError(404, 'Employee not found');
    if (!(await canAccessEmployee(req.user, employee))) throw httpError(403, 'You do not have access to this employee.');
    if (data.date > lagosYmd(new Date())) throw httpError(400, 'You cannot record attendance for a future date.');

    const date = parseLagosDateParam(data.date);
    const existing = await prisma.attendance.findUnique({ where: { employeeId_date: { employeeId: employee.id, date } } });
    const at = (t) => new Date(`${data.date}T${t}:00+01:00`); // Lagos wall-clock time -> the correct instant

    const checkInAt = data.checkIn === undefined ? existing?.checkInAt ?? null : data.checkIn ? at(data.checkIn) : null;
    const checkOutAt = data.checkOut === undefined ? existing?.checkOutAt ?? null : data.checkOut ? at(data.checkOut) : null;
    if (!checkInAt) throw httpError(400, 'A sign-in time is required.');
    if (checkOutAt && checkOutAt <= checkInAt) throw httpError(400, 'The clock-out time must be after the sign-in time.');

    const rule = await getRuleForEmployee(employee);
    const flags = classifyDay({ checkInAt, checkOutAt, rule });
    const status = rule ? statusFromFlags(flags) : 'PRESENT';

    const record = await prisma.attendance.upsert({
      where: { employeeId_date: { employeeId: employee.id, date } },
      update: { checkInAt, checkOutAt, hoursWorked: flags.hoursWorked, status, ...(data.notes ? { notes: data.notes } : {}) },
      create: { employeeId: employee.id, siteId: employee.siteId, date, checkInAt, checkOutAt, hoursWorked: flags.hoursWorked, status, workMode: 'ONSITE', notes: data.notes || 'Entered by HR' },
    });
    await logActivity({
      employeeId: employee.id, actorUserId: req.user.id, action: 'ATTENDANCE_TIME_CORRECTED', module: 'ATTENDANCE', clientId: employee.clientId || undefined,
      description: `Attendance for ${data.date} corrected: sign-in ${data.checkIn ?? (existing?.checkInAt ? 'unchanged' : '—')}, clock-out ${data.checkOut ?? (existing?.checkOutAt ? 'unchanged' : '—')} (Lagos time)`,
      metadata: { before: existing ? { checkInAt: existing.checkInAt, checkOutAt: existing.checkOutAt, status: existing.status } : null, after: { checkInAt, checkOutAt, status }, notes: data.notes },
    });
    res.json({ attendance: record, flags });
  } catch (err) { next(err); }
});

// ---------------------------------------------------------
// Public holidays — never counted as absences
// ---------------------------------------------------------
router.get('/holidays', requireRole(...SUMMARY_ROLES), async (req, res, next) => {
  try {
    const year = Number(req.query.year) || Number(lagosYmd(new Date()).slice(0, 4));
    const start = parseLagosDateParam(`${year}-01-01`);
    const end = parseLagosDateParam(`${year + 1}-01-01`);
    const rows = await prisma.publicHoliday.findMany({
      where: { date: { gte: new Date(start.getTime() - 86_400_000), lt: new Date(end.getTime() + 86_400_000) } },
      orderBy: { date: 'asc' },
    });
    res.json({ holidays: rows.map((h) => ({ id: h.id, name: h.name, date: lagosYmd(h.date), siteId: h.siteId || null })).filter((h) => h.date.startsWith(String(year))) });
  } catch (err) { next(err); }
});

// siteId empty = company-wide; otherwise the holiday applies to that site only.
router.post('/holidays', requireRole(...EDIT_ROLES), async (req, res, next) => {
  try {
    const { date, name, siteId } = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), name: z.string().min(1).max(100), siteId: z.string().optional().nullable() }).parse(req.body);
    const day = parseLagosDateParam(date);
    const site = siteId || null;
    const sameDay = await prisma.publicHoliday.findMany({ where: { siteId: site, date: { gte: new Date(day.getTime() - 86_400_000), lt: new Date(day.getTime() + 2 * 86_400_000) } } });
    const existing = sameDay.find((h) => lagosYmd(h.date) === date);
    const holiday = existing
      ? await prisma.publicHoliday.update({ where: { id: existing.id }, data: { name } })
      : await prisma.publicHoliday.create({ data: { date: day, name, siteId: site } });
    await logActivity({ actorUserId: req.user.id, action: 'ATTENDANCE_HOLIDAY_SET', module: 'ATTENDANCE', description: `Public holiday "${name}" set for ${date}${site ? ' (one site)' : ' (all sites)'}` });
    res.status(201).json({ holiday: { id: holiday.id, name: holiday.name, date, siteId: site } });
  } catch (err) { next(err); }
});

router.delete('/holidays/:id', requireRole(...EDIT_ROLES), async (req, res, next) => {
  try {
    const h = await prisma.publicHoliday.findUnique({ where: { id: req.params.id } });
    if (!h) throw httpError(404, 'Holiday not found');
    await prisma.publicHoliday.delete({ where: { id: h.id } });
    await logActivity({ actorUserId: req.user.id, action: 'ATTENDANCE_HOLIDAY_REMOVED', module: 'ATTENDANCE', description: `Public holiday "${h.name}" (${lagosYmd(h.date)}) removed` });
    res.status(204).send();
  } catch (err) { next(err); }
});

// ---------------------------------------------------------
// Time check — shows the clock the HRIS judges attendance by (Lagos), so a mismatch is obvious at a glance
// ---------------------------------------------------------
router.get('/time-check', (req, res) => {
  const now = new Date();
  const lagosNow = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(now);
  res.json({ serverUtc: now.toISOString(), lagosNow, timeZone: 'Africa/Lagos', utcOffset: '+01:00' });
});

export default router;
