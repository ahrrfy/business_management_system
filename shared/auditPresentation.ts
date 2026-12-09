/**
 * محرّك العرض والتعريب الموحّد لسجلّ التدقيق (`shared/auditPresentation.ts`).
 *
 * يحوّل الأفعال، الكيانات، مسارات النوافذ، وحمولات `oldValue`/`newValue` ونتائج الفشل
 * إلى عربية إدارية واضحة بنسبة 100% بلا أي تسرّب لمفاتيح برمجية أو JSON خام أو رموز UUID.
 */

import {
  AUDIT_DYNAMIC_SCREEN_PATTERNS,
  AUDIT_HUB_QUERY_SUBSCREENS,
  AUDIT_PREFIX_FALLBACK_AR,
  AUDIT_STATIC_SCREENS,
} from "./auditScreenData";
import {
  AUDIT_ACTION_AR,
  AUDIT_ENTITY_AR,
  AUDIT_ENUM_AR,
  AUDIT_FIELD_AR,
  AUDIT_HIDDEN_ENVELOPE_KEYS,
  AUDIT_PRIORITY_SUMMARY_FIELDS,
  AUDIT_SYSTEM_JOB_AR,
  AUDIT_TECHNICAL_KEYS,
  AUDIT_TOKEN_FALLBACK_AR,
} from "./auditTaxonomyData";

export type AuditOutcome = "SUCCESS" | "FAILURE" | "UNKNOWN";

export type AuditRefDomain =
  | "party"
  | "invoice"
  | "branch"
  | "consignment"
  | "customer"
  | "supplier"
  | "user"
  | "employee"
  | "product"
  | "variant"
  | "account"
  | "workOrder"
  | "purchaseOrder"
  | "purchaseReturn"
  | "quotation"
  | "receipt"
  | "shift"
  | "stocktake"
  | "transfer"
  | "production"
  | "asset"
  | "role"
  | "exchangeHouse"
  | "fulfillmentRequest"
  | "remittance"
  | "onlineOrder"
  | "reservation"
  | "gift"
  | "campaign";

export interface ResolvedAuditEntity {
  typeLabelAr: string;
  displayId: string | null;
  technicalId: string | null;
  fullLabelAr: string;
  defaultHref: string | null;
}

export interface AuditDiffRow {
  key: string;
  labelAr: string;
  beforeAr: string | null;
  afterAr: string | null;
  changed: boolean;
  isTechnical: boolean;
  priority: number;
}

export interface AuditChangeFormatOptions {
  action?: string | null;
  entityType?: string | null;
  outcome?: "SUCCESS" | "FAILURE" | string | null;
  operation?: unknown;
  resolvedRefs?: Readonly<Record<string, string>> | null;
  maxSummaryFields?: number;
}

/** يبني مفتاح مرجع قياسياً لحلّ الأسماء البشرية مثل `party:2` أو `invoice:52737`. */
export function auditRefKey(domain: AuditRefDomain | string, id: string | number): string {
  return `${domain}:${String(id).trim()}`;
}

export const refKey = auditRefKey;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_HASH_RE = /^[0-9a-f]{32,128}$/i;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const DATE_PERIOD_RE = /^\d{4}-\d{2}(?:-\d{2})?$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?Z?$/;
const NUMERIC_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const ALREADY_FAILED_PREFIX_RE = /^(?:محاولة\s|فشل\s|تعذّر\s|تعذر\s|رفض\s|دخول\s+مرفوض)/;

const PRIORITY_RANK = new Map<string, number>(
  AUDIT_PRIORITY_SUMMARY_FIELDS.map((field, index) => [field, index]),
);

const FK_FIELD_DOMAIN: Readonly<Record<string, AuditRefDomain>> = {
  partyId: "party",
  deliveryPartyId: "party",
  payeePartyId: "party",
  customerId: "customer",
  endCustomerId: "customer",
  supplierId: "supplier",
  consignorId: "supplier",
  payeeSupplierId: "supplier",
  branchId: "branch",
  fromBranchId: "branch",
  toBranchId: "branch",
  sourceBranchId: "branch",
  targetBranchId: "branch",
  scopeBranchId: "branch",
  userId: "user",
  targetUserId: "user",
  assignedTo: "user",
  assignedUserId: "user",
  approvedBy: "user",
  approverId: "user",
  decidedBy: "user",
  requestedBy: "user",
  createdBy: "user",
  updatedBy: "user",
  reviewedBy: "user",
  reviewerId: "user",
  releasedBy: "user",
  cancelledBy: "user",
  closedByUserId: "user",
  varianceReviewedByUserId: "user",
  fencedByUserId: "user",
  claimedByUserId: "user",
  preparedByUserId: "user",
  payeeUserId: "user",
  submittedByUserId: "user",
  submittedBy: "user",
  lastEditedBy: "user",
  priceApprovedBy: "user",
  actorUserId: "user",
  executedBy: "user",
  postedBy: "user",
  dispatchedBy: "user",
  receivedBy: "user",
  returnDeclaredBy: "user",
  resolvedBy: "user",
  completedBy: "user",
  bigChangeApprovedBy: "user",
  publishedBy: "user",
  writeoffRequestedBy: "user",
  writeoffApprovedBy: "user",
  barcodeVerifiedBy: "user",
  contentPreparedBy: "user",
  employeeId: "employee",
  custodianId: "employee",
  managerId: "employee",
  invoiceId: "invoice",
  leaderInvoiceId: "invoice",
  correctionOfInvoiceId: "invoice",
  correctedByInvoiceId: "invoice",
  fulfilledInvoiceId: "invoice",
  convertedInvoiceId: "invoice",
  printInvoiceId: "invoice",
  invoiceIds: "invoice",
  consignmentId: "consignment",
  leaderConsignmentId: "consignment",
  originalConsignmentId: "consignment",
  consignmentIds: "consignment",
  fulfillmentRequestId: "fulfillmentRequest",
  remittanceId: "remittance",
  productId: "product",
  parentProductId: "product",
  productIds: "product",
  variantId: "variant",
  baseVariantId: "variant",
  outputVariantId: "variant",
  variantIds: "variant",
  accountId: "account",
  debitAccountId: "account",
  creditAccountId: "account",
  cardAccountId: "account",
  workOrderId: "workOrder",
  linkedWorkOrderId: "workOrder",
  workOrderIds: "workOrder",
  purchaseOrderId: "purchaseOrder",
  purchaseReturnId: "purchaseReturn",
  quotationId: "quotation",
  receiptId: "receipt",
  depositReceiptId: "receipt",
  receiptInId: "receipt",
  receiptOutId: "receipt",
  cashRefundReceiptId: "receipt",
  voucherId: "receipt",
  shiftId: "shift",
  targetShiftId: "shift",
  shippingFundingShiftId: "shift",
  stocktakeId: "stocktake",
  sessionId_stocktake: "stocktake",
  transferId: "transfer",
  productionOrderId: "production",
  assetId: "asset",
  roleId: "role",
  customRoleId: "role",
  exchangeHouseId: "exchangeHouse",
  onlineOrderId: "onlineOrder",
  reservationId: "reservation",
  giftVoucherId: "gift",
  campaignId: "campaign",
};

