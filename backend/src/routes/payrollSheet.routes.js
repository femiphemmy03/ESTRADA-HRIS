import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { getScope, inScope } from '../utils/clientScope.js';
import { httpError } from '../utils/httpError.js';
import { logPayroll } from '../utils/activityLog.js';
import { getRuleForEmployee } from '../utils/attendanceRules.js';
import { getDaysPresentBulk } from '../utils/attendanceSummary.js';
import { readTable, buildTable, sendTable, norm } from '../utils/tabular.js';
import { INPUT_COLUMNS, COMPONENTS, FULL_SHEET_COLUMNS, mapHeaders, parseRow, extractSheetRow, employerValues, valuesFromPayslip, round2 } from '../utils/payrollSheet.js';

/**
 * PAYROLL SHEET (extract-only), CLIENT PAYROLL SETTINGS, RUN REPORT.
 *  - Each client is either CALCULATED (payroll worked out in the HRIS) or SHEET (payroll uploaded; the HRIS only
 *    checks the rows and extracts the figures). The mode is part of the client's payroll settings.
 *  - The uploader must confirm they previewed the sheet before it is imported.
 */
const router = Router();
router.use(requireAuth);

const PAYROLL_ROLES = ['SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER', 'PAYROLL_OFFICER'];
const CONFIG_EDITORS = ['SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER'];
const EDITABLE = ['DRAFT', 'REVIEW', 'REJECTED'];
const DEFAULT_TEMPLATE_COLUMNS = ['employeeCode', 'employeeName', 'payableGross', 'daysInMonth', 'daysWorked', 'eePension', 'paye', 'otherDeductions', 'totalDeduction', 'netSalary'];
const DAY_CODES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

async function assertClientAccess(req, clientId) {
  const scope = await getScope(req.user);
  if (!inScope(scope, clientId)) throw httpError(403, 'You are not assigned to this client.');
  return scope;
}

async function loadRun(req, id) {
  const run = await prisma.payrollRun.findUnique({
    where: { id },
    include: { client: { select: { id: true, name: true, payrollConfig: { select: { mode: true } } } } },
  });
  if (!run) throw httpError(404, 'Payroll run not found');
  if (req.user.role !== 'SUPER_ADMIN') {
    const scope = await getScope(req.user);
    if (!run.clientId || !inScope(scope, run.clientId)) throw httpError(403, 'This payroll run belongs to a client you are not assigned to.');
  }
  return run;
}

// ---------------------------------------------------------------- client payroll settings
const pct = z.number().min(0).max(100).nullable().optional();
const configSchema = z.object({
  mode: z.enum(['CALCULATED', 'SHEET']),
  employerCode: z.string().max(40).nullable().optional(),
  erPensionPct: pct, itfPct: pct, nsitfPct: pct, groupLifePct: pct,
  mgmtFeePct: pct, vatPct: pct,
  invoiceBasis: z.enum(['NET', 'GROSS', 'EMOLUMENT']).default('EMOLUMENT'),
});
const CONFIG_FIELDS = ['mode', 'employerCode', 'erPensionPct', 'itfPct', 'nsitfPct', 'groupLifePct', 'mgmtFeePct', 'vatPct', 'invoiceBasis'];
const pickConfig = (c) => Object.fromEntries(CONFIG_FIELDS.map((k) => [k, c?.[k] ?? null]));

router.get('/config', requireRole(...PAYROLL_ROLES), async (req, res, next) => {
  try {
    const scope = await getScope(req.user);
    const clients = await prisma.client.findMany({
      where: { isActive: true, ...(scope.all ? {} : { id: { in: scope.clientIds } }) },
      orderBy: { name: 'asc' },
      include: { payrollConfig: true },
    });
    res.json({
      canEdit: CONFIG_EDITORS.includes(req.user.role),
      clients: clients.map((c) => ({ clientId: c.id, name: c.name, config: c.payrollConfig ? { ...pickConfig(c.payrollConfig) } : null })),
    });
  } catch (err) { next(err); }
});

