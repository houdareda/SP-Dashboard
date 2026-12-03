// ==============================================================================
// Google Apps Script - Export the "Data" sub-sheet to the Shift Point Dashboard
//
// How to install (in your Sales Payroll Google Sheet):
// 1. Open Extensions -> Apps Script
// 2. Paste this code into a new script file (e.g. PayrollSync.gs)
// 3. Click Deploy -> New deployment -> Web app
//    - Execute as: Me
//    - Who has access: Anyone
// 4. Copy the Web App URL (ends with /exec) and paste it into the Payroll page
//    in the Shift Point Dashboard -> "إعدادات الشيت"
//
// Supports ANY number of systems automatically (S-1, S-2, ..., S-7, S-8, S-20...)
// as long as column headers follow the naming convention:
//   - "Total Leads S - <N>"
//   - "Commission Monthly S <N>"
//   - "Total Commission Last Month S - <N>"
// ==============================================================================

var PAYROLL_DATA_SHEET_NAME = "Data";

function doGet(e) {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(PAYROLL_DATA_SHEET_NAME);
    if (!sheet) {
      return jsonOut_({ ok: false, error: 'Sheet "' + PAYROLL_DATA_SHEET_NAME + '" not found.' });
    }

    var values = sheet.getDataRange().getValues();
    if (!values || values.length < 2) {
      return jsonOut_({ ok: true, systems: [], rows: [] });
    }

    // Find the header row (row 0 or row 1 — handles sheets that have a numbering row on row 1)
    var headerRowIdx = 0;
    for (var r = 0; r < Math.min(5, values.length); r++) {
      var joined = values[r].map(function(c) { return String(c || "").toLowerCase(); }).join(" | ");
      if (joined.indexOf("agent name") !== -1 || joined.indexOf("email address") !== -1) {
        headerRowIdx = r;
        break;
      }
    }

    var headers = values[headerRowIdx].map(function(h) {
      return String(h || "").replace(/\s+/g, " ").trim();
    });

    // Locate core columns by header name
    var colId = findCol_(headers, [/^id\s*agent$/i, /^agent\s*id$/i]);
    var colName = findCol_(headers, [/^agent\s*name$/i, /^name$/i]);
    var colEmail = findCol_(headers, [/^email/i]);
    var colDept = findCol_(headers, [/^department$/i]);
    var colTitle = findCol_(headers, [/^titl/i]);

    // Dynamically discover all system columns: S-1, S-2, ..., S-N
    // Map: systemNumber -> { leadsCol, commMonthlyCol, commLastMonthCol }
    var systemCols = {};
    for (var c = 0; c < headers.length; c++) {
      var h = headers[c];
      if (!h) continue;

      var mLeads = h.match(/total\s*leads.*?s\s*-?\s*(\d+)/i);
      if (mLeads) {
        var s1 = Number(mLeads[1]);
        if (!systemCols[s1]) systemCols[s1] = {};
        systemCols[s1].leadsCol = c;
        continue;
      }

      var mLast = h.match(/commission\s*last\s*month.*?s\s*-?\s*(\d+)/i);
      if (mLast) {
        var s2 = Number(mLast[1]);
        if (!systemCols[s2]) systemCols[s2] = {};
        systemCols[s2].commLastMonthCol = c;
        continue;
      }

      var mMonthly = h.match(/commission\s*monthly.*?s\s*-?\s*(\d+)/i);
      if (mMonthly) {
        var s3 = Number(mMonthly[1]);
        if (!systemCols[s3]) systemCols[s3] = {};
        systemCols[s3].commMonthlyCol = c;
        continue;
      }
    }

    var systemNums = Object.keys(systemCols).map(Number).sort(function(a, b) { return a - b; });
    var rows = [];

    for (var i = headerRowIdx + 1; i < values.length; i++) {
      var row = values[i];
      var agentCode = colId >= 0 ? String(row[colId] || "").trim() : "";
      var agentName = colName >= 0 ? String(row[colName] || "").trim() : "";
      var email = colEmail >= 0 ? String(row[colEmail] || "").replace(/\s+/g, "").trim().toLowerCase() : "";
      var department = colDept >= 0 ? String(row[colDept] || "").trim() : "";
      var jobTitle = colTitle >= 0 ? String(row[colTitle] || "").trim() : "";

      if (!agentName && !email) continue;

      var systems = [];
      for (var k = 0; k < systemNums.length; k++) {
        var sn = systemNums[k];
        var sc = systemCols[sn];
        var leads = sc.leadsCol !== undefined ? toNum_(row[sc.leadsCol]) : 0;
        var commMonthly = sc.commMonthlyCol !== undefined ? toNum_(row[sc.commMonthlyCol]) : 0;
        var commLastMonth = sc.commLastMonthCol !== undefined ? toNum_(row[sc.commLastMonthCol]) : 0;
        if (leads !== 0 || commMonthly !== 0 || commLastMonth !== 0) {
          systems.push({
            system: sn,
            leads: leads,
            comm_monthly: commMonthly,
            comm_last_month: commLastMonth
          });
        }
      }

      rows.push({
        agent_code: agentCode,
        agent_name: agentName,
        email: email,
        department: department || "Marketing",
        job_title: jobTitle || "Agent",
        systems: systems
      });
    }

    return jsonOut_({
      ok: true,
      systems: systemNums,
      count: rows.length,
      rows: rows
    });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err) });
  }
}

function findCol_(headers, patterns) {
  for (var p = 0; p < patterns.length; p++) {
    for (var i = 0; i < headers.length; i++) {
      if (patterns[p].test(headers[i])) return i;
    }
  }
  return -1;
}

function toNum_(v) {
  if (v === "" || v === null || v === undefined) return 0;
  var n = Number(v);
  return isNaN(n) ? 0 : Math.round(n * 10) / 10;
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
