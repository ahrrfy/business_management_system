import { PageHeader } from "@/components/PageHeader";
import { AppSelect } from "@/components/ui/AppSelect";
import { LoadingState, ErrorState } from "@/components/PageState";
import { MonthPicker, thisMonth } from "@/components/form/MonthPicker";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { D, fmt, round2 } from "@/lib/money";
import { fmtDateTime } from "@/lib/date";
import { notify } from "@/lib/notify";
import { confirm } from "@/lib/confirm";
import { trpc } from "@/lib/trpc";
import {
  OPENING_ALLOCATION_ROLES,
  allocationKey,
} from "@/lib/doubleEntryRoleLabels";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  FileDown,
  Printer,
} from "lucide-react";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { Link, useSearch } from "wouter";
import { useEffect, useMemo, useState } from "react";
import { DriftSection } from "@/components/reconcile/DriftSection";
import { DoubleEntryStatus } from "@/components/reconcile/DoubleEntryStatus";
import { ReconcileReasonDialog } from "@/components/reconcile/ReconcileReasonDialog";
import { exportReconcileReport } from "@/components/reconcile/exportReconcileReport";
import type { OpeningAllocation } from "@/components/reconcile/types";

/* ═══════════ شاشة تدقيق التوافق المالي (admin فقط) ═══════════
   تستهلك reports.reconcile (adminProcedure) لكشف الانجراف الصامت بين
   الأرصدة المُشتقّة والمسجَّلة في الذمم والعهد والمخزون والدفتر.
═══════════════════════════════════════════════════════════════ */

