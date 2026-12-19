import { ACTION_LABELS } from "@shared/actionLabels";
import { AlertTriangle, ShieldCheck } from "lucide-react";
import Decimal from "decimal.js";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/form/MoneyInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { D, fmt, positiveDiff } from "@/lib/money";
import { cn } from "@/lib/utils";
import { isPosPaymentMethodEnabled } from "@shared/posPaymentPolicy";
import type { ManagerApprovalInput } from "@shared/managerApproval";

export const WO_PAYMENT_METHODS: { v: "CASH" | "CARD" | "CHECK" | "TRANSFER" | "WALLET"; label: string }[] = [
  { v: "CASH", label: "نقدي" },
  { v: "TRANSFER", label: "تحويل" },
  { v: "CARD", label: "بطاقة" },
  { v: "WALLET", label: "محفظة" },
];

export type WoPaymentMethod = (typeof WO_PAYMENT_METHODS)[number]["v"];

import { trpc } from "@/lib/trpc";

interface WorkOrderDeliveryPaymentCardProps {
  salePrice: string | number;
  deposit?: string | number | null;
  extraTotal?: string | number | null;
  depositBreakdown?: Array<{ source: "DRAFT" | "DIRECT"; method: string; amount: string }> | null;
  remainingDue: Decimal;
  payAmount: string;
  setPayAmount: (val: string) => void;
  payMethod: WoPaymentMethod;
  setPayMethod: (val: WoPaymentMethod) => void;
  payReference: string;
  setPayReference: (val: string) => void;
  deliveryMgrApproval: ManagerApprovalInput | null;
  canSelfApproveDebt?: boolean;
  creditDirectAllowed?: boolean;
  customerCreditPolicy?: "NO_CUSTOMER" | "CASH_ONLY" | "CREDIT_ELIGIBLE" | null;
  creditBlockReason?: string | null;
  deliveryAddToDebt?: boolean;
  onToggleSelfDebt?: (next: boolean) => void;
  onClearMgrApproval: () => void;
  onRequestMgrApproval: () => void;
  externalPaymentConfirmed?: boolean;
  externalPaymentPending?: boolean;
  externalPaymentError?: string | null;
  onConfirmExternalPayment?: () => void;
}

export function WorkOrderBlockedBanner({
  blockedReason,
  canUnblock,
  isPending,
  onUnblock,
}: {
  blockedReason?: string | null;
  canUnblock: boolean;
  isPending: boolean;
  onUnblock: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)] px-3.5 py-2.5 text-xs text-[var(--sem-warn)]"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
        <div>
          <p className="font-extrabold">امر الشغل موقوف مؤقتا (BLOCKED)</p>
          <p className="mt-0.5 text-foreground/85">
            {blockedReason?.trim() || "توجد ملاحظة او تحديث تصميم يتطلب المراجعة ورفع الايقاف قبل متابعة التنفيذ او اعلان الجاهزية."}
          </p>
        </div>
      </div>
      {canUnblock && (
        <Button type="button" size="sm" variant="outline" disabled={isPending} onClick={onUnblock}>
          {isPending ? ACTION_LABELS.processing : "رفع الايقاف ومتابعة التنفيذ"}
        </Button>
      )}
    </div>
  );
}

