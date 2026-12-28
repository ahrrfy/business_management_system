import { useDigitalGiftOperationAccess as useCommissionOperationAccess } from "@/lib/digitalGiftOperationAccess";
// شاشة «خطط العمولات» — تبويب في hub الموارد البشرية (وحدة الأهداف والعمولات، S1).
//
// الخطة: نمط شرائح (بنسبة تحقيق الهدف أو بمبلغ المبيعات) + نسبة تُطبَّق على كامل الأساس
// + مكافأة مقطوعة اختيارية. لا حذف صلب — تعطيل فقط (أسطر التشغيلات التاريخية تُشير إليها).
// الإسناد: خطة مفتوحة واحدة لكل موظف؛ الإسناد الجديد يُغلق السابق آلياً (الخادم يوثّقه).
//
// لغة الواجهة مبسَّطة عمداً (٣١/٧): «شريحة»→«مستوى»، «عتبة»→«حدّ»، «نمط»→«طريقة الاحتساب»،
// «إسناد»→«ربط». المصطلحات التقنية تبقى في الكود والخادم — الشاشة تخاطب مستخدم المتجر.
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ListToolbar, RowActions } from "@/components/list";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { LoadingState, TableEmptyRow } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import { CommissionGuide } from "@/components/commissions/CommissionGuide";
import { TierPlayground } from "@/components/commissions/TierPlayground";
import { confirm } from "@/lib/confirm";
import { notify } from "@/lib/notify";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { iqd } from "@/lib/hr/ui";
import { ACTION_LABELS } from "@shared/actionLabels";
import { employmentStatusLabel } from "@shared/hr";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { AlertTriangle, ChevronDown, ChevronUp, Plus, Trash2, Users } from "lucide-react";
import { useMemo, useState } from "react";

type PlanRow = RouterOutputs["commissions"]["plans"]["list"][number];
type BoardRow = RouterOutputs["commissions"]["plans"]["assignmentBoard"][number];
type TierMode = "TARGET_PCT" | "AMOUNT_SLAB";
type PlanBasis = "NET_SALES" | "COLLECTED" | "PROFIT";

const MODE_LABEL: Record<TierMode, string> = {
  TARGET_PCT: "حسب نسبة تحقيق الهدف",
  AMOUNT_SLAB: "حسب مبلغ المبيعات",
};

const BASIS_LABEL: Record<PlanBasis, string> = {
  NET_SALES: "صافي المبيعات",
  COLLECTED: "المحصّل فعلياً",
  PROFIT: "صافي الربح",
};

/** عرض نسبة بلا أصفار ذيلية (٢٫٥٠٠٠ ← ٢٫٥) — للعرض فقط، لا حساب مالي هنا. */
function pct(v: string | number): string {
  const n = Number(v);
  return Number.isFinite(n) ? String(n) : String(v);
}

function thisMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

type TierDraft = { threshold: string; ratePct: string; fixedBonus: string };

const EMPTY_TIER: TierDraft = { threshold: "0", ratePct: "", fixedBonus: "0" };

/** تعريب المصطلحات الإنجليزية الخام في أسماء وملاحظات خطط العمولات عند العرض والتصدير. */
function cleanPlanText(text: string | null | undefined): string {
  if (!text) return "";
  return text.replace(/\bSLA\b/gi, "مهلة الالتزام");
}

function tierSummary(p: PlanRow): string {
  return p.tiers
    .map((t) => {
      const th = p.tierMode === "TARGET_PCT" ? `${pct(t.threshold)}٪ من هدفه` : `${iqd(t.threshold)} د.ع`;
      const bonus = Number(t.fixedBonus) > 0 ? ` + مكافأة ${iqd(t.fixedBonus)}` : "";
      return `إذا بلغ ${th} ← ${pct(t.ratePct)}٪${bonus}`;
    })
    .join("  ·  ");
}

