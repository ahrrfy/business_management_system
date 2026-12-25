import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import type { OperationUser } from "@shared/operationPermissions";
import { useState } from "react";
import { Link } from "wouter";
import {
  AlertTriangle,
  CheckCircle2,
  FileCheck2,
  RotateCcw,
  XCircle,
} from "lucide-react";
import { ErrorState, LoadingState } from "@/components/PageState";
import {
  PurchaseCashSourceField,
  usePurchaseCashSourceState,
} from "@/components/purchases/PurchaseCashSourceField";
import { purchaseTenderLabel } from "@shared/purchaseTender";
import { getPurchaseSettlementIntentLabel } from "@shared/purchaseSettlement";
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
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { fmtDateTime } from "@/lib/date";
import { fmt } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";

type PendingControl =
  RouterOutputs["purchases"]["pendingControls"]["rows"][number];
type Decision = {
  row: PendingControl;
  approve: boolean;
  decisionKey: string;
} | null;

const KIND_LABEL: Record<string, string> = {
  APPROVE_REVISION: "اعتماد مراجعة أمر شراء",
  CANCEL_ORDER: "إلغاء أمر شراء",
  EMERGENCY_ORDER: "استثناء أمر طارئ",
  SHORT_CLOSE: "إغلاق جزئي لأمر الشراء",
  APPROVE: "اعتماد طلب شراء",
  CANCEL: "إلغاء طلب شراء",
};

function documentReference(row: PendingControl) {
  return row.documentType === "PURCHASE_ORDER"
    ? row.poNumber
    : row.requisitionNumber;
}

function violatesVisibleSod(
  row: PendingControl,
  currentUserId: number | null | undefined,
) {
  if (currentUserId == null) return false;
  const ids =
    row.documentType === "PURCHASE_ORDER"
      ? [row.requestedBy, row.creatorId, row.lastEditedBy]
      : [row.requestedBy, row.creatorId, row.submittedBy];
  return ids.some((id) => id != null && Number(id) === Number(currentUserId));
}

export function deriveApprovePoRevisionGate(params: {
  isApprovePoRevision: boolean;
  targetPoId: number;
  poDetail:
    | {
        id?: number | null;
        settlementType?: string | null;
        agreedCurrency?: string | null;
      }
    | null
    | undefined;
  isLoading: boolean;
  isFetching?: boolean;
  isError: boolean;
  confirmedFullReceipt: boolean;
  isCashSourceBlocked: boolean;
}) {
  const isPoDetailReady =
    !params.isApprovePoRevision ||
    (params.targetPoId > 0 &&
      params.poDetail != null &&
      Number(params.poDetail.id) === params.targetPoId &&
      !params.isLoading &&
      !params.isFetching &&
      !params.isError);
  const isCashIqdPo =
    params.isApprovePoRevision &&
    isPoDetailReady &&
    params.poDetail?.settlementType === "CASH" &&
    params.poDetail?.agreedCurrency !== "USD";
  const isApproveBlocked =
    (params.isApprovePoRevision &&
      (!params.confirmedFullReceipt || !isPoDetailReady)) ||
    (isCashIqdPo && params.isCashSourceBlocked);
  return {
    isPoDetailReady,
    isCashIqdPo,
    isApproveBlocked,
  };
}