const MONEY_FIELD_KEYS = new Set<string>([
  "total",
  "subtotal",
  "totalAmount",
  "netAmount",
  "amount",
  "paidAmount",
  "returnedTotal",
  "deferredAmount",
  "payoutAmount",
  "refundAmount",
  "refundedAmount",
  "cashRefundAmount",
  "creditOffsetAmount",
  "codAmount",
  "collectedAmount",
  "collectedTotal",
  "deliveryFee",
  "deliveryCost",
  "deliveryWaivedAmount",
  "shippingCost",
  "customsCost",
  "discountAmount",
  "invoiceDiscount",
  "couponDiscount",
  "pricingBenefitDiscount",
  "taxAmount",
  "feesTotal",
  "deductionsTotal",
  "netRemitted",
  "shortfallTotal",
  "courierCommissionAmount",
  "variance",
  "countedCash",
  "expectedCash",
  "openingBalance",
  "openingExpectedCash",
  "closingDrawerCash",
  "currentBalance",
  "reservedBalance",
  "creditLimit",
  "floatLimit",
  "defaultFee",
  "salary",
  "baseSalary",
  "wage.salary",
  "wage.baseSalary",
  "salePrice",
  "deposit",
  "costPrice",
  "costTotal",
  "materialsCost",
  "laborCost",
  "totalCost",
  "purchaseValue",
  "salvageValue",
  "disposalValue",
  "accumulatedDepreciation",
  "openingDepreciation",
  "estimatedValue",
  "downPayment",
  "iqdAmount",
  "balanceIqd",
  "balanceIqdAfter",
  "settledIqd",
  "commissionIqd",
  "expectedTotal",
  "externalCost",
  "payeePaidAmount",
  "counterSettledAmount",
  "treasuryReturn",
  "revenue",
  "cost",
  "profit",
]);

const USD_MONEY_FIELD_KEYS = new Set<string>([
  "usdTotal",
  "usdAmount",
  "paidUsd",
  "returnedUsd",
  "usdInvoiceDiscount",
  "balanceUsd",
  "balanceUsdAfter",
  "settledUsd",
  "currentBalanceUsd",
]);

/** يفكّ سلاسل رمزية أو camelCase/snake_case غير معرّفة إلى كلمات عربية من القاموس المساند دون تسريب لاتيني. */
function translateIdentifierTokensAr(raw: string, fallbackNoun: string): string {
  const split = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._:/-]+/g, " ")
    .trim();
  if (!split) return fallbackNoun;
  if (/^[^A-Za-z]+$/.test(split)) return split;

  const words = split.split(/\s+/).filter(Boolean);
  const translated: string[] = [];
  for (const w of words) {
    if (/^\d+$/.test(w)) {
      translated.push(w);
      continue;
    }
    const upper = w.toUpperCase();
    if (upper === "2FA" || upper === "PDF" || upper === "PIN" || upper === "FIFO" || upper === "API" || upper === "QR" || upper === "IP") {
      translated.push(upper);
      continue;
    }
    const lower = w.toLowerCase();
    const hit =
      AUDIT_TOKEN_FALLBACK_AR[w] ??
      AUDIT_TOKEN_FALLBACK_AR[lower] ??
      AUDIT_ENTITY_AR[w] ??
      AUDIT_ENTITY_AR[lower];
    if (hit && translated[translated.length - 1] !== hit) {
      translated.push(hit);
    }
  }
  return translated.length > 0 ? translated.join(" ") : fallbackNoun;
}

function translateUnknownActionAr(rawAction: string): string {
  const clean = rawAction.startsWith("rpc.") ? rawAction.slice(4) : rawAction;
  const parts = clean.split(".").filter(Boolean);
  if (parts.length === 0) return "عملية إضافية في النظام";

  const moduleKey = parts[0]!;
  const moduleAr =
    AUDIT_ENTITY_AR[moduleKey] ??
    AUDIT_TOKEN_FALLBACK_AR[moduleKey] ??
    AUDIT_TOKEN_FALLBACK_AR[moduleKey.toLowerCase()] ??
    null;

  if (parts.length === 1) {
    return translateIdentifierTokensAr(moduleKey, "عملية في النظام");
  }

  const tailTokens = parts.slice(1).join(" ");
  const tailAr = translateIdentifierTokensAr(tailTokens, "إجراء تشغيلي");
  if (!moduleAr || tailAr.includes(moduleAr)) return tailAr;
  return `${tailAr} — ${moduleAr}`;
}

/**
 * 1. ترجمة كود الفعل (`ماذا فعل`) إلى عربية إدارية واضحة بنسبة 100%، مع بادئة المحاولة الفاشلة الذكية.
 */
export function resolveAuditActionAr(
  action: string,
  outcome?: "SUCCESS" | "FAILURE" | string | null,
  _newValue?: unknown,
): string {
  const trimmed = (action ?? "").trim();
  let label: string;

  if (!trimmed) {
    label = "عملية غير مسمّاة";
  } else if (AUDIT_ACTION_AR[trimmed]) {
    label = AUDIT_ACTION_AR[trimmed]!;
  } else if (trimmed.startsWith("rpc.") && AUDIT_ACTION_AR[trimmed.slice(4)]) {
    label = AUDIT_ACTION_AR[trimmed.slice(4)]!;
  } else if (trimmed.startsWith("system.job.")) {
    const slug = trimmed.slice("system.job.".length);
    const jobAr =
      AUDIT_SYSTEM_JOB_AR[slug] ?? translateIdentifierTokensAr(slug, "معالجة دورية");
    label = `تشغيل تلقائي — ${jobAr}`;
  } else {
    label = translateUnknownActionAr(trimmed);
  }

  if (outcome === "FAILURE" && !ALREADY_FAILED_PREFIX_RE.test(label)) {
    return `محاولة فاشلة — ${label}`;
  }
  return label;
}

/**
 * 2. تصنيف القسم الإداري للعملية (للفلاتر، الشارات، وبطاقة التحقيق).
 */
