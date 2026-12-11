/**
 * Shared types, math helpers, and HTML payslip builder for the Sales Payroll system.
 * Safe to import from both server and client code.
 */

export interface PayrollSystemEntry {
  system: number;
  leads: number;
  comm_monthly: number;
  comm_last_month: number;
}

export interface PayrollDeductionItem {
  kind: "auto" | "manual";
  label: string;
  amount: number;
  date: string;
  penalty_number?: number;
}

export interface PayrollEntryRecord {
  id: string;
  run_id: string;
  agent_id: string;
  agent_code: string | null;
  agent_name: string;
  agent_email: string | null;
  is_active?: boolean;
  department: string;
  job_title: string;
  basic: number;
  bonus: number;
  expenses: number;
  team_management: number;
  training: number;
  social_insurance: number;
  medical_allowance: number;
  systems_data: PayrollSystemEntry[];
  deductions_snapshot: PayrollDeductionItem[];
  gross_earnings: number;
  total_deductions: number;
  net_salary: number;
  email_sent_at: string | null;
  email_error: string | null;
  sent_net_salary?: number | null;
  sent_deductions_total?: number | null;
  deductions_changed_after_email?: boolean;
}

export interface PayrollRunRecord {
  id: string;
  cycle_start: string;
  cycle_end: string;
  label: string;
  created_at: string;
  locked_at?: string | null;
  locked_by?: string | null;
}

/**
 * Exact formula matching the Sales Payroll sheet:
 *   Gross Earnings   = Basic + Bonus + Expenses + Team Mgmt + Training + sum(Comm Monthly + Comm Last Month)
 *   Total Deductions = Social Insurance + Medical Allowance + sum(Deductions)
 *   Net Salary       = Gross Earnings - Total Deductions
 */
export function calculatePayrollTotals(input: {
  basic: number;
  bonus: number;
  expenses: number;
  team_management: number;
  training: number;
  social_insurance: number;
  medical_allowance: number;
  systems_data: PayrollSystemEntry[];
  deductions_snapshot: PayrollDeductionItem[];
}): {
  commissionsTotal: number;
  deductionsItemsTotal: number;
  grossEarnings: number;
  totalDeductions: number;
  netSalary: number;
} {
  const commissionsTotal = (input.systems_data || []).reduce(
    (sum, s) => sum + (Number(s.comm_monthly) || 0) + (Number(s.comm_last_month) || 0),
    0
  );

  const grossEarnings =
    (Number(input.basic) || 0) +
    (Number(input.bonus) || 0) +
    (Number(input.expenses) || 0) +
    (Number(input.team_management) || 0) +
    (Number(input.training) || 0) +
    commissionsTotal;

  const deductionsItemsTotal = (input.deductions_snapshot || []).reduce(
    (sum, d) => sum + (Number(d.amount) || 0),
    0
  );

  const totalDeductions =
    (Number(input.social_insurance) || 0) +
    (Number(input.medical_allowance) || 0) +
    deductionsItemsTotal;

  const netSalary = grossEarnings - totalDeductions;

  return {
    commissionsTotal: round1(commissionsTotal),
    deductionsItemsTotal: round1(deductionsItemsTotal),
    grossEarnings: round1(grossEarnings),
    totalDeductions: round1(totalDeductions),
    netSalary: round1(netSalary),
  };
}

/** Rounds a number to at most 1 decimal place (avoids floating-point noise like 1832.3999999999999). */
export function round1(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10) / 10;
}

/** Formats a cycle end date (e.g. 2026-12-05) as "December 2026". */
export function formatRunLabel(cycleEnd: string): string {
  const [y, m] = cycleEnd.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1, 1));
  return d.toLocaleDateString("en-US", { year: "numeric", month: "long", timeZone: "UTC" });
}