export function PurchaseApprovalQueue({
  operationUser,
  currentUserId,
  isOwner,
}: {
  operationUser?: OperationUser | null;
  currentUserId: number | null | undefined;
  isOwner?: boolean;
}) {
  const canDecide = (row: PendingControl) =>
    operationUser == null ||
    canLifecycleOperation(
      operationUser,
      row.documentType === "PURCHASE_ORDER"
        ? "purchases.decideControl"
        : "purchases.decideRequisition",
      true,
    );
  const utils = trpc.useUtils();
  const queue = trpc.purchases.pendingControls.useInfiniteQuery(
    { limit: 50 },
    { getNextPageParam: (last) => last.nextCursor ?? undefined },
  );
  const queueRows = queue.data?.pages.flatMap((page) => page.rows) ?? [];
  const [decision, setDecision] = useState<Decision>(null);
  const [reason, setReason] = useState("");
  const [confirmedFullReceipt, setConfirmedFullReceipt] = useState(false);

  const isApprovePoRevision =
    decision?.approve === true &&
    decision.row.documentType === "PURCHASE_ORDER" &&
    decision.row.kind === "APPROVE_REVISION";
  const targetPoId =
    isApprovePoRevision && decision?.row.documentType === "PURCHASE_ORDER"
      ? Number(decision.row.purchaseOrderId)
      : 0;
  const poDetailQuery = trpc.purchases.get.useQuery(
    { purchaseOrderId: targetPoId },
    { enabled: targetPoId > 0 },
  );
  const prelimGate = deriveApprovePoRevisionGate({
    isApprovePoRevision,
    targetPoId,
    poDetail: poDetailQuery.data,
    isLoading: poDetailQuery.isLoading,
    isFetching: poDetailQuery.isFetching,
    isError: poDetailQuery.isError,
    confirmedFullReceipt: confirmedFullReceipt,
    isCashSourceBlocked: false,
  });
  const isPoDetailReady = prelimGate.isPoDetailReady;
  const isCashIqdPo = prelimGate.isCashIqdPo;
  const cashSourceState = usePurchaseCashSourceState({
    branchId: poDetailQuery.data?.branchId,
    enabled: isCashIqdPo && !poDetailQuery.data?.tender,
    context: "approval",
    isCreator:
      isPoDetailReady &&
      poDetailQuery.data != null &&
      currentUserId != null &&
      Number(poDetailQuery.data.createdBy) === Number(currentUserId),
  });
  const { isApproveBlocked } = deriveApprovePoRevisionGate({
    isApprovePoRevision,
    targetPoId,
    poDetail: poDetailQuery.data,
    isLoading: poDetailQuery.isLoading,
    isFetching: poDetailQuery.isFetching,
    isError: poDetailQuery.isError,
    confirmedFullReceipt: confirmedFullReceipt,
    isCashSourceBlocked: cashSourceState.isActionBlocked,
  });

  const invalidate = async () => {
    await Promise.all([
      utils.purchases.pendingControls.invalidate(),
      utils.purchases.list.invalidate(),
      utils.purchases.requisitions.invalidate(),
      utils.purchases.integrityReport.invalidate(),
    ]);
  };
  const close = () => {
    setDecision(null);
    setReason("");
    setConfirmedFullReceipt(false);
    cashSourceState.reset();
  };
  const success = async (status: string) => {
    notify.ok(
      status === "STALE"
        ? "أُغلق الطلب كمنتهي الصلاحية لأن المستند تغيّر"
        : status === "APPROVED"
          ? isCashIqdPo
            ? "تم اعتماد الفاتورة النقدية واستلام البضاعة وسداد المورد بالكامل"
            : "تم اعتماد الطلب وتطبيقه"
          : "تم رفض الطلب وتسجيل السبب",
    );
    close();
    await invalidate();
  };
  const orderDecision = trpc.purchases.decideControl.useMutation({
    onSuccess: (result) => void success(result.status),
    onError: (error) => notify.err(error),
  });
  const requisitionDecision = trpc.purchases.decideRequisition.useMutation({
    onSuccess: (result) => void success(result.status),
    onError: (error) => notify.err(error),
  });
  const pending = orderDecision.isPending || requisitionDecision.isPending;

  function submit() {
    if (
      !decision ||
      !canDecide(decision.row) ||
      reason.trim().length < 3 ||
      isApproveBlocked
    )
      return;
    const baseInput = {
      requestId: Number(decision.row.id),
      decisionKey: decision.decisionKey,
      approve: decision.approve,
      reason: reason.trim(),
    };
    if (decision.row.documentType === "PURCHASE_ORDER") {
      orderDecision.mutate({
        ...baseInput,
        confirmedFullReceipt:
          decision.row.kind === "APPROVE_REVISION" && decision.approve
            ? confirmedFullReceipt
            : undefined,
        cashSource:
          isCashIqdPo && !poDetailQuery.data?.tender
            ? cashSourceState.payload
            : undefined,
      });
    } else {
      requisitionDecision.mutate(baseInput);
    }
  }

  return (
    <>
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base">
            <span className="inline-flex items-center gap-2">
              <FileCheck2 aria-hidden className="size-4 text-primary" />
              طلبات المشتريات بانتظار قرار مستقل
              {queueRows.length > 0 && (
                <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-bold text-primary tabular-nums">
                  {queueRows.length}
                </span>
              )}
            </span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void queue.refetch()}
              disabled={queue.isFetching}
            >
              <RotateCcw aria-hidden className="size-4" /> تحديث
            </Button>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            الإرسال أو طلب الإلغاء صفري الأثر. اعتماد فاتورة الشراء يعني أن
            البضاعة وصلت كاملة؛ عندها يضيفها الخادم إلى المخزون ويرحّل القيد في
            عملية واحدة.
          </p>
          {queue.isLoading ? (
            <LoadingState message="جارٍ تحميل قائمة الاعتماد…" />
          ) : null}
          {queue.error ? (
            <ErrorState
              message={`تعذّر تحميل طلبات الاعتماد: ${queue.error.message}. لا يُفترض أن القائمة فارغة.`}
              onRetry={() => void queue.refetch()}
            />
          ) : null}
          {!queue.isLoading && !queue.error && queueRows.length === 0 ? (
            <div
              role="status"
              className="rounded-md border bg-muted/20 p-5 text-center text-sm text-muted-foreground"
            >
              لا توجد طلبات معلّقة في نطاقك.
            </div>
          ) : null}
          {queueRows.map((row) => {
            const identityUnavailable = currentUserId == null;
            const ownerExempt = isOwner === true;
            const own =
              !ownerExempt &&
              (identityUnavailable || violatesVisibleSod(row, currentUserId));
            const reference = documentReference(row);
            return (
              <section
                key={`${row.documentType}:${row.id}`}
                className="rounded-xl border bg-card/80 p-4 transition-colors hover:border-primary/30"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold">
                        {KIND_LABEL[row.kind] ?? row.kind}
                      </span>
                      <span className="rounded bg-muted px-2 py-0.5 text-xs">
                        طلب #{Number(row.id)}
                      </span>
                      <span dir="ltr" className="font-mono text-sm">
                        {reference}
                      </span>
                    </div>
                    <dl className="grid gap-2 text-sm sm:grid-cols-3">
                      <div>
                        <dt className="text-xs text-muted-foreground">
                          سبب الطلب
                        </dt>
                        <dd>{row.reason}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-muted-foreground">
                          طالب الإجراء
                        </dt>
                        <dd>
                          {"requestedByName" in row && row.requestedByName?.trim()
                            ? row.requestedByName
                            : `مستخدم #${Number(row.requestedBy)}`}
                        </dd>
                      </div>
                      {row.documentType === "PURCHASE_ORDER" &&
                      "creatorName" in row &&
                      row.creatorName ? (
                        <div>
                          <dt className="text-xs text-muted-foreground">
                            أنشأ الأمر
                          </dt>
                          <dd>{row.creatorName}</dd>
                        </div>
                      ) : null}
                      {row.documentType === "PURCHASE_ORDER" &&
                      "supplierName" in row &&
                      row.supplierName ? (
                        <div>
                          <dt className="text-xs text-muted-foreground">
                            المورّد
                          </dt>
                          <dd>{row.supplierName}</dd>
                        </div>
                      ) : null}
                      {row.documentType === "PURCHASE_ORDER" &&
                      "total" in row &&
                      row.total != null ? (
                        <div>
                          <dt className="text-xs text-muted-foreground">
                            الإجمالي والتسوية
                          </dt>
                          <dd className="flex flex-wrap items-center gap-1.5">
                            <span dir="ltr" className="font-mono font-semibold">
                              {row.agreedCurrency === "USD" && row.usdTotal != null
                                ? `${fmt(row.usdTotal)} $ (${fmt(row.total)} د.ع)`
                                : `${fmt(row.total)} د.ع`}
                            </span>
                            {row.agreedCurrency === "USD" && row.agreedRate != null ? (
                              <span className="text-xs text-muted-foreground">
                                × {fmt(row.agreedRate)}
                              </span>
                            ) : null}
                            {row.settlementType ? (
                              <span className="rounded bg-muted px-1.5 py-0.5 text-[11px]">
                                {getPurchaseSettlementIntentLabel(row.settlementType)}
                              </span>
                            ) : null}
                          </dd>
                        </div>
                      ) : null}
                      <div>
                        <dt className="text-xs text-muted-foreground">
                          وقت الطلب
                        </dt>
                        <dd dir="ltr" className="text-end">
                          {fmtDateTime(row.requestedAt)}
                        </dd>
                      </div>
                    </dl>
                  </div>
                  <div className="flex gap-2">
                    {row.documentType === "PURCHASE_ORDER" ? (
                      <Button asChild size="sm" variant="outline">
                        <Link href={`/purchases/${row.purchaseOrderId}`}>
                          مراجعة التفاصيل
                        </Link>
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      disabled={own || !canDecide(row)}
                      onClick={() => {
                        setReason("");
                        setDecision({
                          row,
                          approve: true,
                          decisionKey: `purchase-decision-${row.documentType}-${row.id}-approve-${crypto.randomUUID()}`,
                        });
                      }}
                    >
                      <CheckCircle2 aria-hidden className="size-4" /> اعتماد
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={own || !canDecide(row)}
                      onClick={() => {
                        setReason("");
                        setDecision({
                          row,
                          approve: false,
                          decisionKey: `purchase-decision-${row.documentType}-${row.id}-reject-${crypto.randomUUID()}`,
                        });
                      }}
                    >
                      <XCircle aria-hidden className="size-4" /> رفض
                    </Button>
                  </div>
                </div>
                {own ? (
                  <div
                    role="note"
                    className="mt-3 flex items-start gap-2 rounded-md border bg-muted/30 p-3 text-sm"
                  >
                    <AlertTriangle
                      aria-hidden
                      className="mt-0.5 size-4 shrink-0 text-[var(--sem-warn)]"
                    />
                    {identityUnavailable
                      ? "أُوقف القرار حتى يكتمل تحميل هوية المستخدم."
                      : "لا يستطيع هذا الحساب حسم الطلب لأنه صاحب الطلب أو منشئ/مرسل/آخر محرر للمستند. الخادم هو الحكم النهائي."}
                  </div>
                ) : null}
              </section>
            );
          })}
          {queue.hasNextPage ? (
            <div className="flex justify-center">
              <Button
                type="button"
                variant="outline"
                disabled={queue.isFetchingNextPage}
                onClick={() => void queue.fetchNextPage()}
              >
                تحميل المزيد
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Dialog
        open={decision != null}
        onOpenChange={(open) => {
          if (!open && !pending) close();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {decision?.approve &&
              decision.row.documentType === "PURCHASE_ORDER" &&
              decision.row.kind === "APPROVE_REVISION"
                ? "اعتماد الفاتورة وترحيلها كاملاً"
                : decision?.approve
                  ? "اعتماد الطلب وتطبيقه"
                  : "رفض الطلب"}
            </DialogTitle>
            <DialogDescription>
              القرار يُثبت باسم حسابك. إذا تغيّرت نسخة المستند فلن يطبّق الخادم
              طلباً قديماً.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            {decision?.approve &&
              decision.row.documentType === "PURCHASE_ORDER" &&
              ["APPROVE_REVISION", "CANCEL_ORDER"].includes(
                decision.row.kind,
              ) && (
                <p className="rounded-md border p-3 text-sm">
                  {decision.row.shippingFundingSource === "DRAWER"
                    ? `الشحن المدفوع يسجل على درج وردية المنشئ #${decision.row.shippingFundingShiftId} عند حفظ الفاتورة. مراجعة الفاتورة لاحقاً لا تكرر الخصم، وإلغاء البضاعة لا يلغي الشحن المدفوع فعلياً. للتصريحات القديمة غير المسواة راجع سند الشحن المرتبط.`
                    : decision.row.kind === "CANCEL_ORDER"
                      ? "الشحن غير مدفوع: إلغاء الأمر لا ينشئ صرفاً نقدياً."
                      : "الشحن غير مدفوع: الاعتماد يسجل الاستحقاق فقط، دون خصم نقد من درج أو خزينة."}
                </p>
              )}
            <Label htmlFor="purchase-control-decision-reason">سبب القرار</Label>
            <Textarea
              id="purchase-control-decision-reason"
              value={reason}
              maxLength={500}
              rows={4}
              placeholder="اكتب نتيجة مراجعة البنود والأسعار والمستندات"
              onChange={(event) => setReason(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">مطلوب: 3–500 محرف.</p>
            {isApprovePoRevision && !isPoDetailReady ? (
              poDetailQuery.isError ? (
                <ErrorState
                  message="تعذر تحميل تفاصيل فاتورة الشراء للتحقق من شروط السداد قبل الاعتماد."
                  onRetry={() => void poDetailQuery.refetch()}
                />
              ) : (
                <LoadingState message="جار التحقق من شروط تسوية الفاتورة ومصدر النقد قبل الاعتماد..." />
              )
            ) : null}
            {isCashIqdPo ? (
              <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-sm">
                <p className="font-medium">
                  فاتورة شراء نقدية ({fmt(poDetailQuery.data?.total ?? 0)} د.ع):
                  الاعتماد يسدد كامل القيمة للمورد فورا وتصبح الذمة المتبقية
                  0.00.
                </p>
                {poDetailQuery.data?.tender ? (
                  <div className="space-y-1 text-xs">
                    <p>
                      طريقة السداد المعتمدة:{" "}
                      {purchaseTenderLabel(poDetailQuery.data.tender)}
                    </p>
                    {poDetailQuery.data.tender.previousReceiptId ? (
                      <p>
                        ربط سند سابق #
                        {poDetailQuery.data.tender.previousReceiptId} ثم سداد
                        المتبقي فقط؛ دون تكرار الصرف.
                      </p>
                    ) : null}
                    <p className="text-muted-foreground">
                      تغيير طريقة السداد يتطلب تعديل نسخة الفاتورة وإعادة
                      إرسالها.
                    </p>
                  </div>
                ) : (
                  <PurchaseCashSourceField
                    idPrefix="approval-queue"
                    context="approval"
                    state={cashSourceState}
                  />
                )}
              </div>
            ) : null}
            {decision?.approve &&
            decision.row.documentType === "PURCHASE_ORDER" &&
            decision.row.kind === "APPROVE_REVISION" ? (
              <label className="flex items-start gap-2 rounded-md border p-3 text-sm">
                <input
                  type="checkbox"
                  className="mt-1 size-4"
                  checked={confirmedFullReceipt}
                  onChange={(event) =>
                    setConfirmedFullReceipt(event.target.checked)
                  }
                />
                <span>
                  أؤكد أن جميع كميات الفاتورة وصلت فعلياً وتطابق البنود؛ سيزداد
                  المخزون وتُرحّل الفاتورة فور الاعتماد.
                </span>
              </label>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={close} disabled={pending}>
              تراجع
            </Button>
            <Button
              variant={decision?.approve ? "default" : "destructive"}
              disabled={pending || reason.trim().length < 3 || isApproveBlocked}
              onClick={submit}
            >
              {pending
                ? "جارٍ تثبيت القرار…"
                : decision?.approve
                  ? decision.row.documentType === "PURCHASE_ORDER" &&
                    decision.row.kind === "APPROVE_REVISION"
                    ? !isPoDetailReady
                      ? poDetailQuery.isError
                        ? "تعذر التحقق من الفاتورة"
                        : "جار التحقق من الفاتورة..."
                      : isCashIqdPo
                        ? "اعتماد وترحيل وسداد نقدي فوري"
                        : "اعتماد وترحيل المخزون"
                    : "اعتماد وتطبيق"
                  : "تأكيد الرفض"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
