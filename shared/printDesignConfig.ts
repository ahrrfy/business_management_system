export const PRINT_BLOCK_KINDS = [
  "brand_header",
  "doc_barcode",
  "meta_grid",
  "items_table",
  "totals_box",
  "qr_verify",
  "footer_contacts",
  "signatures",
  "custom_promo",
  "custom_note",
  "custom_social",
  "custom_divider",
  "payment_methods_box",
  "terms_box",
  "coupon_box",
  "kv_grid",
  "branch_hours_box",
  "customer_balance_box",
  "delivery_instructions_box",
  "signature_strip",
] as const;

export type PrintBlockKind = (typeof PRINT_BLOCK_KINDS)[number];

/** الكتل المحمية محاسبياً وقانونياً: لا يمكن حذفها أو إخفاؤها لمنع طباعة فاتورة ناقصة. */
export const LOCKED_PRINT_BLOCKS: ReadonlySet<PrintBlockKind> = new Set<PrintBlockKind>([
  "items_table",
  "totals_box",
  "qr_verify",
]);

export type PrintDividerStyle = "none" | "solid" | "dashed" | "double";
export type PrintFontWeight = "normal" | "medium" | "bold" | "extrabold";
export type PrintBlockBgTint = "none" | "subtle" | "accent";
export type PrintTotalsStyle = "filled" | "outlined" | "minimal";
export type PrintConditionType =
  | "always"
  | "has_discount"
  | "has_customer"
  | "has_delivery"
  | "is_credit"
  | "total_gte";

export interface PrintBlockCondition {
  type: PrintConditionType;
  threshold?: number;
}

export type PrintFloatingElementType =
  | "text"
  | "image"
  | "stamp"
  | "qr"
  | "barcode"
  | "box"
  | "line"
  | "badge";

export type PrintFontFamily = "cairo" | "ibm" | "system" | "mono";
export type PrintTableColKey = "index" | "name" | "barcode" | "unit" | "qty" | "price" | "total";
export const DEFAULT_TABLE_COL_ORDER: PrintTableColKey[] = [
  "index",
  "name",
  "barcode",
  "unit",
  "qty",
  "price",
  "total",
];

export interface PrintKeyValueRow {
  label: string;
  value: string;
}

export interface PrintTableColWidths {
  name: number;
  unit: number;
  qty: number;
  price: number;
  total: number;
}

export interface PrintFloatingElement {
  id: string;
  type: PrintFloatingElementType;
  label: string;
  xPct: number;
  yPx: number;
  widthPx: number;
  heightPx: number;
  rotation: number;
  opacity: number;
  zIndex: number;
  locked?: boolean;
  text?: string;
  imageDataUrl?: string;
  qrValue?: string;
  fontSize?: number;
  fontWeight?: PrintFontWeight;
  color?: string;
  bgColor?: string;
  borderColor?: string;
  borderWidth?: number;
  borderRadius?: number;
}

export interface PrintCanvasBlock {
  id: string;
  kind: PrintBlockKind;
  label: string;
  visible: boolean;
  align: "right" | "center" | "left";
  title?: string;
  text?: string;
  rows?: PrintKeyValueRow[];
  fontSize?: number;
  fontWeight?: PrintFontWeight;
  italic?: boolean;
  underline?: boolean;
  textColor?: string;
  bgColor?: string;
  borderColor?: string;
  borderWidth?: number;
  paddingTop?: number;
  paddingBottom?: number;
  paddingX?: number;
  marginTop?: number;
  marginBottom?: number;
  dividerTop?: PrintDividerStyle;
  dividerBottom?: PrintDividerStyle;
  bgTint?: PrintBlockBgTint;
  borderRadius?: number;
  condition?: PrintBlockCondition;
}

export interface PrintMetaLabels {
  invoiceNo: string;
  date: string;
  cashier: string;
  shift: string;
  customer: string;
  phone: string;
  address: string;
}

export interface PrintTableColumnLabels {
  index: string;
  name: string;
  unit: string;
  qty: string;
  price: string;
  barcode: string;
  total: string;
}

export interface PrintSurfaceDesign {
  paperWidthMm: number;
  fontFamily: PrintFontFamily;
  marginTopMm: number;
  marginBottomMm: number;
  marginSideMm: number;
  lineHeight: number;
  borderStyle: PrintDividerStyle;
  borderWidthPx: number;
  showPageFrame: boolean;
  autoStatusWatermark: boolean;
  watermarkEnabled: boolean;
  watermarkText: string;
  watermarkOpacity: number;
  primaryTitle: string;
  primaryTitleSize: number;
  showLegalCompany: boolean;
  legalCompanyText: string;
  legalCompanySize: number;
  showSubtitle: boolean;
  subtitleText: string;
  showLogo: boolean;
  logoSize: number;
  logoPosition: "right" | "center" | "top" | "left";
  logoGapPx: number;
  showBarcode: boolean;
  barcodeHeightPx: number;
  showBarcodeText: boolean;
  metaColumns: 1 | 2;
  metaFontSize: number;
  showCashier: boolean;
  showShift: boolean;
  showCustomerPhone: boolean;
  showCustomerAddress: boolean;
  metaLabels: PrintMetaLabels;
  showIndexCol: boolean;
  showUnitCol: boolean;
  showPriceCol: boolean;
  showBarcodeCol: boolean;
  showItemsSummaryRow: boolean;
  tableHeaderBg: string;
  tableHeaderText: string;
  tableZebra: boolean;
  tableHeaderFontSize: number;
  tableBodyFontSize: number;
  tableColLabels: PrintTableColumnLabels;
  tableColWidths: PrintTableColWidths;
  tableColOrder: PrintTableColKey[];
  showSubtotalRow: boolean;
  showDiscountRow: boolean;
  showPaymentMethodRow: boolean;
  showPaidRow: boolean;
  showTafqeet: boolean;
  totalsGrandFontSize: number;
  totalsBoxStyle: PrintTotalsStyle;
  qrSizeMm: number;
  qrCaption: string;
  signatureLabels: string[];
  showStampSlot: boolean;
  showPhones: boolean;
  customPhonesText: string;
  showAddress: boolean;
  customAddressText: string;
  showSocialHandle: boolean;
  socialHandle: string;
  footerNote: string;
  returnPolicyText: string;
  footerFontSize: number;
  density: "compact" | "normal" | "relaxed";
  accentHex: string;
  customCss: string;
  floatingElements: PrintFloatingElement[];
  blocks: PrintCanvasBlock[];
}

export interface SavedPrintTemplate {
  id: string;
  name: string;
  savedAt: string;
  thermal80: PrintSurfaceDesign;
  a4: PrintSurfaceDesign;
  workOrder80?: PrintSurfaceDesign;
  purchaseA4?: PrintSurfaceDesign;
  barcodeLabel?: PrintSurfaceDesign;
  voucherA4?: PrintSurfaceDesign;
  statementA4?: PrintSurfaceDesign;
  shiftClose80?: PrintSurfaceDesign;
}

export interface PrintDesignVersionEntry {
  version: number;
  savedAt: string;
  savedBy: string;
  templateName: string;
  snapshot: PrintDesignConfig;
}

export type PrintSurfaceKey =
  | "thermal80"
  | "a4"
  | "workOrder80"
  | "purchaseA4"
  | "barcodeLabel"
  | "voucherA4"
  | "statementA4"
  | "shiftClose80";

export interface PrintDesignConfig {
  version: number;
  updatedAt?: string;
  activeTemplateName?: string;
  thermal80: PrintSurfaceDesign;
  a4: PrintSurfaceDesign;
  workOrder80: PrintSurfaceDesign;
  purchaseA4: PrintSurfaceDesign;
  barcodeLabel: PrintSurfaceDesign;
  voucherA4: PrintSurfaceDesign;
  statementA4: PrintSurfaceDesign;
  shiftClose80: PrintSurfaceDesign;
  savedTemplates?: SavedPrintTemplate[];
}

