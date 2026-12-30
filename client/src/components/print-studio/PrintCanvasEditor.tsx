import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowDown,
  ArrowUp,
  Banknote,
  Barcode,
  BookOpen,
  Check,
  ClipboardList,
  Clock,
  Copy,
  Eye,
  EyeOff,
  FileText,
  GripVertical,
  Lock,
  Plus,
  Printer,
  Receipt,
  Redo2,
  Ruler,
  Save,
  ShoppingBag,
  Trash2,
  Undo2,
} from "lucide-react";
import {
  DEFAULT_TABLE_COL_ORDER,
  LOCKED_PRINT_BLOCKS,
  defaultPrintDesignConfig,
  enforcePrintDesignLocks,
  evaluatePrintCondition,
  resolvePrintDesignConfig,
  resolvePrintFontStack,
  resolvePrintTemplateVars,
  type PrintBlockKind,
  type PrintCanvasBlock,
  type PrintConditionType,
  type PrintDesignConfig,
  type PrintDividerStyle,
  type PrintFloatingElement,
  type PrintFloatingElementType,
  type PrintSurfaceDesign,
  type PrintSurfaceKey,
  type PrintTableColKey,
  type PrintTemplateContext,
  type SavedPrintTemplate,
} from "@shared/printDesignConfig";
import { formatArabicMoneyWords } from "@shared/tafqit";
import { code128Svg } from "@/lib/printing/barcode";
import { paymentMethodLabel } from "@/lib/paymentMethod";
import {
  PRINT_FLOW_BLOCK_PRESETS,
  RICH_FLOW_BLOCK_KINDS,
  renderRichFlowBlockHtml,
} from "@/lib/printing/customPrintBlocksHtml";
import { trpc } from "@/lib/trpc";
import { CO, logoUrl, openPrintWindow } from "@/lib/printing/brand";
import { labelDocHtml } from "@/lib/printing/labelDesign";
import { buildBrowserReceiptHtml, buildWorkOrderReceiptHtml } from "@/lib/printing/docs/browserReceipts";
import { buildShiftCloseHtml } from "@/lib/printing/docs/shift";
import {
  buildPurchaseInvoiceV2Html,
  buildSalesInvoiceV2Html,
  buildStatementV2Html,
  buildVoucherV2Html,
} from "@/lib/printing/printTemplatesV2";
import { buildThermalCalibrationHtml } from "@/lib/printing/printerCalibrationHtml";
import { qrCodeSvgSync } from "@/lib/printing/qr";
import {
  getActivePrintDesign,
  setActivePrintDesign,
  subscribePrintDesign,
  withTemporaryPrintDesign,
} from "@/lib/printing/printDesignStore";
import { notify } from "@/lib/notify";
import {
  FloatingStudioBar,
  HorizontalMillimeterRuler,
  type PrintSampleScenario,
} from "./PrintCanvasRulers";
import { FloatingCanvasLayer } from "./FloatingCanvasLayer";
import { PrintBlockInspector } from "./PrintBlockInspector";

type SurfaceKey = PrintSurfaceKey;
const isA4Surface = (s: PrintSurfaceKey) =>
  s === "a4" || s === "purchaseA4" || s === "voucherA4" || s === "statementA4";
const isThermalSurface = (s: PrintSurfaceKey) =>
  s === "thermal80" || s === "workOrder80" || s === "shiftClose80";

const CONDITION_LABELS: Record<PrintConditionType, string> = {
  always: "إظهار دائماً",
  has_discount: "فقط عند وجود خصم",
  has_customer: "فقط للعميل المسجّل",
  has_delivery: "فقط لفواتير التوصيل",
  is_credit: "فقط للآجل / المتبقي > 0",
  total_gte: "إذا كان الإجمالي ≥ مبلغ",
};

function formatConditionLabel(condition: PrintCanvasBlock["condition"]): string {
  if (!condition || condition.type === "always") return "";
  if (condition.type === "total_gte") {
    return `الإجمالي ≥ ${(condition.threshold ?? 0).toLocaleString("en-US")} د.ع`;
  }
  return CONDITION_LABELS[condition.type];
}

const ADDABLE_BLOCKS = PRINT_FLOW_BLOCK_PRESETS;

const STANDARD_ITEMS = [
  { name: "دفتر جامعي سلك علوي 200 ورقة", unit: "دفتر", qty: 2, price: 3500, total: 7000, barcode: "629104150021" },
  { name: "قلم جاف يوني بول 0.7 أزرق", unit: "قطعة", qty: 4, price: 1500, total: 6000, barcode: "490277891384" },
];

const LONG_ITEMS = [
  ...STANDARD_ITEMS,
  { name: "ورق طباعة A4 أبيض 80 غرام (رزمة 500 ورقة)", unit: "رزمة", qty: 1, price: 6500, total: 6500, barcode: "880123456789" },
  { name: "ملف أرشفة كرتوني عريض 7 سم", unit: "قطعة", qty: 3, price: 2000, total: 6000, barcode: "629104150088" },
  { name: "أقلام تظليل فوسفورية 6 ألوان", unit: "علبة", qty: 1, price: 4500, total: 4500, barcode: "400540154806" },
];

const FONT_WEIGHT_CLASS = {
  normal: "font-normal",
  medium: "font-semibold",
  bold: "font-bold",
  extrabold: "font-black",
} as const;

function dividerBorderStyle(style: PrintDividerStyle | undefined, color: string): string | undefined {
  if (!style || style === "none") return undefined;
  const width = style === "double" ? "3px" : "1px";
  return `${width} ${style} ${color}`;
}

function isCustomBlockKind(kind: PrintBlockKind): boolean {
  return RICH_FLOW_BLOCK_KINDS.has(kind);
}

/** عنصر طبقة قابل للسحب عبر @dnd-kit في الشريط الجانبي. */
function SortableLayerRow({
  block,
  selected,
  onSelect,
  onToggleVisible,
  onMove,
  index,
  total,
}: {
  block: PrintCanvasBlock;
  selected: boolean;
  onSelect: () => void;
  onToggleVisible: () => void;
  onMove: (delta: -1 | 1) => void;
  index: number;
  total: number;
}) {
  const locked = LOCKED_PRINT_BLOCKS.has(block.kind);
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: `layer:${block.id}`,
    data: { blockId: block.id },
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      onClick={onSelect}
      className={`group flex items-center gap-1.5 rounded-xl border px-2 py-1.5 text-xs transition ${
        isDragging ? "z-30 opacity-45 ring-2 ring-primary/40" : ""
      } ${
        selected
          ? "border-sky-500 bg-sky-500/10 text-foreground shadow-2xs"
          : "border-border/70 bg-background/85 text-foreground hover:bg-muted/60"
      } ${!block.visible ? "opacity-55" : ""}`}
    >
      <button
        type="button"
        {...attributes}
        {...listeners}
        aria-label={`سحب ${block.label} لإعادة الترتيب`}
        className="inline-flex size-6 shrink-0 cursor-grab items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground active:cursor-grabbing"
        title="اسحب لإعادة الترتيب"
        onClick={(e) => e.stopPropagation()}
      >
        <GripVertical aria-hidden className="size-3.5" />
      </button>

      <span className="min-w-0 flex-1 truncate font-bold">{block.label}</span>

      <div className="flex shrink-0 items-center gap-0.5 opacity-80 group-hover:opacity-100">
        <button
          type="button"
          aria-label={`تحريك ${block.label} لأعلى`}
          onClick={(e) => {
            e.stopPropagation();
            onMove(-1);
          }}
          disabled={index === 0}
          className="inline-flex size-5 items-center justify-center rounded hover:bg-muted disabled:opacity-30"
          title="تحريك لأعلى"
        >
          <ArrowUp aria-hidden className="size-3" />
        </button>
        <button
          type="button"
          aria-label={`تحريك ${block.label} لأسفل`}
          onClick={(e) => {
            e.stopPropagation();
            onMove(1);
          }}
          disabled={index === total - 1}
          className="inline-flex size-5 items-center justify-center rounded hover:bg-muted disabled:opacity-30"
          title="تحريك لأسفل"
        >
          <ArrowDown aria-hidden className="size-3" />
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onToggleVisible();
          }}
          className="inline-flex size-5 items-center justify-center rounded hover:bg-muted"
          aria-label={
            locked
              ? `محمي محاسبياً وقانونياً: ${block.label}`
              : block.visible
                ? `إخفاء المكوّن: ${block.label}`
                : `إظهار المكوّن: ${block.label}`
          }
          title={locked ? "محمي محاسبياً وقانونياً" : block.visible ? "إخفاء المكوّن" : "إظهار المكوّن"}
        >
          {locked ? (
            <Lock className="size-3 text-muted-foreground" />
          ) : block.visible ? (
            <Eye className="size-3 text-primary" />
          ) : (
            <EyeOff className="size-3 text-muted-foreground" />
          )}
        </button>
      </div>
    </div>
  );
}