export function resolveAuditCategoryAr(
  action: string,
  entityType?: string | null,
): string {
  const raw = (action ?? "").trim();
  const clean = raw.startsWith("rpc.") ? raw.slice(4) : raw;
  const prefix = clean.split(".")[0] ?? "";
  const et = (entityType ?? "").trim();

  if (raw.startsWith("system.job.") || et === "systemJob") {
    return "المهام الآلية للنظام";
  }
  if (
    ["auth", "user", "users", "role", "roles"].includes(prefix) ||
    ["auth", "user", "users", "role", "roles", "userSession", "pos_manager_verification"].includes(et) ||
    clean.startsWith("kiosk.deviceLogin") ||
    clean.startsWith("stocktake.portalAuth")
  ) {
    return "الأمن والهوية والصلاحيات";
  }
  if (
    ["reception", "workOrder", "workOrders", "production", "printPos", "printPricing"].includes(prefix) ||
    ["reception", "receptionCheckout", "receptionDraft", "workOrder", "workOrders", "production", "productionOrder", "productionRecipe", "printPos", "printPricing"].includes(et)
  ) {
    return "الاستقبال وأوامر الشغل";
  }
  if (
    ["delivery", "deliveryLegacyRepair", "fulfillment", "courier"].includes(prefix) ||
    ["delivery", "deliveryShipment", "deliveryConsignment", "deliveryRemittance", "deliveryParty", "fulfillmentRequest", "fulfillmentCharge", "aftercare", "aftercareSettlement", "courier"].includes(et) ||
    clean === "DELIVERY_OPENING_DUPLICATE_EXCLUDED" ||
    clean === "HISTORICAL_DELIVERY_RETURN_REPAIR"
  ) {
    return "التجهيز والتوصيل";
  }
  if (
    ["sale", "sales", "salesControl", "return", "returns", "quotation", "quotations", "invoice", "invoicePrinting", "offline", "reservation", "reservations", "installment", "installments", "creditApproval"].includes(prefix) ||
    ["invoice", "invoices", "sale", "sales", "salesControl", "return", "returns", "returnRequest", "quotation", "quotations", "offline", "reservation", "reservations", "installmentPlan", "installments", "creditApproval"].includes(et)
  ) {
    return "المبيعات ونقطة البيع";
  }
  if (
    ["voucher", "vouchers", "voucherCategory", "voucherCategories", "treasury", "expense", "expenses", "expenseCategory", "shift", "shifts", "cashTransfer", "cashTransfers", "cardAccount", "exchange", "accounts", "manualJournal", "doubleEntry", "period", "periodLock", "yearEnd", "statutory", "statutoryAccounting", "zakatSadaqah", "arReminder", "arReminders", "asset", "assets"].includes(prefix) ||
    ["receipt", "voucher", "vouchers", "treasury", "expense", "expenses", "shift", "shifts", "cashTransfer", "cardAccount", "exchange", "exchangeHouse", "exchangeTransaction", "accounting", "accountingEntry", "journalEntry", "journalEntries", "accounts", "financialPeriod", "periodLock", "yearEnd", "zakatSadaqah", "fixedAsset", "assets"].includes(et)
  ) {
    return "الخزينة والسندات والمحاسبة";
  }
  if (
    ["purchase", "purchases", "purchaseReturn", "purchaseReturnGovernance", "purchaseCharges", "purchaseIntegrity", "goodsReceipts", "goodsReceiptReversal", "supplier", "suppliers", "supplierInvoice", "supplierInvoiceApproval", "supplierPayments", "apReminder", "apReminders", "consignment", "consignments"].includes(prefix) ||
    ["purchase", "purchases", "purchaseOrder", "purchaseOrders", "purchaseReturn", "supplier", "suppliers", "supplierInvoice", "supplierPayment", "supplierBookSettlement", "consignmentNote", "consignments", "goodsReceipt"].includes(et) ||
    clean === "REMEDIATION_POST_SUPPLIER_INVOICE"
  ) {
    return "المشتريات والموردون";
  }
  if (
    ["inventory", "stocktake", "stocktakes", "count", "priceWave", "priceWaves"].includes(prefix) ||
    ["inventory", "stock", "stocktake", "stocktakes", "count", "transfer", "priceWave", "priceWaves"].includes(et)
  ) {
    return "المخزون والجرد";
  }
  if (
    ["product", "productUnit", "category", "catalog", "catalogAnomaly", "catalogAnomalies", "bundle", "bundles", "productRelatedProducts", "productContent", "productStudio", "imageStudio", "shelfAnalytics"].includes(prefix) ||
    ["product", "productVariant", "variant", "productUnit", "category", "catalog", "bundle", "bundles", "productContentDraft", "productStudio", "productImageJob", "productStudioCampaign", "imageStudio", "shelfAnalytics"].includes(et)
  ) {
    return "المنتجات والاستوديو";
  }
  if (
    prefix === "digitalCards" ||
    et.startsWith("digital")
  ) {
    return "البطاقات والخدمات الرقمية";
  }
  if (
    ["employee", "employees", "employeeContract", "employeeCustody", "employeeAdvance", "employeeLoan", "hr", "hrDevice", "hrDevices", "hrEnterprise", "hrRemediation", "attendance", "leave", "leaves", "payroll", "promotions", "termination", "recruitment", "commissions"].includes(prefix) ||
    ["employee", "employees", "payroll", "payrollRun", "payrollItem", "attendance", "leaveRequest", "leaves", "hrDevices", "hrFingerprintDevice", "hrEnterprise", "commissions", "commissionPlan", "commissionRun", "recruitment", "jobApplicant", "employeeAdvance", "employeeTermination"].includes(et)
  ) {
    return "الموارد البشرية والرواتب";
  }
  if (
    ["customer", "customers", "customerNote", "customerNotes", "contactPerson", "contacts", "crm", "promotion", "salesPromotions", "salesPipeline", "gift", "gifts", "store", "storeAdmin", "storefront", "conversation", "conversations", "broadcast", "broadcasts", "whatsapp", "external", "document", "documentDelivery"].includes(prefix) ||
    ["customer", "customers", "customerNote", "crm", "crmCampaign", "coupon", "couponProgram", "storefront", "storeAdmin", "onlineOrder", "storeBanner", "storeCategory", "gifts", "giftVoucher", "waBroadcast", "conversation"].includes(et)
  ) {
    return "العملاء والتسويق والمتجر";
  }
  return "الإدارة وإعدادات النظام";
}

function defaultEntityHref(entityType: string, numericId: string): string | null {
  switch (entityType) {
    case "invoice":
    case "invoices":
    case "sale":
    case "sales":
    case "invoicePrinting":
      return `/invoices/${numericId}`;
    case "workOrder":
    case "workOrders":
      return `/work-orders/${numericId}`;
    case "purchaseOrder":
    case "purchase":
    case "purchases":
    case "purchaseOrders":
      return `/purchases/${numericId}`;
    case "purchaseReturn":
      return `/purchase-returns/${numericId}`;
    case "quotation":
    case "quotations":
      return `/quotations/${numericId}`;
    case "product":
    case "catalog":
    case "bundle":
      return `/products/${numericId}/edit`;
    case "stocktake":
    case "stocktakes":
      return `/stocktakes/${numericId}`;
    case "production":
    case "productionOrder":
      return `/production/${numericId}`;
    case "fixedAsset":
    case "assets":
      return `/assets/${numericId}`;
    case "employee":
    case "employees":
      return `/hr/employees/${numericId}`;
    case "customer":
    case "customers":
      return `/crm?tab=statement&id=${numericId}`;
    case "supplier":
    case "suppliers":
      return `/suppliers?tab=statement&id=${numericId}`;
    case "user":
    case "users":
      return `/users/${numericId}/edit`;
    case "role":
    case "roles":
      return `/roles/${numericId}/edit`;
    case "receipt":
    case "voucher":
    case "vouchers":
      return `/treasury?tab=vouchers&voucherId=${numericId}`;
    case "expense":
    case "expenses":
      return `/treasury?tab=expenses&expenseId=${numericId}`;
    case "deliveryShipment":
    case "deliveryConsignment":
    case "delivery":
      return `/delivery?consignmentId=${numericId}`;
    case "deliveryRemittance":
      return `/delivery?remittanceId=${numericId}`;
    case "deliveryParty":
      return `/delivery?tab=parties&partyId=${numericId}`;
    case "fulfillmentRequest":
      return `/reception/handover?requestId=${numericId}`;
    default:
      return null;
  }
}

function entityRefDomain(entityType: string): AuditRefDomain | null {
  switch (entityType) {
    case "invoice":
    case "invoices":
    case "sale":
    case "sales":
    case "invoicePrinting":
      return "invoice";
    case "deliveryShipment":
    case "deliveryConsignment":
    case "delivery":
      return "consignment";
    case "deliveryRemittance":
      return "remittance";
    case "deliveryParty":
      return "party";
    case "fulfillmentRequest":
      return "fulfillmentRequest";
    case "workOrder":
    case "workOrders":
      return "workOrder";
    case "purchaseOrder":
    case "purchase":
    case "purchases":
    case "purchaseOrders":
      return "purchaseOrder";
    case "purchaseReturn":
      return "purchaseReturn";
    case "quotation":
    case "quotations":
      return "quotation";
    case "receipt":
    case "voucher":
    case "vouchers":
      return "receipt";
    case "customer":
    case "customers":
      return "customer";
    case "supplier":
    case "suppliers":
      return "supplier";
    case "product":
    case "catalog":
    case "bundle":
      return "product";
    case "productVariant":
    case "variant":
      return "variant";
    case "employee":
    case "employees":
      return "employee";
    case "user":
    case "users":
      return "user";
    case "role":
    case "roles":
      return "role";
    case "branch":
    case "branches":
      return "branch";
    case "accounts":
      return "account";
    case "stocktake":
    case "stocktakes":
      return "stocktake";
    case "transfer":
      return "transfer";
    case "production":
    case "productionOrder":
      return "production";
    case "fixedAsset":
    case "assets":
      return "asset";
    case "onlineOrder":
      return "onlineOrder";
    case "reservation":
    case "reservations":
      return "reservation";
    case "giftVoucher":
    case "gifts":
      return "gift";
    default:
      return null;
  }
}

