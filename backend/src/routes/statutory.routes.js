import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { getScope, inScope } from '../utils/clientScope.js';
import { httpError } from '../utils/httpError.js';
import { logPayroll } from '../utils/activityLog.js';
import { readTable, buildTable, sendTable, norm, toNumber } from '../utils/tabular.js';
import { payeProblem, rsaProblem, isValidPaye, isValidRsa, normalisePaye, normaliseRsa, problemFor, normaliseFor, PROBLEM_TEXT } from '../utils/statutoryIds.js';
import { employerValues } from '../utils/payrollSheet.js';

/**
 * PAYE & PENSION — history, month-on-month reporting, uploaded remittance schedules and exports.
 *  - "Expected" amounts come from the payroll runs (payslips).
 *  - "Remitted" amounts come from the PAYE / Pension schedules the business actually uploads (the sheets used to pay).
 *  - Outstanding = expected - remitted, per month, per client.
 *  - Employees are split into those whose record has a usable PAYE number / RSA PIN and those without.
 * Everything is client-scoped: HR roles only ever see their assigned clients.
 */
const router = Router();
router.use(requireAuth, requireRole('SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER', 'PAYROLL_OFFICER'));

const COUNTED = ['REVIEW', 'PENDING_HR_MANAGER', 'PENDING_SUPER_ADMIN', 'APPROVED', 'PAID'];
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const validFor = (type, value) => problemFor(type, value) === null;

/** null = every client (Super Admin, no filter); otherwise the list of client ids the caller may use. */
async function resolveClients(req, clientId) {
  const scope = await getScope(req.user);
  if (clientId) {
    if (!inScope(scope, clientId)) throw httpError(403, 'You are not assigned to this client.');
    return [clientId];
  }
  return scope.all ? null : scope.clientIds;
}

async function assertClient(req, clientId) {
  const scope = await getScope(req.user);
  if (!inScope(scope, clientId)) throw httpError(403, 'You are not assigned to this client.');
}

const employerPension = (p) => Number(employerValues(p)?.employerPension) || 0;

