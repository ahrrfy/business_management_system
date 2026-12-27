import { useEffect, useRef, useState } from "react";
import {
  FileText,
  Image as ImageIcon,
  Layers,
  Minus,
  Package,
  Pencil,
  Percent,
  Plus,
  Ruler,
  ShoppingCart,
  Trash2,
  Truck,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { D, fmt, formatQuantity, round2 } from "@/lib/money";
import { cn } from "@/lib/utils";
import { trpc } from "@/lib/trpc";
import { variantDisplayName } from "@shared/variantDisplay";
import { canAddPlainCustomizationPiece } from "./cartCustomization";
import {
  buildStockState,
  canCarryReceptionRecipeSelections,
  customLineGrand,
  discountAmountToPct,
  discountPctToAmount,
  formatDiscountPct,
  effectivePrice,
  isCustomKind,
  lineTotal,
  officialReceptionPromoInfo,
  type CartLine,
  type PosRow,
} from "./cartMath";

/**
 * جسم سلّة الاستقبال (الجدول + ذيل المجموع) — نُقل حرفياً من Reception.tsx (تفكيك §١٣ ش١)
 * بصفر تغيير سلوكي. كل الحالة ملك الصفحة؛ الاستدعاءات المباشرة استُبدلت بـprops مقابلة.
 */
export interface CartTableProps {
  branchId: number;
  customerId?: number | null;
  cart: CartLine[]; selKey: string | null; onSelect: (key: string) => void;
  discountFor: string | null; setDiscountFor: (k: string | null) => void;
  isElevated: boolean;
  /** الصفحة تقرّر مسار الاعتماد (>١٠٪ لغير المرتفع ⇒ حوار المدير). */
  onApplyDiscount: (lineKey: string, pct: number | null) => void;
  changeQty: (key: string, delta: number) => void;
  setQty: (key: string, qty: number) => void;
  removeRow: (key: string) => void;
  onEditCustomization: (row: PosRow, editingKey: string) => void;
  onAddPlainCustomizationPiece: (lineKey: string) => void;
  grandTotal: number; cartCount: number;
  /** ٢٣/٨ (Codex P2) — عدّادُ إضافةٍ صريحٌ من الأب يزيد فقط عند `addRow` (لا عند حذف/تعديل كمّية
   *  ولا عند تحميل مسوّدة). يشغّل التمريرَ إلى السطر المُدرَج/المزاد، بلا اعتماد على تغيّر الطول. */
  addTick: number;
  effectiveTier?: "RETAIL" | "WHOLESALE" | "GOVERNMENT";
  onUnitChange?: (lineKey: string, newRow: PosRow) => void;
  onChangeRecipeSelections?: (line: CartLine) => void;
  customizableVariantIds?: ReadonlySet<number>;
}

function UnitSelector({
  branchId,
  customerId,
  variantId,
  currentUnitId,
  currentUnitName,
  tier = "RETAIL",
  disabled,
  onUnitChange,
}: {
  branchId: number;
  customerId?: number | null;
  variantId: number;
  currentUnitId: number;
  currentUnitName: string;
  tier?: "RETAIL" | "WHOLESALE" | "GOVERNMENT";
  disabled?: boolean;
  onUnitChange?: (newRow: PosRow) => void;
}) {
  const unitsQ = trpc.catalog.variantUnits.useQuery(
    { variantId, branchId, tier, customerId: customerId ?? undefined },
    { enabled: variantId > 0 && !!onUnitChange, staleTime: 60_000 }
  );

  const units = unitsQ.data ?? [];
  if (!onUnitChange || units.length <= 1) {
    return <span className="text-xs font-semibold text-muted-foreground">{currentUnitName}</span>;
  }

  return (
    <select
      aria-label="وحدة القياس"
      value={currentUnitId}
      disabled={disabled}
      data-compact-control=""
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => {
        const id = Number(e.target.value);
        const match = units.find((u) => u.productUnitId === id);
        if (match) onUnitChange(match);
      }}
      className="h-7 max-w-[110px] rounded border border-border bg-card px-1 text-xs font-extrabold text-foreground outline-none transition-colors hover:border-primary focus:border-primary"
      title="تبديل وحدة القياس للصنف مع رفع السعر والمخزون تلقائياً"
    >
      {units.map((u) => (
        <option key={u.productUnitId} value={u.productUnitId}>
          {u.unitName} ({u.conversionFactor} وحدة)
        </option>
      ))}
    </select>
  );
}

