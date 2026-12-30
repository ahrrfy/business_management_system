// نقطة الدخول: يشغّل بحث كل نوع مطلوب بالتوازي (Promise.all) ثم يرتّب النتائج برتبتها.
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import {
  getOperationPermission,
  hasOperationPolicy,
  operationRecordScope,
} from "@shared/operationPermissions";
import { canSeeCost } from "@shared/permissions";
import { canSeeCostForUser } from "../../operationAuthorization";
import { getDb } from "../../db";
import type {
  SearchEntityType,
  SearchResult,
  GlobalSearchInput,
} from "./types";
import { classifyQuery } from "./types";
import {
  canSeeType,
  SEARCH_SOURCE_READ_PATH,
  MASTER_DATA_TYPES,
  BRANCH_SCOPED_TYPES,
  ADMIN_TYPES,
} from "./rbac";
import { searchEmployees, searchUsers } from "./searchHr";
import {
  searchProducts,
  searchCustomers,
  searchSuppliers,
} from "./searchMasterData";
import {
  searchInvoices,
  searchQuotations,
  searchWorkOrders,
  searchPurchaseOrders,
  searchExpenses,
} from "./searchDocuments";
import {
  searchDeliveryConsignments,
  searchOnlineOrders,
  searchSupplierInvoices,
  searchVouchers,
} from "./searchOperationsDocs";

function resolveBranchScope(input: GlobalSearchInput): number | null {
  // عبور الفروع صفة الإدارة الثابتة؛ OWN يقيّد سجلات النتائج بصورة مستقلة.
  if (input.role === "admin" || input.operationUser?.isOwner === true) return null;
  if (input.branchId == null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر البحث",
        why: "البحث الشامل يعرض سجلّات فرعك وحده، وحسابُك بلا فرعٍ مُسنَد",
        doThis:
          "اطلب من المدير إسناد فرعٍ لحسابك من شاشة المستخدمين، ثمّ أعد البحث",
      }),
    });
  }
  return input.branchId;
}

const DEFAULT_SUBENGINE_TIMEOUT_MS = 1800;

export interface GlobalSearchExecutionResult {
  results: SearchResult[];
  isPartial: boolean;
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<{ value: T; timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ value, timedOut: false })),
      new Promise<{ value: T; timedOut: boolean }>((resolve) => {
        timer = setTimeout(
          () => resolve({ value: fallback, timedOut: true }),
          timeoutMs,
        );
      }),
    ]);
  } catch {
    return { value: fallback, timedOut: true };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function executeGlobalSearch(
  input: GlobalSearchInput & { timeoutMs?: number },
): Promise<GlobalSearchExecutionResult> {
  const scopedBranchId = resolveBranchScope(input);
  const db = getDb();
  if (!db) return { results: [], isPartial: false };

  const { kind, query } = classifyQuery(input.query);
  if (!query) return { results: [], isPartial: false };

  const perEntityLimit = Math.min(Math.max(input.perEntityLimit ?? 6, 1), 20);
  const override = input.permissionsOverride ?? null;
  const canSearchType = (type: SearchEntityType) =>
    canSeeType(input.role, type, override, input.operationUser);
  const ownerForType = (type: SearchEntityType): number | null => {
    const user = input.operationUser;
    const readPath = SEARCH_SOURCE_READ_PATH[type];
    const readOp = getOperationPermission(readPath);
    if (
      !user ||
      !hasOperationPolicy(user) ||
      user.isOwner ||
      (readOp?.supportsRecordScope === true
        ? operationRecordScope(user, readPath) !== "OWN"
        : user.role === "admin" || user.role === "manager")
    )
      return null;
    // غياب هوية الفاعل يفشل مغلقاً، ولا يحوّل OWN إلى رؤية الفرع.
    return Number.isInteger(user.id) && Number(user.id) > 0
      ? Number(user.id)
      : -1;
  };
  const requested = new Set<SearchEntityType>(
    (
      input.scopes ?? [
        ...MASTER_DATA_TYPES,
        ...BRANCH_SCOPED_TYPES,
        ...ADMIN_TYPES,
      ]
    ).filter((t) => canSearchType(t)),
  );

  const tasks: Promise<SearchResult[]>[] = [];

  if (requested.has("PRODUCT"))
    tasks.push(searchProducts(db, kind, query, perEntityLimit, scopedBranchId));
  if (requested.has("CUSTOMER"))
    tasks.push(searchCustomers(db, kind, query, perEntityLimit));
  if (requested.has("SUPPLIER"))
    tasks.push(searchSuppliers(db, kind, query, perEntityLimit));

  if (requested.has("INVOICE"))
    tasks.push(
      searchInvoices(
        db,
        kind,
        query,
        perEntityLimit,
        scopedBranchId,
        ownerForType("INVOICE"),
      ),
    );
  if (requested.has("QUOTATION"))
    tasks.push(
      searchQuotations(
        db,
        kind,
        query,
        perEntityLimit,
        scopedBranchId,
        ownerForType("QUOTATION"),
      ),
    );
  if (requested.has("WORK_ORDER"))
    tasks.push(
      searchWorkOrders(
        db,
        kind,
        query,
        perEntityLimit,
        scopedBranchId,
        ownerForType("WORK_ORDER"),
      ),
    );
  const allowCost = input.operationUser
    ? canSeeCostForUser(input.operationUser)
    : canSeeCost(input.role);

  if (requested.has("PURCHASE_ORDER"))
    tasks.push(
      searchPurchaseOrders(db, kind, query, perEntityLimit, scopedBranchId, allowCost),
    );
  if (requested.has("ONLINE_ORDER"))
    tasks.push(
      searchOnlineOrders(db, kind, query, perEntityLimit, scopedBranchId),
    );
  if (requested.has("DELIVERY_CONSIGNMENT"))
    tasks.push(
      searchDeliveryConsignments(db, kind, query, perEntityLimit, scopedBranchId),
    );

  if (requested.has("SUPPLIER_INVOICE"))
    tasks.push(
      searchSupplierInvoices(db, kind, query, perEntityLimit, scopedBranchId, allowCost),
    );
  if (requested.has("VOUCHER"))
    tasks.push(
      searchVouchers(db, kind, query, perEntityLimit, scopedBranchId),
    );
  if (requested.has("EXPENSE"))
    tasks.push(
      searchExpenses(
        db,
        kind,
        query,
        perEntityLimit,
        scopedBranchId,
        ownerForType("EXPENSE"),
      ),
    );

  // كيانات إدارية (موظف/مستخدم) — RBAC مطبَّق في canSeeType (يحلّ override)، وتشمل تحليل كود EMP-/USER-.
  if (requested.has("EMPLOYEE"))
    tasks.push(
      searchEmployees(db, kind, query, perEntityLimit, scopedBranchId),
    );
  if (requested.has("USER"))
    tasks.push(searchUsers(db, kind, query, perEntityLimit));

  const timeoutMs = input.timeoutMs ?? DEFAULT_SUBENGINE_TIMEOUT_MS;
  const settled = await Promise.all(
    tasks.map((task) => withTimeout(task, timeoutMs, [] as SearchResult[])),
  );
  const isPartial = settled.some((entry) => entry.timedOut);
  const results = settled
    .flatMap((entry) => entry.value)
    .sort((a, b) => a.rank - b.rank);
  return { results, isPartial };
}

export async function globalSearch(
  input: GlobalSearchInput,
): Promise<SearchResult[]> {
  const { results } = await executeGlobalSearch(input);
  return results;
}
