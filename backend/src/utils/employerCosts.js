const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const pct = (v) => (typeof v === 'number' && v > 0 ? v : 0);

/**
 * Employer costs and the amount payable to the service provider, from the CLIENT's own settings.
 * Nothing is assumed: any rate the client hasn't filled in counts as 0 (not applicable).
 *   total emolument       = payable gross + employer pension + ITF + NSITF + group life
 *   management fee        = fee % x (net | gross | total emolument), per the client's invoice basis
 *   VAT                   = VAT % x management fee
 *   payable to provider   = total emolument + management fee + VAT
 * Used in HRIS-calculated mode. In sheet mode these figures are read from the uploaded sheet instead.
 */
export function computeEmployerCosts({ payableGross, basic = 0, housing = 0, transport = 0, net = 0, config }) {
  const c = config || {};
  const bht = basic + housing + transport;
  const employerPension = round2((bht * pct(c.erPensionPct)) / 100);
  const itf = round2((payableGross * pct(c.itfPct)) / 100);
  const nsitf = round2((payableGross * pct(c.nsitfPct)) / 100);
  const groupLife = round2((payableGross * pct(c.groupLifePct)) / 100);
  const totalAdditions = round2(employerPension + itf + nsitf + groupLife);
  const totalEmolument = round2(payableGross + totalAdditions);
  const feeBase = c.invoiceBasis === 'NET' ? net : c.invoiceBasis === 'GROSS' ? payableGross : totalEmolument;
  const managementFees = round2((feeBase * pct(c.mgmtFeePct)) / 100);
  const vat = round2((managementFees * pct(c.vatPct)) / 100);
  const payableToProvider = round2(totalEmolument + managementFees + vat);
  return { employerPension, itf, nsitf, groupLife, totalAdditions, totalEmolument, managementFees, vat, payableToProvider, invoiceBasis: c.invoiceBasis || 'EMOLUMENT' };
}