function isMeaninglessOrOpaqueEntityId(rawId: string): boolean {
  if (!rawId) return true;
  const lower = rawId.toLowerCase();
  if (lower === "0" || lower === "-1" || lower === "null" || lower === "undefined" || lower === "bulk") {
    return true;
  }
  if (UUID_RE.test(rawId) || HEX_HASH_RE.test(rawId)) return true;
  if (/^(?:BSA|HSA):/i.test(rawId)) return true;
  // رموز أجهزة أو مفاتيح تقنية لاتينية أو أسماء ملفات نسخ احتياطية
  if (rawId.length >= 20 && /[A-Za-z]/.test(rawId)) return true;
  if (/^[A-Z0-9_]{4,}$/.test(rawId) && /[A-Z]/.test(rawId) && !/^(?:INV|PO|WO|CN|QT|RC|RV|PV|ST|TR|PR|FR|GF|CSN)-/i.test(rawId)) {
    return true;
  }
  if (/[a-z]{3,}/i.test(rawId) && !/^(?:INV|PO|WO|CN|QT|RC|RV|PV|ST|TR|PR|FR|GF|CSN)-/i.test(rawId)) {
    return true;
  }
  return false;
}

/**
 * 3. ترجمة نوع الكيان (`على ماذا`) ومعرّفه، مع إخفاء المعرّفات التقنية المبهمة (`web_push_outbox`, `UUID`, `0`, `bulk`).
 */
export function resolveAuditEntityAr(
  entityType: string | null | undefined,
  entityId?: string | number | null,
  action?: string,
  resolvedRefs?: Readonly<Record<string, string>> | null,
): ResolvedAuditEntity {
  const et = (entityType ?? "").trim();
  const act = (action ?? "").trim();
  const rawId = entityId == null ? "" : String(entityId).trim();
  const technicalId = rawId || null;

  if (!et && !act.startsWith("system.job.")) {
    return {
      typeLabelAr: "هدف غير محدد",
      displayId: null,
      technicalId,
      fullLabelAr: "هدف غير محدد",
      defaultHref: null,
    };
  }

  // المهام الآلية للنظام: دمج اسم المهمة بالعربية وإسقاط `#web_push_outbox` كلياً من العرض.
  if (et === "systemJob" || act.startsWith("system.job.")) {
    const slug = rawId || (act.startsWith("system.job.") ? act.slice("system.job.".length) : "");
    const jobAr = slug
      ? (AUDIT_SYSTEM_JOB_AR[slug] ?? translateIdentifierTokensAr(slug, "معالجة دورية"))
      : null;
    const typeLabelAr = jobAr
      ? `مهمّة نظام تلقائية — ${jobAr}`
      : "مهمّة نظام تلقائية";
    return {
      typeLabelAr,
      displayId: null,
      technicalId,
      fullLabelAr: typeLabelAr,
      defaultHref: null,
    };
  }

  // تخصيص سياقي لكيان التوصيل العام عند معرفة الفعل الدقيق
  let typeLabelAr: string;
  if (et === "delivery" && act) {
    if (/party/i.test(act)) typeLabelAr = "جهة توصيل (شركة/مندوب)";
    else if (/remit|statement|settle/i.test(act)) typeLabelAr = "كشف توريد تحصيلات توصيل";
    else if (/zone/i.test(act)) typeLabelAr = "منطقة توصيل";
    else if (/pricing/i.test(act)) typeLabelAr = "قاعدة تسعير توصيل";
    else if (/commission/i.test(act)) typeLabelAr = "قاعدة عمولة توصيل";
    else typeLabelAr = AUDIT_ENTITY_AR[et] ?? "التوصيل والشحن";
  } else {
    typeLabelAr =
      AUDIT_ENTITY_AR[et] ?? translateIdentifierTokensAr(et, "سجل في النظام");
  }

  const isPositiveInt = POSITIVE_INT_RE.test(rawId);
  const isDeliveryNonConsignment =
    et === "delivery" && Boolean(act && /(?:party|remit|statement|settle|zone|pricing|commission)/i.test(act));
  const defaultHref = isPositiveInt && !isDeliveryNonConsignment ? defaultEntityHref(et, rawId) : null;

  // البحث عن مرجع بشري محلول (مثل رقم الفاتورة أو اسم العميل/المورّد)
  const domain = isDeliveryNonConsignment ? null : entityRefDomain(et);
  const resolvedHuman =
    rawId && resolvedRefs
      ? (domain ? resolvedRefs[auditRefKey(domain, rawId)] : undefined) ??
        resolvedRefs[`${et}:${rawId}`]
      : undefined;

  if (resolvedHuman?.trim()) {
    const cleanRef = resolvedHuman.trim();
    return {
      typeLabelAr,
      displayId: cleanRef,
      technicalId,
      fullLabelAr: `${typeLabelAr} (${cleanRef})`,
      defaultHref,
    };
  }

  if (isMeaninglessOrOpaqueEntityId(rawId)) {
    return {
      typeLabelAr,
      displayId: null,
      technicalId,
      fullLabelAr: typeLabelAr,
      defaultHref: null,
    };
  }

  const displayId = rawId;
  const fullLabelAr = DATE_PERIOD_RE.test(displayId)
    ? `${typeLabelAr} (${displayId})`
    : `${typeLabelAr} #${displayId}`;

  return {
    typeLabelAr,
    displayId,
    technicalId,
    fullLabelAr,
    defaultHref,
  };
}

/**
 * 4. ترجمة مسار النافذة (`النافذة المبلّغ عنها`) بنسبة 100% إلى اسم شاشة عربي إداري.
 */
export function resolveScreenPathAr(
  screenPath: string | null | undefined,
  actorSource?: string | null,
  action?: string,
): string {
  const raw = (screenPath ?? "").trim();
  if (!raw) {
    if (actorSource === "system" || (action ?? "").trim().startsWith("system.job.")) {
      return "مهمّة خلفية تلقائية";
    }
    if (actorSource === "device") {
      return "جهاز خارجي مباشر";
    }
    return "غير موثّقة";
  }

  const [pathAndQuery] = raw.split("#", 1);
  const qIndex = (pathAndQuery ?? "").indexOf("?");
  const rawPathname = qIndex >= 0 ? pathAndQuery!.slice(0, qIndex) : (pathAndQuery ?? "");
  const rawQuery = qIndex >= 0 ? pathAndQuery!.slice(qIndex + 1) : "";

  let pathname = rawPathname.trim().replace(/\/{2,}/g, "/");
  if (!pathname.startsWith("/")) pathname = `/${pathname}`;
  if (pathname.length > 1 && pathname.endsWith("/")) {
    pathname = pathname.replace(/\/+$/, "");
  }

  // 1. فحص معاملات التبويبات والأوضاع الهيكلية (?mode= / ?tab= / ?wing=)
  if (rawQuery) {
    const hubSpec = AUDIT_HUB_QUERY_SUBSCREENS[pathname];
    if (hubSpec) {
      try {
        const params = new URLSearchParams(rawQuery);
        const primaryVal = params.get(hubSpec.param)?.trim();
        if (primaryVal && hubSpec.values[primaryVal]) {
          return hubSpec.values[primaryVal]!;
        }
        const wingVal = params.get("wing")?.trim();
        if (wingVal && hubSpec.wings?.[wingVal]) {
          return hubSpec.wings[wingVal]!;
        }
      } catch {
        // تجاهل استعلام غير قياسي ومتابعة مطابقة المسار الأساسي
      }
    }
  }

  // 2. مطابقة المسارات الثابتة (189 مساراً)
  const staticHit = AUDIT_STATIC_SCREENS[pathname];
  if (staticHit) return staticHit;

  // 3. مطابقة المسارات الديناميكية المرتّبة (35 نمطاً)
  for (const spec of AUDIT_DYNAMIC_SCREEN_PATTERNS) {
    const m = spec.regex.exec(pathname);
    if (m) {
      let param1 = m[1] ?? "";
      try {
        param1 = decodeURIComponent(param1).trim();
      } catch {
        param1 = param1.trim();
      }
      if (
        param1 &&
        (POSITIVE_INT_RE.test(param1) ||
          (param1.length <= 16 && !UUID_RE.test(param1) && !HEX_HASH_RE.test(param1) && !/[a-z]{4,}/i.test(param1)))
      ) {
        return spec.templateAr.replace("$1", param1);
      }
      return spec.baseLabelAr;
    }
  }

  // 4. احتياط البادئة الأولى للمسار لمنع تسريب أي رابط إنجليزي خام
  const firstSegment = pathname.split("/").filter(Boolean)[0] ?? "";
  const prefixHit =
    AUDIT_PREFIX_FALLBACK_AR[firstSegment] ??
    AUDIT_PREFIX_FALLBACK_AR[firstSegment.toLowerCase()];
  if (prefixHit) return `نافذة ${prefixHit}`;

  const translatedSeg = translateIdentifierTokensAr(firstSegment, "");
  return translatedSeg ? `نافذة ${translatedSeg}` : "نافذة النظام";
}

