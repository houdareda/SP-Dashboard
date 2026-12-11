"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import * as XLSX from "xlsx";
import {
  Banknote,
  Settings,
  RefreshCw,
  FileSpreadsheet,
  Download,
  Send,
  Search,
  Eye,
  Edit3,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  Loader2,
  X,
  Mail,
  MailX,
  Coins,
  TrendingDown,
  Users,
  Plus,
  Hash,
  Building2,
  Briefcase,
  Wallet,
  Gift,
  Receipt,
  GraduationCap,
  ShieldCheck,
  HeartPulse,
  Layers,
  BarChart3,
  History,
  Trash2,
  MinusCircle,
  Save,
  RotateCcw,
  Lock,
  Unlock,
} from "lucide-react";
import {
  getPayrollOverview,
  getLivePayrollDeductions,
  savePayrollSettings,
  preparePayrollRun,
  syncPayrollFromSheet,
  updatePayrollEntry,
  bulkUpdatePayrollEntries,
  lockPayrollRun,
  unlockPayrollRun,
  sendPayrollEmailSingle,
  sendPayrollEmailsAll,
} from "@/app/actions/payroll";
import {
  buildPayslipHtml,
  calculatePayrollTotals,
  round1,
  type PayrollDeductionItem,
  type PayrollEntryRecord,
  type PayrollRunRecord,
  type PayrollSystemEntry,
} from "@/lib/payrollUtils";

interface Props {
  initialSettings: { sheetUrl: string; ccEmail: string };
  initialCycles: string[];
  initialCycle: string;
  initialCycleEnd: string;
  initialRun: PayrollRunRecord | null;
  initialEntries: PayrollEntryRecord[];
}

type InlineField =
  | "basic"
  | "bonus"
  | "expenses"
  | "team_management"
  | "training"
  | "social_insurance"
  | "medical_allowance";
type InlineDraft = Record<InlineField, string>;
type SaveStatus = "idle" | "pending" | "saving" | "saved" | "error";

const INLINE_FIELDS: InlineField[] = [
  "basic",
  "bonus",
  "expenses",
  "team_management",
  "training",
  "social_insurance",
  "medical_allowance",
];

const LIVE_SYNC_INTERVAL_MS = 60_000;
const AUTOSAVE_DEBOUNCE_MS = 1_000;

const fmtMoney = (n: number) =>
  round1(n).toLocaleString("en-US", { maximumFractionDigits: 1 });

const fmtCairoTime = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleTimeString("en-GB", {
        timeZone: "Africa/Cairo",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    : "";

function snapshotsDifferent(a: PayrollDeductionItem[], b: PayrollDeductionItem[]): boolean {
  if (a.length !== b.length) return true;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].kind !== b[i].kind ||
      a[i].label !== b[i].label ||
      round1(Number(a[i].amount) || 0) !== round1(Number(b[i].amount) || 0) ||
      a[i].date !== b[i].date ||
      (a[i].penalty_number ?? null) !== (b[i].penalty_number ?? null)
    ) {
      return true;
    }
  }
  return false;
}

function draftsMatch(a: InlineDraft, b: InlineDraft): boolean {
  return INLINE_FIELDS.every((k) => a[k] === b[k]);
}

function entryToDraft(e: PayrollEntryRecord): InlineDraft {
  return {
    basic: String(round1(e.basic || 0)),
    bonus: String(round1(e.bonus || 0)),
    expenses: String(round1(e.expenses || 0)),
    team_management: String(round1(e.team_management || 0)),
    training: String(round1(e.training || 0)),
    social_insurance: String(round1(e.social_insurance || 0)),
    medical_allowance: String(round1(e.medical_allowance || 0)),
  };
}

