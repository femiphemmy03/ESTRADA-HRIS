import { norm, toNumber } from './tabular.js';
import { payeProblem, rsaProblem } from './statutoryIds.js';

/**
 * PAYROLL SHEET (extract-only)
 * ----------------------------
 * For clients whose payroll is prepared outside the HRIS (many staff), the uploaded sheet is the source of truth.
 * The HRIS does NOT recalculate anything here. For every row it:
 *   - matches the employee by Employee Code,
 *   - takes the figures exactly as uploaded (a blank cell means 0),
 *   - runs sanity checks that only ever produce warnings (the figures are never changed),
 *   - lets the uploader confirm they previewed the sheet, then stores the figures for payment, summaries and history.
 * Clients with few staff skip all of this and are calculated in the HRIS from their salary structures and settings.
 */

export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

export const COMPONENTS = [
  { key: 'basic', header: 'Basic', label: 'Basic' },
  { key: 'housing', header: 'Housing', label: 'Housing' },
  { key: 'transport', header: 'Transport', label: 'Transport' },
  { key: 'feeding', header: 'Feeding', label: 'Feeding' },
  { key: 'bonus13th', header: '13th Month / Bonus', label: '13th Month / Bonus' },
  { key: 'utility', header: 'Utility', label: 'Utility' },
  { key: 'leave', header: 'Leave', label: 'Leave' },
  { key: 'entertainment', header: 'Entertainment', label: 'Entertainment' },
  { key: 'furniture', header: 'Furniture', label: 'Furniture' },
  { key: 'education', header: 'Education', label: 'Education' },
  { key: 'domestic', header: 'Domestic', label: 'Domestic' },
];

// Every column of the business's own payroll sheet. `group` drives the checklist when building a template.
export const INPUT_COLUMNS = [
  { key: 'employeeCode', header: 'Employee Code', group: 'Identity', locked: true, synonyms: ['employeecode', 'empcode', 'staffid', 'staffno', 'employeeid', 'staffnumber', 'code'] },
  { key: 'employeeName', header: 'Employee Name', group: 'Identity', locked: true, synonyms: ['employeename', 'name', 'fullname', 'staffname'] },
  { key: 'annualGross', header: 'Annual Gross', group: 'Pay', synonyms: ['annualgross', 'annualgrosssalary'] },
  { key: 'monthlyGross', header: 'Gross Salary', group: 'Pay', synonyms: ['grosssalary', 'monthlygross', 'gross', 'monthlygrosssalary'] },
  { key: 'payableGross', header: 'Payable Gross Salary', group: 'Pay', synonyms: ['payablegrosssalary', 'payablegross'] },
  ...COMPONENTS.map((c) => ({
    key: c.key,
    header: c.header,
    group: 'Pay components',
    synonyms: c.key === 'bonus13th' ? ['13thmonthbonus', 'bonus', '13thmonthpay'] : c.key === 'leave' ? ['leave', 'leaveallowance'] : [norm(c.header)],
  })),
  { key: 'daysInMonth', header: 'No of Days', group: 'Attendance', synonyms: ['noofdays', 'daysinmonth', 'requireddays', 'workingdays'] },
  { key: 'daysWorked', header: 'No of days worked', group: 'Attendance', synonyms: ['noofdaysworked', 'daysworked', 'dayspresent'] },
  { key: 'dailyGrossRate', header: 'Daily Gross Rate', group: 'Attendance', synonyms: ['dailygrossrate'] },
  { key: 'eePension', header: 'EE pension', group: 'Deductions', synonyms: ['eepension', 'employeepension', 'employeepensioncontribution'] },
  { key: 'paye', header: 'PAYE', group: 'Deductions', synonyms: ['paye', 'tax', 'incometax'] },
  { key: 'leaveDeduction', header: 'Leave Deduction', group: 'Deductions', synonyms: ['leavededuction'] },
  { key: 'thirteenthDeduction', header: '13th Month Deduction', group: 'Deductions', synonyms: ['13thmonth', '13thmonthdeduction'] },
  { key: 'otherDeductions', header: 'Other Deductions', group: 'Deductions', synonyms: ['otherdeductions', 'otherdeduction'] },
  { key: 'totalDeduction', header: 'Total deduction', group: 'Deductions', synonyms: ['totaldeduction', 'totaldeductions'] },
  { key: 'netSalary', header: 'Net Salary', group: 'Deductions', required: true, synonyms: ['netsalary', 'netpay'] },
  { key: 'employerPension', header: "Employer's pension", group: 'Employer costs', synonyms: ['employerspension', 'employerpension', 'erpension', 'employerspension10ofbht'] },
  { key: 'itf', header: 'ITF', group: 'Employer costs', synonyms: ['itf'] },
  { key: 'nsitf', header: 'NSITF', group: 'Employer costs', synonyms: ['nsitf'] },
  { key: 'groupLife', header: 'Group Life Insurance', group: 'Employer costs', synonyms: ['grouplifeinsurance', 'grouplife'] },
  { key: 'totalAdditions', header: 'Total addition provision', group: 'Employer costs', synonyms: ['totaladditionprovision', 'totaladditions'] },
  { key: 'totalEmolument', header: 'Total Employee Emolument', group: 'Invoice to client', synonyms: ['totalemployeeemolument', 'totalemolument'] },
  { key: 'managementFees', header: 'Management fees', group: 'Invoice to client', synonyms: ['managementfees', 'managementfee'] },
  { key: 'vat', header: 'VAT', group: 'Invoice to client', synonyms: ['vat', 'vat75ofservicecharge'] },
  { key: 'payableToProvider', header: 'Amount payable to service provider', group: 'Invoice to client', synonyms: ['amountpayabletoserviceprovider'] },
];