/** يفكّ نصوص JSON المزدوجة التشفير بأمان (حتى مستويين). */
export function unwrapAuditJson(value: unknown): unknown {
  let current = value;
  for (let depth = 0; depth < 2; depth++) {
    if (typeof current !== "string") break;
    const trimmed = current.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) break;
    try {
      current = JSON.parse(trimmed);
    } catch {
      break;
    }
  }
  return current;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isTechnicalField(key: string, value: unknown): boolean {
  const leaf = key.includes(".") ? key.split(".").at(-1)! : key;
  if (AUDIT_TECHNICAL_KEYS.has(key) || AUDIT_TECHNICAL_KEYS.has(leaf)) return true;
  if (/(?:Hash|Sha256|SHA|Fingerprint|IdempotencyKey|LeaseToken)$/i.test(leaf)) return true;
  if (typeof value === "string") {
    const t = value.trim();
    if (UUID_RE.test(t) || HEX_HASH_RE.test(t)) return true;
  }
  return false;
}

function isEmptyAuditValue(v: unknown): boolean {
  if (v === null || v === undefined || v === "") return true;
  if (Array.isArray(v)) return v.length === 0;
  if (isPlainRecord(v)) return Object.keys(v).length === 0;
  return false;
}

export function resolveAuditFieldLabelAr(key: string): string {
  if (AUDIT_FIELD_AR[key]) return AUDIT_FIELD_AR[key]!;
  if (key.includes(".")) {
    const parts = key.split(".");
    const leaf = parts.at(-1)!;
    const parent = parts[0]!;
    const leafAr = AUDIT_FIELD_AR[leaf] ?? translateIdentifierTokensAr(leaf, "حقل");
    const parentAr = AUDIT_FIELD_AR[parent];
    if (parentAr && !leafAr.includes(parentAr)) return `${leafAr} (${parentAr})`;
    return leafAr;
  }
  return translateIdentifierTokensAr(key, "حقل إضافي");
}

function detectCurrencySuffix(
  key: string,
  siblingContext: Record<string, unknown> | null,
): string {
  const leaf = key.includes(".") ? key.split(".").at(-1)! : key;
  if (USD_MONEY_FIELD_KEYS.has(key) || USD_MONEY_FIELD_KEYS.has(leaf)) return " $";
  const rawCurr =
    siblingContext?.currency ??
    siblingContext?.poCurrency ??
    siblingContext?.agreedCurrency ??
    siblingContext?.faceCurrency ??
    siblingContext?.exchangeTxnCurrency;
  if (typeof rawCurr === "string" && rawCurr.trim().toUpperCase() === "USD") {
    return " $";
  }
  return " د.ع";
}

