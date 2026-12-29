import { minutesSinceMidnightLagos } from './timezone.js';

/**
 * ONE DAY'S ATTENDANCE, judged against the attendance rule the Super Admin / Admin has set
 * (shift start, shift end, grace period, minimum / half-day / overtime hours).
 *
 * Everything is read in LAGOS time, never the server's or the viewer's clock:
 *   late            = signed in after shift start + grace
 *   early departure = clocked out before shift end - grace   (only when there is a clock-out)
 *   overtime        = hours worked (clock-in to clock-out) reach the overtime threshold
 *   half day        = hours worked are below the half-day threshold
 *   no clock out    = signed in but never clocked out (the caller decides whether the day is over)
 * "Present" means the person signed in; a clock-out, when there is one, adds the hours used for the rest.
 */
export const parseHHMM = (str) => {
  const [h, m] = String(str || '0:0').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};

const round2 = (n) => Math.round(n * 100) / 100;

export function classifyDay({ checkInAt, checkOutAt, rule }) {
  const out = {
    hasCheckIn: !!checkInAt, hasCheckOut: !!checkOutAt,
    late: false, lateMinutes: 0,
    earlyDeparture: false, earlyMinutes: 0,
    overtime: false, halfDay: false,
    hoursWorked: null,
  };
  if (!checkInAt) return out;

  const checkIn = new Date(checkInAt);
  const checkOut = checkOutAt ? new Date(checkOutAt) : null;
  if (checkOut) out.hoursWorked = round2(Math.max(0, (checkOut - checkIn) / 36e5));
  if (!rule) return out;

  const grace = rule.gracePeriodMinutes ?? 0;
  const start = parseHHMM(rule.shiftStart);
  const inMin = minutesSinceMidnightLagos(checkIn);
  if (inMin > start + grace) { out.late = true; out.lateMinutes = inMin - start; }

  if (checkOut) {
    const end = parseHHMM(rule.shiftEnd);
    const outMin = minutesSinceMidnightLagos(checkOut);
    if (outMin < end - grace) { out.earlyDeparture = true; out.earlyMinutes = end - outMin; }
    if (rule.overtimeThresholdHours != null && out.hoursWorked >= rule.overtimeThresholdHours) out.overtime = true;
    if (rule.halfDayHours != null && out.hoursWorked < rule.halfDayHours) out.halfDay = true;
  }
  return out;
}

/** The single label stored on the day: early departure wins, then overtime, then half day, else late/present. */
export function statusFromFlags(flags) {
  if (flags.earlyDeparture) return 'EARLY_DEPARTURE';
  if (flags.overtime) return 'OVERTIME';
  if (flags.halfDay) return 'HALF_DAY';
  return flags.late ? 'LATE' : 'PRESENT';
}
