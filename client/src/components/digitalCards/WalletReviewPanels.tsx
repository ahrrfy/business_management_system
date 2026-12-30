import { LoadingState } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import { DismissWalletVarianceSection } from "@/components/digitalCards/DismissWalletVarianceSection";
import { RowActions } from "@/components/list/RowActions";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { fmtDateTime } from "@/lib/date";
import { useDigitalGiftOperationAccess } from "@/lib/digitalGiftOperationAccess";
import { D, fmtAr } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import type { ColumnDef } from "@tanstack/react-table";
import { CheckCircle2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

export type WalletReconciliationRow =
  RouterOutputs["digitalCards"]["wallets"]["reconciliations"][number];
export type PendingWalletAdjustmentRow =
  RouterOutputs["digitalCards"]["wallets"]["pendingAdjustments"][number];

export function PendingWalletAdjustmentsCard() {
  const digitalAccess = useDigitalGiftOperationAccess();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();

  const pendingAdjustmentsQuery = digitalAccess.query(
    "digitalCards.wallets.pendingAdjustments",
    trpc.digitalCards.wallets.pendingAdjustments.useQuery(undefined, {
      enabled: digitalAccess.can("digitalCards.wallets.pendingAdjustments"),
    }),
  );

  const [rejectingPendingRow, setRejectingPendingRow] =
    useState<PendingWalletAdjustmentRow | null>(null);
  const [tableRejectReason, setTableRejectReason] = useState("");

  function invalidateWalletReview() {
    void utils.digitalCards.wallets.pendingAdjustments.invalidate();
    void utils.digitalCards.wallets.reconciliations.invalidate();
    void utils.digitalCards.wallets.statement.invalidate();
    void utils.digitalCards.wallets.list.invalidate();
  }

  const approvePendingMut =
    trpc.digitalCards.wallets.approveAdjustment.useMutation({
      onSuccess: (res) => {
        invalidateWalletReview();
        notify.ok(
          res.reconciliationClosed
            ? `اعتُمد الطلب #${res.transactionId} وأُغلق فرق المطابقة تلقائياً`
            : `اعتُمد الطلب #${res.transactionId} — الرصيد الجديد ${fmtAr(res.balanceAfter)}`,
        );
      },
      onError: (error) => notify.err(error),
    });

  const rejectPendingMut =
    trpc.digitalCards.wallets.rejectAdjustment.useMutation({
      onSuccess: () => {
        setRejectingPendingRow(null);
        setTableRejectReason("");
        invalidateWalletReview();
        notify.ok("رُفض طلب تصحيح الرصيد وحُفظ السبب");
      },
      onError: (error) => notify.err(error),
    });

  const withdrawPendingMut =
    trpc.digitalCards.wallets.withdrawAdjustment.useMutation({
      onSuccess: () => {
        invalidateWalletReview();
        notify.ok("سُحب طلب التصحيح المعلّق");
      },
      onError: (error) => notify.err(error),
    });

  const pendingAdjustments = pendingAdjustmentsQuery.data ?? [];

  const pendingAdjustmentColumns: ColumnDef<PendingWalletAdjustmentRow, unknown>[] = [
    {
      id: "id",
      header: "#",
      accessorFn: (row) => `#${row.id}`,
      meta: { kind: "code", width: "id" },
      cell: ({ row }) => (
        <span className="font-mono font-bold">#{row.original.id}</span>
      ),
    },
    {
      id: "walletName",
      header: "المحفظة والمزوّد",
      accessorFn: (row) => `${row.walletName} — ${row.providerName}`,
      cell: ({ row }) => (
        <div>
          <p className="font-medium">{row.original.walletName}</p>
          <p className="text-xs text-muted-foreground">
            {row.original.providerName} · {row.original.branchName}
          </p>
        </div>
      ),
    },
    {
      id: "direction",
      header: "الاتجاه",
      accessorFn: (row) =>
        row.direction === "IN" ? "رفع رصيد (زيادة)" : "خفض رصيد (عجز)",
      cell: ({ row }) => (
        <span
          className={
            row.original.direction === "IN"
              ? "font-medium"
              : "font-medium text-destructive"
          }
        >
          {row.original.direction === "IN" ? "رفع رصيد (+)" : "خفض رصيد (−)"}
        </span>
      ),
    },
    {
      id: "amount",
      header: "المبلغ",
      accessorFn: (row) => fmtAr(row.amount),
      meta: { kind: "money" },
      cell: ({ row }) => (
        <span className="font-bold">{fmtAr(row.original.amount)}</span>
      ),
    },
    {
      id: "createdBy",
      header: "الطالب",
      accessorFn: (row) => row.createdByName || `حساب #${row.createdBy}`,
      meta: { width: "actor", wrap: true },
      cell: ({ row }) => (
        <div>
          <p className="font-medium">
            {row.original.createdByName || `حساب #${row.original.createdBy}`}
          </p>
          <p className="text-xs text-muted-foreground" dir="ltr">
            {fmtDateTime(row.original.createdAt)}
          </p>
        </div>
      ),
    },
    {
      id: "notes",
      header: "السبب",
      accessorFn: (row) => row.notes || "—",
      meta: { width: "wide", wrap: true },
      cell: ({ row }) => (
        <span className="text-muted-foreground">{row.original.notes || "—"}</span>
      ),
    },
    {
      id: "actions",
      header: "الإجراء",
      enableSorting: false,
      meta: { kind: "actions" },
      cell: ({ row }) => {
        const r = row.original;
        const isMaker = Number(r.createdBy) === Number(me.data?.id);
        const selfBlocked = !me.data?.isOwner && isMaker;
        return (
          <RowActions
            mode="inline"
            actions={[
              {
                key: "approve-adj",
                kind: "approve",
                label: me.data?.isOwner
                  ? "اعتماد وتصحيح الرصيد فوراً"
                  : "اعتماد",
                hidden: !digitalAccess.can("digitalCards.wallets.approveAdjustment"),
                disabled: approvePendingMut.isPending || selfBlocked,
                disabledReason: selfBlocked
                  ? "طلبك يحتاج مديراً آخر؛ مالك النظام مستثنى"
                  : "جارٍ الاعتماد",
                onSelect: () =>
                  approvePendingMut.mutate({ transactionId: Number(r.id) }),
              },
              ...(isMaker
                ? [
                    {
                      key: "withdraw-adj",
                      kind: "reverse" as const,
                      label: "سحب طلبي",
                      disabled: withdrawPendingMut.isPending,
                      onSelect: () =>
                        withdrawPendingMut.mutate({
                          transactionId: Number(r.id),
                        }),
                    },
                  ]
                : []),
              {
                key: "reject-adj",
                kind: "reverse",
                label: "رفض",
                variant: "destructive",
                hidden: !digitalAccess.can("digitalCards.wallets.rejectAdjustment"),
                disabled: rejectPendingMut.isPending,
                onSelect: () => {
                  setRejectingPendingRow(r);
                  setTableRejectReason("");
                },
              },
            ]}
          />
        );
      },
    },
  ];

  return (
    <Card>
      <CardHeader className="text-sm font-medium">
        طلبات تصحيح أرصدة المحافظ المعلقة ({pendingAdjustments.length})
      </CardHeader>
      <CardContent className="space-y-3 p-0">
        {rejectingPendingRow && (
          <div className="mx-4 mt-3 flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
            <span className="font-medium">
              سبب رفض الطلب #{rejectingPendingRow.id} (
              {rejectingPendingRow.walletName}):
            </span>
            <Input
              aria-label="سبب رفض طلب التصحيح من الجدول"
              value={tableRejectReason}
              onChange={(e) => setTableRejectReason(e.target.value)}
              placeholder="اكتب سبب الرفض (3 محارف فأكثر)…"
              className="h-8 min-w-56 flex-1"
            />
            <Button
              size="sm"
              variant="destructive"
              disabled={rejectPendingMut.isPending}
              onClick={() => {
                if (tableRejectReason.trim().length < 3)
                  return notify.err("اكتب سبب رفض طلب التصحيح");
                rejectPendingMut.mutate({
                  transactionId: Number(rejectingPendingRow.id),
                  reason: tableRejectReason.trim(),
                });
              }}
            >
              تأكيد الرفض
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setRejectingPendingRow(null)}
            >
              تراجع
            </Button>
          </div>
        )}
        <DataTable<PendingWalletAdjustmentRow>
          embedded
          searchable={false}
          pageSize={Infinity}
          maxHeightClass="max-h-[calc(100dvh-15rem)]"
          data={pendingAdjustments}
          columns={pendingAdjustmentColumns}
          loading={pendingAdjustmentsQuery.isLoading}
          errorState={{
            isError: pendingAdjustmentsQuery.isError,
            message: pendingAdjustmentsQuery.error?.message,
            onRetry: () => void pendingAdjustmentsQuery.refetch(),
          }}
          emptyText="لا توجد طلبات تصحيح رصيد معلّقة حالياً."
        />
      </CardContent>
    </Card>
  );
}