router.put('/config/:clientId', requireRole(...CONFIG_EDITORS), async (req, res, next) => {
  try {
    await assertClientAccess(req, req.params.clientId);
    const data = configSchema.parse(req.body);
    const client = await prisma.client.findUnique({ where: { id: req.params.clientId }, select: { name: true, payrollConfig: true } });
    if (!client) throw httpError(404, 'Client not found');
    const clean = { ...data, employerCode: data.employerCode?.trim() || null };
    const saved = await prisma.clientPayrollConfig.upsert({
      where: { clientId: req.params.clientId },
      update: { ...clean, updatedById: req.user.id },
      create: { clientId: req.params.clientId, ...clean, updatedById: req.user.id },
    });
    await logPayroll(req, {
      action: 'PAYROLL_CLIENT_CONFIG_UPDATED', clientId: req.params.clientId,
      description: `Payroll settings for ${client.name} updated (mode: ${saved.mode === 'SHEET' ? 'uploaded sheet' : 'calculated in HRIS'}, invoice basis: ${saved.invoiceBasis})`,
      metadata: { before: client.payrollConfig ? pickConfig(client.payrollConfig) : null, after: pickConfig(saved) },
    });
    res.json({ config: pickConfig(saved) });
  } catch (err) { next(err); }
});

// ---------------------------------------------------------------- helpers for template / upload
function workingDaysInMonth(month, year, workingDays) {
  const set = new Set((workingDays || 'MON,TUE,WED,THU,FRI').split(',').map((d) => d.trim().toUpperCase()));
  const last = new Date(year, month, 0).getDate();
  let n = 0;
  for (let d = 1; d <= last; d += 1) if (set.has(DAY_CODES[new Date(year, month - 1, d).getDay()])) n += 1;
  return n;
}

/** Days in month (client's fixed required days, else working days) and the days actually worked per attendance records. */
async function attendanceInfo(employees, run) {
  const bulk = await getDaysPresentBulk(employees.map((e) => e.id), run.month, run.year);
  const ruleCache = new Map();
  const out = new Map();
  for (const emp of employees) {
    const key = `${emp.siteId || ''}|${emp.clientId || ''}`;
    if (!ruleCache.has(key)) ruleCache.set(key, await getRuleForEmployee(emp));
    const rule = ruleCache.get(key);
    const att = bulk.get(emp.id) || { daysPresent: 0, hasRecords: false };
    out.set(emp.id, {
      daysInMonth: rule?.requiredDaysPerMonth || workingDaysInMonth(run.month, run.year, rule?.workingDays),
      daysWorked: att.daysPresent,
      hasRecords: att.hasRecords,
    });
  }
  return out;
}

function assertRunHasClient(run) {
  if (!run.clientId) throw httpError(400, 'Payroll sheets are per client. This is a legacy run with no client.');
}

/** Counts a run's payslips by where they came from: an uploaded sheet, or calculated in the HRIS. */
async function payslipSources(runId) {
  const [total, sheet] = await Promise.all([
    prisma.payslip.count({ where: { payrollRunId: runId } }),
    prisma.payslip.count({ where: { payrollRunId: runId, breakdown: { path: ['source'], equals: 'SHEET' } } }),
  ]);
  return { total, sheet, hris: total - sheet };
}

