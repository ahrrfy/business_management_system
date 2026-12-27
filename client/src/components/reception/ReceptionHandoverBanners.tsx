import type { RefObject } from "react";
import { ArrowLeftRight, Banknote, ScanLine } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { ReceptionInlineOpenShiftButton } from "@/components/reception/ReceptionOpenShift";
import { fmtInt } from "@/lib/money";
import { workOrderStatusLabel } from "@shared/workOrderStatus";

export interface HandoverSiblingItem {
  id: number;
  orderNumber: string;
  title: string;
  status: string;
  hasDelivery: boolean;
}

export function ReceptionHandoverScanEmptyState({
  inputRef,
  manualInput,
  setManualInput,
  onLookup,
  hasShift,
  branchId,
  onShiftOpened,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  manualInput: string;
  setManualInput: (val: string) => void;
  onLookup: (code: string) => void;
  hasShift: boolean;
  branchId: number | null;
  onShiftOpened: () => void;
}) {
  return (
    <div className="w-full max-w-lg">
      <div className="rounded-2xl border-2 border-dashed border-[var(--sem-pos)]/45 bg-[var(--sem-pos-bg)] p-6 text-center">
        <ScanLine aria-hidden className="mx-auto size-12 text-[var(--sem-pos)]" />
        <p className="mt-3 text-xl font-extrabold text-[var(--sem-pos)]">امسح باركود الطلب الجاهز</p>
        <p className="mt-1 text-sm text-muted-foreground">
          وجّه الماسح نحو تذكرة الطلب أو الوصل الموحّد أو أدخل الرقم يدوياً
        </p>
        <div className="mt-4 flex gap-2">
          <UnifiedSearchInput
            ref={inputRef}
            value={manualInput}
            onChange={setManualInput}
            onScan={onLookup}
            onSubmit={(val: string) => {
              if (val.trim()) onLookup(val.trim());
            }}
            placeholder="رقم الطلب أو الوصل (Enter للبحث)"
            className="flex-1 h-11 text-center text-base font-bold"
            dir="ltr"
            barcode={true}
            size="lg"
            autoFocus
          />
          <Button size="lg" variant="outline" onClick={() => onLookup(manualInput.trim())} disabled={!manualInput.trim()}>
            بحث
          </Button>
        </div>
      </div>
      {!hasShift && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--sem-warn)]/30 bg-[var(--sem-warn-bg)] p-3 text-sm">
          <p className="font-bold text-[var(--sem-warn)]">
            لا وردية استقبال مفتوحة — افتح ورديتك الآن لتحصيل المبالغ النقدية مباشرةً
          </p>
          <ReceptionInlineOpenShiftButton branchId={branchId} onOpened={onShiftOpened} />
        </div>
      )}
    </div>
  );
}

export function ReceptionHandoverSiblingsBanner<T extends HandoverSiblingItem>({
  readySiblings,
  allSiblings,
  scannedId,
  isWorkOrder,
  busy,
  partialConfirmed,
  onTogglePartialConfirmed,
  onSelectSibling,
}: {
  readySiblings: T[];
  allSiblings: T[];
  scannedId: number;
  isWorkOrder: boolean;
  busy: boolean;
  partialConfirmed: boolean;
  onTogglePartialConfirmed: (next: boolean) => void;
  onSelectSibling: (item: T) => void;
}) {
  const nonReadyOrDeliverySiblings = isWorkOrder
    ? allSiblings.filter((s) => s.id !== scannedId && (s.status !== "READY" || s.hasDelivery))
    : [];

  return (
    <>
      {readySiblings.length > 1 && (
        <Card className="gap-2 p-3 py-3 shadow-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-extrabold text-foreground">بنود جاهزة ضمن نفس الوصل:</span>
            <Badge variant="secondary" className="text-xs">
              {fmtInt(readySiblings.length)} بنود
            </Badge>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {readySiblings.map((item) => {
              const active = isWorkOrder && scannedId === item.id;
              return (
                <Button
                  key={item.id}
                  type="button"
                  size="sm"
                  variant={active ? "default" : "outline"}
                  className="h-8 gap-1.5 text-xs font-bold"
                  disabled={busy}
                  onClick={() => onSelectSibling(item)}
                >
                  <span dir="ltr">#{item.orderNumber}</span>
                  {item.title && <span className="max-w-36 truncate font-normal opacity-90">— {item.title}</span>}
                </Button>
              );
            })}
          </div>
        </Card>
      )}
      {nonReadyOrDeliverySiblings.length > 0 && (
        <div className="rounded-xl border border-[var(--sem-warn)]/45 bg-[var(--sem-warn-bg)] p-3 text-xs space-y-1.5">
          <p className="font-extrabold text-[var(--sem-warn)]">
            تنبيه تسليم جزئي — توجد بنود أخرى على نفس الوصل لم تجهز للاستلام المباشر بعد:
          </p>
          <ul className="list-disc ps-4 text-foreground/90 space-y-0.5">
            {nonReadyOrDeliverySiblings.map((s) => (
              <li key={s.id}>
                <span dir="ltr" className="font-mono font-bold">#{s.orderNumber}</span> — {s.title} (
                {s.hasDelivery ? "مخصّص للتوصيل" : workOrderStatusLabel(s.status)})
              </li>
            ))}
          </ul>
          <label className="flex items-center gap-2 pt-1 font-bold cursor-pointer">
            <input
              type="checkbox"
              checked={partialConfirmed}
              onChange={(e) => onTogglePartialConfirmed(e.target.checked)}
              className="size-4 accent-primary"
            />
            <span>أقرّ تسليم هذا البند الجاهز الآن وبقاء البنود الأخرى في مسارها</span>
          </label>
        </div>
      )}
    </>
  );
}

export function ReceptionHandoverMoneyDestinationNote({
  isSplit,
  splitSummaryText,
  method,
  shiftId,
  cashierName,
}: {
  isSplit: boolean;
  splitSummaryText?: string | null;
  method: string;
  shiftId?: number | null;
  cashierName?: string | null;
}) {
  const shiftLabel = shiftId ? `وردية #${shiftId}${cashierName ? ` (${cashierName})` : ""}` : "وردية الاستقبال النشطة";
  if (isSplit) {
    return (
      <p className="text-2xs leading-relaxed text-muted-foreground">
        <ArrowLeftRight aria-hidden className="me-1 inline size-3.5" />
        تحصيل مقسوم ({splitSummaryText ?? "نقدي + بطاقة"}): النقد يدخل{" "}
        <span className="font-bold underline">درج {shiftLabel}</span>، وحصة البطاقة تدخل{" "}
        <span className="font-bold">حساب البطاقات المصرفية</span>.
      </p>
    );
  }
  return (
    <p className="text-2xs leading-relaxed text-muted-foreground">
      {method === "CASH" ? (
        <>
          <Banknote aria-hidden className="me-1 inline size-3.5" />
          يدخل المبلغ <span className="font-bold underline">درجك في {shiftLabel}</span> نقداً.
        </>
      ) : (
        <>
          {method === "CARD" ? (
            <CardBrandLogos size="xs" className="me-1 align-middle" />
          ) : (
            <ArrowLeftRight aria-hidden className="me-1 inline size-3.5" />
          )}
          يدخل المبلغ <span className="font-bold">حساب البطاقات المصرفية</span> ويُربط بـ {shiftLabel} للمطابقة — لا يدخل درج النقد.
        </>
      )}
    </p>
  );
}
