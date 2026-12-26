/**
 * ProductSearchBar — type-ahead product search + barcode resolver.
 *
 * - Live search via `trpc.catalog.posList` (for sale-side) or `catalog.forPurchase` (for purchase-side).
 * - Keyboard: ↑/↓ to navigate, Enter to add, Escape to close. Exact barcode match on Enter.
 * - When a scanner pastes a full barcode followed by Enter, we resolve via `catalog.byBarcode`
 *   (sale-side only). On purchase side, we fall back to substring match.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Camera, CheckCircle2, AlertCircle, Search, X } from "lucide-react";
import { keepPreviousData } from "@tanstack/react-query";
import { trpc } from "@/lib/trpc";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { fmtNum } from "./totals";
import { formatQuantity } from "@shared/quantityFormat";
import { variantDisplayName } from "@shared/variantDisplay";
import type { Currency, InvoiceLine, InvoiceType, PriceSource, PriceTier } from "./types";
import { useBarcodeInput } from "@/hooks/useBarcodeInput";
import { BarcodeSearchCue, barcodeSearchInputClass } from "@/components/scan/BarcodeSearchCue";
import { estimatedPurchaseUnitPrice } from "./purchasePrice";
import {
  buildProductPricingContext,
  createPricingIntentEpoch,
  createPricingContextRequestGuard,
  resolveExactBeforeFuzzy,
  type ExactProductResolution,
  type PricingIntentEpoch,
} from "./productSearchResolution";
import { playReadyBeep } from "@/lib/notifyBeep";

export interface ProductSearchBarProps {
  invoiceType: InvoiceType;
  branchId: number;
  tier: PriceTier;
  customerId?: number | null;
  /** ساعة نية مشتركة مع InvoiceHeader؛ تبطل مسح السياق السابق قبل انتظار React render. */
  pricingIntentEpoch?: PricingIntentEpoch;
  onAddProduct: (line: InvoiceLine) => void;
  /** Optional callback for "not found" / errors. */
  onNotify?: (msg: string, kind: "error" | "info") => void;
  /**
   * Codex #980 (٤/٩/٢٦): عملةُ أمر الشراء وسعرُ تثبيته — يمرَّرا من `PurchaseNew`/`PurchaseEdit`
   * عبر `ProductTable`. الحقلان يخصّان جانب الشراء فقط، والقيم الافتراضية (`IQD`/`""`) تجعل
   * جانب البيع لا يتأثّر. `catalog.forPurchase.costPriceBase` يبقى بالدينار حتى للأمر الدولاريّ
   * ⇒ الفرع الدولاريّ يحتاج القسمةَ على `agreedRate`، وإلّا انتفخت ذمّةُ المورّد بمقداره.
   */
  purchaseCurrency?: Currency;
  purchaseAgreedRate?: string;
  placeholder?: string;
  compact?: boolean;
  className?: string;
  inputClassName?: string;
  autoFocus?: boolean;
  onScanStatus?: (status: "success" | "error") => void;
  catalogMode?: "sale" | "warehouse";
}

interface NormalizedRow {
  productId: number;
  categoryId?: number | null;
  variantId: number;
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
  unitName: string;
  conversionFactor: string;
  stockBase: number;
  stockBranchId: number;
  reservedBase: number; // المحجوز النشط (الحجوزات) — 0 في جانب الشراء
  availableBase: number; // المتاح التشغيلي للبيع = max(0, stockBase − reservedBase)
  /** خدمة بلا مخزون ذاتيّ — createSale يوسّع وصفتها لخصم المواد. */
  isService: boolean;
  /** بكج مركّب — stockBase/availableBase يمثلان عدد البكجات الممكن تركيبها. */
  isBundle: boolean;
  /** «يُباع بالطلب» (0318): صنفٌ مخزنيّ يقبله الخادم قبل توريده ⇒ لا يُوسَم نافداً. */
  allowBackorder: boolean;
  /** Sale price (sale side) OR cost (purchase side) — already in the unit, decimal string. */
  price: string;
  priceSource?: PriceSource;
  /** Cost in base unit (purchase side carries this; sale side gets it null when hidden). */
  costBase: string;
  category?: string | null;
}

function stockBadgeColor(stock: number): string {
  if (stock < 5) return "text-[var(--sem-neg)]";
  if (stock < 15) return "text-[var(--sem-warn)]";
  return "text-muted-foreground";
}