// ---------------------------------------------------------------- salary workspace (per client, per month)
router.get('/workspace', requireRole(...PAYROLL_ROLES), async (req, res, next) => {
  try {
    const clientId = String(req.query.clientId || '');
    const month = Number(req.query.month);
    const year = Number(req.query.year);
    if (!clientId || !month || !year) throw httpError(400, 'Choose a client, month and year.');
    await assertClientAccess(req, clientId);

    const client = await prisma.client.findUnique({ where: { id: clientId }, select: { id: true, name: true, payrollConfig: { select: { mode: true } } } });
    if (!client) throw httpError(404, 'Client not found');
    const run = await prisma.payrollRun.findFirst({ where: { clientId, month, year } });

    const [employees, payslips, sources] = await Promise.all([
      prisma.employee.findMany({
        where: { clientId, archived: false, employmentStatus: 'ACTIVE' },
        include: { salaryStructure: true, position: { select: { title: true } }, site: { select: { name: true } } },
        orderBy: { employeeCode: 'asc' },
      }),
      run ? prisma.payslip.findMany({ where: { payrollRunId: run.id }, select: { employeeId: true, netPay: true, totalPayable: true, paymentStatus: true, breakdown: true } }) : [],
      run ? payslipSources(run.id) : { total: 0, sheet: 0, hris: 0 },
    ]);
    const slipByEmp = new Map(payslips.map((p) => [p.employeeId, p]));

    const rows = employees.map((e) => {
      const st = e.salaryStructure;
      const allowances = (st?.allowances || []).reduce((n, a) => n + a.amount, 0);
      const deductions = (st?.deductions || []).reduce((n, d) => n + d.amount, 0);
      const slip = slipByEmp.get(e.id);
      return {
        id: e.id, code: e.employeeCode, name: `${e.firstName} ${e.lastName}`, position: e.position?.title || null, site: e.site?.name || null,
        structure: st ? { basicSalary: st.basicSalary, allowances: round2(allowances), deductions: round2(deductions), gross: round2(st.basicSalary + allowances), payeEnabled: st.payeEnabled, pensionEnabled: st.pensionEnabled, nhfEnabled: st.nhfEnabled } : null,
        payslip: slip ? { net: slip.netPay, payable: slip.totalPayable, paymentStatus: slip.paymentStatus, source: slip.breakdown?.source === 'SHEET' ? 'SHEET' : 'HRIS' } : null,
      };
    });

    res.json({
      client: { id: client.id, name: client.name, mode: client.payrollConfig?.mode || 'CALCULATED' },
      run: run ? { id: run.id, month: run.month, year: run.year, status: run.status, sourceFileName: run.sourceFileName, uploadedAt: run.uploadedAt, sources } : null,
      employees: rows,
      summary: {
        employees: rows.length,
        withSalary: rows.filter((r) => r.structure).length,
        withoutSalary: rows.filter((r) => !r.structure).length,
        payslips: rows.filter((r) => r.payslip).length,
        netTotal: round2(rows.reduce((n, r) => n + (r.payslip?.net || 0), 0)),
      },
    });
  } catch (err) { next(err); }
});

