/**
 * Shared types & constants for the invoice editor.
 *
 * Ported (TypeScript + RTL/Arabic) from `_design-bundle/project/invoice-data.jsx`.
 * Server-truth shapes (catalog/customers/suppliers) come from tRPC — these types
 * are local to the editor's reducer/state and are merged with server rows on add.
 */

import type { DigitalCheckoutLineMeta } from "@/components/pos/digitalBasket";

export type InvoiceType = "SALE" | "PURCHASE" | "QUOTATION" | "SALE_RETURN" | "PURCHASE_RETURN";
export type PriceTier = "RETAIL" | "WHOLESALE" | "GOVERNMENT";
export type PaymentTerm = "CASH" | "CREDIT" | "INSTALLMENT";
export type PaymentMethod = "CASH" | "CARD" | "TRANSFER" | "CHECK" | "WALLET";
export type Currency = "IQD" | "USD";
export type DiscountType = "percent" | "amount";
export type PriceSource = "TIER" | "CONTRACT" | "MANUAL";
export interface ResolvedLinePrice {
  price: string;
  priceSource: Exclude<PriceSource, "MANUAL">;
}

/** One line in the invoice cart. Money fields are kept as strings (decimal-safe). */
export interface InvoiceLine {
  /** Product id (for grouping/display). */
  productId: number;
  categoryId?: number | null;
  variantId: number;
  /** Stable key for ADD_ITEM dedupe. */
  productUnitId: number;
  isBaseUnit?: boolean;
  name: string;
  variantName?: string | null;
  color?: string | null;
  size?: string | null;
  colorHex?: string | null;
  variantKind?: string | null;
  sku: string;
  barcode: string | null;
  /** Unit label (قطعة/درزن/...). */
  unit: string;
  /** Quantity in the chosen unit (not base). */
  qty: number;
  /** Conversion factor unit → base (for inventoryService.applyMovement). */
  conversionFactor: string;
  /** Stock at the active branch in base units. */
  stockBase: number;
  /** الفرع الفعلي الذي جاءت منه لقطة المخزون بعد عزل الحساب خادمياً. */
  stockBranchId?: number;
  /** Active reservations in base units. Missing means the snapshot still needs a live refresh. */
  reservedBase?: number;
  /** Sellable quantity in base units, clamped at zero. Missing means the snapshot is stale/unknown. */
  availableBase?: number;
  /** خدمة (١٢/٨/٢٦): الخدمة بلا مخزون ذاتيّ ⇒ لا نُظهر تحذير «خارج المخزون»؛ createSale يخصم موادها من الوصفة. */
  isService?: boolean;
  /** بكج مركّب: الكمية الأساس هنا عدد البكجات، والمخزون مشتق من المكوّنات. */
  isBundle?: boolean;
  /** «يُباع بالطلب» (0318): صنفٌ مخزنيّ يقبله الخادم قبل توريده ⇒ لا يُوسَم «نافذاً» ولا «ناقصاً». */
  allowBackorder?: boolean;
  /** Unit price (decimal string). */
  price: string;
  /**
   * السعر المرجعي الآلي الذي ملأه الكتالوج (عقد العميل أو فئته). اختلاف `price` عنه يعني
   * تجاوزاً يدوياً صريحاً؛ غيابه في سطر legacy يجعل الحفظ يحافظ على السعر الظاهر fail-safe.
   */
  referencePrice?: string | null;
  /** مصدر نيّة السعر المحفوظ؛ NULL/undefined يعني سطر legacy ملتبس ويُحفظ fail-safe كتجاوز. */
  priceSource?: PriceSource | null;
  /** Cost per base unit (decimal string) — hidden from cashier; required by purchases. */
  costBase: string;
  /** Per-line discount, percent (0-100) or absolute amount (in invoice currency). */
  discount: string;
  discountType: DiscountType;
  promotionId?: number | null;
  promotionName?: string | null;
  promotionDiscount?: string | null;
  autoPromoManaged?: boolean;
  note: string;
  /**
   * هدايا الفاتورة (0149، فاتورة البيع فقط): سطرٌ مُهدىً — يُعرَض ويُطبَع بقيمة صفر ولا يدخل
   * المجموع الفرعيّ، ويُخصَم من المخزون كسائر البنود. اختياريّ كي لا تتأثّر بقيّة المحرّرات
   * (شراء/عرض سعر/مرتجع) التي تُنشئ أسطراً بلا هذا الحقل. التسعير والتكلفة يحسمهما الخادم.
   */
  isGift?: boolean;
  /** بيانات تنفيذ الكرت/الاشتراك كما ثُبّتت عند إضافته من سلة المزوّد. */
  digital?: DigitalCheckoutLineMeta;
  /** اختيارات ألوان/متغيرات مواد الوصفة المحفوظة على البند عند تصحيح/إعادة إصدار الفاتورة. */
  recipeSelections?: import("@shared/recipeVariantSelection").RecipeLineSelectionWithMeta[];
}