// ---------------------------------------------------------------- overview / history
router.get('/overview', async (req, res, next) => {
  try {
    const clientIds = await resolveClients(req, req.query.clientId);
    const year = Number(req.query.year) || new Date().getFullYear();
    const clientFilter = clientIds ? { clientId: { in: clientIds } } : {};

    const [payslips, remittances, lineSums, employees] = await Promise.all([
      prisma.payslip.findMany({
        where: { payrollRun: { status: { in: COUNTED }, ...clientFilter } },
        select: {
          paye: true, pensionEmployee: true, netPay: true, totalPayable: true, paymentStatus: true, breakdown: true,
          employee: { select: { payeNumber: true, pensionRSA: true } },
          payrollRun: { select: { month: true, year: true } },
        },
      }),
      prisma.statutoryRemittance.findMany({ where: clientFilter, select: { id: true, type: true, month: true, year: true, totalAmount: true } }),
      prisma.statutoryRemittanceLine.groupBy({ by: ['remittanceId', 'hasValidId'], where: { remittance: clientFilter }, _sum: { amount: true } }),
      prisma.employee.findMany({ where: { archived: false, employmentStatus: 'ACTIVE', ...clientFilter }, select: { payeNumber: true, pensionRSA: true } }),
    ]);

    const blank = (month, y) => ({
      month, year: y, headcount: 0, gross: 0, net: 0, paid: 0,
      paye: { expected: 0, expectedWithId: 0, expectedWithoutId: 0, remitted: 0, remittedWithId: 0, remittedWithoutId: 0 },
      pension: { expectedEmployee: 0, expectedEmployer: 0, expected: 0, expectedWithId: 0, expectedWithoutId: 0, remitted: 0, remittedWithId: 0, remittedWithoutId: 0 },
    });
    const buckets = new Map();
    const get = (m, y) => {
      const k = `${y}-${m}`;
      if (!buckets.has(k)) buckets.set(k, blank(m, y));
      return buckets.get(k);
    };

    for (const p of payslips) {
      const b = get(p.payrollRun.month, p.payrollRun.year);
      b.headcount += 1;
      b.net += p.netPay;
      if (p.paymentStatus === 'SUCCESS') b.paid += p.totalPayable;
      const payeOk = isValidPaye(p.employee.payeNumber);
      const rsaOk = isValidRsa(p.employee.pensionRSA);
      b.paye.expected += p.paye;
      b.paye[payeOk ? 'expectedWithId' : 'expectedWithoutId'] += p.paye;
      const er = employerPension(p);
      b.pension.expectedEmployee += p.pensionEmployee;
      b.pension.expectedEmployer += er;
      b.pension.expected += p.pensionEmployee + er;
      b.pension[rsaOk ? 'expectedWithId' : 'expectedWithoutId'] += p.pensionEmployee + er;
    }
    // true gross (basic + allowances)
    const grossRows = await prisma.payslip.groupBy({
      by: ['payrollRunId'], where: { payrollRun: { status: { in: COUNTED }, ...clientFilter } }, _sum: { basicSalary: true, grossAllowances: true },
    });
    if (grossRows.length) {
      const runs = await prisma.payrollRun.findMany({ where: { id: { in: grossRows.map((g) => g.payrollRunId) } }, select: { id: true, month: true, year: true } });
      const runById = new Map(runs.map((r) => [r.id, r]));
      for (const g of grossRows) {
        const r = runById.get(g.payrollRunId);
        if (r) get(r.month, r.year).gross += (g._sum.basicSalary || 0) + (g._sum.grossAllowances || 0);
      }
    }

    const remById = new Map(remittances.map((r) => [r.id, r]));
    for (const ls of lineSums) {
      const r = remById.get(ls.remittanceId);
      if (!r) continue;
      const bucket = get(r.month, r.year)[r.type === 'PAYE' ? 'paye' : 'pension'];
      const amt = ls._sum.amount || 0;
      bucket.remitted += amt;
      bucket[ls.hasValidId ? 'remittedWithId' : 'remittedWithoutId'] += amt;
    }
    // a remittance with no lines still counts for its total
    const withLines = new Set(lineSums.map((l) => l.remittanceId));
    for (const r of remittances) {
      if (!withLines.has(r.id) && r.totalAmount) get(r.month, r.year)[r.type === 'PAYE' ? 'paye' : 'pension'].remitted += r.totalAmount;
    }

    const finish = (b) => {
      for (const k of ['paye', 'pension']) {
        const o = b[k];
        Object.keys(o).forEach((f) => { o[f] = round2(o[f]); });
        o.outstanding = round2(Math.max(0, o.expected - o.remitted));
        o.overpaid = round2(Math.max(0, o.remitted - o.expected));
      }
      b.gross = round2(b.gross); b.net = round2(b.net); b.paid = round2(b.paid);
      return b;
    };

    const all = [...buckets.values()].map(finish).sort((a, b) => a.year - b.year || a.month - b.month);
    const months = Array.from({ length: 12 }, (_, i) => all.find((b) => b.year === year && b.month === i + 1) || finish(blank(i + 1, year)));

    const sumInto = (list) => {
      const t = blank(0, 0);
      list.forEach((b) => {
        t.headcount += b.headcount; t.gross += b.gross; t.net += b.net; t.paid += b.paid;
        for (const k of ['paye', 'pension']) Object.keys(t[k]).forEach((f) => { t[k][f] += b[k][f] || 0; });
      });
      return finish(t);
    };
    const yearTotals = sumInto(months);
    const inception = sumInto(all);
    // outstanding to date is the sum of each month's shortfall (an overpaid month doesn't offset another month)
    inception.paye.outstanding = round2(all.reduce((n, b) => n + b.paye.outstanding, 0));
    inception.pension.outstanding = round2(all.reduce((n, b) => n + b.pension.outstanding, 0));

    // projection: next month ~ average of the last 3 months that have payroll
    const recent = all.filter((b) => b.headcount > 0).slice(-3);
    let projection = null;
    if (recent.length) {
      const last = recent[recent.length - 1];
      const nm = last.month === 12 ? 1 : last.month + 1;
      const ny = last.month === 12 ? last.year + 1 : last.year;
      projection = {
        month: nm, year: ny, basedOnMonths: recent.length,
        paye: round2(recent.reduce((n, b) => n + b.paye.expected, 0) / recent.length),
        pension: round2(recent.reduce((n, b) => n + b.pension.expected, 0) / recent.length),
      };
    }

    res.json({
      year,
      months,
      totals: { year: yearTotals, inception },
      projection,
      idCoverage: {
        employees: employees.length,
        withPayeNumber: employees.filter((e) => isValidPaye(e.payeNumber)).length,
        withoutPayeNumber: employees.filter((e) => !isValidPaye(e.payeNumber)).length,
        withRsaPin: employees.filter((e) => isValidRsa(e.pensionRSA)).length,
        withoutRsaPin: employees.filter((e) => !isValidRsa(e.pensionRSA)).length,
      },
    });
  } catch (err) { next(err); }
});

// ---------------------------------------------------------------- employee IDs (PAYE number / RSA PIN)
router.get('/employees', async (req, res, next) => {
  try {
    const clientIds = await resolveClients(req, req.query.clientId);
    const type = req.query.type === 'PENSION' ? 'PENSION' : 'PAYE';
    const rows = await prisma.employee.findMany({
      where: { archived: false, employmentStatus: 'ACTIVE', ...(clientIds ? { clientId: { in: clientIds } } : {}) },
      select: { id: true, employeeCode: true, firstName: true, lastName: true, payeNumber: true, pensionRSA: true, pensionAdmin: true, client: { select: { name: true } } },
      orderBy: { employeeCode: 'asc' },
      take: 2000,
    });
    res.json({
      employees: rows.map((e) => ({
        id: e.id, employeeCode: e.employeeCode, name: `${e.firstName} ${e.lastName}`, client: e.client?.name || null,
        payeNumber: e.payeNumber, pensionRSA: e.pensionRSA, pensionAdmin: e.pensionAdmin,
        valid: validFor(type, type === 'PAYE' ? e.payeNumber : e.pensionRSA),
      })),
    });
  } catch (err) { next(err); }
});