// ---------------------------------------------------------------- template
router.get('/runs/:id/template', requireRole(...PAYROLL_ROLES), async (req, res, next) => {
  try {
    const run = await loadRun(req, req.params.id);
    assertRunHasClient(run);
    const requested = String(req.query.columns || '').split(',').map((s) => s.trim()).filter(Boolean);
    const chosen = new Set([...(requested.length ? requested : DEFAULT_TEMPLATE_COLUMNS), 'employeeCode', 'employeeName', 'netSalary']);
    const columns = INPUT_COLUMNS.filter((c) => chosen.has(c.key));
    const format = req.query.format === 'csv' ? 'csv' : 'xlsx';

    const employees = await prisma.employee.findMany({
      where: { clientId: run.clientId, archived: false, employmentStatus: 'ACTIVE' },
      include: { salaryStructure: true },
      orderBy: { employeeCode: 'asc' },
    });
    const att = chosen.has('daysInMonth') || chosen.has('daysWorked') ? await attendanceInfo(employees, run) : new Map();

    const rows = employees.map((emp) => {
      const st = emp.salaryStructure;
      const comp = Object.fromEntries(COMPONENTS.map((c) => [c.key, '']));
      let gross = '';
      if (st) {
        comp.basic = st.basicSalary;
        (st.allowances || []).forEach((a) => {
          const c = COMPONENTS.find((x) => norm(x.label) === norm(a.name));
          if (c) comp[c.key] = (Number(comp[c.key]) || 0) + a.amount;
        });
        gross = round2(st.basicSalary + (st.allowances || []).reduce((n, a) => n + a.amount, 0));
      }
      const a = att.get(emp.id);
      const cells = {
        employeeCode: emp.employeeCode,
        employeeName: `${emp.firstName} ${emp.lastName}`,
        annualGross: gross === '' ? '' : round2(gross * 12),
        monthlyGross: gross,
        ...comp,
        daysInMonth: a?.daysInMonth ?? '',
        daysWorked: a?.daysWorked ?? '',
      };
      return columns.map((c) => (cells[c.key] === undefined ? '' : cells[c.key]));
    });

    const sheets = [{ name: 'Payroll', columns: columns.map((c) => ({ header: c.header, width: c.key === 'employeeName' ? 28 : 16 })), rows }];
    if (format === 'xlsx') {
      sheets.push({
        name: 'Instructions',
        columns: [{ header: 'How to fill this sheet', width: 110 }],
        rows: [
          ['1. One row per employee. Employee Code must match the HRIS exactly — it is how each row is matched to the employee, their attendance and their PAYE / pension details.'],
          ['2. Enter the figures exactly as you want them paid. The HRIS does not recalculate anything from this sheet. A blank cell is read as 0.'],
          ['3. Net Salary is required on every row — it is the amount credited to the employee.'],
          ['4. No of Days and No of days worked are pre-filled from the client attendance rule and attendance records. Change them if your sheet differs; the HRIS will show a warning where they disagree with attendance.'],
          ['5. Before importing you will see a full preview with warnings (arithmetic that does not add up, missing PAYE numbers or RSA PINs, attendance differences) and must tick a box confirming you have checked it.'],
        ],
      });
    }
    const built = await buildTable(sheets, format);
    sendTable(res, built, `payroll-template-${run.client?.name || 'client'}-${run.year}-${String(run.month).padStart(2, '0')}`);
  } catch (err) { next(err); }
});

// ---------------------------------------------------------------- upload (preview | commit)
const uploadSchema = z.object({
  fileName: z.string().default('payroll.xlsx'),
  contentBase64: z.string().min(10),
  mode: z.enum(['preview', 'commit']).default('preview'),
  confirmed: z.boolean().optional(),
  confirmOverwrite: z.boolean().optional(), // acknowledge replacing figures calculated in the HRIS
});

