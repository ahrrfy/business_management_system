import {
  OPERATION_PERMISSIONS,
  applyLegacyIndividualOperationDenials,
  buildOperationPolicyFromLegacy,
  getOperationPermission,
  type OperationPolicy,
} from "./operationPermissions";
import {
  applyPermissionOverrides,
  resolvePermissions,
  type PermissionMap,
  type RoleKey,
} from "./permissions";
import { buildDefaultRoleOperationPolicy } from "./roleOperationPresets";

export type OperationPermissionDefinition = (typeof OPERATION_PERMISSIONS)[number];

export type PermissionCardLevel = "NONE" | "VIEW" | "EXECUTE" | "SUPERVISE";
export type DerivedPermissionCardLevel = PermissionCardLevel | "CUSTOM";

export type PermissionCardIconName =
  | "ShoppingCart"
  | "ClipboardCheck"
  | "Truck"
  | "PackageSearch"
  | "Boxes"
  | "Users"
  | "Wallet"
  | "Calculator"
  | "BadgeCheck"
  | "Shield";

export interface PermissionCardDefinition {
  id: string;
  title: string;
  subtitle: string;
  iconName: PermissionCardIconName;
  domains: readonly string[];
}

export const PERMISSION_CARDS_CATALOG: readonly PermissionCardDefinition[] = [
  {
    id: "pos_retail",
    title: "الكاشير ونقاط البيع والمرتجعات",
    subtitle: "بيع التجزئة والطباعة الفورية، البطاقات الرقمية، واسترجاع المبيعات",
    iconName: "ShoppingCart",
    domains: ["sales", "printPos", "returns", "pos", "digitalCards", "offline"],
  },
  {
    id: "reception_workorders",
    title: "الاستقبال وأوامر الشغل والورشة",
    subtitle: "استلام طلبات الزبائن، تسعير الخدمات، تنفيذ المطبعة، وتسليم الجاهز",
    iconName: "ClipboardCheck",
    domains: ["workOrders", "reception", "quotations", "invoicePrinting", "documentDelivery"],
  },
  {
    id: "store_delivery",
    title: "المتجر الإلكتروني والتوصيل والحجوزات",
    subtitle: "تجهيز طلبات المتجر، إرساليات المناديب وشركات التوصيل، وحجوزات الزبائن",
    iconName: "Truck",
    domains: [
      "storeAdmin",
      "storefront",
      "delivery",
      "reservations",
      "channels",
      "deliveryFeeRefund",
    ],
  },
  {
    id: "catalog_studio",
    title: "المنتجات والمخزون واستوديو التصوير",
    subtitle: "بطاقات الأصناف والوحدات، الجرد والتحويلات، البكجات، واستوديو الصور",
    iconName: "PackageSearch",
    domains: [
      "catalog",
      "bundles",
      "priceWaves",
      "productStudio",
      "imageStudio",
      "inventory",
      "stocktakes",
      "transfers",
      "production",
      "catalogAnomalies",
    ],
  },
  {
    id: "purchases_suppliers",
    title: "المشتريات والموردون والأمانات",
    subtitle: "فواتير الشراء، طلبات التوريد، دفعات الموردين، وبضاعة الأمانة",
    iconName: "Boxes",
    domains: [
      "purchases",
      "purchaseReturns",
      "purchaseRequisitions",
      "purchaseReturnGovernance",
      "suppliers",
      "supplierPayments",
      "supplierInvoiceApproval",
      "consignment",
    ],
  },
  {
    id: "crm_collections",
    title: "العملاء وتحصيل الديون والائتمان",
    subtitle: "سجل الزبائن، متابعة الذمم والتذكيرات، سقوف الآجل، والهدايا",
    iconName: "Users",
    domains: [
      "customers",
      "customerNotes",
      "arReminders",
      "creditApproval",
      "salesPipeline",
      "gifts",
    ],
  },
  {
    id: "treasury_shifts",
    title: "الخزينة والورديات والسندات والصيرفة",
    subtitle: "فتح وإغلاق الورديات، سندات القبض والصرف، التحويلات، والمصاريف",
    iconName: "Wallet",
    domains: [
      "shifts",
      "vouchers",
      "voucherCategories",
      "cashTransfers",
      "treasury",
      "expenses",
      "exchange",
      "cashVariance",
      "zakatSadaqah",
    ],
  },
  {
    id: "accounting_closing",
    title: "المحاسبة والتقارير والإقفال المالي",
    subtitle: "شجرة الحسابات، الدليل النظامي، التقارير المالية، الأصول، وإقفال الفترات",
    iconName: "Calculator",
    domains: [
      "accounts",
      "statutoryAccounting",
      "closing",
      "periodLock",
      "yearEnd",
      "reports",
      "assets",
      "decisions",
    ],
  },
  {
    id: "hr_commissions",
    title: "الموارد البشرية والرواتب والعمولات",
    subtitle: "ملفات الموظفين، البصمة والحضور، الإجازات، السلف، الرواتب، والعمولات",
    iconName: "BadgeCheck",
    domains: [
      "employees",
      "attendance",
      "leaves",
      "recruitment",
      "promotions",
      "payroll",
      "hrDevices",
      "commissions",
    ],
  },
  {
    id: "governance_security",
    title: "إدارة النظام والأمان وسجل الرقابة",
    subtitle: "الإعدادات، الفروع، الرقابة والتدقيق، التعميمات، والحملات",
    iconName: "Shield",
    domains: [
      "users",
      "roles",
      "branches",
      "system",
      "audit",
      "salesControl",
      "selfApprovalAudit",
      "announcements",
      "campaigns",
      "kiosk",
      "notifications",
      "search",
      "sessionContext",
    ],
  },
] as const;

