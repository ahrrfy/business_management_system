import { AlertCircle, CheckCircle2, Ticket, Wallet, Scale } from "lucide-react";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Badge } from "@/components/ui/badge";
import { fmt } from "@/lib/money";
import { cn } from "@/lib/utils";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import type { SalesReturnPortalModel } from "./useSalesReturnPortal";
import { SalesReturnCashDrawers } from "./SalesReturnCashDrawers";
type Props = Pick<
  SalesReturnPortalModel,
  | "salesRefundMethod"
  | "setSalesRefundMethod"
  | "salesCardRef"
  | "setSalesCardRef"
  | "splitCardAmount"
  | "setSplitCardAmount"
  | "splitCashAmount"
  | "setSplitCashAmount"
  | "openDrawersQ"
  | "openDrawers"
  | "selectedShiftId"
  | "setSelectedShiftId"
  | "inspectedInvoice"
  | "salesTotal"
  | "effectiveCashOrCardRefund"
>;
export function SalesReturnSettlementMethods({
  salesRefundMethod,
  setSalesRefundMethod,
  salesCardRef,
  setSalesCardRef,
  splitCardAmount,
  setSplitCardAmount,
  splitCashAmount,
  setSplitCashAmount,
  openDrawersQ,
  openDrawers,
  selectedShiftId,
  setSelectedShiftId,
  inspectedInvoice,
  salesTotal,
  effectiveCashOrCardRefund,
}: Props) {
  return (
    <div className="space-y-2">
      <label className="text-xs font-bold text-foreground">
        طريقة الاسترداد المالي
      </label>
      <div className="space-y-2">
        {/* خيار معادلة الذمم (للفواتير الآجلة أو تصفية الحساب) */}
        <button
          type="button"
          onClick={() => setSalesRefundMethod("CREDIT_OFFSET")}
          className={cn(
            "w-full p-3 rounded-lg border text-right transition-all flex items-center justify-between text-xs cursor-pointer",
            salesRefundMethod === "CREDIT_OFFSET"
              ? "border-[#007AFF] bg-[#007AFF]/[0.08] font-bold text-foreground dark:border-[#0A84FF] dark:bg-[#0A84FF]/[0.14]"
              : "border-border hover:bg-muted/50 text-foreground",
          )}
        >
          <div className="flex items-center gap-2.5">
            <Scale className="size-4 text-primary" />
            <div>
              <div className="flex items-center gap-1.5">
                <span>معادلة ذمم (إنقاص ذمة العميل / تسوية الآجل)</span>
                {inspectedInvoice &&
                  Number(inspectedInvoice.paidAmount || 0) <= 0 && (
                    <Badge
                      variant="outline"
                      className="text-2xs px-1 py-0 border-[var(--sem-pos)]/40 text-[var(--sem-pos)] bg-[var(--sem-pos-bg)]"
                    >
                      موصى به (فاتورة آجلة)
                    </Badge>
                  )}
              </div>
              <div className="text-2xs text-muted-foreground font-normal">
                يُخصم مباشرة من رصيد ذمة العميل في حسابه دون صرف نقد من الدرج
              </div>
            </div>
          </div>
          {salesRefundMethod === "CREDIT_OFFSET" && (
            <CheckCircle2 className="size-4 text-[#007AFF] dark:text-[#0A84FF]" />
          )}
        </button>

        {salesRefundMethod === "CREDIT_OFFSET" && (
          <div className="p-2.5 rounded-lg border border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)]/50 space-y-1.5 text-xs">
            <div className="flex items-center justify-between text-2xs font-bold text-foreground">
              <span className="flex items-center gap-1.5">
                <Scale className="size-3.5 text-[var(--sem-pos)]" />
                تسوية الحساب الآجل للعميل
              </span>
              {inspectedInvoice?.customerBalance != null && (
                <span className="text-2xs text-muted-foreground font-mono">
                  رصيد الذمة الحالي: {fmt(inspectedInvoice.customerBalance)} د.ع
                </span>
              )}
            </div>
            <div className="text-2xs text-muted-foreground">
              {inspectedInvoice ? (
                <span>
                  سيتم إلغاء مديونية الفاتورة بقيمة ({fmt(String(salesTotal))}{" "}
                  د.ع) وتنزيلها ذرياً من رصيد ذمة العميل [
                  {inspectedInvoice.customerName || "العميل"}] دون أي صرف نقد من
                  الدرج.
                </span>
              ) : (
                <span>
                  اختر أو ابحث عن العميل أعلاه لربط المرتجع بحسابه وتخفيض ذمته
                  بمبلغ المرتجع.
                </span>
              )}
            </div>
          </div>
        )}

        <button
          type="button"
          onClick={() => setSalesRefundMethod("CASH")}
          className={cn(
            "w-full p-3 rounded-lg border text-right transition-all flex items-center justify-between text-xs cursor-pointer",
            salesRefundMethod === "CASH"
              ? "border-[#007AFF] bg-[#007AFF]/[0.08] font-bold text-foreground dark:border-[#0A84FF] dark:bg-[#0A84FF]/[0.14]"
              : "border-border hover:bg-muted/50 text-foreground",
          )}
        >
          <div className="flex items-center gap-2.5">
            <Wallet className="size-4 text-primary" />
            <div>
              <div className="flex items-center gap-1.5">
                <span>صرف نقدي كاش (من الصندوق)</span>
                {inspectedInvoice &&
                  Number(inspectedInvoice.paidAmount || 0) <= 0 && (
                    <Badge
                      variant="destructive"
                      className="text-2xs px-1 py-0"
                    >
                      غير متاح (المدفوع 0 د.ع)
                    </Badge>
                  )}
              </div>
              <div className="text-2xs text-muted-foreground font-normal">
                يصرف نقداً ويُسجل كحركة خروج نقد من الدرج
              </div>
            </div>
          </div>
          {salesRefundMethod === "CASH" && (
            <CheckCircle2 className="size-4 text-[#007AFF] dark:text-[#0A84FF]" />
          )}
        </button>

        {salesRefundMethod === "CASH" &&
          inspectedInvoice &&
          Number(inspectedInvoice.paidAmount || 0) <= 0 && (
            <div className="p-2 rounded border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-foreground text-2xs flex items-start gap-1.5">
              <AlertCircle className="size-3.5 shrink-0 mt-0.5 text-[var(--sem-warn)]" />
              <span>
                تنبيه محاسبي: الفاتورة آجلة بالكامل (المدفوع 0 د.ع). لا يمكن صرف
                نقد من الدرج لعميل لم يدفع. يرجى اختيار [معادلة ذمم] لتسوية رصيد
                العميل.
              </span>
            </div>
          )}

        {salesRefundMethod === "CASH" && (
          <SalesReturnCashDrawers
            {...{
              openDrawersQ,
              openDrawers,
              selectedShiftId,
              setSelectedShiftId,
              effectiveCashOrCardRefund,
            }}
          />
        )}

        <button
          type="button"
          onClick={() => setSalesRefundMethod("CARD")}
          className={cn(
            "w-full p-3 rounded-lg border text-right transition-all flex items-center justify-between text-xs cursor-pointer",
            salesRefundMethod === "CARD"
              ? "border-[#007AFF] bg-[#007AFF]/[0.08] font-bold text-foreground dark:border-[#0A84FF] dark:bg-[#0A84FF]/[0.14]"
              : "border-border hover:bg-muted/50 text-foreground",
          )}
        >
          <div className="flex items-center gap-2.5">
            <CardBrandLogos size="sm" />
            <div>
              <div>استرداد بنكي / بطاقة</div>
              <div className="text-2xs text-muted-foreground font-normal">
                إرجاع للبطاقة البنكية مع تسجيل المرجع
              </div>
            </div>
          </div>
          {salesRefundMethod === "CARD" && (
            <CheckCircle2 className="size-4 text-[#007AFF] dark:text-[#0A84FF]" />
          )}
        </button>

        {salesRefundMethod === "CARD" && (
          <div className="pr-4 pl-1">
            <Input
              aria-label="رقم مرجع العملية بالبطاقة"
              value={salesCardRef}
              onChange={(e) => setSalesCardRef(e.target.value)}
              placeholder="رقم مرجع العملية بالبطاقة (اختياري)..."
              className="h-8 text-xs font-mono"
            />
          </div>
        )}

        {inspectedInvoice &&
          Number(inspectedInvoice.cashRefundCap ?? 0) > 0 &&
          Number(inspectedInvoice.cardRefundCap ?? 0) > 0 && (
            <>
              <button
                type="button"
                onClick={() => setSalesRefundMethod("SPLIT")}
                className={cn(
                  "w-full p-3 rounded-lg border text-right transition-all flex items-center justify-between text-xs cursor-pointer",
                  salesRefundMethod === "SPLIT"
                    ? "border-[#007AFF] bg-[#007AFF]/[0.08] font-bold text-foreground dark:border-[#0A84FF] dark:bg-[#0A84FF]/[0.14]"
                    : "border-border hover:bg-muted/50 text-foreground",
                )}
              >
                <div className="flex items-center gap-2.5">
                  <Wallet className="size-4 text-primary" />
                  <div>
                    <div className="flex items-center gap-1.5">
                      <span>استرداد مقسوم: نقدي + بطاقة</span>
                      <Badge
                        variant="outline"
                        className="text-2xs px-1 py-0 border-[var(--sem-pos)]/40 text-[var(--sem-pos)]"
                      >
                        فاتورة مقسومة الدفع
                      </Badge>
                    </div>
                    <div className="text-2xs text-muted-foreground font-normal">
                      ردّ حصة البطاقة للبطاقة الأصلية والباقي نقداً من الدرج في خطوة واحدة
                    </div>
                  </div>
                </div>
                {salesRefundMethod === "SPLIT" && (
                  <CheckCircle2 className="size-4 text-[#007AFF] dark:text-[#0A84FF]" />
                )}
              </button>
              {salesRefundMethod === "SPLIT" && (
                <div className="space-y-2 rounded-lg border bg-muted/20 p-2.5 text-xs">
                  <div className="grid grid-cols-2 gap-2">
                    <label className="space-y-1">
                      <span className="text-2xs font-bold">
                        حصة البطاقة (أقصى {fmt(inspectedInvoice.cardRefundCap)} د.ع)
                      </span>
                      <MoneyInput
                        dir="ltr"
                        value={splitCardAmount}
                        onChange={(nextCard) => {
                          setSplitCardAmount(nextCard);
                          const n = Number(nextCard || 0);
                          if (Number.isFinite(n) && n >= 0) {
                            const rem = Math.max(0, Number((effectiveCashOrCardRefund - n).toFixed(2)));
                            setSplitCashAmount(String(rem));
                          }
                        }}
                        className="h-8 text-xs font-mono"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-2xs font-bold">حصة النقد من الدرج</span>
                      <MoneyInput
                        dir="ltr"
                        value={splitCashAmount}
                        onChange={setSplitCashAmount}
                        className="h-8 text-xs font-mono"
                      />
                    </label>
                  </div>
                  <Input
                    aria-label="رقم مرجع عملية الاسترداد بالبطاقة"
                    value={salesCardRef}
                    onChange={(e) => setSalesCardRef(e.target.value)}
                    placeholder="رقم مرجع عملية الاسترداد بالبطاقة (مطلوب)..."
                    className="h-8 text-xs font-mono"
                    dir="ltr"
                  />
                  <SalesReturnCashDrawers
                    {...{
                      openDrawersQ,
                      openDrawers,
                      selectedShiftId,
                      setSelectedShiftId,
                      effectiveCashOrCardRefund: Number(splitCashAmount || 0),
                    }}
                  />
                </div>
              )}
            </>
          )}

        <button
          type="button"
          onClick={() => setSalesRefundMethod("STORE_CREDIT")}
          className={cn(
            "w-full p-3 rounded-lg border text-right transition-all flex items-center justify-between text-xs cursor-pointer",
            salesRefundMethod === "STORE_CREDIT"
              ? "border-[#007AFF] bg-[#007AFF]/[0.08] font-bold text-foreground dark:border-[#0A84FF] dark:bg-[#0A84FF]/[0.14]"
              : "border-border hover:bg-muted/50 text-foreground",
          )}
        >
          <div className="flex items-center gap-2.5">
            <Ticket className="size-4 text-primary" />
            <div>
              <div>رصيد متجر</div>
              <div className="text-2xs text-muted-foreground font-normal">
                إيداع رصيد بحساب العميل للمشتريات القادمة
              </div>
            </div>
          </div>
          {salesRefundMethod === "STORE_CREDIT" && (
            <CheckCircle2 className="size-4 text-[#007AFF] dark:text-[#0A84FF]" />
          )}
        </button>
      </div>
    </div>
  );
}
