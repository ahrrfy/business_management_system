import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CalendarClock, Download, Printer, Receipt } from "lucide-react";
import { downloadOfficialPdf } from "@/lib/exportPdf";
import { AutoPrintOnce } from "@/components/AutoPrintOnce";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/PageHeader";
import { ErrorState } from "@/components/PageState";
import { Label } from "@/components/ui/label";
import { notify } from "@/lib/notify";
import { DocumentWhatsAppDialog } from "@/components/DocumentWhatsAppDialog";
import { CopyInline } from "@/components/CopyButton";
import { CopyAsMenu } from "@/lib/copy/CopyAsMenu";
import { formatQuotationAsWhatsApp } from "@/lib/copy/formatters";
import { confirm } from "@/lib/confirm";
import { fmtDate } from "@/lib/date";
import { buildQuotationMessage } from "@/lib/whatsapp";
import { D, fmt, round2, formatQuantity, moneyInput } from "@/lib/money";
import { isCompleteNonNegativeMoneyInput } from "@/lib/quotationPayload";
import { MoneyInput } from "@/components/form/MoneyInput";
import { PaymentReferenceField } from "@/components/pos/PaymentReferenceField";
import { AppSelect } from "@/components/ui/AppSelect";
import { getDeviceCode } from "@/lib/offline/outbox";
import { allocateLineTax, splitDocumentNotes } from "@/components/invoice";
import { cn } from "@/lib/utils";
import { printQuotation } from "@/lib/printing/printTemplates";
import { printQuotationThermal } from "@/lib/printing/thermalAdminReceipts";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { variantDescriptor, variantDisplayName } from "@shared/variantDisplay";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { hasModuleAccess, moduleAccessAllowed, type PermissionMap, type RoleKey,
} from "@shared/permissions";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import {
  POS_ENABLED_PAYMENT_METHODS,
  isPosPaymentMethodEnabled,
  type PosEnabledPaymentMethod,
} from "@shared/posPaymentPolicy";
import { summarizeTenderLegs } from "@shared/tenderBreakdown";
import { SplitTenderButton } from "@/components/payments/SplitTenderButton";
import { useSplitTender } from "@/components/payments/useSplitTender";
import type { ReactNode } from "react";
import { useState } from "react";
import { Link, useParams, useSearch } from "wouter";
import { ACTION_LABELS } from "@shared/actionLabels";
import { paymentMethodTermOptions } from "@shared/terms";

const STATUS: Record<string, string> = {
  DRAFT: "مسوّدة",
  SENT: "مُرسَل",
  ACCEPTED: "مقبول",
  REJECTED: "مرفوض",
  CONVERTED: "محوّل لفاتورة",
  EXPIRED: "منتهٍ",
};
const TIER: Record<string, string> = { RETAIL: "مفرد", WHOLESALE: "جملة", GOVERNMENT: "حكومي",
};

/** صفُّ بند عرض السعر — مشتقٌّ من عقد `quotations.get`. */
type QuotationItemRow = NonNullable<RouterOutputs["quotations"]["get"]>["items"][number];

/**
 * أعمدة بنود عرض السعر. دالّة لا ثابت لأنّ ذيل «مجموع البنود» يحمل مجموع المستند —
 * ولأنّ الشاشة تخرج مبكّراً قبل توفّر البيانات فلا يصحّ بناؤها بـuseMemo بعد ذلك الخروج.
 */
