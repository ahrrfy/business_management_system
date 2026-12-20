import { eq, inArray, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { getDb } from "../../db";
import { money, toDbMoney } from "../money";
import { MATERIALIZED_RECEIPT_STATUS_SQL } from "../cash/cashAvailability";
import { isSaleCorrectionBookReversalNote } from "../cash/bookReversalNetting";
import { isPotentialCashCustodyRecipient } from "../cash/custodyBlindCount";
import { classifyHrReceipt } from "../hr/receiptClassification";
import { PAY_METHOD_AR, isCashier, rowsOf } from "./helpers";
import {
  expenseStockItems,
  invoiceItems,
  productVariants,
  products,
} from "../../../drizzle/schema";
import type {
  FinancialCellProvenancePayload,
  ProvenanceDocumentRef,
  ProvenanceMovementType,
  ProvenancePartyKind,
  ProvenanceSubItem,
} from "@shared/financialProvenance";
import { computeProvenanceReconciliation } from "@shared/financialProvenance";

export interface MovementRow {
  id: string; // r:NN أو e:NN
  rawId: number;
  source: "RECEIPT" | "EXPENSE";
  direction: "IN" | "OUT";
  amount: string;
  paymentMethod: string;
  paymentMethodLabel: string;
  cashBucket: "DRAWER" | "TREASURY" | null;
  branchId: number | null;
  branchName: string | null;
  description: string | null;
  voucherNumber: string | null;
  status: string | null;
  approvalStatus: string | null;
  approvedAt: string | null;
  shiftId: number | null;
  shiftOwnerId: number | null;
  shiftOwnerName: string | null;
  createdBy: number | null;
  createdByName: string | null;
  partyType: string | null;
  partyId: number | null;
  partyName: string | null;
  approvedBy: number | null;
  approvedByName: string | null;
  referenceNumber: string | null;
  invoiceId: number | null;
  invoiceNumber: string | null;
  workOrderId: number | null;
  workOrderNumber: string | null;
  reservationId: number | null;
  expenseId: number | null;
  expensePayee: string | null;
  expenseCategory: string | null;
  costCenter: string | null;
  ledgerEntryId: number | null;
  documentDate: string | null;
  integrityWarnings: string[];
  createdAt: string;
  provenance?: FinancialCellProvenancePayload;
}

export async function getRecentMovements(
  input: {
    branchId?: number;
    limit?: number;
    from?: string;
    to?: string;
    offset?: number;
  },
  scope: {
    scopedBranchId: number | null;
    /** Server-authored: a user ID means OWN; explicit null means BRANCH. */
    scopedOwnerId?: number | null;
    role: string;
    userId?: number;
    actorBranchId?: number | null;
    operationPolicyEnabled?: boolean;
    canAcceptHandover?: boolean;
  },
): Promise<MovementRow[]> {
  const db = getDb();
  if (!db) return [];

  const effectiveBranch = scope.scopedBranchId ?? input.branchId ?? null;
  // الحدّ ١٠١ لا ١٠٠: الراوتر يطلب limit+1 داخلياً لاكتشاف hasMore (سقفه الظاهر للعميل ١٠٠) —
  // لولا هامش الواحد لَسقط طلبٌ بـlimit=100 صامتاً إلى الافتراضي ٢٠ عند تجاوزه هذا الحدّ.
  const limit =
    input.limit && input.limit > 0 && input.limit <= 101 ? input.limit : 20;
  const offset =
    input.offset && input.offset > 0 ? Math.floor(input.offset) : 0;
  const branchFilterR =
    effectiveBranch != null ? sql`AND r.branchId = ${effectiveBranch}` : sql``;
  const branchFilterE =
    effectiveBranch != null ? sql`AND e.branchId = ${effectiveBranch}` : sql``;
  // زمن الحركة النقدية = approvedAt لطلبات اعتماد فصل المهام، وcreatedAt للحركات الفورية.
  // طلب D1 اعتُمِد D2 يجب أن يظهر في D2، لا بأثر رجعي في يوم إنشائه.
  const innerLimit = limit + offset;
  const fromFilterR = input.from
    ? sql`AND r.cashEventAt >= ${input.from}`
    : sql``;
  const toFilterR = input.to
    ? sql`AND r.cashEventAt < DATE_ADD(${input.to}, INTERVAL 1 DAY)`
    : sql``;
  const fromFilterE = input.from
    ? sql`AND e.createdAt >= ${input.from}`
    : sql``;
  const toFilterE = input.to
    ? sql`AND e.createdAt < DATE_ADD(${input.to}, INTERVAL 1 DAY)`
    : sql``;
  // السياسة الجديدة توسّع النطاق بقرار BRANCH صريح، لا بمجرّد تفعيلها.
  // عند غياب النطاق الداخلي نحتفظ بعزل المستخدم بدل فتح سجل الفرع.
  const legacyCashier = scope.operationPolicyEnabled !== true && isCashier(scope.role);
  const drawerOwnerId = scope.operationPolicyEnabled === true
    ? scope.scopedOwnerId === undefined ? scope.userId : scope.scopedOwnerId
    : legacyCashier ? scope.userId : null;
  if (scope.operationPolicyEnabled === true && drawerOwnerId === undefined) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تحديد نطاق سجل الحركات النقدية",
        why: "لم تُحدّد هوية صاحب السجل أو صلاحية الاطلاع على الفرع",
        doThis: "أعد تسجيل الدخول أو اطلب من الإدارة مراجعة نطاق صلاحيتك",
      }),
    });
  }
  const ownDrawer = legacyCashier || drawerOwnerId != null;
  // ⚠️ أسماء أعمدة DB الخام: receipts.cashBucket / expenses.expenseCashBucket.
  const bucketFilterR = ownDrawer
    ? sql`AND (r.cashBucket = 'DRAWER' OR r.cashBucket IS NULL)`
    : sql``;
  const bucketFilterE = ownDrawer
    ? sql`AND (e.expenseCashBucket = 'DRAWER' OR e.expenseCashBucket IS NULL)`
    : sql``;
  // عزل درج الكاشير (تدقيق ١٧/٧): كان الكاشير يرى حركات دروج زملائه في الفرع نفسه (مبالغ + أرقام
  // سندات + مصروفات لم يُنشئها). درجُه = ورديّاتُه ⇒ نقصره على حركات ورديّةٍ يملكها هو (shiftId).
  const ownShiftR = drawerOwnerId != null
    ? sql`AND r.shiftId IN (SELECT s.id FROM shifts s WHERE s.userId = ${drawerOwnerId})`
    : sql``;
  const ownShiftE = drawerOwnerId != null
    ? sql`AND e.shiftId IN (SELECT s.id FROM shifts s WHERE s.userId = ${drawerOwnerId})`
    : sql``;

  // العد الأعمى P1: سند OUT المكتمل يحمل المبلغ نفسه والمرجع/الوردية اللذين يراهما
  // المستلم في طابور العهدة. لذلك إخفاء سند IN المعلّق وحده لا يكفي؛ يمكن ربط الصفين
  // فوراً. نستبعد سند المصدر نفسه من سجل الحركات لكل مستخدم صالح للاستلام في الفرع
  // إلى أن يُثبَّت أول cashCustodyCount (MATCHED أو VARIANCE_OPEN).
  const protectBlindCount =
    scope.userId != null &&
    isPotentialCashCustodyRecipient(
      {
        userId: scope.userId,
        role: scope.role,
        branchId: scope.actorBranchId ?? null,
        operationPolicyEnabled: scope.operationPolicyEnabled,
        canAcceptHandover: scope.canAcceptHandover,
      },
      {
        branchId: scope.actorBranchId ?? null,
        handedOverByUserId: null,
        shiftOwnerUserId: null,
      },
    );
  const blindCountFilterR = protectBlindCount
    ? sql`AND NOT (
        r.direction = 'OUT'
        AND r.paymentMethod = 'CASH'
        AND r.cashBucket = 'DRAWER'
        AND (
          r.refNorm LIKE 'CH-%'
          OR r.refNorm LIKE 'CD-%'
        )
        AND r.branchId = ${scope.actorBranchId}
        AND (r.createdBy IS NULL OR r.createdBy <> ${scope.userId})
        AND (
          r.shiftId IS NULL
          OR EXISTS (
            SELECT 1
            FROM shifts s
            WHERE s.id = r.shiftId
              AND (s.userId IS NULL OR s.userId <> ${scope.userId})
          )
        )
        AND EXISTS (
          SELECT 1
          FROM accountingEntries custodyEvidence
          WHERE custodyEvidence.receiptId = r.id
            AND custodyEvidence.entryType IN ('CASH_TRANSFER_OUT', 'CASH_HANDOVER')
            AND custodyEvidence.branchId = r.branchId
            AND custodyEvidence.amount = r.amount
        )
        AND (
          SELECT COUNT(*)
          FROM accountingEntries custodyEvidence
          WHERE custodyEvidence.receiptId = r.id
            AND custodyEvidence.entryType IN ('CASH_TRANSFER_OUT', 'CASH_HANDOVER')
        ) = 1
        AND EXISTS (
          SELECT 1
          FROM receipts pendingCustody
          WHERE pendingCustody.branchId = r.branchId
            AND pendingCustody.cashBucket = 'TREASURY'
            AND pendingCustody.paymentMethod = 'CASH'
            AND pendingCustody.receiptApprovalStatus = 'APPROVED'
            AND pendingCustody.receiptStatus = 'PENDING'
            AND pendingCustody.refNorm = r.refNorm
            AND pendingCustody.direction = 'IN'
            AND pendingCustody.voucherNumber IS NULL
            AND pendingCustody.invoiceId IS NULL
            AND pendingCustody.workOrderId IS NULL
            AND pendingCustody.reservationId IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM cashCustodyCounts firstCount
              WHERE firstCount.treasuryReceiptId = pendingCustody.id
            )
        )
      )`
    : sql``;

  const rows = rowsOf(
    await db.execute(sql`
      (
        SELECT
          CONCAT('r:', r.id) AS id,
          r.id AS rawId,
          'RECEIPT' AS source,
          r.direction AS direction,
          CAST(r.amount AS CHAR) AS amount,
          r.paymentMethod AS paymentMethod,
          r.cashBucket AS cashBucket,
          r.branchId AS branchId,
          b.name AS branchName,
          COALESCE(ex.description, r.description) AS description,
          r.voucherNumber AS voucherNumber,
          r.receiptStatus AS status,
          r.receiptApprovalStatus AS approvalStatus,
          r.approvedAt AS approvedAt,
          r.shiftId AS shiftId,
          s.userId AS shiftOwnerId,
          su.name AS shiftOwnerName,
          r.createdBy AS createdBy,
          cu.name AS createdByName,
          r.voucherPartyType AS partyType,
          r.partyId AS partyId,
          CASE
            WHEN r.voucherPartyType = 'CUSTOMER' THEN cust.name
            WHEN r.voucherPartyType = 'SUPPLIER' THEN supp.name
            ELSE r.counterpartyName
          END AS partyName,
          r.approvedBy AS approvedBy,
          au.name AS approvedByName,
          COALESCE(ex.referenceNumber, r.referenceNumber) AS referenceNumber,
          r.invoiceId AS invoiceId,
          inv.invoiceNumber AS invoiceNumber,
          r.workOrderId AS workOrderId,
          wo.orderNumber AS workOrderNumber,
          r.reservationId AS reservationId,
          ex.id AS expenseId,
          ex.payee AS expensePayee,
          ex.expenseCategory AS expenseCategory,
          ex.costCenter AS costCenter,
          (SELECT ae.id FROM accountingEntries ae WHERE ae.receiptId = r.id ORDER BY ae.id DESC LIMIT 1) AS ledgerEntryId,
          r.internalNote AS internalNote,
          (SELECT pae.payrollAccountingEventKind FROM payrollAccountingEvents pae WHERE pae.receiptId = r.id ORDER BY pae.id DESC LIMIT 1) AS payrollEventKind,
          COALESCE(ex.expenseDate, r.voucherDate, DATE(r.createdAt)) AS documentDate,
          r.cashEventAt AS createdAt
        FROM (
          SELECT r.id
          FROM receipts r
          WHERE r.receiptApprovalStatus = 'APPROVED'
            AND r.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
            ${branchFilterR}
            ${fromFilterR}
            ${toFilterR}
            ${bucketFilterR}
            ${ownShiftR}
            ${blindCountFilterR}
          ORDER BY r.cashEventAt DESC, r.id DESC
          LIMIT ${innerLimit}
        ) top_r
        INNER JOIN receipts r ON r.id = top_r.id
        LEFT JOIN branches b ON b.id = r.branchId
        LEFT JOIN expenses ex ON ex.receiptId = r.id
        LEFT JOIN users cu ON cu.id = r.createdBy
        LEFT JOIN customers cust ON r.voucherPartyType = 'CUSTOMER' AND cust.id = r.partyId
        LEFT JOIN suppliers supp ON r.voucherPartyType = 'SUPPLIER' AND supp.id = r.partyId
        LEFT JOIN invoices inv ON inv.id = r.invoiceId
        LEFT JOIN workOrders wo ON wo.id = r.workOrderId
        LEFT JOIN users au ON au.id = r.approvedBy
        LEFT JOIN shifts s ON s.id = r.shiftId
        LEFT JOIN users su ON su.id = s.userId
        ORDER BY r.cashEventAt DESC, r.id DESC
        LIMIT ${innerLimit}
      )
      UNION ALL
      (
        SELECT
          CONCAT('e:', e.id) AS id,
          e.id AS rawId,
          'EXPENSE' AS source,
          'OUT' AS direction,
          CAST(e.amount AS CHAR) AS amount,
          e.expensePaymentMethod AS paymentMethod,
          e.expenseCashBucket AS cashBucket,
          e.branchId AS branchId,
          b.name AS branchName,
          e.description AS description,
          NULL AS voucherNumber,
          e.expenseStatus AS status,
          NULL AS approvalStatus,
          NULL AS approvedAt,
          e.shiftId AS shiftId,
          s.userId AS shiftOwnerId,
          su.name AS shiftOwnerName,
          e.createdBy AS createdBy,
          cu.name AS createdByName,
          'OTHER' AS partyType,
          NULL AS partyId,
          e.payee AS partyName,
          NULL AS approvedBy,
          NULL AS approvedByName,
          e.referenceNumber AS referenceNumber,
          NULL AS invoiceId,
          NULL AS invoiceNumber,
          NULL AS workOrderId,
          NULL AS workOrderNumber,
          NULL AS reservationId,
          e.id AS expenseId,
          e.payee AS expensePayee,
          e.expenseCategory AS expenseCategory,
          e.costCenter AS costCenter,
          (SELECT ae.id FROM accountingEntries ae WHERE ae.dedupeKey = CONCAT(e.expenseStockReason, ':', e.id) ORDER BY ae.id DESC LIMIT 1) AS ledgerEntryId,
          NULL AS internalNote,
          NULL AS payrollEventKind,
          e.expenseDate AS documentDate,
          e.createdAt AS createdAt
        FROM (
          SELECT e.id
          FROM expenses e
          WHERE e.expenseStatus = 'ACTIVE'
            AND e.receiptId IS NULL
            ${branchFilterE}
            ${fromFilterE}
            ${toFilterE}
            ${bucketFilterE}
            ${ownShiftE}
          ORDER BY e.createdAt DESC, e.id DESC
          LIMIT ${innerLimit}
        ) top_e
        INNER JOIN expenses e ON e.id = top_e.id
        LEFT JOIN branches b ON b.id = e.branchId
        LEFT JOIN users cu ON cu.id = e.createdBy
        LEFT JOIN shifts s ON s.id = e.shiftId
        LEFT JOIN users su ON su.id = s.userId
        ORDER BY e.createdAt DESC, e.id DESC
        LIMIT ${innerLimit}
      )
      ORDER BY createdAt DESC, rawId DESC
      LIMIT ${limit} OFFSET ${offset}
    `),
  );

  const invoiceIds = Array.from(
    new Set(
      rows
        .map((r) => (r.invoiceId != null ? Number(r.invoiceId) : null))
        .filter((id): id is number => id != null && !Number.isNaN(id) && id > 0),
    ),
  );

  const expenseIds = Array.from(
    new Set(
      rows
        .map((r) => (r.expenseId != null ? Number(r.expenseId) : null))
        .filter((id): id is number => id != null && !Number.isNaN(id) && id > 0),
    ),
  );

  const invoiceItemMap = new Map<number, ProvenanceSubItem[]>();
  if (invoiceIds.length > 0) {
    const items = await db
      .select({
        invoiceId: invoiceItems.invoiceId,
        id: invoiceItems.id,
        name: sql<string>`COALESCE(${invoiceItems.itemNameSnapshot}, ${products.name})`,
        quantity: invoiceItems.quantity,
        unitPrice: invoiceItems.unitPrice,
        total: invoiceItems.total,
      })
      .from(invoiceItems)
      .leftJoin(productVariants, eq(productVariants.id, invoiceItems.variantId))
      .leftJoin(products, eq(products.id, productVariants.productId))
      .where(inArray(invoiceItems.invoiceId, invoiceIds));

    for (const it of items) {
      const invId = Number(it.invoiceId);
      const list = invoiceItemMap.get(invId) ?? [];
      list.push({
        id: it.id,
        label: it.name || "بند فاتورة",
        amount: toDbMoney(money(it.total ?? 0)),
        quantity: it.quantity != null ? Number(it.quantity) : undefined,
        unitPrice: it.unitPrice != null ? toDbMoney(money(it.unitPrice)) : undefined,
        type: "item",
      });
      invoiceItemMap.set(invId, list);
    }
  }

  const expenseStockItemMap = new Map<number, ProvenanceSubItem[]>();
  if (expenseIds.length > 0) {
    const stockItems = await db
      .select({
        expenseId: expenseStockItems.expenseId,
        id: expenseStockItems.id,
        name: products.name,
        quantity: expenseStockItems.quantity,
        unitCost: expenseStockItems.unitCost,
        lineCost: expenseStockItems.lineCost,
      })
      .from(expenseStockItems)
      .leftJoin(productVariants, eq(productVariants.id, expenseStockItems.variantId))
      .leftJoin(products, eq(products.id, productVariants.productId))
      .where(inArray(expenseStockItems.expenseId, expenseIds));

    for (const it of stockItems) {
      const expId = Number(it.expenseId);
      const list = expenseStockItemMap.get(expId) ?? [];
      list.push({
        id: it.id,
        label: it.name || "مادة مخزنية مستهلكة",
        amount: toDbMoney(money(it.lineCost ?? 0)),
        quantity: it.quantity != null ? Number(it.quantity) : undefined,
        unitPrice: it.unitCost != null ? toDbMoney(money(it.unitCost)) : undefined,
        type: "stock_item",
      });
      expenseStockItemMap.set(expId, list);
    }
  }

  return rows.map((r) => {
    const cashBucket =
      r.cashBucket === "TREASURY"
        ? "TREASURY"
        : r.cashBucket === "DRAWER"
          ? "DRAWER"
          : null;
    const paymentMethod = String(r.paymentMethod ?? "");
    const shiftId = r.shiftId == null ? null : Number(r.shiftId);
    const warnings: string[] = [];
    if (!String(r.description ?? "").trim())
      warnings.push("DESCRIPTION_MISSING");
    if (r.source === "RECEIPT" && r.createdBy == null)
      warnings.push("ACTOR_MISSING");
    if (paymentMethod === "CASH" && cashBucket == null)
      warnings.push("CASH_SOURCE_MISSING");
    if (cashBucket === "DRAWER" && shiftId == null)
      warnings.push("DRAWER_WITHOUT_SHIFT");
    if (cashBucket === "TREASURY" && shiftId != null)
      warnings.push("TREASURY_WITH_SHIFT");
    if (r.source === "RECEIPT" && r.ledgerEntryId == null)
      warnings.push("LEDGER_ENTRY_MISSING");

    const asIso = (value: unknown) =>
      value == null
        ? null
        : value instanceof Date
          ? value.toISOString()
          : String(value);
    const asId = (value: unknown) => (value == null ? null : Number(value));

    const invoiceId = asId(r.invoiceId);
    const expenseId = asId(r.expenseId);
    const invItems = invoiceId != null ? invoiceItemMap.get(invoiceId) : undefined;
    const expStockItems = expenseId != null ? expenseStockItemMap.get(expenseId) : undefined;

    const hrClass =
      r.source === "RECEIPT"
        ? classifyHrReceipt({
            direction: r.direction == null ? null : String(r.direction),
            voucherNumber: r.voucherNumber == null ? null : String(r.voucherNumber),
            referenceNumber: r.referenceNumber == null ? null : String(r.referenceNumber),
            internalNote: r.internalNote == null ? null : String(r.internalNote),
            payrollEventKind: r.payrollEventKind == null ? null : String(r.payrollEventKind),
          })
        : null;

    let movementType: ProvenanceMovementType = "revenue";
    if (hrClass) {
      if (hrClass.kind === "SPOT_BONUS") {
        movementType = "expense";
      } else if (hrClass.kind === "ADVANCE_REPAYMENT") {
        movementType = "collection";
      } else if (
        hrClass.kind === "PAYROLL_SALARY_RETURN" ||
        hrClass.kind === "PAYROLL_REMITTANCE_RETURN" ||
        hrClass.kind === "SPOT_BONUS_RETURN" ||
        hrClass.kind === "SHIFT_VARIANCE"
      ) {
        movementType = "difference";
      } else {
        movementType = "delivery";
      }
    } else if (r.direction === "OUT") {
      const refUpper = String(r.referenceNumber ?? "").trim().toUpperCase();
      const isCustomerRefundOrBookReversal =
        isSaleCorrectionBookReversalNote(
          r.internalNote == null ? null : String(r.internalNote),
        ) ||
        (expenseId == null &&
          !r.voucherNumber &&
          (invoiceId != null ||
            r.workOrderId != null ||
            r.reservationId != null ||
            refUpper.startsWith("DRF-REFUND-")));
      movementType =
        r.partyType === "SUPPLIER"
          ? "delivery"
          : isCustomerRefundOrBookReversal
            ? "difference"
            : "expense";
    } else {
      movementType =
        r.partyType === "CUSTOMER" && invoiceId == null
          ? "collection"
          : "revenue";
    }

    const docRefs: ProvenanceDocumentRef[] = [];
    if (r.voucherNumber) {
      docRefs.push({
        docType: "voucher",
        docNumber: String(r.voucherNumber),
        date: asIso(r.documentDate),
      });
    }
    if (invoiceId != null) {
      const invDocNumber = r.invoiceNumber ?? (invoiceId ? `INV#${invoiceId}` : null);
      if (invDocNumber) {
        docRefs.push({
          docType: "invoice",
          docNumber: invDocNumber,
          docId: invoiceId,
          date: asIso(r.documentDate),
        });
      }
    }
    if (r.workOrderId != null) {
      const woId = Number(r.workOrderId);
      const woDocNumber = r.workOrderNumber ?? (woId ? `WO#${woId}` : null);
      if (woDocNumber) {
        docRefs.push({
          docType: "work_order",
          docNumber: woDocNumber,
          docId: woId,
          date: asIso(r.documentDate),
        });
      }
    }
    if (r.referenceNumber && invoiceId == null) {
      docRefs.push({
        docType: "receipt",
        docNumber: String(r.referenceNumber),
        date: asIso(r.documentDate),
      });
    }
    if (expenseId != null) {
      docRefs.push({
        docType: "expense",
        docNumber: `EXP-${expenseId}`,
        docId: expenseId,
        date: asIso(r.documentDate),
      });
    }

    const rowAmount = toDbMoney(money(r.amount ?? 0));
    let subItems: ProvenanceSubItem[] = [];

    if (invItems && invItems.length > 0) {
      const invSum = invItems.reduce((acc, it) => acc.plus(money(it.amount)), money(0));
      if (invSum.sub(money(rowAmount)).abs().lte(0.005)) {
        subItems = invItems;
      } else {
        subItems = [
          {
            id: `alloc-${r.id}`,
            label: `دفعة مقبوضة على الفاتورة ${r.invoiceNumber ? `#${r.invoiceNumber}` : (invoiceId ? `INV#${invoiceId}` : "")}`,
            amount: rowAmount,
            note: `إجمالي بنود الفاتورة (${invItems.length} صنف): ${toDbMoney(invSum)} د.ع`,
          },
        ];
      }
    } else if (expStockItems && expStockItems.length > 0) {
      const stockSum = expStockItems.reduce((acc, it) => acc.plus(money(it.amount)), money(0));
      if (stockSum.sub(money(rowAmount)).abs().lte(0.005)) {
        subItems = expStockItems;
      } else {
        subItems = [
          {
            id: `stock-alloc-${r.id}`,
            label: `مصروف مواد مخزنية مستهلكة`,
            amount: rowAmount,
            note: `إجمالي بنود المواد (${expStockItems.length} صنف): ${toDbMoney(stockSum)} د.ع`,
          },
        ];
      }
    } else {
      subItems = [
        {
          id: String(r.id),
          label: r.description
            ? String(r.description)
            : r.source === "EXPENSE"
              ? "مصروف تشغيلي"
              : "حركة مقبوضات نقدية",
          amount: rowAmount,
        },
      ];
    }

    const reconciliation = computeProvenanceReconciliation(rowAmount, subItems);

    const provenance: FinancialCellProvenancePayload = {
      movementType,
      title: r.description
        ? String(r.description)
        : hrClass
          ? hrClass.label
          : r.source === "EXPENSE"
            ? "سند صرف / مصروف"
            : "إيصال قبض",
      totalAmount: rowAmount,
      party: r.partyName
        ? {
            name: String(r.partyName),
            kind: hrClass
              ? hrClass.partyKind
              : ((r.partyType?.toLowerCase() as ProvenancePartyKind) || "entity"),
            id: asId(r.partyId),
          }
        : r.expensePayee
          ? {
              name: String(r.expensePayee),
              kind: "beneficiary",
            }
          : null,
      documentRef: docRefs[0] ?? null,
      docRefs,
      category: hrClass
        ? hrClass.shortCategory
        : r.expenseCategory
          ? String(r.expenseCategory)
          : r.partyType
            ? String(r.partyType)
            : null,
      classification: hrClass ? hrClass.label : undefined,
      paymentMethod,
      cashBucket,
      actorName: r.createdByName ? String(r.createdByName) : null,
      actor: r.createdByName
        ? { name: String(r.createdByName), id: asId(r.createdBy) }
        : null,
      branchName: r.branchName ? String(r.branchName) : null,
      notes: r.description ? String(r.description) : null,
      subItems,
      reconciliation,
    };

    return {
      id: String(r.id),
      rawId: Number(r.rawId),
      source: r.source === "EXPENSE" ? "EXPENSE" : "RECEIPT",
      direction: r.direction === "OUT" ? "OUT" : "IN",
      amount: rowAmount,
      paymentMethod,
      paymentMethodLabel: PAY_METHOD_AR[paymentMethod] ?? paymentMethod,
      cashBucket,
      branchId: asId(r.branchId),
      branchName: r.branchName == null ? null : String(r.branchName),
      description: r.description == null ? null : String(r.description),
      voucherNumber: r.voucherNumber == null ? null : String(r.voucherNumber),
      status: r.status == null ? null : String(r.status),
      approvalStatus:
        r.approvalStatus == null ? null : String(r.approvalStatus),
      approvedAt: asIso(r.approvedAt),
      shiftId,
      shiftOwnerId: asId(r.shiftOwnerId),
      shiftOwnerName:
        r.shiftOwnerName == null ? null : String(r.shiftOwnerName),
      createdBy: asId(r.createdBy),
      createdByName: r.createdByName == null ? null : String(r.createdByName),
      partyType: r.partyType == null ? null : String(r.partyType),
      partyId: asId(r.partyId),
      partyName: r.partyName == null ? null : String(r.partyName),
      approvedBy: asId(r.approvedBy),
      approvedByName:
        r.approvedByName == null ? null : String(r.approvedByName),
      referenceNumber:
        r.referenceNumber == null ? null : String(r.referenceNumber),
      invoiceId,
      invoiceNumber: r.invoiceNumber == null ? null : String(r.invoiceNumber),
      workOrderId: asId(r.workOrderId),
      workOrderNumber:
        r.workOrderNumber == null ? null : String(r.workOrderNumber),
      reservationId: asId(r.reservationId),
      expenseId,
      expensePayee: r.expensePayee == null ? null : String(r.expensePayee),
      expenseCategory:
        r.expenseCategory == null ? null : String(r.expenseCategory),
      costCenter: r.costCenter == null ? null : String(r.costCenter),
      ledgerEntryId: asId(r.ledgerEntryId),
      documentDate: asIso(r.documentDate),
      integrityWarnings: warnings,
      createdAt: asIso(r.createdAt) ?? "",
      provenance,
    };
  });
}