router.patch('/employees/:id/ids', async (req, res, next) => {
  try {
    const data = z.object({ payeNumber: z.string().max(40).optional(), pensionRSA: z.string().max(40).optional(), pensionAdmin: z.string().max(80).optional() }).parse(req.body);
    const emp = await prisma.employee.findUnique({ where: { id: req.params.id }, select: { id: true, clientId: true, employeeCode: true, firstName: true, lastName: true, payeNumber: true, pensionRSA: true, pensionAdmin: true } });
    if (!emp) throw httpError(404, 'Employee not found');
    if (emp.clientId) await assertClient(req, emp.clientId);
    else if (req.user.role !== 'SUPER_ADMIN') throw httpError(403, 'This employee is not under any client yet.');

    const clean = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.trim() || null]));
    const updated = await prisma.employee.update({ where: { id: emp.id }, data: clean, select: { payeNumber: true, pensionRSA: true, pensionAdmin: true } });
    await logPayroll(req, {
      action: 'PAYROLL_STATUTORY_IDS_UPDATED', employeeId: emp.id, clientId: emp.clientId || undefined,
      description: `PAYE/pension details updated for ${emp.firstName} ${emp.lastName} (${emp.employeeCode})`,
      metadata: { before: { payeNumber: emp.payeNumber, pensionRSA: emp.pensionRSA, pensionAdmin: emp.pensionAdmin }, after: updated },
    });
    res.json({ employee: updated });
  } catch (err) { next(err); }
});

// ---------------------------------------------------------------- remittance schedules (PAYE / Pension sheets that were paid)
const FIELD_SYNONYMS = {
  code: ['employeecode', 'staffid', 'employeeid', 'staffno', 'staffnumber', 'code', 'empcode', 'empid'],
  name: ['name', 'employeename', 'fullname', 'staffname', 'employee', 'nameofemployee'],
  first: ['firstname'],
  last: ['lastname', 'surname'],
  paye: ['payenumber', 'payeno', 'payeid', 'taxid', 'tin', 'taxidentificationnumber', 'taxpayerid', 'taxpayernumber', 'taxpayerno', 'taxnumber', 'payeref', 'tinno', 'taxidno'],
  rsa: ['rsapin', 'rsa', 'pin', 'pensionpin', 'rsapinnumber', 'rsano', 'pensionnumber'],
  grossIncome: ['grossincome', 'grosspay', 'grosssalary'],
  months: ['noofmonths'],
  // PenCom monthly remittance template
  employerCode: ['employercode'],
  monthName: ['forthemonthof', 'month'],
  yearOfContribution: ['yearofcontribution'],
  normalEE: ['normalcontributionforemployee', 'employeecontribution', 'employeepension', 'eepension', 'eecontribution'],
  normalER: ['normalcontributionforemployer', 'employercontribution', 'employerpension', 'erpension', 'ercontribution'],
  volEE: ['voluntarycontributionbyemployee'],
  volER: ['voluntarycontributionbyemployer'],
  otherContribution: ['othercontribution'],
  pensionTotal: ['totalamtnaira', 'totalamt', 'totalamount', 'totalcontribution', 'totalpension', 'totalremittance'],
  contributionType: ['contributiontypecode', 'contributiontype'],
  pfaCode: ['pfacode', 'pfa'],
};
const AMOUNT_SYNONYMS = {
  PAYE: ['taxpayable', 'payeamount', 'paye', 'taxamount', 'taxdeducted', 'monthlytax', 'incometax', 'amount', 'tax'],
  PENSION: [], // pension amounts come from the PenCom columns (total, or the sum of the contribution columns)
};
const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const cap = (w) => w.replace(/^./, (c) => c.toUpperCase());

function mapScheduleHeaders(row, type) {
  const map = {};
  const amountOrder = AMOUNT_SYNONYMS[type];
  let amountRank = Infinity;
  row.forEach((h, idx) => {
    const n = norm(h);
    if (!n) return;
    for (const [field, syns] of Object.entries(FIELD_SYNONYMS)) {
      if (syns.includes(n) && map[field] === undefined) map[field] = idx;
    }
    const rank = amountOrder.indexOf(n);
    if (rank >= 0 && rank < amountRank) { amountRank = rank; map.amount = idx; }
  });
  return map;
}

const tokens = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

function buildMatcher(employees, type) {
  const idOf = (e) => (type === 'PAYE' ? e.payeNumber : e.pensionRSA);
  const byCode = new Map(employees.map((e) => [norm(e.employeeCode), e]));
  const byId = new Map(employees.filter((e) => idOf(e)).map((e) => [normaliseFor(type, idOf(e)), e]));
  const withTokens = employees.map((e) => ({ e, t: new Set(tokens(`${e.firstName} ${e.lastName}`)) }));
  return ({ code, idInFile, name }) => {
    if (code && byCode.has(norm(code))) return { emp: byCode.get(norm(code)), by: 'Employee code' };
    if (idInFile && byId.has(normaliseFor(type, idInFile))) return { emp: byId.get(normaliseFor(type, idInFile)), by: type === 'PAYE' ? 'PAYE number' : 'RSA PIN' };
    const st = tokens(name);
    if (st.length >= 2) {
      const sset = new Set(st);
      const exact = withTokens.filter((x) => x.t.size === sset.size && [...x.t].every((tk) => sset.has(tk)));
      if (exact.length === 1) return { emp: exact[0].e, by: 'Name' };
      if (exact.length > 1) return { ambiguous: true };
      // partial: the schedule has fewer/more names than the record (e.g. a middle name on one side)
      const loose = withTokens.filter((x) => st.every((tk) => x.t.has(tk)) || [...x.t].every((tk) => sset.has(tk)));
      if (loose.length === 1) return { emp: loose[0].e, by: 'Name (partial)' };
      if (loose.length > 1) return { ambiguous: true };
    }
    return null;
  };
}

