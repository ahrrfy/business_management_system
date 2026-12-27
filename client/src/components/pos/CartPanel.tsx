// سلّة الكاشير: الرأس (العميل/التفريغ) + جدول السطور بحارس المخزون الليّن + التذييل.
// استُخرج حرفياً من client/src/pages/POS.tsx (برنامج v2 «السهل الممتنع» م١ — PR-A) بلا تغيير
// سلوكيّ: الصفحةُ العملاقة (٣٧٨٣ سطراً) قُسِّمت مكوّنياً كي تنزل تحت خطّ أساس `check:page-size`
// ومقياس الاحتكاك D4، وتبقى كلّ الحالة المالية عند الأب (POS.tsx) وتصل عبر props.

import { variantDisplayName } from "@shared/variantDisplay";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { useEffect, useMemo, useRef, useState } from "react";
import { salesRepresentativeOptions } from "@/components/invoice/salesRepresentatives";
import {
  ShoppingCart,
  X,
  AlertTriangle,
  CreditCard,
  PackagePlus,
  UserCheck,
  Search,
  Check,
  Palette,
} from "lucide-react";
import { motion } from "framer-motion";
import { formatRecipeSelectionSummary } from "@shared/recipeVariantSelection";
import {
  digitalOfferingDescription,
  digitalOfferingTypeLabel,
} from "@shared/digitalSale";
import {
  type Tier,
  type NumMode,
  type CartItem,
  type PosRow,
  lineIdOf,
  fmt,
  effectivePrice,
  itemTotal,
  type PosColors as C,
} from "./posShared";
import { formatQuantity } from "@shared/quantityFormat";
import { CartCustomerButton } from "./CartCustomerButton";
import { CartDeliveryPanel } from "./CartDeliveryPanel";
import { CartPanelFooter } from "./CartPanelFooter";
import { PosUnitSelector } from "./PosUnitSelector";
import type { DeliveryCustomerIdentity } from "./DeliveryCustomerSection";
import { emptyDeliveryDraft, type DeliveryDraft } from "./deliveryMode";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface CartSalesRepButtonProps {
  C: C;
  salesRepId: number | null;
  onSelect: (repId: number | null) => void;
}