export const PERMISSION_CARD_LEVEL_META: ReadonlyArray<{
  level: PermissionCardLevel;
  label: string;
  shortHint: string;
}> = [
  { level: "NONE", label: "لا وصول", shortHint: "إخفاء القسم بالكامل" },
  { level: "VIEW", label: "مشاهدة", shortHint: "عرض وبحث فقط بلا تعديل" },
  { level: "EXECUTE", label: "تنفيذ يومي", shortHint: "إنجاز العمل اليومي المعتاد" },
  { level: "SUPERVISE", label: "إشراف واعتماد", shortHint: "كامل العمليات والاعتمادات" },
];

const SUPERVISORY_ACTION_PATTERN =
  /\.(approve|reject|decide|bulkApprove|bulkReject|firstSign|secondSign|unlock|closePeriod|purge|purgeLegacyOriginals|delete|deactivate|revoke|settle\b|splitBaseUnit|supersedeSubUnit|restoreProductVersion|autoPublishOwnCapture)/i;

const SUPERVISORY_APPROVER_PATHS = [
  "salesControl.approve",
  "creditApproval.create",
  "stocktakes.approve",
  "supplierPayments.decidePayment",
  "workOrders.decideCommercialChange",
  "productStudio.approve",
] as const;

export function cardIdForOperation(op: OperationPermissionDefinition): string {
  const rootDomain = op.domain.split(".")[0] ?? op.domain;
  for (const card of PERMISSION_CARDS_CATALOG) {
    if (card.domains.includes(op.domain) || card.domains.includes(rootDomain)) {
      return card.id;
    }
  }
  return "governance_security";
}

export function operationsForCard(cardId: string): OperationPermissionDefinition[] {
  return OPERATION_PERMISSIONS.filter(
    (op) => op.delegable && cardIdForOperation(op) === cardId,
  );
}

export function isSupervisoryOperation(op: OperationPermissionDefinition): boolean {
  if (SUPERVISORY_ACTION_PATTERN.test(op.path)) return true;
  if (op.roles.length > 0 && op.roles.every((r: string) => r === "admin" || r === "manager")) {
    return op.kind === "mutation";
  }
  return false;
}

