# ESTRADA HRIS — Attendance fix: Lagos time + month-end summary per employee

Apply on top of Batches 1-4 (no new npm packages).

## Apply (Windows)
    xcopy ESTRADA-HRIS-ATTENDANCE-FIX\backend  estrada-hris\backend  /E /Y /I
    xcopy ESTRADA-HRIS-ATTENDANCE-FIX\frontend estrada-hris\frontend /E /Y /I
    cd estrada-hris\backend
    npx prisma migrate deploy
    npx prisma generate

## 1. Lagos time
* The HRIS already decided late / early departure in Lagos time on the server. What could look an hour off was the SCREEN:
  times and dates were shown in the viewer's device time zone. Every time/date on the Attendance page is now forced to Lagos time.
* A "HRIS time (Lagos)" line at the top of the Attendance page shows the clock attendance is judged by, and warns if the
  device is set to another time zone or its clock is off (this never affects what is recorded).
* Early departure now follows the attendance rule you set: clock-out before Shift End minus the rule's Grace Period.
  (Lateness already worked the same way.) Example, shift 08:00-17:00, grace 15: out at 17:00 or 16:59 is fine, 16:44 is early.

## 2. Monthly Summary (Attendance -> Monthly Summary)
One row per employee, e.g.  "Ada Umendubuisi 19 days present; 1 day absent; 3 days late; 2 days overtime; 4 days no clock out".
* Present = the employee signed in. A clock-out, when there is one, gives the hours used for overtime / early departure / half day.
* Late, overtime, early departure, half day and no clock out are counted WITHIN the present days (so they can overlap on one day).
* Absent = a working day (per the attendance rule) with no sign-in, no approved leave and no public holiday. Counted from the
  employee's hire date. Today is never counted absent or "no clock out".
* Click a name -> the sentence, the numbers, and every day of the month with sign-in / clock-out (Lagos), hours and flags.
* Super Admin / Admin / HR Manager can "Fix times" or "Enter times" for any past day; the day is re-judged and the change is
  logged (Payroll Activity / audit trail). Payroll Officer and Team Lead can view; Team Lead sees only their team.
* Export Excel has all the columns plus the sentence.
* New "Holidays" tab: company-wide public holidays that are never counted as absences.
* HR roles only see attendance for their assigned clients (the daily log and summary were not scoped before).
* Super Admin no longer sees the Check In / Out card (the control room does not clock in).

## Things to check in your attendance rules (Administration -> Attendance Rules)
* Overtime starts when hours worked (sign-in to clock-out) REACH the "overtime threshold". If the shift is 08:00-17:00 (9 h on the
  clock) and the threshold is 9, everyone who works the normal day counts as overtime. Set the threshold above the normal day.
* Only employees assigned to a site are counted (they are the only ones who can clock in); the summary tells you how many are not.
* Salary proration (payroll) is unchanged: a signed-in day counts as present there too.