/** المتغيرات الديناميكية القابلة للإدراج داخل النصوص والمكوّنات المخصّصة. */
export const PRINT_TEMPLATE_VARIABLES = [
  { token: "{{invoiceNumber}}", label: "رقم الفاتورة" },
  { token: "{{date}}", label: "التاريخ" },
  { token: "{{time}}", label: "الوقت" },
  { token: "{{customerName}}", label: "اسم العميل" },
  { token: "{{customerPhone}}", label: "هاتف العميل" },
  { token: "{{cashierName}}", label: "الكاشير" },
  { token: "{{shiftId}}", label: "رقم الوردية" },
  { token: "{{total}}", label: "الإجمالي النهائي" },
  { token: "{{itemCount}}", label: "عدد الأصناف" },
  { token: "{{companyName}}", label: "اسم الشركة" },
] as const;

export interface PrintTemplateContext {
  invoiceNumber?: string | null;
  date?: string | null;
  time?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  cashierName?: string | null;
  shiftId?: string | number | null;
  total?: string | number | null;
  itemCount?: number | null;
  companyName?: string | null;
  hasDiscount?: boolean;
  hasDelivery?: boolean;
  isCredit?: boolean;
  numericTotal?: number;
  hideFinancials?: boolean;
}

/** استبدال المتغيرات الديناميكية {{...}} بقيم الفاتورة الفعلية بأمان. */
export function resolvePrintTemplateVars(text: string, ctx: PrintTemplateContext): string {
  if (!text || !text.includes("{{")) return text;
  const map: Record<string, string> = {
    invoiceNumber: String(ctx.invoiceNumber ?? ""),
    date: String(ctx.date ?? ""),
    time: String(ctx.time ?? ""),
    customerName: String(ctx.customerName || "عميل نقدي"),
    customerPhone: String(ctx.customerPhone ?? ""),
    cashierName: String(ctx.cashierName ?? ""),
    shiftId: ctx.shiftId != null ? `#${ctx.shiftId}` : "",
    total: ctx.hideFinancials ? "—" : ctx.total != null ? String(ctx.total) : "",
    itemCount: ctx.itemCount != null ? String(ctx.itemCount) : "",
    companyName: String(ctx.companyName || "الرؤية العربية للتجارة العامة"),
  };
  return text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key: string) =>
    key in map ? map[key]! : match,
  );
}

/** تقييم شرط إظهار المكوّن البرمجي (تعمل في المعاينة والطباعة الحقيقية معاً). */
export function evaluatePrintCondition(
  condition: PrintBlockCondition | undefined,
  ctx: PrintTemplateContext,
): boolean {
  if (!condition || condition.type === "always") return true;
  if (
    ctx.hideFinancials &&
    (condition.type === "has_discount" ||
      condition.type === "is_credit" ||
      condition.type === "total_gte")
  ) {
    return false;
  }
  switch (condition.type) {
    case "has_discount":
      return Boolean(ctx.hasDiscount);
    case "has_customer":
      return Boolean(ctx.customerName && ctx.customerName.trim() && ctx.customerName.trim() !== "عميل نقدي");
    case "has_delivery":
      return Boolean(ctx.hasDelivery);
    case "is_credit":
      return Boolean(ctx.isCredit);
    case "total_gte":
      return (ctx.numericTotal ?? 0) >= (condition.threshold ?? 0);
    default:
      return true;
  }
}

export function defaultMetaLabels(): PrintMetaLabels {
  return {
    invoiceNo: "رقم الفاتورة",
    date: "التاريخ",
    cashier: "الكاشير",
    shift: "الوردية",
    customer: "العميل",
    phone: "الهاتف",
    address: "العنوان",
  };
}

export function defaultTableColLabels(): PrintTableColumnLabels {
  return {
    index: "#",
    name: "المنتج",
    unit: "الوحدة",
    qty: "عدد",
    price: "السعر",
    barcode: "الباركود",
    total: "المبلغ",
  };
}

export function defaultThermalBlocks(): PrintCanvasBlock[] {
  return [
    { id: "brand_header", kind: "brand_header", label: "الترويسة (مكتبة العربية + الشعار + الشركة)", visible: true, align: "center" },
    { id: "doc_barcode", kind: "doc_barcode", label: "باركود الفاتورة", visible: true, align: "center" },
    { id: "meta_grid", kind: "meta_grid", label: "بيانات الفاتورة والعميل والوردية", visible: true, align: "right" },
    { id: "items_table", kind: "items_table", label: "جدول الأصناف (محمي محاسبياً)", visible: true, align: "right" },
    { id: "totals_box", kind: "totals_box", label: "الإجمالي والمدفوع والمتبقي (محمي محاسبياً)", visible: true, align: "right" },
    { id: "qr_verify", kind: "qr_verify", label: "رمز التحقق الرقمي QR (محمي)", visible: true, align: "center" },
    { id: "footer_contacts", kind: "footer_contacts", label: "الهواتف والعنوان والتذييل", visible: true, align: "center" },
  ];
}

export function defaultA4Blocks(): PrintCanvasBlock[] {
  return [
    { id: "brand_header", kind: "brand_header", label: "ترويسة المستند (مكتبة العربية + الشعار + الشركة)", visible: true, align: "right" },
    { id: "meta_grid", kind: "meta_grid", label: "بطاقات بيانات الطرف والتفاصيل", visible: true, align: "right" },
    { id: "items_table", kind: "items_table", label: "جدول البنود والكميات (محمي محاسبياً)", visible: true, align: "right" },
    { id: "totals_box", kind: "totals_box", label: "ملخص المبالغ والتفقيط (محمي محاسبياً)", visible: true, align: "left" },
    { id: "signatures", kind: "signatures", label: "تواقيع الاستلام والاعتماد", visible: true, align: "center" },
    { id: "qr_verify", kind: "qr_verify", label: "رمز التحقق الرقمي QR (محمي)", visible: true, align: "right" },
    { id: "footer_contacts", kind: "footer_contacts", label: "التذييل الرسمي وأرقام التواصل", visible: true, align: "center" },
  ];
}

