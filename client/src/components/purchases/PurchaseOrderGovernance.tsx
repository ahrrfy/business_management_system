import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Gift,
  GitCompareArrows,
  History,
  Printer,
  ReceiptText,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { printDoc } from "@/lib/printing/print";
import { ErrorState, LoadingState } from "@/components/PageState";
import { AppSelect } from "@/components/ui/AppSelect";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { notify } from "@/lib/notify";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  formatPurchaseEventActor,
  formatPurchaseRevisionHeadValue,
  PURCHASE_REVISION_HEAD_LABELS,
  purchaseOrderEventLabel,
} from "@shared/purchaseOrderEventType";
import { fmtBaghdadDateTime, fmtDateTime } from "@/lib/date";
import { fmtAr, formatQuantity } from "@/lib/money";
import { trpc } from "@/lib/trpc";

const ITEM_FIELD_LABEL: Array<{ key: string; label: string; kind?: "money" | "usdUnitPrice" | "qty" }> = [
  { key: "variantId", label: "معرّف المتغيّر" },
  { key: "productUnitId", label: "معرّف الوحدة" },
  { key: "productNameSnapshot", label: "الصنف" },
  { key: "variantNameSnapshot", label: "المتغيّر" },
  { key: "skuSnapshot", label: "رمز الصنف" },
  { key: "unitNameSnapshot", label: "الوحدة" },
  { key: "quantity", label: "الكمية", kind: "qty" },
  { key: "baseQuantity", label: "الكمية الأساسية", kind: "qty" },
  { key: "listUnitPrice", label: "سعر القائمة", kind: "money" },
  { key: "usdListUnitPrice", label: "سعر القائمة ($)", kind: "usdUnitPrice" },
  { key: "lineDiscountPercent", label: "نسبة الخصم %" },
  { key: "unitPrice", label: "سعر الوحدة", kind: "money" },
  { key: "lineTotal", label: "إجمالي السطر", kind: "money" },
  { key: "usdUnitPrice", label: "سعر الوحدة ($)", kind: "usdUnitPrice" },
  { key: "usdLineTotal", label: "إجمالي السطر ($)", kind: "money" },
  { key: "taxRate", label: "نسبة الضريبة %" },
  { key: "taxAmount", label: "مبلغ الضريبة", kind: "money" },
];

function valueText(value: unknown) {
  if (value == null || value === "") return "—";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function formatItemFieldValue(
  item: Record<string, unknown> | null | undefined,
  key: string,
  kind?: "money" | "usdUnitPrice" | "qty",
): string {
  if (!item) return "—";
  const raw = item[key];
  if (raw == null || raw === "") return "—";
  if (kind === "money") return fmtAr(String(raw));
  if (kind === "usdUnitPrice") {
    const n = Number(raw);
    return Number.isFinite(n)
      ? n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })
      : String(raw);
  }
  if (kind === "qty") return formatQuantity(String(raw));
  return String(raw);
}

function formatRevisionLineHeadline(item: Record<string, unknown> | null | undefined): string {
  if (!item) return "سطر محذوف";
  const product = String(item.productNameSnapshot ?? "صنف");
  const variant = item.variantNameSnapshot ? ` — ${String(item.variantNameSnapshot)}` : "";
  const sku = item.skuSnapshot ? ` [${String(item.skuSnapshot)}]` : "";
  return `${product}${variant}${sku}`;
}