export function CartTable({
  branchId,
  customerId,
  cart, selKey, onSelect,
  discountFor, setDiscountFor,
  isElevated,
  onApplyDiscount,
  changeQty, setQty, removeRow,
  onEditCustomization,
  onAddPlainCustomizationPiece,
  grandTotal, cartCount,
  addTick,
  effectiveTier = "RETAIL",
  onUnitChange,
  onChangeRecipeSelections,
  customizableVariantIds,
}: CartTableProps) {
  // ٢٣/٨ — تمريرٌ تلقائيّ للسطر المُدرَج/المزاد كمّياً (بلاغ المالك «لا يظهر آخر منتجٍ مضاف»):
  // كاشير الاستقبال يضبط `selKey` على السطر الفعّال في `addRow`/المسح؛ يكفي أن يتّبع الجدولُ
  // ذلك المرجع لتُلغى الحاجة للتمرير اليدويّ. `block: nearest` يمنع القفزة إن كان الصفّ ظاهراً.
  //
  // ٢٣/٨ (Codex P2): الاعتماد على `cart.length` كان يعيد تشغيلَ التأثير عند حذف صفٍّ آخر
  // ⇒ يقفز الجدولُ إلى السطر المُحدَّد الآن (ولو كان بعيداً) بغير قصد الكاشير. وإعادةُ مسح
  // نفس السطر المحدَّد لا تُغيّر selKey ولا الطول ⇒ لا تمرير رغم أنّه الحدث الذي يطلبه الكاشير.
  // الحلّ: عدّاد `addTick` صريحٌ من الأب يزيد **فقط** عند فعل الإضافة — يشمل رفع الكمية على السطر
  // ذاته. الحذف/تعديل الكمية/تحميل المسوّدة كلّها لا تحرّكه.
  const selectedRowRef = useRef<HTMLTableRowElement | null>(null);
  useEffect(() => {
    if (!selKey) return;
    const raf = requestAnimationFrame(() => {
      selectedRowRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    });
    return () => cancelAnimationFrame(raf);
  }, [addTick]);
  const variantIds = Array.from(new Set(cart.filter((line) => !line.custom && !line.row.isService).map((line) => line.row.variantId)));
  const allocationsQ = trpc.reservations.activeAllocations.useQuery(
    { branchId, variantIds },
    { enabled: variantIds.length > 0, staleTime: 15_000 },
  );
  const allocationsByVariant = new Map<number, NonNullable<typeof allocationsQ.data>>();
  for (const allocation of allocationsQ.data ?? []) {
    const list = allocationsByVariant.get(allocation.variantId) ?? [];
    list.push(allocation);
    allocationsByVariant.set(allocation.variantId, list);
  }
  return (
    <>
      <div className="flex-1 overflow-y-auto">
        {cart.length === 0 ? (
          <div className="grid h-full place-items-center px-4 py-10 text-center text-muted-foreground">
            <div>
              <ShoppingCart aria-hidden className="mx-auto size-10 opacity-40" />
              <div className="mt-2 text-sm font-bold">السلة فارغة</div>
              <div className="mt-1 text-xs">امسح الباركود، ابحث عن منتج، أو أضف خدمة/أمر شغل</div>
            </div>
          </div>
        ) : (
          <table className="w-full border-collapse text-sm">
            <thead className="sticky top-0 bg-muted/50 text-2xs text-muted-foreground">
              <tr>
                <th className="w-8 px-2 py-2 text-center font-bold">#</th>
                <th className="px-2 py-2 text-right font-bold">المنتج</th>
                <th className="w-14 px-1 py-2 text-center font-bold">الوحدة</th>
                <th className="w-24 px-1 py-2 text-center font-bold">السعر</th>
                <th className="w-16 px-1 py-2 text-center font-bold">المخزون</th>
                <th className="w-32 px-1 py-2 text-center font-bold">الكمية</th>
                <th className="w-24 px-1 py-2 text-center font-bold">الإجمالي</th>
                <th className="w-8 px-1 py-2" />
              </tr>
            </thead>
            <tbody>
              {(() => {
                const stockState = buildStockState(cart);
                return cart.map((l, idx) => {
                const isCustom = isCustomKind(l);
                const total = isCustom ? customLineGrand(l) : lineTotal(l);
                const selected = selKey === l.key;
                const stock = stockState(l);
                const allocations = allocationsByVariant.get(l.row.variantId) ?? [];
                return (
                  <tr
                    key={l.key}
                    ref={selected ? selectedRowRef : undefined}
                    onClick={() => onSelect(l.key)}
                    className={cn(
                      "cursor-pointer border-b align-top",
                      isCustom
                        ? "border-s-[3px] border-s-[var(--chan-reception)]"
                        : stock.isOut
                          ? "border-s-[3px] border-s-destructive bg-destructive/5"
                          : stock.isShort
                            ? "border-s-[3px] border-s-[var(--sem-warn)] bg-[var(--sem-warn-bg)]"
                            : "border-s-[3px] border-s-[var(--sem-pos)]",
                      selected && "bg-primary/5",
                    )}
                  >
                    <td className="px-2 py-1.5 text-center text-xs font-bold text-muted-foreground">{idx + 1}</td>
                    <td className="px-2 py-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={cn(
                            "rounded-full px-2 py-0.5 text-2xs font-black",
                            l.digital
                              ? "bg-[var(--sem-info-bg)] text-[var(--sem-info)]"
                              : isCustom
                                ? "bg-[var(--chan-reception-bg)] text-[var(--chan-reception)]"
                                : "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]",
                          )}
                        >
                          {l.digital ? "بطاقة رقمية" : isCustom ? "تخصيص" : "جاهز"}
                        </span>
                        <span className="text-sm font-extrabold">
                          {isCustom ? l.custom!.title : variantDisplayName(l.row)}
                        </span>
                        <span className="text-xs text-muted-foreground" dir="ltr">{l.row.sku}</span>
                        {(() => {
                          const promoInfo = officialReceptionPromoInfo(l);
                          if (!promoInfo || !promoInfo.promoDiscountD.gt(0)) return null;
                          return (
                            <span className="inline-flex items-center gap-1 rounded-md border border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)] px-2 py-0.5 text-2xs font-extrabold text-[var(--sem-pos)]">
                              {promoInfo.promotionName ?? "عرض ترويجي"} · خصم {fmt(promoInfo.promoDiscountD.toNumber())}
                            </span>
                          );
                        })()}
                        {!isCustom && l.row.allowBackorder && (l.row.availableBase ?? 0) <= 0 && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-[var(--sem-warn)] px-2 py-0.5 text-2xs font-extrabold text-background">
                            يُباع بالطلب — يُورَّد لاحقاً
                          </span>
                        )}
                        {!isCustom && stock.isOut && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-destructive px-2 py-0.5 text-2xs font-extrabold text-destructive-foreground">
                            نافذ — لا مخزون
                          </span>
                        )}
                        {!isCustom && stock.isShort && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-[var(--sem-warn)] px-2 py-0.5 text-2xs font-extrabold text-background">
                            {stock.availInUnit === 0
                              ? "لا يكفي لوحدة"
                              : `المتاح ${formatQuantity(stock.availInUnit)} فقط`}
                          </span>
                        )}
                      </div>
                      {!isCustom && !l.row.isService && (
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-muted-foreground">
                          <span>فعلي {formatQuantity(l.row.stockBase ?? 0)}</span>
                          <span className={(l.row.reservedBase ?? 0) > 0 ? "font-bold text-[var(--sem-warn)]" : ""}>
                            محجوز {formatQuantity(l.row.reservedBase ?? 0)}
                          </span>
                          <span className="font-bold">متاح {formatQuantity(l.row.availableBase ?? l.row.stockBase ?? 0)}</span>
                        </div>
                      )}
                      {allocations.length > 0 && (
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {allocations.map((allocation) => (
                            <span
                              key={allocation.reservationId}
                              className="rounded border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-1.5 py-0.5 text-2xs font-bold text-[var(--sem-warn)]"
                            >
                              حجز باسم {allocation.customerName} · {formatQuantity(allocation.remainingBase)} وحدة أساس
                            </span>
                          ))}
                        </div>
                      )}
                      {!isCustom && canCarryReceptionRecipeSelections(l) && (l.recipeSelections?.length || (customizableVariantIds?.has(l.row.variantId) && onChangeRecipeSelections)) && (
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          {(l.recipeSelections ?? []).map((sel) => (
                            <span
                              key={`${sel.recipeLineId}-${sel.variantId}`}
                              className="inline-flex items-center gap-1 rounded-md border bg-card px-2 py-0.5 text-2xs font-bold"
                            >
                              {sel.colorHex ? (
                                <span
                                  aria-hidden
                                  className="size-2.5 rounded-full border border-black/20 shrink-0"
                                  style={{ backgroundColor: sel.colorHex }}
                                />
                              ) : null}
                              <span>{sel.materialName ? `${sel.materialName}: ` : ""}{sel.label || sel.color || `#${sel.variantId}`}</span>
                            </span>
                          ))}
                          {onChangeRecipeSelections && customizableVariantIds?.has(l.row.variantId) && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onChangeRecipeSelections(l);
                              }}
                              className="inline-flex items-center rounded-md border border-dashed border-primary/50 px-2 py-0.5 text-2xs font-semibold text-primary hover:bg-primary/5"
                            >
                              تغيير اللون
                            </button>
                          )}
                        </div>
                      )}
                      {isCustom && (
                        <div className="mt-2 rounded-lg border border-[var(--chan-reception)]/30 bg-[var(--chan-reception-bg)] p-2.5">
                          <div className="flex flex-wrap gap-1.5">
                            {(canCarryReceptionRecipeSelections(l) ? (l.custom!.recipeSelections ?? []) : []).map((sel) => (
                              <span
                                key={`${sel.recipeLineId}-${sel.variantId}`}
                                className="inline-flex items-center gap-1 rounded-md border bg-card px-2 py-0.5 text-2xs font-bold"
                              >
                                {sel.colorHex ? (
                                  <span
                                    aria-hidden
                                    className="size-2.5 rounded-full border border-black/20 shrink-0"
                                    style={{ backgroundColor: sel.colorHex }}
                                  />
                                ) : null}
                                <span>{sel.materialName ? `${sel.materialName}: ` : ""}{sel.label || sel.color || `#${sel.variantId}`}</span>
                              </span>
                            ))}
                            {l.custom!.size && (
                              <span className="inline-flex items-center gap-1 rounded-md border bg-card px-2 py-0.5 text-2xs font-bold">
                                <Ruler aria-hidden className="size-3" /> {l.custom!.size}
                              </span>
                            )}
                            {l.custom!.material && (
                              <span className="inline-flex items-center gap-1 rounded-md border bg-card px-2 py-0.5 text-2xs font-bold">
                                <Layers aria-hidden className="size-3" /> {l.custom!.material}
                              </span>
                            )}
                            {l.custom!.dueDate && (
                              <span className="inline-flex items-center gap-1 rounded-md border bg-card px-2 py-0.5 text-2xs font-bold" dir="ltr">
                                {l.custom!.dueDate}
                              </span>
                            )}
                            {l.custom!.hasDelivery && (
                              <span className="inline-flex items-center gap-1 rounded-md border bg-card px-2 py-0.5 text-2xs font-bold">
                                <Truck aria-hidden className="size-3" /> توصيل
                                {Number(l.custom!.deliveryCost) > 0 && (
                                  <span dir="ltr">+{fmt(l.custom!.deliveryCost)}</span>
                                )}
                              </span>
                            )}
                            <span
                              className={cn(
                                "rounded-md border px-2 py-0.5 text-2xs font-bold",
                                l.custom!.priority === "URGENT" && "bg-destructive/10 text-destructive border-destructive/30",
                                l.custom!.priority === "NORMAL" && "bg-[var(--sem-info)]/10 text-[var(--sem-info)] border-[var(--sem-info)]/30",
                                l.custom!.priority === "LOW" && "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)] border-[var(--sem-pos)]/30",
                              )}
                            >
                              {l.custom!.priority === "URGENT" ? "عاجل" : l.custom!.priority === "NORMAL" ? "عادي" : "منخفض"}
                            </span>
                          </div>
                          {l.custom!.customizationText && (
                            <div className="mt-2 line-clamp-2 inline-flex items-start gap-1 text-2xs leading-relaxed text-muted-foreground">
                              <FileText aria-hidden className="size-3 mt-0.5 flex-shrink-0" />
                              <span>{l.custom!.customizationText}</span>
                            </div>
                          )}
                          <p className="mt-2 text-2xs text-muted-foreground">
                            قطع مخصصة: {formatQuantity(l.qty)} · أجرة التخصيص للقطعة: {fmt(l.custom!.unitPrice)} د.ع
                          </p>
                          {l.customBasePrice === null && !l.manualService && <p className="mt-1 text-xs text-muted-foreground">سعر المسودة القديمة غير مفصول؛ أضف القطعة الجاهزة من البحث</p>}
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs inline-flex items-center gap-1"
                              onClick={(e) => {
                                e.stopPropagation();
                                onEditCustomization(l.row, l.key);
                              }}
                            >
                              <Pencil aria-hidden className="size-3" /> تعديل التخصيص
                            </Button>
                            {canAddPlainCustomizationPiece(l) && (
                              <Button type="button" size="sm" variant="outline" className="h-7 text-xs inline-flex items-center gap-1"
                                onClick={(e) => { e.stopPropagation(); onAddPlainCustomizationPiece(l.key); }}
                                title={l.qty > 1 ? "نقل قطعة واحدة إلى صف جاهز وإلغاء أجرة تخصيصها" : "إضافة قطعة أخرى من المنتج نفسه بسعره دون أجرة تخصيص"}
                              >
                                <Package aria-hidden className="size-3" /> {l.qty > 1 ? "فصل قطعة بلا تخصيص" : "إضافة قطعة جاهزة"}
                              </Button>
                            )}
                            <span className="inline-flex items-center gap-1 rounded-md border bg-card px-2 py-1 text-2xs font-bold text-muted-foreground">
                              <ImageIcon aria-hidden className="size-3" /> صور: {l.custom!.designImages.length}
                            </span>
                          </div>
                        </div>
                      )}
                    </td>
                    <td className="px-1 py-1.5 text-center text-xs text-muted-foreground">
                      {isCustom || l.digital ? (
                        <span>{l.row.unitName}</span>
                      ) : (
                        <UnitSelector
                          branchId={branchId}
                          customerId={customerId}
                          variantId={l.row.variantId}
                          currentUnitId={l.row.productUnitId}
                          currentUnitName={l.row.unitName}
                          tier={effectiveTier}
                          onUnitChange={onUnitChange ? (newRow) => onUnitChange(l.key, newRow) : undefined}
                        />
                      )}
                    </td>
                    <td className="px-1 py-1.5 text-center text-xs tabular-nums" dir="ltr">
                      {l.digital ? (
                        <span>{fmt(effectivePrice(l))}</span>
                      ) : (
                        <div className="relative inline-block">
                          <button
                            type="button"
                            data-compact-control=""
                            onClick={(e) => { e.stopPropagation(); setDiscountFor(discountFor === l.key ? null : l.key); }}
                            className={cn(
                              "inline-flex min-h-[28px] items-center gap-1 rounded-md border px-1.5 tabular-nums transition-colors hover:bg-muted",
                              l.disc
                                ? "border-[var(--sem-warn)] bg-[var(--sem-warn-bg)] font-bold text-[var(--sem-warn)]"
                                : "border-dashed border-primary/40 text-foreground hover:border-primary",
                            )}
                            title={l.disc ? "تعديل خصم السطر" : "انقر لإضافة خصم على هذا البند"}
                            aria-label={`سعر السطر ${fmt(effectivePrice(l))} — ${l.disc ? "تعديل خصم" : "أضِف خصماً"}`}
                          >
                            <span>{fmt(effectivePrice(l))}</span>
                            {l.disc ? (
                              <span className="text-2xs font-bold text-[var(--sem-warn)]">−{formatDiscountPct(l.disc)}%</span>
                            ) : (
                              <Percent aria-hidden className="size-2.5 text-primary/70" strokeWidth={2.5} />
                            )}
                          </button>
                          {discountFor === l.key && (
                            <LineDiscountPopover
                              line={l}
                              isElevated={isElevated}
                              onApply={(pct) => {
                                onApplyDiscount(l.key, pct);
                                setDiscountFor(null);
                              }}
                              onClose={() => setDiscountFor(null)}
                            />
                          )}
                        </div>
                      )}
                    </td>
                    <td
                      className={cn(
                        "px-1 py-1.5 text-center text-xs font-bold tabular-nums",
                        isCustom ? "text-muted-foreground" : stock.isOut ? "text-destructive" : stock.isShort ? "text-[var(--sem-warn)]" : "text-muted-foreground",
                      )}
                    >
                      {isCustom || l.digital ? "—" : l.row.isService ? "∞" : (
                        <span className="inline-flex flex-col items-center leading-tight">
                          <span dir="ltr">{formatQuantity(stock.availInUnit)}</span>
                          <span className="text-2xs font-semibold text-muted-foreground">{l.row.unitName}</span>
                        </span>
                      )}
                    </td>
                    <td className="px-1 py-1">
                      {l.digital ? (
                        <span className="inline-flex h-7 min-w-8 items-center justify-center rounded-md border bg-muted/40 text-xs font-extrabold tabular-nums">1</span>
                      ) : (
                      <div className="flex items-center justify-center gap-1">
                        <button
                          type="button"
                          data-compact-control=""
                          onClick={(e) => {
                            e.stopPropagation();
                            changeQty(l.key, -1);
                          }}
                          className="grid size-8 place-items-center rounded-md border bg-card hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed"
                          disabled={Boolean(l.digital) || (isCustom && l.qty <= 1)}
                          title={l.digital ? "كمية البطاقة الرقمية ثابتة" : isCustom && l.qty <= 1 ? "لا يُمكن تقليل كمية منتج مخصَّص دون ١ — احذف السطر بدلاً من ذلك" : "تقليل الكمية"}
                          aria-label="تقليل الكمية"
                        >
                          <Minus aria-hidden className="size-3" />
                        </button>
                        <input
                          value={l.qty}
                          data-compact-control=""
                          readOnly={Boolean(l.digital)}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => {
                            if (l.digital) return;
                            const n = parseInt(e.target.value.replace(/\D/g, ""), 10);
                            if (Number.isFinite(n)) setQty(l.key, n);
                            else if (e.target.value === "") setQty(l.key, 1);
                          }}
                          inputMode="numeric"
                          dir="ltr"
                          aria-label={`كمية ${isCustom ? l.custom!.title : l.row.productName}`}
                          className="h-8 w-11 rounded-md border bg-card text-center text-xs font-extrabold tabular-nums outline-none focus:border-primary"
                        />
                        <button
                          type="button"
                          data-compact-control=""
                          onClick={(e) => {
                            e.stopPropagation();
                            changeQty(l.key, +1);
                          }}
                          disabled={Boolean(l.digital)}
                          className="grid size-8 place-items-center rounded-md border bg-card hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed"
                          title={l.digital ? "كمية البطاقة الرقمية ثابتة" : "زيادة الكمية"}
                          aria-label="زيادة الكمية"
                        >
                          <Plus aria-hidden className="size-3" />
                        </button>
                      </div>
                      )}
                    </td>
                    <td className="px-1 py-1.5 text-center text-sm font-extrabold tabular-nums" dir="ltr">{fmt(total)}</td>
                    <td className="px-1 py-1.5 text-center">
                      <button
                        type="button"
                        data-compact-control=""
                        onClick={(e) => {
                          e.stopPropagation();
                          removeRow(l.key);
                        }}
                        className="inline-flex size-8 items-center justify-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                        aria-label="حذف المنتج"
                      >
                        <Trash2 aria-hidden className="size-3.5" />
                      </button>
                    </td>
                  </tr>
                );
              });
              })()}
            </tbody>
          </table>
        )}
      </div>

      {cart.length > 0 && (
        <div className="flex flex-shrink-0 items-center justify-between border-t bg-muted/40 px-4 py-2.5">
          <span className="text-xs text-muted-foreground">{cart.length} منتج · {cartCount} قطعة</span>
          <div className="flex items-baseline gap-1.5">
            <span className="text-xs text-muted-foreground">المجموع:</span>
            <span className="text-2xl font-black tabular-nums" dir="ltr">{fmt(grandTotal)}</span>
            <span className="text-xs text-muted-foreground">د.ع</span>
          </div>
        </div>
      )}
    </>
  );
}