export function defaultPrintDesignConfig(): PrintDesignConfig {
  return {
    version: 1,
    activeTemplateName: "قياسي مكتبة العربية",
    thermal80: {
      paperWidthMm: 80,
      fontFamily: "cairo",
      marginTopMm: 4,
      marginBottomMm: 6,
      marginSideMm: 3,
      lineHeight: 1.38,
      borderStyle: "solid",
      borderWidthPx: 1,
      showPageFrame: false,
      autoStatusWatermark: true,
      watermarkEnabled: false,
      watermarkText: "مكتبة العربية",
      watermarkOpacity: 8,
      primaryTitle: "مكتبة العربية",
      primaryTitleSize: 26,
      showLegalCompany: true,
      legalCompanyText: "",
      legalCompanySize: 14,
      showSubtitle: true,
      subtitleText: "",
      showLogo: true,
      logoSize: 54,
      logoPosition: "right",
      logoGapPx: 10,
      showBarcode: true,
      barcodeHeightPx: 28,
      showBarcodeText: true,
      metaColumns: 2,
      metaFontSize: 10.5,
      showCashier: true,
      showShift: true,
      showCustomerPhone: true,
      showCustomerAddress: true,
      metaLabels: defaultMetaLabels(),
      showIndexCol: false,
      showUnitCol: true,
      showPriceCol: true,
      showBarcodeCol: false,
      showItemsSummaryRow: true,
      tableHeaderBg: "#000000",
      tableHeaderText: "#FFFFFF",
      tableZebra: false,
      tableHeaderFontSize: 11,
      tableBodyFontSize: 11,
      tableColLabels: defaultTableColLabels(),
      tableColWidths: { name: 42, unit: 14, qty: 10, price: 16, total: 18 },
      tableColOrder: [...DEFAULT_TABLE_COL_ORDER],
      showSubtotalRow: true,
      showDiscountRow: true,
      showPaymentMethodRow: true,
      showPaidRow: true,
      showTafqeet: true,
      totalsGrandFontSize: 18.5,
      totalsBoxStyle: "filled",
      qrSizeMm: 32,
      qrCaption: "امسح الرمز للتسوق عبر متجرنا الإلكتروني",
      signatureLabels: ["توقيع المستلم", "المبيعات / المحاسب"],
      showStampSlot: false,
      showPhones: true,
      customPhonesText: "",
      showAddress: true,
      customAddressText: "",
      showSocialHandle: true,
      socialHandle: "@alarabiya_st · @alarabiya_st2",
      footerNote: "شكراً لتعاملكم مع مكتبة ومطبعة العربية",
      returnPolicyText: "الاستبدال خلال 3 أيام مع إحضار الفاتورة الأصلية.",
      footerFontSize: 10,
      density: "normal",
      accentHex: "#0A6B53",
      customCss: "",
      floatingElements: [],
      blocks: defaultThermalBlocks(),
    },
    a4: {
      paperWidthMm: 210,
      fontFamily: "cairo",
      marginTopMm: 12,
      marginBottomMm: 12,
      marginSideMm: 12,
      lineHeight: 1.5,
      borderStyle: "solid",
      borderWidthPx: 1,
      showPageFrame: true,
      autoStatusWatermark: true,
      watermarkEnabled: false,
      watermarkText: "مكتبة العربية",
      watermarkOpacity: 7,
      primaryTitle: "مكتبة العربية",
      primaryTitleSize: 22,
      showLegalCompany: true,
      legalCompanyText: "",
      legalCompanySize: 12,
      showSubtitle: true,
      subtitleText: "",
      showLogo: true,
      logoSize: 92,
      logoPosition: "right",
      logoGapPx: 14,
      showBarcode: true,
      barcodeHeightPx: 34,
      showBarcodeText: true,
      metaColumns: 2,
      metaFontSize: 11,
      showCashier: true,
      showShift: true,
      showCustomerPhone: true,
      showCustomerAddress: true,
      metaLabels: defaultMetaLabels(),
      showIndexCol: true,
      showUnitCol: true,
      showPriceCol: true,
      showBarcodeCol: true,
      showItemsSummaryRow: true,
      tableHeaderBg: "#0A6B53",
      tableHeaderText: "#FFFFFF",
      tableZebra: true,
      tableHeaderFontSize: 11,
      tableBodyFontSize: 11,
      tableColLabels: { ...defaultTableColLabels(), qty: "الكمية", total: "الإجمالي" },
      tableColWidths: { name: 40, unit: 12, qty: 10, price: 18, total: 20 },
      tableColOrder: [...DEFAULT_TABLE_COL_ORDER],
      showSubtotalRow: true,
      showDiscountRow: true,
      showPaymentMethodRow: true,
      showPaidRow: true,
      showTafqeet: true,
      totalsGrandFontSize: 16,
      totalsBoxStyle: "filled",
      qrSizeMm: 22,
      qrCaption: "امسح للتحقق من مطابقة بيانات الفاتورة",
      signatureLabels: ["توقيع المستلم", "المفوّض بالبيع"],
      showStampSlot: true,
      showPhones: true,
      customPhonesText: "",
      showAddress: true,
      customAddressText: "",
      showSocialHandle: true,
      socialHandle: "@alarabiya_st · @alarabiya_st2",
      footerNote: "شكراً لتعاملكم مع مكتبة ومطبعة العربية",
      returnPolicyText: "تُعتمد هذه الوثيقة رسمياً بالتحقق الرقمي عبر رمز QR.",
      footerFontSize: 10,
      density: "normal",
      accentHex: "#0A6B53",
      customCss: "",
      floatingElements: [],
      blocks: defaultA4Blocks(),
    },
    workOrder80: {
      paperWidthMm: 80,
      fontFamily: "cairo",
      marginTopMm: 4,
      marginBottomMm: 6,
      marginSideMm: 3,
      lineHeight: 1.38,
      borderStyle: "solid",
      borderWidthPx: 1,
      showPageFrame: false,
      autoStatusWatermark: true,
      watermarkEnabled: false,
      watermarkText: "أمر شغل",
      watermarkOpacity: 8,
      primaryTitle: "مكتبة العربية",
      primaryTitleSize: 24,
      showLegalCompany: true,
      legalCompanyText: "",
      legalCompanySize: 13,
      showSubtitle: true,
      subtitleText: "أمر شغل — قسم المطبعة والورشة",
      showLogo: true,
      logoSize: 48,
      logoPosition: "right",
      logoGapPx: 10,
      showBarcode: true,
      barcodeHeightPx: 30,
      showBarcodeText: true,
      metaColumns: 2,
      metaFontSize: 10.5,
      showCashier: true,
      showShift: false,
      showCustomerPhone: true,
      showCustomerAddress: false,
      metaLabels: { ...defaultMetaLabels(), invoiceNo: "رقم الأمر", cashier: "الموظف" },
      showIndexCol: false,
      showUnitCol: false,
      showPriceCol: false,
      showBarcodeCol: false,
      showItemsSummaryRow: false,
      tableHeaderBg: "#000000",
      tableHeaderText: "#FFFFFF",
      tableZebra: false,
      tableHeaderFontSize: 11,
      tableBodyFontSize: 11,
      tableColLabels: { ...defaultTableColLabels(), name: "الخدمة / البند", qty: "الكمية" },
      tableColWidths: { name: 52, unit: 12, qty: 18, price: 14, total: 30 },
      tableColOrder: [...DEFAULT_TABLE_COL_ORDER],
      showSubtotalRow: false,
      showDiscountRow: false,
      showPaymentMethodRow: false,
      showPaidRow: true,
      showTafqeet: false,
      totalsGrandFontSize: 15,
      totalsBoxStyle: "filled",
      qrSizeMm: 16,
      qrCaption: "تتبع حالة أمر الشغل",
      signatureLabels: ["توقيع المسؤول", "توقيع العميل"],
      showStampSlot: false,
      showPhones: true,
      customPhonesText: "",
      showAddress: true,
      customAddressText: "",
      showSocialHandle: false,
      socialHandle: "@alarabiya_st",
      footerNote: "يرجى إحضار هذا الوصل عند استلام المطبوعات",
      returnPolicyText: "",
      footerFontSize: 9.5,
      density: "normal",
      accentHex: "#0A6B53",
      customCss: "",
      floatingElements: [],
      blocks: [
        ...defaultThermalBlocks().filter((b) => b.kind !== "qr_verify"),
        { id: "signatures", kind: "signatures", label: "توقيع المسؤول والعميل", visible: true, align: "center" },
        { id: "qr_verify", kind: "qr_verify", label: "رمز التحقق الرقمي QR (محمي)", visible: true, align: "center" },
      ],
    },
    purchaseA4: {
      paperWidthMm: 210,
      fontFamily: "cairo",
      marginTopMm: 12,
      marginBottomMm: 12,
      marginSideMm: 12,
      lineHeight: 1.5,
      borderStyle: "solid",
      borderWidthPx: 1,
      showPageFrame: true,
      autoStatusWatermark: true,
      watermarkEnabled: false,
      watermarkText: "أمر شراء",
      watermarkOpacity: 7,
      primaryTitle: "مكتبة العربية",
      primaryTitleSize: 22,
      showLegalCompany: true,
      legalCompanyText: "",
      legalCompanySize: 12,
      showSubtitle: true,
      subtitleText: "قسم المشتريات والتوريد",
      showLogo: true,
      logoSize: 88,
      logoPosition: "right",
      logoGapPx: 14,
      showBarcode: true,
      barcodeHeightPx: 34,
      showBarcodeText: true,
      metaColumns: 2,
      metaFontSize: 11,
      showCashier: true,
      showShift: false,
      showCustomerPhone: true,
      showCustomerAddress: true,
      metaLabels: { ...defaultMetaLabels(), invoiceNo: "رقم أمر الشراء", customer: "المورّد" },
      showIndexCol: true,
      showUnitCol: true,
      showPriceCol: true,
      showBarcodeCol: true,
      showItemsSummaryRow: true,
      tableHeaderBg: "#0A6B53",
      tableHeaderText: "#FFFFFF",
      tableZebra: true,
      tableHeaderFontSize: 11,
      tableBodyFontSize: 11,
      tableColLabels: { ...defaultTableColLabels(), qty: "الكمية", total: "الإجمالي" },
      tableColWidths: { name: 40, unit: 12, qty: 10, price: 18, total: 20 },
      tableColOrder: [...DEFAULT_TABLE_COL_ORDER],
      showSubtotalRow: true,
      showDiscountRow: true,
      showPaymentMethodRow: true,
      showPaidRow: true,
      showTafqeet: true,
      totalsGrandFontSize: 16,
      totalsBoxStyle: "filled",
      qrSizeMm: 20,
      qrCaption: "رمز التحقق لأمر الشراء",
      signatureLabels: ["أمين المخزن", "المشتريات", "المدير المفوّض"],
      showStampSlot: true,
      showPhones: true,
      customPhonesText: "",
      showAddress: true,
      customAddressText: "",
      showSocialHandle: false,
      socialHandle: "@alarabiya_st",
      footerNote: "تُعتمد فاتورة الشراء بمطابقة الاستلام المخزني",
      returnPolicyText: "",
      footerFontSize: 10,
      density: "normal",
      accentHex: "#0A6B53",
      customCss: "",
      floatingElements: [],
      blocks: defaultA4Blocks(),
    },
    barcodeLabel: {
      paperWidthMm: 58,
      fontFamily: "cairo",
      marginTopMm: 2,
      marginBottomMm: 2,
      marginSideMm: 2,
      lineHeight: 1.25,
      borderStyle: "solid",
      borderWidthPx: 1,
      showPageFrame: true,
      autoStatusWatermark: false,
      watermarkEnabled: false,
      watermarkText: "",
      watermarkOpacity: 6,
      primaryTitle: "مكتبة العربية",
      primaryTitleSize: 16,
      showLegalCompany: false,
      legalCompanyText: "",
      legalCompanySize: 10,
      showSubtitle: false,
      subtitleText: "",
      showLogo: true,
      logoSize: 30,
      logoPosition: "right",
      logoGapPx: 6,
      showBarcode: true,
      barcodeHeightPx: 36,
      showBarcodeText: true,
      metaColumns: 1,
      metaFontSize: 9.5,
      showCashier: false,
      showShift: false,
      showCustomerPhone: false,
      showCustomerAddress: false,
      metaLabels: defaultMetaLabels(),
      showIndexCol: false,
      showUnitCol: false,
      showPriceCol: false,
      showBarcodeCol: false,
      showItemsSummaryRow: false,
      tableHeaderBg: "#000000",
      tableHeaderText: "#FFFFFF",
      tableZebra: false,
      tableHeaderFontSize: 10,
      tableBodyFontSize: 11,
      tableColLabels: defaultTableColLabels(),
      tableColWidths: { name: 60, unit: 10, qty: 10, price: 10, total: 20 },
      tableColOrder: [...DEFAULT_TABLE_COL_ORDER],
      showSubtotalRow: false,
      showDiscountRow: false,
      showPaymentMethodRow: false,
      showPaidRow: false,
      showTafqeet: false,
      totalsGrandFontSize: 18,
      totalsBoxStyle: "outlined",
      qrSizeMm: 14,
      qrCaption: "",
      signatureLabels: [],
      showStampSlot: false,
      showPhones: false,
      customPhonesText: "",
      showAddress: false,
      customAddressText: "",
      showSocialHandle: false,
      socialHandle: "",
      footerNote: "أسعار شاملة — مكتبة العربية",
      returnPolicyText: "",
      footerFontSize: 8.5,
      density: "compact",
      accentHex: "#0A6B53",
      customCss: "",
      floatingElements: [],
      blocks: [
        { id: "brand_header", kind: "brand_header", label: "اسم المكتبة والشعار", visible: true, align: "center" },
        { id: "items_table", kind: "items_table", label: "اسم المنتج (محمي)", visible: true, align: "center" },
        { id: "totals_box", kind: "totals_box", label: "السعر البارز (محمي)", visible: true, align: "center" },
        { id: "doc_barcode", kind: "doc_barcode", label: "باركود المنتج", visible: true, align: "center" },
        { id: "qr_verify", kind: "qr_verify", label: "QR المنتج (محمي)", visible: true, align: "center" },
      ],
    },
    voucherA4: {
      paperWidthMm: 210,
      fontFamily: "cairo",
      marginTopMm: 10,
      marginBottomMm: 12,
      marginSideMm: 12,
      lineHeight: 1.45,
      borderStyle: "solid",
      borderWidthPx: 1,
      showPageFrame: false,
      autoStatusWatermark: true,
      watermarkEnabled: false,
      watermarkText: "سند مالي",
      watermarkOpacity: 8,
      primaryTitle: "مكتبة العربية",
      primaryTitleSize: 22,
      showLegalCompany: true,
      legalCompanyText: "",
      legalCompanySize: 12,
      showSubtitle: true,
      subtitleText: "سند قبض / صرف مالي معتمد",
      showLogo: true,
      logoSize: 88,
      logoPosition: "right",
      logoGapPx: 14,
      showBarcode: true,
      barcodeHeightPx: 32,
      showBarcodeText: true,
      metaColumns: 2,
      metaFontSize: 11,
      showCashier: true,
      showShift: false,
      showCustomerPhone: true,
      showCustomerAddress: false,
      metaLabels: { ...defaultMetaLabels(), invoiceNo: "رقم السند", customer: "الطرف المقابل" },
      showIndexCol: false,
      showUnitCol: false,
      showPriceCol: false,
      showBarcodeCol: false,
      showItemsSummaryRow: false,
      tableHeaderBg: "#0A6B53",
      tableHeaderText: "#FFFFFF",
      tableZebra: false,
      tableHeaderFontSize: 11,
      tableBodyFontSize: 11,
      tableColLabels: defaultTableColLabels(),
      tableColWidths: { name: 40, unit: 12, qty: 10, price: 18, total: 20 },
      tableColOrder: [...DEFAULT_TABLE_COL_ORDER],
      showSubtotalRow: false,
      showDiscountRow: false,
      showPaymentMethodRow: true,
      showPaidRow: true,
      showTafqeet: true,
      totalsGrandFontSize: 18,
      totalsBoxStyle: "filled",
      qrSizeMm: 20,
      qrCaption: "بصمة التحقق الرقمي للسند",
      signatureLabels: ["توقيع المستلم", "توقيع المحاسب", "اعتماد الإدارة"],
      showStampSlot: true,
      showPhones: true,
      customPhonesText: "",
      showAddress: true,
      customAddressText: "",
      showSocialHandle: false,
      socialHandle: "",
      footerNote: "سند مرقّم تسلسلياً ومؤرشف إلكترونياً — لا يُعتمد بلا توقيع مستلم",
      returnPolicyText: "",
      footerFontSize: 10,
      density: "normal",
      accentHex: "#0A6B53",
      customCss: "",
      floatingElements: [],
      blocks: defaultA4Blocks(),
    },
    statementA4: {
      paperWidthMm: 210,
      fontFamily: "cairo",
      marginTopMm: 10,
      marginBottomMm: 12,
      marginSideMm: 12,
      lineHeight: 1.42,
      borderStyle: "solid",
      borderWidthPx: 1,
      showPageFrame: false,
      autoStatusWatermark: false,
      watermarkEnabled: false,
      watermarkText: "كشف حساب",
      watermarkOpacity: 7,
      primaryTitle: "مكتبة العربية",
      primaryTitleSize: 22,
      showLegalCompany: true,
      legalCompanyText: "",
      legalCompanySize: 12,
      showSubtitle: true,
      subtitleText: "بيان تفصيلي — يوضح محتوى كل فاتورة وسند مرتبط بالحركة",
      showLogo: true,
      logoSize: 88,
      logoPosition: "right",
      logoGapPx: 14,
      showBarcode: false,
      barcodeHeightPx: 30,
      showBarcodeText: true,
      metaColumns: 2,
      metaFontSize: 11,
      showCashier: true,
      showShift: false,
      showCustomerPhone: true,
      showCustomerAddress: false,
      metaLabels: { ...defaultMetaLabels(), invoiceNo: "المرجع", customer: "صاحب الحساب" },
      showIndexCol: false,
      showUnitCol: false,
      showPriceCol: false,
      showBarcodeCol: false,
      showItemsSummaryRow: true,
      tableHeaderBg: "#0A6B53",
      tableHeaderText: "#FFFFFF",
      tableZebra: true,
      tableHeaderFontSize: 10.5,
      tableBodyFontSize: 11,
      tableColLabels: defaultTableColLabels(),
      tableColWidths: { name: 40, unit: 12, qty: 10, price: 18, total: 20 },
      tableColOrder: [...DEFAULT_TABLE_COL_ORDER],
      showSubtotalRow: true,
      showDiscountRow: false,
      showPaymentMethodRow: false,
      showPaidRow: true,
      showTafqeet: false,
      totalsGrandFontSize: 16,
      totalsBoxStyle: "filled",
      qrSizeMm: 20,
      qrCaption: "",
      signatureLabels: ["توقيع صاحب الحساب بالمطابقة", "توقيع المحاسب"],
      showStampSlot: true,
      showPhones: true,
      customPhonesText: "",
      showAddress: true,
      customAddressText: "",
      showSocialHandle: true,
      socialHandle: "@alarabiya_st · @alarabiya_st2",
      footerNote: "كشف حساب رسمي — مكتبة ومطبعة العربية",
      returnPolicyText: "",
      footerFontSize: 10,
      density: "normal",
      accentHex: "#0A6B53",
      customCss: "",
      floatingElements: [],
      blocks: defaultA4Blocks(),
    },
    shiftClose80: {
      paperWidthMm: 80,
      fontFamily: "cairo",
      marginTopMm: 3,
      marginBottomMm: 5,
      marginSideMm: 2,
      lineHeight: 1.4,
      borderStyle: "solid",
      borderWidthPx: 1,
      showPageFrame: false,
      autoStatusWatermark: false,
      watermarkEnabled: false,
      watermarkText: "إغلاق وردية",
      watermarkOpacity: 8,
      primaryTitle: "مكتبة العربية",
      primaryTitleSize: 16,
      showLegalCompany: false,
      legalCompanyText: "",
      legalCompanySize: 11,
      showSubtitle: true,
      subtitleText: "للطباعة والقرطاسية",
      showLogo: true,
      logoSize: 38,
      logoPosition: "center",
      logoGapPx: 6,
      showBarcode: false,
      barcodeHeightPx: 26,
      showBarcodeText: true,
      metaColumns: 2,
      metaFontSize: 10.5,
      showCashier: true,
      showShift: true,
      showCustomerPhone: false,
      showCustomerAddress: false,
      metaLabels: { ...defaultMetaLabels(), invoiceNo: "رقم الوردية", cashier: "الكاشير" },
      showIndexCol: false,
      showUnitCol: false,
      showPriceCol: false,
      showBarcodeCol: false,
      showItemsSummaryRow: false,
      tableHeaderBg: "#000000",
      tableHeaderText: "#FFFFFF",
      tableZebra: false,
      tableHeaderFontSize: 10.5,
      tableBodyFontSize: 11,
      tableColLabels: defaultTableColLabels(),
      tableColWidths: { name: 46, unit: 12, qty: 12, price: 14, total: 16 },
      tableColOrder: [...DEFAULT_TABLE_COL_ORDER],
      showSubtotalRow: true,
      showDiscountRow: true,
      showPaymentMethodRow: true,
      showPaidRow: true,
      showTafqeet: false,
      totalsGrandFontSize: 16,
      totalsBoxStyle: "outlined",
      qrSizeMm: 16,
      qrCaption: "",
      signatureLabels: ["توقيع الكاشير", "توقيع المشرف"],
      showStampSlot: false,
      showPhones: false,
      customPhonesText: "",
      showAddress: false,
      customAddressText: "",
      showSocialHandle: false,
      socialHandle: "",
      footerNote: "نهاية الوردية — شكراً لجهودكم",
      returnPolicyText: "",
      footerFontSize: 10,
      density: "compact",
      accentHex: "#0A6B53",
      customCss: "",
      floatingElements: [],
      blocks: defaultThermalBlocks(),
    },
    savedTemplates: [],
  };
}