/** Maps a header row to column keys. Handles legacy sheets that repeat "Leave" / "Gross Salary". */
export function mapHeaders(headerRow) {
  const bySyn = new Map();
  INPUT_COLUMNS.forEach((c) => c.synonyms.forEach((s) => { if (!bySyn.has(s)) bySyn.set(s, c.key); }));
  const map = {};
  const seen = new Set();
  headerRow.forEach((h, idx) => {
    const n = norm(h);
    if (!n) return;
    let key = bySyn.get(n);
    if (key && seen.has(key)) {
      // a second "Leave" column is the deduction; any other repeat (e.g. a second "Gross Salary") is ignored
      key = key === 'leave' ? 'leaveDeduction' : null;
      if (key && seen.has(key)) key = null;
    }
    if (key) {
      map[key] = idx;
      seen.add(key);
    }
  });
  return map;
}

export function parseRow(row, map) {
  const out = {};
  for (const [key, idx] of Object.entries(map)) {
    const raw = row[idx];
    if (key === 'employeeCode' || key === 'employeeName') out[key] = String(raw ?? '').trim();
    else out[key] = toNumber(raw);
  }
  return out;
}

const z = (v) => (v == null || Number.isNaN(v) ? 0 : v);
const TOL = 1; // ₦1 tolerance on arithmetic checks

/**
 * Extracts one employee's row. The figures are taken exactly as uploaded; blank = 0.
 * Returns { errors, warnings, flags, values, payslipData }. Errors skip the row; warnings never change anything.
 * `attendance` = { daysWorked, daysInMonth, hasRecords } from the HRIS attendance records (comparison only).
 */
