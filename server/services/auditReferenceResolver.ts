import { and, eq, inArray, or } from "drizzle-orm";
import {
  accounts,
  branches,
  customers,
  deliveryConsignments,
  deliveryParties,
  deliveryRemittances,
  employees,
  fixedAssets,
  fulfillmentRequests,
  giftVouchers,
  invoices,
  onlineOrders,
  productionOrders,
  products,
  productVariants,
  purchaseOrders,
  purchaseReturns,
  quotations,
  receipts,
  reservations,
  roles,
  stocktakeSessions,
  stockTransfers,
  suppliers,
  users,
  workOrders,
} from "../../drizzle/schema";
import type { getDb } from "../db";
import { auditRefKey, type AuditRefDomain } from "@shared/auditPresentation";

type DbClient = NonNullable<ReturnType<typeof getDb>>;

export type RawAuditRowForResolution = {
  id: number;
  action: string;
  entityType: string;
  entityId: string | null;
  oldValue: unknown;
  newValue: unknown;
};

const POSITIVE_ID_RE = /^[1-9]\d{0,11}$/;
const MAX_IDS_PER_DOMAIN = 150;

const PAYLOAD_KEY_TO_DOMAIN: Readonly<Record<string, AuditRefDomain>> = {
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
  approvedByUserId: "user",
  approvedByManagerId: "user",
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
  stocktakeId: "stocktake",
  transferId: "transfer",
  productionOrderId: "production",
  assetId: "asset",
  roleId: "role",
  customRoleId: "role",
  onlineOrderId: "onlineOrder",
  reservationId: "reservation",
  giftVoucherId: "gift",
};