function monthBounds(ym: string): { from: string; to: string } {
  const [yStr, mStr] = ym.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) {
    return { from: "", to: "" };
  }
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${y}-${pad2(m)}-01`, to: `${y}-${pad2(m)}-${pad2(lastDay)}` };
}

export default function Reconcile() {
  const searchStr = useSearch();
  const initialSearch = useMemo(() => {
    try {
      const sp = new URLSearchParams(searchStr);
      const m = sp.get("month")?.trim() ?? "";
      const b = Number(sp.get("branch"));
      return {
        month: /^\d{4}-\d{2}$/.test(m) ? m : thisMonth(),
        branch: Number.isInteger(b) && b > 0 ? (b as number | "") : ("" as number | ""),
      };
    } catch {
      return { month: thisMonth(), branch: "" as number | "" };
    }
  }, [searchStr]);

  const [month, setMonth] = useState(initialSearch.month);
  const [branchId, setBranchId] = useState<number | "">(initialSearch.branch);
  const [showMatchedAxes, setShowMatchedAxes] = useState(false);

  useEffect(() => {
    try {
      const sp = new URLSearchParams(searchStr);
      const m = sp.get("month")?.trim() ?? "";
      if (/^\d{4}-\d{2}$/.test(m)) setMonth(m);
      if (sp.has("branch")) {
        const b = Number(sp.get("branch"));
        setBranchId(Number.isInteger(b) && b > 0 ? b : "");
      }
    } catch {}
  }, [searchStr]);
  const [policyReference, setPolicyReference] = useState("");
  const [policyAccountantName, setPolicyAccountantName] = useState("");
  const [openingAllocationAmounts, setOpeningAllocationAmounts] = useState<
    Record<string, string>
  >({});
  /** حوار السبب الموحَّد (بديل window.prompt): إيقاف الدفتر أو مسح مصادقة السياسة.
      يُعلَن هنا مع بقيّة الحالة — أي قبل حاجز «غير المدير» أدناه — التزاماً بقاعدة الخطّافات.
      النوع منفصلٌ عن راية الفتح عمداً: تصفيرُه عند الإغلاق يقلب عناوين الحوار أثناء
      حركة الخروج فيقرأ المستعمل عنواناً غير الذي أكّده. */
  const [reasonKind, setReasonKind] = useState<"STOP" | "CLEAR_POLICY">("STOP");
  const [reasonOpen, setReasonOpen] = useState(false);
  const [reasonText, setReasonText] = useState("");
  const me = trpc.auth.me.useQuery();
  const isAdmin = me.data?.role === "admin" || me.data?.isOwner === true;
  const branches = trpc.branches.list.useQuery(undefined, { enabled: isAdmin });
  // الفحص ثقيل نسبياً — لا يُطلَق إلا للمدير، وبلا إعادة جلب تلقائية.
  const recon = trpc.reports.reconcile.useQuery(
    {
      month,
      branchId: branchId ? Number(branchId) : undefined,
    },
    {
      enabled: isAdmin,
      refetchOnWindowFocus: false,
    },
  );
  const openingPreparation =
    trpc.reports.prepareDoubleEntryShadow.useMutation({
      onError: (error) => notify.err(error),
    });

  const setMode = trpc.reports.setDoubleEntryMode.useMutation({
    onSuccess: (result) => {
      notify.ok(
        result.mode === "SHADOW"
          ? "بدأت المطابقة الموازية وسُجّل القرار في سجل التدقيق."
          : result.mode === "ACTIVE"
            ? "اعتُمد الدفتر المزدوج بالوضع الفعّال الرسمي."
            : "أُوقف الدفتر المزدوج مع حفظ اليوميات التاريخية.",
      );
      setReasonOpen(false);
      setReasonText("");
      void recon.refetch();
    },
    onError: (error) => notify.err(error),
  });
  const setPolicyApproval =
    trpc.reports.setDoubleEntryPolicyApproval.useMutation({
      onSuccess: (result) => {
        notify.ok(
          "cleared" in result
            ? "مُسحت مصادقة السياسة وسُجّل السبب في التدقيق."
            : "سُجل مرجع مصادقة السياسة واسم المحاسب في التدقيق.",
        );
        setPolicyReference("");
        setPolicyAccountantName("");
        setReasonOpen(false);
        setReasonText("");
        void recon.refetch();
      },
      onError: (error) => notify.err(error),
    });

  const data = recon.data;

  // أسماء الأطراف لعرضها بجانب المعرّفات الرقمية — تُجلَب فقط عند وجود انحرافات فعلية لهذا
  // المحور (لا داعٍ لجلب القوائم الكاملة عند عدم وجود صفوف تحتاجها). هذه الاستعلامات (وما
  // تحتها من useMemo) يجب أن تُستدعى في كل تصيير بلا شرط (قاعدة الخطاطيف) — لذا هي **قبل**
  // حاجز «غير المدير» أدناه لا بعده، رغم أنها لا تُفعَّل (enabled) إلا للمدير أصلاً.
  const customersQ = trpc.customers.list.useQuery(undefined, {
    enabled: isAdmin && !!data?.customers.length,
  });
  const suppliersQ = trpc.suppliers.list.useQuery(undefined, {
    enabled: isAdmin && !!data?.suppliers.length,
  });
  const partiesQ = trpc.delivery.listParties.useQuery(
    {},
    { enabled: isAdmin && !!data?.delivery.length },
  );
  const customerNames = useMemo(
    () => new Map((customersQ.data ?? []).map((c) => [c.id, c.name])),
    [customersQ.data],
  );
  const supplierNames = useMemo(
    () => new Map((suppliersQ.data ?? []).map((s) => [s.id, s.name])),
    [suppliersQ.data],
  );
  const partyNames = useMemo(
    () => new Map((partiesQ.data ?? []).map((p) => [p.id, p.name])),
    [partiesQ.data],
  );

  // غير المدير: حاجز واضح (الخادم يرفضها أصلاً بـadminProcedure — هذا دفاع طبقي + رسالة لطيفة).
  if (me.data && !isAdmin) {
    return (
      <div className="p-10 text-center text-muted-foreground">
        هذه الشاشة مخصّصة لمسؤول النظام فقط.
      </div>
    );
  }

  const doubleEntryIssues = data
    ? data.doubleEntry.roles.filter((row) => row.drift !== "0.00").length +
      data.doubleEntry.gapCount +
      data.doubleEntry.missingCount +
      data.doubleEntry.extraCount +
      data.doubleEntry.scopeMismatchCount +
      data.doubleEntry.unreconstructableCount +
      data.doubleEntry.sourceMismatchCount +
      data.doubleEntry.imbalancedJournalCount
    : 0;
  const total = data
    ? data.customers.length +
      data.suppliers.length +
      data.delivery.length +
      data.inventory.length +
      data.ledger.length +
      // Codex P1 #2 (٢٦/٨): محور طلبات المتجر — لو نُسي هنا لَعرض الملخصُ «صفر انحراف»
      // بينما الليل يُصدر WARN، ولحُرم المدير من الصفوف اللازمة للتصحيح اليدويّ.
      (data.onlineOrders?.length ?? 0) +
      // Tier-3 #5 (٢٧/٨): محور أيتام journalLines — نفس السبب: لو نُسي هنا لصار WARN
      // الليلة صامتاً عن المدير.
      (data.journalOrphans?.length ?? 0) +
      // أذونات الاستلام غير المفوترة (GRNI): بضاعة مستلمة مخزنياً دون فاتورة مورد مرحلة في AP
      (data.unbilledGoodsReceipts?.length ?? 0) +
      (data.employeeAdvances?.length ?? 0) +
      doubleEntryIssues
    : 0;
  const loading = me.isLoading || (isAdmin && recon.isLoading);

  // تصدير Excel — ورقة مستقلّة لكل محور بنفس بيانات الجدول المعروض (تشمل الأسماء حيث توفّرت).
  function exportAll() {
    if (!data) return;
    exportReconcileReport({
      data,
      branchId,
      branches: branches.data,
      customerNames,
      supplierNames,
      partyNames,
    });
  }

  async function requestActivation() {
    if (
      !(await confirm({
        variant: "danger",
        title: "اعتماد الدفتر المزدوج بالوضع الفعّال الرسمي؟",
        description:
          "بعد التفعيل الرسمي سيفشل أي حدث مالي لا يملك ربطاً محاسبياً أو بيانات مكتملة، وستتراجع العملية كاملة حفاظاً على توازن الدفاتر. هل راجعت جميع متطلبات البوابة وتريد المتابعة؟",
        confirmText: "اعتماد التفعيل الرسمي",
      }))
    )
      return;
    setMode.mutate({ target: "ACTIVE" });
  }

  async function requestStartShadow() {
    const prepared = openingPreparation.data;
    if (!prepared) {
      notify.warn("أعدّ معاينة الافتتاح أولاً.");
      return;
    }
    if (!prepared.preview.canApprove) {
      notify.warn("لا يمكن بدء الظل قبل معالجة موانع لقطة الافتتاح.");
      return;
    }
    if (
      !(await confirm({
        variant: "warning",
        title: "تأكيد لقطة القطع وبدء وضع الظل؟",
        description:
          "ستُعاد مطابقة البصمة داخل معاملة ذرية. اللقطة تنقل أرصدة الميزانية عند القطع ولا تعيد بناء أرباح وخسائر ما قبل تاريخ القطع.",
        confirmText: "بدء وضع الظل",
      }))
    )
      return;
    setMode.mutate({
      target: "SHADOW",
      preparationToken: prepared.preparationToken,
      expectedOpeningHash: prepared.preview.openingHash,
      allocations: prepared.preview.manualAllocations,
    });
  }

  function prepareInitialOpening() {
    setOpeningAllocationAmounts({});
    openingPreparation.mutate({ allocations: [] });
  }

  function prepareAllocatedOpening() {
    const prepared = openingPreparation.data;
    if (!prepared) return;
    const allocations: OpeningAllocation[] = [];
    try {
      for (const scope of prepared.preview.unallocatedOpeningBalance.scopes) {
        let allocated = D(0);
        for (const role of OPENING_ALLOCATION_ROLES) {
          const raw = (openingAllocationAmounts[allocationKey(scope.branchId, role)] ?? "").trim();
          if (!raw) continue;
          if (!/^\d+(?:\.\d{1,2})?$/.test(raw) || !D(raw).isPositive()) {
            notify.warn("كل مبلغ تخصيص يجب أن يكون موجباً وبدقة منزلتين كحد أقصى.");
            return;
          }
          const amount = round2(D(raw)).toFixed(2);
          allocated = allocated.plus(amount);
          allocations.push({
            role,
            branchId: scope.branchId,
            debit: scope.debit !== "0.00" ? amount : "0.00",
            credit: scope.credit !== "0.00" ? amount : "0.00",
          });
        }
        const required = D(scope.debit).plus(scope.credit);
        if (!round2(allocated).eq(round2(required))) {
          notify.warn(
            `تخصيص النطاق ${scope.branchId == null ? "العام" : `فرع ${scope.branchId}`} يجب أن يساوي ${fmt(required.toFixed(2))}.`,
          );
          return;
        }
      }
    } catch {
      notify.warn("تعذّر قراءة مبالغ التخصيص؛ راجع القيم المدخلة.");
      return;
    }
    openingPreparation.mutate({ allocations });
  }

  /** إيقاف الدفتر المزدوج — السبب إلزاميّ (10 أحرف فأكثر) والتأكيد صريحٌ في الحوار نفسه. */
  function requestStop() {
    setReasonText("");
    setReasonKind("STOP");
    setReasonOpen(true);
  }

  function approvePolicy() {
    const reference = policyReference.trim();
    const accountantName = policyAccountantName.trim();
    if (reference.length < 10) {
      notify.warn("مرجع المصادقة يجب ألا يقل عن 10 أحرف.");
      return;
    }
    if (accountantName.length < 3) {
      notify.warn("اسم المحاسب يجب ألا يقل عن 3 أحرف.");
      return;
    }
    setPolicyApproval.mutate({
      action: "APPROVE",
      reference,
      accountantName,
    });
  }

  /** مسح مصادقة السياسة — السبب إلزاميّ (10 أحرف فأكثر) ويُحفظ في سجل التدقيق. */
  function clearPolicyApproval() {
    setReasonText("");
    setReasonKind("CLEAR_POLICY");
    setReasonOpen(true);
  }

  /** إرسال حوار السبب — يحفظ نفس الحدّ الأدنى ونفس رسائل التحذير لكلا المسارين.
      الزرّ مُعطَّل تحت 10 أحرف، والفحص هنا يبقى دفاعاً ثانياً لا يُسقَط. */
  function submitReasonDialog() {
    const trimmed = reasonText.trim();
    if (reasonKind === "STOP") {
      if (trimmed.length < 10) {
        notify.warn("سبب الإيقاف يجب ألا يقل عن 10 أحرف.");
        return;
      }
      setMode.mutate({ target: "OFF", reason: trimmed });
      return;
    }
    if (reasonKind === "CLEAR_POLICY") {
      if (trimmed.length < 10) {
        notify.warn("سبب المسح يجب ألا يقل عن 10 أحرف.");
        return;
      }
      setPolicyApproval.mutate({ action: "CLEAR", reason: trimmed });
    }
  }

  return (
    <div className="space-y-2.5">
      <PageHeader
        title="تدقيق التوافق المالي"
        description="يكشف الانجراف الصامت في ذمم العملاء والموردين، عهدة تحصيلات التوصيل، المخزون والدفتر. الأخضر = متوازن، الأحمر = انحراف يستوجب المراجعة. لا يصحّح النظام أي فرق بصمت."
        actions={
          <div className="flex items-center gap-2">
            {data && (
              <span className="text-xs text-muted-foreground" dir="ltr">
                آخر فحص:{" "}
                <span dir="ltr" className="tabular-nums">
                  {fmtDateTime(data.runAt)}
                </span>
              </span>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!data}
              onClick={() => {
                if (!data) return;
                const branchLabel = branchId
                  ? (branches.data?.find((b) => b.id === Number(branchId))?.name ?? String(branchId))
                  : "كل الفروع";
                const rows = [
                  { axis: "ذمم العملاء", count: String(data.customers.length), status: data.customers.length === 0 ? "متطابق" : "انحراف" },
                  { axis: "ذمم الموردين", count: String(data.suppliers.length), status: data.suppliers.length === 0 ? "متطابق" : "انحراف" },
                  { axis: "شركات التوصيل", count: String(data.delivery.length), status: data.delivery.length === 0 ? "متطابق" : "انحراف" },
                  { axis: "أرصدة المخزون", count: String(data.inventory.length), status: data.inventory.length === 0 ? "متطابق" : "انحراف" },
                  { axis: "حسابات الأستاذ", count: String(data.ledger.length), status: data.ledger.length === 0 ? "متطابق" : "انحراف" },
                  { axis: "سطور يومية بلا حساب", count: String(data.journalOrphans?.length ?? 0), status: (data.journalOrphans?.length ?? 0) === 0 ? "متطابق" : "انحراف" },
                  { axis: "وصولات استلام غير مفوترة", count: String(data.unbilledGoodsReceipts?.length ?? 0), status: (data.unbilledGoodsReceipts?.length ?? 0) === 0 ? "متطابق" : "انحراف" },
                  { axis: "سلف وذمم الموظفين", count: String(data.employeeAdvances?.length ?? 0), status: (data.employeeAdvances?.length ?? 0) === 0 ? "متطابق" : "انحراف" },
                ];
                const driftCount = rows.reduce((acc, r) => acc + Number(r.count), 0);
                printReportDoc({
                  title: "تقرير تدقيق التوافق المالي",
                  headerExtra: [
                    { label: "شهر المطابقة", value: month },
                    { label: "الفرع", value: branchLabel },
                  ],
                  columns: [
                    { key: "axis", label: "المحور الرقابي" },
                    { key: "count", label: "عدد الانحرافات", align: "center" },
                    { key: "status", label: "الحالة", align: "center" },
                  ],
                  rows,
                  summary: [{ label: "إجمالي الانحرافات المرصودة", value: `${driftCount} حالة`, large: true, bold: true, currency: false }],
                  signatures: [{ label: "معدّ التدقيق / المحاسب" }, { label: "اعتماد الإدارة" }],
                });
              }}
              className="inline-flex items-center gap-1.5"
            >
              <Printer aria-hidden className="size-3.5" />
              طباعة A4
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!data}
              onClick={exportAll}
              className="inline-flex items-center gap-1.5"
            >
              <FileDown aria-hidden className="size-3.5" />
              تصدير Excel
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!isAdmin || recon.isFetching}
              onClick={() => recon.refetch()}
            >
              {recon.isFetching ? "جارٍ الفحص…" : "إعادة الفحص"}
            </Button>
          </div>
        }
      />

      <Card>
        <CardContent className="flex flex-wrap items-end gap-2.5 p-2.5">
          <div className="flex flex-col gap-1">
            <label className="text-2xs text-muted-foreground">
              شهر المطابقة
            </label>
            <MonthPicker
              value={month}
              onChange={setMonth}
              ariaLabel="شهر مطابقة الدفتر المزدوج"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="reconcile-branch" className="text-2xs text-muted-foreground">الفرع</label>
            <AppSelect
              id="reconcile-branch"
              aria-label="الفرع"
              className="h-8 text-xs"
              value={String(branchId)}
              onValueChange={(next) =>
                setBranchId(
                  next ? Number(next) : "",
                )
              }
            >
              <option value="">كل الفروع</option>
              {branches.data?.map((branch) => (
                <option key={branch.id} value={branch.id}>
                  {branch.name}
                </option>
              ))}
            </AppSelect>
          </div>
          <p className="max-w-xl text-2xs text-muted-foreground">
            نطاق التقرير يتبع تاريخ القيد داخل الشهر والفرع المختارين. بوابة التفعيل الرسمي مستقلة وتفحص كل الأحداث منذ بدء المطابقة الموازية على جميع الفروع.
          </p>
        </CardContent>
      </Card>

      {loading && <LoadingState />}

      {recon.error && (
        <ErrorState
          message={`تعذّر التدقيق: ${recon.error.message}`}
          onRetry={() => recon.refetch()}
        />
      )}

      {data && !recon.error && (
        <>
          <DoubleEntryStatus
            reconciliation={data.doubleEntry}
            activation={data.activation}
            openingPreparation={openingPreparation.data ?? null}
            openingPreparationError={openingPreparation.error?.message ?? null}
            preparingOpening={openingPreparation.isPending}
            busy={
              setMode.isPending ||
              setPolicyApproval.isPending ||
              openingPreparation.isPending
            }
            openingAllocationAmounts={openingAllocationAmounts}
            onOpeningAllocationAmountChange={(key, value) =>
              setOpeningAllocationAmounts((current) => ({
                ...current,
                [key]: value,
              }))
            }
            policyReference={policyReference}
            policyAccountantName={policyAccountantName}
            onPolicyReferenceChange={setPolicyReference}
            onPolicyAccountantNameChange={setPolicyAccountantName}
            onApprovePolicy={approvePolicy}
            onClearPolicy={clearPolicyApproval}
            onPrepareShadow={prepareInitialOpening}
            onPrepareAllocatedShadow={prepareAllocatedOpening}
            onStartShadow={requestStartShadow}
            onActivate={requestActivation}
            onStop={requestStop}
          />

          <Card>
            <CardContent
              className={`px-3 py-2 text-center text-xs font-bold inline-flex items-center justify-center gap-1.5 w-full ${
                total === 0 ? "badge-status-active" : "bg-[var(--sem-neg-bg)] text-[var(--sem-neg)]"
              }`}
            >
              {total === 0 ? (
                <>
                  <Check aria-hidden className="size-4" />
                  كل المحاور متوازنة — لا انحراف
                </>
              ) : (
                <>
                  <AlertTriangle aria-hidden className="size-4" />
                  {`${total} انحراف يستوجب المراجعة`}
                </>
              )}
            </CardContent>
          </Card>

          {(() => {
            const { from: mFrom, to: mTo } = monthBounds(month);
            const buildCtxQuery = (extra: Record<string, string | number | undefined>) => {
              const sp = new URLSearchParams();
              for (const [k, v] of Object.entries(extra)) {
                if (v !== undefined && v !== "") sp.set(k, String(v));
              }
              if (branchId) sp.set("branch", String(branchId));
              if (mFrom) sp.set("from", mFrom);
              if (mTo) sp.set("to", mTo);
              const qs = sp.toString();
              return qs ? `?${qs}` : "";
            };

            const sections = [
              {
                key: "customers",
                title: "ذمم الزبائن",
                desc: "الفرق بين الرصيد المُشتق من الفواتير (الإجمالي − المسدّد − المرتجع) والرصيد الدفتري المسجّل للزبون.",
                idLabel: "رقم الزبون",
                money: true,
                rows: data.customers,
                names: customerNames,
                link: (id: number) => `/customers-statement${buildCtxQuery({ id })}`,
                linkLabel: "كشف الحساب",
              },
              {
                key: "suppliers",
                title: "ذمم المجهزين",
                desc: "الفرق بين الرصيد المُشتق من المشتريات والتسديدات والرصيد الدفتري المسجّل للمجهز.",
                idLabel: "رقم المجهز",
                money: true,
                rows: data.suppliers,
                names: supplierNames,
                link: (id: number) => `/suppliers-statement${buildCtxQuery({ id })}`,
                linkLabel: "كشف الحساب",
              },
              {
                key: "delivery",
                title: "عهدة تحصيلات التوصيل",
                desc: "الفرق بين مبالغ التحصيل عند التسليم المسلّمة للمندوب والمبالغ المورّدة أو المسوّاة وبين رصيد عهدته المسجّل.",
                idLabel: "رقم جهة التوصيل",
                money: true,
                rows: data.delivery,
                names: partyNames,
                link: (id: number) => `/delivery?tab=settlement&party=${id}${branchId ? `&branch=${branchId}` : ""}`,
                linkLabel: "تسوية التوصيل",
              },
              {
                key: "inventory",
                title: "أرصدة المخزون",
                desc: "رصيد مخزني سالب لصنف في فرع — يجب ألا يقل الرصيد الفعلي عن صفر.",
                idLabel: "رقم الصنف",
                rows: data.inventory,
                link: () => `/inventory${branchId ? `?branch=${branchId}` : ""}`,
                linkLabel: "المخزون",
                action:
                  data.inventory.length > 0 ? (
                    <Link
                      href={`/stocktakes/new?variants=${Array.from(new Set(data.inventory.map((r) => r.id))).join(",")}&name=${encodeURIComponent("جرد تحقّق — انحرافات التدقيق المالي")}${branchId ? `&branch=${branchId}` : ""}`}
                    >
                      <Button
                        size="sm"
                        className="inline-flex items-center gap-1.5"
                      >
                        <ClipboardList aria-hidden className="size-4" />
                        أنشئ جلسة جرد لهذه الأصناف
                      </Button>
                    </Link>
                  ) : null,
              },
              {
                key: "ledger",
                title: "قيود الدفتر والربحية",
                desc: "قيود لا يتطابق فيها مجمل الربح مع معادلة (الإيراد − كلفة البضاعة المباعة).",
                idLabel: "رقم القيد",
                money: true,
                rows: data.ledger,
              },
              {
                key: "onlineOrders",
                title: "طلبات المتجر وإرساليات التوصيل",
                desc: "فروقات حالة أو إسناد بين سجل طلبات المتجر وسجل إرساليات التوصيل تستوجب المراجعة اليدوية.",
                idLabel: "رقم الطلب",
                rows: data.onlineOrders ?? [],
                link: (id: number) => `/store-admin?tab=orders&orderId=${id}${branchId ? `&branch=${branchId}` : ""}`,
                linkLabel: "فتح الطلب",
              },
              {
                key: "journalOrphans",
                title: "سطور يومية غير مربوطة بحساب",
                desc: "سطور قيود يومية مرحّلة تفتقد الربط بحساب في دليل الحسابات المعتمد.",
                idLabel: "رقم السطر",
                rows: data.journalOrphans ?? [],
              },
              {
                key: "unbilledGoodsReceipts",
                title: "وصولات استلام مخزني غير مفوترة",
                desc: "بضاعة مستلمة ومثبتة مخزنياً لم تقابلها فاتورة شراء مرحّلة في ذمم المجهزين بعد.",
                idLabel: "رقم وصل الاستلام",
                money: true,
                rows: data.unbilledGoodsReceipts ?? [],
                link: (id: number) => {
                  const sp = new URLSearchParams();
                  sp.set("q", String(id));
                  if (branchId) sp.set("branchId", String(branchId));
                  return `/purchases?${sp.toString()}`;
                },
                linkLabel: "أوامر الشراء",
              },
              {
                key: "employeeAdvances",
                title: "سلف وذمم الموظفين",
                desc: "مطابقة مجموع أرصدة السلف المتبقية في الموارد البشرية مع صافي حساب سلف الموظفين في الأستاذ العام.",
                idLabel: "رقم السلفة / الموظف",
                money: true,
                rows: data.employeeAdvances ?? [],
              },
            ];

            const driftingSections = sections.filter((s) => s.rows.length > 0);
            const matchedSections = sections.filter((s) => s.rows.length === 0);

            return (
              <>
                {driftingSections.map(({ key, ...sectionProps }) => (
                  <DriftSection key={key} {...sectionProps} />
                ))}

                {matchedSections.length > 0 && (
                  <div className="rounded-xl border border-[var(--sem-pos)]/25 bg-[var(--sem-pos-bg)]/45 px-3.5 py-2.5 transition-colors">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <span className="inline-flex items-center gap-1.5 text-xs font-bold text-[var(--sem-pos)]">
                          <Check aria-hidden className="size-3.5 shrink-0" />
                          المحاور المتطابقة ({matchedSections.length} من {sections.length} — صفر انحراف)
                        </span>
                        {!showMatchedAxes && (
                          <div className="flex flex-wrap items-center gap-1">
                            {matchedSections.map((s) => (
                              <span
                                key={s.key}
                                className="rounded-full border border-[var(--sem-pos)]/20 bg-background/75 px-2 py-0.5 text-2xs text-muted-foreground"
                              >
                                {s.title}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 shrink-0 gap-1 px-2.5 text-xs text-muted-foreground hover:text-foreground"
                        onClick={() => setShowMatchedAxes((prev) => !prev)}
                      >
                        {showMatchedAxes ? (
                          <>
                            <ChevronUp aria-hidden className="size-3.5" />
                            طيّ المتطابق
                          </>
                        ) : (
                          <>
                            <ChevronDown aria-hidden className="size-3.5" />
                            عرض المتطابق
                          </>
                        )}
                      </Button>
                    </div>
                    {showMatchedAxes && (
                      <div className="mt-2.5 space-y-2 border-t border-[var(--sem-pos)]/15 pt-2.5">
                        {matchedSections.map(({ key, ...sectionProps }) => (
                          <DriftSection key={key} {...sectionProps} />
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </>
            );
          })()}
        </>
      )}

      {/* حوار السبب الموحَّد — بديل window.prompt + window.confirm المتتاليَين.
          يجمع في خطوةٍ واحدة: السبب الإلزاميّ (10 أحرف فأكثر، مطابقاً لعقد الخادم 10..500)
          ونصّ التحذير الذي كان في window.confirm، فلا يسقط حارسٌ ولا معلومة. */}
      <ReconcileReasonDialog
        open={reasonOpen}
        onOpenChange={setReasonOpen}
        reasonKind={reasonKind}
        reasonText={reasonText}
        onReasonTextChange={setReasonText}
        isPending={setMode.isPending || setPolicyApproval.isPending}
        onSubmit={submitReasonDialog}
      />
    </div>
  );
}
