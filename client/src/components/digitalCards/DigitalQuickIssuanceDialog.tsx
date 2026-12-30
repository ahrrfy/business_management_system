import CustomerPicker from "@/components/CustomerPicker";
import { InferredBranchField } from "@/components/form/InferredField";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { DigitalFulfillmentDialog } from "@/components/pos/DigitalFulfillmentDialog";
import {
  DigitalCardsPickerDialog,
  isPosCardAvailable,
  resolveCardReferencePolicy,
  type DigitalBasketCapture,
  type PosCardRuntime,
} from "@/components/pos/DigitalCardsPickerDialog";
import {
  captureDigitalBasketLines,
  toDigitalPrepareLine,
} from "@/components/pos/digitalBasket";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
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
import { useDigitalGiftOperationAccess } from "@/lib/digitalGiftOperationAccess";
import { D, fmtAr, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { ACTION_LABELS } from "@shared/actionLabels";
import { normalizeDigitalSaleReference } from "@shared/digitalSale";
import {
  EXPENSE_BUCKET_LABEL,
  type ExpenseBucket,
} from "@shared/expenseCategories";
import { canIssueDigitalGiftOrExpense } from "@shared/permissions";
import { CreditCard, Gift, Plus, Receipt, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useLocation } from "wouter";

export type QuickIssuanceMode = "SALE" | "GIFT" | "EXPENSE";

export type DigitalRenewalPrefill = {
  branchId: number;
  customerId: number | null;
  offeringId: number;
  offeringName: string;
  providerId: number;
  providerName: string;
  studentName: string | null;
  studentPhone: string | null;
};

export function DigitalQuickIssuanceDialog({
  open,
  onOpenChange,
  initialMode = "SALE",
  hideModeSelector = false,
  renewalPrefill = null,
  onSuccess,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialMode?: QuickIssuanceMode;
  hideModeSelector?: boolean;
  renewalPrefill?: DigitalRenewalPrefill | null;
  onSuccess?: () => void;
}) {
  const [, navigate] = useLocation();
  const digitalAccess = useDigitalGiftOperationAccess();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();

  const role = me.data?.role ?? "user";
  const override =
    (me.data?.permissionsOverride as Record<
      string,
      "NONE" | "READ" | "FULL"
    > | null) ?? null;
  const canGiftOrExpense =
    Boolean(me.data?.isOwner) || canIssueDigitalGiftOrExpense(role, override);
  const canIssueGift =
    canGiftOrExpense &&
    digitalAccess.can("gifts.createDigitalOutbound", canGiftOrExpense);
  const canIssueExpense = canGiftOrExpense;
  const legacyCanSell =
    Boolean(me.data?.isOwner) ||
    ["admin", "manager", "cashier", "reception", "sales_rep"].includes(role);
  const canSell =
    digitalAccess.can("digitalCards.sales.prepare", legacyCanSell) &&
    digitalAccess.can("digitalCards.sales.finalize", legacyCanSell);

  const [mode, setMode] = useState<QuickIssuanceMode>(initialMode);
  const [branchId, setBranchId] = useState<number | null>(null);
  const [customerId, setCustomerId] = useState<number | null>(null);
  const [paymentMethod, setPaymentMethod] = useState<"CASH" | "CREDIT">("CASH");
  const [dueDate, setDueDate] = useState("");
  const [notes, setNotes] = useState("");
  const [giftReason, setGiftReason] = useState("");
  const [campaignId, setCampaignId] = useState<number | null>(null);
  const [expenseCategoryId, setExpenseCategoryId] = useState<number | "">("");
  const [payee, setPayee] = useState("");
  const [baskets, setBaskets] = useState<DigitalBasketCapture[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [clientRequestId, setClientRequestId] = useState(() =>
    crypto.randomUUID(),
  );

  // حالة التجديد بنقرة واحدة
  const [renewalRef, setRenewalRef] = useState("");
  const [renewalStudentName, setRenewalStudentName] = useState("");
  const [renewalStudentPhone, setRenewalStudentPhone] = useState("");
  const [renewalLoading, setRenewalLoading] = useState(false);
  const [renewalAdded, setRenewalAdded] = useState(false);

  // حالة تنفيذ البيع المتين عبر نافذة التنفيذ المعتمدة
  const [activeIntentId, setActiveIntentId] = useState<number | null>(null);
  const [pendingFinalizeTotal, setPendingFinalizeTotal] = useState("0.00");
  const [finalizing, setFinalizing] = useState(false);
  const [finalizeError, setFinalizeError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (renewalPrefill && !canSell) {
      notify.err("لا تملك صلاحية بيع وتجديد البطاقات الرقمية");
      onOpenChange(false);
      return;
    }
    if (!canSell && !canIssueGift && !canIssueExpense) {
      notify.err("لا تملك صلاحية إصدار البطاقات أو الاشتراكات الرقمية");
      onOpenChange(false);
      return;
    }
    const resolvedMode: QuickIssuanceMode =
      renewalPrefill && canSell
        ? "SALE"
        : initialMode === "GIFT" && canIssueGift
          ? "GIFT"
          : initialMode === "EXPENSE" && canIssueExpense
            ? "EXPENSE"
            : canSell
              ? "SALE"
              : canIssueGift
                ? "GIFT"
                : "EXPENSE";
    setMode(resolvedMode);
    setBaskets([]);
    setNotes("");
    setGiftReason("");
    setCampaignId(null);
    setPayee("");
    setDueDate("");
    setActiveIntentId(null);
    setFinalizeError(null);
    setFinalizing(false);
    setClientRequestId(crypto.randomUUID());
    setRenewalRef("");
    setRenewalAdded(false);

    if (renewalPrefill) {
      setBranchId(renewalPrefill.branchId);
      setCustomerId(renewalPrefill.customerId);
      setPaymentMethod(renewalPrefill.customerId ? "CREDIT" : "CASH");
      setRenewalStudentName(renewalPrefill.studentName ?? "");
      setRenewalStudentPhone(renewalPrefill.studentPhone ?? "");
    } else {
      setCustomerId(null);
      setPaymentMethod("CASH");
      setRenewalStudentName("");
      setRenewalStudentPhone("");
    }
  }, [open, initialMode, renewalPrefill, canIssueExpense, canIssueGift, canSell]);

  const currentShift = trpc.shifts.current.useQuery(
    { branchId: branchId ?? 0, shiftType: "RETAIL" },
    { enabled: open && branchId != null && mode === "SALE" },
  );

  const posCardsQuery = trpc.digitalCards.pos.listCards.useQuery(
    { branchId: branchId ?? 0, providerId: renewalPrefill?.providerId },
    { enabled: open && branchId != null && renewalPrefill != null },
  );

  const renewalRuntimeCard = useMemo(() => {
    if (!renewalPrefill) return null;
    const cards = (posCardsQuery.data ?? []) as PosCardRuntime[];
    return (
      cards.find((c) => Number(c.offeringId) === Number(renewalPrefill.offeringId)) ??
      null
    );
  }, [posCardsQuery.data, renewalPrefill]);

  const renewalRefPolicy = resolveCardReferencePolicy(renewalRuntimeCard);

  const activeCampaigns = trpc.gifts.campaignList.useQuery(
    { status: "ACTIVE" },
    {
      enabled: open && mode === "GIFT" && digitalAccess.can("gifts.campaignList"),
    },
  );

  const expenseCategories = trpc.expenses.categories.list.useQuery(
    { includeInactive: false },
    { enabled: open && mode === "EXPENSE" },
  );

  useEffect(() => {
    if (mode !== "EXPENSE") return;
    if (expenseCategoryId !== "") return;
    const list = expenseCategories.data ?? [];
    const supplies = list.find((c) => c.bucket === "SUPPLIES") ?? list[0];
    if (supplies) setExpenseCategoryId(supplies.id);
  }, [mode, expenseCategories.data, expenseCategoryId]);

  const categoryGroups = useMemo(() => {
    type CategoryRow = RouterOutputs["expenses"]["categories"]["list"][number];
    const groups = new Map<ExpenseBucket, CategoryRow[]>();
    for (const c of expenseCategories.data ?? []) {
      const list = groups.get(c.bucket) ?? [];
      list.push(c);
      groups.set(c.bucket, list);
    }
    return Array.from(groups.entries());
  }, [expenseCategories.data]);

  const selectedExpenseCategory = (expenseCategories.data ?? []).find(
    (c) => c.id === expenseCategoryId,
  );

  const totalItemsCount = useMemo(
    () => baskets.reduce((acc, b) => acc + b.lines.length, 0),
    [baskets],
  );

  const totalSellAmount = useMemo(() => {
    const sum = baskets.reduce(
      (acc, b) =>
        acc.plus(
          b.lines.reduce(
            (s, ln) => s.plus(D(ln.card.sellPrice ?? 0)),
            D(0),
          ),
        ),
      D(0),
    );
    return round2(sum).toFixed(2);
  }, [baskets]);

  const prepareMut = trpc.digitalCards.sales.prepare.useMutation();
  const finalizeMut = trpc.digitalCards.sales.finalize.useMutation();
  const giftMut = trpc.gifts.createDigitalOutbound.useMutation();
  const expenseMut = trpc.expenses.create.useMutation();

  async function addRenewalToBasket() {
    if (!renewalPrefill || !branchId) return;
    const normalizedRef = normalizeDigitalSaleReference(renewalRef);
    if (renewalRefPolicy === "REQUIRED" && !normalizedRef) {
      notify.err("ادخل الرقم المرجعي الجديد لعملية المزود قبل اضافة التجديد");
      return;
    }
    setRenewalLoading(true);
    try {
      const confirmed = await utils.digitalCards.pos.confirmCard.fetch({
        branchId,
        offeringId: renewalPrefill.offeringId,
      });
      if (!isPosCardAvailable(confirmed as PosCardRuntime)) {
        notify.err("البطاقة أو الاشتراك غير متاح للبيع حالياً (السعر منتهي أو الرصيد غير كافٍ)");
        setRenewalLoading(false);
        return;
      }
      if (confirmed.requiresStudentData) {
        if (!renewalStudentName.trim() || !renewalStudentPhone.trim()) {
          notify.err("ادخل اسم وهاتف المشترك لاكمال تجديد الاشتراك");
          setRenewalLoading(false);
          return;
        }
      }
      if (normalizedRef) {
        await utils.digitalCards.pos.validateReference.fetch({
          branchId,
          offeringId: confirmed.offeringId,
          providerReference: normalizedRef,
        });
      }
      const basket: DigitalBasketCapture = {
        providerBasketKey: crypto.randomUUID(),
        providerReference: renewalRefPolicy === "NONE" ? "" : normalizedRef,
        lines: [
          {
            card: confirmed,
            student:
              confirmed.requiresStudentData ||
              renewalStudentName.trim() ||
              renewalStudentPhone.trim()
                ? {
                    studentName: renewalStudentName.trim(),
                    studentPhone: renewalStudentPhone.trim(),
                  }
                : undefined,
          },
        ],
      };
      setBaskets((prev) => [...prev, basket]);
      setRenewalAdded(true);
      notify.ok("اضيفت بطاقة التجديد الى السلة");
    } catch (err) {
      notify.err(err);
    } finally {
      setRenewalLoading(false);
    }
  }

  async function invalidateAll() {
    await Promise.allSettled([
      utils.digitalCards.sales.listSubscriptions.invalidate(),
      utils.digitalCards.wallets.list.invalidate(),
      utils.digitalCards.dashboard.summary.invalidate(),
      utils.digitalCards.dashboard.providerBalances.invalidate(),
      utils.gifts.list.invalidate(),
      utils.gifts.campaignList.invalidate(),
      utils.expenses.list.invalidate(),
    ]);
  }

  async function submitSale() {
    if (!branchId) {
      notify.err("اختر الفرع اولا");
      return;
    }
    if (baskets.length === 0) {
      notify.err("اختر بطاقة رقمية او اشتراكا واحدا على الاقل");
      return;
    }
    if (paymentMethod === "CREDIT" && !customerId) {
      notify.err("اختر العميل المعتمد للبيع بالاجل");
      return;
    }
    const openShiftId = currentShift.data?.id ? Number(currentShift.data.id) : null;
    if (paymentMethod === "CASH" && openShiftId == null) {
      notify.err("البيع النقدي يتطلب وردية مفتوحة في الفرع؛ افتح وردية او اختر البيع بالاجل لعميل معتمد");
      return;
    }

    try {
      const captured = baskets.flatMap((b) => captureDigitalBasketLines(b));
      const lines = captured.map(({ digital }) => toDigitalPrepareLine(digital));
      await utils.digitalCards.pos.preflightSale.fetch({
        branchId,
        paymentMethod,
        customerId: customerId ?? null,
        expectedTotal: totalSellAmount,
        lines: lines.map((l) => ({
          offeringId: l.offeringId,
          priceVersionId: l.priceVersionId,
          expectedSellPrice: l.expectedSellPrice,
          providerReference: l.providerReference,
          providerBasketKey: l.providerBasketKey,
        })),
      });

      const fingerprint = `quick:${branchId}:${paymentMethod}:${lines.map((l) => `${l.offeringId}@${l.priceVersionId}`).join(",")}`.slice(
        0,
        64,
      );
      const prepared = await prepareMut.mutateAsync({
        clientRequestId,
        branchId,
        shiftId: paymentMethod === "CASH" ? openShiftId : (openShiftId ?? null),
        paymentMethod,
        cartFingerprint: fingerprint,
        customerId: customerId ?? null,
        dueDate: paymentMethod === "CREDIT" && dueDate ? dueDate : null,
        notes: notes.trim() || null,
        sourceType: "POS",
        lines,
      });
      setPendingFinalizeTotal(totalSellAmount);
      setFinalizeError(null);
      setActiveIntentId(prepared.intentId);
    } catch (err) {
      notify.err(err);
    }
  }

  async function handleAllExecuted(intentId: number) {
    setFinalizing(true);
    setFinalizeError(null);
    try {
      const sale = await finalizeMut.mutateAsync({
        intentId,
        clientRequestId,
        paymentAmount: paymentMethod === "CREDIT" ? "0.00" : pendingFinalizeTotal,
        paymentMethod,
        customerId: customerId ?? null,
      });
      await invalidateAll();
      setActiveIntentId(null);
      notify.ok(`تم اصدار الفاتورة ${sale.invoiceNumber} وتثبيت الكروت بنجاح`);
      onSuccess?.();
      onOpenChange(false);
      if (sale.invoiceId) {
        navigate(`/invoices/${sale.invoiceId}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "تعذر تثبيت الفاتورة";
      setFinalizeError(msg);
      notify.err(err);
    } finally {
      setFinalizing(false);
    }
  }

  async function submitGift() {
    if (!branchId) {
      notify.err("اختر الفرع اولا");
      return;
    }
    if (baskets.length === 0) {
      notify.err("اختر بطاقة رقمية او اشتراكا واحدا على الاقل");
      return;
    }
    try {
      const res = await giftMut.mutateAsync({
        branchId,
        customerId,
        campaignId,
        reason: giftReason.trim() || notes.trim() || undefined,
        notes: notes.trim() || undefined,
        clientRequestId,
        digitalLines: baskets.flatMap((b) =>
          b.lines.map((ln) => ({
            offeringId: ln.card.offeringId,
            priceVersionId: Number(ln.card.priceVersionId ?? 0),
            providerReference: b.providerReference || null,
            providerBasketKey: b.providerBasketKey || null,
            student: ln.student ?? null,
          })),
        ),
      });
      await invalidateAll();
      notify.ok(
        res.status === "DELIVERED"
          ? `تم صرف هدية البطاقات الرقمية — ${res.giftNumber}`
          : `سند الهدية بانتظار اعتماد المدير — ${res.giftNumber}`,
      );
      onSuccess?.();
      onOpenChange(false);
    } catch (err) {
      notify.err(err);
    }
  }

  async function submitExpense() {
    if (!branchId) {
      notify.err("اختر الفرع اولا");
      return;
    }
    if (baskets.length === 0) {
      notify.err("اختر بطاقة رقمية او اشتراكا واحدا على الاقل");
      return;
    }
    if (expenseCategoryId === "") {
      notify.err("اختر فئة المصروف");
      return;
    }
    const bucket = selectedExpenseCategory?.bucket ?? "SUPPLIES";
    if (bucket === "OTHER" && !notes.trim()) {
      notify.err("وصف المصروف مطلوب لفئة اخرى");
      return;
    }
    try {
      await expenseMut.mutateAsync({
        branchId,
        category: bucket,
        expenseCategoryId: Number(expenseCategoryId),
        amount: "0",
        paymentMethod: "CASH",
        source: "DIGITAL",
        stockReason: "INTERNAL_USE",
        digitalItems: baskets.flatMap((b) =>
          b.lines.map((ln) => ({
            offeringId: ln.card.offeringId,
            priceVersionId: Number(ln.card.priceVersionId ?? 0),
            providerReference: b.providerReference || null,
            providerBasketKey: b.providerBasketKey || null,
            student: ln.student ?? null,
          })),
        ),
        description: notes.trim() || null,
        payee: payee.trim() || null,
        costCenter: "الإدارة والتشغيل",
        clientRequestId,
      });
      await invalidateAll();
      notify.ok("تم تسجيل نثرية البطاقات الرقمية بالكلفة بلا حركة نقدية");
      onSuccess?.();
      onOpenChange(false);
    } catch (err) {
      notify.err(err);
    }
  }

  const isBusy =
    prepareMut.isPending ||
    finalizeMut.isPending ||
    giftMut.isPending ||
    expenseMut.isPending ||
    finalizing;

  return (
    <>
      <Dialog
        open={open && activeIntentId == null}
        onOpenChange={(next) => {
          if (!isBusy) onOpenChange(next);
        }}
      >
        <DialogContent className="max-h-[90vh] sm:max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {renewalPrefill
                ? `تجديد اشتراك — ${renewalPrefill.offeringName}`
                : hideModeSelector && mode === "GIFT"
                  ? "إهداء كرت / اشتراك رقمي"
                  : "إصدار بطاقة أو اشتراك رقمي"}
            </DialogTitle>
            <DialogDescription>
              {hideModeSelector && mode === "GIFT"
                ? "يُخصم رصيد محفظة المزوّد أو ذمّته الآجلة بتكلفة حصة المزوّد دون تلويث المبيعات، ويُطبع وصل إهداء بلا إظهار التكلفة."
                : "إصدار فوري مترابط مع محفظة أو ذمة المزوّد والقيود المحاسبية في خطوة واحدة."}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-1">
            {!hideModeSelector && (
            <div
              role="tablist"
              aria-label="مسار الإصدار"
              className="grid grid-cols-3 gap-1.5 rounded-xl border bg-muted/40 p-1"
            >
              {canSell && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "SALE"}
                  onClick={() => setMode("SALE")}
                  className={cn(
                    "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-bold transition",
                    mode === "SALE"
                      ? "bg-card text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <CreditCard aria-hidden className="size-3.5" />
                  <span>بيع نقدي / آجل</span>
                </button>
              )}
              {canIssueGift && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "GIFT"}
                  onClick={() => setMode("GIFT")}
                  className={cn(
                    "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-bold transition",
                    mode === "GIFT"
                      ? "bg-card text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Gift aria-hidden className="size-3.5" />
                  <span>صرف هدية</span>
                </button>
              )}
              {canIssueExpense && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "EXPENSE"}
                  onClick={() => setMode("EXPENSE")}
                  className={cn(
                    "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-bold transition",
                    mode === "EXPENSE"
                      ? "bg-card text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Receipt aria-hidden className="size-3.5" />
                  <span>نثرية تشغيلية</span>
                </button>
              )}
            </div>
            )}

            <InferredBranchField
              label="الفرع *"
              value={branchId}
              onChange={(next) => {
                setBranchId(next);
                setBaskets([]);
                setRenewalAdded(false);
              }}
              disabled={isBusy}
            />

            {renewalPrefill && !renewalAdded && (
              <div className="space-y-2.5 rounded-lg border bg-muted/20 p-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-bold">
                      {renewalPrefill.offeringName} ({renewalPrefill.providerName})
                    </p>
                    <p className="text-xs text-muted-foreground">
                      بيانات الاشتراك السابق جاهزة للتجديد المباشر
                    </p>
                  </div>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="quick-renew-student-name" className="text-xs">
                      اسم المشترك / الطالب
                    </Label>
                    <Input
                      id="quick-renew-student-name"
                      value={renewalStudentName}
                      onChange={(e) => setRenewalStudentName(e.target.value)}
                      placeholder="اسم المشترك"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="quick-renew-student-phone" className="text-xs">
                      هاتف المشترك
                    </Label>
                    <IntlPhoneInput
                      id="quick-renew-student-phone"
                      value={renewalStudentPhone}
                      onChange={setRenewalStudentPhone}
                      ariaLabel="هاتف المشترك"
                    />
                  </div>
                </div>
                {renewalRefPolicy !== "NONE" && (
                  <div className="space-y-1">
                    <Label htmlFor="quick-renew-ref" className="text-xs">
                      {renewalRefPolicy === "REQUIRED"
                        ? "الرقم المرجعي لعملية التجديد *"
                        : "الرقم المرجعي لعملية التجديد (اختياري)"}
                    </Label>
                    <Input
                      id="quick-renew-ref"
                      dir="ltr"
                      value={renewalRef}
                      onChange={(e) => setRenewalRef(e.target.value)}
                      placeholder="رقم العملية في جهاز المزود"
                    />
                  </div>
                )}
                <Button
                  type="button"
                  size="sm"
                  disabled={!branchId || renewalLoading}
                  onClick={() => void addRenewalToBasket()}
                >
                  <RefreshCw aria-hidden className="me-1 size-3.5" />
                  {renewalLoading ? "جار التحقق..." : "ادراج التجديد في السلة"}
                </Button>
              </div>
            )}

            {mode === "SALE" && (
              <div className="space-y-3 rounded-lg border p-3">
                <div className="grid gap-2 sm:grid-cols-2">
                  <Button
                    type="button"
                    variant={paymentMethod === "CASH" ? "default" : "outline"}
                    onClick={() => setPaymentMethod("CASH")}
                  >
                    نقدي (من درج الوردية)
                  </Button>
                  <Button
                    type="button"
                    variant={paymentMethod === "CREDIT" ? "default" : "outline"}
                    onClick={() => setPaymentMethod("CREDIT")}
                  >
                    بالآجل (ذمة عميل معتمد)
                  </Button>
                </div>
                {paymentMethod === "CASH" && (
                  <p className="text-xs text-muted-foreground">
                    {currentShift.data?.id
                      ? `سيُسجل القبض في ورديتك المفتوحة #${currentShift.data.id}`
                      : "لا توجد وردية تجزئة مفتوحة حاليا؛ افتح وردية للبيع النقدي او اختر البيع بالاجل"}
                  </p>
                )}
                <CustomerPicker
                  customerId={customerId}
                  onCustomerChange={setCustomerId}
                />
                {paymentMethod === "CREDIT" && (
                  <div className="space-y-1">
                    <Label htmlFor="quick-due-date" className="text-xs">
                      تاريخ الاستحقاق (اختياري)
                    </Label>
                    <Input
                      id="quick-due-date"
                      type="date"
                      dir="ltr"
                      value={dueDate}
                      onChange={(e) => setDueDate(e.target.value)}
                    />
                  </div>
                )}
              </div>
            )}

            {mode === "GIFT" && (
              <div className="space-y-3 rounded-lg border p-3">
                <CustomerPicker
                  customerId={customerId}
                  onCustomerChange={setCustomerId}
                />
                <div className="grid gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="quick-gift-campaign" className="text-xs">
                      الحملة الترويجية (اختياري)
                    </Label>
                    <AppSelect
                      id="quick-gift-campaign"
                      value={campaignId != null ? String(campaignId) : ""}
                      onValueChange={(v) => setCampaignId(v ? Number(v) : null)}
                    >
                      <option value="">بدون حملة</option>
                      {(activeCampaigns.data ?? []).map((c) => (
                        <option key={c.id} value={String(c.id)}>
                          {c.name}
                        </option>
                      ))}
                    </AppSelect>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="quick-gift-reason" className="text-xs">
                      سبب الإهداء
                    </Label>
                    <Input
                      id="quick-gift-reason"
                      value={giftReason}
                      onChange={(e) => setGiftReason(e.target.value)}
                      placeholder="مكافاة عميل، تعويض، ترويج..."
                      maxLength={255}
                    />
                  </div>
                </div>
              </div>
            )}

            {mode === "EXPENSE" && (
              <div className="space-y-3 rounded-lg border p-3">
                <div className="grid gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="quick-exp-cat" className="text-xs">
                      فئة المصروف *
                    </Label>
                    <AppSelect
                      id="quick-exp-cat"
                      value={
                        expenseCategoryId === ""
                          ? ""
                          : String(expenseCategoryId)
                      }
                      onValueChange={(v) =>
                        setExpenseCategoryId(v === "" ? "" : Number(v))
                      }
                    >
                      <option value="">— اختر الفئة —</option>
                      {categoryGroups.map(([bucket, rows]) => (
                        <optgroup
                          key={bucket}
                          label={EXPENSE_BUCKET_LABEL[bucket]}
                        >
                          {rows.map((c) => (
                            <option key={c.id} value={String(c.id)}>
                              {c.name}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </AppSelect>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="quick-exp-payee" className="text-xs">
                      القسم / المستفيد الداخلي (اختياري)
                    </Label>
                    <Input
                      id="quick-exp-payee"
                      value={payee}
                      onChange={(e) => setPayee(e.target.value)}
                      placeholder="قسم الطباعة، الادارة، انترنت الفرع..."
                    />
                  </div>
                </div>
              </div>
            )}

            <div className="space-y-2 rounded-lg border p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">
                  البطاقات والاشتراكات المختارة ({totalItemsCount})
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!branchId || isBusy}
                  onClick={() => setPickerOpen(true)}
                >
                  <Plus aria-hidden className="me-1 size-4" /> اختيار كرت / اشتراك
                </Button>
              </div>
              {baskets.length > 0 ? (
                <ul className="divide-y text-sm">
                  {baskets.flatMap((b, bi) =>
                    b.lines.map((ln, li) => (
                      <li
                        key={`${b.providerBasketKey}-${li}`}
                        className="flex items-center justify-between py-1.5"
                      >
                        <div>
                          <span className="font-medium">{ln.card.name}</span>
                          {b.providerReference && (
                            <span
                              className="ms-2 font-mono text-xs text-muted-foreground"
                              dir="ltr"
                            >
                              #{b.providerReference}
                            </span>
                          )}
                          {ln.student && (
                            <span className="ms-2 text-xs text-muted-foreground">
                              ({ln.student.studentName})
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          {mode === "SALE" && (
                            <span
                              className="font-mono text-xs tabular-nums"
                              dir="ltr"
                            >
                              {fmtAr(ln.card.sellPrice ?? "0")} د.ع
                            </span>
                          )}
                          {li === 0 && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                setBaskets((prev) =>
                                  prev.filter((_, idx) => idx !== bi),
                                )
                              }
                              aria-label="حذف السلة"
                            >
                              <Trash2
                                aria-hidden
                                className="size-3.5 text-destructive"
                              />
                            </Button>
                          )}
                        </div>
                      </li>
                    )),
                  )}
                </ul>
              ) : (
                <p className="text-xs text-muted-foreground">
                  لم تختر بطاقات بعد.
                </p>
              )}
              {mode === "SALE" && totalItemsCount > 0 && (
                <div className="flex items-center justify-between border-t pt-2 text-sm font-bold">
                  <span>إجمالي البيع</span>
                  <span className="tabular-nums" dir="ltr">
                    {fmtAr(totalSellAmount)} د.ع
                  </span>
                </div>
              )}
            </div>

            <div className="space-y-1">
              <Label htmlFor="quick-digital-notes" className="text-xs">
                البيان / الملاحظات
              </Label>
              <Textarea
                id="quick-digital-notes"
                rows={2}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="بيان العملية او ملاحظة اضافية..."
              />
            </div>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={isBusy}
              onClick={() => onOpenChange(false)}
            >
              إلغاء
            </Button>
            <Button
              type="button"
              disabled={
                isBusy ||
                !branchId ||
                baskets.length === 0 ||
                (mode === "SALE" &&
                  paymentMethod === "CREDIT" &&
                  !customerId) ||
                (mode === "SALE" &&
                  paymentMethod === "CASH" &&
                  !currentShift.data?.id)
              }
              onClick={() => {
                if (mode === "SALE") void submitSale();
                else if (mode === "GIFT") void submitGift();
                else void submitExpense();
              }}
            >
              {isBusy
                ? ACTION_LABELS.saving
                : mode === "SALE"
                  ? paymentMethod === "CREDIT"
                    ? "متابعة الإصدار والبيع بالآجل"
                    : "متابعة الإصدار والبيع النقدي"
                  : mode === "GIFT"
                    ? "اعتماد وصرف الهدية"
                    : "تسجيل وصرف النثرية"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {branchId != null && (
        <DigitalCardsPickerDialog
          open={pickerOpen}
          branchId={branchId}
          offline={false}
          onClose={() => setPickerOpen(false)}
          existingReferences={baskets
            .filter((b) => Boolean(b.providerReference) && b.lines.length > 0)
            .map((b) => ({
              providerId: b.lines[0]!.card.providerId,
              providerReference: b.providerReference,
            }))}
          existingCardCount={totalItemsCount}
          onPickBasket={(basket) => {
            setBaskets((prev) => [...prev, basket]);
            setPickerOpen(false);
          }}
        />
      )}

      <DigitalFulfillmentDialog
        intentId={activeIntentId}
        finalizing={finalizing}
        finalizeError={finalizeError}
        onClose={() => {
          setActiveIntentId(null);
          setFinalizeError(null);
          void invalidateAll();
        }}
        onCancelledWithoutExecution={() => {
          setActiveIntentId(null);
          setFinalizeError(null);
          setClientRequestId(crypto.randomUUID());
        }}
        onAllExecuted={(id) => {
          void handleAllExecuted(id);
        }}
      />
    </>
  );
}