/** زر ومنتقي بائع صالة العرض في رأس السلة لاحتساب العمولات وإسناد المبيعات */
export function CartSalesRepButton({
  C,
  salesRepId,
  onSelect,
}: CartSalesRepButtonProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const empsQ = trpc.employees.posSalesReps.useQuery(undefined, {
    enabled: open || salesRepId != null,
    staleTime: 5 * 60_000,
  });
  const reps = useMemo(() => salesRepresentativeOptions(empsQ.data?.rows ?? []), [empsQ.data?.rows]);

  const selectedRep = useMemo(
    () =>
      salesRepId
        ? (reps.find((r) => Number(r.id) === salesRepId) ?? null)
        : null,
    [reps, salesRepId],
  );

  const filtered = useMemo(() => {
    if (!query) return reps;
    const q = query.toLowerCase();
    return reps.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.position?.toLowerCase().includes(q),
    );
  }, [reps, query]);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="تحديد بائع صالة العرض أو المستشار الفني المسند للبيع"
        style={{
          height: 34,
          padding: "0 10px",
          background: salesRepId ? C.primarySoft : C.card,
          border: `1.5px solid ${salesRepId ? C.primary : C.border}`,
          borderRadius: 8,
          cursor: "pointer",
          fontFamily: "inherit",
          fontSize: 12.5,
          fontWeight: 700,
          color: salesRepId ? "var(--pos-primary-ink, var(--pos-primary))" : C.fg,
          display: "flex",
          alignItems: "center",
          gap: 5,
          whiteSpace: "nowrap",
        }}
      >
        <UserCheck size={14} aria-hidden />
        {selectedRep ? selectedRep.name : "بائع الصالة"}
        {salesRepId && (
          <span
            onClick={(e) => {
              e.stopPropagation();
              onSelect(null);
            }}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 16,
              height: 16,
              borderRadius: "50%",
              background: C.muted,
              marginLeft: 2,
            }}
          >
            <X size={10} aria-hidden />
          </span>
        )}
      </button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md" dir="rtl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base font-bold">
              <UserCheck className="size-5 text-primary" aria-hidden />
              اختيار بائع صالة العرض (نسب المبيعات للمندوب)
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              إسناد الفاتورة لبائع الصالة المباشر لاحتساب عمولته العادلة أو
              الإبقاء على كاشير نقطة البيع.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-2">
            <UnifiedSearchInput
              barcode={false}
              debounceMs={0}
              value={query}
              onChange={setQuery}
              placeholder="بحث باسم بائع الصالة أو المسمى…"
              className="w-full"
            />

            <div className="max-h-60 overflow-y-auto space-y-1 border rounded-lg p-1">
              <button
                type="button"
                onClick={() => {
                  onSelect(null);
                  setOpen(false);
                }}
                className={cn(
                  "w-full text-start flex items-center justify-between p-2 rounded-md text-xs font-semibold cursor-pointer transition-colors",
                  salesRepId == null
                    ? "bg-primary text-primary-foreground"
                    : "hover:bg-muted",
                )}
              >
                <span>الكاشير مباشرة (بدون بائع صالة مستقل)</span>
                {salesRepId == null && <Check className="size-4" aria-hidden />}
              </button>

              {filtered.map((r) => {
                const isSelected = salesRepId === Number(r.id);
                return (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => {
                      onSelect(Number(r.id));
                      setOpen(false);
                    }}
                    className={cn(
                      "w-full text-start flex items-center justify-between p-2 rounded-md text-xs transition-colors cursor-pointer",
                      isSelected
                        ? "bg-primary text-primary-foreground font-semibold"
                        : "hover:bg-muted",
                    )}
                  >
                    <div>
                      <div className="font-bold">{r.name}</div>
                      <div
                        className={cn(
                          "text-2xs",
                          isSelected
                            ? "text-primary-foreground/80"
                            : "text-muted-foreground",
                        )}
                      >
                        {r.position || "موظف صالة"}{" "}
                        {r.branchName ? `· ${r.branchName}` : ""}
                      </div>
                    </div>
                    {isSelected && <Check className="size-4" aria-hidden />}
                  </button>
                );
              })}

              {filtered.length === 0 && (
                <div className="p-4 text-center text-xs text-muted-foreground">
                  لا يوجد موظفون مطابقون للبحث
                </div>
              )}
            </div>
          </div>

          <DialogFooter className="gap-2 sm:justify-start">
            <Button variant="outline" size="sm" onClick={() => setOpen(false)}>
              إغلاق
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export interface CartPanelProps {
  C: C;
  branchId: number;
  branchName: string;
  cart: CartItem[];
  total: number;
  selId: number | null;
  setSelId: (id: number | null) => void;
  changeQty: (id: number, qty: number) => void;
  removeRow: (id: number) => void;
  onUnitChange?: (oldUnitId: number, newRow: PosRow) => void;
  numMode: NumMode;
  setNumMode: (m: NumMode) => void;
  customerId: number | null;
  selectedCustomer:
    | RouterOutputs["customers"]["list"][number]
    | NonNullable<RouterOutputs["customers"]["get"]>
    | null;
  tierOverride: Tier | null;
  effectiveTier: Tier;
  setTierOvr: (v: Tier | null) => void;
  setCustId: (id: number | null) => void;
  showCustPicker: boolean;
  setShowCustPicker: (v: boolean) => void;
  onClear: () => void;
  /** «وضع الافتتاح» فعّال الآن (لافتة + وسم «غير مجرود» بدل «نافذ» المخيف). */
  openingActive: boolean;
  openingEndsYmd: string | null;
  /** ٢٣/٨ (Codex P2) — عدّاد إضافةٍ صريحٌ من الأب: يشغّل التمريرَ إلى السطر المُدرَج/المزاد
   *  فقط عند فعل الإضافة (لا عند حذف/تعديل كمّية/تبديل تبويب). */
  addTick: number;
  /** م١ PR-B — وضع «توصيل» للتبويب (null = بيعٌ عاديّ). */
  tabId: number;
  delivery: DeliveryDraft | null;
  onDeliveryChange: (next: DeliveryDraft | null) => void;
  onDeliveryIdentity: (identity: DeliveryCustomerIdentity) => void;
  deliveryDisabledReason: string | null;
  freeShippingPromoName?: string | null;
  customerBalance: string | null;
  salesRepId?: number | null;
  onSalesRepChange?: (repId: number | null) => void;
  customizableVariantIds?: ReadonlySet<number>;
  onEditRecipeSelections?: (item: CartItem) => void;
}