router.post('/runs/:id/upload', requireRole(...PAYROLL_ROLES), async (req, res, next) => {
  try {
    const { fileName, contentBase64, mode, confirmed, confirmOverwrite } = uploadSchema.parse(req.body);
    const run = await loadRun(req, req.params.id);
    assertRunHasClient(run);
    if (!EDITABLE.includes(run.status)) throw httpError(400, `This run is "${run.status}" — a sheet can only be uploaded while the run is still being prepared (Draft, Review or Rejected).`);
    if (mode === 'commit' && confirmed !== true) throw httpError(400, 'Please tick the confirmation that you have previewed the sheet and the figures are correct.');

    const existing = await payslipSources(run.id);
    if (mode === 'commit' && existing.hris > 0 && confirmOverwrite !== true) {
      throw httpError(409, `This run already has ${existing.hris} payslip(s) calculated in the HRIS. Importing the sheet will replace them for the employees in the sheet. Confirm to continue.`, { code: 'OVERWRITE_HRIS', count: existing.hris });
    }

    const sheets = await readTable(contentBase64, fileName);
    const sheet = sheets.find((s) => norm(s.name) === 'payroll') || sheets[0];

    let headerIdx = -1;
    let map = {};
    for (let i = 0; i < Math.min(sheet.rows.length, 15); i += 1) {
      const m = mapHeaders(sheet.rows[i]);
      if (m.employeeCode !== undefined) { headerIdx = i; map = m; break; }
    }
    if (headerIdx < 0) throw httpError(400, 'Could not find an "Employee Code" column. Use the template downloaded from this page.');
    if (map.netSalary === undefined) throw httpError(400, 'Could not find a "Net Salary" column. It is required — it is the amount paid to each employee.');

    const employees = await prisma.employee.findMany({ where: { clientId: run.clientId, archived: false } });
    const byCode = new Map(employees.map((e) => [norm(e.employeeCode), e]));
    const att = await attendanceInfo(employees, run);

    const seen = new Set();
    const results = [];
    for (let i = headerIdx + 1; i < sheet.rows.length; i += 1) {
      const raw = sheet.rows[i];
      if (!raw || raw.every((c) => c === '' || c == null)) continue;
      const row = parseRow(raw, map);
      const code = row.employeeCode;
      const base = { rowNumber: i + 1, code, name: row.employeeName || '' };
      if (!code) { results.push({ ...base, status: 'ERROR', errors: ['Employee Code is blank.'], warnings: [], flags: {} }); continue; }
      const emp = byCode.get(norm(code));
      if (!emp) { results.push({ ...base, status: 'ERROR', errors: ['No employee with this code under this client.'], warnings: [], flags: {} }); continue; }
      const full = `${emp.firstName} ${emp.lastName}`;
      if (seen.has(emp.id)) { results.push({ ...base, name: full, status: 'ERROR', errors: ['Duplicate row for this employee.'], warnings: [], flags: {} }); continue; }
      seen.add(emp.id);

      const out = extractSheetRow({ row, employee: emp, attendance: att.get(emp.id) });
      results.push({
        ...base, employeeId: emp.id, name: full,
        status: out.errors.length ? 'ERROR' : out.warnings.length ? 'WARNING' : 'OK',
        errors: out.errors, warnings: out.warnings, flags: out.flags,
        summary: out.values
          ? { payableGross: out.values.payableGross, eePension: out.values.eePension, paye: out.values.paye, totalDeduction: out.values.totalDeduction, netSalary: out.values.netSalary, daysInMonth: out.values.daysInMonth, daysWorked: out.values.daysWorked, payableToProvider: out.values.payableToProvider }
          : null,
        payslipData: out.payslipData,
      });
    }

    const good = results.filter((r) => r.status !== 'ERROR');
    const missing = employees.filter((e) => e.employmentStatus === 'ACTIVE' && !seen.has(e.id)).map((e) => ({ code: e.employeeCode, name: `${e.firstName} ${e.lastName}` }));
    const sum = (key) => round2(good.reduce((n, r) => n + (r.summary?.[key] || 0), 0));
    const flagCount = (k) => good.filter((r) => r.flags?.[k]).length;
    const summary = {
      rows: results.length, ok: results.filter((r) => r.status === 'OK').length, warnings: results.filter((r) => r.status === 'WARNING').length,
      errors: results.filter((r) => r.status === 'ERROR').length, missingFromSheet: missing.length,
      totals: { payableGross: sum('payableGross'), paye: sum('paye'), eePension: sum('eePension'), netSalary: sum('netSalary'), payableToProvider: sum('payableToProvider') },
      checks: { arithmetic: flagCount('arithmetic'), attendance: flagCount('attendance'), payeId: flagCount('payeId'), rsaId: flagCount('rsaId') },
    };

    if (mode === 'commit') {
      if (good.length === 0) throw httpError(400, 'There are no valid rows to import. Fix the errors and upload again.');
      await prisma.$transaction(async (tx) => {
        for (const r of good) {
          await tx.payslip.upsert({
            where: { payrollRunId_employeeId: { payrollRunId: run.id, employeeId: r.employeeId } },
            update: { ...r.payslipData, paymentApproval: 'PENDING', paymentStatus: 'NOT_PAID', paymentMessage: null },
            create: { payrollRunId: run.id, employeeId: r.employeeId, ...r.payslipData },
          });
        }
        await tx.payrollRun.update({
          where: { id: run.id },
          data: { status: 'REVIEW', sourceFileName: fileName, uploadedAt: new Date(), uploadedById: req.user.id, sheetConfirmedById: req.user.id, sheetConfirmedAt: new Date() },
        });
      }, { timeout: 60000 });
      await logPayroll(req, {
        action: 'PAYROLL_SHEET_UPLOADED', clientId: run.clientId,
        description: `Payroll sheet "${fileName}" imported for ${run.client?.name} (${run.month}/${run.year}) after the uploader confirmed the preview: ${good.length} payslip(s), ${summary.errors} row(s) skipped`,
        metadata: { runId: run.id, fileName, imported: good.length, skipped: summary.errors, totals: summary.totals, checks: summary.checks, confirmedBy: req.user.email },
      });
    }

    res.json({
      mode, committed: mode === 'commit', imported: mode === 'commit' ? good.length : 0, summary, missing, overwrites: existing.hris,
      rows: results.map(({ payslipData, ...rest }) => rest),
    });
  } catch (err) { next(err); }
});

