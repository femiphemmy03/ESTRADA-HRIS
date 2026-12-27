# ESTRADA HRIS — Update Batch 4: Client salary workspace + Batch 3 corrections

Apply on top of Batches 1-3 (no new npm packages).

## Apply (Windows)
    xcopy ESTRADA-HRIS-UPDATES-B4\backend  estrada-hris\backend  /E /Y /I
    xcopy ESTRADA-HRIS-UPDATES-B4\frontend estrada-hris\frontend /E /Y /I
    cd estrada-hris\backend
    npx prisma migrate deploy
    npx prisma generate

The migration REPLACES the Batch 3 "rates" table (PayrollSheetRates) with per-client Payroll Settings. Any rates saved
by Batch 3 uploads are discarded on purpose: nothing has built-in default rates any more.

## 1. Salary tab = a workspace per client and month (replaces "Salary Structures")
Payroll -> Salary: pick a client and a month. You see ONLY that client's employees (HR roles: only their assigned clients).
* Individual: "Set / Edit salary" per person (basic, housing, transport, other allowances/deductions, PAYE/Pension/NHF toggles).
* Bulk: "Template / Upload payroll sheet" - download a pre-filled template, upload the worked sheet.
* "Calculate in HRIS" - salary structures + attendance + your statutory settings.
* Both routes work for every client. If a month already holds figures from the other route you are asked before they are replaced.
* "Open <month>" creates that client's payroll run for the month; approvals and payments stay in the Payroll Runs tab.

## 2. Payroll sheet upload is extract-only (corrects Batch 3)
* The HRIS does NOT recalculate an uploaded sheet. Rows are matched by Employee Code; figures are taken exactly as uploaded;
  a blank cell = 0. Net Salary is required on every row (it is what gets paid).
* Checks are warnings only: arithmetic that doesn't add up, days worked vs attendance records, PAYE paid with no valid PAYE
  number, pension paid with no RSA PIN. Nothing is changed.
* You must tick "I have previewed this sheet and confirm the figures are correct" before Import; who confirmed and when is recorded.
* The template now has every column of your payroll sheet (selectable), pre-filled with codes, names and attendance days.

## 3. Client Settings tab (new)
Per client: usual route (HRIS-calculated or sheet), PenCom employer code, employer costs (employer pension %, ITF %, NSITF %,
group life %), management fee % with its basis (net / gross / total emolument), VAT %. Blank = not applicable. These drive the
employer costs and the invoice to the client when payroll is calculated in the HRIS.

## 4. PAYE and Pension schedules - built around your real files
* Reads your PAYE csv (tax_payer_number, tax_payable, ...) and the PenCom remittance template (period, employer code, RSA PIN,
  contribution columns, TOTAL AMT.) - the file's own month/year is checked against the one you selected.
* Flags: employees with no PAYE number / RSA PIN anywhere, numbers damaged by Excel (e.g. 2512410000000.00), the same number
  on several rows, number differs from the employee record, amount differs from payroll, payroll employees missing from the schedule.
* Optional: save valid numbers found in the file onto employee records that have none (damaged or shared numbers are never saved).
* "Download pre-filled schedule" produces this month's PAYE csv / PenCom template from payroll (Staff ID is filled with the employee
  code so the file matches cleanly when you upload it back).

## 5. Super Admin = control room
No personal wallet, payslip or withdrawals for the Super Admin. Wallet page shows client wallets and notifications only.
(Admin staff are employees; pay them through an internal client - e.g. "Estrada International" - funded by the Super Admin.)