async function expectedForMonth(clientId, month, year) {
  const slips = await prisma.payslip.findMany({
    where: { payrollRun: { clientId, month, year, status: { in: COUNTED } } },
    select: { employeeId: true, paye: true, pensionEmployee: true, breakdown: true },
  });
  return new Map(slips.map((p) => [p.employeeId, { paye: p.paye, pension: p.pensionEmployee + employerPension(p) }]));
}

async function analyseSchedule({ type, clientId, month, year, fileName, contentBase64 }) {
  const sheets = await readTable(contentBase64, fileName);
  const sheet = sheets[0];

  // find the header row: needs a name/code column plus an amount (PAYE: tax payable; pension: total or contributions)
  let headerIdx = -1;
  let map = {};
  for (let i = 0; i < Math.min(sheet.rows.length, 20); i += 1) {
    const m = mapScheduleHeaders(sheet.rows[i], type);
    const hasWho = m.code !== undefined || m.name !== undefined || m.first !== undefined || m.rsa !== undefined;
    const hasAmount = type === 'PAYE' ? m.amount !== undefined : m.pensionTotal !== undefined || m.normalEE !== undefined;
    if (hasWho && hasAmount) { headerIdx = i; map = m; break; }
  }
  if (headerIdx < 0) {
    throw httpError(400, type === 'PAYE'
      ? 'Could not recognise this PAYE schedule. It needs a name column and a "tax_payable" (or PAYE / tax amount) column.'
      : 'Could not recognise this pension schedule. It needs the PenCom columns: Name of Employee / RSA PIN and TOTAL AMT. (or the contribution columns).');
  }

  const [employees, config] = await Promise.all([
    prisma.employee.findMany({ where: { clientId }, select: { id: true, employeeCode: true, firstName: true, lastName: true, payeNumber: true, pensionRSA: true } }),
    prisma.clientPayrollConfig.findUnique({ where: { clientId }, select: { employerCode: true } }),
  ]);
  const match = buildMatcher(employees, type);
  const expected = await expectedForMonth(clientId, month, year);

  const lines = [];
  const detected = { month: null, year: null, employerCode: null };
  const idCounts = new Map();
  for (let i = headerIdx + 1; i < sheet.rows.length; i += 1) {
    const r = sheet.rows[i];
    if (!r || r.every((c) => c === '' || c == null)) continue;
    const cell = (k) => (map[k] === undefined ? '' : String(r[map[k]] ?? '').trim());
    const num = (k) => (map[k] === undefined ? null : toNumber(r[map[k]]));
    const name = cell('name') || [cell('first'), cell('last')].filter(Boolean).join(' ');
    const code = cell('code');
    if (/^total/i.test(name) || /^total/i.test(code)) continue;

    let amount;
    let meta = {};
    if (type === 'PAYE') {
      amount = num('amount');
      meta = { grossIncome: num('grossIncome'), months: num('months') };
    } else {
      const parts = ['normalEE', 'normalER', 'volEE', 'volER', 'otherContribution'].map((k) => num(k));
      const summed = parts.reduce((n, v) => n + (v || 0), 0);
      const stated = num('pensionTotal');
      amount = stated != null ? stated : summed;
      meta = { normalEE: parts[0], normalER: parts[1], volEE: parts[2], volER: parts[3], other: parts[4], pfaCode: cell('pfaCode') || null, contributionType: cell('contributionType') || null };
      if (stated != null && summed > 0 && Math.abs(stated - summed) > 1) meta.totalDiffers = true;
      if (!detected.month && cell('monthName')) detected.month = MONTH_NAMES.indexOf(cell('monthName').toLowerCase()) + 1 || toNumber(cell('monthName'));
      if (!detected.year && cell('yearOfContribution')) detected.year = toNumber(cell('yearOfContribution'));
      if (!detected.employerCode && cell('employerCode')) detected.employerCode = cell('employerCode');
    }
    if (!name && !code && !amount && !cell(type === 'PAYE' ? 'paye' : 'rsa')) continue;

    const idInFile = type === 'PAYE' ? cell('paye') : cell('rsa');
    const fileIdNorm = idInFile ? normaliseFor(type, idInFile) : '';
    if (fileIdNorm) idCounts.set(fileIdNorm, (idCounts.get(fileIdNorm) || 0) + 1);

    const hit = match({ code, idInFile, name });
    const line = { rowNumber: i + 1, name: name || code || '(blank)', code, idInFile: fileIdNorm || '', amount: round2(amount || 0), meta };
    if (amount == null) line.note = 'No amount in the file for this row.';

    if (!hit || hit.ambiguous) {
      Object.assign(line, { status: 'UNMATCHED', hasValidId: false, note: hit?.ambiguous ? 'More than one employee has this name — add the employee code.' : 'No employee found under this client.' });
    } else {
      const emp = hit.emp;
      const recordId = type === 'PAYE' ? emp.payeNumber : emp.pensionRSA;
      const recordProblem = problemFor(type, recordId);
      const fileProblem = fileIdNorm ? problemFor(type, fileIdNorm) : 'MISSING';
      Object.assign(line, { employeeId: emp.id, employeeCode: emp.employeeCode, employeeName: `${emp.firstName} ${emp.lastName}`, matchedBy: hit.by });

      if (fileIdNorm && fileProblem === 'TRUNCATED') {
        Object.assign(line, { status: 'ID_INVALID', hasValidId: false, note: `The number in the file (${idInFile}) ${PROBLEM_TEXT[type].TRUNCATED}.` });
      } else if (recordProblem === null) {
        if (fileIdNorm && fileIdNorm !== normaliseFor(type, recordId)) {
          Object.assign(line, { status: 'ID_MISMATCH', hasValidId: false, note: `File has ${fileIdNorm} but the employee record has ${normaliseFor(type, recordId)}.` });
        } else {
          Object.assign(line, { status: 'MATCHED_OK', hasValidId: true, note: null });
        }
      } else if (recordProblem === 'MISSING') {
        const usable = fileIdNorm && fileProblem === null;
        Object.assign(line, {
          status: 'MATCHED_NO_ID', hasValidId: false,
          note: usable ? `The employee record has no ${type === 'PAYE' ? 'PAYE number' : 'RSA PIN'}; the file has ${fileIdNorm} (it can be saved to the record).` : `No ${type === 'PAYE' ? 'PAYE number' : 'RSA PIN'} on the employee record or in the file.`,
        });
        if (usable) line.meta = { ...meta, suggestedId: fileIdNorm };
      } else {
        Object.assign(line, { status: 'ID_INVALID', hasValidId: false, note: `The number on the employee record ${PROBLEM_TEXT[type][recordProblem]}.` });
      }

      const exp = expected.get(emp.id);
      if (exp) {
        const want = type === 'PAYE' ? exp.paye : exp.pension;
        line.expected = round2(want);
        line.amountMismatch = Math.abs(want - line.amount) > 1;
        if (line.amountMismatch) line.note = [line.note, `Schedule ${line.amount.toLocaleString()} vs payroll ${round2(want).toLocaleString()}.`].filter(Boolean).join(' ');
      }
    }
    lines.push(line);
  }
  // the same ID on two different rows
  lines.forEach((l) => {
    if (l.idInFile && idCounts.get(l.idInFile) > 1) {
      l.duplicateId = true;
      l.note = [l.note, 'The same number appears on more than one row.'].filter(Boolean).join(' ');
      if (l.meta?.suggestedId) delete l.meta.suggestedId; // never save an ID that is shared
    }
  });

  const matchedIds = new Set(lines.filter((l) => l.employeeId).map((l) => l.employeeId));
  const empById = new Map(employees.map((e) => [e.id, e]));
  const notRemitted = [...expected.entries()]
    .filter(([id, v]) => !matchedIds.has(id) && (type === 'PAYE' ? v.paye : v.pension) > 0)
    .map(([id, v]) => {
      const e = empById.get(id);
      return { employeeCode: e?.employeeCode, name: e ? `${e.firstName} ${e.lastName}` : '', expected: round2(type === 'PAYE' ? v.paye : v.pension), hasValidId: validFor(type, type === 'PAYE' ? e?.payeNumber : e?.pensionRSA) };
    });

  const count = (st) => lines.filter((l) => l.status === st).length;
  const amountOf = (pred) => round2(lines.filter(pred).reduce((n, l) => n + l.amount, 0));
  const noValid = (l) => ['MATCHED_NO_ID', 'ID_MISMATCH', 'ID_INVALID'].includes(l.status);

  const warnings = [];
  if (type === 'PENSION') {
    if (detected.month && detected.year && (detected.month !== month || detected.year !== year)) {
      warnings.push(`This file is for ${cap(MONTH_NAMES[detected.month - 1])} ${detected.year}, but you selected ${cap(MONTH_NAMES[month - 1])} ${year}.`);
    }
    if (detected.employerCode && config?.employerCode && norm(detected.employerCode) !== norm(config.employerCode)) {
      warnings.push(`The employer code in the file (${detected.employerCode}) differs from the one saved for this client (${config.employerCode}).`);
    }
  }
  const periodMismatch = type === 'PENSION' && !!detected.month && !!detected.year && (detected.month !== month || detected.year !== year);

  return {
    lines,
    notRemitted,
    detected,
    warnings,
    periodMismatch,
    summary: {
      rows: lines.length,
      total: amountOf(() => true),
      withValidId: { count: count('MATCHED_OK'), amount: amountOf((l) => l.status === 'MATCHED_OK') },
      withoutValidId: { count: lines.filter(noValid).length, amount: amountOf(noValid) },
      noIdAnywhere: lines.filter((l) => l.status === 'MATCHED_NO_ID' && !l.meta?.suggestedId).length,
      idsCanBeSaved: lines.filter((l) => l.meta?.suggestedId).length,
      unmatched: { count: count('UNMATCHED'), amount: amountOf((l) => l.status === 'UNMATCHED') },
      amountMismatches: lines.filter((l) => l.amountMismatch).length,
      expectedTotal: round2([...expected.values()].reduce((n, v) => n + (type === 'PAYE' ? v.paye : v.pension), 0)),
      notRemittedCount: notRemitted.length,
      notRemittedAmount: round2(notRemitted.reduce((n, x) => n + x.expected, 0)),
    },
  };
}