export default function CommissionPlans() {
  const commissionAccess = useCommissionOperationAccess();
  const utils = trpc.useUtils();
  const list = commissionAccess.query("commissions.plans.list", trpc.commissions.plans.list.useQuery(undefined, { enabled: commissionAccess.can("commissions.plans.list") }));
  const rows = list.data ?? [];
  const [query, setQuery] = useState("");
  const visibleRows = useMemo(() => {
    const q = query.trim().toLocaleLowerCase("ar");
    return q
      ? rows.filter((p) =>
          [p.name, cleanPlanText(p.name), p.notes, cleanPlanText(p.notes), MODE_LABEL[p.tierMode], tierSummary(p)].some((v) =>
            String(v ?? "").toLocaleLowerCase("ar").includes(q),
          ),
        )
      : rows;
  }, [rows, query]);

  // الخطة نفسها عقد شركة لا يعدله مدير فرع؛ الإسنادات فقط تُقصَر إلى موظفي فرعه.
  const me = trpc.auth.me.useQuery();
  const hasFull = !!me.data?.role &&
    moduleAccessAllowed(me.data.role as RoleKey, (me.data.permissionsOverride ?? null) as PermissionMap | null, "commissions", "FULL", ["manager"]);
  const isCompanyAuthority = me.data?.role === "admin" || me.data?.isOwner === true ||
    (me.data?.role === "accountant" && me.data?.branchId == null);
  const legacyAssignments = hasFull && (isCompanyAuthority || (me.data?.role === "manager" && me.data?.branchId != null));
  const canAssign = commissionAccess.can("commissions.plans.assign", legacyAssignments);
  const canEndAssignment = commissionAccess.can("commissions.plans.endAssignment", legacyAssignments);
  const canManageAssignments = canAssign || canEndAssignment;
  const canManagePlans = hasFull && isCompanyAuthority;

  /* ── حوار الخطة (إنشاء/تعديل) ── */
  const [formOpen, setFormOpen] = useState(false);
  const [editId, setEditId] = useState<number | null>(null);
  const [fName, setFName] = useState("");
  const [fBasis, setFBasis] = useState<PlanBasis>("NET_SALES");
  const [fMode, setFMode] = useState<TierMode>("TARGET_PCT");
  const [fTiers, setFTiers] = useState<TierDraft[]>([{ ...EMPTY_TIER }]);
  const [fPerInvoiceFixed, setFPerInvoiceFixed] = useState("0");
  const [fPerInvoiceMinNet, setFPerInvoiceMinNet] = useState("0");
  const [fBountyWo, setFBountyWo] = useState("0");
  const [fBountyOnline, setFBountyOnline] = useState("0");
  const [fCashierAllowance, setFCashierAllowance] = useState("0");
  const [fCashierThreshold, setFCashierThreshold] = useState("5000");
  const [showExtraBounties, setShowExtraBounties] = useState(false);
  const [fNotes, setFNotes] = useState("");

  /* ── حوار الإسنادات ── */
  const [assignOpen, setAssignOpen] = useState(false);
  const board = commissionAccess.query("commissions.plans.assignmentBoard", trpc.commissions.plans.assignmentBoard.useQuery(undefined, { enabled: commissionAccess.can("commissions.plans.assignmentBoard") && (assignOpen) }));
  const [draftPlan, setDraftPlan] = useState<Record<number, string>>({});
  const [draftFrom, setDraftFrom] = useState<Record<number, string>>({});

  function invalidate() {
    void utils.commissions.plans.list.invalidate();
    void utils.commissions.plans.assignmentBoard.invalidate();
  }

  const createMut = trpc.commissions.plans.create.useMutation({
    onSuccess: () => { invalidate(); setFormOpen(false); notify.ok("أُنشئت الخطة"); },
    onError: (e) => notify.err(e),
  });
  const updateMut = trpc.commissions.plans.update.useMutation({
    onSuccess: (res) => {
      invalidate();
      void utils.commissions.runs.list.invalidate();
      void utils.commissions.runs.get.invalidate();
      setFormOpen(false);
      if (res.affectedDraftRuns && res.affectedDraftRuns.length > 0) {
        const periods = res.affectedDraftRuns.map((r) => r.period).join("، ");
        notify.ok(
          "حُفظت تعديلات الخطة",
          `تنبيه: توجد مسوّدة عمولات مفتوحة لشهر (${periods}) تستخدم هذه الخطة — أعد احتسابها من «احتساب العمولات» لتطبيق التعديلات.`,
        );
      } else {
        notify.ok("حُفظت التعديلات");
      }
    },
    onError: (e) => notify.err(e),
  });
  const setActiveMut = trpc.commissions.plans.setActive.useMutation({
    onSuccess: () => invalidate(),
    onError: (e) => notify.err(e),
  });
  const assignMut = trpc.commissions.plans.assign.useMutation({
    onSuccess: (res) => {
      invalidate();
      notify.ok(res.closedPrevious ? "رُبط الموظف بالخطة، وأُوقفت خطته السابقة آلياً" : "رُبط الموظف بالخطة");
    },
    onError: (e) => notify.err(e),
  });
  const endMut = trpc.commissions.plans.endAssignment.useMutation({
    onSuccess: () => { invalidate(); notify.ok("فُكّ ربط الموظف بالخطة"); },
    onError: (e) => notify.err(e),
  });
  const replaceMut = trpc.commissions.plans.replaceAssignment.useMutation({
    onSuccess: (res) => {
      invalidate();
      void utils.commissions.runs.list.invalidate();
      void utils.commissions.runs.get.invalidate();
      notify.ok(
        "تم تصحيح خطة الموظف اعتباراً من شهر بدايتها",
        res.affectedDraftPeriods.length > 0
          ? `أعد احتساب مسوّدة شهر (${res.affectedDraftPeriods.join("، ")}) لتطبيق الخطة المصحّحة.`
          : undefined,
      );
    },
    onError: (e) => notify.err(e),
  });
  const cancelAssignMut = trpc.commissions.plans.cancelAssignment.useMutation({
    onSuccess: (res) => {
      invalidate();
      void utils.commissions.runs.list.invalidate();
      void utils.commissions.runs.get.invalidate();
      notify.ok(
        "أُلغي إسناد الخطة بالكامل من شهر بدايته",
        res.affectedDraftPeriods.length > 0
          ? `أعد احتساب مسوّدة شهر (${res.affectedDraftPeriods.join("، ")}) لتحديث الكشف.`
          : undefined,
      );
    },
    onError: (e) => notify.err(e),
  });

  function openAdd() {
    setEditId(null);
    setFName("");
    setFBasis("NET_SALES");
    setFMode("TARGET_PCT");
    setFTiers([
      { threshold: "70", ratePct: "1", fixedBonus: "0" },
      { threshold: "100", ratePct: "2", fixedBonus: "0" },
    ]);
    setFPerInvoiceFixed("0");
    setFPerInvoiceMinNet("0");
    setFBountyWo("0");
    setFBountyOnline("0");
    setFCashierAllowance("0");
    setFCashierThreshold("5000");
    setShowExtraBounties(false);
    setFNotes("");
    setFormOpen(true);
  }

  function openEdit(p: PlanRow) {
    setEditId(p.id);
    setFName(p.name);
    setFBasis(p.basis);
    setFMode(p.tierMode);
    setFTiers(p.tiers.map((t) => ({ threshold: pct(t.threshold), ratePct: pct(t.ratePct), fixedBonus: pct(t.fixedBonus) })));
    setFPerInvoiceFixed(pct(p.perInvoiceFixedAmount ?? "0"));
    setFPerInvoiceMinNet(pct(p.perInvoiceMinNetAmount ?? "0"));
    setFBountyWo(pct(p.bountyPerWorkOrder ?? "0"));
    setFBountyOnline(pct(p.bountyPerOnlineOrder ?? "0"));
    setFCashierAllowance(pct(p.cashierBalancingAllowance ?? "0"));
    setFCashierThreshold(pct(p.cashierDisqualificationThreshold ?? "5000"));
    setShowExtraBounties(
      Number(p.bountyPerWorkOrder ?? 0) > 0 ||
        Number(p.bountyPerOnlineOrder ?? 0) > 0 ||
        Number(p.cashierBalancingAllowance ?? 0) > 0,
    );
    setFNotes(p.notes ?? "");
    setFormOpen(true);
  }

  function setTier(i: number, key: keyof TierDraft, value: string) {
    setFTiers((prev) => prev.map((t, idx) => (idx === i ? { ...t, [key]: value } : t)));
  }

  function submitForm() {
    const name = fName.trim();
    if (!name) return notify.err("اسم الخطة مطلوب");
    if (fTiers.length === 0) return notify.err("أضف مستوى واحداً على الأقل");
    for (let i = 0; i < fTiers.length; i++) {
      const t = fTiers[i];
      if (!/^\d+(\.\d{1,2})?$/.test(t.threshold.trim())) return notify.err(`حدّ المستوى ${i + 1} غير صالح`);
      if (!/^\d+(\.\d{1,4})?$/.test(t.ratePct.trim())) return notify.err(`نسبة المستوى ${i + 1} غير صالحة`);
      if (!/^\d+(\.\d{1,2})?$/.test(t.fixedBonus.trim() || "0")) return notify.err(`مكافأة المستوى ${i + 1} غير صالحة`);
      if (i > 0 && Number(t.threshold) <= Number(fTiers[i - 1].threshold)) {
        return notify.err("حدود المستويات يجب أن تتصاعد بلا تكرار — رتّبها من الأدنى إلى الأعلى");
      }
      // مرآة حارس الرتابة الخادمي (plans.ts:validateTiers) — رسالة مبكرة بلغة المستخدم
      // بدل رفضٍ بعد رحلة للخادم. الخادم يبقى الحاكم.
      if (i > 0 && Number(t.ratePct) < Number(fTiers[i - 1].ratePct)) {
        return notify.err(`نسبة المستوى ${i + 1} أقل من نسبة المستوى ${i} — لا يصحّ أن يقلّ ربح الموظف كلّما باع أكثر`);
      }
      if (i > 0 && Number(t.fixedBonus || "0") < Number(fTiers[i - 1].fixedBonus || "0")) {
        return notify.err(`مكافأة المستوى ${i + 1} أقل من مكافأة المستوى ${i} — لا يصحّ أن تقلّ المكافأة كلّما باع أكثر`);
      }
    }
    const payload = {
      name,
      basis: fBasis,
      tierMode: fMode,
      tiers: fTiers.map((t) => ({
        threshold: t.threshold.trim(),
        ratePct: t.ratePct.trim(),
        fixedBonus: t.fixedBonus.trim() || "0",
      })),
      perInvoiceFixedAmount: fPerInvoiceFixed.trim() || "0",
      perInvoiceMinNetAmount: fPerInvoiceMinNet.trim() || "0",
      bountyPerWorkOrder: fBountyWo.trim() || "0",
      bountyPerOnlineOrder: fBountyOnline.trim() || "0",
      cashierBalancingAllowance: fCashierAllowance.trim() || "0",
      cashierDisqualificationThreshold: fCashierThreshold.trim() || "5000",
      notes: fNotes.trim() || null,
    };
    if (editId == null) createMut.mutate(payload);
    else updateMut.mutate({ planId: editId, ...payload });
  }

  async function toggleActive(p: PlanRow) {
    if (p.isActive) {
      const ok = await confirm({
        variant: "warning",
        title: "تعطيل الخطة",
        description:
          p.openAssignments > 0
            ? `الخطة مربوطة حالياً بـ${p.openAssignments} موظف — تعطيلها لا يفكّ الربط، وسيستمرّ النظام باحتسابها لهم حتى تفكّ ربطهم أو تربطهم بخطة بديلة. متابعة؟`
            : "لن تظهر الخطة عند ربط موظفين جدد. متابعة؟",
        confirmText: "تعطيل",
      });
      if (!ok) return;
    }
    setActiveMut.mutate({ planId: p.id, isActive: !p.isActive });
  }

  function assignRow(r: BoardRow) {
    if (!canAssign) return;
    const planId = Number(draftPlan[r.employeeId] ?? "");
    const effectiveFrom = draftFrom[r.employeeId] ?? thisMonth();
    if (!planId) return notify.err("اختر خطة أولاً");
    assignMut.mutate({ employeeId: r.employeeId, planId, effectiveFrom });
  }

  async function endRow(r: BoardRow) {
    if (!canEndAssignment) return;
    if (!r.assignment) return;
    const ok = await confirm({
      variant: "warning",
      title: "فكّ ربط الموظف بالخطة",
      description: `سيتوقّف العمل بخطة «${cleanPlanText(r.assignment.planName)}» للموظف ${r.employeeName} بنهاية الشهر الحالي — لن تُحتسَب له عمولة بعد ذلك حتى تربطه بخطة جديدة. متابعة؟`,
      confirmText: "فكّ الربط",
    });
    if (!ok) return;
    endMut.mutate({ assignmentId: r.assignment.id, effectiveTo: thisMonth() });
  }

  async function replaceRow(r: BoardRow) {
    if (!canAssign || !r.assignment) return;
    const planId = Number(draftPlan[r.employeeId] ?? "");
    if (!planId) return notify.err("اختر الخطة البديلة من القائمة أولاً ثم اضغط «تصحيح»");
    const targetPlan = activePlans.find((p) => p.id === planId);
    const ok = await confirm({
      variant: "warning",
      title: "تصحيح إسناد الخطة",
      description: `سيتم استبدال خطة «${cleanPlanText(r.assignment.planName)}» بخطة «${cleanPlanText(targetPlan?.name ?? "")}» للموظف ${r.employeeName} اعتباراً من شهر بدايتها (${r.assignment.effectiveFrom}) بشرط عدم وجود تشغيلة معتمدة لذلك الشهر. متابعة؟`,
      confirmText: "تصحيح الخطة",
    });
    if (!ok) return;
    replaceMut.mutate({ assignmentId: r.assignment.id, planId });
  }

  async function cancelRow(r: BoardRow) {
    if (!canEndAssignment || !r.assignment) return;
    const ok = await confirm({
      variant: "danger",
      title: "إلغاء الإسناد من شهر بدايته",
      description: `سيُلغى ربط الموظف ${r.employeeName} بخطة «${cleanPlanText(r.assignment.planName)}» بالكامل منذ شهر ${r.assignment.effectiveFrom} (مسموح فقط إذا لم تُعتمد تشغيلة عمولات لذلك الشهر). متابعة؟`,
      confirmText: "إلغاء الإسناد",
    });
    if (!ok) return;
    cancelAssignMut.mutate({ assignmentId: r.assignment.id });
  }

  const activePlans = rows.filter((p) => p.isActive);

  // طباعة A4 بهوية المستند بدل window.print() (كان يطبع الشاشة بأشرطتها وأزرارها).
  // نفس صفوف الجدول المعروضة وأعمدته — عرضيّة لأنّ عمود «المستويات» نصٌّ طويل.
  function printPlans() {
    printReportDoc({
      title: "خطط العمولات",
      orientation: "landscape",
      headerExtra: [
        { label: "عدد الخطط", value: visibleRows.length.toLocaleString("ar-IQ-u-nu-latn") },
        { label: "البحث", value: query.trim() || "بلا بحث" },
      ],
      columns: [
        { key: "name", label: "اسم الخطة" },
        { key: "tierMode", label: "طريقة الاحتساب" },
        { key: "tiers", label: "المستويات" },
        { key: "openAssignments", label: "عدد الموظفين", align: "center" },
        { key: "notes", label: "الملاحظات" },
        { key: "isActive", label: "الحالة", align: "center" },
      ],
      rows: visibleRows.map((p) => ({
        name: cleanPlanText(p.name),
        tierMode: MODE_LABEL[p.tierMode],
        tiers: tierSummary(p),
        openAssignments: p.openAssignments.toLocaleString("ar-IQ-u-nu-latn"),
        notes: cleanPlanText(p.notes) || "—",
        isActive: p.isActive ? "فعّالة" : "معطّلة",
      })),
      emptyText: "لا خطط عمولات مطابقة.",
    });
  }

  return (
    <div className="space-y-2.5">
      <CommissionGuide />
      <Card>
        <CardHeader>
          <ListToolbar
            title="خطط العمولات"
            pageTitle
            actions={
              <div className="flex flex-wrap items-center gap-1.5">
                {/* CommissionGuide rendered full-width above Card */}
                {canManageAssignments && (
                  <Button size="sm" variant="outline" onClick={() => setAssignOpen(true)} disabled={!commissionAccess.can("commissions.plans.assignmentBoard")}>
                    <Users className="size-4" /> ربط موظفي النطاق بالخطط
                  </Button>
                )}
                {canManagePlans && (
                  <Button size="sm" onClick={openAdd}>
                    <Plus className="size-4" /> خطة جديدة
                  </Button>
                )}
              </div>
            }
            count={visibleRows.length}
            loading={list.isLoading}
            search={{ value: query, onChange: setQuery, placeholder: "اسم الخطة، طريقة الاحتساب، المستويات أو الملاحظات…" }}
            onResetFilters={() => setQuery("")}
            onRefresh={() => void list.refetch()}
            refreshing={list.isFetching}
            onPrint={printPlans}
            exportSpec={{
              filename: "خطط-العمولات",
              rows: visibleRows,
              formats: ["xlsx", "csv"],
              columns: [
                { key: "name", header: "الخطة", map: (p) => cleanPlanText(p.name) },
                { key: "tierMode", header: "طريقة الاحتساب", map: (p) => MODE_LABEL[p.tierMode] },
                { key: "tiers", header: "المستويات", map: (p) => tierSummary(p) },
                { key: "openAssignments", header: "عدد الموظفين" },
                { key: "notes", header: "الملاحظات", map: (p) => cleanPlanText(p.notes) },
                { key: "isActive", header: "الحالة", map: (p) => p.isActive ? "فعّالة" : "معطّلة" },
              ],
            }}
          />
        </CardHeader>
        <CardContent className="p-0">
          <DataTable<PlanRow>
            data={visibleRows}
            loading={list.isLoading}
            errorState={{ isError: list.isError, message: list.error?.message, onRetry: () => void list.refetch() }}
            /* البحث في ListToolbar أعلاه (يغذّي visibleRows) — بلا هذا يظهر حقلا بحثٍ متجاوران. */
            searchable={false}
            externalFiltersActive={query.trim() !== ""}
            getRowClassName={(p) => (p.isActive ? undefined : "opacity-60")}
            emptyState="لا خطط عمولات بعد — أنشئ أول خطة ثم اربط بها الموظفين."
            emptyFilteredState="لا خطة تطابق بحثك."
            columns={[
              {
                id: "name",
                header: "اسم الخطة",
                accessorFn: (p) => cleanPlanText(p.name),
                meta: { width: "wide" },
                cell: ({ row }) => (
                  <span className="font-medium">
                    {cleanPlanText(row.original.name)}
                    {row.original.notes ? <div className="text-xs font-normal text-muted-foreground">{cleanPlanText(row.original.notes)}</div> : null}
                  </span>
                ),
              },
              {
                id: "tierMode",
                header: "الأساس والطريقة",
                // التسمية المعروضة لا الرمز الخامّ — «نسخ القيمة» يجب أن يطابق ما يقرأه المستعمِل.
                accessorFn: (p) => `${BASIS_LABEL[p.basis]} — ${MODE_LABEL[p.tierMode]}`,
                cell: ({ row }) => (
                  <div className="space-y-0.5">
                    <div className="text-xs font-medium">{BASIS_LABEL[row.original.basis]}</div>
                    <div className="text-2xs text-muted-foreground">
                      {MODE_LABEL[row.original.tierMode]}
                      {Number(row.original.perInvoiceFixedAmount ?? 0) > 0
                        ? ` · +${iqd(row.original.perInvoiceFixedAmount)}/فاتورة`
                        : ""}
                    </div>
                  </div>
                ),
              },
              {
                id: "tiers",
                header: "المستويات",
                accessorFn: (p) => tierSummary(p),
                meta: { width: "wide", wrap: true },
                cell: ({ row }) => <span className="text-xs text-muted-foreground">{tierSummary(row.original)}</span>,
              },
              {
                id: "openAssignments",
                header: "عدد الموظفين",
                accessorFn: (p) => p.openAssignments,
                meta: { kind: "number", align: "center" },
                cell: ({ row }) => row.original.openAssignments,
              },
              {
                id: "isActive",
                header: "الحالة",
                accessorFn: (p) => (p.isActive ? "فعّالة" : "معطّلة"),
                meta: { kind: "status" },
                cell: ({ row }) => (
                  <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${row.original.isActive ? "badge-status-active" : "badge-stock-out"}`}>
                    {row.original.isActive ? "فعّالة" : "معطّلة"}
                  </span>
                ),
              },
              {
                id: "actions",
                header: "إجراء",
                enableSorting: false,
                meta: { kind: "actions" },
                // الإجراءات تبقى محكومةً بالصلاحية كما كانت — لا تُصيَّر لغير المخوَّل.
                cell: ({ row }) =>
                  canManagePlans ? (
                    <RowActions
                      actions={[
                        {
                          key: "edit",
                          kind: "edit",
                          label: "تعديل",
                          onSelect: () => openEdit(row.original),
                          gate: { roles: ["admin", "manager"], module: "commissions", level: "FULL" },
                        },
                        {
                          key: "toggle",
                          kind: "approve",
                          label: row.original.isActive ? "تعطيل" : "تفعيل",
                          variant: row.original.isActive ? "destructive" : "default",
                          disabled: setActiveMut.isPending,
                          disabledReason: "توجد عملية تحديث قيد التنفيذ",
                          onSelect: () => void toggleActive(row.original),
                          gate: { roles: ["admin", "manager"], module: "commissions", level: "FULL" },
                        },
                      ]}
                    />
                  ) : null,
              },
            ]}
          />
        </CardContent>
      </Card>

      {/* ── حوار إنشاء/تعديل خطة ── */}
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="sm:max-w-3xl max-h-[92dvh] grid-rows-[auto_minmax(0,1fr)_auto]">
          <DialogHeader>
            <DialogTitle>{editId == null ? "خطة عمولات جديدة" : "تعديل خطة العمولات"}</DialogTitle>
            <DialogDescription>
              {fMode === "TARGET_PCT"
                ? "الحدّ هنا نسبة من الهدف الشهري: ٧٠ تعني «إذا حقّق ٧٠٪ من هدفه». عند بلوغه يأخذ نسبة ذلك المستوى من كامل مبيعاته المحتسَبة."
                : "الحدّ هنا مبلغ مبيعات بالدينار: عند بلوغه يأخذ الموظف نسبة ذلك المستوى من كامل مبيعاته المحتسَبة."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 overflow-y-auto pe-1">
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <label htmlFor="comm-plan-name" className="text-sm font-medium">اسم الخطة</label>
                <Input id="comm-plan-name" aria-label="اسم الخطة" value={fName} onChange={(e) => setFName(e.target.value)} placeholder="خطة مبيعات الكاشير" dir="auto" autoFocus />
              </div>
              <div className="space-y-1">
                <label htmlFor="comm-plan-basis" className="text-sm font-medium">أساس الاحتساب</label>
                <AppSelect
                  id="comm-plan-basis"
                  aria-label="أساس الاحتساب"
                  value={fBasis}
                  onValueChange={(next) => setFBasis(next as PlanBasis)}
                  className="h-9 border-input px-3 text-sm"
                >
                  <option value="NET_SALES">صافي المبيعات (بدون التوصيل والكروت)</option>
                  <option value="COLLECTED">المحصّل فعلياً (نقدي/بطاقة/توريد)</option>
                  <option value="PROFIT">صافي الربح (بعد التكلفة والأمانة)</option>
                </AppSelect>
              </div>
              <div className="space-y-1">
                <label htmlFor="comm-plan-mode" className="text-sm font-medium">طريقة الشرائح</label>
                <AppSelect
                  id="comm-plan-mode"
                  aria-label="طريقة الشرائح"
                  value={fMode}
                  onValueChange={(next) => setFMode(next as TierMode)}
                  className="h-9 border-input px-3 text-sm"
                >
                  <option value="TARGET_PCT">حسب نسبة تحقيق الهدف</option>
                  <option value="AMOUNT_SLAB">حسب مبلغ الوعاء — بلا حاجة لهدف</option>
                </AppSelect>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label className="text-sm font-medium">المستويات — من الأدنى إلى الأعلى</label>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setFTiers((prev) => [...prev, { ...EMPTY_TIER, threshold: "" }])}
                  disabled={fTiers.length >= 12}
                >
                  <Plus className="size-3.5" /> إضافة مستوى
                </Button>
              </div>

              <div className="rounded-md border p-2">
                {/* ترويسة واحدة بدل تكرار التسميات على كل سطر — أوضح وأوفر للمساحة. */}
                <div className="grid grid-cols-[2rem_1fr_1fr_1fr_2.25rem] items-end gap-2 pb-1 text-xs text-muted-foreground">
                  <span />
                  <span>{fMode === "TARGET_PCT" ? "إذا حقّق من هدفه (٪)" : "إذا بلغت مبيعاته (د.ع)"}</span>
                  <span>فله نسبة (٪)</span>
                  <span>+ مكافأة ثابتة (د.ع)</span>
                  <span />
                </div>
                <div className="space-y-2">
                  {fTiers.map((t, i) => (
                    <div key={i} className="grid grid-cols-[2rem_1fr_1fr_1fr_2.25rem] items-center gap-2">
                      <span className="text-center text-xs font-medium text-muted-foreground tabular-nums">{i + 1}</span>
                      {fMode === "AMOUNT_SLAB" ? (
                        <MoneyInput
                          value={t.threshold}
                          onChange={(value) => setTier(i, "threshold", value)}
                          className="tabular-nums"
                          ariaLabel={`مبلغ حدّ المستوى ${i + 1}`}
                        />
                      ) : (
                        <Input
                          value={t.threshold}
                          onChange={(e) => setTier(i, "threshold", e.target.value)}
                          dir="ltr"
                          inputMode="decimal"
                          className="tabular-nums"
                          aria-label={`حدّ المستوى ${i + 1}`}
                        />
                      )}
                      <Input
                        value={t.ratePct}
                        onChange={(e) => setTier(i, "ratePct", e.target.value)}
                        dir="ltr"
                        inputMode="decimal"
                        className="tabular-nums"
                        placeholder="2"
                        aria-label={`نسبة المستوى ${i + 1}`}
                      />
                      <MoneyInput
                        value={t.fixedBonus}
                        onChange={(value) => setTier(i, "fixedBonus", value)}
                        className="tabular-nums"
                        ariaLabel={`مكافأة المستوى ${i + 1}`}
                      />
                      <Button
                        size="icon"
                        variant="ghost"
                        className="text-destructive"
                        aria-label={`حذف المستوى ${i + 1}`}
                        onClick={() => setFTiers((prev) => prev.filter((_, idx) => idx !== i))}
                        disabled={fTiers.length <= 1}
                      >
                        <Trash2 className="size-4" aria-hidden />
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                النسبة تُضرب في كامل المبلغ المحتسَب عليه (لا في الجزء الزائد عن الحدّ فقط). ولا يقبل النظام أن تقلّ نسبة مستوى أعلى — ولا مكافأته — عن مستوى أدنى منه، حتى لا يخسر الموظف ببيعه أكثر.
              </p>
            </div>

            <div className="rounded-md border p-3 space-y-2.5 bg-muted/15">
              <div className="text-sm font-medium">عمولة الفاتورة الواحدة المقطوعة (اختياري)</div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">مبلغ مقطوع لكل فاتورة مؤهّلة (د.ع)</label>
                  <MoneyInput value={fPerInvoiceFixed} onChange={setFPerInvoiceFixed} ariaLabel="مبلغ مقطوع لكل فاتورة" className="tabular-nums" />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">الحد الأدنى لصافي الفاتورة لتأهّلها (د.ع)</label>
                  <MoneyInput value={fPerInvoiceMinNet} onChange={setFPerInvoiceMinNet} ariaLabel="الحد الأدنى لصافي الفاتورة" className="tabular-nums" />
                </div>
              </div>
              {(() => {
                const perInv = Number(fPerInvoiceFixed || 0);
                const maxPct = Math.max(0, ...fTiers.map((t) => Number(t.ratePct || 0)));
                const sampleSales = 500_000;
                const sampleCount = 10;
                const pctPart = Math.round((sampleSales * maxPct) / 100);
                const fixedPart = Math.round(sampleCount * perInv);
                return (
                  <div className="space-y-1.5 text-xs">
                    <div className="rounded border bg-background px-2.5 py-1.5 text-2xs">
                      <b>محاكاة حية:</b> ١٠ فواتير مؤهّلة بمجموع ٥٠٠٬٠٠٠ د.ع ={" "}
                      <span dir="ltr" className="font-bold tabular-nums text-primary">
                        {iqd(pctPart + fixedPart)}
                      </span>{" "}
                      د.ع ({maxPct > 0 ? `${iqd(pctPart)} نسبة` : "بلا نسبة"}
                      {perInv > 0 ? ` + ${iqd(fixedPart)} مقطوع للفواتير` : ""})
                    </div>
                    {perInv > 0 && maxPct > 0 && (
                      <div className="flex items-start gap-1.5 rounded border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2.5 py-1.5 text-2xs text-[var(--sem-warn)]">
                        <AlertTriangle className="size-3.5 shrink-0 mt-0.5" aria-hidden />
                        <span>تنبيه: هذه الخطة تجمع بين نسبة مئوية ({maxPct}٪) ومبلغ مقطوع ({iqd(perInv)} د.ع/فاتورة) معاً — تأكد أن هذا الجمع مقصود.</span>
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>

            <div className="rounded-md border">
              <button
                type="button"
                onClick={() => setShowExtraBounties((v) => !v)}
                className="flex w-full items-center justify-between px-3 py-2 text-xs font-semibold hover:bg-muted/30 cursor-pointer"
              >
                <span>حوافز ومكافآت إضافية (اختياري — أوامر الشغل / المتجر / مطابقة الدرج)</span>
                {showExtraBounties ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
              </button>
              {showExtraBounties && (
                <div className="grid gap-3 sm:grid-cols-2 p-3 pt-1 border-t">
                  <div className="space-y-1">
                    <label className="text-xs text-muted-foreground">حافز لكل أمر شغل منجز (د.ع)</label>
                    <MoneyInput value={fBountyWo} onChange={setFBountyWo} ariaLabel="حافز أمر الشغل" className="tabular-nums" />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs text-muted-foreground">حافز لكل طلب متجر مجهّز (د.ع)</label>
                    <MoneyInput value={fBountyOnline} onChange={setFBountyOnline} ariaLabel="حافز طلب المتجر" className="tabular-nums" />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs text-muted-foreground">حافز مطابقة درج الكاشير الشهري (د.ع)</label>
                    <MoneyInput value={fCashierAllowance} onChange={setFCashierAllowance} ariaLabel="حافز مطابقة الدرج" className="tabular-nums" />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs text-muted-foreground">سقف التسامح للعجز النقدي (د.ع)</label>
                    <MoneyInput value={fCashierThreshold} onChange={setFCashierThreshold} ariaLabel="سقف التسامح للعجز" className="tabular-nums" />
                  </div>
                </div>
              )}
            </div>

            <TierPlayground tierMode={fMode} tiers={fTiers} />

            <div className="space-y-1">
              <label htmlFor="comm-plan-notes" className="text-sm font-medium">ملاحظات (اختياري)</label>
              <Textarea id="comm-plan-notes" aria-label="ملاحظات الخطة" rows={2} value={fNotes} onChange={(e) => setFNotes(e.target.value)} maxLength={255} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setFormOpen(false)}>إلغاء</Button>
            <Button size="sm" onClick={submitForm} disabled={createMut.isPending || updateMut.isPending}>
              {createMut.isPending || updateMut.isPending ? ACTION_LABELS.saving : "حفظ"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── حوار الإسنادات ── */}
      <Dialog open={assignOpen} onOpenChange={setAssignOpen}>
        {/* عرضٌ واسع + صفٌّ بلا التفاف: الحوار السابق (3xl) كان يقصّ عمودَي «الخطة الجديدة»
            و«إجراء» خلف تمرير أفقيّ فلا يرى المستخدم زرّ الربط أصلاً. */}
        <DialogContent className="sm:max-w-6xl w-[min(1200px,96vw)] max-h-[92dvh] grid-rows-[auto_minmax(0,1fr)_auto]">
          <DialogHeader>
            <DialogTitle>ربط الموظفين بخطط العمولات</DialogTitle>
            <DialogDescription>
              لكل موظف خطة واحدة فعّالة — وربطه بخطة جديدة يوقف خطته السابقة آلياً بنهاية الشهر الذي قبلها.
              يظهر هنا الموظفون المرتبطون بحساب مستخدم فقط، لأنّ المبيعات تُنسَب إلى الحساب الذي أصدر الفاتورة.
            </DialogDescription>
          </DialogHeader>
          <ScrollTableShell maxHeightClass="max-h-full" className="h-full">
            <table className="w-full text-sm">
              <thead className="bg-muted/50">
                <tr>
                  <th className="p-2 text-start">الموظف</th>
                  <th className="p-2 text-start">الفرع</th>
                  <th className="p-2 text-start">خطته الحالية</th>
                  <th className="p-2 text-start">الخطة الجديدة</th>
                  <th className="p-2 text-start whitespace-nowrap">تبدأ من شهر</th>
                  <th className="p-2 text-center">إجراء</th>
                </tr>
              </thead>
              <tbody>
                {(board.data ?? []).map((r) => (
                  <tr key={r.employeeId} className="border-t">
                    <td className="p-2">
                      <div className="font-medium whitespace-nowrap">{r.employeeName}</div>
                      <div className="text-xs text-muted-foreground whitespace-nowrap">
                        {r.position || "—"}
                        {r.employmentStatus === "leave" ? ` · ${employmentStatusLabel("leave")}` : ""}
                      </div>
                    </td>
                    <td className="p-2 text-muted-foreground whitespace-nowrap">{r.branchName || "—"}</td>
                    <td className="p-2">
                      {r.assignment ? (
                        <div>
                          <div className="flex items-center gap-1.5 whitespace-nowrap">
                            <span>{cleanPlanText(r.assignment.planName)}</span>
                            {!r.assignment.planIsActive && (
                              <span className="inline-block rounded-full px-1.5 py-0.5 text-2xs badge-stock-out">
                                معطّلة
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-muted-foreground whitespace-nowrap">
                            منذ <span dir="ltr" className="tabular-nums">{r.assignment.effectiveFrom}</span>
                          </div>
                        </div>
                      ) : (
                        <span className="text-muted-foreground whitespace-nowrap">بلا خطة</span>
                      )}
                    </td>
                    <td className="p-2">
                      {canAssign ? (
                        <AppSelect
                          value={draftPlan[r.employeeId] ?? ""}
                          onValueChange={(next) => setDraftPlan((prev) => ({ ...prev, [r.employeeId]: next }))}
                          className="h-8 w-44 border-input px-2 text-xs"
                          aria-label={`خطة ${r.employeeName}`}
                        >
                          <option value="">اختر خطة…</option>
                          {activePlans.map((p) => (
                            <option key={p.id} value={p.id}>{cleanPlanText(p.name)}</option>
                          ))}
                        </AppSelect>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                    <td className="p-2">
                      {canAssign ? (
                        <Input
                          type="month"
                          dir="ltr"
                          className="h-8 w-36 text-xs tabular-nums"
                          value={draftFrom[r.employeeId] ?? thisMonth()}
                          onChange={(e) => setDraftFrom((prev) => ({ ...prev, [r.employeeId]: e.target.value }))}
                          aria-label={`أول شهر يعمل فيه ${r.employeeName} بالخطة`}
                        />
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                    <td className="p-2 text-center">
                      {canManageAssignments && (
                        <div className="flex items-center justify-center gap-1 whitespace-nowrap">
                          <Button size="sm" variant="outline" disabled={!canAssign || assignMut.isPending} onClick={() => assignRow(r)}>
                            ربط
                          </Button>
                          {r.assignment && (
                            <>
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={!canAssign || replaceMut.isPending}
                                onClick={() => void replaceRow(r)}
                                title={`استبدال الخطة الحالية من ${r.assignment.effectiveFrom} إذا لم يُعتمد الشهر`}
                              >
                                تصحيح
                              </Button>
                              <Button size="sm" variant="ghost" className="text-muted-foreground" disabled={!canEndAssignment || endMut.isPending} onClick={() => void endRow(r)}>
                                إنهاء بنهاية الشهر
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="text-destructive"
                                disabled={!canEndAssignment || cancelAssignMut.isPending}
                                onClick={() => void cancelRow(r)}
                                title={`إلغاء الإسناد بالكامل منذ ${r.assignment.effectiveFrom}`}
                              >
                                إلغاء
                              </Button>
                            </>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
                {board.isLoading && (
                  <tr><td colSpan={6}><LoadingState /></td></tr>
                )}
                {!board.isLoading && (board.data ?? []).length === 0 && (
                  <TableEmptyRow colSpan={6} message="لا موظفين مرتبطين بحسابات مستخدمين — اربط الموظف بحسابه من شاشة الموظف أولاً." />
                )}
              </tbody>
            </table>
          </ScrollTableShell>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setAssignOpen(false)}>إغلاق</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