export function isReadOnlyOperation(op: OperationPermissionDefinition): boolean {
  if (isSupervisoryOperation(op)) return false;
  return op.kind === "query" || op.level === "READ";
}

export function desiredGrantForCardLevel(
  op: OperationPermissionDefinition,
  level: PermissionCardLevel,
): boolean {
  if (level === "NONE") return false;
  if (level === "SUPERVISE") return true;
  if (level === "VIEW") return isReadOnlyOperation(op);
  // EXECUTE: القراءة + التنفيذ اليومي بدون عمليات الاعتماد الإشرافي أو الحذف الحساس
  return !isSupervisoryOperation(op);
}

export interface DerivedCardState {
  level: DerivedPermissionCardLevel;
  enabledCount: number;
  totalCount: number;
  hasUserOverrides: boolean;
}

export function deriveCardLevelState(
  cardId: string,
  effectivePolicy: OperationPolicy | null | undefined,
  userOverridePolicy?: OperationPolicy | null,
): DerivedCardState {
  const ops = operationsForCard(cardId);
  const grants = effectivePolicy?.grants ?? {};
  const userGrants = userOverridePolicy?.grants ?? {};
  let enabledCount = 0;
  let hasUserOverrides = false;

  for (const op of ops) {
    if (grants[op.key] === true) enabledCount += 1;
    if (Object.prototype.hasOwnProperty.call(userGrants, op.key)) {
      hasUserOverrides = true;
    }
  }

  if (ops.length === 0 || enabledCount === 0) {
    return { level: "NONE", enabledCount: 0, totalCount: ops.length, hasUserOverrides };
  }
  if (enabledCount === ops.length) {
    return { level: "SUPERVISE", enabledCount, totalCount: ops.length, hasUserOverrides };
  }

  const matchesExecute = ops.every(
    (op) => Boolean(grants[op.key]) === desiredGrantForCardLevel(op, "EXECUTE"),
  );
  if (matchesExecute) {
    return { level: "EXECUTE", enabledCount, totalCount: ops.length, hasUserOverrides };
  }

  const matchesView = ops.every(
    (op) => Boolean(grants[op.key]) === desiredGrantForCardLevel(op, "VIEW"),
  );
  if (matchesView) {
    return { level: "VIEW", enabledCount, totalCount: ops.length, hasUserOverrides };
  }

  return { level: "CUSTOM", enabledCount, totalCount: ops.length, hasUserOverrides };
}

export function applyCardLevelToPolicy(params: {
  mode: "role" | "user";
  cardId: string;
  targetLevel: PermissionCardLevel;
  currentPolicy: OperationPolicy | null;
  inheritedPolicy?: OperationPolicy | null;
}): OperationPolicy | null {
  const ops = operationsForCard(params.cardId);
  if (params.mode === "role") {
    const base: OperationPolicy = params.currentPolicy ?? {
      version: 1,
      grants: {},
      dataVisibility: { purchaseCost: false, profitMargin: false },
    };
    const nextGrants = { ...base.grants };
    for (const op of ops) {
      nextGrants[op.key] = desiredGrantForCardLevel(op, params.targetLevel);
    }
    return { ...base, version: 1, grants: nextGrants };
  }

  // وضع المستخدم (Sparse Delta): نخزّن فقط الفروقات الحقيقية عن الدور الموروث دون تلويث باقي البطاقات
  const inheritedGrants = params.inheritedPolicy?.grants ?? {};
  const prev = params.currentPolicy;
  const nextGrants = { ...(prev?.grants ?? {}) };
  for (const op of ops) {
    const desired = desiredGrantForCardLevel(op, params.targetLevel);
    const inheritedVal = Boolean(inheritedGrants[op.key]);
    if (desired === inheritedVal) {
      delete nextGrants[op.key];
    } else {
      nextGrants[op.key] = desired;
    }
  }
  const hasScopes = prev?.recordScopes && Object.keys(prev.recordScopes).length > 0;
  const hasVis = prev?.dataVisibility !== undefined;
  if (Object.keys(nextGrants).length === 0 && !hasScopes && !hasVis) {
    return null;
  }
  return {
    version: 1,
    ...(prev?.recordScopes ? { recordScopes: prev.recordScopes } : {}),
    ...(prev?.dataVisibility ? { dataVisibility: prev.dataVisibility } : {}),
    grants: nextGrants,
  };
}