/** عنصر مكوّن قابل للسحب مباشرة فوق ورقة الفاتورة مع شريط أدوات عائم بنمط Figma. */
function SortablePaperBlock({
  block,
  selected,
  index,
  total,
  surface,
  accentHex,
  zoom,
  conditionMatches = true,
  onSelect,
  onMove,
  onCycleAlign,
  onToggleVisible,
  onDuplicate,
  onDelete,
  children,
}: {
  block: PrintCanvasBlock;
  selected: boolean;
  index: number;
  total: number;
  surface: SurfaceKey;
  accentHex: string;
  zoom: number;
  conditionMatches?: boolean;
  onSelect: () => void;
  onMove: (delta: -1 | 1) => void;
  onCycleAlign: () => void;
  onToggleVisible: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  children: React.ReactNode;
}) {
  const locked = LOCKED_PRINT_BLOCKS.has(block.kind);
  const custom = isCustomBlockKind(block.kind);
  const isA4 = isA4Surface(surface);
  const hasCondition = Boolean(block.condition && block.condition.type !== "always");
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: `canvas:${block.id}`,
    data: { blockId: block.id },
  });

  const scaleFactor = zoom / 100 || 1;
  const adjustedTransform = transform
    ? { ...transform, x: transform.x / scaleFactor, y: transform.y / scaleFactor }
    : null;

  const dividerColor = isA4 ? `${accentHex}55` : "#000";
  const tintBg =
    isA4
      ? block.bgTint === "accent"
        ? `${accentHex}12`
        : block.bgTint === "subtle"
          ? "#F8FAFC"
          : undefined
      : undefined;

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(adjustedTransform),
    transition,
    paddingTop: `${block.paddingTop ?? 4}px`,
    paddingBottom: `${block.paddingBottom ?? 4}px`,
    paddingInline: block.paddingX ? `${block.paddingX}px` : undefined,
    borderTop: dividerBorderStyle(block.dividerTop, dividerColor),
    borderBottom: dividerBorderStyle(block.dividerBottom, dividerColor),
    border: block.borderWidth ? `${block.borderWidth}px solid ${dividerColor}` : undefined,
    borderRadius: block.borderWidth ? `${block.borderRadius ?? 4}px` : undefined,
    fontStyle: block.italic ? "italic" : undefined,
    textDecoration: block.underline ? "underline" : undefined,
    backgroundColor: tintBg,
    textAlign: block.align,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      onClick={(e) => {
        e.stopPropagation();
        onSelect();
      }}
      className={`group/blk relative rounded-md px-1.5 transition-shadow ${
        isDragging ? "z-30 opacity-35 ring-2 ring-sky-500/60" : ""
      } ${!conditionMatches ? "opacity-50" : ""} ${
        selected
          ? isA4
            ? "ring-2 ring-sky-500 bg-sky-500/[0.03]"
            : "ring-2 ring-black bg-black/[0.02]"
          : "hover:ring-1 hover:ring-dashed hover:ring-sky-500/65"
      }`}
    >
      {/* شريط أدوات عائم بنمط Figma فوق المكوّن المحدّد */}
      {selected && (
        <div
          dir="rtl"
          onClick={(e) => e.stopPropagation()}
          className="absolute -top-7 right-0 z-20 flex items-center gap-0.5 rounded-lg border border-border/80 bg-popover/95 px-1.5 py-0.5 text-xs font-bold text-popover-foreground shadow-md backdrop-blur-md"
        >
          <button
            type="button"
            {...attributes}
            {...listeners}
            className="inline-flex size-5 cursor-grab items-center justify-center rounded hover:bg-muted active:cursor-grabbing"
            aria-label="اسحب المكوّن لتغيير موضعه فوق الورقة"
            title="اسحب المكوّن لتغيير موضعه فوق الورقة"
          >
            <GripVertical className="size-3" />
          </button>
          <span className="max-w-[140px] truncate px-1 text-xs">{block.label}</span>
          <span className="mx-0.5 h-3 w-px bg-border" />
          <button
            type="button"
            onClick={() => onMove(-1)}
            disabled={index === 0}
            className="inline-flex size-5 items-center justify-center rounded hover:bg-muted disabled:opacity-35"
            aria-label="تحريك لأعلى"
            title="تحريك لأعلى"
          >
            <ArrowUp className="size-3" />
          </button>
          <button
            type="button"
            onClick={() => onMove(1)}
            disabled={index === total - 1}
            className="inline-flex size-5 items-center justify-center rounded hover:bg-muted disabled:opacity-35"
            aria-label="تحريك لأسفل"
            title="تحريك لأسفل"
          >
            <ArrowDown className="size-3" />
          </button>
          <button
            type="button"
            onClick={onCycleAlign}
            className="inline-flex size-5 items-center justify-center rounded hover:bg-muted"
            aria-label="تبديل المحاذاة (يمين / وسط / يسار)"
            title="تبديل المحاذاة (يمين / وسط / يسار)"
          >
            {block.align === "right" ? (
              <AlignRight className="size-3" />
            ) : block.align === "left" ? (
              <AlignLeft className="size-3" />
            ) : (
              <AlignCenter className="size-3" />
            )}
          </button>
          {custom && (
            <button
              type="button"
              onClick={onDuplicate}
              className="inline-flex size-5 items-center justify-center rounded hover:bg-muted"
              aria-label="تكرار المكوّن"
              title="تكرار المكوّن"
            >
              <Copy className="size-3" />
            </button>
          )}
          <button
            type="button"
            onClick={onToggleVisible}
            className="inline-flex size-5 items-center justify-center rounded hover:bg-muted"
            aria-label={locked ? "محمي محاسبياً" : "إخفاء المكوّن"}
            title={locked ? "محمي محاسبياً" : "إخفاء المكوّن"}
          >
            {locked ? <Lock className="size-3 text-[var(--sem-warn)]" /> : <EyeOff className="size-3" />}
          </button>
          {custom && (
            <button
              type="button"
              onClick={onDelete}
              className="inline-flex size-5 items-center justify-center rounded text-[var(--sem-neg)] hover:bg-[var(--sem-neg-bg)]"
              aria-label="حذف المكوّن"
              title="حذف المكوّن (Delete)"
            >
              <Trash2 className="size-3" />
            </button>
          )}
        </div>
      )}

      {/* مقبض سحب جانبي خفيف يظهر عند التحويم حتى بدون تحديد */}
      {!selected && (
        <button
          type="button"
          {...attributes}
          {...listeners}
          aria-label={`سحب ${block.label} لتغيير الترتيب`}
          onClick={(e) => e.stopPropagation()}
          title="اسحب لتغيير الترتيب"
          className="absolute -right-6 top-1/2 hidden size-5 -translate-y-1/2 cursor-grab items-center justify-center rounded bg-slate-800/80 text-white shadow-xs group-hover/blk:inline-flex active:cursor-grabbing"
        >
          <GripVertical aria-hidden className="size-3" />
        </button>
      )}

      {children}
      {hasCondition && (
        <div
          className={`mt-0.5 text-[9px] font-bold ${
            conditionMatches ? "text-emerald-700" : "text-amber-700"
          }`}
        >
          {conditionMatches ? "مفعّل بهذا السيناريو" : "مخفي بهذا السيناريو"} · شرط الإظهار:{" "}
          {formatConditionLabel(block.condition)}
        </div>
      )}
    </div>
  );
}