export function PurchaseOrderEmergencyBanner({
  purchaseOrderId,
  poNumber,
  expectedVersion,
  status,
  canRequestControl,
  pendingEmergencyRequest,
  onChanged,
}: {
  purchaseOrderId: number;
  poNumber: string;
  expectedVersion: number;
  status: string;
  canRequestControl: boolean;
  pendingEmergencyRequest?: { id: number | string; reason: string } | null;
  onChanged?: () => Promise<unknown> | void;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [requestKey, setRequestKey] = useState(() => `po-emergency-${purchaseOrderId}-${crypto.randomUUID()}`);
  const requestMut = trpc.purchases.requestControl.useMutation({
    onSuccess: async (res) => {
      setOpen(false);
      setReason("");
      setRequestKey(`po-emergency-${purchaseOrderId}-${crypto.randomUUID()}`);
      notify.ok(
        res.status === "APPROVED"
          ? "اعتمد استثناء الامر الطارئ ويمكن الان ارسال امر الشراء للاعتماد"
          : "ارسل طلب استثناء الامر الطارئ الى طابور الاعتماد",
      );
      await onChanged?.();
    },
    onError: (err) => notify.err(err),
  });

  if (!["DRAFT", "SENT"].includes(status)) return null;
  if (!canRequestControl && !pendingEmergencyRequest) return null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/25 px-3 py-2 text-xs">
      <div className="flex items-center gap-2">
        <AlertTriangle aria-hidden className="size-4 text-primary" />
        {pendingEmergencyRequest ? (
          <span>
            يوجد طلب استثناء امر طارئ معلق (#{pendingEmergencyRequest.id}) بانتظار الاعتماد في طابور المشتريات: {pendingEmergencyRequest.reason}
          </span>
        ) : (
          <span>
            عند تفعيل سياسة الزام طلب الشراء الداخلي، يمكنك رفع استثناء امر شراء طارئ مسبب لتمرير المشتريات العاجلة.
          </span>
        )}
      </div>
      {pendingEmergencyRequest ? (
        <Badge variant="secondary">استثناء طارئ قيد الاعتماد</Badge>
      ) : canRequestControl ? (
        <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
          طلب استثناء امر طارئ
        </Button>
      ) : null}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>طلب استثناء امر شراء طارئ</DialogTitle>
            <DialogDescription>
              يرفع هذا الاجراء طلب استثناء (EMERGENCY_ORDER) للامر {poNumber} ليظهر في طابور اعتمادات المشتريات قبل ارسال المراجعة.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-1">
            <Label htmlFor="po-emergency-reason" className="text-xs">
              سبب الضرورة والاستعجال *
            </Label>
            <Textarea
              id="po-emergency-reason"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="اشرح سبب الشراء الطارئ دون طلب شراء داخلي مسبق (3 احرف على الاقل)..."
            />
          </div>
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={requestMut.isPending}>
              الغاء
            </Button>
            <Button
              type="button"
              disabled={requestMut.isPending || reason.trim().length < 3}
              onClick={() =>
                requestMut.mutate({
                  purchaseOrderId,
                  expectedVersion,
                  kind: "EMERGENCY_ORDER",
                  requestKey,
                  reason: reason.trim(),
                })
              }
            >
              {requestMut.isPending ? ACTION_LABELS.sending : "ارسال طلب الاستثناء"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function PurchaseOrderGovernance({
  purchaseOrderId,
  branchId,
  poStatus,
  items,
}: {
  purchaseOrderId: number;
  branchId?: number;
  poStatus?: string;
  items?: Array<{ variantId: number; productName?: string | null; variantName?: string | null }>;
}) {
  const utils = trpc.useUtils();
  const revisions = trpc.purchases.revisions.useQuery({ purchaseOrderId });
  const events = trpc.purchases.events.useQuery({ purchaseOrderId });
  const charges = trpc.purchaseCharges.list.useQuery(
    { branchId: branchId ?? 0, purchaseOrderId, limit: 50 },
    { enabled: Boolean(branchId && branchId > 0) },
  );
  const grns = trpc.goodsReceiptReversal.list.useQuery(
    { branchId: branchId ?? 0, purchaseOrderId, limit: 50 },
    { enabled: Boolean(branchId && branchId > 0) },
  );
  const [inspectedGrnId, setInspectedGrnId] = useState<number | null>(null);
  const grnDetail = trpc.goodsReceiptReversal.get.useQuery(
    { goodsReceiptId: inspectedGrnId ?? 0 },
    { enabled: inspectedGrnId != null },
  );
  const [inspectedRequestId, setInspectedRequestId] = useState<number | null>(null);
  const controlRequestDetail = trpc.purchases.controlRequest.useQuery(
    { requestId: inspectedRequestId ?? 0 },
    { enabled: inspectedRequestId != null },
  );
  const [bonusOpen, setBonusOpen] = useState(false);
  const [bonusVariantId, setBonusVariantId] = useState("");
  const [bonusQty, setBonusQty] = useState("1");
  const [bonusKey, setBonusKey] = useState(() => `po-bonus-${purchaseOrderId}-${crypto.randomUUID()}`);
  const bonusMut = trpc.gifts.receivePurchaseBonus.useMutation({
    onSuccess: (res) => {
      setBonusOpen(false);
      setBonusQty("1");
      setBonusKey(`po-bonus-${purchaseOrderId}-${crypto.randomUUID()}`);
      notify.ok(res?.giftNumber ? `تم تسجيل البونص المجاني بسند هدية رقم ${res.giftNumber}` : "تم تسجيل البونص المجاني");
      void utils.purchases.get.invalidate({ purchaseOrderId });
    },
    onError: (err) => notify.err(err),
  });
  const [fromRevisionId, setFromRevisionId] = useState(0);
  const [toRevisionId, setToRevisionId] = useState(0);

  useEffect(() => {
    if (!revisions.data?.length || toRevisionId) return;
    setToRevisionId(Number(revisions.data[0].id));
    setFromRevisionId(Number(revisions.data[1]?.id ?? revisions.data[0].id));
  }, [revisions.data, toRevisionId]);

  const diff = trpc.purchases.revisionDiff.useQuery(
    { purchaseOrderId, fromRevisionId, toRevisionId },
    { enabled: fromRevisionId > 0 && toRevisionId > 0 },
  );
  const failed = revisions.error ?? events.error;

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base">
          <span className="inline-flex items-center gap-2">
            <ShieldCheck aria-hidden className="size-4" /> سجل المراجعات
            والأحداث
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {(poStatus === "CONFIRMED" || poStatus === "RECEIVED") && (items?.length ?? 0) > 0 ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => {
                  if (!bonusVariantId && items?.[0]?.variantId) {
                    setBonusVariantId(String(items[0].variantId));
                  }
                  setBonusOpen(true);
                }}
              >
                <Gift aria-hidden className="size-4" /> تسجيل بونص مجاني
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void revisions.refetch();
                void events.refetch();
                void charges.refetch();
                void grns.refetch();
              }}
            >
              <RotateCcw aria-hidden className="size-4" /> {ACTION_LABELS.refresh}
            </Button>
          </div>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {revisions.isLoading || events.isLoading ? (
          <LoadingState message={ACTION_LABELS.loading} />
        ) : null}
        {failed ? (
          <ErrorState
            message={`تعذّر تحميل سجل الحوكمة: ${failed.message}`}
            onRetry={() => {
              void revisions.refetch();
              void events.refetch();
            }}
          />
        ) : null}
        {!failed && revisions.data ? (
          <>
            <div className="grid gap-3 lg:grid-cols-2">
              <section className="rounded-md border p-3">
                <div className="mb-2 flex items-center gap-2 font-semibold">
                  <History aria-hidden className="size-4" /> المراجعات
                </div>
                <div className="max-h-64 space-y-2 overflow-y-auto">
                  {revisions.data.map((revision) => (
                    <div
                      key={Number(revision.id)}
                      className="rounded border bg-muted/20 p-2 text-sm"
                    >
                      <div className="flex flex-wrap justify-between gap-2">
                        <span className="font-bold">
                          مراجعة {Number(revision.revisionNo)}
                        </span>
                        <span
                          dir="ltr"
                          className="text-xs text-muted-foreground"
                        >
                          {fmtDateTime(revision.createdAt)}
                        </span>
                      </div>
                      <div className="mt-1 text-muted-foreground">
                        {revision.revisionReason}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span>
                          بواسطة:{" "}
                          {formatPurchaseEventActor(
                            (revision as { createdByName?: string | null }).createdByName,
                            revision.createdBy,
                          )}
                        </span>
                        <details>
                          <summary className="cursor-pointer hover:text-foreground">
                            تفاصيل التدقيق التقنية
                          </summary>
                          <span className="ms-1">
                            بصمة المراجعة:{" "}
                            <bdi dir="ltr" className="font-mono">
                              {revision.payloadHash.slice(0, 16)}…
                            </bdi>
                          </span>
                        </details>
                      </div>
                    </div>
                  ))}
                  {!revisions.data.length ? (
                    <div className="p-4 text-center text-sm text-muted-foreground">
                      لا توجد مراجعات.
                    </div>
                  ) : null}
                </div>
              </section>
              <section className="rounded-md border p-3">
                <div className="mb-2 flex items-center gap-2 font-semibold">
                  <History aria-hidden className="size-4" /> الأحداث
                </div>
                <div className="max-h-64 space-y-2 overflow-y-auto">
                  {(events.data ?? []).map((event) => (
                    <div
                      key={Number(event.id)}
                      className="rounded border bg-muted/20 p-2 text-sm"
                    >
                      <div className="flex flex-wrap justify-between gap-2">
                        <span className="font-semibold">
                          {purchaseOrderEventLabel(event.eventType)}
                        </span>
                        <span
                          dir="ltr"
                          className="text-xs text-muted-foreground"
                        >
                          {fmtDateTime(event.occurredAt)}
                        </span>
                      </div>
                      {event.reason ? (
                        <div className="mt-1 text-muted-foreground">
                          {event.reason}
                        </div>
                      ) : null}
                      <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span>
                          المنفذ:{" "}
                          {formatPurchaseEventActor(
                            (event as { actorName?: string | null }).actorName,
                            event.actorUserId,
                          )}
                        </span>
                        {event.requestId != null ? (
                          <button
                            type="button"
                            className="text-primary hover:underline"
                            onClick={() => setInspectedRequestId(Number(event.requestId))}
                          >
                            تفاصيل الطلب #{Number(event.requestId)}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ))}
                  {!events.data?.length ? (
                    <div className="p-4 text-center text-sm text-muted-foreground">
                      لا توجد أحداث.
                    </div>
                  ) : null}
                </div>
              </section>
            </div>

            {revisions.data.length ? (
              <section className="space-y-3 rounded-md border p-3">
                <div className="flex items-center gap-2 font-semibold">
                  <GitCompareArrows aria-hidden className="size-4" /> مقارنة
                  مراجعتين
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <AppSelect
                    aria-label="من مراجعة"
                    value={String(fromRevisionId)}
                    onValueChange={(value) => setFromRevisionId(Number(value))}
                  >
                    {revisions.data.map((revision) => (
                      <option key={revision.id} value={revision.id}>
                        من مراجعة {revision.revisionNo}
                      </option>
                    ))}
                  </AppSelect>
                  <AppSelect
                    aria-label="إلى مراجعة"
                    value={String(toRevisionId)}
                    onValueChange={(value) => setToRevisionId(Number(value))}
                  >
                    {revisions.data.map((revision) => (
                      <option key={revision.id} value={revision.id}>
                        إلى مراجعة {revision.revisionNo}
                      </option>
                    ))}
                  </AppSelect>
                </div>
                {diff.isLoading ? (
                  <LoadingState message={ACTION_LABELS.loading} />
                ) : null}
                {diff.error ? (
                  <ErrorState
                    message={diff.error.message}
                    onRetry={() => void diff.refetch()}
                  />
                ) : null}
                {diff.data ? (
                  <div className="space-y-2 text-sm">
                    {diff.data.head.map((change) => (
                      <div
                        key={change.field}
                        className="grid gap-1 rounded border p-2 sm:grid-cols-[10rem_1fr_1fr]"
                      >
                        <span className="font-semibold">
                          {PURCHASE_REVISION_HEAD_LABELS[change.field] ?? change.field}
                        </span>
                        <span className="text-[var(--sem-neg)]">
                          قبل:{" "}
                          {formatPurchaseRevisionHeadValue(change.field, change.before) ??
                            valueText(change.before)}
                        </span>
                        <span className="text-[var(--sem-pos)]">
                          بعد:{" "}
                          {formatPurchaseRevisionHeadValue(change.field, change.after) ??
                            valueText(change.after)}
                        </span>
                      </div>
                    ))}
                    {diff.data.items.map((change) => {
                      const beforeRec = (change.before ?? null) as Record<string, unknown> | null;
                      const afterRec = (change.after ?? null) as Record<string, unknown> | null;
                      const changedFields = ITEM_FIELD_LABEL.filter(({ key }) => {
                        const b = String(beforeRec?.[key] ?? "");
                        const a = String(afterRec?.[key] ?? "");
                        return b !== a;
                      });
                      if (!changedFields.length) return null;
                      const headline = formatRevisionLineHeadline(afterRec ?? beforeRec);
                      const changeKindLabel = !beforeRec
                        ? `إضافة السطر ${change.lineNo}`
                        : !afterRec
                          ? `حذف السطر ${change.lineNo}`
                          : `تغيير السطر ${change.lineNo}`;
                      return (
                        <details
                          key={change.lineNo}
                          open
                          className="rounded border p-2.5"
                        >
                          <summary className="cursor-pointer font-semibold">
                            {changeKindLabel}: {headline}
                          </summary>
                          <div className="mt-2 space-y-1.5 text-xs">
                            {changedFields.map(({ key, label, kind }) => (
                              <div
                                key={key}
                                className="grid gap-1 rounded bg-muted/40 p-1.5 sm:grid-cols-[8rem_1fr_1fr]"
                              >
                                <span className="font-medium text-muted-foreground">
                                  {label}
                                </span>
                                <span className="text-[var(--sem-neg)]">
                                  قبل: {formatItemFieldValue(beforeRec, key, kind)}
                                </span>
                                <span className="text-[var(--sem-pos)]">
                                  بعد: {formatItemFieldValue(afterRec, key, kind)}
                                </span>
                              </div>
                            ))}
                          </div>
                        </details>
                      );
                    })}
                    {!diff.data.head.length && !diff.data.items.length ? (
                      <div className="rounded border p-4 text-center text-muted-foreground">
                        لا فرق بين المراجعتين.
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </section>
            ) : null}

            {((charges.data?.length ?? 0) > 0 || (grns.data?.length ?? 0) > 0) ? (
              <div className="grid gap-3 lg:grid-cols-2">
                <section className="space-y-2 rounded-md border p-3">
                  <div className="flex items-center gap-2 font-semibold text-sm">
                    <ReceiptText aria-hidden className="size-4" /> مصاريف الشراء المخصصة على الامر
                  </div>
                  {(charges.data ?? []).length === 0 ? (
                    <p className="text-xs text-muted-foreground">لا توجد مصاريف شراء مخصصة لهذا الامر.</p>
                  ) : (
                    <div className="space-y-1.5 text-xs">
                      {(charges.data ?? []).map((ch) => (
                        <div key={ch.id} className="rounded border bg-muted/20 p-2 flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <bdi dir="ltr" className="font-mono font-semibold">{ch.chargeNumber}</bdi>
                            {ch.payeeSupplierName ? (
                              <span className="text-muted-foreground"> — {ch.payeeSupplierName}</span>
                            ) : null}
                          </div>
                          <span dir="ltr" className="font-semibold">
                            {ch.amount != null ? `${fmtAr(ch.amount)} د.ع` : "—"}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
                <section className="space-y-2 rounded-md border p-3">
                  <div className="flex items-center gap-2 font-semibold text-sm">
                    <History aria-hidden className="size-4" /> اذون الاستلام وروابط القيود المحاسبية
                  </div>
                  {(grns.data ?? []).length === 0 ? (
                    <p className="text-xs text-muted-foreground">لا توجد اذون استلام مسجلة بعد.</p>
                  ) : (
                    <div className="space-y-1.5 text-xs">
                      {(grns.data ?? []).map((g) => (
                        <div key={g.id} className="rounded border bg-muted/20 p-2 space-y-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <bdi dir="ltr" className="font-mono font-semibold">{g.receiptNumber}</bdi>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
                                onClick={() => {
                                  reservePrintWindow();
                                  const costVisible = g.totalAmount != null;
                                  void utils.goodsReceiptReversal.get
                                    .fetch({ goodsReceiptId: Number(g.id) })
                                    .then((detail) => {
                                      const rec = detail.receipt;
                                      const isReversed =
                                        rec.status === "REVERSED" ||
                                        ((detail.reversals?.length ?? 0) > 0 &&
                                          detail.items.length > 0 &&
                                          detail.items.every(
                                            (it) =>
                                              Number(it.reversedBaseQuantity ?? 0) >=
                                              Number(it.acceptedBaseQuantity ?? it.receivedBaseQuantity ?? 0),
                                          ));
                                      const hasReversals =
                                        isReversed ||
                                        rec.status === "PARTIALLY_REVERSED" ||
                                        (detail.reversals?.length ?? 0) > 0;
                                      const statusAr = isReversed
                                        ? "معكوس بالكامل — غير نافذ"
                                        : hasReversals
                                          ? "معكوس جزئياً"
                                          : "مثبّت";
                                      const ok = printReportDoc({
                                        title: isReversed
                                          ? "إذن وسند استلام مخزني (معكوس)"
                                          : "إذن وسند استلام مخزني",
                                        docNum: rec.receiptNumber,
                                        docDate: fmtBaghdadDateTime(rec.receivedAt ?? rec.createdAt),
                                        ...(isReversed
                                          ? {
                                              note: "تنبيه رقابي: إذن الاستلام هذا معكوس محاسبياً ومخزنياً ولا يُعدّ سند استلام نافذاً.",
                                            }
                                          : {}),
                                        meta: [
                                          {
                                            title: "بيانات الاستلام",
                                            variant: isReversed ? "gray" : "green",
                                            fields: [
                                              { label: "رقم إذن الاستلام", value: rec.receiptNumber },
                                              { label: "أمر الشراء", value: `#${purchaseOrderId}` },
                                              { label: "الحالة", value: statusAr },
                                            ],
                                          },
                                        ],
                                        columns: [
                                          { key: "item", label: "الصنف" },
                                          { key: "received", label: "المستلَم", align: "center", numeric: true },
                                          ...(hasReversals
                                            ? [{ key: "reversed", label: "المعكوس", align: "center" as const, numeric: true }]
                                            : []),
                                          ...(costVisible
                                            ? [
                                                { key: "unitCost", label: "تكلفة الوحدة", align: "left" as const, numeric: true },
                                                { key: "lineTotal", label: "الصافي", align: "left" as const, numeric: true },
                                              ]
                                            : []),
                                        ],
                                        rows: detail.items.map((it) => ({
                                          item: [it.productName, it.variantName].filter(Boolean).join(" — "),
                                          received: formatQuantity(String(it.acceptedBaseQuantity ?? it.receivedBaseQuantity ?? 0)),
                                          reversed: formatQuantity(String(it.reversedBaseQuantity ?? 0)),
                                          unitCost: it.unitCostIqd != null ? `${fmtAr(String(it.unitCostIqd))} د.ع` : "—",
                                          lineTotal: it.netAmount != null ? `${fmtAr(String(it.netAmount))} د.ع` : "—",
                                        })),
                                        ...(costVisible && rec.totalAmount != null
                                          ? {
                                              summary: [
                                                {
                                                  label: isReversed ? "إجمالي الإذن (معكوس)" : "إجمالي الاستلام",
                                                  value: `${fmtAr(String(rec.totalAmount))} د.ع`,
                                                  large: true,
                                                  bold: true,
                                                },
                                              ],
                                            }
                                          : {}),
                                        ...(isReversed
                                          ? {}
                                          : {
                                              signatures: [
                                                { label: "أمين المخزن المستلم" },
                                                { label: "توقيع المجهز / السائق" },
                                              ],
                                            }),
                                      });
                                      if (!ok) releaseReservedPrintWindow();
                                    })
                                    .catch((err) => {
                                      releaseReservedPrintWindow();
                                      notify.err(err);
                                    });
                                }}
                              >
                                <Printer aria-hidden className="size-3" /> A4
                              </button>
                              <button
                                type="button"
                                className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
                                onClick={() => {
                                  reservePrintWindow("width=420,height=760");
                                  const costVisible = g.totalAmount != null;
                                  void utils.goodsReceiptReversal.get
                                    .fetch({ goodsReceiptId: Number(g.id) })
                                    .then((detail) => {
                                      const rec = detail.receipt;
                                      const isReversed =
                                        rec.status === "REVERSED" ||
                                        ((detail.reversals?.length ?? 0) > 0 &&
                                          detail.items.length > 0 &&
                                          detail.items.every(
                                            (it) =>
                                              Number(it.reversedBaseQuantity ?? 0) >=
                                              Number(it.acceptedBaseQuantity ?? it.receivedBaseQuantity ?? 0),
                                          ));
                                      const statusAr = isReversed ? "معكوس — غير نافذ" : "مثبّت";
                                      return printDoc({
                                        kind: "receipt",
                                        title: isReversed ? "سند استلام مخزني (معكوس)" : "سند استلام مخزني",
                                        subtitle: rec.receiptNumber,
                                        meta: [
                                          `رقم الإذن: ${rec.receiptNumber}`,
                                          `أمر الشراء: #${purchaseOrderId}`,
                                          `التاريخ: ${fmtBaghdadDateTime(rec.receivedAt ?? rec.createdAt)}`,
                                          `الحالة: ${statusAr}`,
                                        ],
                                        columns: costVisible ? ["الصنف", "الكمية", "التكلفة"] : ["الصنف", "الكمية"],
                                        rows: detail.items.map((it) => {
                                          const label = [it.productName, it.variantName].filter(Boolean).join(" — ");
                                          const qty = formatQuantity(String(it.acceptedBaseQuantity ?? it.receivedBaseQuantity ?? 0));
                                          return costVisible
                                            ? [label, qty, it.netAmount != null ? `${fmtAr(String(it.netAmount))} د.ع` : "—"]
                                            : [label, qty];
                                        }),
                                        ...(costVisible && rec.totalAmount != null
                                          ? {
                                              totals: [
                                                {
                                                  label: isReversed ? "الإجمالي (معكوس)" : "إجمالي الاستلام",
                                                  value: `${fmtAr(String(rec.totalAmount))} د.ع`,
                                                  emphasize: true,
                                                },
                                              ],
                                            }
                                          : {}),
                                        barcodeSet: { qrPayload: "", barcode128: rec.receiptNumber, displayLabel: rec.receiptNumber },
                                        footer: isReversed
                                          ? "مستند معكوس — لا يُعدّ سند استلام مخزني نافذاً"
                                          : "توقيع أمين المخزن: ____________________",
                                      });
                                    })
                                    .then((res) => {
                                      if (!res.ok) {
                                        releaseReservedPrintWindow();
                                        notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
                                      }
                                    })
                                    .catch((err) => {
                                      releaseReservedPrintWindow();
                                      notify.err(err);
                                    });
                                }}
                              >
                                <Printer aria-hidden className="size-3" /> 80مم
                              </button>
                              <button
                                type="button"
                                className="text-primary hover:underline"
                                onClick={() => setInspectedGrnId(inspectedGrnId === Number(g.id) ? null : Number(g.id))}
                              >
                                {inspectedGrnId === Number(g.id) ? "اخفاء القيود" : "عرض قيود الاستلام والعكوس"}
                              </button>
                            </div>
                          </div>
                          {inspectedGrnId === Number(g.id) && grnDetail.data ? (
                            <div className="border-t pt-1.5 space-y-1 text-muted-foreground">
                              {(grnDetail.data.reversals ?? []).map((rev) => (
                                <div key={rev.id} className="flex justify-between">
                                  <span>مستند عكس: <bdi dir="ltr" className="font-mono text-foreground">{rev.reversalNumber}</bdi></span>
                                  <span dir="ltr">{fmtAr(String(rev.totalAmount))} د.ع</span>
                                </div>
                              ))}
                              {(grnDetail.data.accountingLinks ?? []).map((lnk) => (
                                <div key={lnk.id} className="flex justify-between">
                                  <span>{lnk.linkType === "GRNI_RECOGNITION" ? "قيد استلام مخزني" : lnk.linkType === "GRNI_REVERSAL" ? "قيد عكس استلام" : "قيد شراء"} (#{Number(lnk.accountingEntryId)})</span>
                                  <span dir="ltr">{fmtAr(String(lnk.amount))} د.ع</span>
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            ) : null}
          </>
        ) : null}

        <Dialog open={inspectedRequestId != null} onOpenChange={(o) => !o && setInspectedRequestId(null)}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>تفاصيل طلب التحكم #{inspectedRequestId}</DialogTitle>
              <DialogDescription>بيانات طلب الحوكمة المرتبط بحدث امر الشراء.</DialogDescription>
            </DialogHeader>
            {controlRequestDetail.isLoading ? (
              <p className="text-xs text-muted-foreground">{ACTION_LABELS.loading}</p>
            ) : controlRequestDetail.data ? (
              <div className="space-y-1.5 text-xs">
                <div>النوع: <span className="font-semibold">{controlRequestDetail.data.kind}</span></div>
                <div>الحالة: <span className="font-semibold">{controlRequestDetail.data.status}</span></div>
                <div>السبب: {controlRequestDetail.data.reason}</div>
                {controlRequestDetail.data.reviewReason ? (
                  <div>ملاحظة المراجع: {controlRequestDetail.data.reviewReason}</div>
                ) : null}
              </div>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setInspectedRequestId(null)}>
                اغلاق
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog open={bonusOpen} onOpenChange={setBonusOpen}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>تسجيل بونص مجاني مرافق للامر</DialogTitle>
              <DialogDescription>
                يدخل البونص المجاني كسند هدية وارد بتكلفة صفرية لتخفيض المتوسط المرجح دون زيادة ذمة المورد.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3 py-1">
              <div className="space-y-1">
                <Label htmlFor="po-bonus-variant" className="text-xs">الصنف</Label>
                <AppSelect
                  id="po-bonus-variant"
                  value={bonusVariantId}
                  onValueChange={setBonusVariantId}
                >
                  {(items ?? []).map((it) => (
                    <option key={it.variantId} value={String(it.variantId)}>
                      {it.productName ?? `متغير #${it.variantId}`} {it.variantName ? `— ${it.variantName}` : ""}
                    </option>
                  ))}
                </AppSelect>
              </div>
              <div className="space-y-1">
                <Label htmlFor="po-bonus-qty" className="text-xs">الكمية المجانية (بوحدة الاساس)</Label>
                <Input
                  id="po-bonus-qty"
                  type="number"
                  min={1}
                  step={1}
                  dir="ltr"
                  value={bonusQty}
                  onChange={(e) => setBonusQty(e.target.value)}
                />
              </div>
            </div>
            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" onClick={() => setBonusOpen(false)} disabled={bonusMut.isPending}>
                الغاء
              </Button>
              <Button
                type="button"
                disabled={bonusMut.isPending || !bonusVariantId || Number(bonusQty) < 1}
                onClick={() =>
                  bonusMut.mutate({
                    purchaseOrderId,
                    bonusLines: [{ variantId: Number(bonusVariantId), freeBaseQuantity: Math.trunc(Number(bonusQty)) }],
                    clientRequestId: bonusKey,
                  })
                }
              >
                {bonusMut.isPending ? ACTION_LABELS.saving : "تسجيل البونص"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}
