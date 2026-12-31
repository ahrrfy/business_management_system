import { useDigitalGiftOperationAccess } from "@/lib/digitalGiftOperationAccess";
// حوارات عمليات المحفظة (ش٩): إيداع/سحب، طلب تعديل، كشف حساب، مطابقة يومية.
// مفصولةٌ عن شاشة المحافظ كي تبقى الأخيرة قائمةً بسيطة.
import { MoneyInput } from "@/components/form/MoneyInput";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { RowActions } from "@/components/list/RowActions";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/AppSelect";
import { fmtDateTime, toDate, type DateInput } from "@/lib/date";
import { D, fmtAr } from "@/lib/money";
import { notify } from "@/lib/notify";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { printDoc } from "@/lib/printing/print";
import { Printer } from "lucide-react";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import { inboundPaymentRejectionMessage, isInboundPaymentMethodEnabled } from "@shared/inboundPaymentPolicy";
import { useEffect, useMemo, useState } from "react";

export type WalletRow = RouterOutputs["digitalCards"]["wallets"]["list"][number];
/** صفُّ كشف حساب المحفظة — مشتقٌّ من عقد `digitalCards.wallets.statement`. */
type WalletTxRow = RouterOutputs["digitalCards"]["wallets"]["statement"][number];

/** مبلغ الحركة موقَّعاً باتّجاهها — أساسُ فرزٍ رقميّ صادق بدل نصّ «+1,234». */
const signedAmount = (r: WalletTxRow) => (r.direction === "IN" ? D(r.amount) : D(r.amount).neg());
/** الطلب المعلّق بلا رصيدٍ بعده — يُرتَّب أدنى الجميع بدل أن يُقرأ صفراً. */
const balanceOrder = (r: WalletTxRow) => (r.status === "PENDING_APPROVAL" ? D(-Infinity) : D(r.balanceAfter ?? 0));
const cmpTime = (a: DateInput, b: DateInput) => {
  const ta = toDate(a)?.getTime() ?? -Infinity;
  const tb = toDate(b)?.getTime() ?? -Infinity;
  return ta === tb ? 0 : ta < tb ? -1 : 1;
};