const VALID_KINDS = new Set<string>(PRINT_BLOCK_KINDS);
const VALID_CONDS = new Set<string>(["always", "has_discount", "has_customer", "has_delivery", "is_credit", "total_gte"]);
const VALID_FLOAT_TYPES = new Set<string>(["text", "image", "stamp", "qr", "barcode", "box", "line", "badge"]);
const VALID_FONTS = new Set<string>(["cairo", "ibm", "system", "mono"]);

/** حل سلسلة الخط CSS الفعلية للطباعة والمعاينة. */
export function resolvePrintFontStack(family: PrintFontFamily | undefined): string {
  switch (family) {
    case "ibm":
      return "'IBM Plex Sans Arabic', 'Cairo', Tahoma, sans-serif";
    case "system":
      return "Tahoma, Arial, 'Cairo', sans-serif";
    case "mono":
      return "ui-monospace, 'Cascadia Mono', 'Courier New', monospace";
    case "cairo":
    default:
      return "'Cairo', Tahoma, sans-serif";
  }
}

/** تنظيف CSS الطباعة المخصّص لمنع أي حقن نصوص أو وسوم خطرة أو جلب خارجي. */
const FORBIDDEN_PRINT_CSS_RE =
  /@(?:import|font-face|charset|namespace)\b|(?:-webkit-)?image-set\s*\(|\burl\s*\(|\bsrc\s*\(|\bexpression\s*\(|(?:javascript|vbscript|data)\s*:|(?:behavior|-moz-binding)\s*:|svg\+xml/i;

export function sanitizeCustomPrintCss(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let s = raw
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\*[\s\S]*$/g, " ")
    .replace(/[<>\\]/g, "");
  let prev = "";
  let guard = 0;
  while (s !== prev && guard < 32) {
    prev = s;
    guard += 1;
    s = s
      .replace(/@(?:import|font-face|charset|namespace)\b[^{;]*(?:\{[\s\S]*?\}|;?)/gi, " ")
      .replace(/(?:-webkit-)?image-set\s*\(/gi, " ")
      .replace(/\burl\s*\(/gi, " ")
      .replace(/\bsrc\s*\(/gi, " ")
      .replace(/\bexpression\s*\(/gi, " ")
      .replace(/(?:javascript|vbscript|data)\s*:/gi, " ")
      .replace(/(?:behavior|-moz-binding)\s*:/gi, " ")
      .replace(/svg\+xml/gi, " ");
  }
  if (FORBIDDEN_PRINT_CSS_RE.test(s)) return "";
  return s.slice(0, 4000);
}

function hasValidRasterBase64Magic(mime: string, b64: string): boolean {
  if (mime === "png") return b64.startsWith("iVBORw0KGgo");
  if (mime === "jpeg" || mime === "jpg") return b64.startsWith("/9j/");
  if (mime === "webp") return b64.startsWith("UklGR");
  return false;
}

export function sanitizeImageSrc(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (!s) return undefined;
  if (s === "/logo.png") return s;
  const m = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(s);
  if (m && s.length <= 280_000 && hasValidRasterBase64Magic(m[1], m[2])) {
    return s;
  }
  return undefined;
}

/**
 * تطهير روابط صور المرفقات ومنتجات المتجر في قوالب الطباعة (سندات القبض/الصرف وطلبات المتجر):
 * يحظر `svg+xml` و`javascript:` والمسارات البروتوكولية `//...`، ويسمح بروابط الميديا المحلية الآمنة
 * (`/api/media/...`, `/uploads/...`) و`https://`/`http://` والصور النقطية `data:image/{png,jpeg,jpg,webp,gif};base64,...`.
 */
export function sanitizePrintAttachmentImageSrc(raw: unknown): string | undefined {
  const strict = sanitizeImageSrc(raw);
  if (strict) return strict;
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (!s || /svg\+xml/i.test(s) || /[\u0000-\u001F\s"'<>\\]/.test(s)) return undefined;
  const dataMatch = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(s);
  if (dataMatch && s.length <= 2_000_000) {
    const [, mime, b64] = dataMatch;
    if (mime === "gif" ? b64.startsWith("R0lGOD") : hasValidRasterBase64Magic(mime, b64)) {
      return s;
    }
    return undefined;
  }
  if (s.startsWith("/") && !s.startsWith("//")) {
    if (/\.svg(?:$|[?#])/i.test(s)) return undefined;
    return s;
  }
  if (/^https?:\/\//i.test(s)) {
    try {
      const parsed = new URL(s);
      if (
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        parsed.hostname &&
        !/\.svg$/i.test(parsed.pathname)
      ) {
        return parsed.toString();
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function sanitizeColor(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (/^#[0-9A-Fa-f]{6}$/.test(s) || s === "transparent") return s;
  return undefined;
}

function sanitizeSurface(raw: unknown, fallback: PrintSurfaceDesign): PrintSurfaceDesign {
  if (!raw || typeof raw !== "object") return fallback;
  const r = raw as Record<string, unknown>;
  const blocksRaw = Array.isArray(r.blocks) ? r.blocks : null;
  const blocks: PrintCanvasBlock[] = blocksRaw && blocksRaw.length >= 3
    ? blocksRaw
        .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object"))
        .map((b, idx) => {
          const kind = VALID_KINDS.has(String(b.kind)) ? (String(b.kind) as PrintBlockKind) : "custom_note";
          const align = b.align === "right" || b.align === "left" || b.align === "center" ? b.align : "center";
          const div = (v: unknown): PrintDividerStyle | undefined =>
            v === "none" || v === "solid" || v === "dashed" || v === "double" ? v : undefined;
          const fw = (v: unknown): PrintFontWeight | undefined =>
            v === "normal" || v === "medium" || v === "bold" || v === "extrabold" ? v : undefined;
          const tint = (v: unknown): PrintBlockBgTint | undefined =>
            v === "none" || v === "subtle" || v === "accent" ? v : undefined;
          const rawCond = b.condition && typeof b.condition === "object" ? (b.condition as Record<string, unknown>) : null;
          const condition: PrintBlockCondition | undefined =
            rawCond && VALID_CONDS.has(String(rawCond.type))
              ? {
                  type: String(rawCond.type) as PrintConditionType,
                  threshold:
                    typeof rawCond.threshold === "number" && Number.isFinite(rawCond.threshold)
                      ? Math.max(0, Math.round(rawCond.threshold))
                      : undefined,
                }
              : undefined;
          return {
            id: typeof b.id === "string" && b.id.trim() ? b.id.slice(0, 64) : `blk_${idx}`,
            kind,
            label: typeof b.label === "string" && b.label.trim() ? b.label.slice(0, 80) : "مكوّن",
            visible: typeof b.visible === "boolean" ? b.visible : true,
            align,
            title: typeof b.title === "string" ? b.title.slice(0, 120) : undefined,
            text: typeof b.text === "string" ? b.text.slice(0, 800) : undefined,
            rows: Array.isArray(b.rows)
              ? b.rows
                  .filter((rw): rw is Record<string, unknown> => Boolean(rw && typeof rw === "object"))
                  .slice(0, 12)
                  .map((rw) => ({
                    label: typeof rw.label === "string" ? rw.label.slice(0, 60) : "",
                    value: typeof rw.value === "string" ? rw.value.slice(0, 140) : "",
                  }))
              : undefined,
            fontSize: typeof b.fontSize === "number" && b.fontSize >= 8 && b.fontSize <= 34 ? b.fontSize : undefined,
            fontWeight: fw(b.fontWeight),
            italic: typeof b.italic === "boolean" ? b.italic : undefined,
            underline: typeof b.underline === "boolean" ? b.underline : undefined,
            textColor: sanitizeColor(b.textColor),
            bgColor: sanitizeColor(b.bgColor),
            borderColor: sanitizeColor(b.borderColor),
            borderWidth: typeof b.borderWidth === "number" && b.borderWidth >= 0 && b.borderWidth <= 4 ? b.borderWidth : undefined,
            paddingTop: typeof b.paddingTop === "number" && b.paddingTop >= 0 && b.paddingTop <= 28 ? Math.round(b.paddingTop) : undefined,
            paddingBottom: typeof b.paddingBottom === "number" && b.paddingBottom >= 0 && b.paddingBottom <= 28 ? Math.round(b.paddingBottom) : undefined,
            paddingX: typeof b.paddingX === "number" && b.paddingX >= 0 && b.paddingX <= 28 ? Math.round(b.paddingX) : undefined,
            marginTop: typeof b.marginTop === "number" && b.marginTop >= 0 && b.marginTop <= 28 ? Math.round(b.marginTop) : undefined,
            marginBottom: typeof b.marginBottom === "number" && b.marginBottom >= 0 && b.marginBottom <= 28 ? Math.round(b.marginBottom) : undefined,
            dividerTop: div(b.dividerTop),
            dividerBottom: div(b.dividerBottom),
            bgTint: tint(b.bgTint),
            borderRadius: typeof b.borderRadius === "number" && b.borderRadius >= 0 && b.borderRadius <= 24 ? Math.round(b.borderRadius) : undefined,
            condition,
          };
        })
    : fallback.blocks;

  const num = (v: unknown, def: number, min: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(Math.max(v, min), max) : def;
  const bool = (v: unknown, def: boolean) => (typeof v === "boolean" ? v : def);
  const str = (v: unknown, def: string, max: number) =>
    typeof v === "string" && v.trim() ? v.trim().slice(0, max) : def;
  const metaLabelStr = (v: unknown, def: string, max: number) => {
    if (typeof v !== "string") return def;
    const cleaned = v.replace(/[<>]/g, "").trim().slice(0, max);
    return cleaned || def;
  };
  const optStr = (v: unknown, def: string, max: number) =>
    typeof v === "string" ? v.slice(0, max) : def;
  const hex = (v: unknown, def: string) =>
    typeof v === "string" && /^#[0-9A-Fa-f]{6}$/.test(v) ? v : def;

  const rawMetaLabels = (r.metaLabels && typeof r.metaLabels === "object" ? r.metaLabels : {}) as Record<string, unknown>;
  const rawColLabels = (r.tableColLabels && typeof r.tableColLabels === "object" ? r.tableColLabels : {}) as Record<string, unknown>;
  const rawColWidths = (r.tableColWidths && typeof r.tableColWidths === "object" ? r.tableColWidths : {}) as Record<string, unknown>;
  const sigLabels = Array.isArray(r.signatureLabels)
    ? r.signatureLabels.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 3).map((x) => x.trim().slice(0, 40))
    : fallback.signatureLabels;

  return {
    paperWidthMm: r.paperWidthMm === 58 || r.paperWidthMm === 80 || r.paperWidthMm === 210 ? r.paperWidthMm : fallback.paperWidthMm,
    fontFamily: VALID_FONTS.has(String(r.fontFamily)) ? (String(r.fontFamily) as PrintFontFamily) : fallback.fontFamily,
    marginTopMm: num(r.marginTopMm, fallback.marginTopMm, 0, 25),
    marginBottomMm: num(r.marginBottomMm, fallback.marginBottomMm, 0, 25),
    marginSideMm: num(r.marginSideMm, fallback.marginSideMm, 0, 25),
    lineHeight: num(r.lineHeight, fallback.lineHeight, 1.15, 1.85),
    borderStyle: r.borderStyle === "none" || r.borderStyle === "solid" || r.borderStyle === "dashed" || r.borderStyle === "double" ? r.borderStyle : fallback.borderStyle,
    borderWidthPx: num(r.borderWidthPx, fallback.borderWidthPx, 0.5, 3),
    showPageFrame: bool(r.showPageFrame, fallback.showPageFrame),
    autoStatusWatermark: bool(r.autoStatusWatermark, fallback.autoStatusWatermark),
    watermarkEnabled: bool(r.watermarkEnabled, fallback.watermarkEnabled),
    watermarkText: optStr(r.watermarkText, fallback.watermarkText, 80),
    watermarkOpacity: num(r.watermarkOpacity, fallback.watermarkOpacity, 3, 25),
    primaryTitle: str(r.primaryTitle, fallback.primaryTitle, 120),
    primaryTitleSize: num(r.primaryTitleSize, fallback.primaryTitleSize, 16, 36),
    showLegalCompany: bool(r.showLegalCompany, fallback.showLegalCompany),
    legalCompanyText: optStr(r.legalCompanyText, fallback.legalCompanyText, 120),
    legalCompanySize: num(r.legalCompanySize, fallback.legalCompanySize, 9, 22),
    showSubtitle: bool(r.showSubtitle, fallback.showSubtitle),
    subtitleText: optStr(r.subtitleText, fallback.subtitleText, 140),
    showLogo: bool(r.showLogo, fallback.showLogo),
    logoSize: num(r.logoSize, fallback.logoSize, 28, 120),
    logoPosition:
      r.logoPosition === "center" || r.logoPosition === "top" || r.logoPosition === "right" || r.logoPosition === "left"
        ? r.logoPosition
        : fallback.logoPosition,
    logoGapPx: num(r.logoGapPx, fallback.logoGapPx, 2, 28),
    showBarcode: bool(r.showBarcode, fallback.showBarcode),
    barcodeHeightPx: num(r.barcodeHeightPx, fallback.barcodeHeightPx, 16, 60),
    showBarcodeText: bool(r.showBarcodeText, fallback.showBarcodeText),
    metaColumns: r.metaColumns === 1 || r.metaColumns === 2 ? r.metaColumns : fallback.metaColumns,
    metaFontSize: num(r.metaFontSize, fallback.metaFontSize, 8.5, 15),
    showCashier: bool(r.showCashier, fallback.showCashier),
    showShift: bool(r.showShift, fallback.showShift),
    showCustomerPhone: bool(r.showCustomerPhone, fallback.showCustomerPhone),
    showCustomerAddress: bool(r.showCustomerAddress, fallback.showCustomerAddress),
    metaLabels: {
      invoiceNo: metaLabelStr(rawMetaLabels.invoiceNo, fallback.metaLabels.invoiceNo, 30),
      date: metaLabelStr(rawMetaLabels.date, fallback.metaLabels.date, 30),
      cashier: metaLabelStr(rawMetaLabels.cashier, fallback.metaLabels.cashier, 30),
      shift: metaLabelStr(rawMetaLabels.shift, fallback.metaLabels.shift, 30),
      customer: metaLabelStr(rawMetaLabels.customer, fallback.metaLabels.customer, 30),
      phone: metaLabelStr(rawMetaLabels.phone, fallback.metaLabels.phone, 30),
      address: metaLabelStr(rawMetaLabels.address, fallback.metaLabels.address, 30),
    },
    showIndexCol: bool(r.showIndexCol, fallback.showIndexCol),
    showUnitCol: bool(r.showUnitCol, fallback.showUnitCol),
    showPriceCol: bool(r.showPriceCol, fallback.showPriceCol),
    showBarcodeCol: bool(r.showBarcodeCol, fallback.showBarcodeCol),
    showItemsSummaryRow: bool(r.showItemsSummaryRow, fallback.showItemsSummaryRow),
    tableHeaderBg: hex(r.tableHeaderBg, fallback.tableHeaderBg),
    tableHeaderText: hex(r.tableHeaderText, fallback.tableHeaderText),
    tableZebra: bool(r.tableZebra, fallback.tableZebra),
    tableHeaderFontSize: num(r.tableHeaderFontSize, fallback.tableHeaderFontSize, 9, 15),
    tableBodyFontSize: num(r.tableBodyFontSize, fallback.tableBodyFontSize, 9, 15),
    tableColLabels: {
      index: str(rawColLabels.index, fallback.tableColLabels.index, 12),
      name: str(rawColLabels.name, fallback.tableColLabels.name, 24),
      unit: str(rawColLabels.unit, fallback.tableColLabels.unit, 20),
      qty: str(rawColLabels.qty, fallback.tableColLabels.qty, 20),
      price: str(rawColLabels.price, fallback.tableColLabels.price, 20),
      barcode: str(rawColLabels.barcode, fallback.tableColLabels.barcode, 20),
      total: str(rawColLabels.total, fallback.tableColLabels.total, 20),
    },
    tableColWidths: {
      name: num(rawColWidths.name, fallback.tableColWidths.name, 20, 65),
      unit: num(rawColWidths.unit, fallback.tableColWidths.unit, 8, 25),
      qty: num(rawColWidths.qty, fallback.tableColWidths.qty, 7, 22),
      price: num(rawColWidths.price, fallback.tableColWidths.price, 10, 30),
      total: num(rawColWidths.total, fallback.tableColWidths.total, 12, 32),
    },
    tableColOrder: Array.isArray(r.tableColOrder)
      ? (() => {
          const valid = new Set<string>(DEFAULT_TABLE_COL_ORDER);
          const dedup: PrintTableColKey[] = [];
          for (const k of r.tableColOrder) {
            if (typeof k === "string" && valid.has(k) && !dedup.includes(k as PrintTableColKey)) {
              dedup.push(k as PrintTableColKey);
            }
          }
          for (const k of DEFAULT_TABLE_COL_ORDER) {
            if (!dedup.includes(k)) dedup.push(k);
          }
          return dedup;
        })()
      : [...fallback.tableColOrder],
    showSubtotalRow: bool(r.showSubtotalRow, fallback.showSubtotalRow),
    showDiscountRow: bool(r.showDiscountRow, fallback.showDiscountRow),
    showPaymentMethodRow: bool(r.showPaymentMethodRow, fallback.showPaymentMethodRow),
    showPaidRow: bool(r.showPaidRow, fallback.showPaidRow),
    showTafqeet: bool(r.showTafqeet, fallback.showTafqeet),
    totalsGrandFontSize: num(r.totalsGrandFontSize, fallback.totalsGrandFontSize, 13, 26),
    totalsBoxStyle: r.totalsBoxStyle === "filled" || r.totalsBoxStyle === "outlined" || r.totalsBoxStyle === "minimal" ? r.totalsBoxStyle : fallback.totalsBoxStyle,
    qrSizeMm: num(r.qrSizeMm, fallback.qrSizeMm, 12, 36),
    qrCaption: optStr(r.qrCaption, fallback.qrCaption, 140),
    signatureLabels: sigLabels.length >= 1 ? sigLabels : fallback.signatureLabels,
    showStampSlot: bool(r.showStampSlot, fallback.showStampSlot),
    showPhones: bool(r.showPhones, fallback.showPhones),
    customPhonesText: optStr(r.customPhonesText, fallback.customPhonesText, 120),
    showAddress: bool(r.showAddress, fallback.showAddress),
    customAddressText: optStr(r.customAddressText, fallback.customAddressText, 160),
    showSocialHandle: bool(r.showSocialHandle, fallback.showSocialHandle),
    socialHandle: optStr(r.socialHandle, fallback.socialHandle, 120),
    footerNote: optStr(r.footerNote, fallback.footerNote, 320),
    returnPolicyText: optStr(r.returnPolicyText, fallback.returnPolicyText, 320),
    footerFontSize: num(r.footerFontSize, fallback.footerFontSize, 8, 14),
    density: r.density === "compact" || r.density === "relaxed" || r.density === "normal" ? r.density : fallback.density,
    accentHex: hex(r.accentHex, fallback.accentHex),
    customCss: sanitizeCustomPrintCss(r.customCss),
    floatingElements: Array.isArray(r.floatingElements)
      ? r.floatingElements
          .filter((el): el is Record<string, unknown> => Boolean(el && typeof el === "object"))
          .slice(0, 20)
          .map((el, idx) => ({
            id: typeof el.id === "string" && el.id.trim() ? el.id.slice(0, 48) : `fl_${idx}`,
            type: VALID_FLOAT_TYPES.has(String(el.type)) ? (String(el.type) as PrintFloatingElementType) : "text",
            label: typeof el.label === "string" && el.label.trim() ? el.label.slice(0, 60) : "عنصر حر",
            xPct: num(el.xPct, 10, 0, 95),
            yPx: num(el.yPx, 40, 0, 1400),
            widthPx: num(el.widthPx, 120, 24, 600),
            heightPx: num(el.heightPx, 44, 20, 400),
            rotation: num(el.rotation, 0, -180, 180),
            opacity: num(el.opacity, 100, 5, 100),
            zIndex: num(el.zIndex, 10, 0, 30),
            locked: typeof el.locked === "boolean" ? el.locked : false,
            text: typeof el.text === "string" ? el.text.slice(0, 300) : undefined,
            imageDataUrl: sanitizeImageSrc(el.imageDataUrl),
            qrValue: typeof el.qrValue === "string" ? el.qrValue.slice(0, 220) : undefined,
            fontSize: num(el.fontSize, 13, 8, 42),
            fontWeight:
              el.fontWeight === "normal" || el.fontWeight === "medium" || el.fontWeight === "bold" || el.fontWeight === "extrabold"
                ? el.fontWeight
                : "bold",
            color: sanitizeColor(el.color) ?? "#0A6B53",
            bgColor: sanitizeColor(el.bgColor) ?? "transparent",
            borderColor: sanitizeColor(el.borderColor) ?? "#0A6B53",
            borderWidth: num(el.borderWidth, 0, 0, 4),
            borderRadius: num(el.borderRadius, 6, 0, 99),
          }))
      : [],
    blocks: normalizeLockedBlocks(blocks, fallback.blocks),
  };
}

function normalizeLockedBlocks(
  blocks: PrintCanvasBlock[],
  defaultBlocks: PrintCanvasBlock[],
): PrintCanvasBlock[] {
  const normalized = blocks.map((b) =>
    LOCKED_PRINT_BLOCKS.has(b.kind)
      ? { ...b, visible: true, condition: { type: "always" as const } }
      : b,
  );
  const presentKinds = new Set(normalized.map((b) => b.kind));
  for (let i = 0; i < defaultBlocks.length; i++) {
    const defBlk = defaultBlocks[i]!;
    if (!LOCKED_PRINT_BLOCKS.has(defBlk.kind) || presentKinds.has(defBlk.kind)) {
      continue;
    }
    const nextPresentKind = defaultBlocks
      .slice(i + 1)
      .find((x) => presentKinds.has(x.kind))?.kind;
    const insertAt = nextPresentKind
      ? normalized.findIndex((x) => x.kind === nextPresentKind)
      : -1;
    const restored: PrintCanvasBlock = {
      ...defBlk,
      visible: true,
      condition: { type: "always" },
    };
    if (insertAt >= 0) {
      normalized.splice(insertAt, 0, restored);
    } else {
      normalized.push(restored);
    }
    presentKinds.add(defBlk.kind);
  }
  return normalized;
}

/** يضمن وجود الكتل المحاسبية المحمية وعدم إخفائها أو حذفها حتى عبر استيراد JSON خارجي. */
export function enforcePrintDesignLocks(config: PrintDesignConfig): PrintDesignConfig {
  const def = defaultPrintDesignConfig();
  return {
    ...config,
    thermal80: { ...config.thermal80, blocks: normalizeLockedBlocks(config.thermal80.blocks, def.thermal80.blocks) },
    a4: { ...config.a4, blocks: normalizeLockedBlocks(config.a4.blocks, def.a4.blocks) },
    workOrder80: { ...config.workOrder80, blocks: normalizeLockedBlocks(config.workOrder80.blocks, def.workOrder80.blocks) },
    purchaseA4: { ...config.purchaseA4, blocks: normalizeLockedBlocks(config.purchaseA4.blocks, def.purchaseA4.blocks) },
    barcodeLabel: { ...config.barcodeLabel, blocks: normalizeLockedBlocks(config.barcodeLabel.blocks, def.barcodeLabel.blocks) },
    voucherA4: { ...config.voucherA4, blocks: normalizeLockedBlocks(config.voucherA4.blocks, def.voucherA4.blocks) },
    statementA4: { ...config.statementA4, blocks: normalizeLockedBlocks(config.statementA4.blocks, def.statementA4.blocks) },
    shiftClose80: { ...config.shiftClose80, blocks: normalizeLockedBlocks(config.shiftClose80.blocks, def.shiftClose80.blocks) },
    ...(config.savedTemplates
      ? {
          savedTemplates: config.savedTemplates.map((tpl) => ({
            ...tpl,
            thermal80: { ...tpl.thermal80, blocks: normalizeLockedBlocks(tpl.thermal80.blocks, def.thermal80.blocks) },
            a4: { ...tpl.a4, blocks: normalizeLockedBlocks(tpl.a4.blocks, def.a4.blocks) },
            ...(tpl.workOrder80 ? { workOrder80: { ...tpl.workOrder80, blocks: normalizeLockedBlocks(tpl.workOrder80.blocks, def.workOrder80.blocks) } } : {}),
            ...(tpl.purchaseA4 ? { purchaseA4: { ...tpl.purchaseA4, blocks: normalizeLockedBlocks(tpl.purchaseA4.blocks, def.purchaseA4.blocks) } } : {}),
            ...(tpl.barcodeLabel ? { barcodeLabel: { ...tpl.barcodeLabel, blocks: normalizeLockedBlocks(tpl.barcodeLabel.blocks, def.barcodeLabel.blocks) } } : {}),
            ...(tpl.voucherA4 ? { voucherA4: { ...tpl.voucherA4, blocks: normalizeLockedBlocks(tpl.voucherA4.blocks, def.voucherA4.blocks) } } : {}),
            ...(tpl.statementA4 ? { statementA4: { ...tpl.statementA4, blocks: normalizeLockedBlocks(tpl.statementA4.blocks, def.statementA4.blocks) } } : {}),
            ...(tpl.shiftClose80 ? { shiftClose80: { ...tpl.shiftClose80, blocks: normalizeLockedBlocks(tpl.shiftClose80.blocks, def.shiftClose80.blocks) } } : {}),
          })),
        }
      : {}),
  };
}

export function resolvePrintDesignConfig(raw?: unknown): PrintDesignConfig {
  const def = defaultPrintDesignConfig();
  if (!raw || typeof raw !== "object") return def;
  const r = raw as Record<string, unknown>;
  if (!r.thermal80 && !r.a4) return def;
  const savedRaw = Array.isArray(r.savedTemplates) ? r.savedTemplates : [];
  const savedTemplates: SavedPrintTemplate[] = savedRaw
    .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
    .slice(0, 12)
    .map((t, idx) => ({
      id: typeof t.id === "string" && t.id.trim() ? t.id.slice(0, 48) : `tpl_${idx}`,
      name: typeof t.name === "string" && t.name.trim() ? t.name.trim().slice(0, 60) : `قالب ${idx + 1}`,
      savedAt: typeof t.savedAt === "string" ? t.savedAt : new Date().toISOString(),
      thermal80: sanitizeSurface(t.thermal80, def.thermal80),
      a4: sanitizeSurface(t.a4, def.a4),
      ...(t.workOrder80 ? { workOrder80: sanitizeSurface(t.workOrder80, def.workOrder80) } : {}),
      ...(t.purchaseA4 ? { purchaseA4: sanitizeSurface(t.purchaseA4, def.purchaseA4) } : {}),
      ...(t.barcodeLabel ? { barcodeLabel: sanitizeSurface(t.barcodeLabel, def.barcodeLabel) } : {}),
      ...(t.voucherA4 ? { voucherA4: sanitizeSurface(t.voucherA4, def.voucherA4) } : {}),
      ...(t.statementA4 ? { statementA4: sanitizeSurface(t.statementA4, def.statementA4) } : {}),
      ...(t.shiftClose80 ? { shiftClose80: sanitizeSurface(t.shiftClose80, def.shiftClose80) } : {}),
    }));

  return enforcePrintDesignLocks({
    version: typeof r.version === "number" && r.version >= 1 ? Math.floor(r.version) : 1,
    updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : undefined,
    activeTemplateName:
      typeof r.activeTemplateName === "string" && r.activeTemplateName.trim()
        ? r.activeTemplateName.trim().slice(0, 60)
        : def.activeTemplateName,
    thermal80: sanitizeSurface(r.thermal80, def.thermal80),
    a4: sanitizeSurface(r.a4, def.a4),
    workOrder80: sanitizeSurface(r.workOrder80, def.workOrder80),
    purchaseA4: sanitizeSurface(r.purchaseA4, def.purchaseA4),
    barcodeLabel: sanitizeSurface(r.barcodeLabel, def.barcodeLabel),
    voucherA4: sanitizeSurface(r.voucherA4, def.voucherA4),
    statementA4: sanitizeSurface(r.statementA4, def.statementA4),
    shiftClose80: sanitizeSurface(r.shiftClose80, def.shiftClose80),
    savedTemplates,
  });
}