export function toggleSingleOperationInPolicy(params: {
  mode: "role" | "user";
  operationKey: string;
  desired: boolean;
  currentPolicy: OperationPolicy | null;
  inheritedPolicy?: OperationPolicy | null;
}): OperationPolicy | null {
  if (params.mode === "role") {
    const base: OperationPolicy = params.currentPolicy ?? {
      version: 1,
      grants: {},
      dataVisibility: { purchaseCost: false, profitMargin: false },
    };
    return {
      ...base,
      version: 1,
      grants: { ...base.grants, [params.operationKey]: params.desired },
    };
  }
  const inheritedVal = Boolean(params.inheritedPolicy?.grants?.[params.operationKey]);
  const prev = params.currentPolicy;
  const nextGrants = { ...(prev?.grants ?? {}) };
  if (params.desired === inheritedVal) {
    delete nextGrants[params.operationKey];
  } else {
    nextGrants[params.operationKey] = params.desired;
  }
  const hasScopes = prev?.recordScopes && Object.keys(prev.recordScopes).length > 0;
  const hasVis = prev?.dataVisibility !== undefined;
  if (Object.keys(nextGrants).length === 0 && !hasScopes && !hasVis) {
    return null;
  }
  return {
    version: 1,
    ...(prev?.recordScopes ? { recordScopes: prev.recordScopes } : {}),
    ...(prev?.dataVisibility ? { dataVisibility: prev.dataVisibility } : {}),
    grants: nextGrants,
  };
}

export function isSupervisoryApproverAccount(params: {
  baseRole: string;
  isOwner?: boolean;
  effectivePolicy?: OperationPolicy | null;
}): boolean {
  if (params.isOwner || params.baseRole === "admin" || params.baseRole === "manager") {
    return true;
  }
  const grants = params.effectivePolicy?.grants ?? {};
  return SUPERVISORY_APPROVER_PATHS.some((path) => {
    const op = getOperationPermission(path);
    return op != null && grants[op.key] === true;
  });
}

export interface MutualImpactDiagnostic {
  id: string;
  severity: "warning" | "info" | "positive";
  title: string;
  detail: string;
  autoFixPaths?: readonly string[];
}

const POS_COMPANION_PATHS = [
  "shifts.current",
  "shifts.open",
  "shifts.close",
  "catalog.posList",
  "customers.search",
] as const;

