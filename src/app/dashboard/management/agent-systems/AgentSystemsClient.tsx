"use client";

import React, { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Layers,
  Search,
  Check,
  X,
  Users,
  RefreshCw,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Sparkles,
  EyeOff,
  Eye,
  ShieldAlert,
} from "lucide-react";
import {
  AgentSystemsAssignmentItem,
  MarketingSystem,
  updateAgentAllowedSystems,
  autoSyncAllowedSystemsFromLastMonth,
  getAgentsSystemsAssignments,
} from "@/app/actions/marketingSystems";

interface AgentSystemsClientProps {
  initialSystems: MarketingSystem[];
  initialAgents: AgentSystemsAssignmentItem[];
  viewerRole: string;
  period?: { startStr: string; endStr: string };
}

export default function AgentSystemsClient({
  initialSystems,
  initialAgents,
  period,
}: AgentSystemsClientProps) {
  const router = useRouter();
  const [systems, setSystems] = useState<MarketingSystem[]>(initialSystems);
  const [agents, setAgents] = useState<AgentSystemsAssignmentItem[]>(initialAgents);

  // Filters
  const [searchQuery, setSearchQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<"all" | "agent" | "senioragent">("all");
  const [systemFilter, setSystemFilter] = useState<string>("all");
  const [showInactive, setShowInactive] = useState(false);

  // Per-agent saving state + sequence guard against rapid clicks
  const [savingByAgent, setSavingByAgent] = useState<Record<string, boolean>>({});
  const saveSeqByAgent = useRef<Record<string, number>>({});

  // Auto-sync modal state
  const [showAutoSyncConfirm, setShowAutoSyncConfirm] = useState(false);
  const [isAutoSyncing, setIsAutoSyncing] = useState(false);

  // Toast
  const [toast, setToast] = useState<{ message: string; type: "success" | "error" } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = (message: string, type: "success" | "error") => {
    setToast({ message, type });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 4000);
  };

  const persistAgentSystems = async (agentId: string, nextIds: string[], previousIds: string[]) => {
    // Optimistic update
    setAgents((prev) =>
      prev.map((a) =>
        a.id === agentId
          ? { ...a, allowedSystemIds: nextIds, hasExplicitConfig: true }
          : a
      )
    );

    const seq = (saveSeqByAgent.current[agentId] || 0) + 1;
    saveSeqByAgent.current[agentId] = seq;
    setSavingByAgent((prev) => ({ ...prev, [agentId]: true }));

    const res = await updateAgentAllowedSystems(agentId, nextIds);

    if (saveSeqByAgent.current[agentId] !== seq) {
      // A newer click already superseded this request
      return;
    }

    setSavingByAgent((prev) => ({ ...prev, [agentId]: false }));

    if (res.success) {
      showToast("تم حفظ تحديث أنظمة الموظف بنجاح.", "success");
      router.refresh();
    } else {
      // Rollback on failure
      setAgents((prev) =>
        prev.map((a) =>
          a.id === agentId ? { ...a, allowedSystemIds: previousIds } : a
        )
      );
      showToast(res.error || "فشل تحديث أنظمة الموظف.", "error");
    }
  };

  const handleToggleSystem = (agent: AgentSystemsAssignmentItem, systemId: string) => {
    const isCurrentlyOpen = agent.allowedSystemIds.includes(systemId);
    const nextIds = isCurrentlyOpen
      ? agent.allowedSystemIds.filter((id) => id !== systemId)
      : [...agent.allowedSystemIds, systemId];

    persistAgentSystems(agent.id, nextIds, agent.allowedSystemIds);
  };

  const handleSetAllForAgent = (agent: AgentSystemsAssignmentItem, openAll: boolean) => {
    const nextIds = openAll ? systems.map((s) => s.id) : [];
    persistAgentSystems(agent.id, nextIds, agent.allowedSystemIds);
  };

  const handleAutoSyncLastMonth = async () => {
    setIsAutoSyncing(true);
    try {
      const res = await autoSyncAllowedSystemsFromLastMonth();
      if (res.success) {
        const refreshed = await getAgentsSystemsAssignments();
        if (refreshed.success) {
          setSystems(refreshed.systems);
          setAgents(refreshed.agents);
        }
        setShowAutoSyncConfirm(false);
        showToast(
          `تم تحديث أنظمة ${res.updatedCount || 0} موظف تلقائياً بناءً على مصاريف آخر 30 يوم.`,
          "success"
        );
        router.refresh();
      } else {
        showToast(res.error || "فشل التحديث التلقائي.", "error");
      }
    } finally {
      setIsAutoSyncing(false);
    }
  };

  const filteredAgents = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return agents.filter((a) => {
      if (!showInactive && !a.is_active) return false;
      if (roleFilter !== "all" && a.role !== roleFilter) return false;
      if (q && !a.full_name.toLowerCase().includes(q)) return false;
      if (systemFilter !== "all" && !a.allowedSystemIds.includes(systemFilter)) return false;
      return true;
    });
  }, [agents, searchQuery, roleFilter, systemFilter, showInactive]);

  const stats = useMemo(() => {
    const activeAgents = agents.filter((a) => a.is_active);
    const totalAssigned = activeAgents.reduce((sum, a) => sum + a.allowedSystemIds.length, 0);
    const avg = activeAgents.length > 0 ? (totalAssigned / activeAgents.length).toFixed(1) : "0";
    return {
      activeAgentsCount: activeAgents.length,
      systemsCount: systems.length,
      avgSystemsPerAgent: avg,
    };
  }, [agents, systems]);

  return (
    <div className="space-y-6 font-cairo text-right" dir="rtl">
      {/* Toast Notification */}
      {toast && (
        <div
          className={`fixed top-5 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 px-5 py-3.5 rounded-2xl shadow-2xl backdrop-blur-xl border transition-all ${
            toast.type === "success"
              ? "bg-emerald-950/90 border-emerald-500/30 text-emerald-300"
              : "bg-red-950/90 border-red-500/30 text-red-300"
          }`}
        >
          {toast.type === "success" ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
          <span className="text-sm font-bold">{toast.message}</span>
        </div>
      )}

      {/* Header Section */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 bg-gradient-to-r from-[#0c0e18]/80 to-[#121424]/80 p-6 rounded-2xl border border-brand-border/40 backdrop-blur-xl relative overflow-hidden">
        <div className="absolute top-0 right-0 w-96 h-96 bg-brand-accent/5 rounded-full blur-3xl pointer-events-none -mr-20 -mt-20" />

        <div className="space-y-1.5 relative z-10">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-brand-accent/10 border border-brand-accent/20 flex items-center justify-center text-brand-accent shadow-[0_0_15px_rgba(139,92,246,0.15)] shrink-0">
              <Layers size={22} />
            </div>
            <div>
              <h1 className="text-xl md:text-2xl font-black text-white tracking-wide">
                تخصيص أنظمة التسويق للموظفين
              </h1>
              <p className="text-xs text-brand-dim mt-0.5 leading-relaxed">
                تحكم في فتح أو قفل أنظمة التسويق لكل موظف — لا يظهر للموظف في إضافة المصاريف أو السجلات أو شيتات العمل إلا الأنظمة المفتوحة له فقط.
              </p>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3 relative z-10 shrink-0">
          <button
            type="button"
            onClick={() => setShowAutoSyncConfirm(true)}
            className="flex items-center gap-2 px-4 py-2.5 bg-white/5 hover:bg-brand-accent/15 text-white/90 hover:text-white border border-brand-border/60 hover:border-brand-accent/40 text-xs font-bold rounded-xl transition-all cursor-pointer"
          >
            <Sparkles size={15} className="text-brand-accent" />
            <span>مزامنة تلقائية من آخر 30 يوم</span>
          </button>
        </div>
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-brand-card border border-brand-border rounded-2xl p-5 flex items-center justify-between">
          <div>
            <span className="text-xs text-brand-dim font-semibold block">الموظفون النشطون</span>
            <span className="text-2xl font-extrabold text-white font-inter mt-1 block">
              {stats.activeAgentsCount}
            </span>
          </div>
          <div className="w-11 h-11 rounded-xl bg-brand-accent/10 border border-brand-accent/20 flex items-center justify-center text-brand-accent">
            <Users size={20} />
          </div>
        </div>

        <div className="bg-brand-card border border-brand-border rounded-2xl p-5 flex items-center justify-between">
          <div>
            <span className="text-xs text-brand-dim font-semibold block">إجمالي أنظمة التسويق</span>
            <span className="text-2xl font-extrabold text-white font-inter mt-1 block">
              {stats.systemsCount}
            </span>
          </div>
          <div className="w-11 h-11 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400">
            <Layers size={20} />
          </div>
        </div>

        <div className="bg-brand-card border border-brand-border rounded-2xl p-5 flex items-center justify-between">
          <div>
            <span className="text-xs text-brand-dim font-semibold block">متوسط الأنظمة لكل موظف</span>
            <span className="text-2xl font-extrabold text-white font-inter mt-1 block">
              {stats.avgSystemsPerAgent}
            </span>
          </div>
          <div className="w-11 h-11 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400">
            <Sparkles size={20} />
          </div>
        </div>
      </div>

      {/* Filters Toolbar */}
      <div className="bg-brand-card/95 border border-brand-border/60 rounded-2xl p-5 flex flex-wrap items-end gap-4">
        {/* Search Input */}
        <div className="flex-1 min-w-[220px] space-y-1.5">
          <label className="block text-xs font-bold text-brand-dim">بحث باسم الموظف</label>
          <div className="relative">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="اكتب اسم الموظف..."
              className="w-full h-11 bg-[#070814] border border-brand-border/80 rounded-xl pr-10 pl-4 text-xs text-white focus:outline-none focus:border-brand-accent transition-all"
            />
            <Search size={16} className="absolute right-3.5 top-1/2 -translate-y-1/2 text-brand-dim/60" />
          </div>
        </div>

        {/* Filter by System */}
        <div className="w-full sm:w-56 space-y-1.5">
          <label className="block text-xs font-bold text-brand-dim">فلتر حسب السيستم المفتوح</label>
          <select
            value={systemFilter}
            onChange={(e) => setSystemFilter(e.target.value)}
            className="w-full h-11 bg-[#070814] border border-brand-border/80 rounded-xl px-3.5 text-xs text-white focus:outline-none focus:border-brand-accent cursor-pointer"
          >
            <option value="all">كل الأنظمة</option>
            {systems.map((sys) => (
              <option key={sys.id} value={sys.id}>
                {sys.name}
              </option>
            ))}
          </select>
        </div>

        {/* Filter by Role */}
        <div className="w-full sm:w-44 space-y-1.5">
          <label className="block text-xs font-bold text-brand-dim">الرتبة</label>
          <select
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value as any)}
            className="w-full h-11 bg-[#070814] border border-brand-border/80 rounded-xl px-3.5 text-xs text-white focus:outline-none focus:border-brand-accent cursor-pointer"
          >
            <option value="all">الكل</option>
            <option value="agent">موظف (Agent)</option>
            <option value="senioragent">Senior Agent</option>
          </select>
        </div>

        {/* Toggle Inactive */}
        <button
          type="button"
          onClick={() => setShowInactive(!showInactive)}
          className={`h-11 px-4 rounded-xl border text-xs font-bold flex items-center gap-2 transition-all cursor-pointer ${
            showInactive
              ? "bg-brand-accent/20 border-brand-accent text-white"
              : "bg-[#070814] border-brand-border/80 text-brand-dim hover:text-white"
          }`}
        >
          {showInactive ? <Eye size={14} /> : <EyeOff size={14} />}
          <span>الموقوفين</span>
        </button>
      </div>

      {/* Legend */}
      <div className="flex flex-wrap items-center gap-5 px-2 text-xs text-brand-dim">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center justify-center w-4 h-4 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-400">
            <Check size={10} />
          </span>
          <span>مفتوح للموظف (يظهر في المصاريف والسجلات)</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center justify-center w-4 h-4 rounded bg-white/5 border border-brand-border/50 text-brand-dim/50">
            <X size={10} />
          </span>
          <span>مقفول / مخفي عن الموظف</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-brand-accent inline-block" />
          <span>سجّل عليه مصاريف آخر 30 يوم {period ? `(${period.startStr} → ${period.endStr})` : ""}</span>
        </div>
      </div>

      {/* Agents List */}
      <div className="space-y-3.5">
        {filteredAgents.length === 0 ? (
          <div className="bg-brand-card border border-brand-border rounded-2xl p-12 text-center text-brand-dim text-sm">
            لا يوجد موظفون مطابقون لشروط البحث الحالية.
          </div>
        ) : (
          filteredAgents.map((agent) => {
            const isSaving = Boolean(savingByAgent[agent.id]);
            const openCount = systems.filter((s) => agent.allowedSystemIds.includes(s.id)).length;

            return (
              <div
                key={agent.id}
                className={`bg-brand-card border border-brand-border/70 hover:border-brand-accent/30 rounded-2xl p-5 transition-all ${
                  !agent.is_active ? "opacity-60" : ""
                }`}
              >
                {/* Top Row: Agent Info & Bulk Actions */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 mb-4 border-b border-brand-border/30">
                  <div className="flex items-center gap-3 flex-wrap">
                    <h3 className="text-base font-extrabold text-white">{agent.full_name}</h3>
                    {agent.role === "senioragent" ? (
                      <span className="px-2.5 py-0.5 text-[10px] font-bold bg-amber-500/10 text-amber-400 border border-amber-500/25 rounded-full">
                        Senior Agent
                      </span>
                    ) : (
                      <span className="px-2.5 py-0.5 text-[10px] font-bold bg-blue-500/10 text-blue-400 border border-blue-500/25 rounded-full">
                        موظف
                      </span>
                    )}
                    {!agent.is_active && (
                      <span className="px-2.5 py-0.5 text-[10px] font-bold bg-red-500/10 text-red-400 border border-red-500/25 rounded-full">
                        موقوف
                      </span>
                    )}
                    <span className="px-2.5 py-0.5 text-[11px] font-bold bg-brand-accent/15 text-brand-accent border border-brand-accent/25 rounded-lg font-inter">
                      {openCount} / {systems.length} مفتوح
                    </span>
                    {isSaving && (
                      <span className="inline-flex items-center gap-1.5 text-[11px] text-brand-accent font-bold">
                        <Loader2 size={13} className="animate-spin" />
                        <span>جاري الحفظ...</span>
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isSaving || openCount === systems.length}
                      onClick={() => handleSetAllForAgent(agent, true)}
                      className="px-3 py-1.5 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/25 text-[11px] font-bold transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      فتح الكل
                    </button>
                    <button
                      type="button"
                      disabled={isSaving || openCount === 0}
                      onClick={() => handleSetAllForAgent(agent, false)}
                      className="px-3 py-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-400 border border-red-500/25 text-[11px] font-bold transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      قفل الكل
                    </button>
                  </div>
                </div>

                {/* Systems Toggle Grid */}
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-2.5">
                  {systems.map((sys) => {
                    const isOpen = agent.allowedSystemIds.includes(sys.id);
                    const usedRecently = agent.last30DaysActiveSystemIds.includes(sys.id);

                    return (
                      <button
                        key={sys.id}
                        type="button"
                        onClick={() => handleToggleSystem(agent, sys.id)}
                        title={
                          usedRecently
                            ? `${sys.name} — سجّل مصاريف عليه آخر 30 يوم`
                            : `${sys.name} — لم يسجل مصاريف عليه آخر 30 يوم`
                        }
                        className={`group flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border text-xs font-bold transition-all cursor-pointer text-right ${
                          isOpen
                            ? "bg-emerald-500/12 border-emerald-500/35 text-white shadow-[0_0_12px_rgba(16,185,129,0.08)] hover:bg-emerald-500/20"
                            : "bg-[#070814]/60 border-brand-border/40 text-brand-dim/60 hover:text-white/80 hover:border-brand-border"
                        }`}
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          {usedRecently && (
                            <span
                              className="w-2 h-2 rounded-full bg-brand-accent shrink-0"
                              title="استخدمه خلال آخر 30 يوم"
                            />
                          )}
                          <span className="truncate">{sys.name}</span>
                        </div>

                        <span
                          className={`w-5 h-5 rounded-md flex items-center justify-center shrink-0 border transition-all ${
                            isOpen
                              ? "bg-emerald-500 border-emerald-400 text-white"
                              : "bg-white/5 border-brand-border/60 text-transparent group-hover:text-white/30"
                          }`}
                        >
                          <Check size={12} className="stroke-[3]" />
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Auto-Sync Confirmation Modal */}
      {showAutoSyncConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-md animate-fade-in">
          <div className="bg-brand-card border border-brand-border rounded-2xl w-full max-w-md p-6 shadow-2xl space-y-4">
            <div className="flex items-start gap-3.5">
              <div className="w-11 h-11 rounded-xl bg-amber-500/10 border border-amber-500/25 flex items-center justify-center text-amber-400 shrink-0">
                <ShieldAlert size={22} />
              </div>
              <div className="space-y-1">
                <h3 className="text-base font-extrabold text-white">
                  إعادة المزامنة التلقائية من آخر 30 يوم
                </h3>
                <p className="text-xs text-brand-dim leading-relaxed">
                  سيقوم النظام بفحص مصاريف كل موظف خلال آخر 30 يوماً، وفتح الأنظمة التي سجّل عليها مصاريف فقط وإخفاء الأنظمة التي لم يسجل عليها، مع استبدال أي تعديلات يدوية حالية.
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-brand-border/30">
              <button
                type="button"
                disabled={isAutoSyncing}
                onClick={() => setShowAutoSyncConfirm(false)}
                className="px-4 py-2 rounded-xl border border-brand-border/60 text-xs font-bold text-brand-dim hover:text-white cursor-pointer"
              >
                إلغاء
              </button>
              <button
                type="button"
                disabled={isAutoSyncing}
                onClick={handleAutoSyncLastMonth}
                className="flex items-center gap-2 px-5 py-2 rounded-xl bg-brand-accent hover:bg-brand-accent/90 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {isAutoSyncing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                <span>تأكيد المزامنة التلقائية</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