function formatMoneyNumber(n: number, suffix: string): string {
  const formatted = n.toLocaleString("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
  return `${formatted}${suffix}`;
}

function lookupFkRef(
  key: string,
  idVal: string | number,
  resolvedRefs?: Readonly<Record<string, string>> | null,
  siblingContext?: Record<string, unknown> | null,
): string | null {
  const idStr = String(idVal).trim();
  if (!idStr || idStr === "0") return null;
  const leaf = key.includes(".") ? key.split(".").at(-1)! : key;
  let domain: AuditRefDomain | undefined = FK_FIELD_DOMAIN[key] ?? FK_FIELD_DOMAIN[leaf];

  // partyId في السندات يتبع voucherPartyType (CUSTOMER / SUPPLIER / EMPLOYEE)
  if (leaf === "partyId" && siblingContext?.voucherPartyType) {
    const pt = String(siblingContext.voucherPartyType).toUpperCase();
    if (pt === "CUSTOMER") domain = "customer";
    else if (pt === "SUPPLIER") domain = "supplier";
    else if (pt === "EMPLOYEE") domain = "employee";
  }

  if (resolvedRefs) {
    if (domain && resolvedRefs[auditRefKey(domain, idStr)]) {
      return resolvedRefs[auditRefKey(domain, idStr)]!;
    }
    if (resolvedRefs[`${leaf}:${idStr}`]) {
      return resolvedRefs[`${leaf}:${idStr}`]!;
    }
  }
  if (domain && POSITIVE_INT_RE.test(idStr)) {
    return `#${idStr}`;
  }
  return null;
}

function summarizeObjectItemAr(
  item: Record<string, unknown>,
  resolvedRefs?: Readonly<Record<string, string>> | null,
): string {
  // معالجة عناصر المصادر الشائعة مثل sources: [{ invoiceId: 52737 }] أو [{ workOrderId: 12 }]
  if (item.invoiceId != null && Object.keys(item).length <= 3) {
    const ref = lookupFkRef("invoiceId", item.invoiceId as string | number, resolvedRefs, item);
    return ref && !ref.startsWith("#") ? `فاتورة ${ref}` : `فاتورة #${String(item.invoiceId)}`;
  }
  if (item.workOrderId != null && Object.keys(item).length <= 3) {
    const ref = lookupFkRef("workOrderId", item.workOrderId as string | number, resolvedRefs, item);
    return ref && !ref.startsWith("#") ? `أمر شغل ${ref}` : `أمر شغل #${String(item.workOrderId)}`;
  }
  if (item.onlineOrderId != null && Object.keys(item).length <= 3) {
    const ref = lookupFkRef("onlineOrderId", item.onlineOrderId as string | number, resolvedRefs, item);
    return ref && !ref.startsWith("#") ? `طلب متجر ${ref}` : `طلب متجر #${String(item.onlineOrderId)}`;
  }
  const titleCandidate =
    item.invoiceNumber ??
    item.voucherNumber ??
    item.poNumber ??
    item.orderNumber ??
    item.name ??
    item.productName ??
    item.variantName ??
    item.sku ??
    item.label ??
    item.title;
  if (typeof titleCandidate === "string" && titleCandidate.trim()) {
    const qty = item.quantity ?? item.qty ?? item.countedQty;
    if (typeof qty === "number" || (typeof qty === "string" && NUMERIC_DECIMAL_RE.test(qty))) {
      return `${titleCandidate.trim()} (×${qty})`;
    }
    return titleCandidate.trim();
  }
  if (item.productId != null) {
    const pRef = lookupFkRef("productId", item.productId as string | number, resolvedRefs, item);
    if (pRef) return pRef.startsWith("#") ? `منتج ${pRef}` : pRef;
  }
  if (item.amount != null && NUMERIC_DECIMAL_RE.test(String(item.amount))) {
    const method = typeof item.paymentMethod === "string" ? (AUDIT_ENUM_AR[item.paymentMethod] ?? "") : "";
    const amt = formatMoneyNumber(Number(item.amount), detectCurrencySuffix("amount", item));
    return method ? `${method}: ${amt}` : amt;
  }
  return "";
}

function formatAuditValueAr(
  key: string,
  rawVal: unknown,
  siblingContext: Record<string, unknown> | null,
  resolvedRefs?: Readonly<Record<string, string>> | null,
): string | null {
  const val = unwrapAuditJson(rawVal);
  if (val === null || val === undefined || val === "") return null;

  const leaf = key.includes(".") ? key.split(".").at(-1)! : key;

  if (typeof val === "boolean") {
    return val ? "نعم" : "لا";
  }

  if (typeof val === "number" || (typeof val === "string" && NUMERIC_DECIMAL_RE.test(val.trim()))) {
    const strVal = String(val).trim();
    // فحص المفاتيح الأجنبية الرقمية أولاً
    if (FK_FIELD_DOMAIN[key] ?? FK_FIELD_DOMAIN[leaf]) {
      const fk = lookupFkRef(key, strVal, resolvedRefs, siblingContext);
      if (fk) return fk;
    }
    const num = Number(strVal);
    if (Number.isFinite(num)) {
      if (
        MONEY_FIELD_KEYS.has(key) ||
        MONEY_FIELD_KEYS.has(leaf) ||
        USD_MONEY_FIELD_KEYS.has(key) ||
        USD_MONEY_FIELD_KEYS.has(leaf)
      ) {
        return formatMoneyNumber(num, detectCurrencySuffix(key, siblingContext));
      }
      // أرقام المستندات والأكواد والهواتف والباركود تبقى نصاً دون فواصل آلاف (مثلاً رقم الفاتورة 124269 لا 124,269)
      if (
        !strVal.includes(".") &&
        (/(?:Number|No|Code|Phone|Mobile|Whatsapp|Barcode|Sku|Serial|Ref|Year|Port|Pin|Otp)$/i.test(leaf) ||
          (typeof val === "string" && (strVal.startsWith("0") || strVal.length >= 10)))
      ) {
        return strVal;
      }
      return num.toLocaleString("en-US", { maximumFractionDigits: 3 });
    }
  }

  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (AUDIT_ENUM_AR[trimmed]) return AUDIT_ENUM_AR[trimmed]!;
    if (AUDIT_ENUM_AR[trimmed.toUpperCase()] && /^[A-Z0-9_[\]-]+$/i.test(trimmed)) {
      return AUDIT_ENUM_AR[trimmed.toUpperCase()]!;
    }
    const isoMatch = ISO_DATETIME_RE.exec(trimmed);
    if (isoMatch) {
      return `${trimmed.slice(0, 10)} ${isoMatch[1]}`;
    }
    // مسار شاشة داخل الحمولة
    if (trimmed.startsWith("/") && !trimmed.includes(" ") && trimmed.length <= 120) {
      return resolveScreenPathAr(trimmed);
    }
    // شارة صورة محجوبة من redactAuditValue
    if (trimmed.startsWith("<صورة ")) {
      return trimmed.replace(/^<|>$/g, "");
    }
    return trimmed;
  }

  if (Array.isArray(val)) {
    if (val.length === 0) return null;
    // مصفوفة معرّفات مفاتيح أجنبية مثل invoiceIds: [52737] أو consignmentIds: [3097]
    if ((FK_FIELD_DOMAIN[key] ?? FK_FIELD_DOMAIN[leaf]) && val.every((x) => typeof x === "number" || typeof x === "string")) {
      const mapped = val
        .slice(0, 4)
        .map((x) => lookupFkRef(key, x as string | number, resolvedRefs, siblingContext) ?? `#${String(x)}`)
        .filter(Boolean);
      const rest = val.length > 4 ? ` (+${val.length - 4} أخرى)` : "";
      return `${mapped.join("، ")}${rest}`;
    }
    // مصفوفة قيم نصية/رمزية بسيطة
    if (val.every((x) => typeof x === "string" || typeof x === "number")) {
      const mapped = val
        .slice(0, 4)
        .map((x) => {
          const s = String(x).trim();
          return AUDIT_ENUM_AR[s] ?? s;
        })
        .filter(Boolean);
      const rest = val.length > 4 ? ` (+${val.length - 4})` : "";
      return `${mapped.join("، ")}${rest}`;
    }
    // مصفوفة كائنات (مثل sources, items, lines, variants, payments)
    const previews: string[] = [];
    for (const item of val.slice(0, 3)) {
      if (isPlainRecord(item)) {
        const summary = summarizeObjectItemAr(item, resolvedRefs);
        if (summary) previews.push(summary);
      }
    }
    if (previews.length > 0 && previews.length === Math.min(val.length, 3)) {
      const rest = val.length > 3 ? ` (+${val.length - 3} أخرى)` : "";
      return `${previews.join("، ")}${rest}`;
    }
    return `${val.length.toLocaleString("en-US")} عناصر`;
  }

  if (isPlainRecord(val)) {
    if (val._truncated === true) {
      const bytes = typeof val._originalBytes === "number" ? val._originalBytes.toLocaleString("en-US") : "";
      return bytes ? `حمولة كبيرة مختصرة (${bytes} بايت)` : "حمولة كبيرة مختصرة";
    }
    const singlePreview = summarizeObjectItemAr(val, resolvedRefs);
    if (singlePreview) return singlePreview;
    const subParts: string[] = [];
    for (const [subK, subV] of Object.entries(val)) {
      if (subK.startsWith("_") || AUDIT_HIDDEN_ENVELOPE_KEYS.has(subK) || isTechnicalField(subK, subV)) continue;
      const formatted = formatAuditValueAr(subK, subV, val, resolvedRefs);
      if (formatted) {
        subParts.push(`${resolveAuditFieldLabelAr(subK)}: ${formatted}`);
        if (subParts.length >= 3) break;
      }
    }
    return subParts.length > 0 ? subParts.join("، ") : null;
  }

  return String(val);
}

/** تسطيح انتقائي لمستوى واحد للكائنات الفرعية الوصفية (مثل `wage.*`) لحساب فروقات قبل ← بعد بدقة. */
function flattenPayloadRecord(raw: unknown): Record<string, unknown> | null {
  const unwrapped = unwrapAuditJson(raw);
  if (!isPlainRecord(unwrapped)) return null;
  if (unwrapped._truncated === true) {
    return { _truncatedNotice: `حمولة كبيرة مختصرة (${String(unwrapped._originalBytes ?? "")} بايت)`.trim() };
  }

  const flat: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(unwrapped)) {
    if (AUDIT_HIDDEN_ENVELOPE_KEYS.has(k) || k === "_operation" || k === "_auditContract") {
      continue;
    }
    if (
      isPlainRecord(v) &&
      !Array.isArray(v) &&
      ["wage", "error", "pricing", "totals", "financials", "settings"].includes(k)
    ) {
      for (const [subK, subV] of Object.entries(v)) {
        if (AUDIT_HIDDEN_ENVELOPE_KEYS.has(subK)) continue;
        flat[`${k}.${subK}`] = subV;
      }
    } else {
      flat[k] = v;
    }
  }
  return flat;
}

function fieldPriorityScore(key: string, value: unknown, isCreateSnapshot: boolean): number {
  const leaf = key.includes(".") ? key.split(".").at(-1)! : key;
  const directRank = PRIORITY_RANK.get(key) ?? PRIORITY_RANK.get(leaf);
  let score = directRank !== undefined ? directRank : 500;

  // دفع الأعلام البوليانية السلبية الروتينية (مثل isBundle: false, isService: false) للخلف في لقطات الإنشاء
  if (isCreateSnapshot && value === false && directRank === undefined) {
    score += 400;
  }
  return score;
}