function quotationItemColumns(subtotal: string): ColumnDef<QuotationItemRow, unknown>[] {
  return [
    {
      id: "product",
      header: "المنتج",
      accessorFn: (it) =>
        variantDisplayName({
          productName: it.productName ?? "—",
          variantName: it.variantName,
          color: it.color,
          size: it.size,
          variantKind: it.variantKind,
          sku: it.sku,
        }),
      meta: { width: "wide", wrap: true },
      footer: "مجموع البنود",
      cell: ({ row }) => {
        const it = row.original;
        const desc = variantDescriptor({
          productName: it.productName ?? "—",
          variantName: it.variantName,
          color: it.color,
          size: it.size,
          variantKind: it.variantKind,
          sku: it.sku,
        });
        return (
          <div className="flex flex-col">
            <span className="font-semibold text-foreground">
              {it.productName ?? "—"}
              {desc ? <span className="text-muted-foreground font-normal"> — {desc}</span> : null}
            </span>
            {it.sku ? (
              <span className="text-xs text-muted-foreground font-mono" dir="ltr">
                {it.sku}
              </span>
            ) : null}
          </div>
        );
      },
    },
    { id: "unit", header: "الوحدة", accessorFn: (it) => it.unitName, cell: ({ row }) => <span className="text-muted-foreground">{row.original.unitName}</span> },
    { id: "quantity", header: "الكمية", accessorFn: (it) => formatQuantity(it.quantity), meta: { kind: "number", align: "center" }, cell: ({ row }) => formatQuantity(row.original.quantity) },
    // `accessorFn` نصُّ العرض (للنسخ) ⇒ `sortingFn` صريحٌ بـDecimal: الفرز الافتراضيّ نصّيّ
    // فيقرأ «1,234» أصغر من «999» ويقلب ترتيب البنود.
    { id: "unitPrice", header: "سعر الوحدة", accessorFn: (it) => fmt(it.unitPrice), meta: { kind: "money" }, sortingFn: (a, b) => D(a.original.unitPrice).cmp(D(b.original.unitPrice)), cell: ({ row }) => fmt(row.original.unitPrice) },
    { id: "total", header: "الإجمالي", accessorFn: (it) => fmt(it.total), meta: { kind: "money" }, sortingFn: (a, b) => D(a.original.total).cmp(D(b.original.total)), footer: fmt(subtotal), cell: ({ row }) => fmt(row.original.total) },
  ];
}
const STATUS_CLS: Record<string, string> = {
  DRAFT: "bg-muted text-foreground/70",
  SENT: "bg-[var(--sem-info-bg)] text-[var(--sem-info)]",
  ACCEPTED: "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]",
  REJECTED: "bg-[var(--sem-neg-bg)] text-[var(--sem-neg)]",
  CONVERTED: "bg-primary/15 text-primary",
  EXPIRED: "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]",
};
/**
 * وصلُ برنامج v2 §٦ ق٦ (٤/٩/٢٦): خياراتُ طريقة الدفع من `shared/terms.ts` مباشرة —
 * كانت مصفوفةً محلّية بأربعة عناصر تنجرف مع نسخ الشاشات الأخرى (`نقدي`/`نقداً` مثالاً حيّ).
 * السياسةُ الحاكمة `INBOUND_ENABLED_PAYMENT_METHODS` (CASH/CARD/TRANSFER/WALLET) — لا
 * CHECK ولا TELECOM في مسار القبض بقرار المالك. حارس `check:vocabulary`.
 */
const METHODS = paymentMethodTermOptions(POS_ENABLED_PAYMENT_METHODS);
type QuotationPayMethod = PosEnabledPaymentMethod;
/** حقل وصفي: عنوان صغير + قيمة. */
function Field({
  label,
  children,
  truncate = false,
}: {
  label: string;
  children: ReactNode;
  truncate?: boolean;
}) {
  return (
    <div className="space-y-0.5 min-w-0">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn("font-medium", truncate ? "truncate" : "break-words")}>{children}</div>
    </div>
  );
}

/** سطر في لوحة الملخّص المالي: تسمية يميناً + مبلغ يساراً (LTR، محمي ضد الاقتطاع). */
function SummaryRow({
  label,
  value,
  strong,
}: {
  label: string;
  value: string;
  strong?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-3 min-w-0 py-0.5">
      <span
        className={cn(
          "text-muted-foreground shrink-0",
          strong && "font-semibold text-foreground",
        )}
      >
        {label}
      </span>
      <span
        dir="ltr"
        className={cn(
          "tabular-nums shrink-0 whitespace-nowrap text-end",
          strong ? "text-base sm:text-lg font-bold" : "text-sm font-medium",
        )}
      >
        {fmt(value)}
      </span>
    </div>
  );
}