function entityTypeToDomain(entityType: string): AuditRefDomain | null {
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
    case "courier":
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

function parsePositiveId(v: unknown): number | null {
  if (typeof v === "number") {
    return Number.isInteger(v) && v > 0 && v <= 2_147_483_647 ? v : null;
  }
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (!POSITIVE_ID_RE.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647 ? n : null;
  }
  return null;
}

function unwrapJsonObject(value: unknown): Record<string, unknown> | null {
  let cur = value;
  for (let i = 0; i < 2; i++) {
    if (typeof cur === "string") {
      const trimmed = cur.trim();
      if (!trimmed.startsWith("{")) return null;
      try {
        cur = JSON.parse(trimmed);
      } catch {
        return null;
      }
    }
  }
  return cur !== null && typeof cur === "object" && !Array.isArray(cur)
    ? (cur as Record<string, unknown>)
    : null;
}

function resolveContextualPartyDomain(
  obj: Record<string, unknown>,
  row: RawAuditRowForResolution,
): AuditRefDomain {
  const partyType = String(obj.partyType ?? obj.voucherPartyType ?? "").toUpperCase();
  if (partyType === "CUSTOMER") return "customer";
  if (partyType === "SUPPLIER") return "supplier";
  if (partyType === "EMPLOYEE") return "employee";
  if (
    row.entityType === "receipt" ||
    row.entityType === "voucher" ||
    row.entityType === "vouchers" ||
    row.action.startsWith("voucher.")
  ) {
    if (partyType === "DELIVERY" || partyType === "COURIER") return "party";
  }
  return "party";
}

async function safeBatch<T>(fn: () => Promise<T[]>): Promise<T[]> {
  try {
    return await fn();
  } catch {
    return [];
  }
}

/**
 * يحلّ المراجع الرقمية (`entityId` + المفاتيح الأجنبية داخل `oldValue`/`newValue`) دفعياً
 * لصفحة سجلّ التدقيق الحالية باستعلامات `WHERE id IN (...)` متوازية ومحدودة (صفر N+1).
 */
export async function resolveAuditReferences(
  db: DbClient,
  rows: readonly RawAuditRowForResolution[],
  scopedBranchId: number | null = null,
): Promise<Map<number, Record<string, string>>> {
  const result = new Map<number, Record<string, string>>();
  if (!rows.length) return result;
  const branchGuard = <T extends { branchId: any }>(tbl: T, idCond: any) =>
    scopedBranchId == null ? idCond : and(idCond, eq(tbl.branchId, scopedBranchId));

  const domainIds = new Map<AuditRefDomain, Set<number>>();
  const rowRequests = new Map<number, Array<{ domain: AuditRefDomain; id: number; aliasKey?: string }>>();

  const addRef = (rowId: number, domain: AuditRefDomain, id: number, aliasKey?: string) => {
    let set = domainIds.get(domain);
    if (!set) {
      set = new Set<number>();
      domainIds.set(domain, set);
    }
    if (set.size < MAX_IDS_PER_DOMAIN) set.add(id);
    let list = rowRequests.get(rowId);
    if (!list) {
      list = [];
      rowRequests.set(rowId, list);
    }
    list.push({ domain, id, aliasKey });
  };

  const scanObject = (row: RawAuditRowForResolution, obj: Record<string, unknown> | null, depth = 0) => {
    if (!obj || depth > 2) return;
    for (const [key, rawVal] of Object.entries(obj)) {
      const mapped = PAYLOAD_KEY_TO_DOMAIN[key];
      if (mapped) {
        const effectiveDomain = key === "partyId" ? resolveContextualPartyDomain(obj, row) : mapped;
        const aliasKey = effectiveDomain !== mapped ? auditRefKey(mapped, String(rawVal ?? "")) : undefined;
        if (Array.isArray(rawVal)) {
          for (const item of rawVal.slice(0, 12)) {
            const id = parsePositiveId(item);
            if (id) addRef(row.id, effectiveDomain, id, effectiveDomain !== mapped ? auditRefKey(mapped, id) : undefined);
          }
        } else {
          const id = parsePositiveId(rawVal);
          if (id) addRef(row.id, effectiveDomain, id, aliasKey);
        }
        continue;
      }
      if ((key === "sources" || key === "target") && rawVal && typeof rawVal === "object") {
        if (Array.isArray(rawVal)) {
          for (const entry of rawVal.slice(0, 8)) {
            if (entry && typeof entry === "object" && !Array.isArray(entry)) {
              scanObject(row, entry as Record<string, unknown>, depth + 1);
            }
          }
        } else {
          const targetObj = rawVal as Record<string, unknown>;
          const targetDomain = typeof targetObj.entityType === "string" ? entityTypeToDomain(targetObj.entityType) : null;
          const targetId = parsePositiveId(targetObj.entityId);
          if (targetDomain && targetId) addRef(row.id, targetDomain, targetId);
          scanObject(row, targetObj, depth + 1);
        }
      }
    }
  };

  for (const row of rows) {
    const targetDomain = entityTypeToDomain(row.entityType);
    const targetId = parsePositiveId(row.entityId);
    if (targetDomain && targetId) {
      addRef(row.id, targetDomain, targetId);
    }
    scanObject(row, unwrapJsonObject(row.oldValue));
    scanObject(row, unwrapJsonObject(row.newValue));
  }

  const idsOf = (domain: AuditRefDomain): number[] => Array.from(domainIds.get(domain) ?? []);
  const globalMap = new Map<string, string>();
  const put = (domain: AuditRefDomain, id: number, label: string | null | undefined) => {
    const clean = label?.trim();
    if (clean) globalMap.set(auditRefKey(domain, id), clean);
  };

  await Promise.all([
    (async () => {
      const ids = idsOf("party");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: deliveryParties.id, name: deliveryParties.name }).from(deliveryParties).where(inArray(deliveryParties.id, ids)),
      );
      for (const r of list) put("party", Number(r.id), r.name);
    })(),
    (async () => {
      const ids = idsOf("invoice");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db
          .select({ id: invoices.id, num: invoices.invoiceNumber, contact: invoices.contactName, custName: customers.name })
          .from(invoices)
          .leftJoin(customers, eq(invoices.customerId, customers.id))
          .where(branchGuard(invoices, inArray(invoices.id, ids))),
      );
      for (const r of list) {
        const who = (r.contact || r.custName || "").trim();
        put("invoice", Number(r.id), who ? `${r.num} (${who})` : r.num);
      }
    })(),
    (async () => {
      const ids = idsOf("consignment");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db
          .select({
            id: deliveryConsignments.id,
            num: deliveryConsignments.consignmentNumber,
            recipient: deliveryConsignments.recipientName,
            partyName: deliveryParties.name,
          })
          .from(deliveryConsignments)
          .leftJoin(deliveryParties, eq(deliveryConsignments.partyId, deliveryParties.id))
          .where(branchGuard(deliveryConsignments, inArray(deliveryConsignments.id, ids))),
      );
      for (const r of list) {
        const meta = [r.recipient?.trim(), r.partyName?.trim()].filter(Boolean).join(" · ");
        put("consignment", Number(r.id), meta ? `${r.num} (${meta})` : r.num);
      }
    })(),
    (async () => {
      const ids = idsOf("fulfillmentRequest");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db
          .select({ id: fulfillmentRequests.id, num: fulfillmentRequests.requestNumber, recipient: fulfillmentRequests.recipientName })
          .from(fulfillmentRequests)
          .where(branchGuard(fulfillmentRequests, inArray(fulfillmentRequests.id, ids))),
      );
      for (const r of list) {
        const who = r.recipient?.trim();
        const rawNum = r.num?.trim() ?? "";
        // FR-1-c402c0a447553e0098e5 هو مفتاح داخلي ستيني؛ نعرض رقم الطلب المختصر #id مع اسم المستلم بوضوح.
        const humanNum = /^FR-\d+-[0-9a-f]{12,}$/i.test(rawNum) || rawNum.length > 18 ? `#${r.id}` : rawNum || `#${r.id}`;
        put("fulfillmentRequest", Number(r.id), who ? `${humanNum} — ${who}` : humanNum);
      }
    })(),
    (async () => {
      const ids = idsOf("remittance");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db
          .select({ id: deliveryRemittances.id, num: deliveryRemittances.remittanceNumber, partyName: deliveryParties.name })
          .from(deliveryRemittances)
          .leftJoin(deliveryParties, eq(deliveryRemittances.partyId, deliveryParties.id))
          .where(branchGuard(deliveryRemittances, inArray(deliveryRemittances.id, ids))),
      );
      for (const r of list) {
        put("remittance", Number(r.id), r.partyName?.trim() ? `${r.num} (${r.partyName.trim()})` : r.num);
      }
    })(),
    (async () => {
      const ids = idsOf("workOrder");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: workOrders.id, num: workOrders.orderNumber, title: workOrders.title }).from(workOrders).where(branchGuard(workOrders, inArray(workOrders.id, ids))),
      );
      for (const r of list) {
        const t = r.title?.trim();
        put("workOrder", Number(r.id), t ? `${r.num} (${t.slice(0, 40)})` : r.num);
      }
    })(),
    (async () => {
      const ids = idsOf("purchaseOrder");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db
          .select({ id: purchaseOrders.id, num: purchaseOrders.poNumber, supName: suppliers.name })
          .from(purchaseOrders)
          .leftJoin(suppliers, eq(purchaseOrders.supplierId, suppliers.id))
          .where(branchGuard(purchaseOrders, inArray(purchaseOrders.id, ids))),
      );
      for (const r of list) {
        put("purchaseOrder", Number(r.id), r.supName?.trim() ? `${r.num} (${r.supName.trim()})` : r.num);
      }
    })(),
    (async () => {
      const ids = idsOf("purchaseReturn");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: purchaseReturns.id, num: purchaseReturns.returnNumber }).from(purchaseReturns).where(branchGuard(purchaseReturns, inArray(purchaseReturns.id, ids))),
      );
      for (const r of list) put("purchaseReturn", Number(r.id), r.num);
    })(),
    (async () => {
      const ids = idsOf("quotation");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: quotations.id, num: quotations.quoteNumber }).from(quotations).where(branchGuard(quotations, inArray(quotations.id, ids))),
      );
      for (const r of list) put("quotation", Number(r.id), r.num);
    })(),
    (async () => {
      const ids = idsOf("receipt");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db
          .select({
            id: receipts.id,
            dir: receipts.direction,
            vNum: receipts.voucherNumber,
            refNum: receipts.referenceNumber,
            party: receipts.counterpartyName,
          })
          .from(receipts)
          .where(branchGuard(receipts, inArray(receipts.id, ids))),
      );
      for (const r of list) {
        const kind = r.dir === "OUT" ? "سند صرف" : "سند قبض";
        const code = r.vNum?.trim() || r.refNum?.trim() || `#${r.id}`;
        const who = r.party?.trim();
        put("receipt", Number(r.id), who ? `${kind} ${code} (${who})` : `${kind} ${code}`);
      }
    })(),
    (async () => {
      const ids = idsOf("customer");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: customers.id, name: customers.name }).from(customers).where(inArray(customers.id, ids)),
      );
      for (const r of list) put("customer", Number(r.id), r.name);
    })(),
    (async () => {
      const ids = idsOf("supplier");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: suppliers.id, name: suppliers.name }).from(suppliers).where(inArray(suppliers.id, ids)),
      );
      for (const r of list) put("supplier", Number(r.id), r.name);
    })(),
    (async () => {
      const ids = idsOf("product");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: products.id, name: products.name }).from(products).where(inArray(products.id, ids)),
      );
      for (const r of list) put("product", Number(r.id), r.name);
    })(),
    (async () => {
      const ids = idsOf("variant");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db
          .select({ id: productVariants.id, vName: productVariants.variantName, sku: productVariants.sku, pName: products.name })
          .from(productVariants)
          .leftJoin(products, eq(productVariants.productId, products.id))
          .where(inArray(productVariants.id, ids)),
      );
      for (const r of list) {
        const sub = r.vName?.trim() || r.sku?.trim();
        put("variant", Number(r.id), [r.pName?.trim(), sub].filter(Boolean).join(" — "));
      }
    })(),
    (async () => {
      const ids = idsOf("branch");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: branches.id, name: branches.name }).from(branches).where(inArray(branches.id, ids)),
      );
      for (const r of list) put("branch", Number(r.id), r.name);
    })(),
    (async () => {
      const ids = idsOf("user");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)),
      );
      for (const r of list) put("user", Number(r.id), r.name);
    })(),
    (async () => {
      const ids = idsOf("employee");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db
          .select({ id: employees.id, first: employees.firstName, father: employees.fatherName, last: employees.lastName })
          .from(employees)
          .where(branchGuard(employees, inArray(employees.id, ids))),
      );
      for (const r of list) {
        put("employee", Number(r.id), [r.first, r.father, r.last].filter(Boolean).join(" "));
      }
    })(),
    (async () => {
      const ids = idsOf("role");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: roles.id, label: roles.label }).from(roles).where(inArray(roles.id, ids)),
      );
      for (const r of list) put("role", Number(r.id), r.label);
    })(),
    (async () => {
      const ids = idsOf("account");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: accounts.id, code: accounts.code, name: accounts.name }).from(accounts).where(inArray(accounts.id, ids)),
      );
      for (const r of list) put("account", Number(r.id), `${r.code} — ${r.name}`);
    })(),
    (async () => {
      const ids = idsOf("stocktake");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: stocktakeSessions.id, code: stocktakeSessions.code, name: stocktakeSessions.name }).from(stocktakeSessions).where(branchGuard(stocktakeSessions, inArray(stocktakeSessions.id, ids))),
      );
      for (const r of list) put("stocktake", Number(r.id), [r.code, r.name].filter(Boolean).join(" — "));
    })(),
    (async () => {
      const ids = idsOf("transfer");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db
          .select({ id: stockTransfers.id, num: stockTransfers.transferNumber })
          .from(stockTransfers)
          .where(
            scopedBranchId == null
              ? inArray(stockTransfers.id, ids)
              : and(
                  inArray(stockTransfers.id, ids),
                  or(eq(stockTransfers.fromBranchId, scopedBranchId), eq(stockTransfers.toBranchId, scopedBranchId)),
                ),
          ),
      );
      for (const r of list) put("transfer", Number(r.id), r.num);
    })(),
    (async () => {
      const ids = idsOf("production");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: productionOrders.id, num: productionOrders.docNumber }).from(productionOrders).where(branchGuard(productionOrders, inArray(productionOrders.id, ids))),
      );
      for (const r of list) put("production", Number(r.id), r.num);
    })(),
    (async () => {
      const ids = idsOf("asset");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: fixedAssets.id, code: fixedAssets.code, name: fixedAssets.name }).from(fixedAssets).where(branchGuard(fixedAssets, inArray(fixedAssets.id, ids))),
      );
      for (const r of list) put("asset", Number(r.id), [r.code, r.name].filter(Boolean).join(" — "));
    })(),
    (async () => {
      const ids = idsOf("onlineOrder");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: onlineOrders.id, num: onlineOrders.orderNumber }).from(onlineOrders).where(branchGuard(onlineOrders, inArray(onlineOrders.id, ids))),
      );
      for (const r of list) put("onlineOrder", Number(r.id), r.num);
    })(),
    (async () => {
      const ids = idsOf("reservation");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: reservations.id, num: reservations.reservationNumber }).from(reservations).where(branchGuard(reservations, inArray(reservations.id, ids))),
      );
      for (const r of list) put("reservation", Number(r.id), r.num);
    })(),
    (async () => {
      const ids = idsOf("gift");
      if (!ids.length) return;
      const list = await safeBatch(() =>
        db.select({ id: giftVouchers.id, num: giftVouchers.giftNumber }).from(giftVouchers).where(branchGuard(giftVouchers, inArray(giftVouchers.id, ids))),
      );
      for (const r of list) put("gift", Number(r.id), r.num);
    })(),
  ]);

  for (const [rowId, reqs] of Array.from(rowRequests.entries())) {
    const rowMap: Record<string, string> = {};
    for (const req of reqs) {
      const canonicalKey = auditRefKey(req.domain, req.id);
      const val = globalMap.get(canonicalKey);
      if (val) {
        rowMap[canonicalKey] = val;
        if (req.aliasKey) rowMap[req.aliasKey] = val;
      }
    }
    if (Object.keys(rowMap).length > 0) {
      result.set(rowId, rowMap);
    }
  }

  return result;
}