export function ResolveVarianceDialog({
  reconciliation,
  onClose,
}: {
  reconciliation: WalletReconciliationRow | null;
  onClose: () => void;
}) {
  const digitalAccess = useDigitalGiftOperationAccess();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const [reason, setReason] = useState("");
  const [rejectReason, setRejectReason] = useState("");
  const pendingQuery = digitalAccess.query(
    "digitalCards.wallets.pendingAdjustments",
    trpc.digitalCards.wallets.pendingAdjustments.useQuery(
      { walletId: reconciliation?.walletId ?? 0 },
      {
        enabled:
          digitalAccess.can("digitalCards.wallets.pendingAdjustments") &&
          reconciliation != null,
      },
    ),
  );
  const statement = digitalAccess.query(
    "digitalCards.wallets.statement",
    trpc.digitalCards.wallets.statement.useQuery(
      { walletId: reconciliation?.walletId ?? 0 },
      {
        enabled:
          digitalAccess.can("digitalCards.wallets.statement") &&
          reconciliation != null,
      },
    ),
  );

  useEffect(() => {
    setReason("");
    setRejectReason("");
  }, [reconciliation?.id]);

  const isOwner = me.data?.isOwner === true;

  const pendingList = useMemo(() => {
    if (pendingQuery.data) return pendingQuery.data;
    return (statement.data ?? []).filter(
      (transaction) =>
        transaction.type === "ADJUSTMENT" &&
        transaction.status === "PENDING_APPROVAL",
    );
  }, [pendingQuery.data, statement.data]);

  const matchingPending = useMemo(() => {
    if (!reconciliation) return null;
    const variance = D(reconciliation.variance);
    const direction = variance.gt(0) ? "IN" : "OUT";
    return (
      pendingList.find(
        (row) => row.direction === direction && D(row.amount).eq(variance.abs()),
      ) ?? null
    );
  }, [reconciliation, pendingList]);

  const stalePendingList = useMemo(
    () => pendingList.filter((row) => row.id !== matchingPending?.id),
    [pendingList, matchingPending?.id],
  );

  const active = useMemo(() => {
    if (!reconciliation) return undefined;
    const variance = D(reconciliation.variance);
    const direction = variance.gt(0) ? "IN" : "OUT";
    return (statement.data ?? []).find(
      (transaction) =>
        transaction.type === "ADJUSTMENT" &&
        transaction.status === "ACTIVE" &&
        !/\[RECONCILIATION:\d+\]/.test(transaction.notes ?? "") &&
        transaction.direction === direction &&
        D(transaction.amount).eq(variance.abs()),
    );
  }, [reconciliation, statement.data]);

  const pending = matchingPending;
  const isMakerPending =
    pending != null && Number(pending.createdBy) === Number(me.data?.id);
  const ownPendingBlocked = isMakerPending && !isOwner;

  function invalidate() {
    void utils.digitalCards.wallets.statement.invalidate();
    void utils.digitalCards.wallets.reconciliations.invalidate();
    void utils.digitalCards.wallets.pendingAdjustments.invalidate();
    void utils.digitalCards.wallets.list.invalidate();
  }

  const requestMut = trpc.digitalCards.wallets.requestAdjustment.useMutation({
    onSuccess: (res) => {
      invalidate();
      if (res?.autoApproved) {
        notify.ok(
          "اعتُمد التصحيح وأُغلق الفرق فوراً",
          "تحدّث رصيد المحفظة وأُغلقت المطابقة المفتوحة في خطوة ذرية واحدة.",
        );
        onClose();
      } else {
        notify.ok(
          "أُرسل طلب تصحيح الرصيد",
          "لا يتغير الرصيد حتى يعتمد مدير آخر الطلب.",
        );
      }
    },
    onError: (error) => notify.err(error),
  });
  const resolveMut = trpc.digitalCards.wallets.resolveVariance.useMutation({
    onSuccess: () => {
      invalidate();
      notify.ok("أُغلقت المعالجة", "الرصيد المصحح مطابق لتقرير جهاز المزوّد.");
      onClose();
    },
    onError: (error) => notify.err(error),
  });
  const approveResolveMut =
    trpc.digitalCards.wallets.approveAndResolveVariance.useMutation({
      onSuccess: () => {
        invalidate();
        notify.ok(
          "اعتمد التصحيح وأُغلق الفرق",
          "تم تحديث الرصيد وإغلاق الاختلاف في عملية واحدة.",
        );
        onClose();
      },
      onError: (error) => notify.err(error),
    });
  const approveOnlyMut = trpc.digitalCards.wallets.approveAdjustment.useMutation({
    onSuccess: (res) => {
      invalidate();
      if (res.reconciliationClosed) {
        notify.ok("اعتُمد التصحيح وأُغلق الفرق تلقائياً");
        onClose();
      } else {
        notify.ok(
          "اعتُمد الطلب المعلّق — يمكنك الآن استكمال معالجة الفرق المتبقي",
        );
      }
    },
    onError: (error) => notify.err(error),
  });
  const rejectMut = trpc.digitalCards.wallets.rejectAdjustment.useMutation({
    onSuccess: () => {
      setRejectReason("");
      invalidate();
      notify.ok(
        "رُفض طلب التصحيح وحُفظ السبب",
        "لم يتغير الرصيد ويمكن إنشاء طلب صحيح جديد.",
      );
    },
    onError: (error) => notify.err(error),
  });
  const withdrawMut = trpc.digitalCards.wallets.withdrawAdjustment.useMutation({
    onSuccess: () => {
      invalidate();
      notify.ok("سُحب طلبك المعلّق", "يمكنك الآن إرسال طلب التصحيح الصحيح.");
    },
    onError: (error) => notify.err(error),
  });

  function requestCorrection() {
    if (!reconciliation) return;
    if (reason.trim().length < 3)
      return notify.err("اكتب سبب اختلاف الرصيد بعد مراجعة تقرير الجهاز");
    const variance = D(reconciliation.variance);
    requestMut.mutate({
      walletId: Number(reconciliation.walletId),
      amount: variance.abs().toFixed(2),
      direction: variance.gt(0) ? "IN" : "OUT",
      reason: `تصحيح فرق رصيد ${reconciliation.businessDate}: ${reason.trim()}`,
      clientRequestId: crypto.randomUUID(),
      reconciliationId: Number(reconciliation.id),
      supersedePending: stalePendingList.length > 0,
    });
  }

  return (
    <Dialog
      open={reconciliation != null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            معالجة اختلاف الرصيد — {reconciliation?.walletName}
          </DialogTitle>
          <DialogDescription>
            النظام يجهز مبلغ واتجاه التصحيح تلقائياً. مدير يطلب التصحيح ومدير آخر
            يعتمده؛ مالك النظام مستثنى بصفته المرجع النهائي.
          </DialogDescription>
        </DialogHeader>
        {reconciliation && (
          <div className="space-y-4">
            <div className="grid gap-3 rounded-lg border bg-muted/30 p-3 text-sm sm:grid-cols-3">
              <div>
                <span className="text-muted-foreground">في النظام</span>
                <p className="font-bold tabular-nums">
                  {fmtAr(reconciliation.expectedBalance)}
                </p>
              </div>
              <div>
                <span className="text-muted-foreground">في جهاز المزوّد</span>
                <p className="font-bold tabular-nums">
                  {fmtAr(reconciliation.actualBalance)}
                </p>
              </div>
              <div>
                <span className="text-muted-foreground">التصحيح المطلوب</span>
                <p className="font-bold tabular-nums text-destructive">
                  {D(reconciliation.variance).gt(0) ? "+" : "−"}
                  {fmtAr(D(reconciliation.variance).abs().toFixed(2))}
                </p>
              </div>
            </div>

            {(statement.isLoading || pendingQuery.isLoading) && <LoadingState />}
            {!statement.isLoading && !pendingQuery.isLoading && !pending && !active && (
              <>
                {stalePendingList.length > 0 && (
                  <div className="space-y-1.5 rounded-lg border border-primary/30 bg-primary/5 p-3 text-xs">
                    <p className="font-semibold text-foreground">
                      {stalePendingList.length === 1
                        ? `يوجد طلب تصحيح قديم معلّق لا يطابق جرد اليوم (#${stalePendingList[0].id})`
                        : `توجد ${stalePendingList.length} طلبات تصحيح قديمة معلّقة لا تطابق جرد اليوم (${stalePendingList.map((p) => `#${p.id}: ${p.direction === "IN" ? "+" : "−"}${fmtAr(p.amount)}`).join(" · ")})`}
                    </p>
                    <p className="text-muted-foreground">
                      عند الضغط على «{isOwner ? "اعتماد وتصحيح الرصيد فوراً" : "إرسال طلب تصحيح"}» ستُلغى الطلبات القديمة المعلّقة تلقائياً دون أثر مالي ويُسجَّل تصحيح مطابقة اليوم بخطوة واحدة.
                    </p>
                  </div>
                )}
                <div className="space-y-2">
                  <label
                    className="text-sm font-medium"
                    htmlFor="variance-reason"
                  >
                    سبب الاختلاف بعد مراجعة تقرير الجهاز
                  </label>
                  <Textarea
                    id="variance-reason"
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    rows={3}
                    placeholder="مثال: حركة شحن ظهرت في جهاز المزوّد ولم تكن مسجلة في النظام…"
                  />
                  <Button
                    size="sm"
                    disabled={
                      !digitalAccess.can("digitalCards.wallets.requestAdjustment") ||
                      requestMut.isPending
                    }
                    onClick={requestCorrection}
                  >
                    {requestMut.isPending
                      ? ACTION_LABELS.sending
                      : isOwner
                        ? "اعتماد وتصحيح الرصيد فوراً"
                        : "إرسال طلب تصحيح"}
                  </Button>
                  <p className="text-xs text-muted-foreground">
                    {isOwner
                      ? "بصفتك مالك النظام سيُعتمد التصحيح ويُحدَّث رصيد المحفظة ويُغلق فرق المطابقة فوراً بخطوة واحدة."
                      : "إرسال الطلب لا يغير الرصيد حتى يعتمده مدير آخر."}
                  </p>
                </div>
                <DismissWalletVarianceSection
                  reconciliationId={Number(reconciliation.id)}
                  businessDate={String(reconciliation.businessDate)}
                  countedBy={reconciliation.countedBy}
                  currentUserId={me.data?.id}
                  isOwner={isOwner}
                  hasPendingAdjustment={pendingList.length > 0}
                  pendingCount={pendingList.length}
                  onDone={() => {
                    invalidate();
                    onClose();
                  }}
                />
              </>
            )}

            {pending && (
              <div className="space-y-3 rounded-lg border border-primary/30 bg-primary/5 p-4 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-semibold">
                    طلب تصحيح معلّق مطابق (#{pending.id}) بمبلغ {fmtAr(pending.amount)}
                  </p>
                  <span className="text-xs text-muted-foreground" dir="ltr">
                    {fmtDateTime(pending.createdAt)}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  طلبه {pending.createdByName || `حساب #${pending.createdBy}`}
                  {pending.notes ? ` — ${pending.notes}` : ""}
                </p>
                {ownPendingBlocked ? (
                  <div className="space-y-2">
                    <p className="font-medium">
                      ينتظر اعتماد مدير آخر؛ لا يمكنك اعتماد طلبك بنفسك، لكن يمكنك
                      سحبه إذا تغيّر المبلغ.
                    </p>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={withdrawMut.isPending}
                      onClick={() =>
                        withdrawMut.mutate({ transactionId: Number(pending.id) })
                      }
                    >
                      {withdrawMut.isPending ? "جارٍ السحب…" : "سحب طلبي"}
                    </Button>
                  </div>
                ) : (
                  <>
                    <Textarea
                      aria-label="سبب رفض طلب التصحيح"
                      value={rejectReason}
                      onChange={(event) => setRejectReason(event.target.value)}
                      rows={2}
                      placeholder="سبب الرفض عند الحاجة (يُحفظ في سجل الحركة)…"
                    />
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        disabled={
                          !digitalAccess.can(
                            "digitalCards.wallets.approveAndResolveVariance",
                          ) ||
                          approveResolveMut.isPending ||
                          rejectMut.isPending ||
                          withdrawMut.isPending
                        }
                        onClick={() =>
                          approveResolveMut.mutate({
                            reconciliationId: Number(reconciliation.id),
                            adjustmentTransactionId: Number(pending.id),
                          })
                        }
                      >
                        {isOwner
                          ? "اعتماد وتصحيح الرصيد فوراً"
                          : "اعتماد التصحيح وإغلاق الفرق"}
                      </Button>
                      {isMakerPending && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={
                            withdrawMut.isPending ||
                            approveResolveMut.isPending ||
                            rejectMut.isPending
                          }
                          onClick={() =>
                            withdrawMut.mutate({
                              transactionId: Number(pending.id),
                            })
                          }
                        >
                          سحب طلبي
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={
                          !digitalAccess.can(
                            "digitalCards.wallets.rejectAdjustment",
                          ) ||
                          approveResolveMut.isPending ||
                          approveOnlyMut.isPending ||
                          rejectMut.isPending ||
                          withdrawMut.isPending
                        }
                        onClick={() => {
                          if (rejectReason.trim().length < 3)
                            return notify.err("اكتب سبب رفض طلب التصحيح");
                          rejectMut.mutate({
                            transactionId: Number(pending.id),
                            reason: rejectReason.trim(),
                          });
                        }}
                      >
                        رفض الطلب #{pending.id}
                      </Button>
                    </div>
                  </>
                )}
                <DismissWalletVarianceSection
                  reconciliationId={Number(reconciliation.id)}
                  businessDate={String(reconciliation.businessDate)}
                  countedBy={reconciliation.countedBy}
                  currentUserId={me.data?.id}
                  isOwner={isOwner}
                  hasPendingAdjustment
                  pendingCount={pendingList.length}
                  onDone={() => {
                    invalidate();
                    onClose();
                  }}
                />
              </div>
            )}

            {active && (
              <div className="space-y-3 rounded-lg border border-primary/30 bg-primary/5 p-4 text-sm">
                <p className="flex items-center gap-2 font-semibold">
                  <CheckCircle2 className="size-4" /> تم اعتماد تصحيح الرصيد
                </p>
                <p>
                  تحقق النظام من تطابق المبلغ والاتجاه والمحفظة. أغلق المعالجة
                  لربط التصحيح بهذا التقرير.
                </p>
                <Button
                  size="sm"
                  disabled={
                    !digitalAccess.can("digitalCards.wallets.resolveVariance") ||
                    resolveMut.isPending
                  }
                  onClick={() =>
                    resolveMut.mutate({
                      reconciliationId: Number(reconciliation.id),
                      adjustmentTransactionId: Number(active.id),
                    })
                  }
                >
                  إغلاق المعالجة
                </Button>
              </div>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            إغلاق
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