const remittanceSchema = z.object({
  type: z.enum(['PAYE', 'PENSION']),
  clientId: z.string().min(1),
  month: z.number().int().min(1).max(12),
  year: z.number().int().min(2000).max(2100),
  fileName: z.string().default('schedule.xlsx'),
  contentBase64: z.string().min(10),
  mode: z.enum(['preview', 'commit']).default('preview'),
  applyIds: z.boolean().optional(), // save numbers found in the file onto employee records that have none
});

router.post('/remittances', async (req, res, next) => {
  try {
    const body = remittanceSchema.parse(req.body);
    await assertClient(req, body.clientId);
    const result = await analyseSchedule(body);

    if (body.mode === 'commit') {
      if (result.lines.length === 0) throw httpError(400, 'No rows found in this schedule.');
      if (result.periodMismatch) throw httpError(400, result.warnings[0] + ' Select the matching month and year, then save again.');

      const rem = await prisma.statutoryRemittance.create({
        data: {
          type: body.type, clientId: body.clientId, month: body.month, year: body.year, fileName: body.fileName, uploadedById: req.user.id,
          totalAmount: result.summary.total, rowCount: result.lines.length, matchedCount: result.lines.filter((l) => l.employeeId).length,
          lines: {
            create: result.lines.map((l) => ({
              employeeId: l.employeeId || null, employeeCode: l.employeeCode || l.code || null, name: l.name, idInFile: l.idInFile || null,
              amount: l.amount, status: l.status, hasValidId: l.hasValidId, note: l.note || null, meta: l.meta && Object.keys(l.meta).length ? l.meta : undefined,
            })),
          },
        },
      });

      let saved = 0;
      if (body.applyIds) {
        for (const l of result.lines.filter((x) => x.meta?.suggestedId && x.employeeId)) {
          await prisma.employee.update({ where: { id: l.employeeId }, data: body.type === 'PAYE' ? { payeNumber: l.meta.suggestedId } : { pensionRSA: l.meta.suggestedId } });
          saved += 1;
        }
      }
      await logPayroll(req, {
        action: `PAYROLL_${body.type}_SCHEDULE_UPLOADED`, clientId: body.clientId,
        description: `${body.type} schedule "${body.fileName}" uploaded for ${body.month}/${body.year}: ${result.lines.length} line(s), total ${result.summary.total.toLocaleString()}${saved ? `; ${saved} ${body.type === 'PAYE' ? 'PAYE number(s)' : 'RSA PIN(s)'} saved to employee records` : ''}`,
        metadata: { remittanceId: rem.id, summary: result.summary, idsSaved: saved },
      });
      return res.status(201).json({ committed: true, remittanceId: rem.id, idsSaved: saved, ...result });
    }
    res.json({ committed: false, ...result });
  } catch (err) { next(err); }
});