export default function PayrollClient({
  initialSettings,
  initialCycles,
  initialCycle,
  initialCycleEnd,
  initialRun,
  initialEntries,
}: Props) {
  const [settings, setSettings] = useState(initialSettings);
  const [cycles, setCycles] = useState(initialCycles);
  const [cycle, setCycle] = useState(initialCycle);
  const [cycleEnd, setCycleEnd] = useState(initialCycleEnd);
  const [run, setRun] = useState<PayrollRunRecord | null>(initialRun);
  const [entries, setEntries] = useState<PayrollEntryRecord[]>(initialEntries);
  const [isPending, startTransition] = useTransition();

  const [search, setSearch] = useState("");
  const [emailFilter, setEmailFilter] = useState<"all" | "unsent" | "sent" | "changed">("all");
  const [toast, setToast] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Live sync status
  const [isLiveSyncing, setIsLiveSyncing] = useState(false);
  const [lastLiveSyncAt, setLastLiveSyncAt] = useState<string | null>(() =>
    initialRun ? new Date().toISOString() : null
  );
  const liveSyncingRef = useRef(false);

  // Settings modal
  const [showSettings, setShowSettings] = useState(false);
  const [sheetUrlInput, setSheetUrlInput] = useState(initialSettings.sheetUrl);
  const [ccEmailInput, setCcEmailInput] = useState(initialSettings.ccEmail);

  // Edit entry modal
  const [editing, setEditing] = useState<PayrollEntryRecord | null>(null);
  const [editForm, setEditForm] = useState({
    agent_code: "",
    department: "Marketing",
    job_title: "Agent",
    basic: "0",
    bonus: "0",
    expenses: "0",
    team_management: "0",
    training: "0",
    social_insurance: "0",
    medical_allowance: "0",
    saveAsDefaults: true,
    systems_data: [] as PayrollSystemEntry[],
  });

  // Preview email modal
  const [previewEntry, setPreviewEntry] = useState<PayrollEntryRecord | null>(null);

  // Confirm modals
  const [showSendAllConfirm, setShowSendAllConfirm] = useState(false);
  const [showLockConfirm, setShowLockConfirm] = useState(false);

  // Inline quick-edit drafts + auto-save state
  const [drafts, setDrafts] = useState<Record<string, InlineDraft>>({});
  const [bulkSaveDefaults, setBulkSaveDefaults] = useState(true);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);

  // Refs to avoid stale closures in async auto-save & live-sync callbacks
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;

  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  const runRef = useRef(run);
  runRef.current = run;

  const bulkSaveDefaultsRef = useRef(bulkSaveDefaults);
  bulkSaveDefaultsRef.current = bulkSaveDefaults;

  const savingInFlightRef = useRef(false);
  const activeSavePromiseRef = useRef<Promise<boolean> | null>(null);
  const pendingResaveRef = useRef(false);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isLocked = Boolean(run?.locked_at);

  const flash = useCallback((type: "success" | "error", text: string) => {
    setToast({ type, text });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 6500);
  }, []);

  /**
   * Flushes all dirty inline edits to Supabase safely without clobbering any newer keystrokes
   * typed while the network request is in flight.
   */
  const flushAutoSave = useCallback(async (): Promise<boolean> => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }

    if (runRef.current?.locked_at) return true;

    if (savingInFlightRef.current) {
      pendingResaveRef.current = true;
      if (activeSavePromiseRef.current) {
        return await activeSavePromiseRef.current;
      }
      return true;
    }

    const snapshot: Record<string, InlineDraft> = { ...draftsRef.current };
    const ids = Object.keys(snapshot);
    if (ids.length === 0) {
      setSaveStatus((prev) => (prev === "pending" ? "saved" : prev));
      return true;
    }

    const items = ids.map((id) => {
      const d = snapshot[id];
      return {
        id,
        basic: parseFloat(d.basic) || 0,
        bonus: parseFloat(d.bonus) || 0,
        expenses: parseFloat(d.expenses) || 0,
        team_management: parseFloat(d.team_management) || 0,
        training: parseFloat(d.training) || 0,
        social_insurance: parseFloat(d.social_insurance) || 0,
        medical_allowance: parseFloat(d.medical_allowance) || 0,
      };
    });

    savingInFlightRef.current = true;
    setSaveStatus("saving");
    setSaveError(null);

    const runSave = async (): Promise<boolean> => {
      try {
        const res = await bulkUpdatePayrollEntries(items, bulkSaveDefaultsRef.current);
        if (!res.success) {
          savingInFlightRef.current = false;
          setSaveStatus("error");
          setSaveError(res.error || "فشل الحفظ التلقائي.");
          return false;
        }

        // Merge saved rows into entries baseline (preserving is_active)
        if (res.updatedEntries && res.updatedEntries.length > 0) {
          const updatedById = new Map(res.updatedEntries.map((u) => [u.id, u]));
          setEntries((prev) => {
            const merged = prev.map((e) => {
              const u = updatedById.get(e.id);
              return u ? { ...u, is_active: e.is_active } : e;
            });
            entriesRef.current = merged;
            return merged;
          });
        }

        // Remove only the drafts whose current values still match what we just saved
        const nextDrafts: Record<string, InlineDraft> = { ...draftsRef.current };
        for (const id of ids) {
          if (nextDrafts[id] && draftsMatch(nextDrafts[id], snapshot[id])) {
            delete nextDrafts[id];
          }
        }
        const hasRemainingDrafts = Object.keys(nextDrafts).length > 0;
        draftsRef.current = nextDrafts;
        setDrafts(nextDrafts);

        setLastSavedAt(new Date().toISOString());
        savingInFlightRef.current = false;

        if (pendingResaveRef.current) {
          pendingResaveRef.current = false;
          return await flushAutoSave();
        }

        if (hasRemainingDrafts) {
          setSaveStatus("pending");
          if (!debounceTimerRef.current) {
            debounceTimerRef.current = setTimeout(() => {
              void flushAutoSave();
            }, AUTOSAVE_DEBOUNCE_MS);
          }
          return true;
        }

        setSaveStatus("saved");
        return true;
      } catch (err: any) {
        savingInFlightRef.current = false;
        setSaveStatus("error");
        setSaveError(err?.message || "فشل الحفظ التلقائي.");
        return false;
      } finally {
        activeSavePromiseRef.current = null;
      }
    };

    const promise = runSave();
    activeSavePromiseRef.current = promise;
    return await promise;
  }, []);

  /**
   * Lightweight live sync of deductions from DB while the Payroll page is open.
   * Never touches unsaved `drafts` so active typing is completely undisturbed.
   */
  const syncLiveDeductionsNow = useCallback(
    async (silentIfUnchanged: boolean = true): Promise<PayrollEntryRecord[]> => {
      const activeRun = runRef.current;
      if (!activeRun || activeRun.locked_at) return entriesRef.current;
      if (liveSyncingRef.current) return entriesRef.current;

      liveSyncingRef.current = true;
      setIsLiveSyncing(true);

      try {
        const res = await getLivePayrollDeductions(activeRun.id);
        if (!res.success) return entriesRef.current;

        if (res.locked && res.run) {
          setRun(res.run);
          return entriesRef.current;
        }

        const updatesMap = new Map(res.updates.map((u) => [u.id, u]));
        const activeIdSet =
          "activeEntryIds" in res && Array.isArray(res.activeEntryIds)
            ? new Set<string>(res.activeEntryIds)
            : null;
        let changedCount = 0;

        const prevList = entriesRef.current;
        const keptPrev = activeIdSet ? prevList.filter((e) => activeIdSet.has(e.id)) : prevList;
        const removedAny = keptPrev.length !== prevList.length;
        const existingIds = new Set(keptPrev.map((e) => e.id));
        const mergedExisting = keptPrev.map((e) => {
          const u = updatesMap.get(e.id);
          if (!u) return e;
          const dedChanged =
            snapshotsDifferent(e.deductions_snapshot || [], u.deductions_snapshot || []) ||
            Boolean(e.deductions_changed_after_email) !== Boolean(u.deductions_changed_after_email);
          if (dedChanged) changedCount++;

          // Recompute totals using fresh deductions on top of saved baseline fields
          const totals = calculatePayrollTotals({
            basic: e.basic,
            bonus: e.bonus,
            expenses: e.expenses,
            team_management: e.team_management,
            training: e.training,
            social_insurance: e.social_insurance,
            medical_allowance: e.medical_allowance,
            systems_data: e.systems_data,
            deductions_snapshot: u.deductions_snapshot,
          });

          return {
            ...e,
            deductions_snapshot: u.deductions_snapshot,
            gross_earnings: totals.grossEarnings,
            total_deductions: totals.totalDeductions,
            net_salary: totals.netSalary,
            deductions_changed_after_email: u.deductions_changed_after_email,
          };
        });

        const trulyNew = (res.addedEntries || []).filter((a) => !existingIds.has(a.id));
        const nextList =
          trulyNew.length > 0
            ? [...mergedExisting, ...trulyNew].sort((a, b) =>
                a.agent_name.localeCompare(b.agent_name)
              )
            : mergedExisting;

        if (changedCount > 0 || trulyNew.length > 0 || removedAny) {
          setEntries(nextList);
          entriesRef.current = nextList;
          const totalImpacted = changedCount + trulyNew.length;
          if (totalImpacted > 0) {
            flash(
              "success",
              `تم تحديث الخصومات تلقائياً (تحديث لـ ${totalImpacted} موظف).`
            );
          }
        } else if (!silentIfUnchanged) {
          flash("success", "كل الخصومات محدّثة بالفعل.");
        }

        setLastLiveSyncAt(new Date().toISOString());
        return nextList;
      } catch (err) {
        console.error("syncLiveDeductionsNow error:", err);
        return entriesRef.current;
      } finally {
        liveSyncingRef.current = false;
        setIsLiveSyncing(false);
      }
    },
    [flash]
  );

  // Periodic background live-sync + instant sync on tab focus / visibility return
  useEffect(() => {
    if (!run || run.locked_at) return;

    const handleVisible = () => {
      if (document.visibilityState === "visible") {
        void syncLiveDeductionsNow(true);
      }
    };
    const handleFocus = () => {
      void syncLiveDeductionsNow(true);
    };

    const interval = setInterval(() => {
      if (document.visibilityState === "visible") {
        void syncLiveDeductionsNow(true);
      }
    }, LIVE_SYNC_INTERVAL_MS);

    document.addEventListener("visibilitychange", handleVisible);
    window.addEventListener("focus", handleFocus);

    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", handleVisible);
      window.removeEventListener("focus", handleFocus);
    };
  }, [run?.id, run?.locked_at, syncLiveDeductionsNow]);

  // Warn before closing/reloading ONLY if there are unsaved/in-flight edits
  useEffect(() => {
    const hasUnsaved =
      Object.keys(drafts).length > 0 || saveStatus === "saving" || saveStatus === "error";
    if (!hasUnsaved) return;

    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [drafts, saveStatus]);

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const updateInlineField = (entry: PayrollEntryRecord, field: InlineField, value: string) => {
    if (isLocked) return;

    setDrafts((prev) => {
      const base = prev[entry.id] || entryToDraft(entry);
      const next: InlineDraft = { ...base, [field]: value };
      const orig = entryToDraft(entry);
      const isSame = INLINE_FIELDS.every(
        (k) => round1(parseFloat(next[k]) || 0) === round1(parseFloat(orig[k]) || 0)
      );
      let updated: Record<string, InlineDraft>;
      if (isSame) {
        updated = { ...prev };
        delete updated[entry.id];
      } else {
        updated = { ...prev, [entry.id]: next };
      }
      draftsRef.current = updated;
      return updated;
    });

    setSaveStatus("pending");
    setSaveError(null);
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      void flushAutoSave();
    }, AUTOSAVE_DEBOUNCE_MS);
  };

  const handleInlineBlur = () => {
    if (isLocked) return;
    if (Object.keys(draftsRef.current).length > 0) {
      void flushAutoSave();
    }
  };

  const getEffectiveEntry = useCallback(
    (e: PayrollEntryRecord): PayrollEntryRecord => {
      const d = drafts[e.id];
      if (!d) return e;
      const basic = round1(parseFloat(d.basic) || 0);
      const bonus = round1(parseFloat(d.bonus) || 0);
      const expenses = round1(parseFloat(d.expenses) || 0);
      const team_management = round1(parseFloat(d.team_management) || 0);
      const training = round1(parseFloat(d.training) || 0);
      const social_insurance = round1(parseFloat(d.social_insurance) || 0);
      const medical_allowance = round1(parseFloat(d.medical_allowance) || 0);
      const totals = calculatePayrollTotals({
        basic,
        bonus,
        expenses,
        team_management,
        training,
        social_insurance,
        medical_allowance,
        systems_data: e.systems_data,
        deductions_snapshot: e.deductions_snapshot,
      });
      return {
        ...e,
        basic,
        bonus,
        expenses,
        team_management,
        training,
        social_insurance,
        medical_allowance,
        gross_earnings: totals.grossEarnings,
        total_deductions: totals.totalDeductions,
        net_salary: totals.netSalary,
      };
    },
    [drafts]
  );

  const dirtyIds = useMemo(() => Object.keys(drafts), [drafts]);

  const reload = (targetCycle: string = cycle) => {
    startTransition(async () => {
      if (Object.keys(draftsRef.current).length > 0 && !runRef.current?.locked_at) {
        const ok = await flushAutoSave();
        if (!ok) {
          flash("error", "تعذر حفظ التعديلات قبل تبديل الدورة. أعد المحاولة أولاً.");
          return;
        }
      }

      const res = await getPayrollOverview(targetCycle);
      if (res.success) {
        setSettings(res.settings);
        setCycles(res.availableCycles);
        setCycle(res.selectedCycle);
        setCycleEnd(res.cycleEnd);
        setRun(res.run);
        setEntries(res.entries);
        setDrafts({});
        draftsRef.current = {};
        setSaveStatus("idle");
        setSaveError(null);
        setLastLiveSyncAt(res.run ? new Date().toISOString() : null);
      } else {
        flash("error", res.error);
      }
    });
  };

  const handlePrepare = () => {
    startTransition(async () => {
      if (Object.keys(draftsRef.current).length > 0) {
        await flushAutoSave();
      }
      const res = await preparePayrollRun(cycle);
      if (res.success) {
        flash(
          "success",
          `تم تجهيز ومزامنة كشف الدورة بنجاح (مضاف: ${res.added}، محدّث: ${res.refreshed}).`
        );
        const overview = await getPayrollOverview(cycle);
        if (overview.success) {
          setSettings(overview.settings);
          setCycles(overview.availableCycles);
          setCycle(overview.selectedCycle);
          setCycleEnd(overview.cycleEnd);
          setRun(overview.run);
          setEntries(overview.entries);
          setDrafts({});
          draftsRef.current = {};
          setLastLiveSyncAt(new Date().toISOString());
        }
      } else {
        flash("error", res.error || "فشل تجهيز الدورة.");
      }
    });
  };

  const handleSyncSheet = () => {
    if (!run) {
      flash("error", "اضغط (تجهيز كشف الشهر) أولاً قبل سحب الشيت.");
      return;
    }
    startTransition(async () => {
      if (Object.keys(draftsRef.current).length > 0) {
        await flushAutoSave();
      }
      const res = await syncPayrollFromSheet(run.id);
      if (res.success) {
        const sysList = (res.systemsDetected || []).map((s) => `S${s}`).join(", ");
        const extra =
          res.unmatchedNames && res.unmatchedNames.length > 0
            ? ` — لم يتم تطابق: ${res.unmatchedNames.slice(0, 5).join("، ")}`
            : "";
        flash(
          "success",
          `تم سحب بيانات ${res.matchedCount} موظف مع أحدث الخصومات (الأنظمة المكتشفة: ${sysList || "لا يوجد"})${extra}`
        );
        reload(cycle);
      } else {
        flash("error", res.error || "فشل سحب البيانات من الشيت.");
      }
    });
  };

  const handleSaveSettings = () => {
    startTransition(async () => {
      const res = await savePayrollSettings({ sheetUrl: sheetUrlInput, ccEmail: ccEmailInput });
      if (res.success) {
        setSettings({ sheetUrl: sheetUrlInput.trim(), ccEmail: ccEmailInput.trim() });
        setShowSettings(false);
        flash("success", "تم حفظ إعدادات الشيت والإيميل.");
      } else {
        flash("error", res.error || "فشل حفظ الإعدادات.");
      }
    });
  };

  const handleToggleLock = () => {
    if (!run) return;
    setShowLockConfirm(false);
    startTransition(async () => {
      if (!run.locked_at && Object.keys(draftsRef.current).length > 0) {
        const ok = await flushAutoSave();
        if (!ok) {
          flash("error", "تعذر حفظ التعديلات المعلقة قبل إغلاق الدورة.");
          return;
        }
      }
      const res = run.locked_at
        ? await unlockPayrollRun(run.id)
        : await lockPayrollRun(run.id);
      if (res.success) {
        flash(
          "success",
          run.locked_at
            ? "تم فتح الدورة — عادت الخصومات والتعديلات للتحديث التلقائي."
            : "تم اعتماد وإغلاق الدورة بنجاح — أصبحت الأرقام محفوظة كأرشيف ثابت."
        );
        reload(cycle);
      } else {
        flash("error", res.error || "فشل تغيير حالة الدورة.");
      }
    });
  };

  const openEdit = (entry: PayrollEntryRecord) => {
    if (isLocked) return;
    const eff = getEffectiveEntry(entry);
    setEditing(entry);
    setEditForm({
      agent_code: eff.agent_code || "",
      department: eff.department || "Marketing",
      job_title: eff.job_title || "Agent",
      basic: String(round1(eff.basic || 0)),
      bonus: String(round1(eff.bonus || 0)),
      expenses: String(round1(eff.expenses || 0)),
      team_management: String(round1(eff.team_management || 0)),
      training: String(round1(eff.training || 0)),
      social_insurance: String(round1(eff.social_insurance || 0)),
      medical_allowance: String(round1(eff.medical_allowance || 0)),
      saveAsDefaults: true,
      systems_data: [...(eff.systems_data || [])]
        .sort((a, b) => a.system - b.system)
        .map((s) => ({
          system: s.system,
          leads: round1(s.leads || 0),
          comm_monthly: round1(s.comm_monthly || 0),
          comm_last_month: round1(s.comm_last_month || 0),
        })),
    });
  };

  const handleSaveEdit = () => {
    if (!editing) return;
    startTransition(async () => {
      const res = await updatePayrollEntry(editing.id, {
        agent_code: editForm.agent_code,
        department: editForm.department,
        job_title: editForm.job_title,
        basic: parseFloat(editForm.basic) || 0,
        bonus: parseFloat(editForm.bonus) || 0,
        expenses: parseFloat(editForm.expenses) || 0,
        team_management: parseFloat(editForm.team_management) || 0,
        training: parseFloat(editForm.training) || 0,
        social_insurance: parseFloat(editForm.social_insurance) || 0,
        medical_allowance: parseFloat(editForm.medical_allowance) || 0,
        systems_data: editForm.systems_data,
        saveAsDefaults: editForm.saveAsDefaults,
      });
      if (res.success) {
        const savedId = editing.id;
        if (res.entry) {
          setEntries((prev) =>
            prev.map((e) => (e.id === savedId ? { ...res.entry!, is_active: e.is_active } : e))
          );
        }
        setDrafts((prev) => {
          const copy = { ...prev };
          delete copy[savedId];
          draftsRef.current = copy;
          return copy;
        });
        setEditing(null);
        flash("success", `تم حفظ بيانات ${editing.agent_name} مع أحدث الخصومات بنجاح.`);
      } else {
        flash("error", res.error || "فشل حفظ التعديلات.");
      }
    });
  };

  const handleSendSingle = (entry: PayrollEntryRecord, force: boolean = false) => {
    startTransition(async () => {
      if (Object.keys(draftsRef.current).length > 0 && !isLocked) {
        const ok = await flushAutoSave();
        if (!ok) {
          flash("error", "تعذر حفظ التعديلات قبل إرسال الإيميل.");
          return;
        }
      }
      const res = await sendPayrollEmailSingle(entry.id, force);
      if (res.success) {
        flash("success", `تم إرسال إيميل القبض إلى ${entry.agent_name} بأحدث الخصومات بنجاح.`);
        reload(cycle);
      } else {
        flash("error", res.error || "فشل إرسال الإيميل.");
      }
    });
  };

  const handleSendAll = () => {
    if (!run) return;
    setShowSendAllConfirm(false);
    startTransition(async () => {
      if (Object.keys(draftsRef.current).length > 0 && !isLocked) {
        const ok = await flushAutoSave();
        if (!ok) {
          flash("error", "تعذر حفظ التعديلات قبل الإرسال الجماعي.");
          return;
        }
      }
      const res = await sendPayrollEmailsAll(run.id);
      if (res.success) {
        flash(
          "success",
          `انتهى الإرسال الجماعي (بأحدث الخصومات) — تم الإرسال: ${res.sent} | فشل: ${res.failed} | تم تخطيه: ${res.skipped}`
        );
        reload(cycle);
      } else {
        flash("error", res.error || "فشل الإرسال الجماعي.");
      }
    });
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return entries.filter((e) => {
      if (q) {
        const hay = `${e.agent_name} ${e.agent_email || ""} ${e.agent_code || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (emailFilter === "sent" && !e.email_sent_at) return false;
      if (emailFilter === "unsent" && e.email_sent_at) return false;
      if (emailFilter === "changed" && !e.deductions_changed_after_email) return false;
      return true;
    });
  }, [entries, search, emailFilter]);

  const summary = useMemo(() => {
    let totalNet = 0;
    let totalComm = 0;
    let totalDed = 0;
    let sentCount = 0;
    let readyToSendCount = 0;
    let changedAfterEmailCount = 0;
    for (const raw of entries) {
      const e = getEffectiveEntry(raw);
      totalNet += e.net_salary;
      totalComm += (e.systems_data || []).reduce(
        (s, x) => s + (Number(x.comm_monthly) || 0) + (Number(x.comm_last_month) || 0),
        0
      );
      totalDed += e.total_deductions;
      if (e.deductions_changed_after_email) changedAfterEmailCount++;
      if (e.email_sent_at) sentCount++;
      else if (e.is_active !== false && e.agent_email && Math.floor(e.net_salary) > 0) {
        readyToSendCount++;
      }
    }
    return { totalNet, totalComm, totalDed, sentCount, readyToSendCount, changedAfterEmailCount };
  }, [entries, getEffectiveEntry]);

  const allSystemNumbers = useMemo(() => {
    const set = new Set<number>();
    entries.forEach((e) => (e.systems_data || []).forEach((s) => set.add(s.system)));
    return Array.from(set).sort((a, b) => a - b);
  }, [entries]);

  const exportExcel = async () => {
    // Guarantee all inline edits are saved & deductions are freshly synced before exporting
    if (Object.keys(draftsRef.current).length > 0 && !isLocked) {
      await flushAutoSave();
    }
    const freshEntries = !isLocked ? await syncLiveDeductionsNow(true) : entriesRef.current;
    const q = search.trim().toLowerCase();
    const exportList = freshEntries
      .filter((e) => {
        if (q) {
          const hay = `${e.agent_name} ${e.agent_email || ""} ${e.agent_code || ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        if (emailFilter === "sent" && !e.email_sent_at) return false;
        if (emailFilter === "unsent" && e.email_sent_at) return false;
        if (emailFilter === "changed" && !e.deductions_changed_after_email) return false;
        return true;
      })
      .map(getEffectiveEntry);

    const rows = exportList.map((e) => {
      const base: Record<string, string | number> = {
        "ID Agent": e.agent_code || "",
        "الاسم": e.agent_name,
        "الإيميل": e.agent_email || "",
        "القسم": e.department,
        "الوظيفة": e.job_title,
        "Basic": e.basic,
        "Bonus": e.bonus,
        "Expenses": e.expenses,
        "Team Management": e.team_management,
        "Training": e.training,
      };
      for (const sn of allSystemNumbers) {
        const sys = (e.systems_data || []).find((s) => s.system === sn);
        base[`Leads S-${sn}`] = sys?.leads || 0;
        base[`Comm Monthly S-${sn}`] = sys?.comm_monthly || 0;
        base[`Comm Last Month S-${sn}`] = sys?.comm_last_month || 0;
      }
      base["Gross Earnings"] = e.gross_earnings;
      base["Social Insurance"] = e.social_insurance;
      base["Medical Allowance"] = e.medical_allowance;
      base["الخصومات"] = (e.deductions_snapshot || []).reduce(
        (s, d) => s + (Number(d.amount) || 0),
        0
      );
      base["تفاصيل الخصومات"] = (e.deductions_snapshot || [])
        .map((d) => `${d.label}: ${d.amount}`)
        .join(" | ");
      base["Total Deductions"] = e.total_deductions;
      base["Net Salary"] = e.net_salary;
      base["حالة الإيميل"] = e.email_sent_at
        ? e.deductions_changed_after_email
          ? `⚠️ تغيّر بعد الإرسال (${e.agent_name})`
          : `✅ ${e.agent_name}`
        : "لم يُرسل";
      return base;
    });

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), "الرواتب");
    if (!wb.Workbook) wb.Workbook = {};
    wb.Workbook.Views = [{ RTL: true }];
    XLSX.writeFile(wb, `payroll_${cycle}_to_${cycleEnd}.xlsx`);
  };

  const editPreviewTotals = useMemo(() => {
    if (!editing) return null;
    return calculatePayrollTotals({
      basic: parseFloat(editForm.basic) || 0,
      bonus: parseFloat(editForm.bonus) || 0,
      expenses: parseFloat(editForm.expenses) || 0,
      team_management: parseFloat(editForm.team_management) || 0,
      training: parseFloat(editForm.training) || 0,
      social_insurance: parseFloat(editForm.social_insurance) || 0,
      medical_allowance: parseFloat(editForm.medical_allowance) || 0,
      systems_data: editForm.systems_data,
      deductions_snapshot: editing.deductions_snapshot || [],
    });
  }, [editing, editForm]);

  const cardClass =
    "relative rounded-[24px] bg-brand-card border border-brand-border backdrop-blur-xl p-6 shadow-[0_4px_24px_rgba(0,0,0,0.3)] overflow-hidden";
  const inputClass =
    "w-full bg-[#070814]/80 border border-brand-border/80 rounded-xl px-4 py-2.5 text-xs text-white focus:outline-none focus:border-brand-accent transition-all";

  return (
    <div className="space-y-8 font-cairo relative text-right" dir="rtl">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-4">
          <div className="w-12 h-12 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400 shrink-0 mt-1">
            <Banknote size={24} />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-2xl font-bold text-white">الرواتب (Payroll)</h1>
            <p className="text-sm text-brand-dim leading-relaxed">
              تجميع العمولات من شيت الـ Data مع المرتبات والخصومات (تتحدث تلقائياً ولحظياً)، والحفظ التلقائي للتعديلات وإرسال إيميلات القبض.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap gap-2.5">
          <button
            onClick={() => {
              setSheetUrlInput(settings.sheetUrl);
              setCcEmailInput(settings.ccEmail);
              setShowSettings(true);
            }}
            className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-white/[0.04] border border-brand-border/70 text-white/80 text-xs font-bold hover:bg-white/[0.08] transition-all cursor-pointer"
          >
            <Settings size={15} />
            إعدادات الشيت
          </button>

          {!run && (
            <button
              onClick={handlePrepare}
              disabled={isPending}
              className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-brand-accent/15 border border-brand-accent/40 text-brand-accent text-xs font-bold hover:bg-brand-accent/25 transition-all cursor-pointer disabled:opacity-50"
            >
              <RefreshCw size={15} className={isPending ? "animate-spin" : ""} />
              تجهيز كشف الشهر
            </button>
          )}

          {run && (
            <>
              {!isLocked && (
                <button
                  onClick={handleSyncSheet}
                  disabled={isPending}
                  className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-blue-500/15 border border-blue-500/30 text-blue-400 text-xs font-bold hover:bg-blue-500/25 transition-all cursor-pointer disabled:opacity-50"
                >
                  <FileSpreadsheet size={15} />
                  سحب من شيت Data
                </button>
              )}

              <button
                onClick={exportExcel}
                disabled={isPending}
                className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 text-xs font-bold hover:bg-emerald-500/20 transition-all cursor-pointer disabled:opacity-50"
              >
                <Download size={15} />
                Excel
              </button>

              <button
                onClick={() => setShowLockConfirm(true)}
                disabled={isPending}
                className={`flex items-center gap-2 px-3.5 py-2.5 rounded-xl border text-xs font-bold transition-all cursor-pointer disabled:opacity-50 ${
                  isLocked
                    ? "bg-amber-500/15 border-amber-500/30 text-amber-300 hover:bg-amber-500/25"
                    : "bg-white/[0.04] border-brand-border/70 text-white/80 hover:bg-white/[0.08]"
                }`}
              >
                {isLocked ? <Unlock size={15} /> : <Lock size={15} />}
                {isLocked ? "فتح الدورة للتعديل" : "اعتماد وإغلاق الدورة"}
              </button>

              <button
                onClick={() => setShowSendAllConfirm(true)}
                disabled={isPending || summary.readyToSendCount === 0}
                className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-500 transition-all cursor-pointer disabled:opacity-40"
              >
                <Send size={15} />
                إرسال للجميع ({summary.readyToSendCount})
              </button>
            </>
          )}
        </div>
      </div>

      {/* Toast */}
      {toast && (
        <div
          className={`flex items-center gap-2 px-4 py-3 rounded-xl border text-xs font-semibold ${
            toast.type === "success"
              ? "bg-emerald-500/10 border-emerald-500/20 text-emerald-400"
              : "bg-rose-500/10 border-rose-500/20 text-rose-400"
          }`}
        >
          {toast.type === "success" ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
          {toast.text}
        </div>
      )}

      {/* Locked Archive Banner */}
      {isLocked && run && (
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs">
          <div className="flex items-center gap-2.5">
            <Lock size={16} className="text-amber-400 shrink-0" />
            <span>
              <b>هذه الدورة مغلقة ومعتمدة (أرشيف ثابت)</b> — الخصومات والتعديلات مجمّدة لحماية أرشيف القبض.
              {run.locked_at && (
                <span className="text-amber-300/75 mr-1.5 dir-ltr inline-block">
                  ({new Date(run.locked_at).toLocaleString("en-GB", { timeZone: "Africa/Cairo", dateStyle: "short", timeStyle: "short" })})
                </span>
              )}
            </span>
          </div>
          <button
            onClick={() => setShowLockConfirm(true)}
            className="px-3 py-1.5 rounded-lg bg-amber-500/20 border border-amber-500/40 text-amber-200 font-bold hover:bg-amber-500/30 cursor-pointer"
          >
            فتح للتعديل
          </button>
        </div>
      )}

      {/* Post-email changed warning banner */}
      {!isLocked && summary.changedAfterEmailCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs">
          <div className="flex items-center gap-2">
            <AlertTriangle size={15} className="text-amber-400 shrink-0" />
            <span>
              يوجد <b>{summary.changedAfterEmailCount}</b> موظف تغيّرت خصوماتهم أو رواتبهم بعد إرسال إيميل القبض — يُنصح بمراجعتهم وإعادة إرسال الإيميل.
            </span>
          </div>
          <button
            onClick={() => setEmailFilter(emailFilter === "changed" ? "all" : "changed")}
            className="px-3 py-1 rounded-lg bg-amber-500/20 border border-amber-500/40 text-amber-200 font-bold hover:bg-amber-500/30 cursor-pointer"
          >
            {emailFilter === "changed" ? "عرض الجميع" : "عرض المتغيّرين فقط"}
          </button>
        </div>
      )}

      {/* Cycle selector + Live sync status */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          {cycles.map((c, idx) => (
            <button
              key={c}
              onClick={() => reload(c)}
              className={`px-4 py-2 rounded-xl border text-xs font-bold transition-all cursor-pointer ${
                c === cycle
                  ? "bg-brand-accent/15 border-brand-accent text-brand-accent"
                  : "bg-white/[0.02] border-brand-border/60 text-white/60 hover:text-white"
              }`}
            >
              {idx === 0 ? "الدورة الحالية" : idx === 1 ? "الدورة السابقة" : c}
            </button>
          ))}
          <span className="text-xs text-brand-dim dir-ltr">
            {cycle} → {cycleEnd}
          </span>
          {run && (
            <span className="text-[11px] px-2.5 py-1 rounded-full bg-white/5 border border-brand-border/60 text-white/70">
              {run.label}
            </span>
          )}
          {isPending && <Loader2 size={16} className="animate-spin text-brand-accent" />}
        </div>

        {/* Live deductions sync badge */}
        {run && !isLocked && (
          <button
            type="button"
            onClick={() => void syncLiveDeductionsNow(false)}
            disabled={isLiveSyncing}
            title="تحديث الخصومات فوراً الآن"
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-emerald-500/10 border border-emerald-500/25 text-emerald-300 text-[11px] font-semibold hover:bg-emerald-500/20 transition-all cursor-pointer disabled:opacity-60"
          >
            <span
              className={`w-2 h-2 rounded-full bg-emerald-400 ${
                isLiveSyncing ? "animate-ping" : "animate-pulse"
              }`}
            />
            <span>
              {isLiveSyncing
                ? "جاري فحص الخصومات..."
                : `مزامنة الخصومات تلقائية${lastLiveSyncAt ? ` (${fmtCairoTime(lastLiveSyncAt)})` : ""}`}
            </span>
          </button>
        )}
      </div>

      {/* Summary cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
        <div className={cardClass}>
          <div className="w-11 h-11 rounded-2xl bg-emerald-500/10 border border-brand-border text-emerald-400 flex items-center justify-center mb-4">
            <Banknote size={20} />
          </div>
          <h3 className="text-xs font-semibold text-brand-dim">إجمالي صافي الرواتب</h3>
          <p className="mt-2 text-2xl font-extrabold text-white font-mono">
            {fmtMoney(summary.totalNet)}{" "}
            <span className="text-xs font-normal text-brand-dim font-cairo">جنيه</span>
          </p>
        </div>

        <div className={cardClass}>
          <div className="w-11 h-11 rounded-2xl bg-brand-accent/10 border border-brand-border text-brand-accent flex items-center justify-center mb-4">
            <Coins size={20} />
          </div>
          <h3 className="text-xs font-semibold text-brand-dim">إجمالي العمولات</h3>
          <p className="mt-2 text-2xl font-extrabold text-white font-mono">
            {fmtMoney(summary.totalComm)}{" "}
            <span className="text-xs font-normal text-brand-dim font-cairo">جنيه</span>
          </p>
        </div>

        <div className={cardClass}>
          <div className="w-11 h-11 rounded-2xl bg-rose-500/10 border border-brand-border text-rose-400 flex items-center justify-center mb-4">
            <TrendingDown size={20} />
          </div>
          <h3 className="text-xs font-semibold text-brand-dim">إجمالي الخصومات والتأمينات</h3>
          <p className="mt-2 text-2xl font-extrabold text-white font-mono">
            {fmtMoney(summary.totalDed)}{" "}
            <span className="text-xs font-normal text-brand-dim font-cairo">جنيه</span>
          </p>
        </div>

        <div className={cardClass}>
          <div className="w-11 h-11 rounded-2xl bg-blue-500/10 border border-brand-border text-blue-400 flex items-center justify-center mb-4">
            <Users size={20} />
          </div>
          <h3 className="text-xs font-semibold text-brand-dim">حالة إرسال الإيميلات</h3>
          <p className="mt-2 text-2xl font-extrabold text-white font-mono">
            {summary.sentCount}{" "}
            <span className="text-xs font-normal text-brand-dim font-cairo">
              من {entries.length} موظف
            </span>
          </p>
        </div>
      </div>

      {/* Empty state if run not created yet */}
      {!run ? (
        <div className="rounded-[24px] bg-brand-card border border-brand-border p-12 text-center space-y-4">
          <p className="text-sm text-white/80 font-semibold">
            لم يتم تجهيز كشف رواتب لهذه الدورة ({cycle} → {cycleEnd}) بعد.
          </p>
          <p className="text-xs text-brand-dim">
            اضغط على الزر أدناه لإنشاء الكشف وسحب الموظفين والخصومات الفعّالة تلقائياً، ثم اسحب العمولات من شيت Data.
          </p>
          <button
            onClick={handlePrepare}
            disabled={isPending}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-brand-accent text-white text-xs font-bold hover:opacity-90 cursor-pointer"
          >
            <RefreshCw size={15} />
            تجهيز كشف الشهر الآن
          </button>
        </div>
      ) : (
        <>
          {/* Filter + Auto-Save Status Bar */}
          <div className="backdrop-blur-xl bg-brand-card/95 border border-brand-border/55 p-5 rounded-[24px] space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="relative w-full sm:w-[320px]">
                <Search size={14} className="absolute right-4 top-1/2 -translate-y-1/2 text-white/30" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="ابحث بالاسم أو الكود أو الإيميل..."
                  className={`${inputClass} pr-10`}
                />
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                {(["all", "unsent", "sent", "changed"] as const).map((f) => {
                  if (f === "changed" && summary.changedAfterEmailCount === 0) return null;
                  return (
                    <button
                      key={f}
                      onClick={() => setEmailFilter(f)}
                      className={`px-3 py-1.5 rounded-lg border font-semibold cursor-pointer ${
                        emailFilter === f
                          ? "bg-brand-accent/15 border-brand-accent text-brand-accent"
                          : "border-brand-border/60 text-white/60 hover:text-white"
                      }`}
                    >
                      {f === "all"
                        ? "الكل"
                        : f === "unsent"
                        ? "لم يُرسل"
                        : f === "sent"
                        ? "تم الإرسال"
                        : `تغيّر بعد الإرسال (${summary.changedAfterEmailCount})`}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Auto-Save Status Strip */}
            {!isLocked && (
              <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-white/[0.06] text-[11px]">
                <div className="flex flex-wrap items-center gap-3">
                  {saveStatus === "saving" ? (
                    <span className="inline-flex items-center gap-1.5 text-brand-accent font-bold">
                      <Loader2 size={13} className="animate-spin" />
                      جاري الحفظ التلقائي للتعديلات...
                    </span>
                  ) : saveStatus === "pending" && dirtyIds.length > 0 ? (
                    <span className="inline-flex items-center gap-1.5 text-amber-300 font-bold">
                      <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
                      سيتم حفظ تعديلات {dirtyIds.length} موظف تلقائياً...
                    </span>
                  ) : saveStatus === "error" ? (
                    <span className="inline-flex items-center gap-1.5 text-rose-400 font-bold">
                      <AlertCircle size={13} />
                      {saveError || "فشل الحفظ التلقائي"}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 text-emerald-400/90 font-semibold">
                      <CheckCircle2 size={14} />
                      {lastSavedAt
                        ? `تم الحفظ التلقائي (${fmtCairoTime(lastSavedAt)})`
                        : "الحفظ التلقائي مفعّل — أي تعديل يُحفظ مباشرة في قاعدة البيانات"}
                    </span>
                  )}

                  {(saveStatus === "pending" || saveStatus === "error") && dirtyIds.length > 0 && (
                    <div className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void flushAutoSave()}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-brand-accent/20 border border-brand-accent/40 text-brand-accent font-bold hover:bg-brand-accent/30 cursor-pointer"
                      >
                        <Save size={11} />
                        حفظ الآن
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
                          setDrafts({});
                          draftsRef.current = {};
                          setSaveStatus("idle");
                          setSaveError(null);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-brand-border/60 text-white/60 hover:text-white cursor-pointer"
                      >
                        <RotateCcw size={11} />
                        تراجع
                      </button>
                    </div>
                  )}
                </div>

                <label className="flex items-center gap-2 text-white/70 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={bulkSaveDefaults}
                    onChange={(e) => setBulkSaveDefaults(e.target.checked)}
                    className="accent-purple-500"
                  />
                  حفظ Basic والتأمينات والبدل الطبي كافتراضي للشهور القادمة
                </label>
              </div>
            )}
          </div>

          {/* Payroll table */}
          <div className="rounded-[24px] bg-brand-card border border-brand-border overflow-hidden shadow-xl">
            <div className="overflow-x-auto">
              <table className="w-full text-xs border-collapse">
                <thead>
                  <tr className="border-b-2 border-white/15">
                    <th className="py-3.5 px-4 text-right font-bold text-white/90 bg-white/[0.04] border-l border-white/[0.07] min-w-[180px]">
                      الموظف
                    </th>
                    <th className="py-3.5 px-2 text-center font-bold text-emerald-300 bg-emerald-500/[0.12] border-l border-white/[0.07]">
                      Basic
                    </th>
                    <th className="py-3.5 px-2 text-center font-bold text-sky-300 bg-sky-500/[0.12] border-l border-white/[0.07]">
                      Bonus
                    </th>
                    <th className="py-3.5 px-2 text-center font-bold text-amber-300 bg-amber-500/[0.12] border-l border-white/[0.07]">
                      Expenses
                    </th>
                    <th className="py-3.5 px-2 text-center font-bold text-indigo-300 bg-indigo-500/[0.12] border-l border-white/[0.07]">
                      Team Mgmt
                    </th>
                    <th className="py-3.5 px-2 text-center font-bold text-teal-300 bg-teal-500/[0.12] border-l border-white/[0.07]">
                      Training
                    </th>
                    <th className="py-3.5 px-2 text-center font-bold text-rose-300 bg-rose-500/[0.14] border-l border-white/[0.07]">
                      تأمينات (-)
                    </th>
                    <th className="py-3.5 px-2 text-center font-bold text-orange-300 bg-orange-500/[0.14] border-l border-white/[0.07]">
                      طبي (-)
                    </th>
                    <th className="py-3.5 px-3 text-right font-bold text-violet-300 bg-violet-500/[0.14] border-l border-white/[0.07]">
                      العمولات
                    </th>
                    <th className="py-3.5 px-3 text-right font-bold text-red-300 bg-red-500/[0.14] border-l border-white/[0.07]">
                      الخصومات
                    </th>
                    <th className="py-3.5 px-3 text-right font-bold text-emerald-300 bg-emerald-500/[0.18] border-l border-white/[0.07]">
                      الصافي (Net)
                    </th>
                    <th className="py-3.5 px-3 text-right font-bold text-white/80 bg-white/[0.04] border-l border-white/[0.07]">
                      الإيميل
                    </th>
                    <th className="py-3.5 px-4 text-left font-bold text-white/80 bg-white/[0.04]">
                      إجراءات
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.length === 0 && (
                    <tr>
                      <td colSpan={13} className="py-10 text-center text-brand-dim">
                        لا توجد نتائج مطابقة.
                      </td>
                    </tr>
                  )}
                  {filtered.map((raw) => {
                    const e = getEffectiveEntry(raw);
                    const isDirty = Boolean(drafts[raw.id]);
                    const d = drafts[raw.id] || entryToDraft(raw);
                    const commSum = (e.systems_data || []).reduce(
                      (s, x) => s + (Number(x.comm_monthly) || 0) + (Number(x.comm_last_month) || 0),
                      0
                    );
                    const activeSystems = (e.systems_data || []).map((s) => `S${s.system}`).join(", ");
                    const dedItems = e.deductions_snapshot || [];
                    const dedItemsTotal = round1(
                      dedItems.reduce((s, item) => s + (Number(item.amount) || 0), 0)
                    );
                    const fixedDedTotal = round1(
                      (Number(e.social_insurance) || 0) + (Number(e.medical_allowance) || 0)
                    );
                    const dedTooltip =
                      dedItems.length > 0
                        ? dedItems.map((x) => `${x.label}: ${fmtMoney(x.amount)} ج`).join("\n")
                        : "لا توجد خصومات تأخير أو يدوية";

                    const inlineCols: { field: InlineField; tdBg: string; ringFocus: string }[] = [
                      { field: "basic", tdBg: "bg-emerald-500/[0.045]", ringFocus: "focus:border-emerald-400" },
                      { field: "bonus", tdBg: "bg-sky-500/[0.045]", ringFocus: "focus:border-sky-400" },
                      { field: "expenses", tdBg: "bg-amber-500/[0.045]", ringFocus: "focus:border-amber-400" },
                      { field: "team_management", tdBg: "bg-indigo-500/[0.045]", ringFocus: "focus:border-indigo-400" },
                      { field: "training", tdBg: "bg-teal-500/[0.045]", ringFocus: "focus:border-teal-400" },
                      { field: "social_insurance", tdBg: "bg-rose-500/[0.055]", ringFocus: "focus:border-rose-400" },
                      { field: "medical_allowance", tdBg: "bg-orange-500/[0.055]", ringFocus: "focus:border-orange-400" },
                    ];

                    return (
                      <tr
                        key={e.id}
                        className={`border-b border-white/[0.1] transition-colors text-white/90 ${
                          isDirty
                            ? "bg-amber-500/[0.08]"
                            : "even:bg-white/[0.015] hover:bg-white/[0.04]"
                        }`}
                      >
                        <td className="py-3 px-4 border-l border-white/[0.06]">
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-white whitespace-nowrap">{e.agent_name}</span>
                            {e.agent_code && (
                              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/10 text-white/70">
                                {e.agent_code}
                              </span>
                            )}
                            {isDirty && (
                              <span
                                className="w-2 h-2 rounded-full bg-amber-400 shrink-0 animate-pulse"
                                title="جاري الحفظ التلقائي..."
                              />
                            )}
                          </div>
                          <div className="text-[10px] text-brand-dim dir-ltr text-right mt-0.5 truncate max-w-[180px]">
                            {e.agent_email || "بدون إيميل"}
                          </div>
                        </td>

                        {inlineCols.map(({ field, tdBg, ringFocus }) => (
                          <td
                            key={field}
                            className={`py-2.5 px-1.5 text-center border-l border-white/[0.06] ${tdBg}`}
                          >
                            <input
                              type="number"
                              min="0"
                              step="0.1"
                              disabled={isLocked}
                              value={d[field]}
                              onChange={(ev) => updateInlineField(raw, field, ev.target.value)}
                              onBlur={handleInlineBlur}
                              className={`w-[76px] bg-[#070814]/80 border border-white/[0.12] rounded-lg px-2 py-1.5 text-xs font-mono text-white text-center dir-ltr focus:outline-none focus:bg-[#0d1022] transition-all disabled:opacity-55 disabled:cursor-not-allowed ${ringFocus}`}
                            />
                          </td>
                        ))}

                        <td className="py-3 px-3 whitespace-nowrap border-l border-white/[0.06] bg-violet-500/[0.055]">
                          <div className="font-mono text-violet-300 font-bold">
                            {fmtMoney(commSum)}
                          </div>
                          {activeSystems && (
                            <div className="text-[10px] text-violet-200/60 dir-ltr text-right">
                              {activeSystems}
                            </div>
                          )}
                        </td>
                        <td
                          className="py-3 px-3 whitespace-nowrap border-l border-white/[0.06] bg-red-500/[0.055]"
                          title={dedTooltip}
                        >
                          <div
                            className={`font-mono font-bold ${
                              dedItemsTotal > 0 ? "text-rose-400" : "text-white/45"
                            }`}
                          >
                            {fmtMoney(dedItemsTotal)}
                          </div>
                          {dedItems.length > 0 && (
                            <div className="text-[10px] text-rose-200/70">
                              {dedItems.length} {dedItems.length === 1 ? "بند" : "بنود"}
                            </div>
                          )}
                          {fixedDedTotal > 0 && (
                            <div className="text-[9px] text-white/45">
                              إجمالي: {fmtMoney(e.total_deductions)}
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-3 font-mono font-extrabold text-emerald-300 text-sm whitespace-nowrap border-l border-white/[0.06] bg-emerald-500/[0.08]">
                          {fmtMoney(e.net_salary)}
                        </td>
                        <td className="py-3 px-3 whitespace-nowrap border-l border-white/[0.06]">
                          {e.email_sent_at ? (
                            <div className="space-y-1">
                              <span
                                className="inline-flex items-center gap-1 text-emerald-400 text-[11px]"
                                title={new Date(e.email_sent_at).toLocaleString("en-GB", {
                                  timeZone: "Africa/Cairo",
                                })}
                              >
                                <Mail size={13} /> تم الإرسال
                              </span>
                              {e.deductions_changed_after_email && (
                                <div
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[10px] font-bold"
                                  title="حدث تعديل في الخصومات أو الراتب بعد إرسال الإيميل — يُنصح بإعادة الإرسال"
                                >
                                  <AlertTriangle size={10} />
                                  تغيّر بعد الإرسال
                                </div>
                              )}
                            </div>
                          ) : e.email_error ? (
                            <span
                              className="inline-flex items-center gap-1 text-rose-400 text-[11px]"
                              title={e.email_error}
                            >
                              <MailX size={13} /> فشل
                            </span>
                          ) : (
                            <span className="text-brand-dim text-[11px]">لم يُرسل</span>
                          )}
                        </td>
                        <td className="py-3 px-4">
                          <div className="flex items-center justify-end gap-1.5">
                            {!isLocked && (
                              <button
                                onClick={() => openEdit(raw)}
                                title="تعديل كل التفاصيل (الأنظمة والبيانات)"
                                className="p-2 rounded-lg border border-brand-border/60 text-white/70 hover:text-white hover:bg-white/5 cursor-pointer"
                              >
                                <Edit3 size={13} />
                              </button>
                            )}
                            <button
                              onClick={() => setPreviewEntry(e)}
                              title="معاينة الإيميل"
                              className="p-2 rounded-lg border border-brand-border/60 text-blue-400 hover:bg-blue-500/10 cursor-pointer"
                            >
                              <Eye size={13} />
                            </button>
                            <button
                              onClick={() => handleSendSingle(raw, !!raw.email_sent_at)}
                              disabled={isPending || !raw.agent_email || raw.is_active === false}
                              title={
                                raw.is_active === false
                                  ? "الموظف موقوف"
                                  : raw.email_sent_at
                                  ? "إعادة إرسال الإيميل"
                                  : "إرسال الإيميل"
                              }
                              className="p-2 rounded-lg border border-emerald-500/30 text-emerald-400 hover:bg-emerald-500/10 cursor-pointer disabled:opacity-40"
                            >
                              <Send size={13} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* Settings Modal */}
      {showSettings && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
          <div className="w-full max-w-lg rounded-[24px] bg-[#0c0e18] border border-brand-border p-6 space-y-5">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-white">إعدادات شيت الرواتب والإيميل</h3>
              <button onClick={() => setShowSettings(false)} className="text-white/40 hover:text-white cursor-pointer">
                <X size={18} />
              </button>
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs text-brand-dim">
                رابط Web App الخاص بسحب تاب Data (من Google Apps Script)
              </label>
              <input
                value={sheetUrlInput}
                onChange={(e) => setSheetUrlInput(e.target.value)}
                placeholder="https://script.google.com/macros/s/.../exec"
                className={`${inputClass} dir-ltr text-left`}
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs text-brand-dim">إيميل النسخة (CC) عند إرسال القبض</label>
              <input
                value={ccEmailInput}
                onChange={(e) => setCcEmailInput(e.target.value)}
                placeholder="Markelgendy4@gmail.com"
                className={`${inputClass} dir-ltr text-left`}
              />
            </div>

            <div className="flex justify-end gap-3 pt-2">
              <button
                onClick={() => setShowSettings(false)}
                className="px-4 py-2 rounded-xl border border-brand-border/60 text-xs text-white/70 cursor-pointer"
              >
                إلغاء
              </button>
              <button
                onClick={handleSaveSettings}
                disabled={isPending}
                className="px-4 py-2 rounded-xl bg-brand-accent text-white text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                حفظ الإعدادات
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Entry Modal */}
      {editing && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <div className="w-full max-w-3xl max-h-[92vh] flex flex-col rounded-[24px] bg-[#0c0e18] border border-brand-border shadow-2xl overflow-hidden">
            {/* Modal Header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-brand-border/50 bg-white/[0.02]">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-brand-accent/15 border border-brand-accent/30 flex items-center justify-center text-brand-accent">
                  <Edit3 size={18} />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">تعديل راتب: {editing.agent_name}</h3>
                  <p className="text-[11px] text-brand-dim dir-ltr text-right">
                    {editing.agent_email || "بدون بريد إلكتروني"}
                  </p>
                </div>
              </div>
              <button
                onClick={() => setEditing(null)}
                className="p-2 rounded-xl text-white/40 hover:text-white hover:bg-white/5 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            {/* Modal Scrollable Body */}
            <div className="p-6 space-y-5 overflow-y-auto flex-1">
              {/* Section 1: Employee Info */}
              <div className="rounded-2xl bg-white/[0.02] border border-brand-border/50 p-4 space-y-4">
                <div className="flex items-center gap-2 text-xs font-bold text-white/90">
                  <Briefcase size={15} className="text-brand-accent" />
                  <span>بيانات الموظف الأساسية</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-1.5 text-xs text-brand-dim font-medium">
                      <Hash size={13} className="text-brand-accent/80" />
                      كود الموظف (ID Agent)
                    </label>
                    <input
                      value={editForm.agent_code}
                      onChange={(e) => setEditForm({ ...editForm, agent_code: e.target.value })}
                      placeholder="مثال: ASSP"
                      className={`${inputClass} dir-ltr text-left font-mono`}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-1.5 text-xs text-brand-dim font-medium">
                      <Building2 size={13} className="text-brand-accent/80" />
                      القسم (Department)
                    </label>
                    <input
                      value={editForm.department}
                      onChange={(e) => setEditForm({ ...editForm, department: e.target.value })}
                      placeholder="Marketing"
                      className={inputClass}
                    />
                  </div>
                  <div className="space-y-1.5 sm:col-span-2">
                    <label className="flex items-center gap-1.5 text-xs text-brand-dim font-medium">
                      <Briefcase size={13} className="text-brand-accent/80" />
                      المسمى الوظيفي (Title)
                    </label>
                    <input
                      value={editForm.job_title}
                      onChange={(e) => setEditForm({ ...editForm, job_title: e.target.value })}
                      placeholder="Agent"
                      className={inputClass}
                    />
                  </div>
                </div>
              </div>

              {/* Section 2: Earnings */}
              <div className="rounded-2xl bg-emerald-500/[0.03] border border-emerald-500/20 p-4 space-y-4">
                <div className="flex items-center gap-2 text-xs font-bold text-emerald-400">
                  <Wallet size={15} />
                  <span>المستحقات والإضافات (Earnings)</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-1.5 text-xs text-brand-dim font-medium">
                      <Wallet size={13} className="text-emerald-400" />
                      المرتب الأساسي (Basic Salary)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="0.1"
                      value={editForm.basic}
                      onChange={(e) => setEditForm({ ...editForm, basic: e.target.value })}
                      className={`${inputClass} font-mono dir-ltr text-left`}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-1.5 text-xs text-brand-dim font-medium">
                      <Gift size={13} className="text-emerald-400" />
                      البونص (Bonus)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="0.1"
                      value={editForm.bonus}
                      onChange={(e) => setEditForm({ ...editForm, bonus: e.target.value })}
                      className={`${inputClass} font-mono dir-ltr text-left`}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-1.5 text-xs text-brand-dim font-medium">
                      <Receipt size={13} className="text-emerald-400" />
                      المصاريف (Expenses)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="0.1"
                      value={editForm.expenses}
                      onChange={(e) => setEditForm({ ...editForm, expenses: e.target.value })}
                      className={`${inputClass} font-mono dir-ltr text-left`}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-1.5 text-xs text-brand-dim font-medium">
                      <Users size={13} className="text-emerald-400" />
                      إدارة الفريق (Team Management)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="0.1"
                      value={editForm.team_management}
                      onChange={(e) => setEditForm({ ...editForm, team_management: e.target.value })}
                      className={`${inputClass} font-mono dir-ltr text-left`}
                    />
                  </div>
                  <div className="space-y-1.5 sm:col-span-2">
                    <label className="flex items-center gap-1.5 text-xs text-brand-dim font-medium">
                      <GraduationCap size={13} className="text-emerald-400" />
                      التدريب والبدلات (Training & Allowances)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="0.1"
                      value={editForm.training}
                      onChange={(e) => setEditForm({ ...editForm, training: e.target.value })}
                      className={`${inputClass} font-mono dir-ltr text-left`}
                    />
                  </div>
                </div>
              </div>

              {/* Section 3: Fixed Deductions */}
              <div className="rounded-2xl bg-rose-500/[0.03] border border-rose-500/20 p-4 space-y-4">
                <div className="flex items-center gap-2 text-xs font-bold text-rose-400">
                  <MinusCircle size={15} />
                  <span>الاستقطاعات الثابتة (تُخصم من الصافي)</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-1.5 text-xs text-brand-dim font-medium">
                      <ShieldCheck size={13} className="text-rose-400" />
                      التأمينات الاجتماعية (Social Insurance)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="0.1"
                      value={editForm.social_insurance}
                      onChange={(e) => setEditForm({ ...editForm, social_insurance: e.target.value })}
                      className={`${inputClass} font-mono dir-ltr text-left`}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-1.5 text-xs text-brand-dim font-medium">
                      <HeartPulse size={13} className="text-rose-400" />
                      البدل الطبي (Medical Allowance)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="0.1"
                      value={editForm.medical_allowance}
                      onChange={(e) => setEditForm({ ...editForm, medical_allowance: e.target.value })}
                      className={`${inputClass} font-mono dir-ltr text-left`}
                    />
                  </div>
                </div>
              </div>

              {/* Section 4: Systems & Commissions */}
              <div className="rounded-2xl bg-white/[0.02] border border-brand-border/50 p-4 space-y-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs font-bold text-brand-accent">
                    <Layers size={15} />
                    <span>الليدز والعمولات حسب السيستم</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const nextNum =
                        editForm.systems_data.length > 0
                          ? Math.max(...editForm.systems_data.map((s) => s.system)) + 1
                          : 1;
                      setEditForm({
                        ...editForm,
                        systems_data: [
                          ...editForm.systems_data,
                          { system: nextNum, leads: 0, comm_monthly: 0, comm_last_month: 0 },
                        ],
                      });
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-brand-accent/15 border border-brand-accent/30 text-brand-accent text-xs font-bold hover:bg-brand-accent/25 cursor-pointer"
                  >
                    <Plus size={13} /> إضافة سيستم جديد
                  </button>
                </div>

                {editForm.systems_data.length === 0 ? (
                  <p className="text-xs text-brand-dim text-center py-4">
                    لا توجد عمولات أنظمة مسجلة — اضغط (سحب من شيت Data) أو أضف سيستم يدوياً.
                  </p>
                ) : (
                  <div className="space-y-3">
                    {editForm.systems_data.map((s, idx) => {
                      const sysTotalComm = round1(
                        (Number(s.comm_monthly) || 0) + (Number(s.comm_last_month) || 0)
                      );
                      return (
                        <div
                          key={idx}
                          className="rounded-xl bg-[#070814]/80 border border-brand-border/60 p-4 space-y-3"
                        >
                          <div className="flex items-center justify-between border-b border-brand-border/30 pb-2.5">
                            <div className="flex items-center gap-2.5">
                              <span className="px-2.5 py-1 rounded-lg bg-brand-accent/15 border border-brand-accent/30 text-brand-accent text-xs font-extrabold font-mono">
                                System S-{s.system}
                              </span>
                              <span className="text-[11px] text-brand-dim">
                                إجمالي عمولة السيستم:{" "}
                                <b className="text-emerald-400 font-mono">{fmtMoney(sysTotalComm)} ج.م</b>
                              </span>
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                setEditForm({
                                  ...editForm,
                                  systems_data: editForm.systems_data.filter((_, i) => i !== idx),
                                })
                              }
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-rose-400 hover:bg-rose-500/10 text-[11px] font-semibold cursor-pointer"
                            >
                              <Trash2 size={12} /> حذف السيستم
                            </button>
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                            <div className="space-y-1">
                              <label className="flex items-center gap-1.5 text-[11px] text-brand-dim font-medium">
                                <Hash size={12} className="text-white/50" />
                                رقم السيستم (System #)
                              </label>
                              <input
                                type="number"
                                min="1"
                                value={s.system}
                                onChange={(e) => {
                                  const arr = [...editForm.systems_data];
                                  arr[idx] = { ...s, system: Number(e.target.value) || 1 };
                                  setEditForm({ ...editForm, systems_data: arr });
                                }}
                                className={`${inputClass} font-mono dir-ltr text-left`}
                              />
                            </div>

                            <div className="space-y-1">
                              <label className="flex items-center gap-1.5 text-[11px] text-brand-dim font-medium">
                                <BarChart3 size={12} className="text-blue-400" />
                                إجمالي الليدز (Total Leads)
                              </label>
                              <input
                                type="number"
                                step="0.1"
                                value={s.leads}
                                onChange={(e) => {
                                  const arr = [...editForm.systems_data];
                                  arr[idx] = { ...s, leads: round1(parseFloat(e.target.value) || 0) };
                                  setEditForm({ ...editForm, systems_data: arr });
                                }}
                                className={`${inputClass} font-mono dir-ltr text-left`}
                              />
                            </div>

                            <div className="space-y-1">
                              <label className="flex items-center gap-1.5 text-[11px] text-brand-dim font-medium">
                                <Coins size={12} className="text-emerald-400" />
                                عمولة الشهر الحالي (Comm. Monthly)
                              </label>
                              <input
                                type="number"
                                step="0.1"
                                value={s.comm_monthly}
                                onChange={(e) => {
                                  const arr = [...editForm.systems_data];
                                  arr[idx] = {
                                    ...s,
                                    comm_monthly: round1(parseFloat(e.target.value) || 0),
                                  };
                                  setEditForm({ ...editForm, systems_data: arr });
                                }}
                                className={`${inputClass} font-mono dir-ltr text-left`}
                              />
                            </div>

                            <div className="space-y-1">
                              <label className="flex items-center gap-1.5 text-[11px] text-brand-dim font-medium">
                                <History size={12} className="text-amber-400" />
                                عمولة الشهر السابق (Last Month)
                              </label>
                              <input
                                type="number"
                                step="0.1"
                                value={s.comm_last_month}
                                onChange={(e) => {
                                  const arr = [...editForm.systems_data];
                                  arr[idx] = {
                                    ...s,
                                    comm_last_month: round1(parseFloat(e.target.value) || 0),
                                  };
                                  setEditForm({ ...editForm, systems_data: arr });
                                }}
                                className={`${inputClass} font-mono dir-ltr text-left`}
                              />
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Section 5: Live deductions snapshot */}
              <div className="rounded-2xl bg-white/[0.02] border border-brand-border/50 p-4 space-y-2.5">
                <div className="flex items-center gap-2 text-xs font-bold text-white/90">
                  <TrendingDown size={15} className="text-rose-400" />
                  <span>الخصومات المسحوبة تلقائياً من صفحة الخصومات</span>
                </div>
                {editing.deductions_snapshot.length === 0 ? (
                  <p className="text-xs text-brand-dim">لا توجد خصومات فعّالة لهذا الموظف في هذه الدورة.</p>
                ) : (
                  <div className="space-y-1.5">
                    {editing.deductions_snapshot.map((d, i) => (
                      <div
                        key={i}
                        className="flex items-center justify-between text-xs bg-[#070814]/70 border border-brand-border/40 px-3.5 py-2 rounded-xl"
                      >
                        <span className="text-white/85">{d.label}</span>
                        <span className="font-mono text-rose-400 font-bold">{fmtMoney(d.amount)} جنيه</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <label className="flex items-center gap-2.5 text-xs text-white/80 cursor-pointer select-none px-1">
                <input
                  type="checkbox"
                  checked={editForm.saveAsDefaults}
                  onChange={(e) => setEditForm({ ...editForm, saveAsDefaults: e.target.checked })}
                  className="accent-purple-500 w-4 h-4"
                />
                حفظ (كود الموظف، القسم، الوظيفة، المرتب الأساسي، التأمينات، البدل الطبي) كقيم افتراضية للشهور القادمة
              </label>
            </div>

            {/* Sticky Footer */}
            <div className="px-6 py-4 border-t border-brand-border/50 bg-[#080a12] space-y-3">
              {editPreviewTotals && (
                <div className="grid grid-cols-3 gap-3 bg-white/[0.03] border border-brand-border/50 rounded-xl p-3 text-center">
                  <div>
                    <div className="text-[11px] text-brand-dim">إجمالي المستحقات (Gross)</div>
                    <div className="text-sm font-mono font-bold text-white mt-0.5">
                      {fmtMoney(editPreviewTotals.grossEarnings)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-brand-dim">إجمالي الخصومات</div>
                    <div className="text-sm font-mono font-bold text-rose-400 mt-0.5">
                      {fmtMoney(editPreviewTotals.totalDeductions)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-brand-dim">صافي الراتب (Net)</div>
                    <div className="text-base font-mono font-extrabold text-emerald-400 mt-0.5">
                      {fmtMoney(editPreviewTotals.netSalary)}
                    </div>
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-3">
                <button
                  onClick={() => setEditing(null)}
                  className="px-5 py-2.5 rounded-xl border border-brand-border/60 text-xs font-semibold text-white/70 hover:text-white cursor-pointer"
                >
                  إلغاء
                </button>
                <button
                  onClick={handleSaveEdit}
                  disabled={isPending}
                  className="px-6 py-2.5 rounded-xl bg-brand-accent text-white text-xs font-bold hover:opacity-90 cursor-pointer disabled:opacity-50"
                >
                  {isPending ? "جاري الحفظ..." : "حفظ التعديلات"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Email Preview Modal */}
      {previewEntry && run && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <div className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-[24px] bg-[#0c0e18] border border-brand-border overflow-hidden">
            <div className="flex items-center justify-between px-6 py-4 border-b border-brand-border/50">
              <div>
                <h3 className="text-sm font-bold text-white">معاينة إيميل القبض — {previewEntry.agent_name}</h3>
                <p className="text-[11px] text-brand-dim dir-ltr text-right">
                  To: {previewEntry.agent_email || "—"} | CC: {settings.ccEmail}
                </p>
              </div>
              <button onClick={() => setPreviewEntry(null)} className="text-white/40 hover:text-white cursor-pointer">
                <X size={18} />
              </button>
            </div>
            <div className="p-4 bg-white overflow-y-auto flex-1" dir="ltr">
              <iframe
                title="Payslip Preview"
                srcDoc={buildPayslipHtml(previewEntry, run.label)}
                className="w-full min-h-[540px] border-0"
              />
            </div>
            <div className="flex justify-end gap-3 px-6 py-4 border-t border-brand-border/50">
              <button
                onClick={() => setPreviewEntry(null)}
                className="px-4 py-2 rounded-xl border border-brand-border/60 text-xs text-white/70 cursor-pointer"
              >
                إغلاق
              </button>
              <button
                onClick={() => {
                  const target = previewEntry;
                  setPreviewEntry(null);
                  handleSendSingle(target, !!target.email_sent_at);
                }}
                disabled={isPending || !previewEntry.agent_email || previewEntry.is_active === false}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-500 cursor-pointer disabled:opacity-40"
              >
                <Send size={13} />
                {previewEntry.email_sent_at ? "إعادة إرسال الآن" : "إرسال الإيميل الآن"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Lock / Unlock Confirmation Modal */}
      {showLockConfirm && run && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-[24px] bg-[#0c0e18] border border-brand-border p-6 space-y-4">
            <h3 className="text-base font-bold text-white flex items-center gap-2">
              {isLocked ? (
                <>
                  <Unlock size={18} className="text-amber-400" />
                  تأكيد فتح دورة الرواتب
                </>
              ) : (
                <>
                  <Lock size={18} className="text-brand-accent" />
                  تأكيد اعتماد وإغلاق الدورة
                </>
              )}
            </h3>
            <p className="text-xs text-brand-dim leading-relaxed">
              {isLocked ? (
                <>
                  سيتم إعادة فتح دورة <b className="text-white">{run.label}</b> ({cycle} → {cycleEnd}) للسماح بالتعديل وتحديث الخصومات تلقائياً من جديد.
                </>
              ) : (
                <>
                  عند اعتماد وإغلاق دورة <b className="text-white">{run.label}</b> ({cycle} → {cycleEnd})، سيتم سحب آخر الخصومات وتجميد كل الأرقام كأرشيف ثابت، ومنع إضافة أو إلغاء أي خصم في هذه الدورة لحماية حسابات القبض.
                </>
              )}
            </p>
            <div className="flex justify-end gap-3 pt-2">
              <button
                onClick={() => setShowLockConfirm(false)}
                className="px-4 py-2 rounded-xl border border-brand-border/60 text-xs text-white/70 cursor-pointer"
              >
                إلغاء
              </button>
              <button
                onClick={handleToggleLock}
                disabled={isPending}
                className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-white text-xs font-bold cursor-pointer ${
                  isLocked ? "bg-amber-600 hover:bg-amber-500" : "bg-brand-accent hover:opacity-90"
                }`}
              >
                {isLocked ? <Unlock size={13} /> : <Lock size={13} />}
                {isLocked ? "تأكيد الفتح" : "اعتماد وإغلاق الآن"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Send All Confirmation Modal */}
      {showSendAllConfirm && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-[24px] bg-[#0c0e18] border border-brand-border p-6 space-y-4">
            <h3 className="text-base font-bold text-white">تأكيد إرسال إيميلات القبض</h3>
            <p className="text-xs text-brand-dim leading-relaxed">
              سيتم سحب أحدث الخصومات تلقائياً وإرسال إيميل القبض إلى{" "}
              <b className="text-white">{summary.readyToSendCount}</b> موظف لم يُرسل لهم الإيميل بعد (وصافي راتبهم أكبر من صفر)، مع نسخة CC إلى{" "}
              <span className="dir-ltr inline-block text-white/80">{settings.ccEmail}</span>.
            </p>
            <div className="flex justify-end gap-3 pt-2">
              <button
                onClick={() => setShowSendAllConfirm(false)}
                className="px-4 py-2 rounded-xl border border-brand-border/60 text-xs text-white/70 cursor-pointer"
              >
                إلغاء
              </button>
              <button
                onClick={handleSendAll}
                disabled={isPending}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-500 cursor-pointer"
              >
                <Send size={13} />
                تأكيد الإرسال
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
