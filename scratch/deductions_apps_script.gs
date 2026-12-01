// ==============================================================================
// Google Apps Script - sync of deductions (late penalties + manual deductions)
// into a separate tab called "الخصومات" in the same spreadsheet.
//
// 1) Add this whole block to your existing script (below your current code).
// 2) Change the START of your existing doPost as shown at the bottom of this file.
// ==============================================================================

var DEDUCTIONS_SHEET_NAME = "الخصومات";

var DEDUCTIONS_HEADERS = [
  "id",
  "نوع الخصم",
  "agent_id",
  "اسم الموظف",
  "التاريخ",
  "رقم التأخير",
  "القيمة الأصلية",
  "القيمة الفعلية",
  "الحالة",
  "السبب",
  "أُلغي بواسطة (id)",
  "تاريخ الإلغاء",
  "سبب الإلغاء",
  "تم إرسال الإيميل",
  "created_at"
];

function getDeductionsSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(DEDUCTIONS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(DEDUCTIONS_SHEET_NAME);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(DEDUCTIONS_HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, DEDUCTIONS_HEADERS.length).setFontWeight("bold");
  }
  return sheet;
}

// data = payload sent by the Supabase Database Webhook: { type, table, record }
function handleDeduction_(data) {
  var record = data.record || {};
  var isAuto = data.table === "late_expense_penalties";
  var cancelled = record.status === "cancelled";
  var original = Number(record.amount || 0);

  var rowData = [
    record.id || "",                                              // id
    isAuto ? "تأخير مصاريف" : "خصم يدوي",                         // نوع الخصم
    record.agent_id || "",                                        // agent_id
    record.agent_name || "",                                      // اسم الموظف
    isAuto ? (record.expense_date || "") : (record.deduction_date || ""), // التاريخ
    isAuto ? (record.penalty_number || "") : "",                  // رقم التأخير
    original,                                                     // القيمة الأصلية
    cancelled ? 0 : original,                                     // القيمة الفعلية
    cancelled ? "ملغي" : "فعّال",                                 // الحالة
    isAuto ? "" : (record.reason || ""),                          // السبب
    record.cancelled_by || "",                                    // أُلغي بواسطة
    record.cancelled_at || "",                                    // تاريخ الإلغاء
    record.cancel_reason || "",                                   // سبب الإلغاء
    isAuto ? (record.email_sent_at ? "نعم" : "لا") : "",          // تم إرسال الإيميل
    record.created_at || new Date().toISOString()                 // created_at
  ];

  // The lock prevents a race when many webhooks arrive at the same second
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var sheet = getDeductionsSheet_();
    var lastRow = sheet.getLastRow();
    var foundRow = -1;

    if (lastRow > 1) {
      var ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
      for (var i = 0; i < ids.length; i++) {
        if (ids[i][0] == record.id) {
          foundRow = i + 2;
          break;
        }
      }
    }

    // Upsert: update the row if it exists, otherwise append (works for INSERT and UPDATE)
    if (foundRow > 0) {
      sheet.getRange(foundRow, 1, 1, rowData.length).setValues([rowData]);
    } else {
      sheet.appendRow(rowData);
    }
  } finally {
    lock.release();
  }

  return ContentService.createTextOutput(JSON.stringify({ status: "success" }))
    .setMimeType(ContentService.MimeType.JSON);
}

// ==============================================================================
// In your EXISTING doPost, right after this line:
//     var data = JSON.parse(e.postData.contents);
// add these 3 lines:
//
//     if (data.table === "late_expense_penalties" || data.table === "manual_deductions") {
//       return handleDeduction_(data);
//     }
//
// The rest of your existing doPost stays exactly as it is.
// ==============================================================================