router.get('/remittances', async (req, res, next) => {
  try {
    const clientIds = await resolveClients(req, req.query.clientId);
    const where = {
      ...(clientIds ? { clientId: { in: clientIds } } : {}),
      ...(req.query.type ? { type: req.query.type } : {}),
      ...(req.query.year ? { year: Number(req.query.year) } : {}),
    };
    const rows = await prisma.statutoryRemittance.findMany({
      where, orderBy: [{ year: 'desc' }, { month: 'desc' }, { createdAt: 'desc' }], take: 200,
      include: { client: { select: { name: true } } },
    });
    res.json({ remittances: rows });
  } catch (err) { next(err); }
});

router.get('/remittances/:id', async (req, res, next) => {
  try {
    const rem = await prisma.statutoryRemittance.findUnique({ where: { id: req.params.id }, include: { lines: true, client: { select: { name: true } } } });
    if (!rem) throw httpError(404, 'Schedule not found');
    await assertClient(req, rem.clientId);
    res.json({ remittance: rem });
  } catch (err) { next(err); }
});

router.delete('/remittances/:id', async (req, res, next) => {
  try {
    const rem = await prisma.statutoryRemittance.findUnique({ where: { id: req.params.id } });
    if (!rem) throw httpError(404, 'Schedule not found');
    await assertClient(req, rem.clientId);
    await prisma.statutoryRemittance.delete({ where: { id: rem.id } });
    await logPayroll(req, { action: `PAYROLL_${rem.type}_SCHEDULE_DELETED`, clientId: rem.clientId, description: `${rem.type} schedule "${rem.fileName}" (${rem.month}/${rem.year}) deleted`, metadata: { totalAmount: rem.totalAmount } });
    res.status(204).send();
  } catch (err) { next(err); }
});