function sanitizeFailureReasonAr(rawReason: string): string | null {
  const trimmed = rawReason.trim();
  if (!trimmed) return null;
  if (AUDIT_ENUM_AR[trimmed]) return AUDIT_ENUM_AR[trimmed]!;
  if (AUDIT_ENUM_AR[trimmed.toUpperCase()] && /^[A-Z_]+$/i.test(trimmed)) {
    return AUDIT_ENUM_AR[trimmed.toUpperCase()]!;
  }
  // حجب أي تسريب محتمل لرسائل SQL أو Stack trace إنجليزية
  if (/(?:SELECT\s+|INSERT\s+INTO|UPDATE\s+|ER_[A-Z_]+|at\s+\w+\s*\()/i.test(trimmed)) {
    return "خطأ تقني في معالجة العملية بالخادم";
  }
  if (/^[^؀-ۿ]+$/.test(trimmed)) {
    return AUDIT_ENUM_AR[trimmed.toUpperCase()] ?? "رفض تشغيلي من الخادم";
  }
  return trimmed.replace(/\s+/g, " ").slice(0, 240);
}

function extractFailureReasonAr(
  newValue: unknown,
  operation: unknown,
): string | null {
  const opObj = isPlainRecord(unwrapAuditJson(operation)) ? (unwrapAuditJson(operation) as Record<string, unknown>) : null;
  const opErr = opObj && isPlainRecord(opObj.error) ? opObj.error : null;
  const newObj = isPlainRecord(unwrapAuditJson(newValue)) ? (unwrapAuditJson(newValue) as Record<string, unknown>) : null;
  const newErr = newObj && isPlainRecord(newObj.error) ? newObj.error : null;

  const candidates: unknown[] = [
    opErr?.messageAr,
    opErr?.message,
    newObj?.errorMessage,
    newObj?.messageAr,
    newErr?.messageAr,
    newErr?.message,
    newObj?.failureReason,
    newObj?.reason,
    newObj?.failureCode,
    opErr?.code,
    newObj?.errorCode,
  ];

  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) {
      const clean = sanitizeFailureReasonAr(c);
      if (clean) return clean;
    }
  }
  return null;
}

function normalizeComparable(v: unknown): string {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "number" || (typeof v === "string" && NUMERIC_DECIMAL_RE.test(v.trim()))) {
    const n = Number(v);
    if (Number.isFinite(n)) return `num:${n}`;
  }
  if (typeof v === "object") {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v).trim();
}

/**
 * 5-أ. بناء جدول الفروقات التفصيلي (`الحقل | القيمة السابقة | القيمة الجديدة`) لدرج التحقيق الجنائي.
 */
export function buildAuditDiffRowsAr(
  oldValue: unknown,
  newValue: unknown,
  options: AuditChangeFormatOptions = {},
): AuditDiffRow[] {
  const oldRec = flattenPayloadRecord(oldValue);
  const newRec = flattenPayloadRecord(newValue);

  if (!oldRec && !newRec) return [];

  const isDiffMode = oldRec !== null && newRec !== null;
  const allKeys = Array.from(
    new Set([...Object.keys(oldRec ?? {}), ...Object.keys(newRec ?? {})]),
  );

  // توحيد الحالات غير المتماثلة مثل `salary` في القديم و `wage.salary` في الجديد
  const suppressedAliasKeys = new Set<string>();
  if (isDiffMode && oldRec && newRec) {
    for (const k of allKeys) {
      if (k.includes(".")) {
        const leaf = k.split(".").at(-1)!;
        if (
          Object.prototype.hasOwnProperty.call(oldRec, leaf) &&
          !Object.prototype.hasOwnProperty.call(newRec, leaf) &&
          !Object.prototype.hasOwnProperty.call(oldRec, k)
        ) {
          oldRec[k] = oldRec[leaf];
          suppressedAliasKeys.add(leaf);
        } else if (
          Object.prototype.hasOwnProperty.call(newRec, leaf) &&
          !Object.prototype.hasOwnProperty.call(oldRec, leaf) &&
          !Object.prototype.hasOwnProperty.call(newRec, k)
        ) {
          newRec[k] = newRec[leaf];
          suppressedAliasKeys.add(leaf);
        }
      }
    }
  }

  const rows: AuditDiffRow[] = [];
  for (const key of allKeys) {
    if (suppressedAliasKeys.has(key)) continue;
    if (key.startsWith("_") && key !== "_truncatedNotice") continue;

    const rawBefore = oldRec ? oldRec[key] : undefined;
    const rawAfter = newRec ? newRec[key] : undefined;

    if (isEmptyAuditValue(rawBefore) && isEmptyAuditValue(rawAfter)) continue;

    const changed = isDiffMode
      ? normalizeComparable(rawBefore) !== normalizeComparable(rawAfter)
      : true;

    const technical = isTechnicalField(key, rawAfter ?? rawBefore);
    const labelAr =
      key === "_truncatedNotice"
        ? "ملاحظة الحجم"
        : (options.action ?? "").startsWith("system.job.") && key === "effectCount"
          ? "عدد العناصر المعالجة"
          : resolveAuditFieldLabelAr(key);

    const beforeAr =
      rawBefore !== undefined
        ? formatAuditValueAr(key, rawBefore, oldRec, options.resolvedRefs)
        : null;
    const afterAr =
      rawAfter !== undefined
        ? formatAuditValueAr(key, rawAfter, newRec, options.resolvedRefs)
        : null;

    if (beforeAr === null && afterAr === null) continue;

    const priority =
      (technical ? 10_000 : 0) +
      (isDiffMode && !changed ? 5_000 : 0) +
      fieldPriorityScore(key, rawAfter ?? rawBefore, !isDiffMode && oldRec === null);

    rows.push({
      key,
      labelAr,
      beforeAr,
      afterAr,
      changed,
      isTechnical: technical,
      priority,
    });
  }

  rows.sort((a, b) => a.priority - b.priority || a.labelAr.localeCompare(b.labelAr, "ar"));
  return rows;
}

/**
 * 5-ب. ملخّص عربي مقروء من النظرة الأولى لعمود «ملخّص الأثر / التغيير» وتقارير الطباعة.
 */
export function summarizeAuditChangeAr(
  oldValue: unknown,
  newValue: unknown,
  options: AuditChangeFormatOptions = {},
): string {
  const maxFields = options.maxSummaryFields ?? 4;
  const act = (options.action ?? "").trim();
  const isFailure = options.outcome === "FAILURE";

  // 1. عند الفشل: إبراز سبب الفشل بالعربية في الصدارة دائماً
  if (isFailure) {
    const failureReason = extractFailureReasonAr(newValue, options.operation);
    const contextRows = buildAuditDiffRowsAr(oldValue, newValue, options).filter(
      (r) =>
        !r.isTechnical &&
        r.changed &&
        !["errorMessage", "messageAr", "failureReason", "failureCode", "errorCode", "error.messageAr", "error.message", "error.code"].includes(r.key),
    );
    const contextParts = contextRows
      .slice(0, Math.max(1, maxFields - 1))
      .map((r) => `${r.labelAr}: ${r.afterAr ?? r.beforeAr ?? ""}`)
      .filter((s) => !s.endsWith(": "));

    if (failureReason) {
      return [`سبب الفشل: ${failureReason}`, ...contextParts].join(" · ");
    }
    if (contextParts.length > 0) {
      return contextParts.join(" · ");
    }
    return "لم يُسجّل سبب الفشل التفصيلي (سجل تاريخي)";
  }

  // 2. المهام الخلفية الآلية: صياغة مباشرة لـ effectCount
  const unwrappedNew = unwrapAuditJson(newValue);
  if (act.startsWith("system.job.") && isPlainRecord(unwrappedNew) && typeof unwrappedNew.effectCount === "number") {
    return `عدد العناصر المعالجة: ${unwrappedNew.effectCount.toLocaleString("en-US")}`;
  }

  // 3. حساب الفروقات أو الحقول ذات الأولوية للأعمال
  const oldUnwrapped = unwrapAuditJson(oldValue);
  const isDiffMode = isPlainRecord(oldUnwrapped) && isPlainRecord(unwrappedNew);
  const diffRows = buildAuditDiffRowsAr(oldValue, newValue, options);

  const businessRows = diffRows.filter(
    (r) => !r.isTechnical && (!isDiffMode || r.changed),
  );

  if (businessRows.length === 0) {
    if (isDiffMode && diffRows.some((r) => !r.isTechnical)) {
      return "تحديث سجل دون تغيير في الحقول الأساسية";
    }
    return "لا تفاصيل إضافية";
  }

  const chosen = businessRows.slice(0, maxFields);
  const parts = chosen.map((row) => {
    if (isDiffMode) {
      const fromText = row.beforeAr ?? "غير محدد";
      const toText = row.afterAr ?? "محذوف";
      return `${row.labelAr}: ${fromText} ← ${toText}`;
    }
    const singleText = row.afterAr ?? row.beforeAr ?? "";
    return `${row.labelAr}: ${singleText}`;
  });

  const extraCount = businessRows.length - chosen.length;
  if (extraCount > 0 && isDiffMode) {
    parts.push(`+${extraCount.toLocaleString("en-US")} حقول أخرى`);
  }

  return parts.join(" · ");
}