export function PrintCanvasEditor() {
  const [surface, setSurface] = useState<SurfaceKey>("thermal80");
  const [config, setConfig] = useState<PrintDesignConfig>(() => getActivePrintDesign());
  const [selectedBlockId, setSelectedBlockId] = useState<string>("brand_header");
  const [history, setHistory] = useState<PrintDesignConfig[]>([]);
  const [future, setFuture] = useState<PrintDesignConfig[]>([]);
  const [dirty, setDirty] = useState(false);

  // أدوات الاستوديو العالمي (التكبير، المساطر، الهوامش، الشبكة، السيناريوهات، العناصر الحرة 2D)
  const [zoom, setZoom] = useState<number>(100);
  const [showRulers, setShowRulers] = useState<boolean>(true);
  const [showGuides, setShowGuides] = useState<boolean>(true);
  const [snapGrid, setSnapGrid] = useState<boolean>(true);
  const [sampleScenario, setSampleScenario] = useState<PrintSampleScenario>("standard");
  const [selectedFloatingId, setSelectedFloatingId] = useState<string | null>(null);
  const [activeDragBlockId, setActiveDragBlockId] = useState<string | null>(null);
  const [inlineEditId, setInlineEditId] = useState<string | null>(null);
  const [resizingLogoPx, setResizingLogoPx] = useState<number | null>(null);
  const [liveEnginePreview, setLiveEnginePreview] = useState<boolean>(false);
  const [realInvoiceId, setRealInvoiceId] = useState<number | null>(null);
  const logoResizeStartRef = useRef<{ x: number; startSize: number } | null>(null);

  const utils = trpc.useUtils();
  const meQuery = trpc.auth.me.useQuery(undefined, { staleTime: 60_000, refetchOnWindowFocus: false });
  const canEdit =
    (meQuery.data?.isOwner === true || meQuery.data?.role === "admin") &&
    !meQuery.data?.mustEnroll2FA;

  const serverQuery = trpc.system.getPrintDesign.useQuery(undefined, {
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const historyQuery = trpc.system.getPrintDesignHistory.useQuery(undefined, {
    enabled: canEdit,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const canListSales =
    meQuery.data?.isOwner === true ||
    meQuery.data?.role === "admin" ||
    meQuery.data?.resolvedOperationPolicy?.grants?.["operation.sales.list"] === true;
  const recentInvoicesQuery = trpc.sales.list.useQuery(
    { limit: 8 },
    { enabled: canListSales, staleTime: 60_000, refetchOnWindowFocus: false },
  );
  const saveMut = trpc.system.updatePrintDesign.useMutation();
  const rollbackMut = trpc.system.restorePrintDesign.useMutation();

  useEffect(() => {
    if (serverQuery.data && !dirty) {
      setConfig((prev) => (prev.version > serverQuery.data.version ? prev : serverQuery.data));
      if (getActivePrintDesign().version <= serverQuery.data.version) {
        setActivePrintDesign(serverQuery.data);
      }
    }
  }, [serverQuery.data, dirty]);

  useEffect(() => {
    return subscribePrintDesign((next) => {
      if (!dirty) setConfig(next);
    });
  }, [dirty]);

  const activeSurface = config[surface];
  const selectedBlock = useMemo(
    () => activeSurface.blocks.find((b) => b.id === selectedBlockId) ?? activeSurface.blocks[0] ?? null,
    [activeSurface.blocks, selectedBlockId],
  );
  const selectedFloatingElement = useMemo(
    () => (selectedFloatingId ? activeSurface.floatingElements.find((f) => f.id === selectedFloatingId) ?? null : null),
    [activeSurface.floatingElements, selectedFloatingId],
  );

  const recentInvoices = useMemo(() => {
    const raw = recentInvoicesQuery.data;
    if (!raw) return [];
    const list = Array.isArray(raw) ? raw : Array.isArray((raw as { items?: unknown[] }).items) ? (raw as { items: unknown[] }).items : [];
    return list.slice(0, 8) as Array<{
      id: number;
      invoiceNumber?: string | null;
      customerName?: string | null;
      total?: string | number | null;
      paidAmount?: string | number | null;
      discountAmount?: string | number | null;
      paymentMethod?: string | null;
      createdAt?: string | Date | null;
    }>;
  }, [recentInvoicesQuery.data]);

  const selectedRealInvoice = useMemo(
    () => (realInvoiceId != null ? recentInvoices.find((inv) => inv.id === realInvoiceId) ?? null : null),
    [realInvoiceId, recentInvoices],
  );

  const sampleItems = sampleScenario === "long" ? LONG_ITEMS : STANDARD_ITEMS;
  const sampleSubtotal = useMemo(
    () => (selectedRealInvoice ? Number(selectedRealInvoice.total ?? 0) + Number(selectedRealInvoice.discountAmount ?? 0) : sampleItems.reduce((s, it) => s + it.total, 0)),
    [sampleItems, selectedRealInvoice],
  );
  const sampleDiscount = selectedRealInvoice
    ? Number(selectedRealInvoice.discountAmount ?? 0)
    : sampleScenario === "standard"
      ? 1000
      : sampleScenario === "long"
        ? 2500
        : 0;
  const sampleTotal = selectedRealInvoice ? Number(selectedRealInvoice.total ?? 0) : sampleSubtotal - sampleDiscount;
  const samplePaid = selectedRealInvoice
    ? Number(selectedRealInvoice.paidAmount ?? selectedRealInvoice.total ?? 0)
    : sampleScenario === "credit"
      ? Math.round(sampleTotal / 2)
      : sampleScenario === "cod"
        ? 0
        : sampleTotal;
  const sampleRemaining = Math.max(0, sampleTotal - samplePaid);
  const samplePaymentMethod = selectedRealInvoice?.paymentMethod
    ? String(selectedRealInvoice.paymentMethod)
    : sampleScenario === "card"
      ? "CARD"
      : sampleScenario === "cod"
        ? "الدفع عند الاستلام"
        : sampleScenario === "credit"
          ? "آجل"
          : "CASH";
  const activeInvoiceNo = selectedRealInvoice?.invoiceNumber || "INV-2026-08421";
  const activeCustomerName = selectedRealInvoice?.customerName || "علي حسين الجبوري";

  const sampleCtx: PrintTemplateContext = useMemo(
    () => ({
      invoiceNumber: activeInvoiceNo,
      date: "23/12/2026",
      time: "19:20",
      customerName: activeCustomerName,
      customerPhone: "07701234567",
      cashierName: "أحمد خالد الزبيدي",
      shiftId: 1642,
      total: `${sampleTotal.toLocaleString("en-US")} د.ع`,
      itemCount: sampleItems.length,
      companyName: activeSurface.legalCompanyText.trim() || CO.name,
      hasDiscount: sampleDiscount > 0,
      hasDelivery: sampleScenario === "cod",
      isCredit: sampleRemaining > 0,
      numericTotal: sampleTotal,
    }),
    [activeCustomerName, activeInvoiceNo, activeSurface.legalCompanyText, sampleDiscount, sampleItems.length, sampleRemaining, sampleScenario, sampleTotal],
  );

  const commitChange = useCallback((updater: (prev: PrintDesignConfig) => PrintDesignConfig) => {
    setConfig((prev) => {
      const next = enforcePrintDesignLocks(updater(prev));
      setHistory((h) => [...h.slice(-29), prev]);
      setFuture([]);
      setDirty(true);
      return next;
    });
  }, []);

  const addFloatingElement = useCallback(
    (type: PrintFloatingElementType) => {
      const id = `fl_${type}_${Date.now().toString(36)}`;
      const defaults: Record<PrintFloatingElementType, Partial<PrintFloatingElement>> = {
        text: { label: "نص حر", text: "نص مخصّص {{invoiceNumber}}", widthPx: 140, heightPx: 34, fontSize: 13, borderWidth: 0, rotation: 0 },
        stamp: { label: "ختم رسمي", text: "مكتبة العربية · معتمد", widthPx: 132, heightPx: 54, fontSize: 12, borderWidth: 2, borderRadius: 99, rotation: -12, opacity: 80 },
        badge: { label: "شارة شريطية", text: "نسخة أصلية", widthPx: 112, heightPx: 28, fontSize: 11, borderWidth: 0, borderRadius: 99, rotation: 0, opacity: 100 },
        image: { label: "صورة / ختم PNG", imageDataUrl: "/logo.png", widthPx: 76, heightPx: 76, borderWidth: 0, rotation: 0, opacity: 90 },
        barcode: { label: "باركود حر", text: "{{invoiceNumber}}", widthPx: 150, heightPx: 46, borderWidth: 0, rotation: 0, opacity: 100 },
        qr: { label: "رمز QR حر", text: "@alarabiya_st", qrValue: "https://alarabiya.online/store", widthPx: 72, heightPx: 84, borderWidth: 1, rotation: 0 },
        box: { label: "إطار / صندوق", widthPx: 140, heightPx: 60, borderWidth: 2, borderRadius: 8, rotation: 0 },
        line: { label: "خط هندسي", widthPx: 180, heightPx: 16, borderWidth: 2, borderRadius: 0, rotation: 0 },
      };
      const d = defaults[type];
      const nextEl: PrintFloatingElement = {
        id,
        type,
        label: d.label || "عنصر حر",
        xPct: 12,
        yPx: 90 + (activeSurface.floatingElements.length % 5) * 28,
        widthPx: d.widthPx ?? 120,
        heightPx: d.heightPx ?? 44,
        rotation: d.rotation ?? 0,
        opacity: d.opacity ?? 100,
        zIndex: 12 + activeSurface.floatingElements.length,
        text: d.text,
        imageDataUrl: d.imageDataUrl,
        qrValue: d.qrValue,
        fontSize: d.fontSize ?? 13,
        fontWeight: "bold",
        color: isA4Surface(surface) ? activeSurface.accentHex : "#000000",
        bgColor: "transparent",
        borderColor: isA4Surface(surface) ? activeSurface.accentHex : "#000000",
        borderWidth: d.borderWidth ?? 0,
        borderRadius: d.borderRadius ?? 6,
      };
      commitChange((prev) => ({
        ...prev,
        [surface]: {
          ...prev[surface],
          floatingElements: [...prev[surface].floatingElements, nextEl],
        },
      }));
      setSelectedFloatingId(id);
    },
    [activeSurface.accentHex, activeSurface.floatingElements.length, commitChange, surface],
  );

  const updateFloatingElement = useCallback(
    (id: string, patch: Partial<PrintFloatingElement>, pushHistory = true) => {
      if (pushHistory) {
        commitChange((prev) => ({
          ...prev,
          [surface]: {
            ...prev[surface],
            floatingElements: prev[surface].floatingElements.map((el) => (el.id === id ? { ...el, ...patch } : el)),
          },
        }));
      } else {
        setConfig((prev) => ({
          ...prev,
          [surface]: {
            ...prev[surface],
            floatingElements: prev[surface].floatingElements.map((el) => (el.id === id ? { ...el, ...patch } : el)),
          },
        }));
        setDirty(true);
      }
    },
    [commitChange, surface],
  );

  const duplicateFloatingElement = useCallback(
    (el: PrintFloatingElement) => {
      const id = `fl_${el.type}_${Date.now().toString(36)}`;
      const copy: PrintFloatingElement = {
        ...el,
        id,
        label: `${el.label} (نسخة)`,
        xPct: Math.min(85, el.xPct + 4),
        yPx: el.yPx + 18,
      };
      commitChange((prev) => ({
        ...prev,
        [surface]: {
          ...prev[surface],
          floatingElements: [...prev[surface].floatingElements, copy],
        },
      }));
      setSelectedFloatingId(id);
    },
    [commitChange, surface],
  );

  const removeFloatingElement = useCallback(
    (id: string) => {
      commitChange((prev) => ({
        ...prev,
        [surface]: {
          ...prev[surface],
          floatingElements: prev[surface].floatingElements.filter((el) => el.id !== id),
        },
      }));
      setSelectedFloatingId(null);
    },
    [commitChange, surface],
  );

  const handleSaveNamedTemplate = useCallback(
    (name: string) => {
      const tpl: SavedPrintTemplate = {
        id: `tpl_${Date.now().toString(36)}`,
        name,
        savedAt: new Date().toISOString(),
        thermal80: config.thermal80,
        a4: config.a4,
        workOrder80: config.workOrder80,
        purchaseA4: config.purchaseA4,
        barcodeLabel: config.barcodeLabel,
        voucherA4: config.voucherA4,
        statementA4: config.statementA4,
        shiftClose80: config.shiftClose80,
      };
      commitChange((prev) => ({
        ...prev,
        activeTemplateName: name,
        savedTemplates: [tpl, ...(prev.savedTemplates ?? []).filter((t) => t.name !== name)].slice(0, 12),
      }));
      notify.ok(`تم حفظ القالب «${name}» بجميع أسطحه الثمانية. اضغط حفظ وتطبيق لتثبيته على الخادم.`);
    },
    [
      commitChange,
      config.a4,
      config.barcodeLabel,
      config.purchaseA4,
      config.shiftClose80,
      config.statementA4,
      config.thermal80,
      config.voucherA4,
      config.workOrder80,
    ],
  );

  const handleLoadNamedTemplate = useCallback(
    (tpl: SavedPrintTemplate) => {
      commitChange((prev) => ({
        ...prev,
        activeTemplateName: tpl.name,
        thermal80: tpl.thermal80,
        a4: tpl.a4,
        workOrder80: tpl.workOrder80 ?? prev.workOrder80,
        purchaseA4: tpl.purchaseA4 ?? prev.purchaseA4,
        barcodeLabel: tpl.barcodeLabel ?? prev.barcodeLabel,
        voucherA4: tpl.voucherA4 ?? prev.voucherA4,
        statementA4: tpl.statementA4 ?? prev.statementA4,
        shiftClose80: tpl.shiftClose80 ?? prev.shiftClose80,
      }));
      notify.ok(`تم تحميل القالب «${tpl.name}».`);
    },
    [commitChange],
  );

  const handleDeleteNamedTemplate = useCallback(
    (id: string) => {
      commitChange((prev) => ({
        ...prev,
        savedTemplates: (prev.savedTemplates ?? []).filter((t) => t.id !== id),
      }));
      notify.ok("تم حذف القالب من القائمة.");
    },
    [commitChange],
  );

  const handleExportJson = useCallback(() => {
    const blob = new Blob([JSON.stringify(config, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `alarabiya-print-template-${surface}.json`;
    a.click();
    URL.revokeObjectURL(url);
    notify.ok("تم تصدير ملف تصميم القالب (JSON).");
  }, [config, surface]);

  const handleImportJson = useCallback(
    (jsonText: string) => {
      try {
        const parsed = resolvePrintDesignConfig(JSON.parse(jsonText));
        commitChange(() => parsed);
        notify.ok("تم استيراد التصميم بنجاح. راجعه ثم اضغط حفظ وتطبيق.");
      } catch {
        notify.err("ملف JSON غير صالح أو تالف.");
      }
    },
    [commitChange],
  );

  // حساسات @dnd-kit (مؤشر بمسافة 5px لعدم تعارض النقر مع السحب + لوحة المفاتيح)
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const updateSurface = useCallback(
    (patch: Partial<PrintSurfaceDesign>) => {
      commitChange((prev) => {
        const cur = prev[surface];
        const nextBlocks =
          typeof patch.showBarcode === "boolean"
            ? cur.blocks.map((b) => (b.kind === "doc_barcode" ? { ...b, visible: patch.showBarcode! } : b))
            : cur.blocks;
        return {
          ...prev,
          [surface]: { ...cur, ...patch, blocks: nextBlocks },
        };
      });
    },
    [commitChange, surface],
  );

  const updateBlock = useCallback(
    (blockId: string, patch: Partial<PrintCanvasBlock>) => {
      commitChange((prev) => {
        const cur = prev[surface];
        const targetBlk = cur.blocks.find((b) => b.id === blockId);
        const nextShowBarcode =
          targetBlk?.kind === "doc_barcode" && typeof patch.visible === "boolean"
            ? patch.visible
            : cur.showBarcode;
        return {
          ...prev,
          [surface]: {
            ...cur,
            showBarcode: nextShowBarcode,
            blocks: cur.blocks.map((b) =>
              b.id === blockId
                ? { ...b, ...patch, visible: LOCKED_PRINT_BLOCKS.has(b.kind) ? true : (patch.visible ?? b.visible) }
                : b,
            ),
          },
        };
      });
    },
    [commitChange, surface],
  );

  const moveBlock = useCallback(
    (blockId: string, delta: -1 | 1) => {
      commitChange((prev) => {
        const list = [...prev[surface].blocks];
        const idx = list.findIndex((b) => b.id === blockId);
        const target = idx + delta;
        if (idx < 0 || target < 0 || target >= list.length) return prev;
        return { ...prev, [surface]: { ...prev[surface], blocks: arrayMove(list, idx, target) } };
      });
    },
    [commitChange, surface],
  );

  const addBlock = useCallback(
    (item: (typeof ADDABLE_BLOCKS)[number]) => {
      const id = `${item.kind}_${Date.now().toString(36)}`;
      const newBlock: PrintCanvasBlock = {
        id,
        kind: item.kind,
        label: item.label,
        visible: true,
        align: item.kind === "terms_box" || item.kind === "delivery_instructions_box" ? "right" : "center",
        title: item.defaultTitle,
        text: item.defaultText,
        rows: item.defaultRows,
        fontSize: 11,
        fontWeight: item.kind === "custom_promo" || item.kind === "coupon_box" ? "bold" : "medium",
        paddingTop: 4,
        paddingBottom: 4,
      };
      commitChange((prev) => {
        const blocks = [...prev[surface].blocks];
        const footerIdx = blocks.findIndex((b) => b.kind === "footer_contacts");
        if (footerIdx >= 0) blocks.splice(footerIdx, 0, newBlock);
        else blocks.push(newBlock);
        return { ...prev, [surface]: { ...prev[surface], blocks } };
      });
      setSelectedBlockId(id);
    },
    [commitChange, surface],
  );

  const duplicateBlock = useCallback(
    (block: PrintCanvasBlock) => {
      if (!isCustomBlockKind(block.kind)) return;
      const id = `${block.kind}_${Date.now().toString(36)}`;
      const copy: PrintCanvasBlock = { ...block, id, label: `${block.label} (نسخة)` };
      commitChange((prev) => {
        const list = [...prev[surface].blocks];
        const idx = list.findIndex((b) => b.id === block.id);
        list.splice(idx >= 0 ? idx + 1 : list.length, 0, copy);
        return { ...prev, [surface]: { ...prev[surface], blocks: list } };
      });
      setSelectedBlockId(id);
    },
    [commitChange, surface],
  );

  const removeBlock = useCallback(
    (blockId: string) => {
      const blk = activeSurface.blocks.find((b) => b.id === blockId);
      if (!blk || !isCustomBlockKind(blk.kind)) {
        notify.err("لا يمكن حذف المكوّنات الأساسية للفاتورة، يمكنك إخفاؤها فقط إن لم تكن محمية محاسبياً.");
        return;
      }
      commitChange((prev) => ({
        ...prev,
        [surface]: { ...prev[surface], blocks: prev[surface].blocks.filter((b) => b.id !== blockId) },
      }));
      setSelectedBlockId("brand_header");
    },
    [activeSurface.blocks, commitChange, surface],
  );

  const handleUndo = useCallback(() => {
    setHistory((h) => {
      if (h.length === 0) return h;
      const prev = h[h.length - 1]!;
      setFuture((f) => [config, ...f.slice(0, 29)]);
      setConfig(prev);
      setDirty(true);
      return h.slice(0, -1);
    });
  }, [config]);

  const handleRedo = useCallback(() => {
    setFuture((f) => {
      if (f.length === 0) return f;
      const next = f[0]!;
      setHistory((h) => [...h.slice(-29), config]);
      setConfig(next);
      setDirty(true);
      return f.slice(1);
    });
  }, [config]);

  const handleSave = useCallback(async () => {
    if (!canEdit) {
      notify.err("حفظ وتعميم التصميم محصور بصلاحية المدير/المالك فقط.");
      return;
    }
    try {
      const res = await saveMut.mutateAsync(config);
      utils.system.getPrintDesign.setData(undefined, res.config);
      setConfig(res.config);
      setActivePrintDesign(res.config);
      setDirty(false);
      void historyQuery.refetch();
      notify.ok(`انحفظ التصميم وتعمّم على كل المحطات والطابعات (نسخة v${res.config.version}).`);
    } catch (err) {
      notify.err(err, "ما انحفظ التصميم على الخادم؛ بقت تعديلاتك محلياً لمنع اختلاف الفواتير بين المحطات.");
    }
  }, [canEdit, config, historyQuery, saveMut, utils.system.getPrintDesign]);

  const handleRollbackVersion = useCallback(
    async (version: number) => {
      if (!canEdit) {
        notify.err("استعادة الإصدارات محصورة بصلاحية الإدارة فقط.");
        return;
      }
      try {
        const res = await rollbackMut.mutateAsync({ version });
        utils.system.getPrintDesign.setData(undefined, res.config);
        setConfig(res.config);
        setActivePrintDesign(res.config);
        setDirty(false);
        void historyQuery.refetch();
        notify.ok(`رجّعنا القالب للنسخة v${version} وتطبّق على كل المحطات.`);
      } catch (err) {
        notify.err(err, "تعذّر استعادة الإصدار المطلوب.");
      }
    },
    [canEdit, historyQuery, rollbackMut, utils.system.getPrintDesign],
  );

  const handleCalibrationPrint = () => {
    const html = buildThermalCalibrationHtml(config.thermal80);
    if (!openPrintWindow(html, "width=420,height=760")) {
      notify.err("حجب المتصفح نافذة المعايرة. اسمح بالنوافذ المنبثقة ثم أعد المحاولة.");
    }
  };

  // اختصارات لوحة المفاتيح العالمية (Ctrl+Z, Ctrl+Shift+Z, Ctrl+S, ArrowUp/Down, Delete, Esc)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping = Boolean(
        activeDragBlockId !== null ||
          (target &&
            (target.tagName === "INPUT" ||
              target.tagName === "TEXTAREA" ||
              target.tagName === "SELECT" ||
              target.tagName === "BUTTON" ||
              target.isContentEditable ||
              target.closest('[aria-roledescription="sortable"], [role="listbox"], [role="combobox"]'))),
      );

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSave();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !isTyping) {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y" && !isTyping) {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (e.key === "Escape" && inlineEditId) {
        setInlineEditId(null);
        return;
      }
      if (isTyping) return;

      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        const visibleBlocks = activeSurface.blocks.filter((b) => b.visible);
        const curIdx = visibleBlocks.findIndex((b) => b.id === selectedBlockId);
        if (curIdx >= 0) {
          const nextIdx = e.key === "ArrowUp" ? Math.max(0, curIdx - 1) : Math.min(visibleBlocks.length - 1, curIdx + 1);
          setSelectedBlockId(visibleBlocks[nextIdx]!.id);
        }
      } else if (e.key === "Delete" && selectedBlock && isCustomBlockKind(selectedBlock.kind)) {
        e.preventDefault();
        removeBlock(selectedBlock.id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeDragBlockId, activeSurface.blocks, handleRedo, handleSave, handleUndo, inlineEditId, removeBlock, selectedBlock, selectedBlockId]);

  // سحب مقبض تحجيم الشعار مباشرة فوق الورقة (مع تعويض التكبير وتسجيل التراجع)
  const startLogoResize = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const snapshot = config;
    const scaleFactor = zoom / 100 || 1;
    logoResizeStartRef.current = { x: e.clientX, startSize: activeSurface.logoSize };
    setResizingLogoPx(activeSurface.logoSize);
    let latestSize = activeSurface.logoSize;

    const onMove = (ev: PointerEvent) => {
      if (!logoResizeStartRef.current) return;
      const dx = (logoResizeStartRef.current.x - ev.clientX) / scaleFactor;
      latestSize = Math.min(110, Math.max(32, Math.round(logoResizeStartRef.current.startSize + dx * 0.85)));
      setResizingLogoPx(latestSize);
      setConfig((prev) => ({
        ...prev,
        [surface]: { ...prev[surface], logoSize: latestSize },
      }));
      setDirty(true);
    };
    const onUp = () => {
      if (latestSize !== snapshot[surface].logoSize) {
        setHistory((h) => [...h.slice(-29), snapshot]);
        setFuture([]);
      }
      logoResizeStartRef.current = null;
      setResizingLogoPx(null);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  // معالجة السحب والإفلات عبر @dnd-kit لكل من قائمة الطبقات والورقة الحية
  const handleDragStart = (event: DragStartEvent) => {
    const rawId = String(event.active.id);
    const blockId = rawId.replace(/^(layer:|canvas:)/, "");
    setActiveDragBlockId(blockId);
    setSelectedBlockId(blockId);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setActiveDragBlockId(null);
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const fromId = String(active.id).replace(/^(layer:|canvas:)/, "");
    const toId = String(over.id).replace(/^(layer:|canvas:)/, "");
    if (fromId === toId) return;

    commitChange((prev) => {
      const list = prev[surface].blocks;
      const oldIdx = list.findIndex((b) => b.id === fromId);
      const newIdx = list.findIndex((b) => b.id === toId);
      if (oldIdx < 0 || newIdx < 0) return prev;
      return { ...prev, [surface]: { ...prev[surface], blocks: arrayMove(list, oldIdx, newIdx) } };
    });
  };

  const applyPreset = (preset: "standard" | "compact" | "detailed") => {
    const def = defaultPrintDesignConfig();
    if (preset === "standard") {
      commitChange(() => def);
      notify.ok("تم تطبيق القالب القياسي لهوية مكتبة العربية.");
      return;
    }
    if (preset === "compact") {
      commitChange((prev) => ({
        ...prev,
        thermal80: {
          ...prev.thermal80,
          primaryTitleSize: 22,
          logoSize: 44,
          marginTopMm: 2,
          marginSideMm: 2,
          marginBottomMm: 3,
          lineHeight: 1.25,
          showSubtitle: false,
          showCustomerAddress: false,
          showBarcodeCol: false,
          density: "compact",
        },
      }));
      notify.ok("تم تطبيق القالب الحراري الموفّر للورق.");
      return;
    }
    commitChange((prev) => ({
      ...prev,
      a4: {
        ...prev.a4,
        primaryTitleSize: 24,
        logoSize: 96,
        marginTopMm: 14,
        marginSideMm: 14,
        showTafqeet: true,
        showBarcodeCol: true,
        showUnitCol: true,
        density: "relaxed",
      },
    }));
    notify.ok("تم تطبيق قالب فاتورة A4 الرسمية المفصّلة.");
  };

  const buildCurrentEngineHtml = useCallback(() => withTemporaryPrintDesign(config, () => {
    if (surface === "thermal80") {
      return buildBrowserReceiptHtml({
        receiptNumber: activeInvoiceNo,
        date: "2026-12-23",
        time: "19:20",
        cashierName: "أحمد خالد الزبيدي",
        customerName: activeCustomerName,
        customerPhone: "07701234567",
        customerAddress: "بغداد — العامرية",
        items: sampleItems.map((it) => ({
          name: it.name,
          quantity: it.qty,
          unitName: it.unit,
          price: it.price,
          total: it.total,
        })),
        subtotal: sampleSubtotal,
        discount: sampleDiscount,
        total: sampleTotal,
        paymentMethod: samplePaymentMethod,
        paymentMode: sampleScenario === "cod" ? "COD" : sampleScenario === "credit" ? "CREDIT" : "PREPAID",
        paid: samplePaid,
        credit: sampleRemaining > 0 ? sampleRemaining : undefined,
        change: 0,
        shiftId: 1642,
        delivery:
          sampleScenario === "cod"
            ? { partyName: "شركة السريع للتوصيل", fee: 5000, feeCollection: "COURIER", address: "بغداد — المنصور" }
            : null,
      });
    }
    if (surface === "workOrder80") {
      return buildWorkOrderReceiptHtml({
        orderNumber: "WO-2026-0412",
        orderDate: "2026-12-23",
        dueDate: "2026-12-25",
        customerName: activeCustomerName,
        customerPhone: "07701234567",
        employeeName: "أحمد خالد الزبيدي",
        status: "IN_PROGRESS",
        jobTitle: "طباعة ملزمة رياضيات 120 صفحة سلك علوي",
        specs: "ورق 80 غرام · غلاف مقوى 300 غرام سلفان مطفي",
        quantity: 50,
        total: 125000,
        paidUpfront: 50000,
        balanceDue: 75000,
        notes: "التسليم قبل الساعة 4 عصراً",
      });
    }
    if (surface === "purchaseA4") {
      return buildPurchaseInvoiceV2Html({
        invoiceNumber: "PO-2026-0194",
        invoiceDate: "2026-12-23",
        supplierName: "مطبعة وتجهيزات الرافدين للجملة",
        supplierPhone: "07801234567",
        supplierAddress: "بغداد — شارع المتنبي",
        warehouseName: "المخزن الرئيسي",
        paymentMethod: "نقدي",
        items: sampleItems.map((it) => ({
          productName: it.name,
          quantity: it.qty * 10,
          unitName: it.unit,
          unitPrice: it.price,
          total: it.total * 10,
          barcode: it.barcode,
        })),
        subtotal: sampleSubtotal * 10,
        discountAmount: 0,
        total: sampleSubtotal * 10,
        paidAmount: sampleSubtotal * 10,
        remainingAmount: 0,
      });
    }
    if (surface === "barcodeLabel") {
      return labelDocHtml(
        [
          {
            name: "دفتر جامعي سلك علوي 200 ورقة",
            barcode: "629104150021",
            price: 3500,
            sku: "NB-200",
          },
        ],
        { widthMm: 50, heightMm: 30 },
        { showName: true, showPrice: true },
        false,
      );
    }
    if (surface === "voucherA4") {
      return buildVoucherV2Html({
        direction: "IN",
        partyType: "CUSTOMER",
        voucherNumber: "RV-2026-0812",
        voucherDate: "2026-12-23",
        statusLabel: "معتمد",
        partyName: activeCustomerName,
        partyTypeLabel: "عميل جملة",
        partyBalanceBefore: 250000,
        partyBalanceAfter: 100000,
        paymentMethodLabel: "نقدي — الصندوق الرئيسي",
        branchName: "الفرع الرئيسي",
        createdByName: "أحمد خالد الزبيدي",
        approvedByName: "إدارة الحسابات",
        description: "دفعة على الحساب عن فواتير القرطاسية والطباعة لشهر كانون الأول",
        amount: 150000,
      });
    }
    if (surface === "statementA4") {
      return buildStatementV2Html({
        partyKind: "customer",
        partyName: activeCustomerName,
        partyPhone: "07701234567",
        periodLabel: "2026-12-01 ← 2026-12-23",
        openingBalance: 120000,
        currentBalance: 100000,
        transactionsCount: 2,
        transactions: [
          {
            date: "2026-12-10",
            ref: "INV-2026-0881",
            description: "فاتورة مبيعات قرطاسية وملازم",
            debit: 130000,
            credit: 0,
            balanceBefore: 120000,
            balance: 250000,
            typeLabel: "فاتورة",
            details: "دفتر سلك علوي × 20 · قلم جاف × 40",
          },
          {
            date: "2026-12-23",
            ref: "RV-2026-0812",
            description: "سند قبض نقدي على الحساب",
            debit: 0,
            credit: 150000,
            balanceBefore: 250000,
            balance: 100000,
            typeLabel: "سند قبض",
            details: "قبض نقدي — الصندوق الرئيسي",
          },
        ],
        totalDebit: 130000,
        totalCredit: 150000,
        closingBalance: 100000,
      });
    }
    if (surface === "shiftClose80") {
      return buildShiftCloseHtml({
        shiftId: 1642,
        openedAt: new Date("2026-12-23T06:00:00Z"),
        closedAt: new Date("2026-12-23T14:30:00Z"),
        cashierName: "أحمد خالد الزبيدي",
        branchName: "الفرع الرئيسي",
        openingBalance: 100000,
        invoiceCount: 48,
        salesTotal: 1450000,
        discountsTotal: 25000,
        returnsTotal: 15000,
        payments: [
          { method: "CASH", direction: "IN", count: 40, total: 1120000 },
          { method: "CARD", direction: "IN", count: 8, total: 315000 },
        ],
        expectedCash: 1220000,
        countedCash: 1220000,
        variance: 0,
      });
    }
    return buildSalesInvoiceV2Html({
      invoiceNumber: activeInvoiceNo,
      invoiceDate: "2026-12-23",
      customerName: activeCustomerName,
      customerPhone: "07701234567",
      customerAddress: "بغداد — العامرية",
      items: sampleItems.map((it) => ({
        productName: it.name,
        quantity: it.qty,
        unitName: it.unit,
        unitPrice: it.price,
        total: it.total,
        barcode: it.barcode,
      })),
      subtotal: sampleSubtotal,
      discountAmount: sampleDiscount,
      total: sampleTotal,
      paidAmount: samplePaid,
      remainingAmount: sampleRemaining,
      paymentMethod: samplePaymentMethod,
      paymentMode: sampleScenario === "cod" ? "COD" : sampleScenario === "credit" ? "CREDIT" : "PREPAID",
    });
  }), [
    activeCustomerName,
    activeInvoiceNo,
    config,
    sampleDiscount,
    sampleItems,
    samplePaid,
    samplePaymentMethod,
    sampleRemaining,
    sampleScenario,
    sampleSubtotal,
    sampleTotal,
    surface,
  ]);

  const [liveEngineSrcDoc, setLiveEngineSrcDoc] = useState<string>("");

  useEffect(() => {
    if (!liveEnginePreview && surface !== "barcodeLabel") {
      setLiveEngineSrcDoc("");
      return;
    }
    const html = buildCurrentEngineHtml();
    const baseTag = typeof window !== "undefined" ? `<base href="${window.location.origin}/">` : "";
    const previewHideCss = `<style>body[data-preview-only="1"] .doc-toolbar{display:none !important;}</style>`;
    const withBase = html.includes("<head>")
      ? html.replace("<head>", `<head>${baseTag}${previewHideCss}`)
      : `${baseTag}${previewHideCss}${html}`;
    setLiveEngineSrcDoc(
      withBase
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
        .replace(/<body\b/i, '<body data-preview-only="1"'),
    );
  }, [buildCurrentEngineHtml, liveEnginePreview, surface]);

  const handleTestPrint = () => {
    const html = buildCurrentEngineHtml();
    const features = isA4Surface(surface)
      ? "width=900,height=1100"
      : surface === "barcodeLabel"
        ? "width=420,height=320"
        : "width=420,height=760";
    if (!openPrintWindow(html, features)) {
      notify.err("حجب المتصفح نافذة الطباعة التجريبية. اسمح بالنوافذ المنبثقة ثم أعد المحاولة.");
    }
  };

  // أبعاد الورقة الحقيقية بالبكسل المتناسب مع المليمتر
  const paperWidthMm = isA4Surface(surface) ? 210 : surface === "barcodeLabel" ? 50 : activeSurface.paperWidthMm;
  const basePaperPx = isA4Surface(surface)
    ? 640
    : surface === "barcodeLabel"
      ? 260
      : activeSurface.paperWidthMm === 58
        ? 276
        : 368;
  const pxPerMm = basePaperPx / paperWidthMm;
  const padTopPx = Math.round(activeSurface.marginTopMm * pxPerMm);
  const padSidePx = Math.round(activeSurface.marginSideMm * pxPerMm);
  const padBottomPx = Math.round(activeSurface.marginBottomMm * pxPerMm);

  const densityPad =
    activeSurface.density === "compact"
      ? "py-0.5 text-[10.5px]"
      : activeSurface.density === "relaxed"
        ? "py-2 text-[12px]"
        : "py-1 text-[11px]";

  const visibleBlocks = useMemo(
    () =>
      surface === "barcodeLabel"
        ? activeSurface.blocks.filter((b) => b.kind === "doc_barcode")
        : activeSurface.blocks.filter((b) => b.visible),
    [activeSurface.blocks, surface],
  );
  const activeDragBlock = useMemo(
    () => (activeDragBlockId ? activeSurface.blocks.find((b) => b.id === activeDragBlockId) ?? null : null),
    [activeDragBlockId, activeSurface.blocks],
  );

  const cycleBlockAlign = (blk: PrintCanvasBlock) => {
    const order: ("right" | "center" | "left")[] = ["right", "center", "left"];
    const next = order[(order.indexOf(blk.align) + 1) % order.length]!;
    updateBlock(blk.id, { align: next });
  };

  return (
    <div className="space-y-3">
      {/* شريط التحكم العلوي الموحّد بنمط الاستوديو */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border/80 bg-card/95 px-3 py-2 shadow-xs">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex flex-wrap rounded-xl border border-border/80 bg-muted/60 p-1">
            {(
              [
                { k: "thermal80", label: `حراري ${config.thermal80.paperWidthMm}مم`, z: 100, icon: Receipt },
                { k: "a4", label: "مبيعات A4", z: 90, icon: FileText },
                { k: "workOrder80", label: "أمر شغل 80مم", z: 100, icon: ClipboardList },
                { k: "purchaseA4", label: "مشتريات A4", z: 90, icon: ShoppingBag },
                { k: "barcodeLabel", label: "ملصق باركود", z: 110, icon: Barcode },
                { k: "voucherA4", label: "سندات A4", z: 90, icon: Banknote },
                { k: "statementA4", label: "كشف حساب A4", z: 90, icon: BookOpen },
                { k: "shiftClose80", label: "إغلاق وردية", z: 100, icon: Clock },
              ] as const
            ).map(({ k, label, z, icon: Icon }) => (
              <button
                key={k}
                type="button"
                aria-pressed={surface === k}
                onClick={() => {
                  setSurface(k);
                  setZoom(z);
                  setSelectedBlockId(
                    k === "barcodeLabel"
                      ? config[k].blocks.find((b) => b.kind === "doc_barcode")?.id ?? "doc_barcode"
                      : config[k].blocks[0]?.id ?? "brand_header",
                  );
                  setSelectedFloatingId(null);
                }}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-extrabold transition ${
                  surface === k
                    ? "bg-card text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon aria-hidden="true" className="size-3.5" />
                {label}
              </button>
            ))}
          </div>

          <div className="hidden h-5 w-px bg-border sm:block" />

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => applyPreset("standard")}
              className="h-8 rounded-lg border border-border/80 bg-background px-2.5 text-xs font-bold hover:bg-muted"
            >
              قياسي مكتبة العربية
            </button>
            <button
              type="button"
              onClick={() => applyPreset("compact")}
              className="h-8 rounded-lg border border-border/80 bg-background px-2.5 text-xs font-bold hover:bg-muted"
            >
              حراري موفّر للورق
            </button>
            <button
              type="button"
              onClick={() => applyPreset("detailed")}
              className="h-8 rounded-lg border border-border/80 bg-background px-2.5 text-xs font-bold hover:bg-muted"
            >
              رسمي مفصّل A4
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={handleUndo}
            disabled={history.length === 0}
            aria-label="تراجع عن آخر تعديل"
            title="تراجع (Ctrl+Z)"
            className="inline-flex size-8 items-center justify-center rounded-lg border border-border/80 bg-background text-foreground hover:bg-muted disabled:opacity-40"
          >
            <Undo2 aria-hidden="true" className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={handleRedo}
            disabled={future.length === 0}
            aria-label="إعادة التعديل"
            title="إعادة (Ctrl+Shift+Z)"
            className="inline-flex size-8 items-center justify-center rounded-lg border border-border/80 bg-background text-foreground hover:bg-muted disabled:opacity-40"
          >
            <Redo2 aria-hidden="true" className="size-3.5" />
          </button>
          {surface !== "barcodeLabel" && (
            <button
              type="button"
              aria-pressed={liveEnginePreview}
              onClick={() => setLiveEnginePreview((v) => !v)}
              className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-bold transition ${
                liveEnginePreview
                  ? "border-primary bg-primary/12 text-primary"
                  : "border-border/80 bg-background text-foreground hover:bg-muted"
              }`}
              title="عرض مخرجات محرك الطباعة الفعلي 1:1 داخل المحرر"
            >
              <Eye aria-hidden="true" className="size-3.5" />
              {liveEnginePreview ? "العودة للتحرير" : "معاينة المحرك الفعلي"}
            </button>
          )}
          <button
            type="button"
            onClick={handleTestPrint}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/80 bg-background px-3 text-xs font-bold hover:bg-muted"
          >
            <Printer aria-hidden="true" className="size-3.5" />
            طباعة تجريبية
          </button>
          {surface === "thermal80" && (
            <button
              type="button"
              onClick={handleCalibrationPrint}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-border/80 bg-background px-2.5 text-xs font-bold hover:bg-muted"
              title="طباعة صفحة معايرة مليمترية لفحص القص والحواف على طابعة الكاشير"
            >
              <Ruler aria-hidden="true" className="size-3.5" />
              معايرة الطابعة
            </button>
          )}
          {recentInvoices.length > 0 && (
            <select
              aria-label="معاينة التصميم على فاتورة حقيقية"
              value={realInvoiceId ?? ""}
              onChange={(e) => setRealInvoiceId(e.target.value ? Number(e.target.value) : null)}
              className="h-8 max-w-[155px] rounded-lg border border-border/80 bg-background px-2 text-xs font-bold"
              title="معاينة التصميم على فاتورة حقيقية من قاعدة البيانات"
            >
              <option value="">بيانات تجريبية</option>
              {recentInvoices.map((inv) => (
                <option key={inv.id} value={inv.id}>
                  فاتورة حقيقية #{inv.invoiceNumber || inv.id}
                </option>
              ))}
            </select>
          )}
          <span
            role="status"
            aria-live="polite"
            className={`inline-flex h-7 items-center rounded-full border px-2.5 text-xs font-bold ${
              saveMut.isError
                ? "border-[var(--sem-neg)]/40 bg-[var(--sem-neg-bg)] text-[var(--sem-neg)]"
                : dirty
                  ? "border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]"
                  : serverQuery.isError
                    ? "border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]"
                    : "border-[var(--sem-pos)]/35 bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]"
            }`}
          >
            {saveMut.isPending
              ? "جارٍ الحفظ على الخادم…"
              : saveMut.isError
                ? "ما انحفظ على الخادم"
                : dirty
                  ? "تعديلات غير محفوظة"
                  : serverQuery.isError
                    ? "تعذّر فحص نسخة الخادم"
                    : `متزامن مع الخادم (v${config.version})`}
          </span>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={!canEdit || saveMut.isPending}
            title={canEdit ? "حفظ وتطبيق فوري (Ctrl+S)" : "للقراءة والمعاينة فقط (صلاحية الإدارة مطلوبة للحفظ)"}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-xs font-extrabold text-primary-foreground shadow-xs hover:bg-primary/90 disabled:opacity-60"
          >
            {!canEdit ? (
              <Lock aria-hidden="true" className="size-3.5" />
            ) : dirty || saveMut.isPending ? (
              <Save aria-hidden="true" className="size-3.5" />
            ) : (
              <Check aria-hidden="true" className="size-3.5" />
            )}
            {!canEdit
              ? "معاينة فقط"
              : saveMut.isPending
                ? "جارٍ الحفظ..."
                : dirty
                  ? "حفظ وتعميم على المحطات"
                  : "مطبّق على الخادم"}
          </button>
        </div>
      </div>

      {/* شبكة الاستوديو الثلاثية: الطبقات والمكوّنات (يمين) | لوحة الرسم الدقيقة (وسط) | المفتّش (يسار) */}
      <div className="grid grid-cols-1 gap-3 xl:grid-cols-[296px_minmax(0,1fr)_316px]">
        {/* العمود الأول: طبقات الفاتورة + مكتبة المكوّنات (سياق سحب مستقل 100%) */}
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToVerticalAxis]}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
        >
          <aside className="flex flex-col gap-2.5 rounded-2xl border border-border/80 bg-card/95 p-3 shadow-xs xl:max-h-[calc(100vh-148px)] xl:overflow-y-auto">
            <div>
              <div className="mb-1 flex items-center justify-between">
                <h3 className="text-xs font-extrabold text-foreground">
                  {surface === "barcodeLabel" ? "إعدادات ملصق الباركود المدعومة" : "طبقات الفاتورة"}
                </h3>
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs font-bold text-muted-foreground">
                  {surface === "barcodeLabel"
                    ? "1/1"
                    : `${visibleBlocks.length}/${activeSurface.blocks.length}`}
                </span>
              </div>
              <p className="mb-2 text-xs text-muted-foreground">
                {surface === "barcodeLabel"
                  ? "تخطيط ملصقات الباركود تلقائي لضمان دقة المسح (الاسم + الباركود + السعر). يمكنك تعديل الخط والإطار وإظهار الأرقام وCSS المخصّص."
                  : "اسحب من هنا أو مباشرة فوق الورقة لإعادة الترتيب."}
              </p>

              <SortableContext
                items={(surface === "barcodeLabel"
                  ? activeSurface.blocks.filter((b) => b.kind === "doc_barcode")
                  : activeSurface.blocks
                ).map((b) => `layer:${b.id}`)}
                strategy={verticalListSortingStrategy}
              >
                <div className="space-y-1.5">
                  {(surface === "barcodeLabel"
                    ? activeSurface.blocks.filter((b) => b.kind === "doc_barcode")
                    : activeSurface.blocks
                  ).map((blk, idx, arr) => (
                    <SortableLayerRow
                      key={blk.id}
                      block={blk}
                      index={idx}
                      total={arr.length}
                      selected={!selectedFloatingId && selectedBlock?.id === blk.id}
                      onSelect={() => {
                        setSelectedFloatingId(null);
                        setSelectedBlockId(blk.id);
                      }}
                      onMove={(d) => moveBlock(blk.id, d)}
                      onToggleVisible={() => {
                        if (LOCKED_PRINT_BLOCKS.has(blk.kind)) {
                          notify.err("هذا المكوّن محمي محاسبياً وقانونياً ولا يمكن إخفاؤه.");
                          return;
                        }
                        updateBlock(blk.id, { visible: !blk.visible });
                      }}
                    />
                  ))}
                </div>
              </SortableContext>
            </div>

            {surface !== "barcodeLabel" && (
              <>
                <div className="border-t border-border/70 pt-2.5">
                  <div className="mb-2 flex items-center justify-between">
                    <h4 className="text-xs font-extrabold text-muted-foreground">
                      مكتبة المكوّنات الشاملة ({ADDABLE_BLOCKS.length})
                    </h4>
                  </div>
                  <div className="grid max-h-[180px] grid-cols-1 gap-1 overflow-y-auto pe-0.5">
                    {ADDABLE_BLOCKS.map((item) => (
                      <button
                        key={item.kind}
                        type="button"
                        onClick={() => {
                          setSelectedFloatingId(null);
                          addBlock(item);
                        }}
                        className="flex items-center justify-between gap-1.5 rounded-lg border border-dashed border-border bg-background px-2.5 py-1.5 text-xs font-bold text-foreground transition hover:border-primary/60 hover:bg-primary/5"
                      >
                        <span className="truncate">{item.label}</span>
                        <Plus className="size-3 shrink-0 text-primary" />
                      </button>
                    ))}
                  </div>
                </div>

                {/* طبقة العناصر الحرة 2D (8 أنواع: أختام، صور، نصوص، باركود، شارات، خطوط، QR، إطارات) */}
                <div className="border-t border-border/70 pt-2.5">
                  <div className="mb-2 flex items-center justify-between">
                    <h4 className="text-xs font-extrabold text-[var(--sem-info)]">
                      عناصر حرة 2D (سحب وتحجيم وتدوير)
                    </h4>
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs font-bold">
                      {activeSurface.floatingElements.length}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(
                      [
                        ["stamp", "ختم رسمي"],
                        ["badge", "شارة شريطية"],
                        ["text", "نص حر 2D"],
                        ["image", "صورة / توقيع"],
                        ["barcode", "باركود حر"],
                        ["qr", "رمز QR حر"],
                        ["box", "إطار / صندوق"],
                        ["line", "خط هندسي"],
                      ] as [PrintFloatingElementType, string][]
                    ).map(([type, lbl]) => (
                      <button
                        key={type}
                        type="button"
                        onClick={() => addFloatingElement(type)}
                        className="flex items-center justify-between rounded-lg border border-dashed border-[var(--sem-info)]/40 bg-[var(--sem-info-bg)]/50 px-2 py-1.5 text-xs font-bold text-foreground transition hover:border-[var(--sem-info)] hover:bg-[var(--sem-info-bg)]"
                      >
                        <span className="truncate">{lbl}</span>
                        <Plus className="size-3 shrink-0 text-[var(--sem-info)]" />
                      </button>
                    ))}
                  </div>

                  {activeSurface.floatingElements.length > 0 && (
                    <div className="mt-2 space-y-1">
                      {activeSurface.floatingElements.map((fl) => (
                        <div
                          key={fl.id}
                          onClick={() => setSelectedFloatingId(fl.id)}
                          className={`flex cursor-pointer items-center justify-between rounded-lg border px-2 py-1 text-xs font-bold ${
                            selectedFloatingId === fl.id
                              ? "border-[var(--sem-info)] bg-[var(--sem-info-bg)] text-foreground"
                              : "border-border/70 bg-background text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <span className="truncate">{fl.label}</span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              removeFloatingElement(fl.id);
                            }}
                            className="text-destructive hover:opacity-80"
                            aria-label={`حذف ${fl.label}`}
                            title="حذف"
                          >
                            <Trash2 className="size-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </aside>
          <DragOverlay>
            {activeDragBlock ? (
              <div className="flex items-center gap-2 rounded-xl border border-sky-500 bg-card px-3 py-2 text-xs font-extrabold text-foreground shadow-xl">
                <GripVertical className="size-3.5 text-sky-500" />
                <span>{activeDragBlock.label}</span>
              </div>
            ) : null}
          </DragOverlay>
        </DndContext>

        {/* العمود الأوسط: مساحة الرسم العالمية بنمط Figma (سياق سحب مستقل 100% فوق الورقة) */}
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToVerticalAxis]}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
        >
          <section
            onClick={() => setInlineEditId(null)}
            className="relative flex min-h-[680px] flex-col items-center justify-start overflow-auto rounded-2xl border border-border/80 px-4 py-6"
            style={{
              backgroundColor: "var(--muted)",
              backgroundImage: "radial-gradient(color-mix(in srgb, var(--foreground) 14%, transparent) 1px, transparent 1px)",
              backgroundSize: "16px 16px",
            }}
          >
            {/* حاوية التكبير */}
            <div
              className="flex flex-col items-center transition-transform duration-150"
              style={{
                transform: `scale(${zoom / 100})`,
                transformOrigin: "top center",
              }}
            >
              {/* المسطرة المليمترية العلوية (مع مسافة أمان أسفلها حتى لا يغطيها شريط تحديد المكوّن الأول) */}
              {showRulers && (
                <div className="mb-7">
                  <HorizontalMillimeterRuler
                    widthMm={paperWidthMm}
                    widthPx={basePaperPx}
                    marginSideMm={activeSurface.marginSideMm}
                  />
                </div>
              )}

              {/* ورقة الفاتورة الفعلية أو معاينة المحرك الفعلي 1:1 (ملصق الباركود يعرض محركه الحقيقي دائماً) */}
              {liveEnginePreview || surface === "barcodeLabel" ? (
                isA4Surface(surface) ? (
                  <div
                    dir="ltr"
                    className="overflow-hidden rounded-sm border border-neutral-400 bg-white shadow-2xl"
                    style={{ width: `${basePaperPx}px`, height: `${Math.round(1123 * (basePaperPx / 794))}px` }}
                  >
                    <iframe
                      title="معاينة المحرك الفعلي 1:1"
                      srcDoc={liveEngineSrcDoc}
                      sandbox="allow-same-origin"
                      className="block border-0 bg-white"
                      style={{
                        width: "794px",
                        height: "1123px",
                        transform: `scale(${basePaperPx / 794})`,
                        transformOrigin: "top left",
                      }}
                    />
                  </div>
                ) : (
                  <div
                    className="overflow-hidden rounded-sm border border-neutral-400 bg-white shadow-2xl"
                    style={{ width: `${surface === "barcodeLabel" ? 210 : basePaperPx}px` }}
                  >
                    <iframe
                      title="معاينة المحرك الفعلي 1:1"
                      srcDoc={liveEngineSrcDoc}
                      sandbox="allow-same-origin"
                      className="block w-full border-0 bg-white"
                      style={{ height: surface === "barcodeLabel" ? "135px" : "760px" }}
                    />
                  </div>
                )
              ) : (
              <div
                dir="rtl"
                data-canvas-paper={surface}
                className="relative overflow-hidden bg-white text-black shadow-2xl ring-1 ring-black/15"
                style={{
                  width: `${basePaperPx}px`,
                  minHeight: isA4Surface(surface) ? "840px" : undefined,
                  paddingTop: `${padTopPx}px`,
                  paddingBottom: `${padBottomPx}px`,
                  paddingInline: `${padSidePx}px`,
                  lineHeight: activeSurface.lineHeight,
                  borderRadius: isA4Surface(surface) ? "4px" : "2px",
                  border: activeSurface.showPageFrame
                    ? `${activeSurface.borderWidthPx}px solid ${isA4Surface(surface) ? activeSurface.accentHex : "#000"}`
                    : undefined,
                  fontFamily: resolvePrintFontStack(activeSurface.fontFamily),
                }}
              >
                {/* العلامة المائية (Watermark) */}
                {activeSurface.watermarkEnabled && activeSurface.watermarkText.trim() && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 z-0 flex items-center justify-center overflow-hidden select-none"
                  >
                    <span
                      className="whitespace-nowrap font-black"
                      style={{
                        transform: "rotate(-32deg)",
                        fontSize: isA4Surface(surface) ? "58px" : "34px",
                        color: isA4Surface(surface) ? activeSurface.accentHex : "#000",
                        opacity: Math.min(0.25, Math.max(0.03, activeSurface.watermarkOpacity / 100)),
                      }}
                    >
                      {activeSurface.watermarkText}
                    </span>
                  </div>
                )}
                {/* خطوط الهوامش الوهمية للمساعدة البصرية فقط */}
                {showGuides && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute border border-dashed border-sky-500/45"
                    style={{
                      top: `${padTopPx}px`,
                      bottom: `${padBottomPx}px`,
                      left: `${padSidePx}px`,
                      right: `${padSidePx}px`,
                    }}
                  />
                )}

                <SortableContext
                  items={visibleBlocks.map((b) => `canvas:${b.id}`)}
                  strategy={verticalListSortingStrategy}
                >
                  <div className="relative z-10 space-y-1.5">
                    {visibleBlocks.map((block, idx) => {
                      const conditionMatches = evaluatePrintCondition(block.condition, sampleCtx);
                      return (
                      <SortablePaperBlock
                        key={block.id}
                        block={block}
                        index={idx}
                        total={visibleBlocks.length}
                        selected={!selectedFloatingId && selectedBlock?.id === block.id}
                        surface={surface}
                        accentHex={activeSurface.accentHex}
                        zoom={zoom}
                        conditionMatches={conditionMatches}
                        onSelect={() => {
                          setSelectedFloatingId(null);
                          setSelectedBlockId(block.id);
                        }}
                        onMove={(d) => moveBlock(block.id, d)}
                        onCycleAlign={() => cycleBlockAlign(block)}
                        onToggleVisible={() => {
                          if (LOCKED_PRINT_BLOCKS.has(block.kind)) {
                            notify.err("هذا المكوّن محمي محاسبياً وقانونياً ولا يمكن إخفاؤه.");
                            return;
                          }
                          updateBlock(block.id, { visible: false });
                        }}
                        onDuplicate={() => duplicateBlock(block)}
                        onDelete={() => removeBlock(block.id)}
                      >
                        {/* 1. الترويسة (مكتبة العربية أولاً + الشعار القابل للتحجيم + الشركة) */}
                        {block.kind === "brand_header" && (
                          <div
                            className={`flex items-center border-b-2 pb-2 ${
                              activeSurface.logoPosition === "top" || activeSurface.logoPosition === "center"
                                ? "flex-col text-center"
                                : activeSurface.logoPosition === "left"
                                  ? "flex-row-reverse text-center"
                                  : "flex-row text-center"
                            }`}
                            style={{
                              gap: `${activeSurface.logoGapPx}px`,
                              borderColor: isA4Surface(surface) ? activeSurface.accentHex : "#000",
                            }}
                          >
                            {activeSurface.showLogo && (
                              <div className="group/logo relative shrink-0">
                                <img
                                  src={logoUrl()}
                                  alt="مكتبة العربية"
                                  draggable={false}
                                  className="object-contain select-none"
                                  style={{
                                    width: `${activeSurface.logoSize}px`,
                                    height: `${activeSurface.logoSize}px`,
                                    filter: isThermalSurface(surface) ? "grayscale(100%) contrast(1.2)" : "none",
                                  }}
                                />
                                {/* مقبض تحجيم الشعار المباشر بنمط Figma */}
                                {selectedBlock?.id === block.id && (
                                  <button
                                    type="button"
                                    onPointerDown={startLogoResize}
                                    aria-label="اسحب لتغيير حجم الشعار مع حفظ النسبة"
                                    title="اسحب لتغيير حجم الشعار مع حفظ النسبة"
                                    className="absolute -bottom-1.5 -left-1.5 size-3.5 cursor-nwse-resize rounded-sm border-2 border-white bg-sky-600 shadow-sm"
                                  />
                                )}
                                {resizingLogoPx != null && (
                                  <span
                                    dir="ltr"
                                    className="absolute -bottom-6 left-1/2 -translate-x-1/2 rounded border border-border/80 bg-popover px-1.5 py-0.5 font-mono text-xs font-bold text-popover-foreground shadow-sm"
                                  >
                                    {resizingLogoPx}px
                                  </span>
                                )}
                              </div>
                            )}

                            <div className="min-w-0 flex-1">
                              {inlineEditId === "brand_header" ? (
                                <input
                                  type="text"
                                  autoFocus
                                  aria-label="العنوان الرئيسي للفاتورة"
                                  value={activeSurface.primaryTitle}
                                  onChange={(e) => updateSurface({ primaryTitle: e.target.value })}
                                  onBlur={() => setInlineEditId(null)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.key === "Escape") setInlineEditId(null);
                                  }}
                                  className="w-full rounded border border-sky-500 bg-sky-50 px-1 text-center font-black outline-none"
                                  style={{ fontSize: `${activeSurface.primaryTitleSize}px` }}
                                />
                              ) : (
                                <div
                                  onDoubleClick={(e) => {
                                    e.stopPropagation();
                                    setInlineEditId("brand_header");
                                  }}
                                  title="انقر مرتين للتعديل المباشر فوق الورقة"
                                  className="cursor-text font-black leading-tight tracking-tight"
                                  style={{ fontSize: `${activeSurface.primaryTitleSize}px` }}
                                >
                                  {resolvePrintTemplateVars(activeSurface.primaryTitle || "مكتبة العربية", sampleCtx)}
                                </div>
                              )}
                              {activeSurface.showLegalCompany && (
                                <div
                                  className="mt-0.5 font-bold text-neutral-800"
                                  style={{ fontSize: `${activeSurface.legalCompanySize}px` }}
                                >
                                  {resolvePrintTemplateVars(activeSurface.legalCompanyText.trim() || CO.name, sampleCtx)}
                                </div>
                              )}
                              {activeSurface.showSubtitle && (
                                <div className="text-[11px] font-semibold text-neutral-600">
                                  {resolvePrintTemplateVars(activeSurface.subtitleText.trim() || CO.subtitle, sampleCtx)}
                                </div>
                              )}
                            </div>
                          </div>
                        )}

                        {/* 2. الباركود الحقيقي Code128 */}
                        {block.kind === "doc_barcode" && activeSurface.showBarcode && (() => {
                          let docBarSvg = "";
                          try {
                            docBarSvg = code128Svg(activeInvoiceNo, {
                              moduleWidth: 1.5,
                              height: Math.max(16, activeSurface.barcodeHeightPx),
                              quietZone: 10,
                              showText: false,
                            }).svg;
                          } catch {
                            docBarSvg = "";
                          }
                          return (
                            <div className="flex flex-col items-center py-0.5">
                              {docBarSvg ? (
                                <div
                                  className="max-w-full overflow-hidden [&>svg]:max-w-full [&>svg]:h-auto"
                                  dangerouslySetInnerHTML={{ __html: docBarSvg }}
                                />
                              ) : (
                                <span className="text-[10px] font-bold text-neutral-600">
                                  تعذّر ترميز رقم الفاتورة
                                </span>
                              )}
                              {activeSurface.showBarcodeText && (
                                <span dir="ltr" className="mt-0.5 font-mono text-[10px] font-bold tracking-widest">
                                  {activeInvoiceNo}
                                </span>
                              )}
                            </div>
                          );
                        })()}

                        {/* 3. بيانات الفاتورة والعميل */}
                        {block.kind === "meta_grid" && (
                          <div
                            className={`grid gap-x-2 gap-y-1 rounded p-2 ${
                              activeSurface.metaColumns === 1 ? "grid-cols-1" : "grid-cols-2"
                            }`}
                            style={{
                              fontSize: `${activeSurface.metaFontSize}px`,
                              borderWidth: `${activeSurface.borderWidthPx}px`,
                              borderStyle: activeSurface.borderStyle === "none" ? "solid" : activeSurface.borderStyle,
                              borderColor: isA4Surface(surface) ? `${activeSurface.accentHex}55` : "#999",
                            }}
                          >
                            <div>
                              {activeSurface.metaLabels.invoiceNo}: <b dir="ltr">{activeInvoiceNo}</b>
                            </div>
                            <div dir="ltr" className={activeSurface.metaColumns === 1 ? "" : "text-left"}>
                              23/12/2026 · 19:20
                            </div>
                            {activeSurface.showCashier && (
                              <div>
                                {activeSurface.metaLabels.cashier}: <b>أحمد خالد الزبيدي</b>
                              </div>
                            )}
                            {activeSurface.showShift && (
                              <div className={activeSurface.metaColumns === 1 ? "" : "text-left"}>
                                {activeSurface.metaLabels.shift}: <b>#1642</b>
                              </div>
                            )}
                            <div>
                              {activeSurface.metaLabels.customer}: <b>{activeCustomerName}</b>
                            </div>
                            {activeSurface.showCustomerPhone && (
                              <div dir="ltr" className={activeSurface.metaColumns === 1 ? "" : "text-left"}>
                                07701234567
                              </div>
                            )}
                            {activeSurface.showCustomerAddress && (
                              <div className={activeSurface.metaColumns === 1 ? "text-neutral-700" : "col-span-2 text-neutral-700"}>
                                {activeSurface.metaLabels.address}: بغداد — العامرية
                              </div>
                            )}
                          </div>
                        )}

                        {/* 4. جدول الأصناف */}
                        {block.kind === "items_table" && (() => {
                          const colOrder = (
                            activeSurface.tableColOrder?.length
                              ? activeSurface.tableColOrder
                              : DEFAULT_TABLE_COL_ORDER
                          ).filter((k: PrintTableColKey) => {
                            if (k === "index") return activeSurface.showIndexCol;
                            if (k === "barcode") return activeSurface.showBarcodeCol;
                            if (k === "unit") return activeSurface.showUnitCol;
                            if (k === "price") return activeSurface.showPriceCol;
                            return true;
                          });
                          return (
                            <table className="w-full border-collapse text-right">
                              <thead>
                                <tr
                                  style={{
                                    backgroundColor:
                                      activeSurface.tableHeaderBg ||
                                      (isA4Surface(surface) ? activeSurface.accentHex : "#000"),
                                    color: activeSurface.tableHeaderText || "#fff",
                                    fontSize: `${activeSurface.tableHeaderFontSize}px`,
                                  }}
                                >
                                  {colOrder.map((colKey) => (
                                    <th
                                      key={colKey}
                                      className={`p-1.5 font-extrabold ${
                                        colKey === "name"
                                          ? "text-right"
                                          : colKey === "price" || colKey === "total"
                                            ? "text-left"
                                            : "text-center"
                                      }`}
                                    >
                                      {activeSurface.tableColLabels[colKey]}
                                    </th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody style={{ fontSize: `${activeSurface.tableBodyFontSize}px` }}>
                                {sampleItems.map((it, i) => (
                                  <tr
                                    key={i}
                                    className="border-b border-black/30"
                                    style={{
                                      borderBottomWidth: `${activeSurface.borderWidthPx}px`,
                                      borderStyle:
                                        activeSurface.borderStyle === "none"
                                          ? "solid"
                                          : activeSurface.borderStyle,
                                      backgroundColor:
                                        activeSurface.tableZebra && i % 2 === 1 ? "#f5f7f8" : undefined,
                                    }}
                                  >
                                    {colOrder.map((colKey) => {
                                      switch (colKey) {
                                        case "index":
                                          return (
                                            <td key={colKey} className={`px-1 text-center font-mono ${densityPad}`}>
                                              {i + 1}
                                            </td>
                                          );
                                        case "name":
                                          return (
                                            <td key={colKey} className={`px-1.5 font-bold ${densityPad}`}>
                                              {it.name}
                                            </td>
                                          );
                                        case "barcode":
                                          return (
                                            <td
                                              key={colKey}
                                              dir="ltr"
                                              className={`px-1 text-center font-mono text-[9.5px] ${densityPad}`}
                                            >
                                              {it.barcode}
                                            </td>
                                          );
                                        case "unit":
                                          return (
                                            <td key={colKey} className={`px-1 text-center ${densityPad}`}>
                                              {it.unit}
                                            </td>
                                          );
                                        case "qty":
                                          return (
                                            <td key={colKey} className={`px-1 text-center font-mono ${densityPad}`}>
                                              {it.qty}
                                            </td>
                                          );
                                        case "price":
                                          return (
                                            <td
                                              key={colKey}
                                              dir="ltr"
                                              className={`px-1 text-left font-mono ${densityPad}`}
                                            >
                                              {it.price.toLocaleString("en-US")}
                                            </td>
                                          );
                                        case "total":
                                          return (
                                            <td
                                              key={colKey}
                                              dir="ltr"
                                              className={`px-1.5 text-left font-mono font-bold ${densityPad}`}
                                            >
                                              {it.total.toLocaleString("en-US")}
                                            </td>
                                          );
                                      }
                                    })}
                                  </tr>
                                ))}
                                {activeSurface.showItemsSummaryRow && (
                                  <tr className="bg-neutral-100">
                                    <td
                                      colSpan={Math.max(1, colOrder.length)}
                                      className="py-1 text-center text-[10px] font-extrabold"
                                    >
                                      إجمالي الأصناف: {sampleItems.length} صنف ·{" "}
                                      {sampleItems.reduce((s, it) => s + it.qty, 0)} قطعة
                                    </td>
                                  </tr>
                                )}
                              </tbody>
                            </table>
                          );
                        })()}

                        {/* 5. ملخص المبالغ */}
                        {block.kind === "totals_box" && (
                          <div className="space-y-1 text-[11.5px]">
                            {activeSurface.showSubtotalRow && (
                              <div className="flex justify-between">
                                <span>
                                  المجموع الفرعي ({sampleItems.length} صنف ·{" "}
                                  {sampleItems.reduce((s, it) => s + it.qty, 0)} قطعة)
                                </span>
                                <b dir="ltr">{sampleSubtotal.toLocaleString("en-US")} د.ع</b>
                              </div>
                            )}
                            {activeSurface.showDiscountRow && (
                              <div className="flex justify-between text-neutral-700">
                                <span>الخصم</span>
                                <b dir="ltr">- {sampleDiscount.toLocaleString("en-US")} د.ع</b>
                              </div>
                            )}
                            <div
                              className="flex items-center justify-between rounded px-2 py-1.5 font-black"
                              style={{
                                fontSize: `${activeSurface.totalsGrandFontSize}px`,
                                backgroundColor:
                                  activeSurface.totalsBoxStyle === "filled"
                                    ? isA4Surface(surface)
                                      ? activeSurface.accentHex
                                      : "#000"
                                    : activeSurface.totalsBoxStyle === "minimal"
                                      ? "#f3f4f6"
                                      : "#fff",
                                color: activeSurface.totalsBoxStyle === "filled" ? "#fff" : "#000",
                                border:
                                  activeSurface.totalsBoxStyle === "outlined"
                                    ? `2.5px double ${isA4Surface(surface) ? activeSurface.accentHex : "#000"}`
                                    : activeSurface.totalsBoxStyle === "minimal"
                                      ? "1.5px solid #000"
                                      : undefined,
                              }}
                            >
                              <span>الإجمالي النهائي</span>
                              <span dir="ltr">{sampleTotal.toLocaleString("en-US")} د.ع</span>
                            </div>
                            {activeSurface.showTafqeet && (
                              <div className="rounded border border-dashed border-neutral-400 px-2 py-1 text-[10.5px] font-bold">
                                المبلغ كتابة: {formatArabicMoneyWords(sampleTotal)}
                              </div>
                            )}
                            {activeSurface.showPaymentMethodRow && (
                              <div className="flex justify-between text-[10.5px] text-neutral-700">
                                <span>طريقة الدفع</span>
                                <b>{paymentMethodLabel(samplePaymentMethod)}</b>
                              </div>
                            )}
                            {activeSurface.showPaidRow && (
                              <div className="flex justify-between text-[10.5px] text-neutral-700">
                                <span>المبلغ المدفوع</span>
                                <b dir="ltr">{samplePaid.toLocaleString("en-US")} د.ع</b>
                              </div>
                            )}
                          </div>
                        )}

                        {/* 6. التواقيع */}
                        {block.kind === "signatures" && (
                          <div className="flex items-end justify-around gap-4 pt-4 text-center text-[11px] font-bold">
                            {activeSurface.signatureLabels.map((lbl, idx) => (
                              <div key={idx} className="flex-1 border-t border-black pt-1">
                                {lbl}
                              </div>
                            ))}
                            {activeSurface.showStampSlot && (
                              <div className="flex size-12 shrink-0 items-center justify-center rounded-full border border-dashed border-neutral-500 text-[9px] text-neutral-500">
                                الختم
                              </div>
                            )}
                          </div>
                        )}

                        {/* 7. رمز التحقق الرقمي QR الحقيقي (قابل للمسح بالكاميرا) */}
                        {block.kind === "qr_verify" && (
                          <div className="flex items-center justify-center gap-2 py-1">
                            <div
                              className="shrink-0 overflow-hidden border border-black bg-white p-0.5"
                              dangerouslySetInnerHTML={{
                                __html: qrCodeSvgSync(`https://alarabiya.online/verify?inv=${encodeURIComponent(activeInvoiceNo)}`, {
                                  size: Math.round(activeSurface.qrSizeMm * 2.4),
                                  margin: 4,
                                }),
                              }}
                            />
                            <div className="text-[10px] font-bold text-neutral-700">
                              <div>{resolvePrintTemplateVars(activeSurface.qrCaption || "تحقق رقمي موثّق", sampleCtx)}</div>
                              <div dir="ltr" className="font-mono text-[9px]">
                                alarabiya.online/verify
                              </div>
                            </div>
                          </div>
                        )}

                        {/* 8. التذييل وأرقام التواصل */}
                        {block.kind === "footer_contacts" && (
                          <div
                            className="space-y-0.5 border-t border-dashed border-black/40 pt-1.5"
                            style={{ fontSize: `${activeSurface.footerFontSize}px` }}
                          >
                            {inlineEditId === "footer_contacts" ? (
                              <input
                                type="text"
                                autoFocus
                                aria-label="عبارة الشكر والتذييل"
                                value={activeSurface.footerNote}
                                onChange={(e) => updateSurface({ footerNote: e.target.value })}
                                onBlur={() => setInlineEditId(null)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === "Escape") setInlineEditId(null);
                                }}
                                className="w-full rounded border border-sky-500 bg-sky-50 px-1 text-center font-bold outline-none"
                              />
                            ) : (
                              <div
                                onDoubleClick={(e) => {
                                  e.stopPropagation();
                                  setInlineEditId("footer_contacts");
                                }}
                                title="انقر مرتين للتعديل المباشر"
                                className="cursor-text font-bold"
                              >
                                {resolvePrintTemplateVars(activeSurface.footerNote, sampleCtx)}
                              </div>
                            )}
                            {activeSurface.returnPolicyText && (
                              <div className="text-[9.5px] text-neutral-700">
                                {resolvePrintTemplateVars(activeSurface.returnPolicyText, sampleCtx)}
                              </div>
                            )}
                            {activeSurface.showPhones && (
                              <div dir="ltr" className="font-mono font-bold">
                                {activeSurface.customPhonesText.trim() || "07838666999 · 07838000017"}
                              </div>
                            )}
                            {activeSurface.showAddress && (
                              <div className="text-[9.5px] text-neutral-600">
                                {activeSurface.customAddressText.trim() || CO.address}
                              </div>
                            )}
                            {activeSurface.showSocialHandle && (
                              <div dir="ltr" className="font-mono text-[9.5px] font-bold">
                                {resolvePrintTemplateVars(activeSurface.socialHandle, sampleCtx)}
                              </div>
                            )}
                          </div>
                        )}

                        {/* 9. المكوّنات المخصّصة المضافة (تدعم المتغيرات {{...}} والشروط البرمجية) */}
                        {(block.kind === "custom_promo" ||
                          block.kind === "custom_note" ||
                          block.kind === "custom_social") && (
                          <div
                            className={`border px-2 py-1 ${
                              FONT_WEIGHT_CLASS[block.fontWeight ?? "bold"]
                            }`}
                            style={{
                              fontSize: `${block.fontSize ?? 11}px`,
                              borderRadius: `${block.borderRadius ?? 4}px`,
                              borderStyle: block.kind === "custom_promo" ? "dashed" : "solid",
                              borderColor: isA4Surface(surface) ? activeSurface.accentHex : "#000",
                            }}
                          >
                            {inlineEditId === block.id ? (
                              <input
                                type="text"
                                autoFocus
                                aria-label={block.label}
                                value={block.text ?? ""}
                                onChange={(e) => updateBlock(block.id, { text: e.target.value })}
                                onBlur={() => setInlineEditId(null)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === "Escape") setInlineEditId(null);
                                }}
                                className="w-full rounded border border-sky-500 bg-sky-50 px-1 outline-none"
                              />
                            ) : (
                              <div
                                onDoubleClick={(e) => {
                                  e.stopPropagation();
                                  setInlineEditId(block.id);
                                }}
                                title="انقر مرتين للتعديل المباشر فوق الورقة"
                                className="cursor-text"
                              >
                                {resolvePrintTemplateVars(block.text || block.label, sampleCtx)}
                              </div>
                            )}
                          </div>
                        )}

                        {block.kind === "custom_divider" && (
                          <hr
                            className="my-1"
                            style={{
                              borderTop: `1.5px ${
                                activeSurface.borderStyle === "none" ? "dashed" : activeSurface.borderStyle
                              } ${isA4Surface(surface) ? activeSurface.accentHex : "#000"}`,
                            }}
                          />
                        )}

                        {/* 10. المكوّنات التشغيلية والتجارية المتقدّمة (دفع، شروط، قسيمة، KV، دوام، رصيد، توصيل، توقيع) */}
                        {(block.kind === "payment_methods_box" ||
                          block.kind === "terms_box" ||
                          block.kind === "coupon_box" ||
                          block.kind === "kv_grid" ||
                          block.kind === "branch_hours_box" ||
                          block.kind === "customer_balance_box" ||
                          block.kind === "delivery_instructions_box" ||
                          block.kind === "signature_strip") && (
                          <div
                            dangerouslySetInnerHTML={{
                              __html: renderRichFlowBlockHtml(block, activeSurface, sampleCtx, isA4Surface(surface) ? "a4" : "thermal80"),
                            }}
                          />
                        )}
                      </SortablePaperBlock>
                      );
                    })}
                  </div>
                </SortableContext>

                {/* طبقة العناصر الحرة 2D القابلة للسحب والتحجيم والتدوير فوق الورقة */}
                  <FloatingCanvasLayer
                    elements={activeSurface.floatingElements}
                    selectedId={selectedFloatingId}
                    paperWidthPx={basePaperPx}
                    zoom={zoom}
                    snapGrid={snapGrid}
                    surface={surface}
                    sampleCtx={sampleCtx}
                    onSelect={(id) => setSelectedFloatingId(id)}
                    onChange={updateFloatingElement}
                    onDuplicate={duplicateFloatingElement}
                    onDelete={removeFloatingElement}
                  />
              </div>
              )}
            </div>

            {/* شريط الأدوات العائم أسفل مساحة الرسم (التكبير، المساطر، الهوامش، الشبكة، 80/58مم، السيناريوهات) */}
            <FloatingStudioBar
              zoom={zoom}
              onZoomChange={setZoom}
              showRulers={showRulers}
              onToggleRulers={() => setShowRulers((v) => !v)}
              showGuides={showGuides}
              onToggleGuides={() => setShowGuides((v) => !v)}
              snapGrid={snapGrid}
              onToggleSnapGrid={() => setSnapGrid((v) => !v)}
              sampleScenario={sampleScenario}
              onSampleScenarioChange={setSampleScenario}
              surface={surface}
              paperWidthMm={activeSurface.paperWidthMm}
              onPaperWidthChange={(mm) => updateSurface({ paperWidthMm: mm })}
            />
          </section>
          <DragOverlay>
            {activeDragBlock ? (
              <div className="flex items-center gap-2 rounded-xl border border-sky-500 bg-card px-3 py-2 text-xs font-extrabold text-foreground shadow-xl">
                <GripVertical className="size-3.5 text-sky-500" />
                <span>{activeDragBlock.label}</span>
              </div>
            ) : null}
          </DragOverlay>
        </DndContext>

        {/* العمود الثالث: مفتّش الخصائص الاحترافي ذو الـ 3 تبويبات + العناصر الحرة 2D */}
        <PrintBlockInspector
          surface={surface}
          config={config}
          activeSurface={activeSurface}
          selectedBlock={selectedBlock}
          selectedFloatingElement={selectedFloatingElement}
          onUpdateSurface={updateSurface}
          onUpdateBlock={updateBlock}
          onRemoveBlock={removeBlock}
          onUpdateFloatingElement={(id, patch) => updateFloatingElement(id, patch, true)}
          onDuplicateFloatingElement={duplicateFloatingElement}
          onRemoveFloatingElement={removeFloatingElement}
          onResetDefaults={() => applyPreset("standard")}
          onSaveNamedTemplate={handleSaveNamedTemplate}
          onLoadNamedTemplate={handleLoadNamedTemplate}
          onDeleteNamedTemplate={handleDeleteNamedTemplate}
          onExportJson={handleExportJson}
          onImportJson={handleImportJson}
          versionHistory={historyQuery.data ?? []}
          onRollbackVersion={(v) => void handleRollbackVersion(v)}
          canEdit={canEdit}
        />
      </div>
    </div>
  );
}