export function ProductSearchBar({
  invoiceType,
  branchId,
  tier,
  customerId,
  pricingIntentEpoch,
  onAddProduct,
  onNotify,
  purchaseCurrency = "IQD",
  purchaseAgreedRate = "",
  placeholder,
  compact = false,
  className,
  inputClassName,
  autoFocus = false,
  onScanStatus,
  catalogMode = "sale",
}: ProductSearchBarProps) {
  const isPurchase = invoiceType === "PURCHASE" || invoiceType === "PURCHASE_RETURN";
  const isWarehouse = !isPurchase && catalogMode === "warehouse";
  const branchesQ = trpc.branches.list.useQuery();
  const branchLabel = (id: number) => branchesQ.data?.find((b) => Number(b.id) === id)?.name ?? `فرع #${id}`;
  // فاتورة بيع متقدّمة (١٢/٨/٢٦): تُظهر خدمات الطباعة المفعّل عليها showInAdvancedSales.
  // وعروض الأسعار تُظهر الخدمات المفعّل عليها showInQuotations.
  const isAdvancedSale = invoiceType === "SALE";
  const isQuotation = invoiceType === "QUOTATION";

  const [query, setQuery] = useState("");
  const [showDrop, setShowDrop] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(-1);
  const [scanStatus, setScanStatus] = useState<"idle" | "success" | "error">("idle");
  const inputRef = useRef<HTMLInputElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const pricingContext = buildProductPricingContext({
    invoiceType,
    branchId,
    tier,
    customerId,
    purchaseCurrency,
    purchaseAgreedRate,
  });
  const pricingContextRef = useRef(pricingContext);
  const exactRequestGuardRef = useRef(createPricingContextRequestGuard(pricingContext));
  const localPricingIntentEpochRef = useRef(createPricingIntentEpoch());
  const activePricingIntentEpoch = pricingIntentEpoch ?? localPricingIntentEpochRef.current;
  // يغيّر الجيل فقط عند تغيّر سياق التسعير. المسوح المتوازية داخل السياق نفسه تبقى كلّها صالحة.
  exactRequestGuardRef.current.sync(pricingContext);
  pricingContextRef.current = pricingContext;

  // بحث ذكي: تأجيل ١٨٠ms (طلب واحد بعد استقرار الكتابة لا مع كل حرف) + التفعيل من حرفين.
  // جانب البيع لا يُبقي نتائج سياق عميل/فئة سابق؛ الشراء وحده يحتفظ بنتائجه أثناء الجلب.
  const debounced = useDebouncedValue(query, 180);
  const term = debounced.trim();
  const canSearch = term.length >= 2;
  // Sale-side query
  const posQ = trpc.catalog.posList.useQuery(
    {
      branchId,
      tier,
      query: term,
      limit: 50,
      includeAdvancedSaleServices: isAdvancedSale,
      includeQuotationServices: isQuotation,
      customerId,
    },
    { enabled: !isPurchase && !isWarehouse && canSearch, staleTime: 0 }
  );
  // Warehouse-side query (Transfers)
  const whQ = trpc.catalog.warehouseList.useQuery(
    { branchId, tier, query: term, limit: 50, includeBundles: true },
    { enabled: isWarehouse && canSearch, staleTime: 5_000 }
  );
  // Purchase-side query
  const purQ = trpc.catalog.forPurchase.useQuery(
    { branchId, query: term, limit: 50 },
    { enabled: isPurchase && canSearch, placeholderData: keepPreviousData, staleTime: 15_000 }
  );
  /** النتائج مطابقة للنص الحالي (لا تأجيل ولا جلب معلّق وطوله صالح) ⇒ Enter يضيف بأمان */
  const settled =
    term === query.trim() && query.trim().length >= 2 && !(isPurchase ? purQ.isFetching : isWarehouse ? whQ.isFetching : posQ.isFetching);

  const utils = trpc.useUtils();

  // ما يُعرض/يُبحر فيه: عند النزول تحت حرفين تُخفى النتائج القديمة العالقة
  // كي لا تُعرض مضلِّلةً ولا يضيفها Enter/الأسهم خطأً.
  const activePosRows = isWarehouse ? whQ.data : posQ.data;
  const results: NormalizedRow[] = useMemo(() => {
    if (query.trim().length < 2) return [];
    if (isPurchase) {
      return (purQ.data ?? []).map((r) => ({
        productId: r.productId,
        variantId: r.variantId,
        productUnitId: r.productUnitId,
        name: variantDisplayName(r),
        variantName: r.variantName,
        color: r.color,
        size: r.size,
        colorHex: r.colorHex,
        variantKind: r.variantKind,
        sku: r.sku,
        barcode: null,
        unitName: r.unitName,
        conversionFactor: r.conversionFactor,
        stockBase: r.stockBase ?? 0,
        stockBranchId: branchId,
        reservedBase: 0, // الشراء لا يعنيه المحجوز
        availableBase: r.stockBase ?? 0,
        isService: false,
        isBundle: false,
        allowBackorder: false, // جانب الشراء لا يعنيه وسمُ البيع بالطلب.
        // PUR-UNIT-01 (٤/٩/٢٦): سعر شراء الوحدة **تقديريّاً** = تكلفة الأساس × المعامل.
        // كان الحقلان يُملآن معاً بـcostPriceBase (بوحدة الأساس)، فدرزنٌ (معامل ١٢) بتكلفة
        // ١٥٠/قطعة يُضاف بسعرِ ١٥٠/درزن ⇒ يقسم الخادم على ١٢ فيصير `costPerBase = 12.50`
        // ويسمّم WAVG. المساعد المشترك يفصل: `price` بوحدة الصفّ، `costBase` مرجعُ الأساس.
        // Codex #980 (٤/٩/٢٦): الفرع الدولاريّ يقسم على سعر التثبيت، وبلا تثبيتٍ يترك الحقل
        // فارغاً حتى يضبطه المستخدم يدوياً (لا يضع رقماً دينارياً في حقل دولار).
        price: estimatedPurchaseUnitPrice(r.costPriceBase, r.conversionFactor, isPurchase ? purchaseCurrency : "IQD", isPurchase ? purchaseAgreedRate : null),
        costBase: r.costPriceBase,
      }));
    }
    return (activePosRows ?? []).map((r) => ({
      productId: r.productId,
      categoryId: "categoryId" in r ? (r.categoryId ?? null) : null,
      variantId: r.variantId,
      productUnitId: r.productUnitId,
      isBaseUnit: r.isBaseUnit !== false,
      name: variantDisplayName(r),
      variantName: r.variantName,
      color: r.color,
      size: r.size,
      colorHex: r.colorHex,
      variantKind: r.variantKind,
      sku: r.sku,
      barcode: r.barcode ?? null,
      unitName: r.isBundle === true && Number(r.conversionFactor) === 1 ? "بكج" : r.unitName,
      conversionFactor: r.conversionFactor,
      stockBase: r.stockBase ?? 0,
      stockBranchId: r.branchId,
      reservedBase: r.reservedBase ?? 0,
      availableBase: r.availableBase ?? (r.stockBase ?? 0),
      isService: r.isService || r.isPrintService,
      isBundle: r.isBundle === true,
      allowBackorder: r.allowBackorder === true,
      price: r.price ?? "0",
      priceSource: r.isContractPrice ? "CONTRACT" : "TIER",
      // التكلفة تصل من الخادم (`catalog.posList`) للمستخدم المخوَّل برؤيتها (مدير/أدمن)، ويُحجب
      // إلى null لغير المخوَّلين (كاشير) في `catalogRouter.redactPosCost` قبل الإرسال ⇒ لا تسرب.
      // شاشات المبيعات المتقدّمة (`SalesInvoiceNew`) تعرض عمود «التكلفة» و«الهامش٪» بهذه القيمة.
      costBase: r.costPriceBase ?? "0",
    }));
  }, [isPurchase, activePosRows, purQ.data, query, purchaseCurrency, purchaseAgreedRate]);

  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setShowDrop(false);
    };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, []);

  useEffect(() => {
    // تظهر القائمة دائماً مع نصّ بحث (نتائج أو حالة واضحة: قصير/جارٍ/لا نتائج) — لا صمت
    setShowDrop(query.trim().length > 0);
    setSelectedIdx(-1);
  }, [results, query]);

  const addRow = (r: NormalizedRow) => {
    const line: InvoiceLine = {
      productId: r.productId,
      categoryId: r.categoryId ?? null,
      variantId: r.variantId,
      productUnitId: r.productUnitId,
      isBaseUnit: r.isBaseUnit !== false,
      name: r.name,
      variantName: r.variantName,
      color: r.color,
      size: r.size,
      colorHex: r.colorHex,
      variantKind: r.variantKind,
      sku: r.sku,
      barcode: r.barcode,
      unit: r.unitName,
      qty: 1,
      conversionFactor: r.conversionFactor,
      stockBase: r.stockBase,
      stockBranchId: r.stockBranchId,
      reservedBase: r.reservedBase,
      availableBase: r.availableBase,
      isService: r.isService,
      isBundle: r.isBundle,
      allowBackorder: r.allowBackorder,
      price: r.price || "0",
      referencePrice: r.price || "0",
      priceSource: r.priceSource,
      costBase: r.costBase || "0",
      discount: "0",
      discountType: "percent",
      note: "",
    };
    onAddProduct(line);
    setScanStatus("success");
    playReadyBeep();
    onScanStatus?.("success");
    setTimeout(() => {
      setScanStatus((curr) => (curr === "success" ? "idle" : curr));
    }, 900);
    setQuery("");
    setShowDrop(false);
    inputRef.current?.focus();
  };

  async function resolveExactBarcode(
    code: string,
    options: { quietNotFound?: boolean } = {},
  ): Promise<ExactProductResolution> {
    const requestToken = exactRequestGuardRef.current.capture();
    const intentToken = activePricingIntentEpoch.capture();
    const isCurrentRequest = () => exactRequestGuardRef.current.isCurrent(
      requestToken,
      pricingContextRef.current,
    ) && activePricingIntentEpoch.isCurrent(intentToken);
    try {
      let row: Awaited<ReturnType<typeof utils.catalog.byBarcode.fetch>> | null = null;
      try {
        row =
          isPurchase || isWarehouse
            ? await utils.catalog.warehouseByBarcode.fetch({
                barcode: code,
                branchId,
                tier,
                includeBundles: isWarehouse,
              })
            : await utils.catalog.byBarcode.fetch({ barcode: code, branchId, tier, customerId });
      } catch {
        if (!isCurrentRequest()) return "STALE";
        // إذا كان المستخدم لا يملك صلاحية كتالوج المنتجات أو حدث خطأ، ننتقل للفحص الاحتياطي
        row = null;
      }
      if (!isCurrentRequest()) return "STALE";

      if (row) {
        if (isPurchase) {
          // warehouseByBarcode يثبت المالك الأساسي/البديل أولاً (بما فيه المواد الخام ومستلزمات التشغيل)؛
          // ثم نأخذ بيانات التكلفة من بوابة الشراء بمعرّف الوحدة الدقيق.
          let purchaseRows: Awaited<ReturnType<typeof utils.catalog.forPurchase.fetch>> = [];
          try {
            purchaseRows = await utils.catalog.forPurchase.fetch({
              branchId,
              unitIds: [row.productUnitId],
              limit: 1,
            });
          } catch {
            if (!isCurrentRequest()) return "STALE";
            purchaseRows = [];
          }
          if (!isCurrentRequest()) return "STALE";
          const purchaseRow = purchaseRows.find((candidate) => candidate.productUnitId === row.productUnitId);
          if (purchaseRow) {
            addRow({
              productId: purchaseRow.productId,
              variantId: purchaseRow.variantId,
              productUnitId: purchaseRow.productUnitId,
              name: variantDisplayName(purchaseRow),
              variantName: purchaseRow.variantName,
              color: purchaseRow.color,
              size: purchaseRow.size,
              colorHex: purchaseRow.colorHex,
              variantKind: purchaseRow.variantKind,
              sku: purchaseRow.sku,
              barcode: row.barcode ?? null,
              unitName: purchaseRow.unitName,
              conversionFactor: purchaseRow.conversionFactor,
              stockBase: purchaseRow.stockBase ?? 0,
              stockBranchId: branchId,
              reservedBase: 0,
              availableBase: purchaseRow.stockBase ?? 0,
              isService: false,
              isBundle: false,
              allowBackorder: false,
              price: estimatedPurchaseUnitPrice(
                purchaseRow.costPriceBase,
                purchaseRow.conversionFactor,
                purchaseCurrency,
                purchaseAgreedRate || null,
              ),
              costBase: purchaseRow.costPriceBase,
            });
            return "FOUND";
          }
        } else {
          addRow({
            productId: row.productId,
            categoryId: "categoryId" in row ? (row.categoryId ?? null) : null,
            variantId: row.variantId,
            productUnitId: row.productUnitId,
            isBaseUnit: row.isBaseUnit !== false,
            name: variantDisplayName(row),
            variantName: row.variantName,
            color: row.color,
            size: row.size,
            colorHex: row.colorHex,
            variantKind: row.variantKind,
            sku: row.sku,
            barcode: row.barcode ?? null,
            unitName: row.isBundle === true && Number(row.conversionFactor) === 1 ? "بكج" : row.unitName,
            conversionFactor: row.conversionFactor,
            stockBase: row.stockBase ?? 0,
            stockBranchId: row.branchId,
            reservedBase: row.reservedBase ?? 0,
            availableBase: row.availableBase ?? (row.stockBase ?? 0),
            isService: row.isService || row.isPrintService,
            isBundle: row.isBundle === true,
            allowBackorder: row.allowBackorder === true,
            price: row.price ?? "0",
            priceSource: row.isContractPrice ? "CONTRACT" : "TIER",
            costBase: "0",
          });
          return "FOUND";
        }
      }

      // خط دفاع/احتياط للمرتجعات: فحص الأصناف المتوقفة/غير النشطة أو عند غياب صلاحية الكتالوج المباشرة
      try {
        const retItem = await utils.returns.lookupItemForReturn.fetch({ barcode: code });
        if (!isCurrentRequest()) return "STALE";
        if (retItem) {
          addRow({
            productId: retItem.productId,
            variantId: retItem.variantId,
            productUnitId: Number(retItem.productUnitId || 0),
            name: variantDisplayName(retItem),
            variantName: retItem.variantName,
            color: (retItem as any).color,
            size: (retItem as any).size,
            colorHex: (retItem as any).colorHex,
            variantKind: (retItem as any).variantKind,
            sku: retItem.sku || "",
            barcode: retItem.barcode ?? code,
            unitName: retItem.unitName || "قطعة",
            conversionFactor: "1",
            stockBase: retItem.currentStock ?? 0,
            stockBranchId: branchId,
            reservedBase: 0,
            availableBase: retItem.currentStock ?? 0,
            isService: false,
            isBundle: false,
            allowBackorder: true,
            price: isPurchase ? (retItem.costPrice || "0") : (retItem.retailPrice || retItem.lowestHistoricalPrice || "0"),
            costBase: retItem.costPrice || "0",
          });
          return "FOUND";
        }
      } catch {
        if (!isCurrentRequest()) return "STALE";
        // تجاهل الخطأ في الفحص الاحتياطي
      }

      if (!isCurrentRequest()) return "STALE";
      if (!options.quietNotFound) {
        setScanStatus("error");
        onScanStatus?.("error");
        setTimeout(() => {
          setScanStatus((curr) => (curr === "error" ? "idle" : curr));
        }, 900);
        onNotify?.(`الباركود غير معروف: ${code}`, "error");
      }
      return "NOT_FOUND";
    } catch (error) {
      if (!isCurrentRequest()) return "STALE";
      setScanStatus("error");
      onScanStatus?.("error");
      setTimeout(() => {
        setScanStatus((curr) => (curr === "error" ? "idle" : curr));
      }, 900);
      onNotify?.(error instanceof Error ? error.message : "تعذّر الاتصال بالخادم", "error");
      return "BLOCKED";
    }
  }

  // موحَّدٌ مع خطّاف الكاشير `useSmartScanInput` عبر `useBarcodeInput` (١٥/٩): بحثٌ بالاسم والمسحٌ
  // بالسلوك نفسه في كلّ الشاشات — الكتابة العربية بالمسافة تُقبَل، والمسح (رقميّ/أبجديّ) يُحلّ.
  const barcodeInput = useBarcodeInput((code) => { void resolveExactBarcode(code); });

  const handleKey = async (e: KeyboardEvent<HTMLInputElement>) => {
    barcodeInput.handleKeyDown(e, setQuery);
    if (e.defaultPrevented) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIdx((i) => Math.min(i + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const code = query.trim();
      if (code) {
        const decision = await resolveExactBeforeFuzzy(
          () => resolveExactBarcode(code, { quietNotFound: true }),
          () => selectedIdx >= 0
            ? results[selectedIdx]
            : settled && results.length === 1 ? results[0] : undefined,
        );
        if (decision.status === "NOT_FOUND") {
          if (decision.fuzzy) {
            addRow(decision.fuzzy);
          } else {
            setScanStatus("error");
            onScanStatus?.("error");
            setTimeout(() => {
              setScanStatus((curr) => (curr === "error" ? "idle" : curr));
            }, 900);
            onNotify?.(`لم يتم العثور على صنف مطابق: ${code}`, "error");
          }
        }
      }
    } else if (e.key === "Escape") { barcodeInput.reset();
      setShowDrop(false);
      setQuery("");
    }
  };

  const loading = (isPurchase ? purQ.isFetching : posQ.isFetching) && query.trim().length > 0;
  // يشمل مهلة debounce أيضاً: لا تُثبّت نتيجة النص السابق قبل أن يصبح query الحالي مستقراً.
  const salePricingPending = !isPurchase && !settled;

  return (
    <div ref={wrapRef} className={cn("relative", className)}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative w-full min-w-0 flex-1 sm:min-w-72">
          {/* توحيد بصريّ (٢٥/٨): استعمال `barcodeSearchInputClass` + `<BarcodeSearchCue />` كنمطٍ موحَّد
              عبر كلّ الشاشات (Reception/PrintPOS/POS/Bundle/Studio/Production/WorkOrders).
              ملاحظة: الشارة مثبَّتة على `right-2` **فيزيائياً** (لا logical)، والمستنَد RTL:
                • `right-*` (physical) = `start-*` (logical) في RTL ⇒ نفس الجانب البصريّ ⇒ تضارب.
              فأيقونة البحث + زرّ المسح على `end-*` (logical) لينحسبا للجانب المقابل بصرياً
              (اليسار في RTL)، مع `pe-10` padding للجانب نفسه. Codex #777 أمسك التضارب الأصليّ. */}
          <span aria-hidden className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2 text-muted-foreground">
            <Search aria-hidden className="size-4" />
          </span>
          <Input
            ref={inputRef}
            data-product-search="1"
            autoFocus={autoFocus}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (scanStatus !== "idle") setScanStatus("idle");
            }}
            onKeyDown={handleKey}
            onFocus={() => {
              if (results.length > 0) setShowDrop(true);
            }}
            placeholder={placeholder ?? "ابحث بالاسم أو رمز الصنف أو امسح الباركود..."}
            className={cn(
              compact ? "h-9 text-xs" : "h-11 text-sm",
              "pe-10 transition-all duration-200",
              barcodeSearchInputClass,
              scanStatus === "success" && "border-emerald-500 ring-2 ring-emerald-500/40 bg-emerald-50/20 dark:bg-emerald-950/20",
              scanStatus === "error" && "border-destructive ring-2 ring-destructive/40 bg-destructive/10 animate-pulse",
              inputClassName
            )}
            aria-label="بحث المنتجات"
          />
          {scanStatus === "success" && (
            <span className="pointer-events-none absolute end-10 top-1/2 -translate-y-1/2 text-emerald-600 font-bold text-xs flex items-center gap-1 bg-emerald-100/90 dark:bg-emerald-950/90 px-1.5 py-0.5 rounded shadow-xs animate-in fade-in zoom-in-95">
              <CheckCircle2 className="size-3.5 text-emerald-600 dark:text-emerald-400" />
              <span className="text-[11px]">تمت الإضافة</span>
            </span>
          )}
          {scanStatus === "error" && (
            <span className="pointer-events-none absolute end-10 top-1/2 -translate-y-1/2 text-destructive font-bold text-xs flex items-center gap-1 bg-destructive/15 dark:bg-destructive/30 px-1.5 py-0.5 rounded shadow-xs animate-in fade-in zoom-in-95">
              <AlertCircle className="size-3.5 text-destructive" />
              <span className="text-[11px]">غير موجود</span>
            </span>
          )}
          {query && scanStatus === "idle" && (
            <button
              type="button"
              aria-label="مسح"
              onClick={() => {
                barcodeInput.reset();
                setQuery("");
                inputRef.current?.focus();
              }}
              className="absolute end-9 top-1/2 -translate-y-1/2 rounded-md p-1 text-sm text-muted-foreground hover:bg-muted"
            >
              <X aria-hidden className="size-4" />
            </button>
          )}
          <BarcodeSearchCue />
        </div>
        <div className="flex w-full shrink-0 gap-2 sm:w-auto">
          <div
            className={cn(
              "flex flex-1 items-center justify-center gap-1.5 rounded-lg border font-bold sm:flex-none transition-colors",
              compact ? "h-9 px-2.5 text-[11px]" : "h-11 px-3 text-xs",
              scanStatus === "success"
                ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300"
                : scanStatus === "error"
                ? "border-destructive bg-destructive/10 text-destructive"
                : "border-primary/50 bg-primary/10 text-primary"
            )}
          >
            <Camera aria-hidden className="size-4" /> قارئ باركود
          </div>
          <div
            className={cn(
              "flex shrink-0 items-center rounded-md bg-muted px-2 py-1 font-semibold text-muted-foreground",
              compact ? "text-[10px]" : "text-[11px]"
            )}
          >
            F2 للبحث
          </div>
        </div>
      </div>

      {showDrop && (
        <div className="absolute inset-x-0 top-[calc(100%+4px)] z-40 overflow-hidden rounded-xl border bg-card shadow-xl">
          {query.trim().length < 2 && (
            <div className="px-4 py-3 text-center text-xs text-muted-foreground">اكتب حرفين فأكثر للبحث…</div>
          )}
          {query.trim().length >= 2 && results.length === 0 && (
            <div className="px-4 py-3 text-center text-xs text-muted-foreground">
              {loading ? "جارٍ البحث…" : <>لا نتائج لـ «{query.trim()}» — جرّب كلمة أقصر أو امسح الباركود</>}
            </div>
          )}
          {/* لا يمكن تثبيت نتيجة بيع أثناء جلب سياق عميل/فئة جديد. */}
          <div className={cn("max-h-80 overflow-auto", loading && "opacity-60")}>
          {results.map((p, i) => (
              <div
                key={p.productUnitId}
                onClick={() => { if (!salePricingPending) addRow(p); }}
                aria-disabled={salePricingPending}
                className={cn(
                  "grid cursor-pointer grid-cols-[1fr_auto] gap-3 border-b px-4 py-2.5 last:border-b-0 transition",
                  salePricingPending && "cursor-not-allowed",
                  i === selectedIdx ? "bg-primary/10" : "hover:bg-muted"
                )}
              >
                <div>
                  <div className="text-sm font-bold text-foreground">
                    {p.name}
                    {p.isService && (
                      <span className="ms-2 rounded-full bg-[var(--sem-pos-bg)] px-2 py-0.5 text-[10px] font-bold text-[var(--sem-pos)]">خدمة</span>
                    )}
                    {p.isBundle && (
                      <span className="ms-2 rounded-full bg-[var(--sem-info-bg)] px-2 py-0.5 text-[10px] font-bold text-[var(--sem-info)]">بكج</span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap gap-2 text-[11px] text-muted-foreground">
                    <span>{p.sku}</span>
                    <span>•</span>
                    <span>{p.unitName}</span>
                    <span>•</span>
                    <span>الفرع: {branchLabel(p.stockBranchId)}</span>
                    <span>•</span>
                    {p.isService ? (
                      <span>بلا مخزون ذاتيّ (تُخصَم موادها)</span>
                    ) : p.isBundle ? (
                      <span>المتاح كبكج كامل: {formatQuantity(p.availableBase)}</span>
                    ) : (
                      <>
                        <span>فعلي: {formatQuantity(p.stockBase)}</span>
                        <span>•</span>
                        <span className={stockBadgeColor(p.availableBase)}>متاح للبيع: {formatQuantity(p.availableBase)}</span>
                        {p.reservedBase > 0 && (
                          <>
                            <span>•</span>
                            <span className="text-[var(--sem-warn)]">محجوز: {formatQuantity(p.reservedBase)}</span>
                            {p.reservedBase > p.stockBase && (
                              <>
                                <span>•</span>
                                <span>زيادة حجز: {formatQuantity(p.reservedBase - p.stockBase)}</span>
                              </>
                            )}
                          </>
                        )}
                      </>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 flex-col items-end justify-center">
                  <div dir="ltr" className="text-base font-extrabold text-primary">
                    {fmtNum(p.price)}
                  </div>
                  <div className="text-[10px] text-muted-foreground">
                    د.ع / {p.unitName}
                    {/* PUR-UNIT-01: على جانب الشراء السعر مشتقٌّ من آخر تكلفةٍ × معامل الوحدة —
                        ليست ورقة المورّد. الوسم يُعلم المستعمل أنّه قابل للتعديل قبل الإرسال. */}
                    {isPurchase && (
                      <span className="ms-1 rounded bg-muted px-1 py-0.5 text-[9px] font-bold text-muted-foreground">
                        تقديريّ
                      </span>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