export function extractSheetRow({ row, employee, attendance = {} }) {
  const errors = [];
  const warnings = [];
  const flags = {};

  if (row.netSalary == null) errors.push('Net Salary is blank — it is the amount that gets paid, so it is required.');

  const comps = {};
  COMPONENTS.forEach((c) => { comps[c.key] = z(row[c.key]); });
  const componentSum = round2(Object.values(comps).reduce((a, b) => a + b, 0));
  const monthlyGross = row.monthlyGross != null ? row.monthlyGross : row.annualGross != null ? round2(row.annualGross / 12) : null;

  // Payable gross: the Payable Gross column; else the sum of components; else Gross Salary.
  const payableGross = row.payableGross != null ? row.payableGross : componentSum > 0 ? componentSum : z(monthlyGross);
  const grossSalary = monthlyGross != null ? monthlyGross : componentSum > 0 ? componentSum : payableGross;

  const eePension = z(row.eePension);
  const paye = z(row.paye);
  const leaveDed = z(row.leaveDeduction);
  const thirteenthDed = z(row.thirteenthDeduction);
  const otherDed = z(row.otherDeductions);
  const partsSum = round2(eePension + paye + leaveDed + thirteenthDed + otherDed);
  const totalDeduction = row.totalDeduction != null ? row.totalDeduction : partsSum;
  const net = z(row.netSalary);

  const negatives = [payableGross, eePension, paye, leaveDed, thirteenthDed, otherDed, net, totalDeduction, ...Object.values(comps)].some((v) => v < 0);
  if (negatives) errors.push('Negative figures found — check the sign of each amount.');
  if (errors.length) return { errors, warnings, flags, values: null, payslipData: null };

  // ---- sanity checks (warnings only; nothing is changed)
  if (net === 0) warnings.push('Net Salary is 0, so nothing will be paid to this employee.');
  if (row.totalDeduction != null && partsSum > 0 && Math.abs(row.totalDeduction - partsSum) > TOL) {
    warnings.push(`Total deduction (${row.totalDeduction.toLocaleString()}) differs from the deductions listed (${partsSum.toLocaleString()}).`);
    flags.arithmetic = true;
  }
  if (Math.abs(payableGross - totalDeduction - net) > TOL) {
    warnings.push(`Net Salary (${net.toLocaleString()}) is not Payable Gross − Total deduction (${round2(payableGross - totalDeduction).toLocaleString()}).`);
    flags.arithmetic = true;
  }
  if (attendance.hasRecords && row.daysWorked != null && Math.abs(row.daysWorked - attendance.daysWorked) >= 0.5) {
    warnings.push(`Sheet says ${row.daysWorked} day(s) worked, attendance records show ${attendance.daysWorked}.`);
    flags.attendance = true;
  }

  // ---- ID checks ("no ID should slip through")
  if (employee) {
    if (paye > 0) {
      const p = payeProblem(employee.payeNumber);
      if (p) { warnings.push(p === 'MISSING' ? 'PAYE is being paid but this employee has no PAYE number on record.' : `PAYE number on record: ${p === 'TRUNCATED' ? 'looks cut short by Excel' : 'unusual format'}.`); flags.payeId = p; }
    }
    if (eePension > 0 || z(row.employerPension) > 0) {
      const p = rsaProblem(employee.pensionRSA);
      if (p) { warnings.push(p === 'MISSING' ? 'Pension is being paid but this employee has no RSA PIN on record.' : 'RSA PIN on record is not in the PEN + 12 digits format.'); flags.rsaId = p; }
    }
  }

  const values = {
    annualGross: row.annualGross != null ? row.annualGross : round2(grossSalary * 12),
    grossSalary,
    payableGross,
    ...comps,
    eePension,
    paye,
    leaveDeduction: leaveDed,
    thirteenthDeduction: thirteenthDed,
    otherDeductions: otherDed,
    totalDeduction,
    netSalary: net,
    daysInMonth: row.daysInMonth ?? null,
    daysWorked: row.daysWorked ?? null,
    dailyGrossRate: row.dailyGrossRate ?? null,
    employerPension: z(row.employerPension),
    itf: z(row.itf),
    nsitf: z(row.nsitf),
    groupLife: z(row.groupLife),
    totalAdditions: z(row.totalAdditions),
    totalEmolument: z(row.totalEmolument),
    managementFees: z(row.managementFees),
    vat: z(row.vat),
    payableToProvider: z(row.payableToProvider),
  };

  const allowances = COMPONENTS.filter((c) => c.key !== 'basic' && comps[c.key] > 0).map((c) => ({ name: c.label, amount: comps[c.key] }));
  const deductions = [
    ...(leaveDed ? [{ name: 'Leave', amount: leaveDed }] : []),
    ...(thirteenthDed ? [{ name: '13th Month', amount: thirteenthDed }] : []),
    ...(otherDed ? [{ name: 'Other Deductions', amount: otherDed }] : []),
  ];
  const factor = values.daysInMonth > 0 && values.daysWorked != null ? Math.min(1, values.daysWorked / values.daysInMonth) : null;

  const payslipData = {
    basicSalary: comps.basic,
    grossAllowances: round2(Math.max(0, payableGross - comps.basic)),
    overtimePay: 0,
    paye,
    pensionEmployee: eePension,
    nhf: 0,
    totalDeductions: totalDeduction,
    netPay: net,
    totalPayable: net,
    daysPresent: values.daysWorked,
    requiredDays: values.daysInMonth ? Math.round(values.daysInMonth) : null,
    prorationFactor: factor == null ? null : Math.round(factor * 10000) / 10000,
    breakdown: {
      source: 'SHEET',
      allowances,
      deductions,
      grossPay: payableGross,
      statutoryApplied: { paye: paye > 0, pension: eePension > 0, nhf: false },
      statutorySettingsUsed: { paye: 'Uploaded sheet', pension: 'Uploaded sheet', nhf: null },
      sheet: values,
    },
  };

  return { errors, warnings, flags, values, payslipData };
}