// ---------------------------------------------------------------- summary report
const sumBy = (list, fn) => round2(list.reduce((n, x) => n + (fn(x) || 0), 0));

async function buildSummary(run) {
  const payslips = await prisma.payslip.findMany({
    where: { payrollRunId: run.id },
    include: { employee: { select: { employeeCode: true, firstName: true, lastName: true } } },
  });
  const ev = (p) => employerValues(p);
  const hasEmployer = payslips.some((p) => ev(p) && ev(p).totalEmolument != null);
  const ranked = [...payslips].sort((a, b) => b.netPay - a.netPay);
  const who = (p) => (p ? { name: `${p.employee.firstName} ${p.employee.lastName}`, code: p.employee.employeeCode, amount: p.netPay } : null);
  const paid = payslips.filter((p) => p.paymentStatus === 'SUCCESS');

  const totals = {
    grossPay: sumBy(payslips, (p) => p.basicSalary + p.grossAllowances),
    basic: sumBy(payslips, (p) => p.basicSalary),
    allowances: sumBy(payslips, (p) => p.grossAllowances),
    overtime: sumBy(payslips, (p) => p.overtimePay),
    paye: sumBy(payslips, (p) => p.paye),
    pensionEmployee: sumBy(payslips, (p) => p.pensionEmployee),
    nhf: sumBy(payslips, (p) => p.nhf),
    totalDeductions: sumBy(payslips, (p) => p.totalDeductions),
    net: sumBy(payslips, (p) => p.netPay),
    totalPayable: sumBy(payslips, (p) => p.totalPayable),
  };
  const employer = hasEmployer
    ? {
        pensionEmployer: sumBy(payslips, (p) => ev(p)?.employerPension), itf: sumBy(payslips, (p) => ev(p)?.itf),
        nsitf: sumBy(payslips, (p) => ev(p)?.nsitf), groupLife: sumBy(payslips, (p) => ev(p)?.groupLife),
        totalAdditions: sumBy(payslips, (p) => ev(p)?.totalAdditions), totalEmolument: sumBy(payslips, (p) => ev(p)?.totalEmolument),
        managementFees: sumBy(payslips, (p) => ev(p)?.managementFees), vat: sumBy(payslips, (p) => ev(p)?.vat),
        payableToProvider: sumBy(payslips, (p) => ev(p)?.payableToProvider),
      }
    : null;

  const prevMonth = run.month === 1 ? 12 : run.month - 1;
  const prevYear = run.month === 1 ? run.year - 1 : run.year;
  const prevRun = run.clientId ? await prisma.payrollRun.findFirst({ where: { clientId: run.clientId, month: prevMonth, year: prevYear } }) : null;
  let previous = null;
  if (prevRun) {
    const agg = await prisma.payslip.aggregate({ where: { payrollRunId: prevRun.id }, _sum: { netPay: true }, _count: { _all: true } });
    const prevNet = round2(agg._sum.netPay || 0);
    previous = { month: prevMonth, year: prevYear, headcount: agg._count._all, net: prevNet, netChangePct: prevNet > 0 ? round2(((totals.net - prevNet) / prevNet) * 100) : null };
  }

  const withDays = payslips.filter((p) => p.daysPresent != null);
  return {
    run: { id: run.id, month: run.month, year: run.year, status: run.status, client: run.client || null, sourceFileName: run.sourceFileName, uploadedAt: run.uploadedAt, sheetConfirmedAt: run.sheetConfirmedAt, mode: run.client?.payrollConfig?.mode || 'CALCULATED' },
    headcount: payslips.length,
    totals,
    employer,
    attendance: {
      prorated: payslips.filter((p) => p.prorationFactor != null && p.prorationFactor < 1).length,
      averageDaysPresent: withDays.length ? round2(sumBy(withDays, (p) => p.daysPresent) / withDays.length) : null,
    },
    payments: {
      approved: payslips.filter((p) => p.paymentApproval === 'APPROVED').length,
      paid: paid.length,
      failed: payslips.filter((p) => p.paymentStatus === 'FAILED').length,
      unpaid: payslips.length - paid.length,
      paidTotal: sumBy(paid, (p) => p.totalPayable),
      outstandingTotal: sumBy(payslips.filter((p) => p.paymentStatus !== 'SUCCESS'), (p) => p.totalPayable),
    },
    highlights: { highestNet: who(ranked[0]), lowestNet: who(ranked[ranked.length - 1]), averageNet: payslips.length ? round2(totals.net / payslips.length) : 0 },
    previous,
    _payslips: payslips,
  };
}