function escapeHtml(s: string): string {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Builds the exact Shift Point HTML payment receipt email.
 * - Dynamically lists all systems (S1..SN) that have non-zero commissions/leads.
 * - Lists every automatic late penalty individually (including penalty #1 with 0).
 * - Lists every manual deduction with its reason and amount.
 */
export function buildPayslipHtml(entry: PayrollEntryRecord, periodLabel: string): string {
  const systems = [...(entry.systems_data || [])].sort((a, b) => a.system - b.system);
  const deductions = entry.deductions_snapshot || [];

  const basic = Math.floor(Number(entry.basic) || 0);
  const bonus = Math.floor(Number(entry.bonus) || 0);
  const expenses = Math.floor(Number(entry.expenses) || 0);
  const teamManagement = Math.floor(Number(entry.team_management) || 0);
  const training = Math.floor(Number(entry.training) || 0);
  const socialInsurance = Math.floor(Number(entry.social_insurance) || 0);
  const medicalAllowance = Math.floor(Number(entry.medical_allowance) || 0);

  let commFloorSum = 0;
  for (const s of systems) {
    commFloorSum += Math.floor(Number(s.comm_monthly) || 0) + Math.floor(Number(s.comm_last_month) || 0);
  }

  let dedItemsFloorSum = 0;
  for (const d of deductions) {
    dedItemsFloorSum += Math.floor(Number(d.amount) || 0);
  }

  const totalEarnings = basic + bonus + expenses + teamManagement + training + commFloorSum;
  const totalDeductions = socialInsurance + medicalAllowance + dedItemsFloorSum;
  const netSalary = Math.floor(totalEarnings - totalDeductions);

  const createRow = (label: string, value: number, showZero: boolean = false) => {
    if (!showZero && (!value || value === 0)) return "";
    return `
      <li style="padding: 0; margin: 0; display: flex; font-size: 10px; text-align: center; background: #e4e3e3; margin-bottom: 1px;">
        <p style="width: 60%; padding: 7px 4px; background: #d1d1d1; margin: 0; color: #111;">${escapeHtml(label)}</p>
        <span style="width: 40%; padding: 7px 4px; margin: 0; color: #111;">${value}</span>
      </li>`;
  };

  const systemCommRows = systems
    .map(
      (s) =>
        createRow(`Comm. Monthly S${s.system}`, Math.floor(Number(s.comm_monthly) || 0)) +
        createRow(`Comm. LastMonth S${s.system}`, Math.floor(Number(s.comm_last_month) || 0))
    )
    .join("");

  const systemLeadRows = systems
    .map((s) => createRow(`Leads S${s.system}`, Math.floor(Number(s.leads) || 0)))
    .join("");

  const deductionRows = deductions
    .map((d) => {
      const val = Math.floor(Number(d.amount) || 0);
      // Automatic late penalties are ALWAYS shown individually (including #1 with 0)
      if (d.kind === "auto") {
        return createRow(d.label, val, true);
      }
      return createRow(d.label, val, false);
    })
    .join("");

  return `
    <html>
      <body style="font-family: Arial, sans-serif; color: #111;">
        <p>Dear ${escapeHtml(entry.agent_name)},<br><br>We are writing to inform you that your payment receipt is ready. Please find the details below.</p>

        <section style="background: linear-gradient(-80deg, #233351 0%, #4e4aa1 35%, rgba(26,30,49,1) 100%); padding: 20px; width: 520px; max-width: 100%; border-radius: 15px;">
          <div style="background: #fff; overflow: hidden; padding-bottom: 20px;">
            <div style="display: flex; margin-bottom: 20px;">
              <div style="width: 50%; padding-left: 15px; padding-top: 20px;">
                <h4 style="font-size: 22px; color: #450094; margin: 0;">${escapeHtml(entry.agent_name)}</h4>
                <p style="font-size: 13px; color: #222; margin: 5px 0;">${escapeHtml(entry.department || "Marketing")}</p>
                <p style="font-size: 12px; color: #555; margin: 0;">${escapeHtml(entry.agent_email || "")}</p>
              </div>
              <h3 style="width: 50%; color: #fff; font-size: 24px; text-align: center; padding: 30px 0; background: linear-gradient(101deg, #233351 0%, #4e4aa1 35%, rgba(26,30,49,1) 100%); border-radius: 0 0 0 20px; margin: 0;">SHIFT POINT</h3>
            </div>

            <div style="display: flex; padding: 0 10px;">
              <ul style="width: 50%; padding: 0 5px 0 0; list-style: none; margin: 0;">
                <li style="color: #fff; background: #233351; padding: 8px 0; text-align: center; display: flex; font-weight: bold; font-size: 12px;">
                  <span style="width: 60%;">Earnings</span><span style="width: 40%;">Amount</span>
                </li>
                ${createRow("Basic Salary", basic)}
                ${createRow("Bonus", bonus)}
                ${systemCommRows}
                ${createRow("Team Management", teamManagement)}
                ${createRow("Training / Allowances", training)}
                ${createRow("Expenses", expenses)}

                <li style="display: flex; font-size: 11px; margin-top: 5px; font-weight: bold;">
                  <p style="width: 60%; background: #233351; color: #fff; padding: 7px 0; margin: 0; text-align: center;">Gross Earnings</p>
                  <span style="width: 40%; background: #2cff023a; padding: 7px 0; text-align: center; color: #111;">${totalEarnings}</span>
                </li>

                <li style="display: flex; font-size: 13px; margin-top: 15px; font-weight: bold;">
                  <p style="width: 60%; background: #233351; color: #fff; padding: 10px 0; margin: 0; text-align: center; border-radius: 5px 0 0 5px;">Net Salary</p>
                  <span style="width: 40%; background: #00ff0d; padding: 10px 0; text-align: center; border-radius: 0 5px 5px 0; color: #111;">${netSalary}</span>
                </li>
              </ul>

              <ul style="width: 50%; padding: 0 0 0 5px; list-style: none; margin: 0;">
                <li style="color: #fff; background: #233351; padding: 8px 0; text-align: center; font-weight: bold; font-size: 12px;">Performance</li>
                ${systemLeadRows}

                <li style="color: #fff; background: #233351; padding: 8px 0; text-align: center; margin-top: 10px; display: flex; font-weight: bold; font-size: 12px;">
                  <span style="width: 60%;">Deductions</span><span style="width: 40%;">Amount</span>
                </li>
                ${createRow("Medical Allowance", medicalAllowance)}
                ${createRow("Social Insurance", socialInsurance)}
                ${deductionRows}

                <li style="display: flex; font-size: 11px; margin-top: 5px; font-weight: bold;">
                  <p style="width: 60%; background: #f10000; color: #fff; padding: 7px 0; margin: 0; text-align: center;">Total Deduct.</p>
                  <span style="width: 40%; background: #ff00003a; padding: 7px 0; text-align: center; color: #111;">${totalDeductions}</span>
                </li>

                <li style="text-align: center; font-size: 12px; font-weight: bold; padding-top: 20px; color: #111;">
                  ${escapeHtml(periodLabel)}
                </li>
              </ul>
            </div>
          </div>
        </section>
      </body>
    </html>`;
}
