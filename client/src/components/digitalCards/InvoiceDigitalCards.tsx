import { useDigitalGiftOperationAccess } from "@/lib/digitalGiftOperationAccess";
// بطاقات رقمية داخل فاتورة بيع + مسار العكس (ش١٢).
//
// لماذا هنا لا في شاشة مستقلّة: المرتجع العام **يرفض** البنود الرقمية (حارس في returnService)،
// فلو لم يكن للعكس مدخلٌ من الفاتورة نفسها لبقي المدير أمام فاتورةٍ لا يستطيع معالجتها.
// المدخل في مكان القرار الطبيعيّ: الفاتورة التي بين يديه.
//
// حالتان لا ثالثة (§١٥):
//  • عكسٌ مؤكَّد — المزوّد أعاد الحصة ⇒ الصافي صفريّ (إيراد يزول، حصة تعود، محفظة/ذمّة تنعكس).
//  • ردّ خسارة — لم يُعِدها ⇒ الإيراد يزول والحصة تبقى تكلفةً ⇒ خسارةٌ ظاهرةٌ بمقدار الحصة.
import { LoadingState, TableEmptyRow } from "@/components/PageState";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { D, fmtAr } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { canUseDigitalCardsSellingStation, moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { digitalSaleReferenceLabel } from "@shared/digitalSale";
import { Pencil, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { DigitalRefundTenderFields } from "./DigitalRefundTenderFields";
import type { DigitalRefundMethod, DigitalRefundTender } from "@shared/digitalPaymentSettlement";

const FULFILLMENT: Record<string, string> = {
  ISSUED: "صادر",
  REVERSED: "معكوس",
  LOSS_REFUND: "اعيد المبلغ وسجلت خسارة",
  LOSS_REFUND_PENDING: "رد خسارة بانتظار الاعتماد",
};

const SETTLEMENT: Record<string, string> = {
  PREPAID: "مسبق الدفع",
  POSTPAID: "آجل",
};

export function InvoiceDigitalCards({
  invoiceId,
  invoiceItems,
}: {
  invoiceId: number;
  invoiceItems?: ReadonlyArray<{
    id?: number | null;
    unitPrice?: string | null;
    total?: string | null;
  }>;
}) {
  const digitalAccess = useDigitalGiftOperationAccess();
  const me = trpc.auth.me.useQuery();
  const role = (me.data?.role ?? "") as RoleKey;
  const override = (me.data?.permissionsOverride ?? null) as PermissionMap | null;

  // مرآة `digitalCardsAdminReadProcedure` (manager/accountant/auditor + منح صريح)، مع بديل آمن للكاشير (`printDetails`) بلا تكلفة.
  const canReadAdmin = digitalAccess.can(
    "digitalCards.sales.saleDetails",
    !!me.data?.role &&
      moduleAccessAllowed(role, override, "digital_cards", "READ", ["manager", "accountant", "auditor"]),
  );
  const canReadPos = digitalAccess.can(
    "digitalCards.sales.printDetails",
    !!me.data?.role && canUseDigitalCardsSellingStation(role, override),
  );
  const canRead = canReadAdmin || canReadPos;
  // مرآة `digitalCardsManagerProcedure` (moduleProcedure(["manager"],…,"FULL")) — العكس قرارٌ مديريّ.
  const legacyReverse = !!me.data?.role && moduleAccessAllowed(role, override, "digital_cards", "FULL", ["manager"]);
  const canReverse = digitalAccess.can("digitalCards.reversal.reversible", legacyReverse) &&
    ["approve", "requestLossRefund", "lossRefund", "rejectLossRefund", "withdrawLossRefund"].some((action) => digitalAccess.can(`digitalCards.reversal.${action}`, legacyReverse));
  const showCost = canReadAdmin && digitalAccess.costVisible();

  const adminDetails = digitalAccess.query("digitalCards.sales.saleDetails", trpc.digitalCards.sales.saleDetails.useQuery(
    { invoiceId },
    { enabled: canReadAdmin && Number.isFinite(invoiceId), retry: false },
  ));
  const posDetails = digitalAccess.query("digitalCards.sales.printDetails", trpc.digitalCards.sales.printDetails.useQuery(
    { invoiceId },
    { enabled: !canReadAdmin && canReadPos && Number.isFinite(invoiceId), retry: false },
  ));
  const details = canReadAdmin ? adminDetails : posDetails;

  const [reversing, setReversing] = useState(false);
  const [editingRow, setEditingRow] = useState<{
    id: number;
    offeringName: string;
    offeringType: "TELECOM_CARD" | "GLOBAL_CARD" | "EDUCATIONAL_SUBSCRIPTION" | "OTHER";
    providerReference: string | null;
    studentName: string | null;
    studentPhone: string | null;
  } | null>(null);
  const canEditMeta = canReadAdmin && digitalAccess.can(
    "digitalCards.sales.updateDetailMetadata",
    !!me.data?.role && moduleAccessAllowed(role, override, "digital_cards", "FULL", ["manager", "accountant"]),
  );

  const lineSalePriceByItemId = new Map<number, string>();
  for (const li of invoiceItems ?? []) {
    if (li.id != null) {
      const price = li.unitPrice ?? li.total;
      if (price != null) lineSalePriceByItemId.set(Number(li.id), String(price));
    }
  }

  const rows: Array<{
    id: number;
    offeringName: string;
    offeringType: "TELECOM_CARD" | "GLOBAL_CARD" | "EDUCATIONAL_SUBSCRIPTION" | "OTHER";
    settlementMode: string;
    sellPrice: string;
    providerShare: string | null;
    profit: string | null;
    providerReference: string | null;
    referenceLabel?: string;
    fulfillmentStatus: string;
    studentName: string | null;
    studentPhone: string | null;
  }> = canReadAdmin
    ? (adminDetails.data ?? []).map((item) => ({
        id: item.id,
        offeringName: item.offeringName,
        offeringType: item.offeringType,
        settlementMode: item.settlementMode,
        sellPrice: item.sellPrice,
        providerShare: item.providerShare ?? null,
        profit: item.profit ?? null,
        providerReference: item.providerReference ?? null,
        fulfillmentStatus: item.fulfillmentStatus,
        studentName: item.studentName ?? null,
        studentPhone: item.studentPhone ?? null,
      }))
    : (posDetails.data ?? []).map((item, idx) => ({
        id: Number(item.invoiceItemId || idx + 1),
        offeringName: item.lineName,
        offeringType: (item.offeringType as "TELECOM_CARD" | "GLOBAL_CARD" | "EDUCATIONAL_SUBSCRIPTION" | "OTHER") ?? "OTHER",
        settlementMode: "—",
        sellPrice:
          lineSalePriceByItemId.get(Number(item.invoiceItemId)) ??
          item.faceValue ??
          "0.00",
        providerShare: null,
        profit: null,
        providerReference: item.providerReference ?? null,
        referenceLabel: item.referenceLabel,
        fulfillmentStatus: item.fulfillmentStatus ?? "ISSUED",
        studentName: item.studentName ?? null,
        studentPhone: item.studentPhone ?? null,
      }));
  // فاتورة بلا كروت: لا تُعرض البطاقة أصلاً كي لا تتغيّر شاشة الفواتير العادية.
  if (!canRead || (!details.isLoading && rows.length === 0)) return null;

  const anyReversible = rows.some((r) => r.fulfillmentStatus === "ISSUED" || r.fulfillmentStatus === "LOSS_REFUND_PENDING");

  return (
    <>
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center justify-between gap-2">
            <span>البطاقات الرقمية</span>
            {canReverse && anyReversible && (
              <Button size="sm" variant="outline" onClick={() => setReversing(true)}>
                <RotateCcw className="size-4" /> عكس بطاقة
              </Button>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <ScrollTableShell bordered={false}>
            <table className="w-full text-sm">
              <thead className="bg-muted/50">
                <tr>
                  <th className="p-2 text-start">البطاقة / الاشتراك</th>
                  <th className="p-2 text-start">التسوية</th>
                  <th className="p-2 text-start">سعر البيع</th>
                  {showCost && <th className="p-2 text-start">حصة المزوّد</th>}
                  {showCost && <th className="p-2 text-start">الربح</th>}
                  <th className="p-2 text-start">رقم العملية / الاشتراك</th>
                  <th className="p-2 text-start">الطالب</th>
                  <th className="p-2 text-start">هاتف الطالب</th>
                  <th className="p-2 text-center">الحالة</th>
                  {canEditMeta && <th className="p-2 text-center">إجراء</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-t">
                    <td className="p-2 font-medium">{r.offeringName}</td>
                    <td className="p-2 text-muted-foreground">{SETTLEMENT[r.settlementMode] ?? r.settlementMode}</td>
                    <td className="p-2 tabular-nums font-medium">{fmtAr(r.sellPrice)}</td>
                    {showCost && <td className="p-2 tabular-nums text-muted-foreground">{fmtAr(r.providerShare)}</td>}
                    {showCost && <td className="p-2 tabular-nums">{fmtAr(r.profit)}</td>}
                    <td className="p-2">
                      <span className="block text-xs text-muted-foreground">{r.referenceLabel ?? digitalSaleReferenceLabel(r.offeringType)}</span>
                      <strong className="font-mono text-sm" dir="ltr">{r.providerReference || "—"}</strong>
                    </td>
                    <td className="p-2">{r.studentName || "—"}</td>
                    <td className="p-2 font-mono text-xs" dir="ltr">{r.studentPhone || "—"}</td>
                    <td className="p-2 text-center">
                      <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${
                        r.fulfillmentStatus === "ISSUED"
                          ? "badge-status-active"
                          : r.fulfillmentStatus === "LOSS_REFUND"
                            ? "badge-stock-low"
                            : r.fulfillmentStatus === "LOSS_REFUND_PENDING"
                              ? "badge-status-pending"
                              : "badge-status-neutral"
                      }`}>
                        {FULFILLMENT[r.fulfillmentStatus] ?? r.fulfillmentStatus}
                      </span>
                    </td>
                    {canEditMeta && (
                      <td className="p-2 text-center">
                        {r.fulfillmentStatus === "ISSUED" ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`تعديل بيانات ${r.offeringName}`}
                            onClick={() =>
                              setEditingRow({
                                id: r.id,
                                offeringName: r.offeringName,
                                offeringType: r.offeringType,
                                providerReference: r.providerReference,
                                studentName: r.studentName,
                                studentPhone: r.studentPhone,
                              })
                            }
                          >
                            <Pencil className="size-3.5" />
                          </Button>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
                {details.isLoading && <tr><td colSpan={(showCost ? 9 : 7) + (canEditMeta ? 1 : 0)}><LoadingState /></td></tr>}
              </tbody>
            </table>
          </ScrollTableShell>
        </CardContent>
      </Card>

      {canReverse && (
        <ReversalDialog open={reversing} invoiceId={invoiceId} onClose={() => setReversing(false)} />
      )}
      {editingRow && (
        <EditDigitalDetailDialog
          invoiceId={invoiceId}
          detail={editingRow}
          onClose={() => setEditingRow(null)}
        />
      )}
    </>
  );
}

function EditDigitalDetailDialog({
  invoiceId,
  detail,
  onClose,
}: {
  invoiceId: number;
  detail: {
    id: number;
    offeringName: string;
    offeringType: "TELECOM_CARD" | "GLOBAL_CARD" | "EDUCATIONAL_SUBSCRIPTION" | "OTHER";
    providerReference: string | null;
    studentName: string | null;
    studentPhone: string | null;
  };
  onClose: () => void;
}) {
  const utils = trpc.useUtils();
  const [providerReference, setProviderReference] = useState(detail.providerReference ?? "");
  const [studentName, setStudentName] = useState(detail.studentName ?? "");
  const [studentPhone, setStudentPhone] = useState(detail.studentPhone ?? "");
  const [reason, setReason] = useState("");
  const isEducational = detail.offeringType === "EDUCATIONAL_SUBSCRIPTION" || detail.studentName != null;

  const updateMut = trpc.digitalCards.sales.updateDetailMetadata.useMutation({
    onSuccess: () => {
      void utils.digitalCards.sales.saleDetails.invalidate({ invoiceId });
      void utils.digitalCards.sales.printDetails.invalidate({ invoiceId });
      void utils.digitalCards.sales.listSubscriptions.invalidate();
      notify.ok("تم تحديث بيانات البطاقة وحفظ التعديل في سجل التدقيق");
      onClose();
    },
    onError: (e) => notify.err(e),
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>تعديل بيانات البطاقة — {detail.offeringName}</DialogTitle>
          <DialogDescription>
            تعديل إداري غير مالي لتصحيح الرقم المرجعي أو بيانات المشترك دون عكس الفاتورة، مع توثيق السبب في سجل التدقيق.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <label className="text-sm font-medium" htmlFor="edit-dig-ref">
              {digitalSaleReferenceLabel(detail.offeringType)}
            </label>
            <Input
              id="edit-dig-ref"
              dir="ltr"
              value={providerReference}
              maxLength={120}
              onChange={(e) => setProviderReference(e.target.value)}
            />
          </div>
          {isEducational && (
            <>
              <div className="space-y-1">
                <label className="text-sm font-medium" htmlFor="edit-dig-student">اسم المشترك / الطالب</label>
                <Input
                  id="edit-dig-student"
                  value={studentName}
                  maxLength={200}
                  onChange={(e) => setStudentName(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label className="text-sm font-medium" htmlFor="edit-dig-phone">هاتف المشترك / الطالب</label>
                <IntlPhoneInput
                  id="edit-dig-phone"
                  value={studentPhone}
                  onChange={setStudentPhone}
                  ariaLabel="هاتف المشترك / الطالب"
                />
              </div>
            </>
          )}
          <div className="space-y-1">
            <label className="text-sm font-medium" htmlFor="edit-dig-reason">سبب التعديل (إلزامي)</label>
            <Input
              id="edit-dig-reason"
              value={reason}
              maxLength={300}
              placeholder="تصحيح خطأ إملائي في اسم المشترك أو الرقم المرجعي…"
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>إلغاء</Button>
          <Button
            size="sm"
            disabled={updateMut.isPending || reason.trim().length < 3}
            onClick={() =>
              updateMut.mutate({
                detailId: detail.id,
                invoiceId,
                providerReference: providerReference.trim(),
                ...(isEducational
                  ? {
                      studentName: studentName.trim(),
                      studentPhone: studentPhone.trim(),
                    }
                  : {}),
                reason: reason.trim(),
              })
            }
          >
            {updateMut.isPending ? "جارٍ الحفظ…" : "حفظ التعديل"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ReversalDialog({
  open, invoiceId, onClose,
}: { open: boolean; invoiceId: number; onClose: () => void }) {
  const digitalAccess = useDigitalGiftOperationAccess();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const [selected, setSelected] = useState<number[]>([]);
  const [reason, setReason] = useState("");
  const [selectedKind, setSelectedKind] = useState<"REVERSED" | "LOSS_REFUND">("REVERSED");
  const [refundMethod, setRefundMethod] = useState<DigitalRefundMethod>("CASH");
  const [cashBucket, setCashBucket] = useState<"DRAWER" | "TREASURY">("DRAWER");
  const [refundReference, setRefundReference] = useState("");
  const [refundConfirmed, setRefundConfirmed] = useState(false);
  const [bankGrant, setBankGrant] = useState<{ refundId: number; token: string } | null>(null);

  const q = digitalAccess.query("digitalCards.reversal.reversible", trpc.digitalCards.reversal.reversible.useQuery({ invoiceId,
    detailIds: selected.length ? selected : undefined, kind: selectedKind }, { enabled: digitalAccess.can("digitalCards.reversal.reversible") && (open), retry: false }));
  const rawQuote = q.data?.[0]?.refundQuote;
  const quote = rawQuote && rawQuote.kind === selectedKind && rawQuote.detailIds.join(",") === selected.slice().sort((a,b) => a-b).join(",") ? rawQuote : null;
  const evidence = quote?.evidence;
  const evidenced = evidence != null && evidence.status !== "RESERVED";
  const grantToken = evidence && bankGrant?.refundId === evidence.refundId ? bankGrant.token : null;
  useEffect(() => { setSelected([]); setReason(""); setRefundMethod("CASH"); setCashBucket("DRAWER"); setRefundReference(""); setRefundConfirmed(false); setBankGrant(null); }, [invoiceId, open]);
  useEffect(() => {
    if (evidence) {
      setRefundMethod(evidence.method);
      setRefundReference(evidence.reference ?? "");
      setRefundConfirmed(evidence.status !== "RESERVED");
      return;
    }
    if (quote) {
      setRefundMethod(
        quote.requiresCustomerCreditOnly
          ? "CUSTOMER_CREDIT"
          : quote.originalMethod === "CARD"
            ? "CARD"
            : "CASH",
      );
      setCashBucket(quote.openDrawerShiftId != null ? "DRAWER" : "TREASURY");
    }
  }, [evidence?.method, evidence?.reference, evidence?.status, quote?.originalMethod, quote?.openDrawerShiftId, quote?.requiresCustomerCreditOnly]);
  function refundTender(): DigitalRefundTender {
    if (refundMethod === "CUSTOMER_CREDIT") return { method: "CUSTOMER_CREDIT" };
    if (refundMethod === "CARD") return { method: "CARD", reference: refundReference.trim(), confirmed: true };
    const useDrawer = cashBucket === "DRAWER" && quote?.openDrawerShiftId != null && quote.originalMethod === "CASH";
    return useDrawer
      ? { method: "CASH", cashBucket: "DRAWER", shiftId: quote.openDrawerShiftId! }
      : { method: "CASH", cashBucket: "TREASURY" };
  }
  function refundControlSaved(result: { stage: string; refundId?: number; newReservation?: boolean; grantToken?: string | null }) {
    if (result.stage === "RESERVE" && result.newReservation && result.grantToken && result.refundId) setBankGrant({ refundId: result.refundId, token: result.grantToken });
    if (result.stage !== "RESERVE") setBankGrant(null);
    void utils.digitalCards.reversal.reversible.invalidate();
    notify.ok(result.stage === "RESERVE" ? (result.newReservation ? "حُجز مبلغ الرد لهذه النافذة" : "الحجز قائم؛ راجع نتيجة الجهاز دون رد جديد") : result.stage === "RELEASE" ? "حُرر الحجز دون صرف" : "حُفظ إثبات رد البطاقة؛ أكمل الاعتماد دون تكرار الرد على الجهاز");
  }

  function done(msg: string, detail?: string) {
    void utils.digitalCards.sales.saleDetails.invalidate({ invoiceId });
    void utils.digitalCards.reversal.reversible.invalidate({ invoiceId });
    void utils.sales.get.invalidate({ invoiceId });
    setSelected([]); setReason("");
    notify.ok(msg, detail);
    onClose();
  }

  const approveMut = trpc.digitalCards.reversal.approve.useMutation({
    onSuccess: (result) => result.stage !== "EXECUTE" ? refundControlSaved(result) : done("تمّ العكس المؤكَّد", "الإيراد والحصة زالا معاً — صافي أثر الفاتورة صفر."),
    onError: (e) => notify.err(e),
  });
  const requestLossMut = trpc.digitalCards.reversal.requestLossRefund.useMutation({
    onSuccess: (r) => done(
      "سُجّل طلب ردّ الخسارة",
      `${fmtAr(r.refund)} تنتظر اعتماد مديرٍ آخر — لم يُردَّ مالٌ بعد ولم تُسجَّل خسارة.`,
    ),
    onError: (e) => notify.err(e),
  });
  const lossMut = trpc.digitalCards.reversal.lossRefund.useMutation({
    onSuccess: (result) => result.stage !== "EXECUTE" ? refundControlSaved(result) : done("اعتُمد ردّ الخسارة", "الإيراد زال وبقيت حصة المزوّد تكلفةً على المكتبة."),
    onError: (e) => notify.err(e),
  });
  const rejectLossMut = trpc.digitalCards.reversal.rejectLossRefund.useMutation({
    onSuccess: () => done("رُفض طلب ردّ الخسارة", "عادت البطاقات كما كانت بلا أثرٍ ماليّ."),
    onError: (e) => notify.err(e),
  });
  const withdrawLossMut = trpc.digitalCards.reversal.withdrawLossRefund.useMutation({
    onSuccess: () => done("تم سحب طلب ردّ الخسارة", "عادت البطاقات إلى حالتها الصادرة بلا أثر مالي."),
    onError: (e) => notify.err(e),
  });

  // المعكوس/المردود نهائياً لا يُعرَض؛ والمعلّق يُعرَض ليُعتمَد أو يُرفَض.
  const rows = (q.data ?? []).filter(
    (r) => r.fulfillmentStatus === "ISSUED" || r.fulfillmentStatus === "LOSS_REFUND_PENDING",
  );
  const pendingRows = rows.filter((r) => r.fulfillmentStatus === "LOSS_REFUND_PENDING");
  const issuedRows = rows.filter((r) => r.fulfillmentStatus === "ISSUED");
  const busy = approveMut.isPending || lossMut.isPending || requestLossMut.isPending || rejectLossMut.isPending || withdrawLossMut.isPending;

  const selectedPending = pendingRows.filter((r) => selected.includes(r.id));
  const selectedIssued = issuedRows.filter((r) => selected.includes(r.id));
  /** مرآة حارس الخادم: لا يعتمد الطلبَ مَن قدّمه (المالك فقط مُستثنى). */
  const ownPendingSelected = selectedPending.length > 0 &&
    !me.data?.isOwner &&
    selectedPending.some((r) => Number(r.lossRefundRequestedBy) === Number(me.data?.id));
  const allSelectedOwnPending = selectedPending.length > 0 &&
    me.data?.id != null &&
    selectedPending.every((r) => Number(r.lossRefundRequestedBy) === Number(me.data?.id));

  function submit(kind: "approve" | "requestLoss") {
    if (!digitalAccess.can(`digitalCards.reversal.${kind === "approve" ? "approve" : "requestLossRefund"}`)) return;
    if (!selectedIssued.length) return notify.err("اختر بطاقةً صادرة واحدة على الأقل");
    if (reason.trim().length < 3) return notify.err("اكتب سبباً واضحاً");
    const detailIds = selectedIssued.map((r) => r.id);
    if (kind === "approve") approveMut.mutate({ invoiceId, detailIds, reason: reason.trim(), refund: refundTender() });
    else requestLossMut.mutate({ invoiceId, detailIds, reason: reason.trim() });
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>عكس بطاقة رقمية</DialogTitle>
          <DialogDescription>
            المرتجع العام لا يقبل البنود الرقمية — الكرت المُصدَر لا يعود للمخزون. اختر البطاقات
            ثم حدّد: هل أعاد المزوّد حصته أم لا؟ الفرق بين الخيارين هو من يتحمّل الحصة.
          </DialogDescription>
        </DialogHeader>

        <ScrollTableShell bordered={false}>
          <table className="w-full text-sm">
            <thead className="bg-muted/50">
              <tr>
                <th className="p-2 text-center w-10"><span className="sr-only">اختيار</span></th>
                <th className="p-2 text-start">سعر البيع</th>
                <th className="p-2 text-start">مرجع التنفيذ</th>
                <th className="p-2 text-start">الطالب</th>
                <th className="p-2 text-start">التسوية</th>
                <th className="p-2 text-center">الحالة</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t">
                  <td className="p-2 text-center">
                    <input
                      type="checkbox"
                      className="size-4"
                      aria-label={`اختيار البطاقة ${r.providerReference ?? r.id}`}
                      checked={selected.includes(r.id)}
                      onChange={(e) => {
                        const kind = r.fulfillmentStatus === "LOSS_REFUND_PENDING" ? "LOSS_REFUND" : "REVERSED";
                        setSelectedKind(kind);
                        setSelected((prev) => !e.target.checked ? prev.filter((x) => x !== r.id) : r.pendingRefund?.detailIds ?? (kind === selectedKind ? [...prev, r.id] : [r.id]));
                        setRefundConfirmed(false);
                        setRefundReference("");
                        setRefundMethod(
                          r.pendingRefund?.method ??
                            (r.originalPaymentMethod === "CARD" ? "CARD" : "CASH"),
                        );
                        if (r.pendingRefund) setReason(r.pendingRefund.reason);
                      }}
                    />
                  </td>
                  <td className="p-2 tabular-nums font-medium">{fmtAr(r.sellPrice)}</td>
                  <td className="p-2 font-mono text-xs" dir="ltr">{r.providerReference || "—"}{r.pendingRefund && <span className="block font-sans" dir="rtl">{r.pendingRefund.status === "RESERVED" ? "حجز رد قائم" : "إثبات رد محفوظ"} — اختر لاستكماله</span>}</td>
                  <td className="p-2">{r.studentName || "—"}</td>
                  <td className="p-2 text-muted-foreground">{SETTLEMENT[r.settlementMode] ?? r.settlementMode}</td>
                  <td className="p-2 text-center">
                    {r.fulfillmentStatus === "LOSS_REFUND_PENDING" ? (
                      <span className="inline-block rounded-full px-2 py-0.5 text-xs badge-status-pending" title={r.lossRefundReason ?? undefined}>
                        ردُّ خسارةٍ بانتظار الاعتماد
                      </span>
                    ) : (
                      <span className="inline-block rounded-full px-2 py-0.5 text-xs badge-status-neutral">صادر</span>
                    )}
                  </td>
                </tr>
              ))}
              {q.isLoading && <tr><td colSpan={6}><LoadingState /></td></tr>}
              {!q.isLoading && rows.length === 0 && (
                <TableEmptyRow colSpan={6} message="لا بطاقات قابلة للعكس في هذه الفاتورة." />
              )}
            </tbody>
          </table>
        </ScrollTableShell>

        {q.error && <p role="alert" className="text-sm text-destructive">{q.error.message}</p>}
        {evidence?.status === "COMPLETED" && <p role="status" className="border p-3 text-sm">الرد واعتماده المالي مسجلان بالفعل؛ حدّث الفاتورة دون دفع جديد.</p>}
        {quote && evidence?.status !== "COMPLETED" && <DigitalRefundTenderFields originalMethod={quote.originalMethod} amount={quote.amount} method={refundMethod}
          onMethod={setRefundMethod} cashBucket={cashBucket} onCashBucket={setCashBucket}
          openDrawerShiftId={quote.openDrawerShiftId} allowCustomerCredit={quote.customerId != null}
          customerCreditOnly={quote.requiresCustomerCreditOnly === true}
          reference={refundReference} onReference={(value) => { setRefundReference(value); setRefundConfirmed(false); }}
          confirmed={refundConfirmed} onConfirmed={setRefundConfirmed} reserved={!!evidence} evidenced={evidenced} busy={busy || q.isFetching || ownPendingSelected}
          grantToken={grantToken} reservationExpiresAt={evidence?.reservationExpiresAt}
          onReserve={() => {
            if (selectedKind === "LOSS_REFUND") lossMut.mutate({ invoiceId, detailIds: selected, stage: "RESERVE", refund: { method: "CARD" }, expectedRefundAmount: quote.amount });
            else if (reason.trim().length >= 3) approveMut.mutate({ invoiceId, detailIds: selected, reason: reason.trim(), stage: "RESERVE", refund: { method: "CARD" }, expectedRefundAmount: quote.amount });
            else notify.err("اكتب سبب العكس قبل حجز الرد");
          }}
          onRelease={(releaseReason) => {
            const control = { stage: "RELEASE" as const, refund: { method: "CARD" as const }, noRefundConfirmed: true as const, releaseReason, refundGrantToken: grantToken ?? undefined };
            if (selectedKind === "LOSS_REFUND") lossMut.mutate({ invoiceId, detailIds: selected, ...control });
            else approveMut.mutate({ invoiceId, detailIds: selected, reason: reason.trim(), ...control });
          }}
          onRecord={() => {
            if (!refundConfirmed || !refundReference.trim()) return;
            if (selectedKind === "LOSS_REFUND") lossMut.mutate({ invoiceId, detailIds: selected, stage: "EVIDENCE", refund: refundTender() });
            else if (reason.trim().length >= 3) approveMut.mutate({ invoiceId, detailIds: selected, reason: reason.trim(), stage: "EVIDENCE", refund: refundTender() });
            else notify.err("اكتب سبب العكس قبل حفظ إثبات الرد");
          }} />}

        {selectedIssued.length > 0 && (
          <div className="space-y-1">
            <label className="text-sm font-medium" htmlFor="dcr-reason">السبب (إلزامي)</label>
            <Input
              id="dcr-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="كرت لم يصل العميل، شحن على رقم خاطئ…"
              dir="auto"
            />
          </div>
        )}

        {selectedPending.length > 0 && (
          <p className="rounded-md bg-muted p-3 text-sm">
            {selectedPending.length} بطاقة عليها طلب ردّ خسارةٍ معلّق. الاعتماد يردّ المال
            <strong> ويسجّل الخسارة</strong> فعلاً؛ والرفض يعيدها كما كانت.
            {ownPendingSelected && (
              <span className="block pt-1 text-destructive">
                لا تعتمد طلباً قدّمتَه بنفسك — يلزم مديرٌ آخر، أو يمكنك سحب طلبك مباشرة بزر «سحب طلبي».
              </span>
            )}
          </p>
        )}

        <DialogFooter className="flex-col gap-2 sm:flex-row">
          <Button variant="outline" size="sm" onClick={onClose}>إلغاء</Button>

          {selectedPending.length > 0 ? (
            <>
              {allSelectedOwnPending && !evidence && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={
                    (!digitalAccess.can("digitalCards.reversal.withdrawLossRefund") &&
                      !digitalAccess.can("digitalCards.reversal.requestLossRefund")) ||
                    busy
                  }
                  onClick={() => withdrawLossMut.mutate({ invoiceId, detailIds: selectedPending.map((r) => r.id) })}
                >
                  {withdrawLossMut.isPending ? "جارٍ السحب…" : "سحب طلبي"}
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={!digitalAccess.can("digitalCards.reversal.rejectLossRefund") || (busy || ownPendingSelected)}
                onClick={() => rejectLossMut.mutate({ invoiceId, detailIds: selectedPending.map((r) => r.id) })}
              >
                رفض الطلب
              </Button>
              <Button
                size="sm"
                disabled={!digitalAccess.can("digitalCards.reversal.lossRefund") || (busy || ownPendingSelected) || !quote || (refundMethod === "CARD" && D(quote.amount).gt(0) && !evidenced)}
                onClick={() => lossMut.mutate({ invoiceId, detailIds: selectedPending.map((r) => r.id), refund: refundTender() })}
              >
                {busy ? "جارٍ التنفيذ…" : "اعتماد ردّ الخسارة"}
              </Button>
            </>
          ) : (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={!digitalAccess.can("digitalCards.reversal.requestLossRefund") || busy || selectedIssued.length === 0}
                onClick={() => submit("requestLoss")}
              >
                لم يُعِد الحصة — طلب ردّ خسارة
              </Button>
              <Button
                size="sm"
                disabled={!digitalAccess.can("digitalCards.reversal.approve") || busy || selectedIssued.length === 0 || !quote || (refundMethod === "CARD" && D(quote.amount).gt(0) && !evidenced)}
                onClick={() => submit("approve")}
              >
                {busy ? "جارٍ التنفيذ…" : "المزوّد أعاد الحصة (عكس مؤكَّد)"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