router.get('/runs/:id/summary', requireRole(...PAYROLL_ROLES), async (req, res, next) => {
  try {
    const run = await loadRun(req, req.params.id);
    const { _payslips, ...summary } = await buildSummary(run);
    res.json({ summary });
  } catch (err) { next(err); }
});

router.get('/runs/:id/export', requireRole(...PAYROLL_ROLES), async (req, res, next) => {
  try {
    const run = await loadRun(req, req.params.id);
    const format = req.query.format === 'csv' ? 'csv' : 'xlsx';
    const { _payslips, ...summary } = await buildSummary(run);

    const rows = _payslips
      .sort((a, b) => a.employee.employeeCode.localeCompare(b.employee.employeeCode))
      .map((p) => {
        const v = p.breakdown?.sheet || valuesFromPayslip(p);
        const e = { code: p.employee.employeeCode, name: `${p.employee.firstName} ${p.employee.lastName}` };
        return FULL_SHEET_COLUMNS.map(([, get]) => get(v, e) ?? '');
      });
    const sheets = [{ name: 'Payroll', columns: FULL_SHEET_COLUMNS.map(([h]) => ({ header: h, width: 18 })), rows }];

    if (format === 'xlsx') {
      const t = summary.totals;
      const e = summary.employer;
      const lines = [
        ['Client', run.client?.name || ''], ['Period', `${run.month}/${run.year}`], ['Status', run.status], ['Employees', summary.headcount],
        ['Gross pay', t.grossPay], ['PAYE', t.paye], ['Employee pension', t.pensionEmployee], ['Total deductions', t.totalDeductions], ['Net pay', t.net],
        ...(e ? [['Employer pension', e.pensionEmployer], ['ITF', e.itf], ['NSITF', e.nsitf], ['Group life', e.groupLife], ['Total employee emolument', e.totalEmolument], ['Management fees', e.managementFees], ['VAT', e.vat], ['Amount payable to service provider', e.payableToProvider]] : []),
        ['Prorated for attendance', summary.attendance.prorated], ['Paid', summary.payments.paid], ['Not yet paid', summary.payments.unpaid], ['Paid total', summary.payments.paidTotal], ['Outstanding', summary.payments.outstandingTotal],
      ];
      sheets.push({ name: 'Summary', columns: [{ header: 'Item', width: 38 }, { header: 'Value', width: 22 }], rows: lines });
    }
    const built = await buildTable(sheets, format);
    await logPayroll(req, { action: 'PAYROLL_REPORT_EXPORTED', clientId: run.clientId || undefined, description: `Payroll report exported for ${run.client?.name || 'run'} (${run.month}/${run.year})`, metadata: { runId: run.id, format } });
    sendTable(res, built, `payroll-report-${run.client?.name || 'all'}-${run.year}-${String(run.month).padStart(2, '0')}`);
  } catch (err) { next(err); }
});

export default router;