/**
 * 6-أ. تمييز نبضات المهام الآلية الروتينية والقياس لعزل الضجيج عن تبويب «حركات الفريق» الافتراضي.
 * لا يُخفي إطلاقاً أي محاولة فاشلة (`outcome === "FAILURE"`) أو حدثاً أمنياً أو عمليةً مالية.
 */
export function isRoutineAutomationAuditAction(
  action: string,
  outcome?: string | null,
): boolean {
  if (outcome === "FAILURE") return false;
  const trimmed = (action ?? "").trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("system.job.")) return true;
  if (trimmed.startsWith("rpc.storefront.track")) return true;
  return (
    trimmed === "rpc.push.subscribe" ||
    trimmed === "rpc.push.unsubscribe" ||
    trimmed === "push.subscribed" ||
    trimmed === "push.unsubscribed" ||
    trimmed === "nativePush.registered" ||
    trimmed === "rpc.productStudio.acquireOrCheckLock" ||
    trimmed === "rpc.productStudio.heartbeatLock" ||
    trimmed === "rpc.productStudio.releaseLock" ||
    trimmed === "rpc.notifications.markRead" ||
    trimmed === "rpc.notifications.markAllRead" ||
    trimmed === "rpc.superApp.markNotificationRead" ||
    trimmed === "rpc.superApp.markAllNotificationsRead" ||
    trimmed === "rpc.announcements.markRead"
  );
}

/** تطبيع نص عربي للبحث المرن (توحيد الهمزات، التاء المربوطة، الألف المقصورة، وحذف التشكيل). */
export function normalizeArabicAuditQuery(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

let cachedSearchIndex: ReadonlyArray<{
  code: string;
  normCode: string;
  normLabel: string;
  normCategory: string;
}> | null = null;

function getActionSearchIndex() {
  if (!cachedSearchIndex) {
    cachedSearchIndex = Object.entries(AUDIT_ACTION_AR).map(([code, label]) => ({
      code,
      normCode: code.toLowerCase(),
      normLabel: normalizeArabicAuditQuery(label),
      normCategory: normalizeArabicAuditQuery(resolveAuditCategoryAr(code)),
    }));
  }
  return cachedSearchIndex;
}

/**
 * 6-ب. البحث النصي العربي عن أكواد الأفعال المطابقة (مثل البحث بـ «شحن» أو «طباعة فاتورة» أو «تجهيز»).
 */
export function findMatchingActionCodesForArabicQuery(query: string): string[] {
  const norm = normalizeArabicAuditQuery(query ?? "");
  if (!norm) return [];
  const terms = norm.split(" ").filter(Boolean);
  const matches: string[] = [];

  for (const entry of getActionSearchIndex()) {
    const haystack = `${entry.normLabel} ${entry.normCategory} ${entry.normCode}`;
    if (terms.every((t) => haystack.includes(t))) {
      matches.push(entry.code);
    }
  }
  return matches;
}

/** البحث النصي العربي عن أنواع الكيانات المطابقة (`entityType`). */
export function findMatchingEntityTypesForArabicQuery(query: string): string[] {
  const norm = normalizeArabicAuditQuery(query ?? "");
  if (!norm) return [];
  const terms = norm.split(" ").filter(Boolean);
  const matches: string[] = [];

  for (const [type, label] of Object.entries(AUDIT_ENTITY_AR)) {
    const haystack = `${normalizeArabicAuditQuery(label)} ${type.toLowerCase()}`;
    if (terms.every((t) => haystack.includes(t))) {
      matches.push(type);
    }
  }
  return matches;
}

/**
 * 6-ج. تحليل `User-Agent` إلى وصف عربي واضح للجهاز والمتصفح في بطاقة التحقيق.
 */
export function parseUserAgentAr(ua: string | null | undefined): string | null {
  const raw = (ua ?? "").trim();
  if (!raw) return null;

  let osAr: string | null = null;
  if (/iPhone/i.test(raw)) osAr = "هاتف آيفون (iOS)";
  else if (/iPad/i.test(raw)) osAr = "جهاز آيباد (iPadOS)";
  else if (/Android/i.test(raw)) osAr = "نظام أندرويد";
  else if (/Windows NT 10\.0|Windows NT 11\.0|Windows/i.test(raw)) osAr = "نظام ويندوز";
  else if (/Macintosh|Mac OS X/i.test(raw)) osAr = "نظام ماك (macOS)";
  else if (/CrOS/i.test(raw)) osAr = "نظام كروم بوك";
  else if (/Linux/i.test(raw)) osAr = "نظام لينكس";

  let clientAr: string | null = null;
  if (/Expo|okhttp|Dalvik|ReactNative/i.test(raw)) clientAr = "تطبيق الهاتف";
  else if (/Electron/i.test(raw)) clientAr = "تطبيق سطح المكتب";
  else if (/Edg\/|EdgA\/|EdgiOS\//i.test(raw)) clientAr = "متصفح إيدج";
  else if (/OPR\/|Opera/i.test(raw)) clientAr = "متصفح أوبرا";
  else if (/Firefox\/|FxiOS\//i.test(raw)) clientAr = "متصفح فايرفوكس";
  else if (/wv\)|; wv\b/i.test(raw) && /Android/i.test(raw)) clientAr = "تطبيق الأندرويد المدمج";
  else if (/Chrome\/|CriOS\//i.test(raw)) clientAr = "متصفح كروم";
  else if (/Safari\//i.test(raw) && /Version\//i.test(raw)) clientAr = "متصفح سفاري";
  else if (/curl\/|PostmanRuntime|undici|node-fetch|axios/i.test(raw)) clientAr = "أداة اتصال برمجية";

  if (clientAr && osAr) return `${clientAr} على ${osAr}`;
  if (clientAr) return clientAr;
  if (osAr) return `جهاز يعمل بـ ${osAr}`;
  return "متصفح أو جهاز قياسي";
}

/**
 * بانٍ مساعد للجملة التنفيذية العربية الواضحة في أعلى بطاقة التحقيق الجنائي.
 */
export function buildExecutiveAuditSentenceAr(params: {
  actorName: string;
  branchName?: string | null;
  screenPath?: string | null;
  actorSource?: string | null;
  action: string;
  entityType?: string | null;
  entityId?: string | number | null;
  outcome?: "SUCCESS" | "FAILURE" | string | null;
  atFormatted?: string | null;
  resolvedRefs?: Readonly<Record<string, string>> | null;
}): string {
  const actor = params.actorName?.trim() || "غير موثّق";
  const actionAr = resolveAuditActionAr(params.action, undefined);
  const entity = resolveAuditEntityAr(
    params.entityType,
    params.entityId,
    params.action,
    params.resolvedRefs,
  );
  const screenAr = resolveScreenPathAr(
    params.screenPath,
    params.actorSource,
    params.action,
  );
  const outcomeAr =
    params.outcome === "FAILURE"
      ? "فشلت المحاولة"
      : params.outcome === "SUCCESS"
        ? "نجحت العملية"
        : "النتيجة غير موثّقة";

  const branchClause = params.branchName?.trim()
    ? ` في «${params.branchName.trim()}»`
    : "";
  const screenClause =
    params.screenPath?.trim()
      ? ` عبر نافذة «${screenAr}»`
      : params.actorSource === "system" || params.action.startsWith("system.job.")
        ? " كتشغيل خلفي تلقائي"
        : "";
  const timeClause = params.atFormatted?.trim()
    ? ` بتاريخ ${params.atFormatted.trim()}`
    : "";

  return `قام «${actor}»${branchClause}${screenClause} بتنفيذ «${actionAr}» على «${entity.fullLabelAr}»${timeClause} — ${outcomeAr}.`;
}
