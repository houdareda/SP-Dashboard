"use client";

import React, { useMemo, useState, useTransition } from "react";
import * as XLSX from "xlsx";
import {
  MinusCircle,
  Search,
  Download,
  Plus,
  ChevronDown,
  Loader2,
  X,
  Users,
  Clock,
  Coins,
  Ban,
  Mail,
  MailX,
  AlertCircle,
  CheckCircle2,
  Lock,
} from "lucide-react";
import {
  getDeductionsOverview,
  cancelPenalty,
  cancelManualDeduction,
  addManualDeduction,
  type AgentDeductionSummary,
} from "@/app/actions/penalties";
import { getCairoNow, getCycleEnd, getCycleStart } from "@/lib/penaltyUtils";

interface Props {
  isAdmin: boolean;
  cycles: string[];
  initialCycle: string;
  initialCycleEnd: string;
  initialIsCycleLocked: boolean;
  initialAgents: AgentDeductionSummary[];
}

type CancelTarget = { kind: "auto" | "manual"; id: string; label: string } | null;

const fmt = (n: number) => n.toLocaleString("en-US");

const fmtDateTime = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString("en-GB", { timeZone: "Africa/Cairo", dateStyle: "short", timeStyle: "short" })
    : "-";

export default function DeductionsClient({
  isAdmin,
  cycles,
  initialCycle,
  initialCycleEnd,
  initialIsCycleLocked,
  initialAgents,
}: Props) {
  const [cycle, setCycle] = useState(initialCycle);
  const [cycleEnd, setCycleEnd] = useState(initialCycleEnd);
  const [isCycleLocked, setIsCycleLocked] = useState(initialIsCycleLocked);
  const [agents, setAgents] = useState(initialAgents);
  const [isPending, startTransition] = useTransition();

  const [search, setSearch] = useState("");
  const [onlyWithDeductions, setOnlyWithDeductions] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [message, setMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);

  // Cancel modal
  const [cancelTarget, setCancelTarget] = useState<CancelTarget>(null);
  const [cancelReason, setCancelReason] = useState("");

  // Add manual deduction modal
  const [showAdd, setShowAdd] = useState(false);
  const [addAgentId, setAddAgentId] = useState("");
  const [addAmount, setAddAmount] = useState("");
  const [addReason, setAddReason] = useState("");
  const [addDate, setAddDate] = useState("");

  const flash = (type: "success" | "error", text: string) => {
    setMessage({ type, text });
    setTimeout(() => setMessage(null), 5000);
  };

  const reload = (targetCycle: string = cycle) => {
    startTransition(async () => {
      const res = await getDeductionsOverview(targetCycle);
      if (res.success) {
        setAgents(res.agents);
        setCycle(res.selectedCycle);
        setCycleEnd(res.cycleEnd);
        setIsCycleLocked(res.isCycleLocked);
      } else {
        flash("error", res.error);
      }
    });
  };

  const getDefaultDateForCycle = (cStart: string, cEnd: string) => {
    const today = getCairoNow().dateStr;
    if (today >= cStart && today <= cEnd) return today;
    return cEnd;
  };

  const openAddModal = () => {
    setAddDate(getDefaultDateForCycle(cycle, cycleEnd));
    setShowAdd(true);
  };

  const effectiveAddDate = addDate || getDefaultDateForCycle(cycle, cycleEnd);
  const targetCycleStart = /^\d{4}-\d{2}-\d{2}$/.test(effectiveAddDate)
    ? getCycleStart(effectiveAddDate)
    : cycle;
  const targetCycleEnd = getCycleEnd(targetCycleStart);
  const isDifferentCycle = targetCycleStart !== cycle;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return agents.filter((a) => {
      if (q && !a.full_name.toLowerCase().includes(q)) return false;
      if (onlyWithDeductions && a.penalties.length === 0 && a.manualDeductions.length === 0) return false;
      return true;
    });
  }, [agents, search, onlyWithDeductions]);

  const totals = useMemo(() => {
    let total = 0;
    let lates = 0;
    let cancelled = 0;
    let withDeduction = 0;
    for (const a of agents) {
      total += a.total;
      lates += a.lateCount;
      cancelled +=
        a.penalties.filter((p) => p.status === "cancelled").length +
        a.manualDeductions.filter((m) => m.status === "cancelled").length;
      if (a.total > 0) withDeduction++;
    }
    return { total, lates, cancelled, withDeduction };
  }, [agents]);

  const submitCancel = () => {
    if (!cancelTarget) return;
    const target = cancelTarget;
    startTransition(async () => {
      const res =
        target.kind === "auto"
          ? await cancelPenalty(target.id, cancelReason)
          : await cancelManualDeduction(target.id, cancelReason);
      if (res.success) {
        flash("success", "تم إلغاء الخصم (قيمته أصبحت صفر) وتسجيل السبب.");
        setCancelTarget(null);
        setCancelReason("");
        reload();
      } else {
        flash("error", res.error || "فشل إلغاء الخصم.");
      }
    });
  };

  const submitAdd = () => {
    startTransition(async () => {
      const res = await addManualDeduction({
        agentId: addAgentId,
        amount: parseFloat(addAmount),
        reason: addReason,
        deductionDate: effectiveAddDate,
      });
      if (res.success) {
        flash("success", "تمت إضافة الخصم بنجاح.");
        setShowAdd(false);
        setAddAgentId("");
        setAddAmount("");
        setAddReason("");
        setAddDate("");
        reload();
      } else {
        flash("error", res.error || "فشل إضافة الخصم.");
      }
    });
  };

  const exportExcel = () => {
    const summaryRows = filtered.map((a) => ({
      "الموظف": a.full_name,
      "الدور": a.role === "senioragent" ? "Senior Agent" : "Agent",
      "عدد التأخيرات": a.lateCount,
      "خصم التأخير": a.autoTotal,
      "خصومات يدوية": a.manualTotal,
      "إجمالي الخصم": a.total,
    }));

    const detailRows: Record<string, string | number>[] = [];
    for (const a of filtered) {
      for (const p of a.penalties) {
        detailRows.push({
          "الموظف": a.full_name,
          "النوع": "تأخير مصاريف",
          "التاريخ": p.expense_date,
          "رقم التأخير": p.penalty_number,
          "القيمة الأصلية": p.amount,
          "القيمة الفعلية": p.effective_amount,
          "الحالة": p.status === "active" ? "فعّال" : "ملغي",
          "السبب": p.cancel_reason || "",
          "تم الإلغاء بواسطة": p.cancelled_by_name || "",
          "الإيميل": p.email_sent_at ? "تم الإرسال" : "لم يُرسل",
        });
      }
      for (const m of a.manualDeductions) {
        detailRows.push({
          "الموظف": a.full_name,
          "النوع": "خصم يدوي",
          "التاريخ": m.deduction_date,
          "رقم التأخير": "",
          "القيمة الأصلية": m.amount,
          "القيمة الفعلية": m.effective_amount,
          "الحالة": m.status === "active" ? "فعّال" : "ملغي",
          "السبب": m.status === "active" ? m.reason : `${m.reason} (سبب الإلغاء: ${m.cancel_reason || ""})`,
          "تم الإلغاء بواسطة": m.cancelled_by_name || "",
          "الإيميل": "",
        });
      }
    }

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summaryRows), "ملخص الخصومات");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(detailRows), "تفاصيل الخصومات");
    if (!wb.Workbook) wb.Workbook = {};
    wb.Workbook.Views = [{ RTL: true }];
    XLSX.writeFile(wb, `deductions_${cycle}_to_${cycleEnd}.xlsx`);
  };

  const cardClass =
    "relative rounded-[24px] bg-brand-card border border-brand-border backdrop-blur-xl p-6 shadow-[0_4px_24px_rgba(0,0,0,0.3)] overflow-hidden";
  const inputClass =
    "w-full bg-[#070814]/80 border border-brand-border/80 rounded-xl px-4 py-3 text-xs text-white focus:outline-none focus:border-brand-accent transition-all";

  return (
    <div className="space-y-8 font-cairo relative text-right" dir="rtl">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-4">
          <div className="w-12 h-12 rounded-xl bg-rose-500/10 border border-rose-500/20 flex items-center justify-center text-rose-400 shrink-0 mt-1">
            <MinusCircle size={24} />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-2xl font-bold text-white">الخصومات</h1>
            <p className="text-sm text-brand-dim leading-relaxed">
              متابعة خصومات تأخير تسجيل المصاريف والخصومات اليدوية. دورة الخصم من يوم 6 إلى يوم 5 من الشهر التالي.
            </p>
          </div>
        </div>
        <div className="flex gap-3">
          <button
            onClick={exportExcel}
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 text-xs font-bold hover:bg-emerald-500/20 transition-all cursor-pointer"
          >
            <Download size={15} />
            تصدير Excel
          </button>
          {isAdmin && (
            <button
              onClick={openAddModal}
              className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-brand-accent text-white text-xs font-bold hover:opacity-90 transition-all cursor-pointer"
            >
              <Plus size={15} />
              إضافة خصم
            </button>
          )}
        </div>
      </div>

      {message && (
        <div
          className={`flex items-center gap-2 px-4 py-3 rounded-xl border text-xs font-semibold ${
            message.type === "success"
              ? "bg-emerald-500/10 border-emerald-500/20 text-emerald-400"
              : "bg-rose-500/10 border-rose-500/20 text-rose-400"
          }`}
        >
          {message.type === "success" ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
          {message.text}
        </div>
      )}

      {/* Cycle selector */}
      <div className="flex flex-wrap items-center gap-3">
        {cycles.map((c, i) => (
          <button
            key={c}
            onClick={() => reload(c)}
            className={`px-4 py-2 rounded-xl border text-xs font-bold transition-all cursor-pointer ${
              c === cycle
                ? "bg-brand-accent/15 border-brand-accent text-brand-accent"
                : "bg-white/[0.02] border-brand-border/60 text-white/60 hover:text-white"
            }`}
          >
            {i === 0 ? "الدورة الحالية" : "الدورة السابقة"}
          </button>
        ))}
        <span className="text-xs text-brand-dim dir-ltr">
          {cycle} → {cycleEnd}
        </span>
        {isCycleLocked && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[11px] font-bold">
            <Lock size={12} />
            دورة رواتب مغلقة ومعتمدة
          </span>
        )}
        {isPending && <Loader2 size={16} className="animate-spin text-brand-accent" />}
      </div>

      {/* Summary cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
        <div className={cardClass}>
          <div className="w-11 h-11 rounded-2xl bg-rose-500/10 border border-brand-border text-rose-400 flex items-center justify-center mb-4">
            <Coins size={20} />
          </div>
          <h3 className="text-xs font-semibold text-brand-dim">إجمالي الخصومات الفعّالة</h3>
          <p className="mt-2 text-2xl font-extrabold text-white font-mono">
            {fmt(totals.total)} <span className="text-xs font-normal text-brand-dim font-cairo">جنيه</span>
          </p>
        </div>
        <div className={cardClass}>
          <div className="w-11 h-11 rounded-2xl bg-amber-500/10 border border-brand-border text-amber-400 flex items-center justify-center mb-4">
            <Clock size={20} />
          </div>
          <h3 className="text-xs font-semibold text-brand-dim">عدد التأخيرات المسجلة</h3>
          <p className="mt-2 text-2xl font-extrabold text-white font-mono">{totals.lates}</p>
        </div>
        <div className={cardClass}>
          <div className="w-11 h-11 rounded-2xl bg-brand-accent/10 border border-brand-border text-brand-accent flex items-center justify-center mb-4">
            <Users size={20} />
          </div>
          <h3 className="text-xs font-semibold text-brand-dim">موظفون عليهم خصم</h3>
          <p className="mt-2 text-2xl font-extrabold text-white font-mono">{totals.withDeduction}</p>
        </div>
        <div className={cardClass}>
          <div className="w-11 h-11 rounded-2xl bg-white/5 border border-brand-border text-white/60 flex items-center justify-center mb-4">
            <Ban size={20} />
          </div>
          <h3 className="text-xs font-semibold text-brand-dim">خصومات ملغاة</h3>
          <p className="mt-2 text-2xl font-extrabold text-white font-mono">{totals.cancelled}</p>
        </div>
      </div>

      {/* Filters */}
      <div className="backdrop-blur-xl bg-brand-card/95 border border-brand-border/55 p-5 rounded-[24px] flex flex-wrap items-center gap-5">
        <div className="relative w-full sm:w-[300px]">
          <Search size={14} className="absolute right-4 top-1/2 -translate-y-1/2 text-white/30" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="ابحث باسم الموظف..."
            className={`${inputClass} pr-10`}
          />
        </div>
        <label className="flex items-center gap-2 text-xs text-white/70 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={onlyWithDeductions}
            onChange={(e) => setOnlyWithDeductions(e.target.checked)}
            className="accent-purple-500"
          />
          عرض من عليهم خصومات فقط
        </label>
      </div>

      {/* Agents list */}
      <div className="space-y-3">
        {filtered.length === 0 && (
          <div className="text-center text-sm text-brand-dim py-12 rounded-[24px] bg-brand-card border border-brand-border">
            لا توجد نتائج مطابقة.
          </div>
        )}

        {filtered.map((a) => {
          const open = !!expanded[a.id];
          return (
            <div key={a.id} className="rounded-[20px] bg-brand-card border border-brand-border overflow-hidden">
              <button
                onClick={() => setExpanded((p) => ({ ...p, [a.id]: !p[a.id] }))}
                className="w-full flex flex-wrap items-center justify-between gap-4 px-5 py-4 hover:bg-white/[0.02] transition-colors cursor-pointer text-right"
              >
                <div className="flex items-center gap-3">
                  <ChevronDown
                    size={16}
                    className={`text-white/40 transition-transform ${open ? "rotate-180 text-brand-accent" : ""}`}
                  />
                  <span className="text-sm font-bold text-white">{a.full_name}</span>
                  <span className="text-[10px] px-2 py-0.5 rounded-full border border-brand-border/60 text-brand-dim">
                    {a.role === "senioragent" ? "Senior Agent" : "Agent"}
                  </span>
                  {!a.is_active && (
                    <span className="text-[10px] px-2 py-0.5 rounded-full border border-rose-500/30 text-rose-400">
                      موقوف
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-6 text-xs">
                  <span className="text-brand-dim">
                    تأخيرات: <b className="text-white font-mono">{a.lateCount}</b>
                  </span>
                  <span className="text-brand-dim">
                    تأخير: <b className="text-white font-mono">{fmt(a.autoTotal)}</b>
                  </span>
                  <span className="text-brand-dim">
                    يدوي: <b className="text-white font-mono">{fmt(a.manualTotal)}</b>
                  </span>
                  <span className="text-brand-dim">
                    الإجمالي:{" "}
                    <b className={`font-mono text-sm ${a.total > 0 ? "text-rose-400" : "text-white"}`}>
                      {fmt(a.total)} جنيه
                    </b>
                  </span>
                </div>
              </button>

              {open && (
                <div className="border-t border-brand-border/40 p-5 space-y-6 bg-black/10">
                  {/* Automatic penalties */}
                  <div className="space-y-2">
                    <h4 className="text-xs font-bold text-white/80">تأخيرات تسجيل المصاريف</h4>
                    {a.penalties.length === 0 ? (
                      <p className="text-xs text-brand-dim">لا توجد تأخيرات في هذه الدورة.</p>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="text-brand-dim border-b border-brand-border/40">
                              <th className="py-2 text-right font-semibold">يوم المصاريف</th>
                              <th className="py-2 text-right font-semibold">رقم التأخير</th>
                              <th className="py-2 text-right font-semibold">الخصم</th>
                              <th className="py-2 text-right font-semibold">الحالة</th>
                              <th className="py-2 text-right font-semibold">الإيميل</th>
                              <th className="py-2 text-right font-semibold">وقت التسجيل</th>
                              {isAdmin && <th className="py-2" />}
                            </tr>
                          </thead>
                          <tbody>
                            {a.penalties.map((p) => (
                              <tr key={p.id} className="border-b border-brand-border/20 text-white/80">
                                <td className="py-2.5 font-mono dir-ltr text-right">{p.expense_date}</td>
                                <td className="py-2.5 font-mono">{p.penalty_number}</td>
                                <td className="py-2.5 font-mono">
                                  {p.status === "cancelled" ? (
                                    <span className="text-white/40 line-through">{fmt(p.amount)}</span>
                                  ) : (
                                    fmt(p.amount)
                                  )}
                                </td>
                                <td className="py-2.5">
                                  {p.status === "active" ? (
                                    <span className="text-emerald-400">فعّال</span>
                                  ) : (
                                    <span
                                      className="text-amber-400"
                                      title={`${p.cancel_reason || ""} — ${p.cancelled_by_name || ""} (${fmtDateTime(p.cancelled_at)})`}
                                    >
                                      ملغي: {p.cancel_reason}
                                      {p.cancelled_by_name ? ` (${p.cancelled_by_name})` : ""}
                                    </span>
                                  )}
                                </td>
                                <td className="py-2.5">
                                  {p.email_sent_at ? (
                                    <span className="flex items-center gap-1 text-emerald-400">
                                      <Mail size={12} /> أُرسل
                                    </span>
                                  ) : (
                                    <span
                                      className="flex items-center gap-1 text-rose-400"
                                      title={p.email_error || "لم يُرسل بعد"}
                                    >
                                      <MailX size={12} /> {p.email_error ? "فشل" : "لم يُرسل"}
                                    </span>
                                  )}
                                </td>
                                <td className="py-2.5 text-brand-dim">{fmtDateTime(p.created_at)}</td>
                                {isAdmin && (
                                  <td className="py-2.5 text-left">
                                    {p.status === "active" && !isCycleLocked && (
                                      <button
                                        onClick={() => {
                                          setCancelTarget({
                                            kind: "auto",
                                            id: p.id,
                                            label: `${a.full_name} — تأخير رقم ${p.penalty_number} (${p.expense_date})`,
                                          });
                                          setCancelReason("");
                                        }}
                                        className="px-3 py-1 rounded-lg border border-rose-500/30 text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                                      >
                                        إلغاء الخصم
                                      </button>
                                    )}
                                  </td>
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  {/* Manual deductions */}
                  <div className="space-y-2">
                    <h4 className="text-xs font-bold text-white/80">الخصومات اليدوية</h4>
                    {a.manualDeductions.length === 0 ? (
                      <p className="text-xs text-brand-dim">لا توجد خصومات يدوية في هذه الدورة.</p>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="text-brand-dim border-b border-brand-border/40">
                              <th className="py-2 text-right font-semibold">التاريخ</th>
                              <th className="py-2 text-right font-semibold">القيمة</th>
                              <th className="py-2 text-right font-semibold">السبب</th>
                              <th className="py-2 text-right font-semibold">أضافه</th>
                              <th className="py-2 text-right font-semibold">الحالة</th>
                              {isAdmin && <th className="py-2" />}
                            </tr>
                          </thead>
                          <tbody>
                            {a.manualDeductions.map((m) => (
                              <tr key={m.id} className="border-b border-brand-border/20 text-white/80">
                                <td className="py-2.5 font-mono dir-ltr text-right">{m.deduction_date}</td>
                                <td className="py-2.5 font-mono">
                                  {m.status === "cancelled" ? (
                                    <span className="text-white/40 line-through">{fmt(m.amount)}</span>
                                  ) : (
                                    fmt(m.amount)
                                  )}
                                </td>
                                <td className="py-2.5 max-w-[280px]">{m.reason}</td>
                                <td className="py-2.5 text-brand-dim">{m.created_by_name || "-"}</td>
                                <td className="py-2.5">
                                  {m.status === "active" ? (
                                    <span className="text-emerald-400">فعّال</span>
                                  ) : (
                                    <span className="text-amber-400">
                                      ملغي: {m.cancel_reason}
                                      {m.cancelled_by_name ? ` (${m.cancelled_by_name})` : ""}
                                    </span>
                                  )}
                                </td>
                                {isAdmin && (
                                  <td className="py-2.5 text-left">
                                    {m.status === "active" && !isCycleLocked && (
                                      <button
                                        onClick={() => {
                                          setCancelTarget({
                                            kind: "manual",
                                            id: m.id,
                                            label: `${a.full_name} — خصم يدوي ${fmt(m.amount)} جنيه (${m.deduction_date})`,
                                          });
                                          setCancelReason("");
                                        }}
                                        className="px-3 py-1 rounded-lg border border-rose-500/30 text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                                      >
                                        إلغاء الخصم
                                      </button>
                                    )}
                                  </td>
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Cancel modal */}
      {cancelTarget && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-[24px] bg-[#0c0e18] border border-brand-border p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-white">إلغاء الخصم</h3>
              <button onClick={() => setCancelTarget(null)} className="text-white/40 hover:text-white cursor-pointer">
                <X size={18} />
              </button>
            </div>
            <p className="text-xs text-brand-dim leading-relaxed">{cancelTarget.label}</p>
            {cancelTarget.kind === "auto" && (
              <p className="text-[11px] text-amber-400/90 leading-relaxed">
                ستصبح قيمة هذا الخصم صفر، لكن التأخير يظل محسوباً في العدّاد حتى لا يتغير ترتيب التأخيرات القادمة.
              </p>
            )}
            <textarea
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="سبب الإلغاء (مطلوب)"
              rows={3}
              className={inputClass}
            />
            <div className="flex gap-3 justify-end">
              <button
                onClick={() => setCancelTarget(null)}
                className="px-4 py-2 rounded-xl border border-brand-border/60 text-xs text-white/70 cursor-pointer"
              >
                تراجع
              </button>
              <button
                onClick={submitCancel}
                disabled={isPending || !cancelReason.trim()}
                className="px-4 py-2 rounded-xl bg-rose-500 text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
              >
                {isPending ? "جاري الإلغاء..." : "تأكيد الإلغاء"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add manual deduction modal */}
      {showAdd && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-[24px] bg-[#0c0e18] border border-brand-border p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-white">إضافة خصم يدوي</h3>
              <button onClick={() => setShowAdd(false)} className="text-white/40 hover:text-white cursor-pointer">
                <X size={18} />
              </button>
            </div>

            <div className="space-y-1.5">
              <label className="block text-[13px] text-brand-dim">الموظف</label>
              <select
                value={addAgentId}
                onChange={(e) => setAddAgentId(e.target.value)}
                className={inputClass}
              >
                <option value="">اختر الموظف...</option>
                {agents
                  .filter((a) => a.is_active)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.full_name}
                    </option>
                  ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="block text-[13px] text-brand-dim">قيمة الخصم (جنيه)</label>
              <input
                type="number"
                min="0"
                step="any"
                value={addAmount}
                onChange={(e) => setAddAmount(e.target.value)}
                className={inputClass}
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-[13px] text-brand-dim">السبب</label>
              <textarea value={addReason} onChange={(e) => setAddReason(e.target.value)} rows={3} className={inputClass} />
            </div>

            <div className="space-y-1.5">
              <label className="block text-[13px] text-brand-dim">تاريخ الخصم</label>
              <input
                type="date"
                value={addDate}
                onChange={(e) => setAddDate(e.target.value)}
                className={`${inputClass} dir-ltr text-left`}
              />
              <div
                className={`text-[11px] px-3 py-2 rounded-xl border ${
                  isDifferentCycle
                    ? "bg-amber-500/10 border-amber-500/30 text-amber-300"
                    : "bg-emerald-500/10 border-emerald-500/20 text-emerald-300"
                }`}
              >
                سيسمّع تلقائياً في دورة الرواتب:{" "}
                <span className="font-mono dir-ltr inline-block font-bold">
                  {targetCycleStart} → {targetCycleEnd}
                </span>
                {isDifferentCycle && " (مختلفة عن الدورة المعروضة حالياً)"}
              </div>
            </div>

            <div className="flex gap-3 justify-end">
              <button
                onClick={() => setShowAdd(false)}
                className="px-4 py-2 rounded-xl border border-brand-border/60 text-xs text-white/70 cursor-pointer"
              >
                إلغاء
              </button>
              <button
                onClick={submitAdd}
                disabled={isPending || !addAgentId || !addAmount || !addReason.trim()}
                className="px-4 py-2 rounded-xl bg-brand-accent text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
              >
                {isPending ? "جاري الحفظ..." : "حفظ الخصم"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
