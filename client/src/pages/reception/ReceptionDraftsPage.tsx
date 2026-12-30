import { ErrorState } from "@/components/PageState";
import { ACTION_LABELS } from "@shared/actionLabels";
/**
 * **شاشة «الطلبات المحفوظة والمسودات»** — شاشةٌ قائمةٌ بذاتها في مركز عمليات الاستقبال.
 *
 * متابعة وإدارة ومعالجة كافة المسودات والطلبات المحفوظة:
 * - فرز الطلبات الممولة التي عليها عربون محتجز (moneyLocked).
 * - فرز الطلبات المعلقة لأكثر من 24 ساعة (Stale Drafts).
 * - إكمال الطلب ونقله إلى الكاشير للتثبيت إلى فواتير وأوامر شغل.
 * - معاينة بنود الطلب وإيصالات العرابين ورد العربون أو إلغاء المسودة.
 */
import { useMemo, useState } from "react";
import { AlertTriangle, Archive, Banknote, Calendar, Clock, ExternalLink, Eye, Phone, Printer, RefreshCw, Trash2, User, X } from "lucide-react";
import { printDraftTicket } from "@/lib/printing/draftTicket";
import { fmtBaghdadDate } from "@/lib/date";
import { trpc, type RouterInputs, type RouterOutputs } from "@/lib/trpc";
import StationPageHeader from "@/components/StationPageHeader";
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fmtAr, formatQuantity } from "@/lib/money";
import { fmtDate } from "@/lib/date";
import { notify, notifyPrintFailure } from "@/lib/notify";
import { confirm } from "@/lib/confirm";
import { useLocation, useSearch } from "wouter";
import { ReceptionDuplicateAlert } from "@/components/reception/ReceptionDuplicateAlert";
import { useReceptionBranchId } from "@/components/reception/ReceptionBranchGate";
import { ManagerApprovalDialog } from "@/components/reception/ManagerApprovalDialog";
import { reservePrintWindow, releaseReservedPrintWindow } from "@/lib/printing/brand";
import { printOrderCancellationReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";

type DraftItem = RouterOutputs["reception"]["draftList"]["rows"][number];
type RefundVars = RouterInputs["reception"]["refundDeposit"];

export default function ReceptionDraftsPage() {
  const [, navigate] = useLocation();
  const me = trpc.auth.me.useQuery();
  const branchId = useReceptionBranchId(me.data?.branchId);
  const isElevated = me.data?.role === "admin" || me.data?.role === "manager";

  const searchStr = useSearch();
  const urlParams = useMemo(() => new URLSearchParams(searchStr), [searchStr]);
  const initialDraftId = urlParams.get("draftId") ? Number(urlParams.get("draftId")) : null;

  // فلاتر القائمة
  const initialTabParam = urlParams.get("tab");
  const resolvedInitialTab: "ALL" | "FUNDED" | "STALE" | "MINE" =
    initialTabParam === "ALL" || initialTabParam === "FUNDED" || initialTabParam === "STALE" || initialTabParam === "MINE"
      ? initialTabParam
      : initialDraftId != null
        ? "ALL"
        : "FUNDED";
  const [filterTab, setFilterTab] = useState<"ALL" | "FUNDED" | "STALE" | "MINE">(resolvedInitialTab);
  const [statusFilter, setStatusFilter] = useState<"OPEN" | "COMMITTED" | "CANCELLED">("OPEN");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedDraftId, setSelectedDraftId] = useState<number | null>(initialDraftId);

  const draftsQ = trpc.reception.draftList.useInfiniteQuery(
    {
      branchId: branchId ?? 0,
      status: statusFilter,
      mine: filterTab === "MINE" ? true : undefined,
      fundedOnly: filterTab === "FUNDED" ? true : undefined,
      staleOnly: filterTab === "STALE" ? true : undefined,
      q: searchQuery.trim() || undefined,
      limit: 50,
    },
    { enabled: branchId != null, staleTime: 10_000, refetchInterval: 30_000,
      getNextPageParam: (last) => last.hasMore ? last.nextCursor ?? undefined : undefined,
    },
  );

  const drafts = draftsQ.data?.pages.flatMap((page) => page.rows) ?? [];

  return (
    <div className="mx-auto w-full max-w-[1180px] px-4 py-5 space-y-4">
      <StationPageHeader
        title="الطلبات المحفوظة والمسودات"
        description="متابعة المسودات والطلبات الممولة بعربون لإكمالها أو رد العربون وإلغائها."
        Icon={Archive}
        count={drafts.length}
        countLabel="طلباً في القائمة"
      />

      {branchId == null ? (
        <NoBranchNotice />
      ) : (
        <>
          {/* شريط أدوات الفرز والبحث */}
          <Card className="flex flex-row flex-wrap items-center justify-between gap-3 p-3 shadow-xs">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <div
                role="tablist"
                aria-label="تصنيف مسودات الاستقبال"
                className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 text-xs font-medium shadow-[var(--macos-trough-shadow)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={filterTab === "FUNDED"}
                  onClick={() => setFilterTab("FUNDED")}
                  className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1.5 transition-colors ${
                    filterTab === "FUNDED" ? "bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] font-bold" : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Banknote aria-hidden className="size-3.5 text-[var(--sem-warn)]" />
                  الممولة (عليها عربون)
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={filterTab === "STALE"}
                  onClick={() => setFilterTab("STALE")}
                  className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1.5 transition-colors ${
                    filterTab === "STALE" ? "bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] font-bold" : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Clock aria-hidden className="size-3.5 text-destructive" />
                  المعلقة (+24 ساعة)
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={filterTab === "ALL"}
                  onClick={() => setFilterTab("ALL")}
                  className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1.5 transition-colors ${
                    filterTab === "ALL" ? "bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] font-bold" : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  الكل
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={filterTab === "MINE"}
                  onClick={() => setFilterTab("MINE")}
                  className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1.5 transition-colors ${
                    filterTab === "MINE" ? "bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] font-bold" : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  مسوداتي
                </button>
              </div>

              {/* فلتر حالة المسودة */}
              <div
                role="tablist"
                aria-label="حالة المسودة"
                className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 text-xs shadow-[var(--macos-trough-shadow)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              >
                {(["OPEN", "COMMITTED", "CANCELLED"] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    role="tab"
                    aria-selected={statusFilter === st}
                    onClick={() => setStatusFilter(st)}
                    className={`shrink-0 whitespace-nowrap rounded-lg px-2.5 py-1 transition-colors ${
                      statusFilter === st
                        ? "bg-[var(--macos-pill-bg,var(--card))] text-foreground font-bold shadow-[var(--macos-pill-shadow)]"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {st === "OPEN" ? "مفتوحة" : st === "COMMITTED" ? "مثبتة" : "ملغاة"}
                  </button>
                ))}
              </div>
            </div>

            {/* حقل البحث وزر التحديث */}
            <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
              <UnifiedSearchInput
                value={searchQuery}
                onChange={setSearchQuery}
                placeholder="بحث برقم الطلب، اسم العميل، الهاتف، أو امسح الباركود..."
                debounceMs={200}
                barcode={true}
                size="compact"
                className="min-w-0 flex-1 sm:w-72"
              />

              <Button
                variant="outline"
                size="sm"
                className="h-9 gap-1"
                onClick={() => void draftsQ.refetch()}
                disabled={draftsQ.isFetching}
              >
                <RefreshCw className={`size-3.5 ${draftsQ.isFetching ? "animate-spin" : ""}`} />
                تحديث
              </Button>
            </div>
          </Card>

          {/* جدول الطلبات */}
          <Card className="shadow-xs overflow-hidden py-0 gap-0">
            {draftsQ.isLoading ? (
              <div className="p-12 text-center text-sm text-muted-foreground">{ACTION_LABELS.loading}</div>
            ) : draftsQ.isError && drafts.length === 0 ? (
              <ErrorState message={draftsQ.error.message} onRetry={() => void draftsQ.refetch()} />
            ) : drafts.length === 0 ? (
              <div className="p-12 text-center text-sm text-muted-foreground">لا توجد طلبات تطابق الفلاتر المحددة.</div>
            ) : (
              <div className="overflow-x-auto">
                <Table className="text-xs">
                  <TableHeader className="bg-muted/40 font-semibold text-muted-foreground">
                    <TableRow>
                      <TableHead className="p-3 text-right">رقم الطلب</TableHead>
                      <TableHead className="p-3 text-right">العميل</TableHead>
                      <TableHead className="p-3 text-right">تاريخ الإنشاء / العمر</TableHead>
                      <TableHead className="p-3 text-right">المنشئ</TableHead>
                      <TableHead className="p-3 text-right">البنود</TableHead>
                      <TableHead className="p-3 text-right">إجمالي الطلب</TableHead>
                      <TableHead className="p-3 text-right">العربون المحتجز</TableHead>
                      <TableHead className="p-3 text-center">الإجراءات</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {drafts.map((d) => {
                      const hasHeld = Number(d.heldTotal) > 0;
                      const createdAtDate = new Date(d.createdAt);
                      const ageHours = Math.floor((Date.now() - createdAtDate.getTime()) / (1000 * 60 * 60));
                      const isStale = ageHours >= 24 && d.status === "OPEN";

                      return (
                        <TableRow
                          key={d.id}
                          className={`hover:bg-muted/30 transition-colors ${
                            hasHeld ? "bg-[var(--sem-warn-bg)]/40" : ""
                          }`}
                        >
                          <TableCell className="p-3">
                            <div className="flex items-center gap-1.5">
                              <span className="font-mono font-bold">{d.draftNumber}</span>
                              {d.moneyLocked && (
                                <span className="inline-flex items-center gap-0.5 rounded bg-[var(--sem-warn-bg)] px-1.5 py-0.5 text-2xs font-bold text-[var(--sem-warn)]">
                                  <Banknote className="size-2.5" />
                                  ممول
                                </span>
                              )}
                            </div>
                          </TableCell>

                          <TableCell className="p-3">
                            <div>
                              <p className="font-medium text-foreground">{d.contactName || "عميل نقدي"}</p>
                              {d.contactPhone && (
                                <a
                                  href={`tel:${d.contactPhone}`}
                                  className="inline-flex items-center gap-1 text-2xs text-muted-foreground hover:text-primary dir-ltr"
                                >
                                  <Phone className="size-2.5" />
                                  <span>{d.contactPhone}</span>
                                </a>
                              )}
                            </div>
                          </TableCell>

                          <TableCell className="p-3">
                            <div className="space-y-0.5">
                              <div className="flex items-center gap-1 text-muted-foreground">
                                <Calendar className="size-3" />
                                <span>{fmtDate(createdAtDate)}</span>
                              </div>
                              <div className={`flex items-center gap-1 text-2xs ${isStale ? "text-destructive font-bold" : "text-muted-foreground"}`}>
                                <Clock className="size-3" />
                                <span>منذ {ageHours} ساعة</span>
                                {isStale && <AlertTriangle className="size-3" />}
                              </div>
                            </div>
                          </TableCell>

                          <TableCell className="p-3 text-muted-foreground">
                            <div className="flex items-center gap-1">
                              <User className="size-3" />
                              <span>{d.ownerName || "غير معروف"}</span>
                            </div>
                          </TableCell>

                          <TableCell className="p-3">
                            <span className="font-mono">{d.linesCount}</span> صنف
                          </TableCell>

                          <TableCell className="p-3 font-bold font-mono">
                            {fmtAr(d.total)}
                          </TableCell>

                          <TableCell className="p-3 font-mono">
                            {hasHeld ? (
                              <span className="font-bold text-destructive bg-destructive/10 px-2 py-0.5 rounded">
                                {fmtAr(d.heldTotal)}
                              </span>
                            ) : (
                              <span className="text-muted-foreground">0.00 د.ع</span>
                            )}
                          </TableCell>

                          <TableCell className="p-3">
                            <div className="flex items-center justify-center gap-1">
                              {d.status === "OPEN" && (
                                <Button
                                  variant="default"
                                  size="sm"
                                  className="h-7 px-2 text-xs gap-1"
                                  onClick={() => {
                                    navigate(`/pos?mode=RECEPTION&draftId=${d.id}${branchId ? `&branchId=${branchId}` : ""}`);
                                  }}
                                  title="فتح في الكاشير لإكمال وتثبيت الطلب"
                                >
                                  <ExternalLink className="size-3" />
                                  إكمال بالكاشير
                                </Button>
                              )}

                              <Button
                                variant="outline"
                                size="sm"
                                className="h-7 px-2 text-xs gap-1"
                                onClick={() => setSelectedDraftId(d.id)}
                                title="معاينة تفاصيل الطلب والعرابين"
                              >
                                <Eye className="size-3" />
                                تفاصيل
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </Card>
          {drafts.length > 0 && draftsQ.isError && <ErrorState message={draftsQ.error.message} onRetry={() => void draftsQ.refetch()} />}
          {draftsQ.hasNextPage && (
            <Button variant="outline" className="w-full" disabled={draftsQ.isFetchingNextPage}
              onClick={() => void draftsQ.fetchNextPage()}>
              {draftsQ.isFetchingNextPage ? ACTION_LABELS.loading : "عرض المزيد من المسودات"}
            </Button>
          )}
        </>
      )}

      {/* نافذة تفاصيل ومعالجة المسودة */}
      {selectedDraftId != null && (
        <DraftDetailsModal
          draftId={selectedDraftId}
          onClose={() => setSelectedDraftId(null)}
          onActionSuccess={() => {
            void draftsQ.refetch();
          }}
          isElevated={isElevated}
        />
      )}
    </div>
  );
}

/** نافذة تفاصيل ومعالجة المسودة مع العرابين */
export function DraftDetailsModal({
  draftId,
  onClose,
  onActionSuccess,
  isElevated,
}: {
  draftId: number;
  onClose: () => void;
  onActionSuccess: () => void;
  isElevated?: boolean;
}) {
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const activeBranchId = useReceptionBranchId(me.data?.branchId);
  const draftQ = trpc.reception.draftGet.useQuery({ draftId });
  const paymentsQ = trpc.reception.paymentsOf.useQuery({ draftId });
  const shiftBranchId = draftQ.data?.branchId != null ? Number(draftQ.data.branchId) : activeBranchId;
  const shiftQ = trpc.shifts.current.useQuery(
    { branchId: shiftBranchId ?? undefined, shiftType: "RECEPTION" },
    { enabled: shiftBranchId != null },
  );

  const [refundPaymentId, setRefundPaymentId] = useState<number | null>(null);
  const [refundAmount, setRefundAmount] = useState("");
  const [refundReason, setRefundReason] = useState("");
  const [refundCashBucket, setRefundCashBucket] = useState<"DRAWER" | "TREASURY">("DRAWER");
  const [refundShiftId, setRefundShiftId] = useState<string>("");
  const [refundReference, setRefundReference] = useState("");
  const [managerApprovalAsk, setManagerApprovalAsk] = useState<RefundVars | null>(null);

  const refundM = trpc.reception.refundDeposit.useMutation({
    onSuccess: (res, vars) => {
      const origPayment = (paymentsQ.data?.rows ?? []).find((row) => Number(row.id) === Number(vars.paymentId));
      const d = draftQ.data;
      if ("pendingApproval" in res && res.pendingApproval) {
        releaseReservedPrintWindow();
        notify.ok(
          "تم تسجيل طلب رد العربون غير النقدي",
          "بانتظار اعتماد المالك في قائمة طلبات رد العربون",
        );
      } else {
        notify.ok("تم رد العربون بنجاح وتسجيل الإيصال");
        void printOrderCancellationReceipt({
          documentNumber: d?.draftNumber ?? `DRF-${draftId}`,
          orderKind: "مسودة طلب استقبال",
          customerName: d?.contactName ?? null,
          customerPhone: d?.contactPhone ?? null,
          originalTotal: d?.total ?? null,
          refundedAmount: vars.amount,
          refundMethod: origPayment?.method === "TELECOM" ? "CASH" : (origPayment?.method ?? "CASH"),
          reason: vars.reason,
          cashierName: me.data?.name ?? null,
        }).catch(notifyPrintFailure).finally(() => releaseReservedPrintWindow());
      }
      setRefundPaymentId(null);
      setRefundAmount("");
      setRefundReason("");
      setRefundCashBucket("DRAWER");
      setRefundShiftId("");
      setRefundReference("");
      setManagerApprovalAsk(null);
      void paymentsQ.refetch();
      void draftQ.refetch();
      void utils.reception.draftList.invalidate();
      onActionSuccess();
    },
    onError: (e, variables) => {
      releaseReservedPrintWindow();
      const code = (e as { data?: { code?: string } }).data?.code;
      if (code === "FORBIDDEN" && /(?:اعتماد|موافقة) (?:ال)?مدير/.test(e.message)) {
        setManagerApprovalAsk(variables);
        return;
      }
      notify.err(e);
    },
  });

  const cancelM = trpc.reception.draftCancel.useMutation({
    onSuccess: (_, vars) => {
      const d = draftQ.data;
      notify.ok("أُلغيت المسودة بنجاح");
      void printOrderCancellationReceipt({
        documentNumber: d?.draftNumber ?? `DRF-${draftId}`,
        orderKind: "مسودة طلب استقبال",
        customerName: d?.contactName ?? null,
        customerPhone: d?.contactPhone ?? null,
        originalTotal: d?.total ?? null,
        refundedAmount: "0.00",
        reason: vars.reason,
        cashierName: me.data?.name ?? null,
      }).catch(notifyPrintFailure).finally(() => releaseReservedPrintWindow());
      void utils.reception.draftList.invalidate();
      onActionSuccess();
      onClose();
    },
    onError: (e) => { releaseReservedPrintWindow(); notify.err(e); },
  });

  const draft = draftQ.data;
  const payments = paymentsQ.data?.rows ?? [];
  const pendingRefunds = paymentsQ.data?.pendingRefunds ?? [];
  const openReceptionShifts = paymentsQ.data?.openReceptionShifts ?? [];
  const heldNet = paymentsQ.data?.heldNet ?? "0.00";
  const hasHeldDeposit = Number(heldNet) > 0;
  const isElevatedRole = me.data?.role === "admin" || me.data?.role === "manager" || me.data?.isOwner === true;
  const cancelBlockedByDeposit = hasHeldDeposit;
  const cancelBlockedByMoneyLock = !hasHeldDeposit && Boolean((draft as { moneyLocked?: boolean } | undefined)?.moneyLocked) && !isElevatedRole;
  const refundedByParentId = payments.reduce<Map<number, number>>((acc, row) => {
    const parentId = (row as { parentPaymentId?: number | null }).parentPaymentId;
    if ((row as { kind?: string }).kind === "REFUND" && parentId != null) {
      acc.set(Number(parentId), (acc.get(Number(parentId)) ?? 0) + Number(row.amount ?? 0));
    }
    return acc;
  }, new Map());
  const pendingRefundByCollectionId = pendingRefunds.reduce<Map<number, number>>((acc, row) => {
    if (row.collectionId != null && row.status === "PENDING" && row.approvalStatus === "PENDING_APPROVAL") {
      acc.set(Number(row.collectionId), (acc.get(Number(row.collectionId)) ?? 0) + Number(row.amount ?? 0));
    }
    return acc;
  }, new Map());

  async function handleCancel() {
    if (!draft) return;
    if (cancelBlockedByDeposit) {
      notify.warn("رد العربون المحتجز أولاً قبل إلغاء الطلب المحفوظ.");
      return;
    }
    if (cancelBlockedByMoneyLock) {
      notify.warn("هذه المسودة تحتوي حركات مالية سابقة — يلزم مدير لإلغائها.");
      return;
    }
    const ok = await confirm({
      variant: "danger",
      title: `إلغاء الطلب المحفوظ ${draft.draftNumber}`,
      description: "هل أنت متأكد من إلغاء هذا الطلب نهائياً؟",
      confirmText: "تأكيد الإلغاء",
    });
    if (!ok) return;

    reservePrintWindow();
    cancelM.mutate({
      draftId: draft.id,
      version: draft.version,
      reason: "إلغاء من شاشة إدارة الطلبات المحفوظة",
    });
  }

  function handleRefundSubmit(paymentId: number, method?: string | null) {
    if (!refundAmount || Number(refundAmount) <= 0) {
      notify.warn("يرجى إدخال مبلغ الرد بشكل صحيح");
      return;
    }
    if (!refundReason || refundReason.trim().length < 5) {
      notify.warn("يرجى كتابة سبب رد العربون (5 أحرف على الأقل)");
      return;
    }
    const isCash = !method || method === "CASH" || method === "TELECOM";
    const useTreasury = isCash && refundCashBucket === "TREASURY";
    const resolvedDrawerShiftId =
      !isCash || useTreasury
        ? undefined
        : refundShiftId
          ? Number(refundShiftId)
          : (shiftQ.data?.id ?? (openReceptionShifts.length === 1 ? openReceptionShifts[0]!.shiftId : undefined));
    if (isCash && !useTreasury && openReceptionShifts.length > 1 && resolvedDrawerShiftId == null) {
      notify.warn("اختر وردية الاستقبال أولاً", "توجد أكثر من وردية استقبال مفتوحة في الفرع؛ اختر الدرج الذي سيُصرف منه العربون.");
      return;
    }

    reservePrintWindow();
    refundM.mutate({
      paymentId,
      amount: refundAmount,
      reason: refundReason.trim(),
      ...(isCash ? { cashBucket: refundCashBucket } : {}),
      ...(!isCash && refundReference.trim() ? { reference: refundReference.trim() } : {}),
      refundShiftId: resolvedDrawerShiftId,
      clientRequestId: `ref-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    });
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
      <div className="relative flex max-h-[90vh] w-full max-w-2xl flex-col rounded-2xl border bg-background shadow-2xl overflow-hidden">
        {/* رأس النافذة */}
        <div className="flex items-center justify-between border-b px-5 py-3.5 bg-muted/30">
          <div className="flex items-center gap-2">
            <Archive className="size-5 text-primary" />
            <span className="font-bold text-base">
              معاينة ومعالجة الطلب: <span className="font-mono">{draft?.draftNumber ?? `#${draftId}`}</span>
            </span>
            {draft?.status && (
              <span className={`rounded-md px-2 py-0.5 text-xs font-bold ${
                draft.status === "OPEN" ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground"
              }`}>
                {draft.status === "OPEN" ? "مفتوح" : draft.status === "COMMITTED" ? "مثبت" : "ملغى"}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {draft && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1 px-2 text-xs"
                onClick={() => {
                  void printDraftTicket({
                    draftNumber: draft.draftNumber ?? `DRF-${draft.id}`,
                    date: fmtBaghdadDate(draft.createdAt ?? new Date()),
                    contactName: draft.contactName ?? null,
                    contactPhone: draft.contactPhone ?? null,
                    items: (draft.lines ?? []).map((ln: { productName?: string; name?: string; quantity?: string | number; total?: string | number }) => ({
                      name: ln.productName ?? ln.name ?? "صنف",
                      quantity: ln.quantity ?? 1,
                      total: String(ln.total ?? 0),
                    })),
                    total: draft.total ?? 0,
                  }).then((res) => {
                    if (!res.ok) notifyPrintFailure(res);
                  });
                }}
              >
                <Printer aria-hidden className="size-3.5" /> تذكرة 80مم
              </Button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="إغلاق تفاصيل المسودة"
              title="إغلاق"
              className="rounded-lg p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="size-5" />
            </button>
          </div>
        </div>

        {/* محتوى النافذة */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {draftQ.isError && <ErrorState message={draftQ.error.message} onRetry={() => void draftQ.refetch()} />}
          {paymentsQ.isError && <ErrorState message={paymentsQ.error.message} onRetry={() => void paymentsQ.refetch()} />}
          {draftQ.isLoading ? (
            <div className="p-8 text-center text-muted-foreground">جاري تحميل بيانات الطلب...</div>
          ) : !draft ? (
            <div className="p-8 text-center text-destructive">تعذر العثور على الطلب المطلوب.</div>
          ) : (
            <>
              {draft.status === "OPEN" && (
                <ReceptionDuplicateAlert input={{
                  branchId: Number(draft.branchId),
                  reference: { kind: "DRAFT", id: draftId },
                }} />
              )}
              {/* بطاقة ملخص العميل والمال */}
              <Card className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-3.5 shadow-xs">
                <div>
                  <span className="text-muted-foreground block">العميل:</span>
                  <span className="font-bold text-foreground text-sm">{draft.contactName || "عميل نقدي"}</span>
                </div>
                <div>
                  <span className="text-muted-foreground block">الهاتف:</span>
                  <span className="font-mono text-foreground dir-ltr block">{draft.contactPhone || "—"}</span>
                </div>
                <div>
                  <span className="text-muted-foreground block">إجمالي الطلب:</span>
                  <span className="font-bold text-foreground text-sm">{fmtAr(draft.total)}</span>
                </div>
                <div>
                  <span className="text-muted-foreground block">العربون المحتجز:</span>
                  <span className="font-bold text-destructive text-sm">{fmtAr(heldNet)}</span>
                </div>
              </Card>

              {/* بنود الطلب */}
              <div className="space-y-2">
                <h4 className="font-bold text-foreground text-xs flex items-center justify-between">
                  <span>بنود المسودة ({draft.lines?.length ?? 0}):</span>
                </h4>
                <div className="rounded-lg border overflow-hidden">
                  <Table className="text-xs">
                    <TableHeader className="bg-muted/40 font-semibold text-muted-foreground">
                      <TableRow>
                        <TableHead className="p-2 text-right">الصنف / التفاصيل</TableHead>
                        <TableHead className="p-2 text-right">الكمية</TableHead>
                        <TableHead className="p-2 text-right">السعر</TableHead>
                        <TableHead className="p-2 text-right">الإجمالي</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(draft.lines ?? []).map((l, i) => (
                        <TableRow key={l.id ?? i}>
                          <TableCell className="p-2">
                            <p className="font-medium text-foreground">{l.title || "بند مخصص"}</p>
                            {l.customizationText && (
                              <p className="text-2xs text-muted-foreground">{l.customizationText}</p>
                            )}
                          </TableCell>
                          <TableCell className="p-2 font-mono">{formatQuantity(l.quantity)}</TableCell>
                          <TableCell className="p-2 font-mono">{fmtAr(l.unitPrice)}</TableCell>
                          <TableCell className="p-2 font-mono font-bold">{fmtAr(l.lineTotal)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>

              {/* المقبوضات والعرابين */}
              <div className="space-y-2">
                <h4 className="font-bold text-foreground text-xs flex items-center gap-1.5">
                  <Banknote className="size-4 text-[var(--sem-warn)]" />
                  <span>سجل العرابين والمقبوضات:</span>
                </h4>
                {pendingRefunds.length > 0 && (
                  <div className="space-y-1.5 rounded-lg border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/30 p-2.5 text-xs">
                    <div className="font-bold text-[var(--sem-warn)]">
                      طلبات رد عربون غير نقدي قائمة ({pendingRefunds.length}):
                    </div>
                    {pendingRefunds.map((pr) => (
                      <div key={pr.receiptId} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span>
                          طلب #{pr.receiptId} · {fmtAr(pr.amount)} د.ع ({pr.paymentMethod === "CARD" ? "بطاقة" : pr.paymentMethod === "TRANSFER" ? "تحويل" : pr.paymentMethod})
                        </span>
                        <span className="font-semibold text-muted-foreground">
                          {pr.status === "PENDING" && pr.approvalStatus === "PENDING_APPROVAL"
                            ? "بانتظار اعتماد المالك"
                            : "مرفوض خارجيا — بانتظار تسوية بديلة او اغلاق من المالك"}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {payments.length === 0 ? (
                  <p className="text-muted-foreground p-3 rounded-lg border border-dashed text-center">
                    لا توجد مقبوضات مسجلة على هذا الطلب.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {payments.map((p) => {
                      const kind = (p as { kind?: string }).kind;
                      const isHeld = kind !== "APPLICATION" && kind !== "REFUND" && p.status === "HELD";
                      const isCashLikeRefund = !p.method || p.method === "CASH" || p.method === "TELECOM";
                      const alreadyRefunded = refundedByParentId.get(Number(p.id)) ?? 0;
                      const pendingNonCashRefund = pendingRefundByCollectionId.get(Number(p.id)) ?? 0;
                      const remainingRefundable = Math.max(0, Number(p.amount ?? 0) - alreadyRefunded - pendingNonCashRefund);
                      const statusLabel =
                        kind === "APPLICATION"
                          ? "مُطبّق عند التثبيت"
                          : kind === "REFUND"
                            ? "رد عربون"
                            : pendingNonCashRefund > 0 && remainingRefundable <= 0
                              ? "طلب رد غير نقدي معلق للمالك"
                              : p.status === "HELD"
                                ? "محتجز (عربون)"
                                : p.status === "APPLIED"
                                  ? "مُطبّق على فاتورة"
                                  : "مردود";
                      return (
                        <div
                          key={p.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 bg-muted/20"
                        >
                          <div className="space-y-0.5">
                            <div className="flex items-center gap-2">
                              <span className="font-bold font-mono text-sm">{fmtAr(p.amount)}</span>
                              {p.method && (
                                <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-2xs font-medium">
                                  {p.method === "CARD" && <CardBrandLogos size="xs" />}
                                  <span>{p.method === "TRANSFER" ? "تحويل" : p.method === "CARD" ? "بطاقة" : p.method === "CASH" ? "نقداً" : p.method === "TELECOM" ? "رصيد اتصالات" : p.method}</span>
                                </span>
                              )}
                              <span className={`rounded px-1.5 py-0.5 text-2xs font-bold ${
                                isHeld ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground"
                              }`}>
                                {statusLabel}
                              </span>
                            </div>
                            <div className="text-2xs text-muted-foreground flex items-center gap-3">
                              {p.receiptId != null && <span>إيصال #{p.receiptId}</span>}
                              {p.referenceNumber && <span>مرجع: {p.referenceNumber}</span>}
                              <span>{fmtDate(p.createdAt)}</span>
                            </div>
                          </div>

                          {isHeld && remainingRefundable > 0 && draft.status === "OPEN" && (
                            <div>
                              {refundPaymentId === p.id ? (
                                <div className="space-y-2 p-2 rounded-lg border bg-background">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <MoneyInput
                                      value={refundAmount}
                                      onChange={setRefundAmount}
                                      className="h-8 w-full sm:w-28 text-xs font-mono"
                                      placeholder="مبلغ الرد"
                                      ariaLabel="مبلغ الرد"
                                    />
                                    <Input
                                      type="text"
                                      aria-label="سبب الرد"
                                      placeholder="سبب الرد (إلزامي)..."
                                      value={refundReason}
                                      onChange={(e) => setRefundReason(e.target.value)}
                                      className="h-8 w-full sm:min-w-44 sm:flex-1 text-xs"
                                    />
                                    {isCashLikeRefund ? (
                                      <>
                                        <AppSelect
                                          aria-label="مصدر رد النقد"
                                          value={refundCashBucket}
                                          onValueChange={(value) => setRefundCashBucket(value as "DRAWER" | "TREASURY")}
                                          className="h-8 w-auto min-w-36 text-xs"
                                        >
                                          <option value="DRAWER">درج الوردية المفتوحة</option>
                                          <option value="TREASURY">الخزينة الإدارية</option>
                                        </AppSelect>
                                        {refundCashBucket === "DRAWER" && openReceptionShifts.length > 0 && (
                                          <AppSelect
                                            aria-label="وردية الاستقبال لصرف العربون"
                                            value={refundShiftId}
                                            onValueChange={setRefundShiftId}
                                            placeholder="اختر وردية استقبال..."
                                            className="h-8 w-auto min-w-44 text-xs"
                                          >
                                            {openReceptionShifts.map((sh) => (
                                              <option key={sh.shiftId} value={String(sh.shiftId)}>
                                                وردية #{sh.shiftId} — {sh.userName}{sh.isMine ? " (ورديتك)" : ""}
                                              </option>
                                            ))}
                                          </AppSelect>
                                        )}
                                      </>
                                    ) : (
                                      <Input
                                        aria-label="رقم المرجع البنكي"
                                        placeholder="رقم المرجع البنكي (اختياري)..."
                                        value={refundReference}
                                        onChange={(e) => setRefundReference(e.target.value)}
                                        className="h-8 w-full sm:w-44 text-xs font-mono"
                                      />
                                    )}
                                    <Button
                                      size="sm"
                                      variant="destructive"
                                      className="h-8 px-2.5 text-xs"
                                      disabled={refundM.isPending}
                                      onClick={() => handleRefundSubmit(p.id, p.method)}
                                    >
                                      تأكيد الرد
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      className="h-8 px-1.5"
                                      onClick={() => setRefundPaymentId(null)}
                                    >
                                      إلغاء
                                    </Button>
                                  </div>
                                  {isCashLikeRefund && refundCashBucket === "TREASURY" && shiftQ.data?.id != null && (
                                    <div className="mt-1.5 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn)]/10 px-2 py-1 text-2xs font-semibold text-foreground">
                                      تنبيه: سيُخصم المبلغ من الخزينة الإدارية — لا تسحب النقد من درج الكاشير.
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  className="h-7 text-xs text-destructive hover:bg-destructive/10 border-destructive/30"
                                  onClick={() => {
                                    setRefundPaymentId(p.id);
                                    setRefundAmount(remainingRefundable.toFixed(2));
                                    setRefundReason("رد عربون بناءً على رغبة العميل وإلغاء الطلب");
                                    const defaultShiftId =
                                      shiftQ.data?.id ??
                                      (openReceptionShifts.length === 1 ? openReceptionShifts[0]!.shiftId : null);
                                    setRefundCashBucket(
                                      openReceptionShifts.length > 0 ? "DRAWER" : "TREASURY",
                                    );
                                    setRefundShiftId(defaultShiftId != null ? String(defaultShiftId) : "");
                                    setRefundReference("");
                                  }}
                                >
                                  رد العربون
                                </Button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* تذييل الإجراءات */}
        {draft && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t px-5 py-3 bg-muted/20">
            <div className="flex flex-wrap items-center gap-2">
              {draft.status === "OPEN" && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="destructive"
                    size="sm"
                    className="gap-1 text-xs"
                    onClick={handleCancel}
                    disabled={
                      cancelM.isPending ||
                      paymentsQ.isLoading ||
                      paymentsQ.isError ||
                      cancelBlockedByDeposit ||
                      cancelBlockedByMoneyLock
                    }
                    title={
                      cancelBlockedByDeposit
                        ? "رد العربون المحتجز أولاً قبل إلغاء المسودة"
                        : cancelBlockedByMoneyLock
                          ? "يلزم مدير لإلغاء مسودة عليها حركات مالية سابقة"
                          : undefined
                    }
                  >
                    <Trash2 className="size-3.5" />
                    إلغاء المسودة
                  </Button>
                  {cancelBlockedByDeposit && (
                    <span className="text-2xs font-semibold text-[var(--sem-warn)]">
                      رد العربون أعلاه أولاً ثم ألغِ المسودة
                    </span>
                  )}
                  {cancelBlockedByMoneyLock && (
                    <span className="text-2xs font-semibold text-muted-foreground">
                      إلغاء هذه المسودة يتطلب صلاحية مدير
                    </span>
                  )}
                </div>
              )}
            </div>

            <div className="flex items-center gap-2">
              {draft.status === "OPEN" && (
                <Button
                  variant="default"
                  size="sm"
                  className="gap-1 text-xs"
                  onClick={() => {
                    const targetBranch = draft.branchId ?? activeBranchId;
                    navigate(`/pos?mode=RECEPTION&draftId=${draft.id}${targetBranch ? `&branchId=${targetBranch}` : ""}`);
                  }}
                >
                  <ExternalLink className="size-3.5" />
                  فتح في الكاشير للتثبيت
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={onClose} className="text-xs">
                إغلاق
              </Button>
            </div>
          </div>
        )}
      </div>
      {managerApprovalAsk && (
        <ManagerApprovalDialog
          title="اعتماد مدير — ردّ عربون"
          description="يتجاوز الرد حدود التنفيذ المباشر لهذا الحساب. أدخل اعتماد مدير مخول للفرع لإعادة المحاولة بنفس الطلب دون تكرار الأثر المالي."
          onCancel={() => setManagerApprovalAsk(null)}
          onApprove={(approval) => {
            const variables = managerApprovalAsk;
            setManagerApprovalAsk(null);
            reservePrintWindow();
            refundM.mutate({ ...variables, managerApproval: approval });
          }}
        />
      )}
    </div>
  );
}

function NoBranchNotice() {
  return (
    <div className="rounded-xl border border-dashed p-8 text-center">
      <p className="text-sm font-bold">لا فرع مُسنَد لحسابك</p>
      <p className="mt-1 text-xs text-muted-foreground">
        هذه الشاشة تعرض طلبات فرعٍ بعينه — راجع المدير لإسناد فرعك، أو افتح الشاشة من محطّة الفرع.
      </p>
    </div>
  );
}
