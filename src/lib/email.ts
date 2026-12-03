import nodemailer from "nodemailer";

/**
 * Sends the "late expenses" warning email to an agent through Gmail SMTP.
 *
 * Required env vars:
 *   SMTP_USER       - the Gmail address used to send
 *   SMTP_PASS       - a Google "App Password" (NOT the normal account password)
 * Optional:
 *   SMTP_HOST       - defaults to smtp.gmail.com
 *   SMTP_PORT       - defaults to 465
 *   SMTP_FROM_NAME  - display name, defaults to "Shift Point"
 */

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export async function sendLateExpenseEmail(params: {
  to: string;
  agentName: string;
  expenseDate: string;
  penaltyNumber: number;
  amount: number;
}): Promise<void> {
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!user || !pass) {
    throw new Error("SMTP_USER / SMTP_PASS are not configured.");
  }

  const port = Number(process.env.SMTP_PORT) || 465;
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || "smtp.gmail.com",
    port,
    secure: port === 465,
    auth: { user, pass },
  });

  const { to, agentName, expenseDate, penaltyNumber, amount } = params;
  const amountText = amount.toLocaleString("en-US");

  const lines = [
    `تحية طيبة ${agentName}`,
    "",
    "نود تنبيهكم إلى أنه لم يتم تسجيل مصاريف اليوم في الموعد المحدد الساعة 3",
    `هذا هو التأخير رقم ${penaltyNumber} وقيمة الخصم المترتب عليه ${amountText} جنيه ويتم تطبيقه تلقائيا`,
    "",
    "نأمل منكم الالتزام لضمان سير العمل بانتظام",
    "شكرا لتعاونكم",
    "",
    `(تاريخ المصاريف المتأخرة: ${expenseDate})`,
  ];

  const html = `
<div dir="rtl" style="font-family: Tahoma, Arial, sans-serif; font-size: 15px; line-height: 1.9; color: #1f2937; text-align: right;">
  <p>تحية طيبة <strong>${escapeHtml(agentName)}</strong></p>
  <p>نود تنبيهكم إلى أنه لم يتم تسجيل مصاريف اليوم في الموعد المحدد الساعة 3</p>
  <p>هذا هو التأخير رقم <strong>${penaltyNumber}</strong> وقيمة الخصم المترتب عليه <strong>${amountText}</strong> جنيه ويتم تطبيقه تلقائيا</p>
  <p>نأمل منكم الالتزام لضمان سير العمل بانتظام</p>
  <p>شكرا لتعاونكم</p>
  <p style="color:#6b7280; font-size: 12px;">تاريخ المصاريف المتأخرة: ${escapeHtml(expenseDate)}</p>
</div>`;

  await transporter.sendMail({
    from: `"${process.env.SMTP_FROM_NAME || "Shift Point"}" <${user}>`,
    to,
    subject: `تنبيه تأخير تسجيل المصاريف - يوم ${expenseDate}`,
    text: lines.join("\n"),
    html,
  });
}

/**
 * Sends a Shift Point Payment Receipt (Payslip) email to an agent.
 */
export async function sendPayrollReceiptEmail(params: {
  to: string;
  cc?: string;
  subject?: string;
  html: string;
}): Promise<void> {
  const user = process.env.SMTP_USER;
  const pass = (process.env.SMTP_PASS || "").replace(/\s+/g, "");
  if (!user || !pass) {
    throw new Error("SMTP_USER / SMTP_PASS are not configured.");
  }

  const port = Number(process.env.SMTP_PORT) || 465;
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || "smtp.gmail.com",
    port,
    secure: port === 465,
    auth: { user, pass },
  });

  const cleanTo = params.to.replace(/\s+/g, "").trim();
  const cleanCc = (params.cc || "").replace(/\s+/g, "").trim();

  await transporter.sendMail({
    from: `"${process.env.SMTP_FROM_NAME || "Shift Point"}" <${user}>`,
    to: cleanTo,
    ...(cleanCc ? { cc: cleanCc } : {}),
    subject: params.subject || "Receipt for Payment - Shift Point",
    html: params.html,
  });
}