export default function QuotationDetail() {
  const params = useParams();
  const search = useSearch();
  const quotationId = Number(params.id);
  const utils = trpc.useUtils();
  const q = trpc.quotations.get.useQuery({ quotationId }, { enabled: Number.isFinite(quotationId) },
  );

  // بوّابة عرض مطابقة للخادم: الكتابة (setStatus/convert) salesManagerProcedure(["manager"],"sales","FULL")
  // — نفس دالة الخادم moduleAccessAllowed (لا قائمة أدوار حرفية) ⇒ لا تباعُد (نمط InvoiceDetail).
  const me = trpc.auth.me.useQuery();
  const meOverride = (me.data?.permissionsOverride ?? null) as PermissionMap | null;
  const legacyQuotationsWrite =
    !!me.data?.role &&
    meOverride?.sales !== "NONE" &&
    (moduleAccessAllowed(me.data.role as RoleKey, meOverride, "sales", "FULL", ["manager"]) ||
      (hasModuleAccess(me.data.role as RoleKey, meOverride, "sales", "READ") &&
        moduleAccessAllowed(me.data.role as RoleKey, meOverride, "crm", "FULL", ["manager", "sales_rep"])));
  const canEdit = canLifecycleOperation(me.data, "quotations.update", legacyQuotationsWrite);
  const canSetStatus = canLifecycleOperation(me.data, "quotations.setStatus", legacyQuotationsWrite);
  const canConvert = canLifecycleOperation(me.data, "quotations.convert", legacyQuotationsWrite);
  const canManage = canEdit || canSetStatus || canConvert;

  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [payAmount, setPayAmount] = useState("");
  const [payMethod, setPayMethod] = useState<QuotationPayMethod>("CASH");
  const [payReference, setPayReference] = useState("");
  const [extendOpen, setExtendOpen] = useState(false);
  const [extendValidUntil, setExtendValidUntil] = useState("");
  const [extendReason, setExtendReason] = useState("");

  const [externalAttempt, setExternalAttempt] = useState<{
    attemptId: number | null;
    requestId: string;
    deviceId: string;
    fingerprint: string;
    confirmed: boolean;
  } | null>(null);
  const initiateExternal = trpc.sales.initiateExternalPayment.useMutation();
  const confirmExternal = trpc.sales.confirmExternalPayment.useMutation();
  const splitTender = useSplitTender({
    branchId: Number(q.data?.branchId ?? 0),
    ownerId: me.data?.id,
    sessionKey: `quotation-convert:${quotationId}`,
    channel: "SALES_COLLECTION",
    canConfirm: canConvert,
    disabled: !canConvert || !q.data?.branchId,
  });

  const refresh = async () => {
    await Promise.all([utils.quotations.get.invalidate({ quotationId }), utils.quotations.list.invalidate(),
    ]);
  };

  const setStatus = trpc.quotations.setStatus.useMutation({
    onSuccess: async () => { setDone("تم تحديث الحالة."); setError(""); await refresh(); },
    onError: (e) => { setError(e.message); setDone(""); },
  });
  const extendValidity = trpc.quotations.extendValidity.useMutation({
    onSuccess: async (r) => {
      setDone(`تم تمديد صلاحية عرض السعر حتى ${r.validUntil}.`);
      setError("");
      setExtendOpen(false);
      setExtendReason("");
      await refresh();
    },
    onError: (e) => { setError(e.message); setDone(""); },
  });
  // «مُرسَل» يصف تسليم العرض للعميل فعلاً، لا فتح نافذة واتساب أو إنشاء PDF فقط.
  // هذا يظل انتقالَ حالةٍ وثائقيّاً فقط؛ البيع/المخزون لا يبدأان إلا من convert الصريح لاحقاً.
  const markQuotationSentAfterDelivery = () => {
    if (q.data?.status !== "DRAFT" || !canManage) return;
    setStatus.mutate({ quotationId, status: "SENT" });
  };
  const convert = trpc.quotations.convert.useMutation({
    onSuccess: async (r) => {
      splitTender.reset(true);
      setDone(r.alreadyConverted ? "مُحوّل مسبقاً." : `تم التحويل إلى الفاتورة رقم ${r.invoiceNumber ?? r.invoiceId}.`,
      );
      setError("");
      await refresh();
    },
    onError: (e) => { setError(e.message); setDone(""); },
  });

  if (q.isLoading) return (
      <div className="p-10 text-center text-muted-foreground">{ACTION_LABELS.loading}</div>
    );
  if (q.isError) return (
      <ErrorState message={q.error.message} onRetry={() => void q.refetch()} />
    );
  if (!q.data) return (
      <div className="p-10 text-center text-muted-foreground">عرض السعر غير موجود.</div>
    );
  const data = q.data;
  const isOpen = data.status === "DRAFT" || data.status === "SENT" || data.status === "ACCEPTED";
  const todayYmd = new Date().toISOString().slice(0, 10);
  const validUntilYmd = data.validUntil ? new Date(data.validUntil as string | Date).toISOString().slice(0, 10) : null;
  const isExpiredByDate = validUntilYmd != null && validUntilYmd < todayYmd;
  const canExtendValidity =
    canManage &&
    data.convertedInvoiceId == null &&
    (data.status === "SENT" || data.status === "ACCEPTED" || data.status === "EXPIRED");
  const hasTax = D(data.taxAmount ?? "0").gt(0);
  const normalizedPayAmount = round2(moneyInput(payAmount)).toFixed(2);
  const externalNeeded = moneyInput(payAmount).gt(0) && payMethod !== "CASH";
  const externalFingerprint = `SALES_COLLECTION|${data.branchId}|${payMethod}|${normalizedPayAmount}|${payReference.trim()}`;
  const externalConfirmed =
    !externalNeeded ||
    (externalAttempt?.confirmed === true &&
      externalAttempt.fingerprint === externalFingerprint);

  async function confirmQuotationExternalPayment() {
    const reference = payReference.trim();
    if (!reference) return notify.err("أدخل مرجع العملية أولاً.");
    if (!moneyInput(payAmount).gt(0))
      return notify.err("أدخل مبلغ الدفعة قبل تأكيد العملية الخارجية.");
    try {
      const prior =
        externalAttempt?.fingerprint === externalFingerprint
          ? externalAttempt
          : null;
      const deviceId = prior?.deviceId ?? (await getDeviceCode());
      const requestId = prior?.requestId ?? crypto.randomUUID();
      let attemptId = prior?.attemptId ?? null;
      if (attemptId == null) {
        const initiated = await initiateExternal.mutateAsync({
          branchId: Number(data.branchId),
          channel: "SALES_COLLECTION",
          method: payMethod as "CARD" | "TRANSFER" | "WALLET",
          amount: normalizedPayAmount,
          reference,
          requestId,
          deviceId,
        });
        attemptId = initiated.attemptId;
        setExternalAttempt({
          attemptId,
          requestId,
          deviceId,
          fingerprint: externalFingerprint,
          confirmed: false,
        });
      }
      await confirmExternal.mutateAsync({
        branchId: Number(data.branchId),
        channel: "SALES_COLLECTION",
        attemptId,
        deviceId,
      });
      setExternalAttempt({
        attemptId,
        requestId,
        deviceId,
        fingerprint: externalFingerprint,
        confirmed: true,
      });
      notify.ok(
        "تأكّد الدفع الخارجي",
        `ثُبّت المرجع ${reference} وأصبح جاهزاً للاستهلاك مرة واحدة.`,
      );
    } catch (err) {
      notify.err(
        err instanceof Error ? err.message : "تعذّر تأكيد الدفع الخارجي",
      );
    }
  }

  function printQuote() {
    const taxableBase = round2(D(data.subtotal).minus(D(data.discountAmount ?? "0")),
    ).toFixed(2);
    const taxShares = allocateLineTax(
      data.items.map((it) => ({ total: String(it.total) })),
      String(data.taxAmount ?? "0"),
      taxableBase,
    );
    void printQuotation({
      quoteNumber: data.quoteNumber,
      quoteDate: data.quoteDate ? fmtDate(data.quoteDate) : undefined,
      validUntil: data.validUntil ? fmtDate(data.validUntil) : undefined,
      customerName: data.customerName,
      customerPhone: data.customerPhone ?? null,
      customerAddress: (data as { customerAddress?: string | null }).customerAddress ?? null,
      notes: data.notes,
      items: data.items.map((it, index) => ({
        productName: variantDisplayName({
          productName: it.productName ?? "",
          variantName: it.variantName,
          color: it.color,
          size: it.size,
          variantKind: it.variantKind,
          sku: it.sku,
        }),
        unitName: it.unitName,
        quantity: it.quantity,
        unitPrice: it.unitPrice,
        taxAmount: taxShares[index] ?? "0",
        total: it.total,
      })),
      subtotal: data.subtotal,
      discountAmount: data.discountAmount,
      taxAmount: data.taxAmount,
      taxRate: Number(data.taxRatePercent ?? 0),
      total: data.total,
    });
  }

  async function printQuoteThermal() {
    try {
      const res = await printQuotationThermal({
        quotationNumber: data.quoteNumber,
        date: data.quoteDate ? fmtDate(data.quoteDate) : fmtDate(new Date()),
        validUntil: data.validUntil ? fmtDate(data.validUntil) : null,
        statusLabel: STATUS[data.status] ?? data.status,
        customerName: data.customerName ?? "عميل نقدي",
        customerPhone: data.customerPhone ?? null,
        notes: parsedNotes.notes ?? data.notes ?? null,
        items: data.items.map((it) => ({
          name: variantDisplayName({
            productName: it.productName ?? "",
            variantName: it.variantName,
            color: it.color,
            size: it.size,
            variantKind: it.variantKind,
            sku: it.sku,
          }),
          quantity: it.quantity,
          unitPrice: it.unitPrice,
          total: it.total,
        })),
        subtotal: data.subtotal,
        discount: data.discountAmount,
        tax: data.taxAmount,
        total: data.total,
      });
      if (!res.ok) notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
    } catch (e) {
      notify.err(e);
    }
  }

  const parsedNotes = splitDocumentNotes(data.notes);

  return (
    <div className="space-y-2.5 max-w-6xl">
      {new URLSearchParams(search).get("print") === "1" && (
        <AutoPrintOnce onPrint={printQuote} />
      )}
      <PageHeader
        title="عرض سعر"
        backHref="/quotations"
        backLabel="رجوع للعروض"
      />

      <Card>
        <CardHeader className="py-2.5 px-4">
          <CardTitle className="text-base flex items-center justify-between gap-2">
            <CopyInline value={data.quoteNumber} />
            <span className={`text-xs rounded-full px-2.5 py-0.5 font-medium ${STATUS_CLS[data.status] ?? "bg-muted"}`}>
              {STATUS[data.status] ?? data.status}
            </span>
          </CardTitle>
        </CardHeader>
        <CardContent className="px-4 pb-3.5 pt-0 space-y-3">
          <div className="grid gap-4 lg:grid-cols-12">
            <div className="lg:col-span-7 grid grid-cols-2 gap-x-4 gap-y-2.5 text-sm content-start">
              <Field label="العميل">{data.customerName ?? "—"}</Field>
              {data.customerPhone && (
                <Field label="هاتف العميل">
                  <span dir="ltr" className="inline-block text-right tabular-nums">
                    {data.customerPhone}
                  </span>
                </Field>
              )}
              <Field label="فئة السعر">{TIER[data.priceTier] ?? data.priceTier}</Field>
              <Field label="التاريخ">{fmtDate(data.quoteDate)}</Field>
              <Field label="صالح حتى">
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span>{data.validUntil ? fmtDate(data.validUntil) : "—"}</span>
                  {isExpiredByDate && data.status !== "CONVERTED" && data.status !== "REJECTED" && (
                    <span className="rounded-full bg-[var(--sem-warn-bg)] px-2 py-0.5 text-xs font-semibold text-[var(--sem-warn)]">
                      منتهي الصلاحية
                    </span>
                  )}
                </span>
              </Field>
              {data.convertedInvoiceId && (
                <Field label="الفاتورة">
                  <Link href={`/invoices/${data.convertedInvoiceId}`} className="underline">#{data.convertedInvoiceId}</Link>
                </Field>
              )}
              {parsedNotes.poReference && (
                <Field label="مرجع أمر الشراء">{parsedNotes.poReference}</Field>
              )}
              {parsedNotes.notes && (
                <div className="col-span-2">
                  <Field label="ملاحظات">{parsedNotes.notes}</Field>
                </div>
              )}
              {parsedNotes.terms && (
                <div className="col-span-2">
                  <Field label="الشروط والأحكام">{parsedNotes.terms}</Field>
                </div>
              )}
            </div>

            <div className="lg:col-span-5 min-w-[260px] rounded-lg border bg-muted/30 p-3 space-y-1.5 text-sm self-start">
              <SummaryRow label="المجموع" value={data.subtotal} />
              {D(data.discountAmount ?? "0").gt(0) && (
                <SummaryRow label="الخصم" value={data.discountAmount} />
              )}
              {hasTax && (
                <SummaryRow label={`الضريبة (${data.taxRatePercent ?? "0"}٪)`} value={data.taxAmount} />
              )}
              <div className="border-t pt-2">
                <SummaryRow label="الإجمالي" value={data.total} strong />
              </div>
            </div>
          </div>
          {canExtendValidity && (
            <div className="border-t pt-3">
              {extendOpen ? (
                <div className="flex flex-wrap items-end gap-2 rounded-lg border bg-muted/20 p-3">
                  <div className="space-y-1">
                    <Label htmlFor="quote-extend-valid-until" className="text-xs">تاريخ الصلاحية الجديد</Label>
                    <Input
                      id="quote-extend-valid-until"
                      type="date"
                      dir="ltr"
                      min={todayYmd}
                      value={extendValidUntil}
                      onChange={(e) => setExtendValidUntil(e.target.value)}
                      className="h-9 w-44"
                    />
                  </div>
                  <div className="min-w-56 flex-1 space-y-1">
                    <Label htmlFor="quote-extend-reason" className="text-xs">سبب التمديد (اختياري)</Label>
                    <Input
                      id="quote-extend-reason"
                      value={extendReason}
                      maxLength={300}
                      placeholder="مثال: موافقة العميل على التمديد بنفس الاسعار"
                      onChange={(e) => setExtendReason(e.target.value)}
                      className="h-9"
                    />
                  </div>
                  <Button
                    size="sm"
                    disabled={!extendValidUntil || extendValidUntil < todayYmd || extendValidity.isPending}
                    onClick={() =>
                      extendValidity.mutate({
                        quotationId,
                        validUntil: extendValidUntil,
                        reason: extendReason.trim().length >= 3 ? extendReason.trim() : undefined,
                      })
                    }
                  >
                    {extendValidity.isPending ? ACTION_LABELS.saving : "حفظ التمديد"}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setExtendOpen(false)}>
                    إلغاء
                  </Button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {isExpiredByDate && (
                    <span className="text-xs font-medium text-[var(--sem-warn)]">
                      انتهت صلاحية هذا العرض؛ يمكنك تمديد تاريخ الصلاحية لتفعيله للتحويل إلى فاتورة.
                    </span>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant={isExpiredByDate ? "default" : "outline"}
                    onClick={() => {
                      const nextWeek = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
                      setExtendValidUntil(validUntilYmd && validUntilYmd >= todayYmd ? validUntilYmd : nextWeek);
                      setExtendOpen(true);
                    }}
                  >
                    <CalendarClock aria-hidden className="me-1 size-4" />
                    تمديد الصلاحية
                  </Button>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="py-2.5 px-4"><CardTitle className="text-sm font-bold">البنود</CardTitle></CardHeader>
        <CardContent className="p-0">
          {/* بنود المستند: مُضمَّن (العنوان في رأس البطاقة) وبلا ترقيم — المستند يُقرأ كاملاً.
              صفّ «مجموع البنود» صار `footer` على الأعمدة فيقع تحت عمود الإجمالي مباشرةً. */}
          <DataTable<QuotationItemRow>
            embedded
            searchable={false}
            bounded={false}
            pageSize={Infinity}
            columns={quotationItemColumns(data.subtotal)}
            data={data.items}
            emptyText="لا بنود في عرض السعر."
          />
        </CardContent>
      </Card>

      {data.status === "ACCEPTED" && canConvert && (
        <Card>
          <CardHeader className="py-2.5 px-4"><CardTitle className="text-sm font-bold">تحويل لفاتورة</CardTitle></CardHeader>
          <CardContent className="grid grid-cols-1 md:grid-cols-3 gap-3 px-4 pb-3.5 pt-0 items-end">
            <p className="md:col-span-3 text-xs text-muted-foreground">
              قبول العرض يثبت موافقة العميل فقط؛ لا ينشئ فاتورة ولا يحجز مخزوناً. أنشئ البيع صراحةً من هذا القسم عند الجاهزية.
            </p>
            <div className="space-y-1">
              <Label htmlFor="quote-convert-pay-amount">دفعة عند التحويل (اختياري)</Label>
              <MoneyInput
                id="quote-convert-pay-amount"
                ariaLabel="دفعة عند التحويل"
                value={splitTender.active ? splitTender.tendered : payAmount}
                onChange={setPayAmount}
                disabled={splitTender.active}
                placeholder={data.customerName ? "اتركه فارغاً = آجل" : `أقل من ${fmt(data.total)} يتطلّب عميلاً`}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="quote-convert-pay-method">طريقة الدفع</Label>
              <AppSelect
                id="quote-convert-pay-method"
                value={payMethod}
                disabled={splitTender.active}
                onValueChange={(value) => {
                  if (!isPosPaymentMethodEnabled(value)) return;
                  setPayMethod(value as typeof payMethod);
                  setPayReference("");
                  setExternalAttempt(null);
                }}
              >
                {METHODS.map((m) => (
                  <option key={m.value} value={m.value} disabled={!isPosPaymentMethodEnabled(m.value)}>{m.compact}</option>
                ))}
              </AppSelect>
            </div>
            <div className="md:col-span-3 flex flex-wrap items-center justify-between gap-2">
              <SplitTenderButton
                draft={splitTender}
                due={round2(moneyInput(payAmount).gt(0) ? moneyInput(payAmount) : D(data.total)).toFixed(2)}
                disabled={convert.isPending}
              />
              {splitTender.active && (
                <span className="text-xs font-bold text-primary">
                  {summarizeTenderLegs(splitTender.parts).compactSummaryAr}
                </span>
              )}
            </div>
            {!splitTender.active && payMethod !== "CASH" && (
              <div className="md:col-span-3 rounded-xl border bg-card p-3">
                <PaymentReferenceField
                  value={payReference}
                  onChange={(value) => {
                    setPayReference(value);
                    setExternalAttempt(null);
                  }}
                  method={payMethod}
                  confirmed={externalConfirmed}
                  confirming={
                    initiateExternal.isPending || confirmExternal.isPending
                  }
                  onConfirm={confirmQuotationExternalPayment}
                  inputId="quotation-pay-reference"
                  colors={{
                    border: "var(--border)",
                    muted: "var(--muted)",
                    mutedFg: "var(--muted-foreground)",
                    fg: "var(--foreground)",
                    amber: "var(--sem-warn)",
                    success: "var(--sem-pos)",
                  }}
                />
              </div>
            )}
            <Button
              onClick={async () => {
                const splitDue = round2(moneyInput(payAmount).gt(0) ? moneyInput(payAmount) : D(data.total)).toFixed(2);
                const splitRes = splitTender.active ? splitTender.appliedPayments(splitDue) : null;
                if (splitTender.active) {
                  if (!splitRes || !D(splitRes.appliedAmount).gt(0)) {
                    notify.err(splitTender.problem(splitDue) ?? "راجع الدفعات المقسّمة أولاً.");
                    return;
                  }
                } else if (!isCompleteNonNegativeMoneyInput(payAmount, { allowEmpty: true })) {
                  notify.warn("مبلغ الدفعة غير صالح.");
                  return;
                }
                const pay = splitRes ? D(splitRes.appliedAmount).gt(0) : moneyInput(payAmount).gt(0);
                const effectivePaidDisplay = splitRes ? splitRes.appliedAmount : payAmount;
                if (
                  !(await confirm({
                    variant: "danger",
                    title: "تحويل إلى فاتورة",
                    description: `تحويل عرض السعر ${data.quoteNumber} إلى فاتورة بإجمالي ${fmt(data.total)}${pay ? ` ودفعة ${fmt(effectivePaidDisplay)}` : " (آجل)"}. لا يمكن التراجع.`,
                    confirmText: "تحويل",
                  }))
                )
                  return;
                if (!splitRes && pay && payMethod !== "CASH" && !payReference.trim()) {
                  notify.err("مرجع عملية البطاقة مطلوب — لا يُسجَّل قبضٌ بلا أثرٍ قابلٍ للمطابقة.",
                  );
                  return;
                }
                if (
                  !splitRes &&
                  pay &&
                  payMethod !== "CASH" &&
                  (!externalConfirmed || externalAttempt?.attemptId == null)
                ) {
                  notify.err(
                    "ثبّت تأكيد الدفع غير النقدي قبل تحويل عرض السعر.",
                  );
                  return;
                }
                convert.mutate({
                  quotationId,
                  ...(splitRes ? { payments: splitRes.legs } : {}),
                  payment: splitRes
                    ? (splitRes.singleLeg
                        ? {
                            amount: splitRes.singleLeg.amount,
                            method: splitRes.singleLeg.method,
                            reference: splitRes.singleLeg.reference,
                            ...(splitRes.singleLeg.method === "CASH"
                              ? {}
                              : {
                                  externalPaymentAttemptId: splitRes.singleLeg.externalPaymentAttemptId,
                                  externalPaymentDeviceId: splitRes.singleLeg.externalPaymentDeviceId,
                                }),
                          }
                        : undefined)
                    : pay
                      ? {
                          amount: round2(moneyInput(payAmount)).toFixed(2),
                          method: payMethod,
                          reference: payMethod === "CASH" ? undefined : payReference.trim(),
                          ...(payMethod === "CASH"
                            ? {}
                            : {
                                externalPaymentAttemptId: externalAttempt!.attemptId!,
                                externalPaymentDeviceId: externalAttempt!.deviceId,
                              }),
                        }
                      : undefined,
                } as Parameters<typeof convert.mutate>[0]);
              }}
              disabled={convert.isPending}
            >
              {convert.isPending ? "جارٍ…" : "تحويل وإصدار فاتورة"}
            </Button>
          </CardContent>
        </Card>
      )}

      {error && <p className="text-sm text-destructive">{error}</p>}
      {done && <p className="text-sm text-[var(--sem-pos)]">{done}</p>}

      <div className="flex gap-2 flex-wrap">
        {data.status === "DRAFT" && canEdit && (
          <Button asChild>
            <Link href={`/quotations/${quotationId}/edit`}>تعديل المسوّدة</Link>
          </Button>
        )}
        {data.status === "DRAFT" && canSetStatus && (
          <Button
            variant="outline"
            onClick={async () => {
              if (
                !(await confirm({
                  variant: "info",
                  title: "وضع علامة «مُرسَل»",
                  description: `تعليم عرض السعر ${data.quoteNumber} كمُرسَل للعميل؟`,
                  confirmText: "مُرسَل",
                }))
              )
                return;
              setStatus.mutate({ quotationId, status: "SENT" });
            }}
            disabled={setStatus.isPending}
          >
            وضع علامة «مُرسَل»
          </Button>
        )}
        {isOpen && data.status !== "ACCEPTED" && canSetStatus && (
          <Button
            variant="outline"
            onClick={async () => {
              if (
                !(await confirm({
                  variant: "info",
                  title: "قبول العرض",
                  description: `قبول عرض السعر ${data.quoteNumber} بإجمالي ${fmt(data.total)}؟ سيُتاح بعدها تحويله إلى فاتورة.`,
                  confirmText: "قبول",
                }))
              )
                return;
              setStatus.mutate({ quotationId, status: "ACCEPTED" });
            }}
            disabled={setStatus.isPending}
          >
            قبول
          </Button>
        )}
        {isOpen && canSetStatus && (
          <Button
            variant="outline"
            onClick={async () => {
              if (
                !(await confirm({
                  variant: "warning",
                  title: "رفض العرض",
                  description: `رفض عرض السعر ${data.quoteNumber}؟ لن يعود قابلاً للتحويل إلى فاتورة.`,
                  confirmText: "رفض",
                }))
              )
                return;
              setStatus.mutate({ quotationId, status: "REJECTED" });
            }}
            disabled={setStatus.isPending}
          >
            رفض
          </Button>
        )}
        <Button variant="outline" onClick={printQuote}>
          <Printer aria-hidden className="size-4" />
          طباعة العرض (A4)
        </Button>
        <Button variant="outline" onClick={() => void printQuoteThermal()}>
          <Receipt aria-hidden className="size-4" />
          طباعة حرارية 80مم
        </Button>
        <Button
          variant="outline"
          onClick={() =>
            downloadOfficialPdf({
              kind: "QUOTATION",
              documentId: quotationId,
              documentNumber: data.quoteNumber,
              fetcher: (params) => utils.client.documentDelivery.downloadPdf.mutate(params),
            })
          }
        >
          <Download aria-hidden className="size-4" />
          تنزيل PDF
        </Button>
        <CopyAsMenu
          label="نسخ العرض"
          plain={data.quoteNumber}
          whatsapp={formatQuotationAsWhatsApp({
            number: data.quoteNumber,
            date: data.quoteDate ? fmtDate(data.quoteDate) : undefined,
            validUntil: data.validUntil ? fmtDate(data.validUntil) : undefined,
            customer: data.customerName,
            items: data.items.map((it) => ({
              name: variantDisplayName({
                productName: it.productName ?? "",
                variantName: it.variantName,
                color: it.color,
                size: it.size,
                variantKind: it.variantKind,
                sku: it.sku,
              }),
              qty: it.quantity,
              unit: it.unitName,
              price: it.unitPrice,
              total: it.total,
            })),
            subtotal: data.subtotal,
            tax: data.taxAmount,
            total: data.total,
            notes: data.notes,
          })}
        />
        <DocumentWhatsAppDialog
          kind="QUOTATION"
          documentId={quotationId}
          documentNumber={data.quoteNumber}
          customerName={data.customerName}
          defaultPhone={data.customerPhone}
          autoOpen={new URLSearchParams(search).get("share") === "1"}
          onDocumentSent={markQuotationSentAfterDelivery}
          fallbackMessage={buildQuotationMessage({
            quoteNumber: data.quoteNumber,
            quoteDate: data.quoteDate ? fmtDate(data.quoteDate) : undefined,
            validUntil: data.validUntil ? fmtDate(data.validUntil) : undefined,
            customerName: data.customerName,
            items: data.items.map((it) => ({
              productName: variantDisplayName({
                productName: it.productName ?? "",
                variantName: it.variantName,
                color: it.color,
                size: it.size,
                variantKind: it.variantKind,
                sku: it.sku,
              }),
              quantity: it.quantity,
              unitName: it.unitName,
              total: it.total,
            })),
            total: data.total,
            notes: data.notes,
          })}
        />
      </div>
    </div>
  );
}

function esc(s: string): string {
  return s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] as string,
  );
}
