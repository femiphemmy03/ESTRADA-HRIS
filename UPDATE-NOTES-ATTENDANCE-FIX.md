# ESTRADA HRIS — Attendance fix: Lagos time + month-end summary per employee  (v2 — corrected)

v2 fixes the build error "model PublicHoliday cannot be defined because a model with that name already exists".
The PublicHoliday table already existed in your project, so this fix needs NO new table and NO real migration.

## Apply (Windows) — in this order
    xcopy ESTRADA-HRIS-ATTENDANCE-FIX\backend  estrada-hris\backend  /E /Y /I
    xcopy ESTRADA-HRIS-ATTENDANCE-FIX\frontend estrada-hris\frontend /E /Y /I
    cd estrada-hris\backend
    npx prisma migrate deploy      (applies nothing new for this fix — the migration file is now an empty no-op)
    npx prisma generate

Make sure backend\prisma\schema.prisma was REPLACED by the one in this zip (it contains PublicHoliday exactly once).
If you had already copied v1, this v2 overwrites its schema.prisma and its migration.sql with the corrected versions.

## What this fix does
1. Lagos time: every time/date on the Attendance page is forced to Lagos time (the server already judged in Lagos time);
   a "HRIS time (Lagos)" line shows the clock attendance is judged by. Early departure = clock-out before shift end minus the
   rule's grace period.
2. Attendance -> Monthly Summary: one row per employee ("Ada Umendubuisi 19 days present; 1 day absent; 3 days late;
   2 days overtime; 4 days no clock out"). Click a name for the full month with sign-in / clock-out and flags.
   Super Admin / Admin / HR Manager can fix or enter times for a past day (logged). Excel export included.
3. Present = the employee signed in. Late, overtime, early departure and no clock out are counted within present days.
   Absent = a working day with no sign-in, leave or holiday. Today is never counted absent.
4. Holidays tab: uses the existing PublicHoliday table. A holiday applies to all sites, or to one chosen site.
5. HR roles only see attendance for their assigned clients; Team Leads only their team. The Super Admin has no check-in card.

## Check your attendance rules
Overtime starts when hours worked (sign-in to clock-out) reach the "overtime threshold". With a 08:00-17:00 shift (9 h on
the clock) and a threshold of 9, a normal day counts as overtime — set the threshold above the normal day.