// ---------------------------------------------------------------- pre-filled schedules in the exact formats used for remittance
const PAYE_SCHEDULE_HEADERS = ['name', 'tax_payer_number', 'nationality', 'designation', 'no_of_months', '1-Basic Salary', '2-Housing', '3-Transport', '4-Furniture', '5-Education', '6-Lunch', '7-Passage', '8-Leave', '9-Bonus', '10-13th Month', '11-Utility', '12-Other Allowances', '13-NHF', '14-NHIS', '15-National Pension Scheme', '16-Life Assurance', 'gross_income', 'tax_payable'];
const PENCOM_HEADERS = ['Employer Code', 'For The Month Of', 'Year Of Contribution', 'Staff ID', 'RSA PIN', 'Name of Employee', 'Normal contribution for employee', 'Normal contribution for employer', 'Voluntary contribution by employee', 'Voluntary contribution by employer', 'Other Contribution', 'TOTAL AMT.(Naira)', 'Contribution Type/Code', 'PFA Code'];
const CONTRIBUTION_TYPES = [
  ['Contribution Type/Code', 'Description', 'Remark'],
  ['MAN', 'Mandatory', 'This is the contribution mandated by law monthly i.e. EE & ER contribution'],
  ['ADD', 'Additional Contribution', 'This will be used for any additional contribution for any month that has been previously paid'],
  ['PEN', 'Penalty', 'This is the penalty levied to employers for late remittances'],
  ['ARR', 'Arrears', 'This is the contributions previously missed by employers'],
  ['ACR', 'Accrued Rights', 'This is the payments made by Federal goverment for retiring employees in Public sector'],
  ['BON', 'State Bonds (Accrued Rights)', 'This is the payments made by State government for retiring employees'],
  ['UPF', 'Pension from Upfront (Housing etc)', 'This is a payment made by some self funding public sectors within the year'],
  ['OFF', 'Off-Cycle', 'This is a payment made by some self funding public sectors within the year'],
  ['13T', 'Pension from 13th Month', 'This is a payment made by employers who pay 13th month salary '],
  ['14T', 'Pensions from 14th Month', 'This is a payment made by employers who pay 14th month salary '],
  ['OTH', 'Others', 'This is an other kind of payment outside what has been stated here, this should be described properly by the employer'],
  ['INC', 'Pension Increases', 'Any kind of pension increases paid to Retirees'],
  ['HOU', 'Housing Allowance or Rent', 'Used by some employers who makes pension contributions from Housing or Rent Allowances'],
  ['PRE', 'Pre-CPS Contributions such as NSITF', 'This is a pre CPS contribution such as the NSITF scheme'],
  ['SHO', 'Shortfalls', 'Any shortfall payments based on rate increments'],
];

router.get('/export-schedule', async (req, res, next) => {
  try {
    const type = req.query.type === 'PENSION' ? 'PENSION' : 'PAYE';
    const clientId = String(req.query.clientId || '');
    const month = Number(req.query.month);
    const year = Number(req.query.year);
    if (!clientId || !month || !year) throw httpError(400, 'Choose a client, month and year.');
    await assertClient(req, clientId);
    const format = req.query.format === 'xlsx' ? 'xlsx' : req.query.format === 'csv' ? 'csv' : type === 'PAYE' ? 'csv' : 'xlsx';

    const [slips, config, client] = await Promise.all([
      prisma.payslip.findMany({
        where: { payrollRun: { clientId, month, year, status: { in: COUNTED } } },
        include: { employee: { select: { employeeCode: true, firstName: true, lastName: true, payeNumber: true, pensionRSA: true, pensionAdmin: true, position: { select: { title: true } } } } },
      }),
      prisma.clientPayrollConfig.findUnique({ where: { clientId }, select: { employerCode: true } }),
      prisma.client.findUnique({ where: { id: clientId }, select: { name: true } }),
    ]);
    if (slips.length === 0) throw httpError(400, 'There is no payroll for this client and month yet (it must be at least in Review).');
    slips.sort((a, b) => a.employee.employeeCode.localeCompare(b.employee.employeeCode));

    let sheets;
    if (type === 'PAYE') {
      const rows = slips.map((p) => {
        const amt = (...names) => (p.breakdown?.allowances || []).filter((a) => names.includes(norm(a.name))).reduce((n, a) => n + a.amount, 0);
        const known = ['housing', 'transport', 'furniture', 'education', 'feeding', 'lunch', 'leave', '13thmonthbonus', '13thmonth', 'utility', 'entertainment', 'domestic'];
        const other = (p.breakdown?.allowances || []).filter((a) => !known.includes(norm(a.name))).reduce((n, a) => n + a.amount, 0);
        return [
          `${p.employee.firstName} ${p.employee.lastName}`, normalisePaye(p.employee.payeNumber), 'Nigerian', p.employee.position?.title || '', 1,
          round2(p.basicSalary), round2(amt('housing')), round2(amt('transport')), round2(amt('furniture')), round2(amt('education')), round2(amt('feeding', 'lunch')), 0,
          round2(amt('leave')), 0, round2(amt('13thmonthbonus', '13thmonth')), round2(amt('utility')), round2(amt('entertainment', 'domestic') + other),
          round2(p.nhf), 0, round2(p.pensionEmployee), 0, round2(p.basicSalary + p.grossAllowances), round2(p.paye),
        ];
      });
      sheets = [{ name: 'PAYE', columns: PAYE_SCHEDULE_HEADERS.map((h) => ({ header: h, width: 18 })), rows }];
    } else {
      const monthName = MONTH_NAMES[month - 1].replace(/^./, (c) => c.toUpperCase());
      const rows = slips.map((p) => {
        const ee = round2(p.pensionEmployee);
        const er = round2(employerPension(p));
        const pfa = /^\d+$/.test(String(p.employee.pensionAdmin || '').trim()) ? Number(p.employee.pensionAdmin) : '';
        return [config?.employerCode || '', monthName, year, p.employee.employeeCode, normaliseRsa(p.employee.pensionRSA), `${p.employee.firstName} ${p.employee.lastName}`, ee, er, '', '', '', round2(ee + er), 'MAN', pfa];
      });
      sheets = [
        { name: 'Schedule Template', columns: PENCOM_HEADERS.map((h) => ({ header: h, width: 22 })), rows },
        { name: 'Contribution Types', columns: [{ header: CONTRIBUTION_TYPES[0][0], width: 22 }, { header: CONTRIBUTION_TYPES[0][1], width: 36 }, { header: CONTRIBUTION_TYPES[0][2], width: 90 }], rows: CONTRIBUTION_TYPES.slice(1) },
      ];
    }
    const built = await buildTable(sheets, format);
    await logPayroll(req, { action: `PAYROLL_${type}_SCHEDULE_EXPORTED`, clientId, description: `${type} schedule generated for ${client?.name} (${month}/${year}, ${slips.length} row(s))`, metadata: { format, rows: slips.length } });
    sendTable(res, built, `${type === 'PAYE' ? 'paye' : 'pension'}-schedule-${client?.name || 'client'}-${year}-${String(month).padStart(2, '0')}`);
  } catch (err) { next(err); }
});