export interface InvoiceState {
  invoiceNumber: string;
  date: string; // YYYY-MM-DD
  entityId: number | null;
  branchId: number;
  tier: PriceTier;
  paymentTerms: PaymentTerm;
  paymentMethod: PaymentMethod;
  dueDate: string;
  expectedDeliveryDate: string;
  currency: Currency;
  /**
   * **قيمة فاتورة المورّد الورقيّة بعملة الأمر** (PURCHASE فقط) — ضابط مطابقةٍ اختياريّ يُرسَل
   * كـ`supplierInvoiceTotal`؛ الخادم يرفض الحفظ إن خالفت مجموعَ البنود برسالةٍ تحمل الرقمين
   * والفرق. كان اسمها `usdTotal` ومقصورةً على الدولار **بلا أيّ حقلٍ يملؤها في أيّ شاشة** ⇒
   * الضابط كلّه مُعطَّل عملياً (بلاغ المالك ١٧/٨/٢٦: «لا يمكن مطابقتها مع المورد وقيمة الفاتورة»).
   */
  supplierInvoiceTotal: string;
  /** سعر تثبيت فاتورة الشراء: دينار عراقي لكل دولار. */
  agreedRate: string;
  salesRepId: number | "";
  refInvoice: string;
  poReference: string;
  validUntil: string;
  notes: string;
  terms: string;
  /** Decimal string. */
  globalDiscount: string;
  globalDiscountType: DiscountType;
  shipping: string;
  /**
   * إفصاح التوصيل المجّاني (0152، فاتورة البيع): `true` = وُصِّل الطلب وأُهديت أجرته، وقيمة
   * `shipping` حينها هي **المُتنازَل عنه** لا مبلغٌ يُقبض. يميّز «توصيل مجّاني» عن «بلا توصيل»
   * (كلاهما كان صفراً). لا يدخل الإجمالي ولا الإيراد — إفصاحٌ للزبون وللتقارير.
   */
  shippingFree: boolean;
  /** Explicit purchase-shipping payment declaration; RESET must discard it. */
  shippingFundingSource: "ACCRUAL" | "DRAWER";
  otherExpenses: string;
  paidAmount: string;
  /** تفعيل ضريبة على مستوى الفاتورة (اختياري — العراق VAT=0% افتراضياً). */
  taxEnabled: boolean;
  /** نسبة الضريبة% تُطبَّق على (المجموع الفرعي − الخصومات) عند تفعيل taxEnabled. */
  taxRatePercent: string;
  items: InvoiceLine[];
}

export type InvoiceAction =
  | { type: "REPLACE_STATE"; state: InvoiceState }
  | { type: "SET_FIELD"; field: keyof Omit<InvoiceState, "items">; value: InvoiceState[keyof Omit<InvoiceState, "items">] }
  | { type: "SET_TIER_PRICES"; tier: PriceTier; pricesByUnitId: Record<number, ResolvedLinePrice> }
  | { type: "SET_ENTITY_PRICES"; id: number | null; tier?: PriceTier; pricesByUnitId: Record<number, ResolvedLinePrice> }
  | {
      type: "SET_STOCK_SNAPSHOTS";
      snapshotsByUnitId: Record<number, { stockBase: number; stockBranchId: number; reservedBase: number; availableBase: number; isService: boolean; allowBackorder: boolean }>;
      /** الوحدات التي استُعلم عنها فعلياً في هذه الدفعة — البنود خارجها لا تُصفَّر. */
      queriedUnitIds?: ReadonlySet<number> | readonly number[];
      /** الفرع الفعلي للقطة الخادمية عند غياب صفّ مخزني لوحدة مستعلَم عنها. */
      effectiveBranchId?: number;
    }
  | { type: "MARK_STOCK_STALE" }
  | { type: "SET_ENTITY"; id: number | null; tier?: PriceTier }
  | { type: "ADD_ITEM"; item: InvoiceLine }
  | { type: "ADD_ITEMS"; items: InvoiceLine[] }
  | { type: "UPDATE_ITEM"; idx: number; field: keyof InvoiceLine; value: InvoiceLine[keyof InvoiceLine] }
  | { type: "REMOVE_ITEM"; idx: number }
  | { type: "CLEAR_ITEMS" }
  | { type: "RESET"; invoiceType: InvoiceType };

