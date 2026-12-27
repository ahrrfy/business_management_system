import { AlertCircle, AlertTriangle, CheckCircle2, Coins, Landmark } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { fmt } from "@/lib/money";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { SALES_RETURN_TREASURY_CHOICE } from "./salesReturnPortalTypes";
import type { SalesReturnPortalModel } from "./useSalesReturnPortal";

type Props = Pick<
  SalesReturnPortalModel,
  | "openDrawersQ"
  | "openDrawers"
  | "selectedShiftId"
  | "setSelectedShiftId"
  | "effectiveCashOrCardRefund"
>;
export function SalesReturnCashDrawers({
  openDrawersQ,
  openDrawers,
  selectedShiftId,
  setSelectedShiftId,
  effectiveCashOrCardRefund,
}: Props) {
  const me = trpc.auth.me.useQuery();
  const canUseTreasury = Boolean(
    me.data?.role === "admin" ||
      me.data?.role === "manager" ||
      me.data?.isOwner,
  );
  const treasurySelected = selectedShiftId === SALES_RETURN_TREASURY_CHOICE;
  return (
    <div className="p-2.5 rounded-lg border border-border bg-muted/25 space-y-2">
      <div className="flex items-center justify-between text-2xs font-bold text-foreground">
        <span className="flex items-center gap-1.5">
          <Coins className="size-3.5 text-[var(--sem-pos)]" />
          اختيار درج النقدية للصرف (الوردية) أو خزينة الفرع
        </span>
        {openDrawers.length > 0 && (
          <span className="text-2xs text-muted-foreground font-normal font-mono">
            {openDrawers.length} درج متاح
          </span>
        )}
      </div>

      {openDrawersQ.isLoading ? (
        <div className="text-2xs text-muted-foreground p-2 text-center">
          جاري فحص أدراج النقدية المفتوحة...
        </div>
      ) : openDrawers.length === 0 && !canUseTreasury ? (
        <div className="p-2.5 rounded border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-foreground text-2xs flex items-start gap-2">
          <AlertTriangle className="size-4 shrink-0 text-[var(--sem-warn)] mt-0.5" />
          <div>
            <div className="font-bold">لا توجد وردية كاشير مفتوحة حاليا</div>
            <div className="text-2xs text-muted-foreground">
              يجب فتح وردية في هذا الفرع لصرف النقد، أو اختيار طريقة استرداد
              أخرى كالبطاقة أو رصيد المتجر أو معادلة الذمم.
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-1.5 max-h-56 overflow-y-auto">
          {openDrawers.map((dr) => {
            const isSelected = dr.shiftId === selectedShiftId;
            const hasVisibleCash = dr.expectedCash != null;
            const isLow = hasVisibleCash
              ? Number(dr.expectedCash) < effectiveCashOrCardRefund
              : (dr as { sufficient?: boolean }).sufficient === false;
            const isSourceShift = Boolean(
              (dr as { isSourceShift?: boolean }).isSourceShift,
            );
            const shiftTypeLabel =
              dr.shiftType === "RETAIL"
                ? "تجزئة"
                : dr.shiftType === "RECEPTION"
                  ? "استقبال"
                  : dr.shiftType === "PRINT_SERVICES"
                    ? "طباعة"
                    : dr.shiftType;

            return (
              <button
                key={dr.shiftId}
                type="button"
                onClick={() => setSelectedShiftId(dr.shiftId)}
                className={cn(
                  "w-full p-2 rounded-md border text-right transition-all flex flex-col gap-1 cursor-pointer text-xs",
                  isSelected
                    ? "border-[#007AFF] bg-card ring-1 ring-[#007AFF]/50 dark:border-[#0A84FF] dark:ring-[#0A84FF]/50 font-bold shadow-xs"
                    : "border-border/70 hover:bg-background/80 bg-background/50 text-foreground",
                )}
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 flex-wrap font-bold">
                    <span>
                      وردية #{dr.shiftId} — {dr.userName}
                    </span>
                    <Badge
                      variant="outline"
                      className="text-2xs py-0 px-1 font-normal"
                    >
                      {shiftTypeLabel}
                    </Badge>
                    {dr.isMine && (
                      <Badge className="text-2xs py-0 px-1 bg-primary text-primary-foreground hover:bg-primary/90 font-normal">
                        درجي
                      </Badge>
                    )}
                    {isSourceShift && (
                      <Badge variant="secondary" className="text-2xs py-0 px-1 font-bold">
                        وردية قبض الفاتورة
                      </Badge>
                    )}
                  </div>
                  {isSelected && (
                    <CheckCircle2 className="size-3.5 text-[#007AFF] dark:text-[#0A84FF]" />
                  )}
                </div>
                {hasVisibleCash && (
                  <div className="flex items-center justify-between text-2xs font-normal">
                    <span className="text-muted-foreground">النقد بالدرج:</span>
                    <span
                      className={cn(
                        "font-mono font-bold",
                        isLow
                          ? "text-[var(--sem-warn)]"
                          : "text-money-positive",
                      )}
                    >
                      {fmt(dr.expectedCash)} د.ع
                    </span>
                  </div>
                )}
                {isLow && isSelected && (
                  <div className="text-2xs text-[var(--sem-warn)] flex items-center gap-1">
                    <AlertCircle className="size-3 shrink-0" />
                    <span>
                      تنبيه: النقد بالدرج أقل من صافي مبلغ المرتجع (
                      {fmt(String(effectiveCashOrCardRefund))} د.ع)
                    </span>
                  </div>
                )}
              </button>
            );
          })}

          {canUseTreasury && (
            <button
              type="button"
              onClick={() => setSelectedShiftId(SALES_RETURN_TREASURY_CHOICE)}
              className={cn(
                "w-full p-2 rounded-md border text-right transition-all flex flex-col gap-1 cursor-pointer text-xs",
                treasurySelected
                  ? "border-[#007AFF] bg-card ring-1 ring-[#007AFF]/50 dark:border-[#0A84FF] dark:ring-[#0A84FF]/50 font-bold shadow-xs"
                  : "border-border/70 hover:bg-background/80 bg-background/50 text-foreground",
              )}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 font-bold">
                  <Landmark className="size-3.5 text-primary" />
                  <span>خزينة الفرع الإدارية</span>
                  <Badge variant="outline" className="text-2xs py-0 px-1 font-normal">
                    صلاحية إدارية
                  </Badge>
                </div>
                {treasurySelected && (
                  <CheckCircle2 className="size-3.5 text-[#007AFF] dark:text-[#0A84FF]" />
                )}
              </div>
              <div className="text-2xs font-normal text-muted-foreground">
                يصرف الاسترداد النقدي من خزينة الفرع مباشرة دون تقييد بدرج وردية.
              </div>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
