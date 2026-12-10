import { ErrorState } from "@/components/PageState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { canUserCrossBranches } from "@/components/form/ScopedBranchSelect";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageHeader } from "@/components/PageHeader";
import { DataTable } from "@/components/data-table/DataTable";

import { confirm } from "@/lib/confirm";
import { D, fmtAr as fmt, formatQuantity } from "@/lib/money";
import { fmtDate } from "@/lib/date";
import { notify } from "@/lib/notify";
import { esc } from "@/lib/printing/brand";
import { paymentMethodLabel } from "@/lib/paymentMethod";
import { trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import { Printer } from "lucide-react";
import { useState } from "react";
import { Link } from "wouter";
import { RowActions } from "@/components/list";

/** طرق الدفع المتاحة لتسوية الأمانة — الخادم يقبل CARD/TRANSFER أيضاً (لا نقتصر على نقدي فقط
 *  كما كانت الشاشة مبرمَجة بصمت). بلا صكوك (قرار مالك: لا تعامل بالصكوك) رغم أن الخادم يقبلها. */
const SETTLEMENT_METHODS: Array<"CASH" | "CARD" | "TRANSFER"> = ["CASH", "CARD", "TRANSFER"];

/** التاريخ المحلّيّ اليوم/أوّل الشهر بصيغة YYYY-MM-DD (افتراضات منتقي الفترة — يغيّرها المستخدم). */
function ymd(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * تسويات الأمانة (ش٥) — لكل مودِع: المستحق + بضاعته المتبقية، وزرّ «تسوية» يُنشئ سند صرف **معلَّقاً**
 * (اعتماد ثنائيّ عبر طابور السندات القائم). راجع design §٩.
 */
/** الخصائص المشتركة لجداول هذه الشاشة: كلٌّ داخل بطاقةٍ تحمل عنوانَه. */
const PANEL_TABLE = { embedded: true, searchable: false, bounded: false, pageSize: 50 } as const;

export default function ConsignmentSettlements() {
  const me = trpc.auth.me.useQuery();
  const branches = trpc.branches.list.useQuery();
  // منتقي فرع صريح إلزامي (عملية مالية — سند صرف حقيقي): فرع المستخدم المُسنَد يُستعمَل صامتاً؛
  // الأدمن/المدير بلا فرع مُسنَد يلزمه اختيارٌ صريح قبل تفعيل زرّ التسوية (نمط PR #288 في
  // Reception.tsx) بدل فرعٍ ١ صامت يُنسَب إليه صرفٌ فعليّ من صندوقه.
  const [pickedBranch, setPickedBranch] = useState<number | null>(null);
  const isElevatedRole = canUserCrossBranches(me.data);
  const defaultAssignedBranch =
    me.data?.branchId != null && Number(me.data.branchId) > 0
      ? Number(me.data.branchId)
      : null;
  const branchId = isElevatedRole
    ? (pickedBranch ?? defaultAssignedBranch)
    : defaultAssignedBranch;
  const needsBranchChoice = branchId == null || !Number.isSafeInteger(branchId) || branchId <= 0;
  const branchName = (branches.data ?? []).find((b) => Number(b.id) === branchId)?.name ?? (needsBranchChoice ? "لم يحدد فرع" : `فرع #${branchId}`);

  // طريقة دفع التسوية — الخادم يقبل بطاقة/تحويل أيضاً وكانت الشاشة تُرسل نقدياً دائماً بصمت.
  const [settlementMethod, setSettlementMethod] = useState<"CASH" | "CARD" | "TRANSFER">("CASH");
  const [settlementReference, setSettlementReference] = useState("");
  const [settlementCardLastFour, setSettlementCardLastFour] = useState("");
  const missingPaymentEvidence =
    (settlementMethod === "TRANSFER" && !settlementReference.trim()) ||
    (settlementMethod === "CARD" && !/^\d{4}$/.test(settlementCardLastFour));

  const queryBranchId = branchId != null && branchId > 0 ? branchId : undefined;
  const balances = trpc.consignments.balancesReport.useQuery(
    queryBranchId != null ? { branchId: queryBranchId } : undefined,
    { enabled: me.data != null },
  );
  const utils = trpc.useUtils();

  const now = new Date();
  const [startDate, setStartDate] = useState(ymd(new Date(now.getFullYear(), now.getMonth(), 1)));
  const [endDate, setEndDate] = useState(ymd(now));
  const margins = trpc.consignments.marginsReport.useQuery(
    { startDate, endDate, branchId: queryBranchId },
    { enabled: me.data != null },
  );
  const marginRows = margins.data?.rows ?? [];
  const marginTotals = margins.data?.totals;

  // كشف تسوية مودِع (معاينة، نفس فترة تقرير الهوامش) — يُفتح بحوار عند اختيار مودِع.
  const [stmtConsignor, setStmtConsignor] = useState<number | null>(null);
  const statement = trpc.consignments.settlementStatement.useQuery(
    { consignorId: stmtConsignor ?? 0, startDate, endDate, branchId: queryBranchId },
    { enabled: stmtConsignor != null && me.data != null },
  );

  const settle = trpc.consignments.createSettlement.useMutation({
    onSuccess: (result) => {
      notify.ok("أنشئت التسوية", result.approvalStatus === "PENDING_APPROVAL"
        ? "بانتظار اعتماد سند الصرف من المالك (طابور السندات)."
        : "سند الصرف معتمد.");
      setSettlementReference("");
      setSettlementCardLastFour("");
      void utils.consignments.balancesReport.invalidate();
      void utils.consignments.marginsReport.invalidate();
      void utils.consignments.settlementStatement.invalidate();
    },
    onError: (e) => notify.err(e),
  });

  async function doSettle(consignorId: number, name: string, owed: string) {
    if (D(owed).lte(0) || branchId == null || needsBranchChoice || missingPaymentEvidence) return;
    const ok = await confirm({
      title: "تسوية مودِع",
      description: `إنشاء سند صرف ${paymentMethodLabel(settlementMethod)} بمبلغ ${fmt(owed)} د.ع للمودِع «${name}» من فرع «${branchName}». يخضع السند لاعتماد المالك. متابعة؟`,
      confirmText: "إنشاء التسوية",
    });
    if (!ok) return;
    settle.mutate({
      consignorId,
      amount: String(owed),
      paymentMethod: settlementMethod,
      referenceNumber: settlementMethod === "CASH" ? undefined : settlementReference.trim() || undefined,
      cardLastFour: settlementMethod === "CARD" ? settlementCardLastFour : undefined,
      branchId,
      clientRequestId: crypto.randomUUID(),
    });
  }

  /** طباعة/تصدير كشف تسوية المودِع — مستند مرافق لسند الصرف (لا مخرج له حتى الآن، المعاينة
   * تظهر بالحوار فقط بلا وسيلة طباعة/حفظ). يفتح نافذة طباعة A4 بسيطة. */
  function printStatement() {
    const s = statement.data;
    if (!s) return;
    const w = window.open("", "_blank", "width=900,height=1000");
    if (!w) { notify.err("حجب المتصفح نافذة الطباعة. اسمح بالنوافذ المنبثقة ثم أعد المحاولة."); return; }
    const lineRows = s.lines
      .map(
        (l) => `<tr><td>${esc(l.productName)} <span class="muted">${esc(l.sku)}</span></td><td class="num">${esc(formatQuantity(l.soldQty))}</td><td class="num">${esc(fmt(l.soldValue))}</td><td class="num">${esc(fmt(l.share))}</td><td class="num">${esc(fmt(l.margin))}</td></tr>`,
      )
      .join("");
    w.document.write(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>كشف تسوية مودِع</title>
      <style>
        body{font-family:Cairo,sans-serif;padding:28px;color:#222}
        h1{margin:0 0 4px;font-size:20px}
        .muted{color:#666;font-size:12px}
        .kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:16px 0}
        .kpi{border:1px solid #ddd;border-radius:8px;padding:8px}
        .kpi .l{font-size:11px;color:#666}
        .kpi .v{font-weight:700;font-size:15px}
        table{width:100%;border-collapse:collapse;margin:12px 0;font-size:12.5px}
        th,td{border:1px solid #ccc;padding:6px 8px;text-align:right}
        thead{background:#f4f4f5}
        td.num{text-align:left;direction:ltr;font-weight:600}
      </style>
      </head><body>
      <h1>كشف تسوية مودِع — ${esc(s.consignorName)}</h1>
      <p class="muted">الفترة من ${esc(s.period.startDate)} إلى ${esc(s.period.endDate)} · طُبع بتاريخ ${esc(fmtDate(new Date()))}</p>
      <div class="kpis">
        <div class="kpi"><div class="l">المستحقّ الحاليّ</div><div class="v">${esc(fmt(s.currentOwed))}</div></div>
        <div class="kpi"><div class="l">مبيعات الفترة</div><div class="v">${esc(fmt(s.period.soldValue))}</div></div>
        <div class="kpi"><div class="l">حصّة المودِع</div><div class="v">${esc(fmt(s.period.share))}</div></div>
        <div class="kpi"><div class="l">هامش المكتبة (${esc(String(s.period.marginPct))}٪)</div><div class="v">${esc(fmt(s.period.margin))}</div></div>
      </div>
      <table><thead><tr><th>المنتج</th><th>كمية</th><th>مُباع</th><th>حصّة</th><th>هامش</th></tr></thead>
      <tbody>${lineRows || `<tr><td colspan="5" class="muted">لا مبيعات في هذه الفترة.</td></tr>`}</tbody></table>
      <p class="muted">البضاعة المتبقية لدى المكتبة: ${esc(formatQuantity(s.remaining.qty))} قطعة — قيمتها بالحصّة ${esc(fmt(s.remaining.valueByShare))} د.ع.</p>
      </body></html>`);
    w.document.close();
    let printed = false;
    const triggerPrint = () => {
      if (printed || w.closed) return;
      printed = true;
      try {
        w.focus();
        w.print();
      } catch {
        // تجاهل إغلاق النافذة المبكر قبل فتح حوار الطباعة
      }
    };
    w.addEventListener("load", () => {
      window.setTimeout(triggerPrint, 150);
    }, { once: true });
    window.setTimeout(triggerPrint, 300);
  }

  const rows = balances.data ?? [];

  return (
    <div className="space-y-4">
      <PageHeader
        title="تسويات الأمانة"
        description="المستحقّ لكل مودِع عن مبيعات بضاعته — تُسوّى بسند صرف يخضع لاعتماد المالك."
      />

      <Card>
        <CardContent className="pt-4 flex flex-wrap items-end gap-4">
          {isElevatedRole ? (
            <div className="space-y-1">
              <Label htmlFor="cs-branch">الفرع <span className="text-destructive">*</span></Label>
              <AppSelect
                id="cs-branch"
                className="h-9 w-56 border-input px-3 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                value={String(branchId ?? "")}
                onValueChange={(next) => setPickedBranch(next ? Number(next) : null)}
              >
                {defaultAssignedBranch == null && <option value="">— اختر الفرع —</option>}
                {(branches.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </AppSelect>
              {needsBranchChoice && (
                <p className="text-[11px] text-destructive">يلزم اختيار الفرع قبل تفعيل التسوية — سند الصرف ينسب لصندوقه.</p>
              )}
            </div>
          ) : (
            <div className="text-xs text-muted-foreground">فرع سند الصرف: <span className="font-semibold text-foreground">{branchName}</span></div>
          )}
          <div className="space-y-1">
            <Label htmlFor="cs-method">طريقة دفع التسوية</Label>
            <AppSelect
              id="cs-method"
              className="h-9 w-40 border-input px-3 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              value={settlementMethod}
              onValueChange={(next) => {
                setSettlementMethod(next as typeof settlementMethod);
                setSettlementReference("");
                setSettlementCardLastFour("");
              }}
            >
              {SETTLEMENT_METHODS.map((m) => <option key={m} value={m}>{paymentMethodLabel(m)}</option>)}
            </AppSelect>
          </div>
          {settlementMethod !== "CASH" && (
            <div className="space-y-1">
              <Label htmlFor="cs-reference">مرجع العملية{settlementMethod === "TRANSFER" ? " (إلزامي)" : " (اختياري)"}</Label>
              <Input id="cs-reference" dir="ltr" className="h-9 w-52" value={settlementReference} onChange={(e) => setSettlementReference(e.target.value)} maxLength={120} />
            </div>
          )}
          {settlementMethod === "CARD" && (
            <div className="space-y-1">
              <Label htmlFor="cs-card-last-four">آخر أربعة أرقام من البطاقة (إلزامي)</Label>
              <Input id="cs-card-last-four" dir="ltr" inputMode="numeric" className="h-9 w-40" value={settlementCardLastFour} onChange={(e) => setSettlementCardLastFour(e.target.value.replace(/\D/g, "").slice(0, 4))} maxLength={4} />
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="text-base">أرصدة المودِعين</CardTitle></CardHeader>
        <CardContent className="p-0">
          <DataTable
            {...PANEL_TABLE}
            data={rows}
            errorState={{ isError: balances.isError, message: balances.error?.message, onRetry: () => void balances.refetch() }}
            loading={balances.isLoading}
            emptyText="لا مودِعين بعد."
            columns={[
              {
                id: "consignor",
                header: "المودِع",
                meta: { width: "wide" },
                cell: ({ row }) => (
                  <Link href={`/suppliers/${row.original.consignorId}/edit`} className="font-medium hover:underline">
                    {row.original.consignorName}
                  </Link>
                ),
              },
              {
                id: "owed",
                header: "المستحق له",
                meta: { kind: "money" },
                cell: ({ row }) => (
                  <div className="space-y-0.5">
                    <div>{fmt(row.original.owed)}</div>
                    {row.original.exceedsAutoSettle ? (
                      <Badge variant="default" className="text-[10px] px-1.5 py-0">
                        تجاوز سقف التسوية
                      </Badge>
                    ) : null}
                  </div>
                ),
              },
              {
                id: "policy",
                header: "سياسة التسوية والركود",
                cell: ({ row }) => {
                  const cycle =
                    row.original.settlementCycle === "WEEKLY"
                      ? "اسبوعية"
                      : row.original.settlementCycle === "BIWEEKLY"
                        ? "نصف شهرية"
                        : row.original.settlementCycle === "MONTHLY"
                          ? "شهرية"
                          : row.original.settlementCycle === "ON_DEMAND"
                            ? "عند الطلب"
                            : row.original.settlementCycle || "شهرية";
                  return (
                    <div className="space-y-0.5 text-xs">
                      <div>الدورة: {cycle}</div>
                      {row.original.autoSettleThreshold && D(row.original.autoSettleThreshold).gt(0) ? (
                        <div className="text-muted-foreground">
                          حد التسوية: {fmt(row.original.autoSettleThreshold)} د.ع
                        </div>
                      ) : null}
                      {row.original.abandonedVariantCount && row.original.abandonedVariantCount > 0 ? (
                        <Badge variant="destructive" className="text-[10px] px-1.5 py-0">
                          راكد ({row.original.abandonedVariantCount} صنف &gt; {row.original.abandonedAfterMonths ?? 12} شهر)
                        </Badge>
                      ) : null}
                    </div>
                  );
                },
              },
              {
                id: "remaining",
                header: "بضاعة متبقية",
                meta: { align: "center" },
                cell: ({ row }) => (
                  <>
                    {row.original.remainingQty}{" "}
                    <span className="text-xs text-muted-foreground">({row.original.variantCount} منتج)</span>
                  </>
                ),
              },
              {
                id: "remainingValue",
                header: "قيمتها (بالحصة)",
                meta: { kind: "money" },
                cell: ({ row }) => <span className="text-muted-foreground">{fmt(row.original.remainingValueByShare)}</span>,
              },
              {
                id: "actions",
                header: "إجراء",
                meta: { kind: "actions" },
                cell: ({ row }) => {
                  const r = row.original;
                  const owed = D(r.owed);
                  return (
                    <RowActions
                      mode="menu"
                      actions={[
                        {
                          key: "settle",
                          kind: "pay",
                          label: owed.gt(0) ? "تسوية" : "لا مستحق",
                          disabled: owed.lte(0) || settle.isPending || needsBranchChoice || missingPaymentEvidence,
                          disabledReason: needsBranchChoice
                            ? "اختر الفرع أولا من أعلى الصفحة"
                            : owed.lte(0)
                              ? "لا يوجد مبلغ مستحق للتسوية"
                              : missingPaymentEvidence
                                ? settlementMethod === "TRANSFER"
                                  ? "أدخل مرجع الحوالة أولا من أعلى الصفحة"
                                  : "أدخل آخر أربعة أرقام من البطاقة أولا من أعلى الصفحة"
                                : "توجد عملية تسوية قيد التنفيذ",
                          onSelect: () => void doSettle(r.consignorId, r.consignorName, r.owed),
                          gate: { roles: ["manager", "accountant"], module: "treasury", level: "FULL" },
                        },
                        {
                          key: "settlement-statement",
                          kind: "view",
                          label: "كشف تسوية",
                          onSelect: () => setStmtConsignor(r.consignorId),
                          gate: { roles: ["manager", "accountant", "auditor"], module: "reports", level: "READ" },
                        },
                        {
                          key: "supplier-statement",
                          kind: "view",
                          label: "كشف حساب",
                          href: `/suppliers-statement?id=${r.consignorId}`,
                          gate: { module: "suppliers", level: "READ" },
                        },
                      ]}
                    />
                  );
                },
              },
            ]}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">هوامش الأمانة</CardTitle>
          <p className="text-xs text-muted-foreground">ربح المكتبة المُحقَّق من بيع بضاعة كل مودِع خلال الفترة (صافي المرتجعات) = المُباع − حصّة المودِع.</p>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-sm">
              <span className="block text-xs text-muted-foreground mb-1">من</span>
              <Input type="date" value={startDate} max={endDate} onChange={(e) => setStartDate(e.target.value)} className="w-40" />
            </label>
            <label className="text-sm">
              <span className="block text-xs text-muted-foreground mb-1">إلى</span>
              <Input type="date" value={endDate} min={startDate} onChange={(e) => setEndDate(e.target.value)} className="w-40" />
            </label>
          </div>
          <DataTable
            {...PANEL_TABLE}
            data={marginRows}
            errorState={{ isError: margins.isError, message: margins.error?.message, onRetry: () => void margins.refetch() }}
            loading={margins.isLoading}
            emptyText="لا مبيعات أمانة في هذه الفترة."
            columns={[
              {
                id: "consignor",
                header: "المودِع",
                meta: { width: "wide" },
                // صفّ الإجماليات يُرسَم في <tfoot> عبر `footer` — لا صفَّ يدويّاً في <tbody>
                // (كان يُحسَب صفَّ بياناتٍ فيدخل الفرزَ والعدّ ويكذب على قارئه).
                footer: () => (marginRows.length > 0 ? "الإجمالي" : null),
                cell: ({ row }) => (
                  <Link href={`/suppliers/${row.original.consignorId}/edit`} className="font-medium hover:underline">
                    {row.original.consignorName}
                  </Link>
                ),
              },
              { id: "soldQty", header: "كمية مباعة", meta: { kind: "number", align: "center" }, cell: ({ row }) => row.original.soldQty },
              {
                id: "soldValue",
                header: "المُباع (صافي)",
                meta: { kind: "money" },
                footer: () => (marginTotals && marginRows.length > 0 ? fmt(marginTotals.soldValue) : null),
                cell: ({ row }) => fmt(row.original.soldValue),
              },
              {
                id: "share",
                header: "حصّة المودِع",
                meta: { kind: "money" },
                footer: () => (marginTotals && marginRows.length > 0 ? fmt(marginTotals.consignorShare) : null),
                cell: ({ row }) => <span className="text-muted-foreground">{fmt(row.original.consignorShare)}</span>,
              },
              {
                id: "margin",
                header: "هامش المكتبة",
                meta: { kind: "money" },
                footer: () =>
                  marginTotals && marginRows.length > 0 ? (
                    <span className="text-[var(--money-positive)]">{fmt(marginTotals.libraryMargin)}</span>
                  ) : null,
                cell: ({ row }) => (
                  <span className="font-semibold text-[var(--money-positive)]">{fmt(row.original.libraryMargin)}</span>
                ),
              },
              {
                id: "marginPct",
                header: "النسبة",
                meta: { kind: "number", align: "center" },
                footer: () => (marginTotals && marginRows.length > 0 ? `${marginTotals.marginPct}٪` : null),
                cell: ({ row }) => <span className="text-muted-foreground">{row.original.marginPct}٪</span>,
              },
            ]}
          />
        </CardContent>
      </Card>

      <Dialog open={stmtConsignor != null} onOpenChange={(o) => !o && setStmtConsignor(null)}>
        <DialogContent className="sm:max-w-3xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>كشف تسوية مودِع{statement.data ? ` — ${statement.data.consignorName}` : ""}</DialogTitle>
          </DialogHeader>
          {statement.isError && <ErrorState message={statement.error.message} onRetry={() => void statement.refetch()} />}
          {statement.isLoading && <p className="text-sm text-muted-foreground py-6 text-center">{ACTION_LABELS.loading}</p>}
          {statement.data && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">الفترة من {statement.data.period.startDate} إلى {statement.data.period.endDate}. مستندٌ استرشاديٌّ للمعاينة يرافق سند التسوية.</p>
                <Button variant="outline" size="sm" onClick={printStatement} className="shrink-0 gap-1">
                  <Printer aria-hidden className="size-3.5" /> طباعة الكشف
                </Button>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <Kpi label="المستحقّ الحاليّ" value={fmt(statement.data.currentOwed)} strong />
                <Kpi label="مبيعات الفترة" value={fmt(statement.data.period.soldValue)} />
                <Kpi label="حصّة المودِع" value={fmt(statement.data.period.share)} />
                <Kpi label={`هامش المكتبة (${statement.data.period.marginPct}٪)`} value={fmt(statement.data.period.margin)} />
              </div>
              <div>
                <div className="text-sm font-medium mb-1">تفصيل المبيعات (صافي المرتجعات)</div>
                <DataTable
                  {...PANEL_TABLE}
                  bounded
                  maxHeightClass="max-h-72"
                  data={statement.data.lines}
                  emptyText="لا مبيعات في هذه الفترة."
                  columns={[
                    {
                      id: "product",
                      header: "المنتج",
                      meta: { width: "wide" },
                      cell: ({ row }) => (
                        <>
                          {row.original.productName} <span className="text-xs text-muted-foreground">{row.original.sku}</span>
                        </>
                      ),
                    },
                    { id: "qty", header: "كمية", meta: { kind: "number", align: "center" }, cell: ({ row }) => formatQuantity(row.original.soldQty) },
                    { id: "sold", header: "مُباع", meta: { kind: "money" }, cell: ({ row }) => fmt(row.original.soldValue) },
                    { id: "share", header: "حصّة", meta: { kind: "money" }, cell: ({ row }) => <span className="text-muted-foreground">{fmt(row.original.share)}</span> },
                    { id: "margin", header: "هامش", meta: { kind: "money" }, cell: ({ row }) => <span className="text-[var(--money-positive)]">{fmt(row.original.margin)}</span> },
                  ]}
                />
              </div>
              <div className="flex flex-wrap items-center gap-3 text-sm border-t pt-3">
                <span>البضاعة المتبقية لدى المكتبة: <b className="tabular-nums">{formatQuantity(statement.data.remaining.qty)}</b> قطعة</span>
                <span className="text-muted-foreground">قيمتها بالحصّة: <span className="tabular-nums" dir="ltr">{fmt(statement.data.remaining.valueByShare)}</span></span>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Kpi({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="rounded-md border p-2">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={`tabular-nums ${strong ? "text-base font-semibold" : "text-sm"}`} dir="ltr">{value}</div>
    </div>
  );
}