/** م٤ (§٨.٤) — خصم الصفّ: رقائق تقف عند ١٠٪ (م٦)، ونسبة حرّة فوقها تستدعي اعتماد المدير. */
function LineDiscountPopover({ line, isElevated, onApply, onClose }: {
  line: CartLine;
  isElevated: boolean;
  onApply: (pct: number | null) => void;
  onClose: () => void;
}) {
  const preDiscountTotal = lineTotal({ ...line, disc: undefined });
  const base = line.qty > 0 ? round2(D(preDiscountTotal).div(line.qty)).toNumber() : 0;
  const [mode, setMode] = useState<"pct" | "amount">("pct");
  const [freePct, setFreePct] = useState(line.disc != null ? formatDiscountPct(line.disc) : "");
  const [freeAmt, setFreeAmt] = useState(line.disc != null && base > 0 ? String(discountPctToAmount(line.disc, base)) : "");
  const pctNum = mode === "pct"
    ? Math.min(100, Math.max(0, parseFloat(freePct) || 0))
    : (base > 0 ? discountAmountToPct(freeAmt || 0, base).pct : 0);
  const preview = base * (1 - pctNum / 100);
  return (
    <div
      className="absolute start-1/2 top-[calc(100%+4px)] z-40 w-64 -translate-x-1/2 rounded-xl border bg-card p-2.5 text-start shadow-2xl"
      dir="rtl"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="mb-1.5 flex items-center justify-between gap-1.5">
        <span className="inline-flex items-center gap-1 text-2xs font-extrabold"><Percent aria-hidden className="size-3" /> خصم الصفّ</span>
        <div className="flex items-center gap-1.5">
          <div
            role="group"
            aria-label="نوع خصم الصفّ"
            className="inline-flex items-center rounded border bg-muted/40 p-0.5 text-2xs font-bold"
          >
            <button
              type="button"
              onClick={() => {
                if (mode === "pct") return;
                setFreePct(pctNum > 0 ? formatDiscountPct(pctNum) : "");
                setMode("pct");
              }}
              aria-pressed={mode === "pct"}
              className={cn(
                "rounded px-1.5 py-0.5 leading-none transition-colors",
                mode === "pct" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              %
            </button>
            <button
              type="button"
              onClick={() => {
                if (mode === "amount") return;
                setFreeAmt(pctNum > 0 && base > 0 ? String(discountPctToAmount(pctNum, base)) : "");
                setMode("amount");
              }}
              aria-pressed={mode === "amount"}
              disabled={base <= 0}
              className={cn(
                "rounded px-1.5 py-0.5 leading-none transition-colors disabled:opacity-40",
                mode === "amount" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              د.ع
            </button>
          </div>
          <button type="button" onClick={onClose} aria-label="إغلاق" className="text-muted-foreground hover:text-foreground"><X aria-hidden className="size-3.5" /></button>
        </div>
      </div>
      <div className="mb-1.5 flex gap-1.5">
        {[5, 10].map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => onApply(p)}
            className="min-h-[36px] flex-1 rounded-lg border bg-card text-xs font-extrabold tabular-nums hover:bg-muted"
          >
            {p}٪
          </button>
        ))}
        <button
          type="button"
          onClick={() => onApply(null)}
          disabled={line.disc == null}
          className="min-h-[36px] flex-1 rounded-lg border bg-card text-xs font-bold text-muted-foreground hover:bg-muted disabled:opacity-40"
        >
          إزالة
        </button>
      </div>
      <div className="flex items-center gap-1.5">
        {mode === "pct" ? (
          <input
            value={freePct}
            onChange={(e) => setFreePct(e.target.value.replace(/[،,]/g, ".").replace(/[^\d.]/g, ""))}
            inputMode="decimal"
            dir="ltr"
            placeholder="نسبة حرّة %"
            aria-label="نسبة خصم حرّة"
            className="h-9 w-full rounded-md border bg-card px-2 text-center text-sm font-bold tabular-nums outline-none focus:border-primary"
          />
        ) : (
          <input
            value={freeAmt}
            onChange={(e) => {
              const cleaned = e.target.value.replace(/[،,]/g, ".").replace(/[^\d.]/g, "");
              if (cleaned === "") {
                setFreeAmt("");
                return;
              }
              const n = Number(cleaned);
              if (Number.isFinite(n) && base > 0 && n > base) {
                setFreeAmt(String(base));
                return;
              }
              setFreeAmt(cleaned);
            }}
            inputMode="decimal"
            dir="ltr"
            placeholder="مبلغ الخصم (د.ع)"
            aria-label="مبلغ خصم حر"
            className="h-9 w-full rounded-md border bg-card px-2 text-center text-sm font-bold tabular-nums outline-none focus:border-primary"
          />
        )}
        <Button size="sm" className="h-9" disabled={pctNum <= 0} onClick={() => onApply(pctNum)}>تطبيق</Button>
      </div>
      {pctNum > 0 && (
        <div className="mt-1.5 rounded-md bg-muted/50 px-2 py-1 text-xs tabular-nums" dir="ltr">
          {fmt(base)} ← <span className="font-extrabold">{fmt(preview)}</span>
          <span className="ms-1 text-money-positive">وفّر {fmt(base - preview)} ({formatDiscountPct(pctNum)}%)</span>
        </div>
      )}
      {pctNum > 10 && !isElevated && (
        <p className="mt-1.5 text-2xs font-bold text-[var(--sem-warn)]">فوق ١٠٪ — سيُطلَب اعتماد المدير.</p>
      )}
    </div>
  );
}