/** Employer-side / invoice figures of a payslip: from an uploaded sheet, or from the client's settings (HRIS mode). */
export const employerValues = (p) => p.breakdown?.sheet || p.breakdown?.employer || null;

/** Column layout of the full payroll sheet export (mirrors the sheet the business already uses). */
export const FULL_SHEET_COLUMNS = [
  ['Employee Code', (v, e) => e.code],
  ['Employee Name', (v, e) => e.name],
  ['Annual Gross', (v) => v.annualGross],
  ['Gross Salary', (v) => v.grossSalary],
  ['Payable Gross Salary', (v) => v.payableGross],
  ...COMPONENTS.map((c) => [c.header, (v) => v[c.key]]),
  ['EE pension', (v) => v.eePension],
  ['PAYE', (v) => v.paye],
  ['Leave Deduction', (v) => v.leaveDeduction],
  ['13th Month Deduction', (v) => v.thirteenthDeduction],
  ['Other Deductions', (v) => v.otherDeductions],
  ['Total deduction', (v) => v.totalDeduction],
  ['Net Salary', (v) => v.netSalary],
  ['No of Days', (v) => v.daysInMonth],
  ['No of days worked', (v) => v.daysWorked],
  ['Daily Gross Rate', (v) => v.dailyGrossRate],
  ["Employer's pension", (v) => v.employerPension],
  ['ITF', (v) => v.itf],
  ['NSITF', (v) => v.nsitf],
  ['Group Life Insurance', (v) => v.groupLife],
  ['Total addition provision', (v) => v.totalAdditions],
  ['Total Employee Emolument', (v) => v.totalEmolument],
  ['Management fees', (v) => v.managementFees],
  ['VAT', (v) => v.vat],
  ['Amount payable to service provider', (v) => v.payableToProvider],
];

/** Values for the export when a payslip was calculated in the HRIS (not uploaded). */
export function valuesFromPayslip(p) {
  const comps = Object.fromEntries(COMPONENTS.map((c) => [c.key, 0]));
  comps.basic = p.basicSalary;
  (p.breakdown?.allowances || []).forEach((a) => {
    const c = COMPONENTS.find((x) => norm(x.label) === norm(a.name));
    if (c) comps[c.key] += a.amount;
  });
  const payableGross = round2(p.basicSalary + p.grossAllowances);
  const other = (p.breakdown?.deductions || []).reduce((n, d) => n + d.amount, 0);
  const er = p.breakdown?.employer || {};
  return {
    annualGross: round2(payableGross * 12),
    grossSalary: payableGross,
    payableGross,
    ...comps,
    eePension: p.pensionEmployee,
    paye: p.paye,
    leaveDeduction: 0,
    thirteenthDeduction: 0,
    otherDeductions: round2(other),
    totalDeduction: p.totalDeductions,
    netSalary: p.netPay,
    daysInMonth: p.requiredDays ?? null,
    daysWorked: p.daysPresent ?? null,
    dailyGrossRate: null,
    employerPension: er.employerPension ?? null,
    itf: er.itf ?? null,
    nsitf: er.nsitf ?? null,
    groupLife: er.groupLife ?? null,
    totalAdditions: er.totalAdditions ?? null,
    totalEmolument: er.totalEmolument ?? null,
    managementFees: er.managementFees ?? null,
    vat: er.vat ?? null,
    payableToProvider: er.payableToProvider ?? null,
  };
}