// ---------------------------------------------------------------- exports (Excel or CSV)
router.get('/export', async (req, res, next) => {
  try {
    const report = ['paye', 'pension', 'payroll'].includes(req.query.report) ? req.query.report : null;
    if (!report) throw httpError(400, 'report must be paye, pension or payroll');
    const clientIds = await resolveClients(req, req.query.clientId);
    const year = Number(req.query.year) || new Date().getFullYear();
    const month = req.query.month ? Number(req.query.month) : null;
    const format = req.query.format === 'csv' ? 'csv' : 'xlsx';

    const payslips = await prisma.payslip.findMany({
      where: { payrollRun: { status: { in: COUNTED }, year, ...(month ? { month } : {}), ...(clientIds ? { clientId: { in: clientIds } } : {}) } },
      include: {
        employee: { select: { employeeCode: true, firstName: true, lastName: true, payeNumber: true, pensionRSA: true, pensionAdmin: true } },
        payrollRun: { select: { month: true, year: true, client: { select: { name: true } } } },
      },
      orderBy: [{ payrollRun: { month: 'asc' } }, { employee: { employeeCode: 'asc' } }],
    });

    const base = (p) => [p.payrollRun.client?.name || '', `${String(p.payrollRun.month).padStart(2, '0')}/${p.payrollRun.year}`, p.employee.employeeCode, `${p.employee.firstName} ${p.employee.lastName}`];
    let sheet;
    if (report === 'paye') {
      sheet = {
        name: 'PAYE',
        columns: ['Client', 'Period', 'Employee Code', 'Employee Name', 'PAYE Number', 'PAYE Number Status', 'PAYE Amount'].map((h) => ({ header: h, width: 20 })),
        rows: payslips.map((p) => [...base(p), p.employee.payeNumber || '', isValidPaye(p.employee.payeNumber) ? 'Valid' : p.employee.payeNumber ? 'Check format' : 'Missing', p.paye]),
      };
    } else if (report === 'pension') {
      sheet = {
        name: 'Pension',
        columns: ['Client', 'Period', 'Employee Code', 'Employee Name', 'RSA PIN', 'RSA Status', 'PFA', 'Employee Contribution', 'Employer Contribution', 'Total'].map((h) => ({ header: h, width: 20 })),
        rows: payslips.map((p) => [...base(p), p.employee.pensionRSA || '', isValidRsa(p.employee.pensionRSA) ? 'Valid' : p.employee.pensionRSA ? 'Check format' : 'Missing', p.employee.pensionAdmin || '', p.pensionEmployee, employerPension(p), round2(p.pensionEmployee + employerPension(p))]),
      };
    } else {
      sheet = {
        name: 'Payroll',
        columns: ['Client', 'Period', 'Employee Code', 'Employee Name', 'Basic', 'Allowances', 'Overtime', 'PAYE', 'Employee Pension', 'NHF', 'Total Deductions', 'Net Pay', 'Total Payable', 'Payment Status'].map((h) => ({ header: h, width: 18 })),
        rows: payslips.map((p) => [...base(p), p.basicSalary, p.grossAllowances, p.overtimePay, p.paye, p.pensionEmployee, p.nhf, p.totalDeductions, p.netPay, p.totalPayable, p.paymentStatus]),
      };
    }
    const built = await buildTable([sheet], format);
    await logPayroll(req, { action: `PAYROLL_${report.toUpperCase()}_EXPORTED`, clientId: req.query.clientId || undefined, description: `${report} report exported (${year}${month ? `/${month}` : ''}, ${payslips.length} row(s))`, metadata: { report, year, month, format } });
    sendTable(res, built, `${report}-report-${year}${month ? `-${String(month).padStart(2, '0')}` : ''}`);
  } catch (err) { next(err); }
});

export default router;