export function computeMutualImpactDiagnostics(params: {
  baseRole: string;
  roleKey?: string | null;
  isOwner?: boolean;
  effectivePolicy: OperationPolicy | null | undefined;
  linkedEmployeeId?: number | null;
  showHrLinkCheck?: boolean;
}): MutualImpactDiagnostic[] {
  const list: MutualImpactDiagnostic[] = [];
  const grants = params.effectivePolicy?.grants ?? {};
  const has = (path: string) => Boolean(grants[`operation.${path}`]);

  // 1. فحص التبعيات التشغيلية للكاشير والاستقبال
  const executesSalesOrReception =
    has("sales.create") ||
    has("printPos.createSale") ||
    has("workOrders.receptionCheckout") ||
    has("reception.draftCommit");
  if (executesSalesOrReception && !params.isOwner) {
    const missingCompanions = POS_COMPANION_PATHS.filter((p) => !has(p));
    if (missingCompanions.length > 0) {
      list.push({
        id: "missing_pos_companions",
        severity: "warning",
        title: "تبعيات بيع أو وردية ناقصة قد توقف الكاشير",
        detail:
          "تم منح صلاحية إصدار فاتورة دون تمكين فتح الوردية أو قراءة قائمة أصناف الكاشير؛ أصلح التبعيات بضغطة واحدة لمنع الباب المغلق.",
        autoFixPaths: missingCompanions,
      });
    }
  }

  // 2. فحص ارتباط موظف الوردية النقدية بملف الموارد البشرية
  if (
    params.showHrLinkCheck &&
    !params.isOwner &&
    (has("shifts.open") || executesSalesOrReception) &&
    !params.linkedEmployeeId
  ) {
    list.push({
      id: "unlinked_cash_shift_hr",
      severity: "warning",
      title: "حساب عهدة وردية غير مرتبط بملف موظف في الموارد البشرية",
      detail:
        "سيعمل الكاشير في البيع، لكن العمولات والسلف وبصمة الحضور لن ترتبط به تلقائياً حتى تربطه بملف الموظف من المنتقي الاختياري أعلاه.",
    });
  }

  // 3. أهلية إشعارات المتجر الإلكتروني والتوصيل في الاستقبال
  if (has("storeAdmin.orders.list") && has("delivery.dispatch")) {
    list.push({
      id: "store_delivery_alerts_active",
      severity: "positive",
      title: "تنبيهات طلبات المتجر والتوصيل مفعّلة لهذا الحساب",
      detail:
        "ستصل شارات الطلبات الإلكترونية الجديدة وإرساليات التوصيل الجاهزة فوراً إلى شريط هذا الموظف ومحطة الاستقبال.",
    });
  }

  // 4. حالة استوديو التصوير (نشر فوري أم طابور مراجعة)
  if (has("productStudio.quickSaveBarcodeProductImage")) {
    const autoPub =
      params.isOwner ||
      has("productStudio.approve") ||
      has("productStudio.autoPublishOwnCapture");
    list.push({
      id: "studio_publish_flow",
      severity: "info",
      title: autoPub
        ? "استوديو المنتجات: نشر فوري للصور الملتقطة"
        : "استوديو المنتجات: الصور تمر بطابور اعتماد المشرف",
      detail: autoPub
        ? "لقطات هذا الحساب تُنشر مباشرة في الكتالوج ونقاط البيع فور الحفظ."
        : "لقطات هذا الحساب تُحفظ بأمان في طابور المراجعة ولن تظهر للزبائن قبل موافقة المشرف.",
    });
  }

  // 5. درع حجب التكلفة وهامش الربح
  const seesCost =
    Boolean(params.isOwner) ||
    params.baseRole === "admin" ||
    params.effectivePolicy?.dataVisibility?.purchaseCost === true;
  list.push({
    id: "cost_visibility_shield",
    severity: seesCost ? "info" : "positive",
    title: seesCost
      ? "أسعار التكلفة وهوامش الربح: مرئية لهذا الحساب"
      : "أسعار التكلفة وهوامش الربح: محجوبة بالكامل خادمياً وواجهياً",
    detail: seesCost
      ? "يستطيع هذا الحساب الاطلاع على تكلفة الشراء والربحية في التقارير وبطاقات الأصناف."
      : "لن يرى هذا الحساب أسعار الشراء أو نسب الربح حتى لو فُتحت له صلاحية تعديل بيانات الصنف.",
  });

  return list;
}