export function CartPanel({
  C,
  branchId,
  branchName,
  cart,
  total,
  selId,
  setSelId,
  changeQty,
  removeRow,
  onUnitChange,
  numMode,
  setNumMode,
  customerId,
  selectedCustomer,
  tierOverride,
  effectiveTier,
  setTierOvr,
  setCustId,
  showCustPicker,
  setShowCustPicker,
  onClear,
  openingActive,
  openingEndsYmd,
  addTick,
  tabId,
  delivery,
  onDeliveryChange,
  onDeliveryIdentity,
  deliveryDisabledReason,
  freeShippingPromoName = null,
  customerBalance,
  salesRepId,
  onSalesRepChange,
  customizableVariantIds,
  onEditRecipeSelections,
}: CartPanelProps) {
  const [internalSalesRepId, setInternalSalesRepId] = useState<number | null>(
    null,
  );
  const activeSalesRepId =
    salesRepId !== undefined ? salesRepId : internalSalesRepId;
  const handleSalesRepChange = (id: number | null) => {
    setInternalSalesRepId(id);
    onSalesRepChange?.(id);
  };

  const itemCount = cart.reduce((s, c) => s + c.qty, 0);

  // ٢٣/٨ — تمريرٌ تلقائيّ لآخر منتجٍ مُضاف (بلاغ المالك «لا يظهر المنتج المضاف حتى أنزل يدوياً»):
  // `addRow` يضبط selId على المنتج المُدرَج/المزاد كمّياً؛ نحرك السلّة كي يظهر ذلك السطر في مجال
  // الرؤية. المسح المتوالي أو النقر لا يجبر الكاشير على التمرير. `block: nearest` يمنع القفزات
  // العدوانيّة (إن كان السطر ظاهراً أصلاً لا يتحرّك). `behavior: smooth` يجعل الحركة ناعمةً
  // فيتتبّعها الكاشير بصرياً.
  //
  // ٢٣/٨ (Codex P2): الاعتماد على `selId + cart.length` يشغّل التمرير عند حذف صفٍّ آخر (يعيدنا
  // إلى السطر المحدَّد ولو كان بعيداً)، ولا يشغّله عند إعادة مسح السطر المحدَّد نفسه (لا selId
  // يتغيّر ولا الطول). العدّادُ الصريحُ `addTick` يعالج الحالتين: يزيد **فقط** عند فعل الإضافة.
  const selectedRowRef = useRef<HTMLTableRowElement | null>(null);
  useEffect(() => {
    if (selId == null) return;
    // rAF: التمرير بعد الرسم كي نضمن أنّ الصفَّ في DOM وارتفاعه محسوب.
    const raf = requestAnimationFrame(() => {
      selectedRowRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
        inline: "nearest",
      });
    });
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addTick]);
  const TH: React.CSSProperties = {
    padding: "6px 8px",
    fontWeight: 700,
    fontSize: 12,
    color: C.mutedFg,
    textAlign: "center",
    borderBottom: `1px solid ${C.border}`,
    whiteSpace: "nowrap",
    background: C.muted,
  };
  const TD: React.CSSProperties = {
    padding: "5px 6px",
    textAlign: "center",
    fontSize: 13,
  };

  // حارس مخزون ليّن (إشارة بصرية فقط؛ الذرّية يفرضها الخادم في applyMovement). نجمع الطلب بالوحدة
  // الأساس لكل صنف (variant) عبر كل وحداته في السلّة، لأنّ رصيد الفرع (stockBase) واحدٌ للصنف
  // ويُشترَك بين وحداته (قطعة/درزن/كرتون). المقارنة بالمجموع لا بكل سطر ⇒ يُكتشف النقص حتى حين
  // يُباع الصنف نفسه بوحدات متعددة (١ درزن + ١ قطعة قد يتجاوزان المتاح رغم أنّ كلّ سطر وحده لا يتجاوزه).
  const demandByVariant = useMemo(() => {
    const map = new Map<number, number>();
    for (const c of cart) {
      const f = Number(c.row.conversionFactor) || 1;
      map.set(c.row.variantId, (map.get(c.row.variantId) ?? 0) + c.qty * f);
    }
    return map;
  }, [cart]);
  const reservationVariantIds = useMemo(
    () =>
      Array.from(
        new Set(
          cart
            .filter((item) => !item.row.isService && !item.digital)
            .map((item) => item.row.variantId),
        ),
      ),
    [cart],
  );
  const allocationsQ = trpc.reservations.activeAllocations.useQuery(
    { branchId, variantIds: reservationVariantIds },
    { enabled: reservationVariantIds.length > 0, staleTime: 15_000 },
  );
  // اقتراحُ الجهة بالمنطقة (delivery.suggestPartyForZone) — إكمالُ الوصلة التي تركها PR-B صراحةً لـ#1012:
  // أكثرُ الجهات إسناداً لمحافظة المسوّدة في هذا الفرع (٩٠ يوماً) + أجرتُها. الخادم يشتقّ الفرعَ من الفاعل،
  // وتُطبَّق عند اختيار المحافظة عبر `suggestedPartyId` (منطقُ main في `applyGovernorateSelection`) بلا طمسِ
  // ما يختاره الكاشير بعدها. مُعطَّلةٌ ما لم يكن وضعُ التوصيل فعّالاً بمحافظةٍ مختارة.
  const deliveryGovernorate = delivery?.governorate ?? "";
  const partySuggestionQ = trpc.delivery.suggestPartyForZone.useQuery(
    { governorate: deliveryGovernorate },
    {
      enabled:
        delivery != null &&
        deliveryGovernorate.length > 0 &&
        deliveryDisabledReason == null,
      staleTime: 60_000,
    },
  );
  const allocationsByVariant = new Map<
    number,
    NonNullable<typeof allocationsQ.data>
  >();
  for (const allocation of allocationsQ.data ?? []) {
    const list = allocationsByVariant.get(allocation.variantId) ?? [];
    list.push(allocation);
    allocationsByVariant.set(allocation.variantId, list);
  }
  const stockState = (c: CartItem) => {
    const convFactor = Number(c.row.conversionFactor) || 1;
    // مُنتج خِدمي: لا مَخزون ⇒ لا نَفاد ولا نَقص (الخَادم يَتجاوز فَحص المَخزون أيضاً).
    if (c.row.isService) {
      return {
        isKnown: true,
        isOut: false,
        isShort: false,
        availInUnit: Number.POSITIVE_INFINITY,
      };
    }
    // ⚠ عقدٌ محفوظ (Codex P1 على PR #733): عرضُ `stockBase` أوفلاين كـ«متاحٍ للبيع» **يكذب**
    // بشأن الحجوزات — لقطةُ الأوفلاين تحمل الرصيد الفعليّ بلا reservationStock. صنفٌ رصيدُه ١٠
    // وحجوزاتٌ نشطة ١٠ يظهر «متاح ١٠» ⇒ الكاشير يقبض ثمّ يفشل الترحيل عند العودة. `isKnown` لا
    // يوسَّع؛ إصلاحُ حقيقيّ لبلاغ الأوفلاين يستلزم إثراءَ لقطة `buildStockSnapshot` بالحجز.
    const isKnown = c.row.branchId === branchId && c.row.availableBase != null;
    if (!isKnown)
      return { isKnown: false, isOut: false, isShort: false, availInUnit: 0 };
    const availBase = c.row.availableBase ?? c.row.stockBase ?? 0;
    const reqBase = demandByVariant.get(c.row.variantId) ?? c.qty * convFactor; // إجمالي طلب الصنف
    const isOut = availBase <= 0; // نافذ — لا رصيد
    const isShort = !isOut && reqBase > availBase; // الطلب يتجاوز المتاح
    const availInUnit = Math.floor(availBase / convFactor); // المتاح بوحدة السطر
    // «يُباع بالطلب» (0318): الخادم يُعفيه من حارس النفاد إعفاءً دائماً (`applyMovement`)، فوسمُه
    // «نافذاً» يكذب على الكاشير ويحجب زرّاً يعمل. نُطفئ **الوسم وحده** ونُبقي `availInUnit`
    // صادقاً كما هو — رصيدُه السالب هو عدّاد «مُباعٌ لم يُورَّد»، وإخفاؤه خلف ∞ يطمس الفائدة.
    if (c.row.allowBackorder)
      return { isKnown: true, isOut: false, isShort: false, availInUnit };
    return { isKnown: true, isOut, isShort, availInUnit };
  };
  // ملخّص للشارة الدائمة في التذييل (كي لا يختفي التحذير حين ينزلق السطر المميَّز خارج الرؤية).
  let anyOut = false,
    flaggedCount = 0;
  for (const c of cart) {
    const s = stockState(c);
    if (s.isOut) {
      anyOut = true;
      flaggedCount++;
    } else if (s.isShort) {
      flaggedCount++;
    }
  }

  // minHeight:0 لازمٌ في الوضع المكدَّس: min-height:auto الافتراضيّ يمنع الانكماش
  // دون ارتفاع المحتوى، فيفيض العمود ويُقصّ ما تحته.
  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
        minHeight: 0,
        background: C.card,
        borderRadius: 10,
        border: `1px solid ${C.border}`,
        overflow: "hidden",
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "0 12px",
          height: 46,
          background: C.muted,
          borderBottom: `1px solid ${C.border}`,
          flexShrink: 0,
          gap: 8,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span
            style={{
              fontWeight: 800,
              fontSize: 14.5,
              color: C.fg,
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            <ShoppingCart size={17} aria-hidden /> سلة المشتريات
          </span>
          {cart.length > 0 && (
            <span
              style={{
                background: C.primary,
                color: C.primaryFg,
                borderRadius: 12,
                padding: "2px 9px",
                fontSize: 12,
                fontWeight: 700,
              }}
            >
              {cart.length} منتج · {itemCount} قطعة
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {/* Customer picker */}
          <CartCustomerButton
            C={C}
            customerId={customerId}
            selectedCustomer={selectedCustomer}
            tierOverride={tierOverride}
            effectiveTier={effectiveTier}
            setTierOvr={setTierOvr}
            setCustId={setCustId}
            showCustPicker={showCustPicker}
            setShowCustPicker={setShowCustPicker}
            delivery={delivery != null}
            onToggleDelivery={() =>
              onDeliveryChange(delivery ? null : emptyDeliveryDraft())
            }
            deliveryDisabledReason={deliveryDisabledReason}
          />

          {/* Sales rep / assisted-by attribution picker */}
          <CartSalesRepButton
            C={C}
            salesRepId={activeSalesRepId}
            onSelect={handleSalesRepChange}
          />

          <span style={{ fontSize: "var(--text-2xs)", color: C.mutedFg }}>
            F2 · F4 · F12
          </span>
          {cart.length > 0 && (
            <button
              onClick={onClear}
              style={{
                height: 34,
                padding: "0 10px",
                background: "none",
                border: `1px solid ${C.border}`,
                borderRadius: 8,
                cursor: "pointer",
                fontSize: 12.5,
                color: "var(--pos-danger-ink, var(--pos-danger))",
                fontFamily: "inherit",
                fontWeight: 700,
              }}
            >
              تفريغ
            </button>
          )}
        </div>
      </div>

      {/* «وضع الافتتاح» — لافتة دائمة ما دامت النافذة فعّالة.
          حبر اللافتة `C.modeFg` (حبر الكهرمان في لوحة الكاشير) لا `C.amber`: الأخير سطحٌ
          متوسّط اللمعان في الوضعين فيهبط تباينُه على `C.amberSoft` دون ٤.٥:١، بينما
          `--pos-mode-fg` يُظلم فاتحاً ويُفتِح داكناً فيصمد في الحالتين. */}
      {openingActive && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: "5px 12px",
            background: C.amberSoft,
            borderBottom: `1px solid ${C.border}`,
            fontSize: 12,
            fontWeight: 700,
            color: C.modeFg,
            flexShrink: 0,
          }}
        >
          <AlertTriangle aria-hidden size={13} />
          وضع الافتتاح فعّال
          {openingEndsYmd ? ` حتى نهاية يوم ${openingEndsYmd}` : ""} — المنتج
          غير المجرود يُباع حتى لو نفد رصيده (ينزل بالسالب حتى جرده الافتتاحي):
          نقداً/بطاقةً بسدادٍ كامل، أو آجلاً لعميلٍ محدَّد (يُسجَّل ذمّةً
          كاملة). البيع بلا عميلٍ محدَّد يبقى صارماً.
        </div>
      )}

      {/* سلّة الكاشير: شبكةُ تحرير (‎−/+‎ وحذفٌ لكل سطر) بتصميمٍ مخصّصٍ بأنماطٍ سطرية
          (لا Tailwind) لأنّ سطحَ الكاشير مضبوطٌ لشاشة اللمس وحجم الخطّ الكبير.
          `DataTable` أداةُ عرضٍ فلا تُطبَّق هنا. */}
      {/* م١ PR-B — وضع «توصيل»: العميل بالهاتف + حقول الطرد في نفس الشاشة فوق السلّة. */}
      {delivery && (
        <CartDeliveryPanel
          C={C}
          branchId={branchId}
          tabId={tabId}
          draft={delivery}
          onChange={onDeliveryChange}
          onIdentityChange={onDeliveryIdentity}
          customerBalance={customerBalance}
          // اقتراحُ الجهة بالمنطقة (delivery.suggestPartyForZone، متابَعة #1012): الجهةُ المعتادة لمحافظة
          // المسوّدة في هذا الفرع + أجرتُها — تُطبَّق عند اختيار المحافظة ولا تطمس اختيار الكاشير بعدها.
          suggestedPartyId={partySuggestionQ.data?.partyId ?? null}
          disabledReason={deliveryDisabledReason}
          freeShippingPromoName={freeShippingPromoName}
        />
      )}

      <div style={{ flex: 1, overflowY: "auto", overflowX: "auto" }}>
        <table
          style={{ width: "100%", minWidth: 540, borderCollapse: "collapse" }}
        >
          <thead>
            <tr style={{ position: "sticky", top: 0, zIndex: 2 }}>
              <th style={{ ...TH, width: 32 }}>#</th>
              <th style={{ ...TH, textAlign: "right" }}>المنتج</th>
              <th style={{ ...TH, width: 64 }}>الوحدة</th>
              <th style={{ ...TH, width: 110 }}>السعر</th>
              <th style={{ ...TH, width: 80 }}>المتاح للبيع</th>
              <th style={{ ...TH, width: 150 }}>الكمية</th>
              <th style={{ ...TH, width: 115 }}>الإجمالي</th>
              <th style={{ ...TH, width: 40 }}></th>
            </tr>
          </thead>
          <tbody>
            {cart.length === 0 && (
              <tr>
                <td
                  colSpan={8}
                  style={{
                    padding: "56px 0",
                    textAlign: "center",
                    color: C.mutedFg,
                  }}
                >
                  <div
                    style={{
                      marginBottom: 10,
                      display: "flex",
                      justifyContent: "center",
                      opacity: 0.55,
                    }}
                  >
                    <ShoppingCart size={42} strokeWidth={1.5} aria-hidden />
                  </div>
                  <div style={{ fontSize: 14.5, fontWeight: 600 }}>
                    السلة فارغة
                  </div>
                  <div style={{ fontSize: 12.5, marginTop: 6 }}>
                    ابحث أو امسح الباركود لإضافة المنتجات
                  </div>
                </td>
              </tr>
            )}
            {cart.map((c, i) => {
              const ep = effectivePrice(c);
              const lineId = lineIdOf(c);
              const selected = selId === lineId;
              // تمييز بصري + نصّ قبل محاولة الدفع (المنطق المُجمَّع للصنف في stockState أعلاه).
              const { isKnown, isOut, isShort, availInUnit } = stockState(c);
              const allocations =
                allocationsByVariant.get(c.row.variantId) ?? [];
              // «وضع الافتتاح»: الصنف غير المُفتتَح (openedAt فارغ) يُباع نقداً بالسالب — وسم كهرماني
              // مطمئن بدل «نافذ» الأحمر المخيف (الحارس الفعلي خادميّ؛ الآجل/غير النقدي سيُرفض هناك).
              const openingSellable =
                (isOut || isShort) &&
                openingActive &&
                c.row.openedAt == null &&
                !c.row.isService;
              const rowBg = selected
                ? C.primarySoft
                : openingSellable
                  ? C.amberSoft
                  : isOut
                    ? C.dangerSoft
                    : isShort
                      ? C.amberSoft
                      : "transparent";
              const accent = openingSellable
                ? C.amber
                : isOut
                  ? C.danger
                  : isShort
                    ? C.amber
                    : "transparent";
              return (
                <motion.tr
                  key={lineId}
                  initial={{ opacity: 0, x: 12 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ duration: 0.15 }}
                  ref={selected ? selectedRowRef : undefined}
                  onClick={() => {
                    setSelId(lineId);
                    setNumMode("QTY");
                  }}
                  style={{
                    borderBottom: `1px solid ${C.border}`,
                    cursor: "pointer",
                    background: rowBg,
                    transition: "background .08s",
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = selected
                      ? C.primarySoft
                      : isOut
                        ? C.dangerSoft
                        : isShort
                          ? C.amberSoft
                          : C.muted;
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = rowBg;
                  }}
                >
                  <td
                    style={{
                      ...TD,
                      color: C.mutedFg,
                      fontWeight: 600,
                      borderInlineStart: `4px solid ${accent}`,
                    }}
                  >
                    {i + 1}
                  </td>
                  <td
                    style={{
                      ...TD,
                      textAlign: "right",
                      fontWeight: 800,
                      fontSize: 19,
                      lineHeight: 1.35,
                      color: C.fg,
                    }}
                  >
                    {/* م٣: الاسم الموحّد يُظهر اللون/القياس أو اسم البديل — كان يعرض اسم المنتج وحده. */}
                    {variantDisplayName({
                      productName: c.row.productName,
                      variantName: c.row.variantName,
                      color: c.row.color,
                      size: c.row.size,
                    })}
                    <span
                      style={{
                        fontSize: 13,
                        color: C.mutedFg,
                        fontWeight: 500,
                        marginRight: 5,
                      }}
                    >
                      {c.row.sku}
                    </span>
                    {!c.row.isService && !isKnown && (
                      <span
                        style={{
                          fontSize: "var(--text-2xs)",
                          color: C.mutedFg,
                          fontWeight: 700,
                          marginRight: 5,
                        }}
                      >
                        جارٍ التحقق من الرصيد
                      </span>
                    )}
                    {(c.cartPromo?.promotionName ?? (c.cartPromo === undefined ? c.row.promotionName : null)) && (
                      <span
                        style={{
                          fontSize: "var(--text-2xs)",
                          color: C.success,
                          fontWeight: 700,
                          marginRight: 5,
                        }}
                      >
                        {c.cartPromo?.promotionName ?? c.row.promotionName}
                      </span>
                    )}
                    {c.disc != null && c.disc > 0 && (
                      <span
                        style={{
                          fontSize: "var(--text-2xs)",
                          color: C.danger,
                          fontWeight: 700,
                          marginRight: 4,
                        }}
                      >
                        −{c.disc}%
                      </span>
                    )}
                    {c.digital && (
                      // §٨.٦: شارة السطر — «كرت رقمي»، أو «تعليمي — اسم الطالب» حين تُلتقط بياناته.
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          fontSize: "var(--text-xs)",
                          color: C.primaryFg,
                          background: C.primary,
                          fontWeight: 800,
                          borderRadius: 6,
                          padding: "2px 8px",
                          marginRight: 6,
                          whiteSpace: "nowrap",
                        }}
                      >
                        <CreditCard aria-hidden size={12} />
                        {digitalOfferingTypeLabel(c.digital.offeringType)}
                      </span>
                    )}
                    {!c.digital &&
                      c.row.isService &&
                      (Boolean(c.recipeSelections?.length) ||
                        customizableVariantIds?.has(Number(c.row.variantId))) && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onEditRecipeSelections?.(c);
                          }}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                            fontSize: "var(--text-xs)",
                            fontWeight: 700,
                            borderRadius: 6,
                            padding: "2px 8px",
                            marginRight: 6,
                            border: `1px solid ${C.border}`,
                            background: C.muted,
                            color: C.fg,
                            cursor: "pointer",
                          }}
                        >
                          <Palette aria-hidden size={12} />
                          <span>
                            {c.recipeSelections?.length
                              ? formatRecipeSelectionSummary(c.recipeSelections)
                              : "تحديد اللون/المتغير"}
                          </span>
                        </button>
                      )}
                    {!c.digital && !c.row.isService && isKnown && (
                      <div
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          gap: "2px 10px",
                          marginTop: 5,
                          fontSize: "var(--text-xs)",
                          fontWeight: 700,
                          color: C.mutedFg,
                        }}
                      >
                        <span>{branchName}</span>
                        <span>فعلي {formatQuantity(c.row.stockBase ?? 0)}</span>
                        <span
                          style={{
                            color:
                              (c.row.reservedBase ?? 0) > 0
                                ? C.amber
                                : C.mutedFg,
                          }}
                        >
                          محجوز {formatQuantity(c.row.reservedBase ?? 0)}
                        </span>
                        <span>
                          متاح للبيع{" "}
                          {formatQuantity(
                            c.row.availableBase ?? c.row.stockBase ?? 0,
                          )}
                        </span>
                      </div>
                    )}
                    {allocations.length > 0 && (
                      <div
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          gap: 4,
                          marginTop: 5,
                        }}
                      >
                        {allocations.map((allocation) => (
                          <span
                            key={allocation.reservationId}
                            style={{
                              border: `1px solid ${C.amber}`,
                              background: C.amberSoft,
                              color: C.modeFg,
                              borderRadius: 5,
                              padding: "2px 7px",
                              fontSize: "var(--text-xs)",
                              fontWeight: 800,
                            }}
                          >
                            حجز باسم {allocation.customerName} ·{" "}
                            {formatQuantity(allocation.remainingBase)} وحدة أساس
                          </span>
                        ))}
                      </div>
                    )}
                    {c.digital && (
                      <div
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          gap: "2px 12px",
                          marginTop: 5,
                          fontSize: 12.5,
                          fontWeight: 800,
                          color: C.fg,
                        }}
                      >
                        <span dir="ltr">
                          {c.digital.providerName} · رقم عملية المزوّد:{" "}
                          {c.digital.providerReference}
                        </span>
                        <span>{digitalOfferingDescription(c.digital)}</span>
                        {c.digital.student && (
                          <span>
                            {c.digital.student.studentName} ·{" "}
                            <span dir="ltr">
                              {c.digital.student.studentPhone}
                            </span>
                          </span>
                        )}
                      </div>
                    )}
                    {openingSellable && (
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          fontSize: "var(--text-xs)",
                          color: "#241900",
                          background: C.amber,
                          fontWeight: 800,
                          borderRadius: 6,
                          padding: "2px 8px",
                          marginRight: 6,
                          whiteSpace: "nowrap",
                        }}
                      >
                        <AlertTriangle aria-hidden size={12} /> غير مجرود —
                        يُباع نقداً بالسالب
                      </span>
                    )}
                    {/* «يُباع بالطلب» (0318): الصنف مسموحٌ بيعه قبل توريده — نُصرّح بذلك بدل ترك
                        الكاشير يظنّ الرصيدَ الصفريّ/السالب عطباً. الرقم في العمود يبقى الحقيقة. */}
                    {c.row.allowBackorder &&
                      (c.row.availableBase ?? 0) <= 0 && (
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                            fontSize: "var(--text-xs)",
                            color: "#241900",
                            background: C.amber,
                            fontWeight: 800,
                            borderRadius: 6,
                            padding: "2px 8px",
                            marginRight: 6,
                            whiteSpace: "nowrap",
                          }}
                        >
                          <PackagePlus aria-hidden size={12} /> يُباع بالطلب —
                          يُورَّد لاحقاً
                        </span>
                      )}
                    {!openingSellable && isOut && (
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          fontSize: "var(--text-xs)",
                          color: "#fff",
                          background: C.danger,
                          fontWeight: 800,
                          borderRadius: 6,
                          padding: "2px 8px",
                          marginRight: 6,
                          whiteSpace: "nowrap",
                        }}
                      >
                        <AlertTriangle aria-hidden size={12} /> نافذ — لا مخزون
                      </span>
                    )}
                    {!openingSellable && isShort && (
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          fontSize: "var(--text-xs)",
                          color: "#241900",
                          background: C.amber,
                          fontWeight: 800,
                          borderRadius: 6,
                          padding: "2px 8px",
                          marginRight: 6,
                          whiteSpace: "nowrap",
                        }}
                      >
                        <AlertTriangle aria-hidden size={12} />
                        {availInUnit === 0
                          ? "لا يكفي لوحدة كاملة"
                          : `المتاح ${formatQuantity(availInUnit)} ${c.row.unitName} فقط`}
                      </span>
                    )}
                  </td>
                  <td style={{ ...TD, color: C.mutedFg, fontSize: 12.5 }}>
                    {c.digital ? (
                      c.row.unitName
                    ) : (
                      <PosUnitSelector
                        branchId={branchId}
                        variantId={c.row.variantId}
                        currentUnitId={c.row.productUnitId}
                        currentUnitName={c.row.unitName}
                        tier={effectiveTier}
                        C={C}
                        onUnitChange={(newRow) =>
                          onUnitChange?.(lineIdOf(c), newRow)
                        }
                      />
                    )}
                  </td>
                  <td style={{ ...TD, direction: "ltr", color: C.mutedFg }}>
                    {c.disc != null && c.disc > 0 ? (
                      <>
                        <span
                          style={{
                            textDecoration: "line-through",
                            fontSize: 12,
                            opacity: 0.6,
                          }}
                        >
                          {fmt(Number(c.row.price ?? 0))}
                        </span>
                        &nbsp;
                        <span style={{ color: C.danger, fontWeight: 700 }}>
                          {fmt(ep)}
                        </span>
                      </>
                    ) : (
                      fmt(ep)
                    )}
                  </td>
                  {/* عمود المخزون: ∞ للخدمات، رقم بلون أحمر/أصفر/طبيعي حسب الحالة. */}
                  <td
                    style={{
                      ...TD,
                      direction: "ltr",
                      fontWeight: 700,
                      color: isOut ? C.danger : isShort ? C.amber : C.mutedFg,
                    }}
                  >
                    {c.row.isService
                      ? "∞"
                      : isKnown
                        ? formatQuantity(availInUnit)
                        : "…"}
                  </td>
                  <td style={{ ...TD, padding: "6px 6px" }}>
                    {c.digital ? (
                      // §٨.٦: كمّية الكرت الرقميّ ثابتة — لا أزرار زيادة/نقصان؛ الزيادة بإضافة بطاقة أخرى.
                      <div
                        style={{
                          textAlign: "center",
                          fontWeight: 800,
                          fontSize: 15,
                          direction: "ltr",
                          color: C.mutedFg,
                        }}
                        title="كل بطاقة سطر مستقل ضمن سلة المزوّد"
                      >
                        1
                      </div>
                    ) : (
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 4,
                          justifyContent: "center",
                        }}
                      >
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            changeQty(lineId, c.qty - 1);
                          }}
                          style={{
                            width: 44,
                            height: 44,
                            border: `1.5px solid ${C.border}`,
                            borderRadius: 8,
                            background: C.card,
                            cursor: "pointer",
                            fontSize: 22,
                            color: C.fg,
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          −
                        </button>
                        <span
                          style={{
                            minWidth: 40,
                            textAlign: "center",
                            fontWeight: 800,
                            fontSize: 15,
                            direction: "ltr",
                            color: C.fg,
                          }}
                        >
                          {formatQuantity(c.qty)}
                        </span>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            changeQty(lineId, c.qty + 1);
                          }}
                          title={
                            isOut || isShort
                              ? "الزيادة تتجاوز المخزون المتاح"
                              : undefined
                          }
                          style={{
                            width: 44,
                            height: 44,
                            border: `1.5px solid ${isOut || isShort ? accent : C.border}`,
                            borderRadius: 8,
                            background: C.card,
                            cursor: "pointer",
                            fontSize: 22,
                            color: isOut || isShort ? accent : C.fg,
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          +
                        </button>
                      </div>
                    )}
                  </td>
                  <td
                    style={{
                      ...TD,
                      direction: "ltr",
                      fontWeight: 800,
                      fontSize: 14.5,
                      color: C.fg,
                    }}
                  >
                    {fmt(itemTotal(c))}
                  </td>
                  <td style={{ ...TD, padding: "6px" }}>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        removeRow(lineId);
                      }}
                      aria-label="حذف السطر"
                      style={{
                        width: 44,
                        height: 44,
                        background: "none",
                        border: "none",
                        cursor: "pointer",
                        color: C.mutedFg,
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <X aria-hidden size={18} />
                    </button>
                  </td>
                </motion.tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <CartPanelFooter
        C={C}
        cartLength={cart.length}
        itemCount={itemCount}
        flaggedCount={flaggedCount}
        anyOut={anyOut}
        total={total}
      />
    </div>
  );
}