/* ─── Static option lists (Arabic) ──────────────────────────────────────────── */
import { Upload, Download, ClipboardList, Undo2, Redo2, Banknote, Building2, Wallet, type LucideIcon } from "lucide-react";
import { CardBrandIcon } from "@/components/ui/CardBrandLogos";

export interface InvoiceTypeMeta {
  key: InvoiceType;
  label: string;
  prefix: string;
  icon: LucideIcon;
  /** Tailwind classes for the active tab/button background + ring color. */
  colorBg: string;
  colorRing: string;
  /** raw hex for boxShadow fallback. */
  colorHex: string;
}

export const INVOICE_TYPES: Record<InvoiceType, InvoiceTypeMeta> = {
  SALE:            { key: "SALE",            label: "فاتورة بيع",  prefix: "INV", icon: Upload,         colorBg: "bg-indigo-600",  colorRing: "ring-indigo-300",  colorHex: "#4f46e5" },
  PURCHASE:        { key: "PURCHASE",        label: "فاتورة شراء", prefix: "PO",  icon: Download,       colorBg: "bg-emerald-600", colorRing: "ring-emerald-300", colorHex: "#059669" },
  QUOTATION:       { key: "QUOTATION",       label: "عرض سعر",     prefix: "QT",  icon: ClipboardList,  colorBg: "bg-amber-500",   colorRing: "ring-amber-300",   colorHex: "#d97706" },
  SALE_RETURN:     { key: "SALE_RETURN",     label: "مرتجع بيع",   prefix: "SR",  icon: Undo2,          colorBg: "bg-rose-600",    colorRing: "ring-rose-300",    colorHex: "#e11d48" },
  PURCHASE_RETURN: { key: "PURCHASE_RETURN", label: "مرتجع شراء",  prefix: "PR",  icon: Redo2,          colorBg: "bg-fuchsia-600", colorRing: "ring-fuchsia-300", colorHex: "#c026d3" },
};

export const TIER_OPTIONS: Array<{ value: PriceTier; label: string }> = [
  { value: "RETAIL",     label: "مفرد" },
  { value: "WHOLESALE",  label: "جملة" },
  { value: "GOVERNMENT", label: "حكومي" },
];

export const PAYMENT_TERMS: Array<{ value: PaymentTerm; label: string }> = [
  { value: "CASH",        label: "نقدي" },
  { value: "CREDIT",      label: "آجل (ذمة)" },
  { value: "INSTALLMENT", label: "أقساط" },
];

export const PAYMENT_METHODS: Array<{ value: PaymentMethod; label: string; icon: LucideIcon }> = [
  { value: "CASH",     label: "نقدي",   icon: Banknote },
  { value: "CARD",     label: "بطاقة",  icon: CardBrandIcon },
  { value: "TRANSFER", label: "تحويل",  icon: Building2 },
  { value: "WALLET",   label: "محفظة",  icon: Wallet },
];

export const CURRENCIES: Array<{ value: Currency; label: string; symbol: string }> = [
  { value: "IQD", label: "دينار عراقي (د.ع)", symbol: "د.ع" },
  { value: "USD", label: "دولار أمريكي ($)",  symbol: "$" },
];

/** Server-truth entity row shape (compatible with `trpc.customers.list` & `suppliers.list`). */
export interface EntityRow {
  id: number;
  name: string;
  phone?: string | null;
  /** AR/AP balance (decimal string). Positive = they owe us. */
  currentBalance?: string | null;
  defaultPriceTier?: PriceTier | null;
}