export function cloneUserOperationPolicy(
  sourceUser: {
    role?: string | null;
    customRoleId?: number | null;
    operationPolicy?: OperationPolicy | null;
    permissionsOverride?: PermissionMap | null;
    atomicPermissions?: Record<string, boolean> | null;
  },
  customRoles?: ReadonlyArray<{
    id: number;
    key?: string | null;
    baseRole?: string | null;
    permissions?: unknown;
    operationPolicy?: unknown;
  }> | null,
): OperationPolicy | null {
  if (sourceUser.operationPolicy) {
    return {
      version: 1,
      grants: { ...(sourceUser.operationPolicy.grants ?? {}) },
      ...(sourceUser.operationPolicy.recordScopes
        ? { recordScopes: { ...sourceUser.operationPolicy.recordScopes } }
        : {}),
      ...(sourceUser.operationPolicy.dataVisibility
        ? { dataVisibility: { ...sourceUser.operationPolicy.dataVisibility } }
        : {}),
    };
  }

  const hasLegacyModuleOverrides =
    sourceUser.permissionsOverride != null &&
    Object.keys(sourceUser.permissionsOverride).length > 0;
  const hasLegacyAtomicOverrides =
    sourceUser.atomicPermissions != null &&
    Object.keys(sourceUser.atomicPermissions).length > 0;
  if (!hasLegacyModuleOverrides && !hasLegacyAtomicOverrides) {
    return null;
  }

  const baseRole = ((sourceUser.role as RoleKey) ?? "user") as RoleKey;
  const matchedRole =
    sourceUser.customRoleId != null
      ? customRoles?.find((r) => Number(r.id) === Number(sourceUser.customRoleId))
      : undefined;
  const roleBaseKey = ((matchedRole?.baseRole as RoleKey) ?? baseRole) as RoleKey;
  const matchedPerms = (matchedRole?.permissions as PermissionMap | null | undefined) ?? null;
  const matchedPolicy = (matchedRole?.operationPolicy as OperationPolicy | null | undefined) ?? null;
  const roleModules = matchedPerms
    ? resolvePermissions(roleBaseKey, matchedPerms)
    : resolvePermissions(baseRole, null);
  const inheritedPolicy =
    matchedPolicy ??
    buildDefaultRoleOperationPolicy(
      matchedRole?.key ?? baseRole,
      roleBaseKey,
      roleModules,
    );
  const effectiveModules = applyPermissionOverrides(
    roleModules,
    sourceUser.permissionsOverride ?? null,
  );
  const legacyFull = buildOperationPolicyFromLegacy(
    baseRole,
    effectiveModules,
    sourceUser.atomicPermissions ?? null,
    sourceUser.permissionsOverride ?? null,
  );
  const legacyDenials = applyLegacyIndividualOperationDenials(
    { version: 1, grants: {} },
    baseRole,
    sourceUser.permissionsOverride ?? null,
    sourceUser.atomicPermissions ?? null,
  );

  const sparseGrants: Record<string, boolean> = { ...legacyDenials.grants };
  for (const [k, v] of Object.entries(legacyFull.grants)) {
    if (inheritedPolicy.grants[k] !== v) {
      sparseGrants[k] = v;
    }
  }
  const nextVisibility: NonNullable<OperationPolicy["dataVisibility"]> = {
    ...(legacyDenials.dataVisibility ?? {}),
  };
  if (
    legacyFull.dataVisibility?.purchaseCost !== undefined &&
    legacyFull.dataVisibility.purchaseCost !== inheritedPolicy.dataVisibility?.purchaseCost
  ) {
    nextVisibility.purchaseCost = legacyFull.dataVisibility.purchaseCost;
  }
  if (
    legacyFull.dataVisibility?.profitMargin !== undefined &&
    legacyFull.dataVisibility.profitMargin !== inheritedPolicy.dataVisibility?.profitMargin
  ) {
    nextVisibility.profitMargin = legacyFull.dataVisibility.profitMargin;
  }
  const hasVis = Object.keys(nextVisibility).length > 0;
  if (Object.keys(sparseGrants).length === 0 && !hasVis) {
    return null;
  }
  return {
    version: 1,
    grants: sparseGrants,
    ...(hasVis ? { dataVisibility: nextVisibility } : {}),
  };
}