function todayBaghdadYmd(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Baghdad",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

const TX_TYPE: Record<string, string> = {
  OPENING: "رصيد افتتاحي",
  DEPOSIT: "إيداع / شحن",
  WITHDRAWAL: "سحب",
  ADJUSTMENT: "تعديل",
  SALE_CONSUMPTION: "استهلاك بيع",
  SALE_REVERSAL: "عكس بيع",
  WRITEOFF: "كرت صدر دون إكمال البيع",
  GIFT_CONSUMPTION: "صرف هدية",
  GIFT_REVERSAL: "عكس هدية",
  EXPENSE_CONSUMPTION: "صرف نثرية تشغيلية",
  EXPENSE_REVERSAL: "عكس نثرية تشغيلية",
};
const TX_STATUS: Record<string, string> = {
  ACTIVE: "معتمدة",
  PENDING_APPROVAL: "بانتظار الاعتماد",
  REVERSED: "مرفوضة / مسحوبة",
};

type DepositRail = "CREDIT" | "TREASURY" | "DRAWER" | "TRANSFER";

/** إيداع (بـ 4 قنوات تمويل: آجل على ذمّة المزوّد، خزينة، درج وردية، تحويل) أو سحب. */
export function WalletMoveDialog({
  wallet, mode, onClose,
}: { wallet: WalletRow | null; mode: "deposit" | "withdraw"; onClose: () => void }) {
  const digitalAccess = useDigitalGiftOperationAccess();
  const utils = trpc.useUtils();
  const [amount, setAmount] = useState("");
  const [depositRail, setDepositRail] = useState<DepositRail>("CREDIT");
  const [withdrawMethod, setWithdrawMethod] = useState<"CASH" | "TRANSFER">("CASH");
  const [notes, setNotes] = useState("");
  const [reference, setReference] = useState("");

  useEffect(() => {
    setAmount("");
    setNotes("");
    setReference("");
    setDepositRail("CREDIT");
    setWithdrawMethod("CASH");
  }, [mode, wallet?.id]);

  function done(msg: string) {
    void utils.digitalCards.wallets.list.invalidate();
    void utils.digitalCards.wallets.statement.invalidate();
    void utils.digitalCards.wallets.lowBalance.invalidate();
    void utils.digitalCards.providers.list.invalidate();
    void utils.digitalCards.dashboard.postpaidDues.invalidate();
    setAmount(""); setNotes(""); setReference("");
    notify.ok(msg);
    onClose();
  }
  const dep = trpc.digitalCards.wallets.deposit.useMutation({
    onSuccess: (r) => done(
      r.pendingApproval
        ? "رُفع طلب إيداع نقدي من الخزينة — ينفّذه المالك/المعتمد من سندات الصرف"
        : r.fundingRail === "CREDIT"
          ? `شُحن الرصيد بالآجل على ذمّة المزوّد — رصيد المحفظة الآن ${fmtAr(r.balanceAfter)}`
          : r.fundingRail === "DRAWER"
            ? `شُحن الرصيد من درج الوردية المفتوحة — رصيد المحفظة الآن ${fmtAr(r.balanceAfter)}`
            : `أُودع المبلغ — الرصيد ${fmtAr(r.balanceAfter)}`,
    ),
    onError: (e) => notify.err(e),
  });
  const wdr = trpc.digitalCards.wallets.withdraw.useMutation({
    onSuccess: (r) => done(`سُحب المبلغ — الرصيد ${fmtAr(r.balanceAfter)}`),
    onError: (e) => notify.err(e),
  });

  function submit() {
    if (!digitalAccess.can(`digitalCards.wallets.${isDep ? "deposit" : "withdraw"}`)) return;
    if (!wallet) return;
    if (!amount || Number(amount) <= 0) return notify.err("أدخِل مبلغاً أكبر من صفر");
    if (isDep) {
      if (depositRail === "TRANSFER") {
        if (!isInboundPaymentMethodEnabled("TRANSFER")) {
          return notify.err(inboundPaymentRejectionMessage("TRANSFER"));
        }
        if (!reference.trim()) return notify.err("مرجع الحوالة مطلوب للتحويل البنكي.");
      }
      dep.mutate({
        walletId: wallet.id,
        amount,
        fundingSource: depositRail,
        paymentMethod:
          depositRail === "CREDIT"
            ? "CREDIT"
            : depositRail === "TRANSFER"
              ? "TRANSFER"
              : "CASH",
        cashBucket:
          depositRail === "DRAWER"
            ? "DRAWER"
            : depositRail === "TREASURY"
              ? "TREASURY"
              : undefined,
        ...(reference.trim() ? { referenceNumber: reference.trim() } : {}),
        clientRequestId: crypto.randomUUID(),
        notes: notes.trim() || null,
      });
      return;
    }

    if (!isInboundPaymentMethodEnabled(withdrawMethod)) {
      return notify.err(inboundPaymentRejectionMessage(withdrawMethod));
    }
    if (withdrawMethod !== "CASH" && !reference.trim()) {
      return notify.err("مرجع الحوالة مطلوب للتحويل البنكي.");
    }
    wdr.mutate({
      walletId: wallet.id,
      amount,
      paymentMethod: withdrawMethod,
      ...(withdrawMethod === "CASH" ? {} : { referenceNumber: reference.trim() }),
      clientRequestId: crypto.randomUUID(),
      notes: notes.trim() || null,
    });
  }

  const busy = dep.isPending || wdr.isPending;
  const isDep = mode === "deposit";

  return (
    <Dialog open={wallet != null} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{isDep ? "شحن / إيداع رصيد" : "سحب رصيد"} — {wallet?.name}</DialogTitle>
          <DialogDescription>
            {isDep
              ? "شحن رصيد جهاز المزوّد بالآجل على ذمّة المزوّد أو من الخزينة أو درج الوردية أو التحويل."
              : "إعادة رصيد من جهاز المزوّد إلى الخزينة ضمن الرصيد غير المحجوز."}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="rounded-md bg-muted p-3 text-sm">
            الرصيد الحالي:{" "}
            <span className="font-bold tabular-nums">
              {wallet?.currentBalance == null ? "مخفي" : fmtAr(wallet.currentBalance)}
            </span>
            {" · "}المحجوز:{" "}
            <span className="tabular-nums">
              {wallet?.reservedBalance == null ? "مخفي" : fmtAr(wallet.reservedBalance)}
            </span>
          </div>
          <div className="space-y-1">
            <label className="text-sm font-medium">المبلغ</label>
            <MoneyInput value={amount} onChange={setAmount} ariaLabel="المبلغ" />
          </div>
          <div className="space-y-1">
            <label className="text-sm font-medium" htmlFor="wm-method">{isDep ? "طريقة الشحن والتمويل" : "وسيلة السحب"}</label>
            {isDep ? (
              <AppSelect
                id="wm-method"
                value={depositRail}
                onValueChange={(next) => {
                  setDepositRail(next as DepositRail);
                  setReference("");
                }}
              >
                <option value="CREDIT">آجل على ذمّة المزوّد (يسجّل مستحقاً للمزوّد في كشف حسابه)</option>
                <option value="DRAWER">نقداً من درج الوردية المفتوحة</option>
                <option value="TREASURY">نقداً من الخزينة</option>
                <option value="TRANSFER">تحويل بنكي / بطاقة</option>
              </AppSelect>
            ) : (
              <AppSelect
                id="wm-method"
                value={withdrawMethod}
                onValueChange={(next) => {
                  setWithdrawMethod(next as "CASH" | "TRANSFER");
                  setReference("");
                }}
              >
                <option value="CASH">نقداً إلى الخزينة</option>
                <option value="TRANSFER">تحويل بنكي</option>
              </AppSelect>
            )}
          </div>
          {((isDep && (depositRail === "TRANSFER" || depositRail === "CREDIT")) ||
            (!isDep && withdrawMethod !== "CASH")) && (
            <div className="space-y-1">
              <label className="text-sm font-medium" htmlFor="wm-reference">
                {isDep && depositRail === "CREDIT" ? "مرجع شحن المزوّد (اختياري)" : "مرجع الحوالة"}{" "}
                {!(isDep && depositRail === "CREDIT") && <span className="text-destructive">*</span>}
              </label>
              <Input
                id="wm-reference"
                dir="ltr"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                maxLength={100}
                placeholder={
                  isDep && depositRail === "CREDIT"
                    ? "رقم إيصال أو حركة الشحن من المزوّد"
                    : "رقم الحوالة كما في كشف البنك"
                }
              />
            </div>
          )}
          <div className="space-y-1">
            <label htmlFor="wo-move-notes" className="text-sm font-medium">ملاحظات (اختياري)</label>
            <Input id="wo-move-notes" aria-label="ملاحظات الإيداع أو السحب" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="ملاحظات إضافية…" dir="auto" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>إلغاء</Button>
          <Button size="sm" onClick={submit} disabled={!digitalAccess.can(`digitalCards.wallets.${isDep ? "deposit" : "withdraw"}`) || busy}>{busy ? "جارٍ التنفيذ…" : isDep ? "تنفيذ الشحن" : "سحب"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** طلب تعديل رصيد — لا يمسّ الرصيد؛ يعتمده مديرٌ آخر. */
export function WalletAdjustDialog({ wallet, onClose }: { wallet: WalletRow | null; onClose: () => void }) {
  const digitalAccess = useDigitalGiftOperationAccess();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const isOwner = me.data?.isOwner === true;
  const [amount, setAmount] = useState("");
  const [direction, setDirection] = useState<"IN" | "OUT">("OUT");
  const [reason, setReason] = useState("");
  const pendingQ = digitalAccess.query(
    "digitalCards.wallets.pendingAdjustments",
    trpc.digitalCards.wallets.pendingAdjustments.useQuery(
      { walletId: wallet?.id ?? 0 },
      { enabled: digitalAccess.can("digitalCards.wallets.pendingAdjustments") && wallet != null },
    ),
  );
  const existingPending = pendingQ.data ?? [];

  useEffect(() => {
    setAmount("");
    setDirection("OUT");
    setReason("");
  }, [wallet?.id]);

  const req = trpc.digitalCards.wallets.requestAdjustment.useMutation({
    onSuccess: (res) => {
      void utils.digitalCards.wallets.statement.invalidate();
      void utils.digitalCards.wallets.list.invalidate();
      void utils.digitalCards.wallets.pendingAdjustments.invalidate();
      void utils.digitalCards.wallets.reconciliations.invalidate();
      setAmount(""); setReason("");
      if (res?.autoApproved) {
        notify.ok(
          res.reconciliationClosed
            ? "اعتُمد تصحيح الرصيد وأُغلق فرق المطابقة فوراً"
            : "تم اعتماد وتصحيح رصيد المحفظة فوراً",
          "تحدّث الرصيد مباشرةً بصلاحية المالك.",
        );
      } else {
        notify.ok("سُجّل طلب التعديل", "لن يتغيّر الرصيد قبل اعتماد مديرٍ آخر.");
      }
      onClose();
    },
    onError: (e) => notify.err(e),
  });

  return (
    <Dialog open={wallet != null} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>طلب تعديل رصيد — {wallet?.name}</DialogTitle>
          <DialogDescription>
            لا يتغيّر الرصيد إلا بعد مراجعة واعتماد مدير آخر (أو المالك مباشرةً).
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {existingPending.length > 0 && (
            <div className="rounded-md border border-primary/30 bg-primary/5 p-2.5 text-xs">
              <p className="font-semibold">
                {existingPending.length === 1
                  ? `يوجد طلب تعديل معلّق سابق (#${existingPending[0].id})`
                  : `توجد ${existingPending.length} طلبات تعديل معلّقة سابقة (${existingPending.map((p) => `#${p.id}`).join("، ")})`}
              </p>
              <p className="mt-0.5 text-muted-foreground">
                عند الإرسال ستُلغى الطلبات المعلّقة القديمة تلقائياً دون أثر مالي وتُستبدل بهذا التصحيح.
              </p>
            </div>
          )}
          <div className="space-y-1">
            <label className="text-sm font-medium" htmlFor="wa-dir">اتجاه التعديل</label>
            <AppSelect id="wa-dir" value={direction} onValueChange={(next) => setDirection(next as "IN" | "OUT")}>
              <option value="OUT">خفض الرصيد (عجز)</option>
              <option value="IN">رفع الرصيد (زيادة)</option>
            </AppSelect>
          </div>
          <div className="space-y-1">
            <label className="text-sm font-medium">المبلغ</label>
            <MoneyInput value={amount} onChange={setAmount} ariaLabel="مبلغ التعديل" />
          </div>
          <div className="space-y-1">
            <label htmlFor="wa-reason" className="text-sm font-medium">السبب (إلزامي)</label>
            <Input id="wa-reason" aria-label="سبب تعديل الرصيد" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="فرق مطابقة، خطأ إدخال…" dir="auto" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>إلغاء</Button>
          <Button
            size="sm"
            disabled={!digitalAccess.can("digitalCards.wallets.requestAdjustment") || (req.isPending)}
            onClick={() => {
              if (!wallet) return;
              if (!amount || Number(amount) <= 0) return notify.err("أدخِل مبلغاً أكبر من صفر");
              if (reason.trim().length < 3) return notify.err("اكتب سبباً واضحاً للتعديل");
              req.mutate({
                walletId: wallet.id,
                amount,
                direction,
                reason: reason.trim(),
                clientRequestId: crypto.randomUUID(),
                supersedePending: existingPending.length > 0,
              });
            }}
          >
            {req.isPending ? ACTION_LABELS.sending : isOwner ? "اعتماد وتصحيح الرصيد فوراً" : "إرسال للاعتماد"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** المطابقة اليومية: تسجّل الفعليّ وتحسب الفرق — ولا تعدّل الرصيد. */
export function WalletReconcileDialog({ wallet, onClose }: { wallet: WalletRow | null; onClose: () => void }) {
  const digitalAccess = useDigitalGiftOperationAccess();
  const utils = trpc.useUtils();
  const [actual, setActual] = useState("");
  const [date, setDate] = useState(() => todayBaghdadYmd());
  const [notes, setNotes] = useState("");

  useEffect(() => {
    setActual("");
    setDate(todayBaghdadYmd());
    setNotes("");
  }, [wallet?.id]);

  const rec = trpc.digitalCards.wallets.reconcile.useMutation({
    onSuccess: (r) => {
      void utils.digitalCards.wallets.reconciliations.invalidate();
      void utils.digitalCards.wallets.list.invalidate();
      setActual(""); setNotes("");
      if (r.status === "MATCHED") notify.ok("مطابقة تامّة — لا فرق");
      else notify.warn(`فرقٌ مفتوح ${fmtAr(r.variance)}`, "الرصيد لم يُعدَّل. عالِج الفرق من شاشة «عمليات تحتاج معالجة».");
      onClose();
    },
    onError: (e) => notify.err(e),
  });

  return (
    <Dialog open={wallet != null} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>مطابقة يومية — {wallet?.name}</DialogTitle>
          <DialogDescription>
            أدخِل الرصيد الفعلي الظاهر على جهاز المزوّد لتسجيل الفرق دون تعديل رصيد النظام.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="rounded-md bg-muted p-3 text-sm">
            رصيد النظام المتوقَّع:{" "}
            <span className="font-bold tabular-nums">
              {wallet?.currentBalance == null ? "مخفي" : fmtAr(wallet.currentBalance)}
            </span>
          </div>
          <div className="space-y-1">
            <label className="text-sm font-medium" htmlFor="wr-date">تاريخ يوم العمل</label>
            <Input id="wr-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} dir="ltr" />
          </div>
          <div className="space-y-1">
            <label className="text-sm font-medium">الرصيد الفعليّ على الجهاز</label>
            <MoneyInput value={actual} onChange={setActual} ariaLabel="الرصيد الفعليّ" />
          </div>
          <div className="space-y-1">
            <label htmlFor="wr-notes" className="text-sm font-medium">ملاحظات (اختياري)</label>
            <Input id="wr-notes" aria-label="ملاحظات المطابقة اليومية" value={notes} onChange={(e) => setNotes(e.target.value)} dir="auto" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>إلغاء</Button>
          <Button
            size="sm"
            disabled={!digitalAccess.can("digitalCards.wallets.reconcile") || (rec.isPending)}
            onClick={() => {
              if (!wallet) return;
              if (actual === "") return notify.err("أدخِل الرصيد الفعليّ");
              rec.mutate({ walletId: wallet.id, businessDate: date, actualBalance: actual, notes: notes.trim() || null });
            }}
          >
            {rec.isPending ? "جارٍ التسجيل…" : "تسجيل المطابقة"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** كشف حساب المحفظة + اعتماد/رفض/سحب طلبات التعديل المعلّقة مع فلتر التاريخ ورقم الحركة. */
export function WalletStatementDialog({ wallet, onClose }: { wallet: WalletRow | null; onClose: () => void }) {
  const digitalAccess = useDigitalGiftOperationAccess();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [rejectingId, setRejectingId] = useState<number | null>(null);
  const [rejectReason, setRejectReason] = useState("");

  useEffect(() => {
    setFromDate("");
    setToDate("");
    setRejectingId(null);
    setRejectReason("");
  }, [wallet?.id]);

  const q = digitalAccess.query("digitalCards.wallets.statement", trpc.digitalCards.wallets.statement.useQuery(
    {
      walletId: wallet?.id ?? 0,
      ...(fromDate ? { from: fromDate } : {}),
      ...(toDate ? { to: toDate } : {}),
    },
    { enabled: digitalAccess.can("digitalCards.wallets.statement") && (wallet != null) },
  ));

  function refresh() {
    void utils.digitalCards.wallets.statement.invalidate();
    void utils.digitalCards.wallets.list.invalidate();
    void utils.digitalCards.wallets.pendingAdjustments.invalidate();
    void utils.digitalCards.wallets.reconciliations.invalidate();
  }
  const approve = trpc.digitalCards.wallets.approveAdjustment.useMutation({
    onSuccess: (r) => {
      refresh();
      notify.ok(
        r.reconciliationClosed
          ? `اعتُمد التعديل وأُغلق فرق المطابقة — الرصيد ${fmtAr(r.balanceAfter)}`
          : `اعتُمد التعديل — الرصيد ${fmtAr(r.balanceAfter)}`,
      );
    },
    onError: (e) => notify.err(e),
  });
  const reject = trpc.digitalCards.wallets.rejectAdjustment.useMutation({
    onSuccess: () => {
      setRejectingId(null);
      setRejectReason("");
      refresh();
      notify.ok("رُفض التعديل وحُفظ السبب — لم يتغيّر الرصيد");
    },
    onError: (e) => notify.err(e),
  });
  const withdraw = trpc.digitalCards.wallets.withdrawAdjustment.useMutation({
    onSuccess: () => {
      refresh();
      notify.ok("سُحب طلب التعديل المعلّق — يمكنك إنشاء طلب جديد");
    },
    onError: (e) => notify.err(e),
  });

  const rows = q.data ?? [];

  // أعمدة كشف الحساب — داخل المكوّن لأنّ عمود الإجراء يستدعي الطفرات وحالة المستخدم الحالي.
  const statementColumns = useMemo<ColumnDef<WalletTxRow, unknown>[]>(() => [
    {
      id: "id",
      header: "#",
      accessorFn: (r) => `#${r.id}`,
      meta: { kind: "code", width: "id" },
      cell: ({ row }) => <span className="font-mono text-xs font-semibold">#{row.original.id}</span>,
    },
    { id: "type", header: "النوع", accessorFn: (r) => TX_TYPE[r.type] ?? r.type, cell: ({ row }) => TX_TYPE[row.original.type] ?? row.original.type },
    {
      id: "amount",
      header: "المبلغ",
      // نصُّ العرض للنسخ، والفرز على القيمة الخامّ موقَّعةً بالاتّجاه: الفرز النصّيّ يقرأ
      // «+1,234» أصغر من «+999» ويخلط الوارد بالصادر.
      accessorFn: (r) => `${r.direction === "IN" ? "+" : "−"}${fmtAr(r.amount)}`,
      meta: { kind: "money" },
      sortingFn: (a, b) => signedAmount(a.original).cmp(signedAmount(b.original)),
      cell: ({ row }) => (
        <span className={row.original.direction === "IN" ? undefined : "text-muted-foreground"}>
          {row.original.direction === "IN" ? "+" : "−"}{fmtAr(row.original.amount)}
        </span>
      ),
    },
    {
      id: "balanceAfter",
      header: "الرصيد بعدها",
      // الطلب المعلّق لم ينفذ بعد ⇒ لا رصيد بعده (شرطة لا صفر يُقرأ رصيداً).
      accessorFn: (r) => (r.status === "PENDING_APPROVAL" ? "—" : fmtAr(r.balanceAfter)),
      meta: { kind: "money" },
      sortingFn: (a, b) => balanceOrder(a.original).cmp(balanceOrder(b.original)),
      cell: ({ row }) => <span className="font-medium">{row.original.status === "PENDING_APPROVAL" ? "—" : fmtAr(row.original.balanceAfter)}</span>,
    },
    {
      id: "status",
      header: "الحالة",
      accessorFn: (r) => TX_STATUS[r.status] ?? r.status,
      meta: { kind: "status" },
      cell: ({ row }) => <span className="text-muted-foreground">{TX_STATUS[row.original.status] ?? row.original.status}</span>,
    },
    {
      id: "createdBy",
      header: "من قام بها",
      accessorFn: (r) => r.createdByName || `حساب #${r.createdBy}`,
      meta: { kind: "actor", wrap: true },
      cell: ({ row }) => {
        const r = row.original;
        return (
          <div className="text-start">
            <p className="font-medium">{r.createdByName || `حساب #${r.createdBy}`}</p>
            {r.createdByUsername && <p className="text-xs text-muted-foreground" dir="ltr">@{r.createdByUsername}</p>}
            {r.approvedBy && (
              <p className="mt-1 text-xs text-muted-foreground">
                اعتمدها {r.approvedByName || `حساب #${r.approvedBy}`}
                {r.approvedByUsername ? <span dir="ltr"> {`@${r.approvedByUsername}`}</span> : null}
              </p>
            )}
          </div>
        );
      },
    },
    // التاريخ يُعرض «21/06/2026، 14:30» — والفرز النصّيّ عليه يفرز باليوم لا بالزمن، وكشف
    // الحساب ترتيبُه الزمنيّ هو معناه؛ فالفرز على الطابع الخامّ.
    { id: "createdAt", header: "التاريخ والوقت", accessorFn: (r) => fmtDateTime(r.createdAt), meta: { kind: "datetime" }, sortingFn: (a, b) => cmpTime(a.original.createdAt, b.original.createdAt), cell: ({ row }) => <span className="text-muted-foreground">{fmtDateTime(row.original.createdAt)}</span> },
    { id: "notes", header: "ملاحظة", accessorFn: (r) => r.notes || "—", meta: { wrap: true, width: "wide" }, cell: ({ row }) => <span className="text-muted-foreground">{row.original.notes || "—"}</span> },
    {
      id: "actions",
      header: "إجراء",
      enableSorting: false,
      meta: { kind: "actions", stickyActions: true },
      cell: ({ row }) => {
        const r = row.original;
        if (r.status !== "PENDING_APPROVAL") return "—";
        if (r.type !== "ADJUSTMENT") {
          const isDepositMaker = Number(r.createdBy) === Number(me.data?.id);
          const canWithdrawDeposit =
            r.type === "DEPOSIT" &&
            (isDepositMaker ||
              me.data?.isOwner === true ||
              me.data?.role === "admin" ||
              me.data?.role === "manager");
          if (!canWithdrawDeposit) {
            return <span className="text-2xs font-medium text-muted-foreground">عبر سندات الصرف</span>;
          }
          return (
            <RowActions
              mode="inline"
              actions={[
                {
                  key: "withdrawDeposit",
                  kind: "reverse",
                  label: "سحب الإيداع",
                  disabled: withdraw.isPending,
                  disabledReason: "جارٍ سحب الإيداع المعلّق",
                  onSelect: () => withdraw.mutate({ transactionId: r.id, reason: "سحب طلب إيداع محفظة معلّق قبل صرفه" }),
                },
              ]}
            />
          );
        }
        const isMaker = Number(r.createdBy) === Number(me.data?.id);
        const selfBlocked = !me.data?.isOwner && isMaker;
        return (
          <RowActions
            mode="inline"
            actions={[
              {
                key: "approve",
                kind: "approve",
                label: me.data?.isOwner ? "اعتماد وتصحيح الرصيد فوراً" : "اعتماد",
                hidden: !digitalAccess.can("digitalCards.wallets.approveAdjustment"),
                gate: digitalAccess.canonical ? undefined : { roles: ["manager"], module: "digital_cards", level: "FULL" },
                disabled: approve.isPending || selfBlocked,
                disabledReason: selfBlocked ? "طلبك يحتاج مديراً آخر؛ مالك النظام وحده مستثنى" : "جارٍ اعتماد الحركة",
                onSelect: () => approve.mutate({ transactionId: r.id }),
              },
              ...(isMaker
                ? [{
                    key: "withdraw",
                    kind: "reverse" as const,
                    label: "سحب طلبي",
                    disabled: withdraw.isPending,
                    disabledReason: "جارٍ سحب الطلب",
                    onSelect: () => withdraw.mutate({ transactionId: r.id }),
                  }]
                : []),
              {
                key: "reject",
                kind: "reverse",
                label: "رفض",
                variant: "destructive",
                hidden: !digitalAccess.can("digitalCards.wallets.rejectAdjustment"),
                gate: digitalAccess.canonical ? undefined : { roles: ["manager"], module: "digital_cards", level: "FULL" },
                disabled: reject.isPending,
                disabledReason: "جارٍ رفض الحركة",
                onSelect: () => {
                  setRejectingId(r.id);
                  setRejectReason("");
                },
              },
            ]}
          />
        );
      },
    },
  ], [approve, reject, withdraw, me.data?.isOwner, me.data?.id, digitalAccess]);

  return (
    <Dialog open={wallet != null} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>كشف حساب — {wallet?.name}</DialogTitle>
          <DialogDescription>
            سجل حركات المحفظة والرصيد بعد كل حركة نافذة.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-end gap-2 rounded-md border bg-muted/20 p-2.5 text-xs">
          <div className="space-y-1">
            <label htmlFor="ws-from" className="font-medium">من تاريخ</label>
            <Input id="ws-from" type="date" dir="ltr" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="h-8 w-36" />
          </div>
          <div className="space-y-1">
            <label htmlFor="ws-to" className="font-medium">إلى تاريخ</label>
            <Input id="ws-to" type="date" dir="ltr" value={toDate} onChange={(e) => setToDate(e.target.value)} className="h-8 w-36" />
          </div>
          {(fromDate || toDate) && (
            <Button size="sm" variant="ghost" onClick={() => { setFromDate(""); setToDate(""); }}>
              مسح الفترة
            </Button>
          )}
        </div>
        {rejectingId != null && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
            <span className="font-medium">سبب رفض الطلب #{rejectingId}:</span>
            <Input
              aria-label="سبب رفض طلب تعديل المحفظة"
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder="اكتب سبب الرفض (3 محارف فأكثر)…"
              className="h-8 min-w-56 flex-1"
            />
            <Button
              size="sm"
              variant="destructive"
              disabled={reject.isPending}
              onClick={() => {
                if (rejectReason.trim().length < 3) return notify.err("اكتب سبب الرفض بوضوح");
                reject.mutate({ transactionId: rejectingId, reason: rejectReason.trim() });
              }}
            >
              تأكيد الرفض
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setRejectingId(null)}>
              تراجع
            </Button>
          </div>
        )}
        {/*
          * مُضمَّن داخل حوار: العنوان في رأس الحوار، والحوار نفسه يمرّر عمودياً
          * (`max-h-[85vh] overflow-y-auto`) ⇒ `bounded={false}` بلا حاويتَي تمرير متداخلتين،
          * و`pageSize={Infinity}` لأنّ `embedded` يكتم شريط الترقيم (ترقيمٌ بلا أزرار يُخفي حركات).
          */}
        <DataTable<WalletTxRow>
          embedded
          searchable={false}
          bounded={false}
          pageSize={Infinity}
          columns={statementColumns}
          data={rows}
          loading={q.isLoading}
          errorState={{ isError: q.isError, message: q.error?.message, onRetry: () => q.refetch() }}
          emptyText="لا حركات بعد."
        />
        <DialogFooter className="flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={!wallet || rows.length === 0}
            onClick={() => {
              if (!wallet) return;
              const ok = printReportDoc({
                title: `كشف حساب محفظة — ${wallet.name}`,
                orientation: "landscape",
                headerExtra: [
                  { label: "الرمز", value: wallet.code },
                  { label: "المزوّد", value: wallet.providerName },
                  { label: "الفرع", value: wallet.branchName },
                  {
                    label: "الرصيد الحالي",
                    value: wallet.currentBalance == null ? "مخفي" : fmtAr(wallet.currentBalance),
                  },
                  {
                    label: "المعلّق",
                    value: wallet.reservedBalance == null ? "مخفي" : fmtAr(wallet.reservedBalance),
                  },
                ],
                columns: [
                  { key: "id", label: "#" },
                  { key: "date", label: "التاريخ والوقت" },
                  { key: "type", label: "النوع" },
                  { key: "amount", label: "المبلغ", align: "left", numeric: true },
                  { key: "balanceAfter", label: "الرصيد بعدها", align: "left", numeric: true },
                  { key: "status", label: "الحالة", align: "center" },
                  { key: "actor", label: "من قام بها" },
                  { key: "notes", label: "ملاحظة" },
                ],
                rows: rows.map((r) => ({
                  id: `#${r.id}`,
                  date: fmtDateTime(r.createdAt),
                  type: TX_TYPE[r.type] ?? r.type,
                  amount: `${r.direction === "IN" ? "+" : "−"}${fmtAr(r.amount)}`,
                  balanceAfter: r.status === "PENDING_APPROVAL" ? "—" : fmtAr(r.balanceAfter),
                  status: TX_STATUS[r.status] ?? r.status,
                  actor: r.createdByName || `حساب #${r.createdBy}`,
                  notes: r.notes || "—",
                })),
                emptyText: "لا حركات بعد.",
              });
              if (!ok) notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
            }}
          >
            <Printer aria-hidden className="size-4" /> طباعة الكشف A4
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!wallet}
            onClick={() => {
              if (!wallet) return;
              void printDoc({
                kind: "opening",
                title: `ملخص محفظة — ${wallet.name}`,
                meta: [
                  `الرمز: ${wallet.code}`,
                  `المزوّد: ${wallet.providerName}`,
                  `الفرع: ${wallet.branchName}`,
                  `الرصيد الحالي: ${wallet.currentBalance == null ? "مخفي" : fmtAr(wallet.currentBalance)}`,
                  `المعلّق للبيع: ${wallet.reservedBalance == null ? "مخفي" : fmtAr(wallet.reservedBalance)}`,
                  `المتاح للبيع: ${wallet.currentBalance == null || wallet.reservedBalance == null ? "مخفي" : fmtAr(D(wallet.currentBalance).minus(D(wallet.reservedBalance)).toFixed(2))}`,
                ],
                ...(rows.length > 0
                  ? {
                      columns: ["النوع", "المبلغ", "الرصيد"],
                      rows: rows.slice(0, 10).map((r) => [
                        TX_TYPE[r.type] ?? r.type,
                        `${r.direction === "IN" ? "+" : "−"}${fmtAr(r.amount)}`,
                        r.status === "PENDING_APPROVAL" ? "معلّق" : fmtAr(r.balanceAfter),
                      ]),
                    }
                  : {}),
              }).then((res) => {
                if (!res.ok) notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
              }).catch((e) => notify.err(e));
            }}
          >
            <Printer aria-hidden className="size-4" /> إيصال 80مم
          </Button>
          <Button variant="outline" size="sm" onClick={onClose}>إغلاق</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