export function WorkOrderDeliveryPaymentCard({
  salePrice,
  deposit,
  extraTotal,
  depositBreakdown,
  remainingDue,
  payAmount,
  setPayAmount,
  payMethod,
  setPayMethod,
  payReference,
  setPayReference,
  deliveryMgrApproval,
  canSelfApproveDebt = false,
  creditDirectAllowed = false,
  customerCreditPolicy = null,
  creditBlockReason = null,
  deliveryAddToDebt = false,
  onToggleSelfDebt,
  onClearMgrApproval,
  onRequestMgrApproval,
  externalPaymentConfirmed = true,
  externalPaymentPending = false,
  externalPaymentError = null,
  onConfirmExternalPayment,
}: WorkOrderDeliveryPaymentCardProps) {
  const payAmountD = D(payAmount || "0");
  const unpaidRemainder = positiveDiff(remainingDue.toFixed(2), payAmountD.toFixed(2));
  const hasUnpaidRemainder = unpaidRemainder.gt(0);
  const currentShift = trpc.shifts.current.useQuery({}, { retry: false });
  const me = trpc.auth.me.useQuery();
  const methodLabel = (m: string) =>
    m === "CASH"
      ? "نقدي"
      : m === "CARD"
        ? "بطاقة"
        : m === "TRANSFER"
          ? "تحويل"
          : m === "WALLET"
            ? "محفظة"
            : m;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">دفعة عند التسليم (اختياري)</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="rounded-md border bg-muted/30 p-3 text-sm space-y-1">
          <div className="flex justify-between">
            <span className="text-muted-foreground">
              إجمالي الطلب{D(extraTotal ?? 0).gt(0) ? " (شامل الأجور الإضافية)" : ""}
            </span>
            <span dir="ltr" className="tabular-nums">{fmt(salePrice)} د.ع</span>
          </div>
          {D(extraTotal ?? 0).gt(0) && (
            <div className="flex justify-between text-xs">
              <span className="text-muted-foreground">منها أجور إضافية معتمدة</span>
              <span dir="ltr" className="tabular-nums">{fmt(extraTotal)} د.ع</span>
            </div>
          )}
          {D(deposit ?? 0).gt(0) && (
            <div className="space-y-0.5">
              <div className="flex justify-between">
                <span className="text-muted-foreground">العربون والدفعات المقبوضة</span>
                <span dir="ltr" className="tabular-nums text-[var(--sem-pos)]">−{fmt(deposit)} د.ع</span>
              </div>
              {depositBreakdown && depositBreakdown.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-0.5 text-[11px] text-muted-foreground">
                  {depositBreakdown.map((part, idx) => (
                    <span key={idx} className="rounded bg-background/80 px-1.5 py-0.5 border">
                      {part.source === "DRAFT" ? "عربون استقبال" : "دفعة على الأمر"} ({methodLabel(part.method)}): {fmt(part.amount)} د.ع
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
          <div className="flex justify-between border-t pt-1 font-bold">
            <span>الرصيد المستحق</span>
            <span dir="ltr" className="tabular-nums">{fmt(remainingDue.toFixed(2))} د.ع</span>
          </div>
        </div>
        {payAmountD.gt(0) && (
          <div className="rounded-md border border-primary/25 bg-primary/5 px-3 py-1.5 text-xs">
            وجهة المبلغ المقبوض:{" "}
            <span className="font-bold">
              {payMethod === "CASH"
                ? currentShift.data?.id
                  ? `درج وردية #${currentShift.data.id}${me.data?.name ? ` (${me.data.name})` : ""}`
                  : "درج وردية الاستقبال النشطة"
                : payMethod === "CARD"
                  ? "حساب البطاقات المصرفية (الماستر)"
                  : "حساب التحويلات والمحافظ المعتمدة"}
            </span>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
          <div className="space-y-1">
            <Label>المبلغ المدفوع الآن (الافتراضي = المستحق)</Label>
            <MoneyInput value={payAmount} onChange={setPayAmount} placeholder="الرصيد المستحق" ariaLabel="مبلغ الدفعة" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="wo-pay-method">طريقة الدفع</Label>
            <AppSelect id="wo-pay-method" value={payMethod} onValueChange={(value) => setPayMethod(value as WoPaymentMethod)}>
              {WO_PAYMENT_METHODS.map((m) => (
                <option key={m.v} value={m.v} disabled={!isPosPaymentMethodEnabled(m.v)}>
                  {m.label}
                </option>
              ))}
            </AppSelect>
          </div>
          {payMethod !== "CASH" && (
            <div className="space-y-1">
              <Label htmlFor="pay-ref">مرجع العملية {payAmountD.gt(0) && <span className="text-destructive">*</span>}</Label>
              <Input
                id="pay-ref"
                dir="ltr"
                value={payReference}
                onChange={(e) => setPayReference(e.target.value)}
                placeholder="رقم إشعار الجهاز/التحويل"
                className={cn(payReference.trim() === "" && payAmountD.gt(0) && "border-[var(--sem-warn)]")}
              />
              {payReference.trim() === "" && payAmountD.gt(0) && (
                <p className="text-[11px] text-[var(--sem-warn)]">
                  مطلوب لمطابقة دفعة {WO_PAYMENT_METHODS.find((m) => m.v === payMethod)?.label} مع كشف الحساب.
                </p>
              )}
              {onConfirmExternalPayment && payAmountD.gt(0) && (
                <div className="pt-1 flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={externalPaymentPending || externalPaymentConfirmed || !payReference.trim()}
                    onClick={onConfirmExternalPayment}
                  >
                    {externalPaymentConfirmed ? "الدفع مؤكد" : externalPaymentPending ? ACTION_LABELS.processing : "تاكيد الدفع على الجهاز"}
                  </Button>
                  {externalPaymentError && (
                    <span className="text-[11px] font-bold text-destructive">{externalPaymentError}</span>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {hasUnpaidRemainder && (
          <div className="rounded-lg border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3 text-xs space-y-2">
            <div className="flex items-center justify-between font-bold text-[var(--sem-warn)]">
              <span>متبقٍ غير مستحصل:</span>
              <span dir="ltr" className="tabular-nums font-mono text-sm">{fmt(unpaidRemainder.toFixed(2))} د.ع</span>
            </div>
            {customerCreditPolicy === "NO_CUSTOMER" ? (
              <p className="text-destructive font-semibold text-[11px] leading-relaxed">
                الطلب غير مربوط بعميل مسجّل — حصّل كامل المبلغ الآن أو اربط الطلب بعميل أولاً.
              </p>
            ) : creditDirectAllowed ? (
              <>
                <p className="text-muted-foreground text-[11px] leading-relaxed">
                  عميل آجل مؤهّل — يمكنك ترحيل المتبقي لحسابه الآجل مباشرةً ضمن السقف المعتمد دون الحاجة لاعتماد مدير.
                </p>
                {deliveryAddToDebt ? (
                  <div className="flex items-center justify-between rounded bg-card/80 p-2 border border-border">
                    <span className="flex items-center gap-1.5 text-[var(--sem-pos)] font-semibold text-xs">
                      <ShieldCheck aria-hidden className="size-4 shrink-0" />
                      سيُرحَّل المتبقي لذمة العميل الآجل (فاتورة آجلة)
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 text-xs text-muted-foreground"
                      onClick={() => onToggleSelfDebt?.(false)}
                    >
                      تراجع
                    </Button>
                  </div>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-full text-xs font-semibold border-[var(--sem-pos)]/50 text-[var(--sem-pos)]"
                    onClick={() => onToggleSelfDebt?.(true)}
                  >
                    ترحيل المتبقي لذمة العميل (آجل)
                  </Button>
                )}
              </>
            ) : (
              <>
                <p className="text-muted-foreground text-[11px] leading-relaxed">
                  {creditBlockReason ??
                    "وفقاً لسياسة الرقابة المالية، يُمنع تسليم الطلب بمتبقٍ غير مستحصل إلا بعد استيفاء المبلغ كاملاً أو الحصول على اعتماد المسؤول لتحويله إلى ذمة العميل."}
                </p>
                {deliveryMgrApproval || (canSelfApproveDebt && deliveryAddToDebt) ? (
                  <div className="flex items-center justify-between rounded bg-card/80 p-2 border border-border">
                    <span className="flex items-center gap-1.5 text-[var(--sem-pos)] font-semibold text-xs">
                      <ShieldCheck aria-hidden className="size-4 shrink-0" />
                      {canSelfApproveDebt && !deliveryMgrApproval
                        ? "تم تفعيل إضافة المتبقي لذمة العميل بصلاحيتك الإدارية"
                        : "تم اعتماد إضافة المتبقي لذمة العميل"}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 text-xs text-muted-foreground"
                      onClick={canSelfApproveDebt && !deliveryMgrApproval ? () => onToggleSelfDebt?.(false) : onClearMgrApproval}
                    >
                      إلغاء الاعتماد
                    </Button>
                  </div>
                ) : canSelfApproveDebt ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-full text-xs font-semibold"
                    onClick={() => onToggleSelfDebt?.(true)}
                  >
                    إضافة المتبقي لذمة العميل (بصلاحيتي الإدارية)
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-full text-xs font-semibold"
                    onClick={onRequestMgrApproval}
                  >
                    طلب اعتماد المدير لإضافة المتبقي لذمة العميل
                  </Button>
                )}
              </>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
