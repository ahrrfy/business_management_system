import { trpc } from "@/lib/trpc";

export function InvoicePaymentRailMeta({
  isSplit,
  splitSummaryAr,
  payMethod,
  isInTransitConsignment,
  consignmentNumber,
  confirmInTransitCounter,
  onToggleInTransitCounter,
}: {
  isSplit: boolean;
  splitSummaryAr?: string | null;
  payMethod: string;
  isInTransitConsignment: boolean;
  consignmentNumber?: string | null;
  confirmInTransitCounter: boolean;
  onToggleInTransitCounter: (next: boolean) => void;
}) {
  const shift = trpc.shifts.current.useQuery({}, { retry: false });
  const me = trpc.auth.me.useQuery();
  const shiftLabel = shift.data?.id
    ? `درج وردية #${shift.data.id}${me.data?.name ? ` (${me.data.name})` : ""}`
    : "درج الوردية المفتوحة";

  return (
    <div className="md:col-span-3 space-y-2">
      <div className="rounded-md border border-primary/25 bg-primary/5 px-3 py-1.5 text-xs">
        وجهة التحصيل:{" "}
        <span className="font-bold">
          {isSplit
            ? `${shiftLabel} + حساب البطاقات المصرفية (${splitSummaryAr ?? "نقدي + بطاقة"})`
            : payMethod === "CASH"
              ? `${shiftLabel} (نقداً)`
              : payMethod === "CARD"
                ? "حساب البطاقات المصرفية (الماستر)"
                : "حساب التحويلات والمحافظ المعتمدة"}
        </span>
      </div>
      {isInTransitConsignment && (
        <div className="rounded-md border border-[var(--sem-warn)]/45 bg-[var(--sem-warn-bg)] p-2.5 text-xs space-y-1.5">
          <p className="font-extrabold text-[var(--sem-warn)]">
            تنبيه: الفاتورة مرتبطة بطرد توصيل بالطريق{consignmentNumber ? ` (#${consignmentNumber})` : ""}
          </p>
          <p className="text-foreground/85">
            التحصيل المباشر بالفرع أثناء وجود الطرد بيد المندوب يُخفّض المبلغ المطلوب من المندوب تلقائياً لمنع الازدواج.
          </p>
          <label className="flex items-center gap-2 font-bold cursor-pointer">
            <input
              type="checkbox"
              checked={confirmInTransitCounter}
              onChange={(e) => onToggleInTransitCounter(e.target.checked)}
              className="size-4 accent-primary"
            />
            <span>أؤكّد استلام الدفعة بالفرع مباشرةً وإبلاغ المندوب بتحديث المتبقي</span>
          </label>
        </div>
      )}
    </div>
  );
}
