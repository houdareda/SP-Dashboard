// Sends a test "late expense" email. Usage: node --env-file=.env.local scratch/send_test_email.mjs <to>
import nodemailer from "nodemailer";

const to = process.argv[2];
const user = process.env.SMTP_USER;
const pass = (process.env.SMTP_PASS || "").replace(/\s+/g, "");

if (!user || !pass) {
  console.error("Missing SMTP_USER / SMTP_PASS in .env.local");
  process.exit(1);
}

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || "smtp.gmail.com",
  port: 465,
  secure: true,
  auth: { user, pass },
});

const amount = 50;
const text = [
  "تحية طيبة (تجربة)",
  "",
  "نود تنبيهكم إلى أنه لم يتم تسجيل مصاريف اليوم في الموعد المحدد الساعة 3",
  `هذا هو التأخير رقم 2 وقيمة الخصم المترتب عليه ${amount} جنيه ويتم تطبيقه تلقائيا`,
  "",
  "نأمل منكم الالتزام لضمان سير العمل بانتظام",
  "شكرا لتعاونكم",
].join("\n");

try {
  const info = await transporter.sendMail({
    from: `"${process.env.SMTP_FROM_NAME || "Shift Point"}" <${user}>`,
    to,
    subject: "تجربة - تنبيه تأخير تسجيل المصاريف",
    text,
    html: `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;font-size:15px;line-height:1.9;text-align:right">${text
      .split("\n")
      .map((l) => `<p>${l || "&nbsp;"}</p>`)
      .join("")}</div>`,
  });
  console.log("SENT OK:", info.response);
} catch (e) {
  console.error("SEND FAILED:", e.message);
  process.exit(1);
}
