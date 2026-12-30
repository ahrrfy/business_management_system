import { prepareSupplierBookVoucherTx } from "../purchase/supplierBookSettlement";
// إنشاء سند قبض/صرف مستقلّ ذرّياً (Maker-Checker + idempotency).
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { prepareSupplierAdvanceRefundTx, applySupplierAdvanceRefundTx, assertSupplierAdvanceRefundReplayTx, assertAdvanceOriginalCancellationTx } from "../purchase/advanceRefund";
import { isDeadInvoice } from "@shared/predicates";
import { allocateVoucherToInvoiceTx } from "./invoiceAllocation";
import { assertNoNativeSupplierDebtForGenericPaymentTx } from "./supplierNativePaymentGuard";
import { assertSupplierVoucherReplayTx, createSupplierVoucherSettlementTx, prepareSupplierVoucherSettlementTx, withSupplierBookVoucherTx, supplierScopeNeedsBookGateTx, recordSupplierBookVoucherMarkerTx } from "./supplierSettlement";
import { settleCustomerReceiptTx, consumeCustomerReceiptCreditTx } from "../customerReceiptSettlement";
import { and, eq, inArray } from "drizzle-orm";
import {
  auditLogs,
  customers,
  deliveryParties,
  externalPaymentAttempts,
  invoices,
  receipts,
  suppliers,
} from "../../../drizzle/schema";
import { extractInsertId } from "../../lib/insertId";
import {
  checkIdempotency,
  findIdempotentRefId,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import {
  adjustCustomerBalance,
  adjustDeliveryBalance,
  adjustSupplierBalance,
  postEntry,
} from "../ledgerService";
import { appendDeliveryLedgerEntry } from "../delivery/lifecycle";
import { baghdadToday, todayUtcDate, utcDayStart } from "../businessDay";
import { money, toDbMoney } from "../money";
import { assertPeriodOpen } from "../periodLockService";
import { lockBranchMonthCloseGate } from "../reports/monthCloseGate";
import { openShiftIdTx, shiftIdForCashTx } from "../shiftService";
import {
  assertNonPhysicalOutReceipt,
  lockMaterializedCashReceiptSourceForWrite,
  type LockedCashSource,
} from "../cash/cashAvailability";
import { assertInboundPaymentMethodEnabled } from "../inboundPaymentPolicy";
import {
  consumeExternalReceiptAllocationsTx,
  lockConfirmedExternalPaymentAttempt,
} from "../posExternalPayment";
import type { Tx } from "../../db";
import { type Actor, enqueuePostCommit, withTx } from "../tx";
import { notifyApprovalPendingByReceipt } from "../approvalEventNotifier";
import {
  computeSignature,
  nextVoucherNumber,
  validateCategory,
} from "./helpers";
import { loadVoucherCategoryForPosting } from "./categoryAccounting";
import { voucherPostingPlan } from "./posting";
import type { VoucherCategoryPostingRole } from "@shared/voucherCategoryAccounting";
import { withMysqlDeadlockRetry } from "./deadlockRetry";
import type { VoucherInput, VoucherResult } from "./types";
import { createHash } from "node:crypto";
import { voucherApprovalTrigger } from "@shared/approvalTriggers";
import { planApproval, resolveApprovalActor } from "../approval/ownerGate";
import { loadCurrentOperationalAuthorityTx } from "../authorization/currentOperationalAuthority";
import { isPaymentVoucherWithinCap } from "@shared/atomicPermissions";
import { logAuditTx } from "../auditService";
import {
  isCanonicalPurchaseUsdSystemPaymentRequest,
  PURCHASE_USD_REFERENCE_PREFIX,
  type PurchaseSupplierUsdSystemPaymentRequest,
} from "../purchase/usdSettlementRequest";

const SYSTEM_REQUEST_PREFIX = "@SYSTEM_PAYMENT_REQUEST:";
const SYSTEM_REFERENCE_PREFIXES = [
  "ASSET-ACQ-",
  "ASSET-REACQ-",
  "ASSET-MAINT-",
  "ASSET-SUP-SETTLE-",
  "PO-PAY-",
  PURCHASE_USD_REFERENCE_PREFIX,
  "SHIP-",
  "EXCHANGE-IQD-DEP-",
  "DIGITAL-WALLET-DEP-",
  "CANCEL-VCH-",
  "TERM-SETTLEMENT-",
  "EMP-ADV-",
  "EMP-BONUS:",
  "EMP-LEAVE-ENC:",
  "EMP-LEAVE-ENC-RETURN:",
  "COMM-RUN-",
  "ACCRUAL-REFUND-",
] as const;

export function isSystemPaymentReference(
  reference: string | null | undefined,
): boolean {
  return (
    !!reference &&
    SYSTEM_REFERENCE_PREFIXES.some((prefix) => reference.startsWith(prefix))
  );
}

/** Fail-closed envelope detection only; callers must still parse and validate the canonical payload. */
export function hasSystemPaymentRequestEnvelope(
  note: string | null | undefined,
): boolean {
  return note?.startsWith(SYSTEM_REQUEST_PREFIX) === true;
}

export type TerminationSettlementSystemPaymentRequest = {
  kind: "TERMINATION_SETTLEMENT";
  terminationId: number;
  employeeId: number;
  expectedAmount: string;
  /** Monotonic request-issue sequence, serialized under the termination lock. */
  attempt: number;
  /** The payment-return event that made this repayment payable, or null initially. */
  originReturnEventId: number | null;
  /** Instrument evidence belongs in the signed internal request, never in the system reference. */
  paymentEvidenceReference: string | null;
  settlementSnapshotHash: string;
  obligationId: number;
  cashBucket?: "TREASURY" | "DRAWER" | null;
  shiftId?: number | null;
};

export type ParsedTerminationSettlementReference = {
  terminationId: number;
  attempt: number;
  originReturnEventId: number | null;
};

const TERMINATION_SETTLEMENT_REFERENCE_RE =
  /^TERM-SETTLEMENT-([1-9]\d*)(?:-REPAY-([1-9]\d*))?-A([1-9]\d*)$/;

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** Parses only the canonical system reference; no evidence or trailing text is accepted. */
export function parseTerminationSettlementReference(
  reference: string | null | undefined,
): ParsedTerminationSettlementReference | null {
  if (!reference) return null;
  const match = TERMINATION_SETTLEMENT_REFERENCE_RE.exec(reference);
  if (!match) return null;
  const terminationId = Number(match[1]);
  const originReturnEventId = match[2] == null ? null : Number(match[2]);
  const attempt = Number(match[3]);
  if (
    !isPositiveSafeInteger(terminationId) ||
    !isPositiveSafeInteger(attempt) ||
    (originReturnEventId != null && !isPositiveSafeInteger(originReturnEventId))
  ) {
    return null;
  }
  return { terminationId, attempt, originReturnEventId };
}

/** Derives the one canonical reference from the typed internal request. */
export function terminationSettlementReference(
  request: Pick<
    TerminationSettlementSystemPaymentRequest,
    "terminationId" | "attempt" | "originReturnEventId"
  >,
): string | null {
  if (
    !isPositiveSafeInteger(request.terminationId) ||
    !isPositiveSafeInteger(request.attempt) ||
    (request.originReturnEventId != null &&
      !isPositiveSafeInteger(request.originReturnEventId))
  ) {
    return null;
  }
  const repayment =
    request.originReturnEventId == null
      ? ""
      : `-REPAY-${request.originReturnEventId}`;
  return `TERM-SETTLEMENT-${request.terminationId}${repayment}-A${request.attempt}`;
}

export type AccrualObligationSystemSource = {
  obligationId: number;
  obligationSourceHash: string;
  beneficiaryType: "SUPPLIER" | "OTHER";
  beneficiaryId: number | null;
  beneficiaryNameSnapshot: string;
  sourceEvidenceReference: string;
};

export type SystemPaymentRequest =
  | ({
      kind: "ASSET_ACQUISITION";
      assetId: number;
    } & AccrualObligationSystemSource)
  | ({
      kind: "ASSET_MAINTENANCE";
      assetId: number;
      maintenanceId: number;
    } & AccrualObligationSystemSource)
  | ({
      kind: "ASSET_SUPPLIER_SETTLEMENT";
      assetId: number;
      supplierId: number;
      expectedAmount: string;
    } & AccrualObligationSystemSource)
  | {
      kind: "PURCHASE_SUPPLIER";
      purchaseOrderId: number;
      requestToken: string;
      expectedAmount: string;
      sourceTotal: string;
      /** غياب الحقل = طلب تاريخي استعمل AP؛ القيمة الجديدة تجمّد حساب التسوية عند الإنشاء. */
      liabilityAccount?: "AP" | "CASH_CLEARING";
    }
  | PurchaseSupplierUsdSystemPaymentRequest
  | ({
      kind: "PURCHASE_SHIPPING";
      purchaseOrderId: number;
      requestToken: string;
      expectedAmount: string;
      sourceShippingTotal: string;
      /** دليل أداة الدفع غير النقدية (مرجع تحويل/صك أو آخر 4 للبطاقة). */
      paymentReference?: string | null;
      fundingSource?: "DRAWER" | "TREASURY";
      shiftId?: number | null;
    } & AccrualObligationSystemSource)
  | {
      kind: "EXCHANGE_IQD_DEPOSIT";
      transactionId: number;
      exchangeHouseId: number;
      expectedAmount: string;
    }
  | {
      kind: "DIGITAL_WALLET_CASH_DEPOSIT";
      transactionId: number;
      walletId: number;
      expectedAmount: string;
    }
  | TerminationSettlementSystemPaymentRequest
  | {
      kind: "ACCRUAL_CORRECTION_REFUND";
      correctionRequestId: number;
      obligationId: number;
      obligationSourceHash: string;
      expectedAmount: string;
      originalSettlementReceiptId: number;
      providerEvidenceReference: string;
    }
  | {
      kind: "EMPLOYEE_ADVANCE";
      employeeId: number;
      branchId: number;
      expectedAmount: string;
      monthlyDeduction: string | null;
      note: string | null;
      sourceClientRequestId: string;
      sourceHash: string;
    }
  | {
      kind: "VOUCHER_CANCELLATION";
      originalReceiptId: number;
      originalCreatorId: number | null;
      originalDirection: "IN" | "OUT";
      originalPaymentMethod: "CASH" | "CARD" | "TRANSFER" | "CHECK" | "WALLET";
      originalReferenceNumber: string | null;
      originalCheckNumber: string | null;
      originalCardLastFour: string | null;
      originalCategoryId: number | null;
      attempt: number;
      priorCancellationReceiptId: number | null;
      reissueReason: string | null;
    };

type EmployeeAdvanceSource = Pick<
  Extract<SystemPaymentRequest, { kind: "EMPLOYEE_ADVANCE" }>,
  | "employeeId"
  | "branchId"
  | "expectedAmount"
  | "monthlyDeduction"
  | "note"
  | "sourceClientRequestId"
>;

export function employeeAdvanceSourceHash(
  source: EmployeeAdvanceSource,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        employeeId: source.employeeId,
        branchId: source.branchId,
        expectedAmount: source.expectedAmount,
        monthlyDeduction: source.monthlyDeduction,
        note: source.note,
        sourceClientRequestId: source.sourceClientRequestId,
      }),
    )
    .digest("hex");
}

export function employeeAdvanceReference(
  request: Extract<SystemPaymentRequest, { kind: "EMPLOYEE_ADVANCE" }>,
): string | null {
  if (
    !isPositiveSafeInteger(request.employeeId) ||
    !isPositiveSafeInteger(request.branchId) ||
    !/^[a-f0-9]{64}$/.test(request.sourceHash) ||
    employeeAdvanceSourceHash(request) !== request.sourceHash
  ) {
    return null;
  }
  return `EMP-ADV-${request.employeeId}-${request.sourceHash.slice(0, 16)}`;
}

function isCanonicalAccrualObligationSystemSource(
  request: AccrualObligationSystemSource,
): boolean {
  return (
    isPositiveSafeInteger(request.obligationId) &&
    typeof request.obligationSourceHash === "string" &&
    /^[a-f0-9]{64}$/.test(request.obligationSourceHash) &&
    (request.beneficiaryType === "SUPPLIER" ||
      request.beneficiaryType === "OTHER") &&
    (request.beneficiaryType === "SUPPLIER"
      ? request.beneficiaryId != null &&
        isPositiveSafeInteger(request.beneficiaryId)
      : request.beneficiaryId == null) &&
    typeof request.beneficiaryNameSnapshot === "string" &&
    request.beneficiaryNameSnapshot.trim() ===
      request.beneficiaryNameSnapshot &&
    request.beneficiaryNameSnapshot.length > 0 &&
    typeof request.sourceEvidenceReference === "string" &&
    request.sourceEvidenceReference.trim() ===
      request.sourceEvidenceReference &&
    request.sourceEvidenceReference.length > 0
  );
}

/** Pure structural reference check. Source services still revalidate their locked DB rows. */
export function isCanonicalSystemPaymentRequest(
  request: SystemPaymentRequest,
  reference: string | null | undefined,
): boolean {
  if (!reference) return false;
  switch (request.kind) {
    case "ASSET_ACQUISITION":
      return (
        isPositiveSafeInteger(request.assetId) &&
        isCanonicalAccrualObligationSystemSource(request) &&
        reference === `ASSET-ACQ-${request.assetId}`
      );
    case "ASSET_MAINTENANCE":
      return (
        isPositiveSafeInteger(request.assetId) &&
        isPositiveSafeInteger(request.maintenanceId) &&
        isCanonicalAccrualObligationSystemSource(request) &&
        reference === `ASSET-MAINT-${request.maintenanceId}`
      );
    case "ASSET_SUPPLIER_SETTLEMENT":
      return (
        isPositiveSafeInteger(request.assetId) &&
        isPositiveSafeInteger(request.supplierId) &&
        typeof request.expectedAmount === "string" &&
        /^(?:0|[1-9]\d*)\.\d{2}$/.test(request.expectedAmount) &&
        money(request.expectedAmount).gt(0) &&
        isCanonicalAccrualObligationSystemSource(request) &&
        request.beneficiaryType === "SUPPLIER" &&
        request.beneficiaryId === request.supplierId &&
        reference ===
          `ASSET-SUP-SETTLE-${request.assetId}-${request.obligationId}`
      );
    case "PURCHASE_SUPPLIER":
      return (
        isPositiveSafeInteger(request.purchaseOrderId) &&
        !!request.requestToken &&
        (request.liabilityAccount == null ||
          request.liabilityAccount === "AP" ||
          request.liabilityAccount === "CASH_CLEARING") &&
        reference.endsWith(`-${request.requestToken}`) &&
        reference.startsWith("PO-PAY-")
      );
    case "PURCHASE_SUPPLIER_USD":
      return isCanonicalPurchaseUsdSystemPaymentRequest(request, reference);
    case "PURCHASE_SHIPPING":
      return (
        isPositiveSafeInteger(request.purchaseOrderId) &&
        !!request.requestToken &&
        isCanonicalAccrualObligationSystemSource(request) &&
        reference.endsWith(`-${request.requestToken}`) &&
        reference.startsWith("SHIP-")
      );
    case "EXCHANGE_IQD_DEPOSIT":
      return (
        isPositiveSafeInteger(request.transactionId) &&
        isPositiveSafeInteger(request.exchangeHouseId) &&
        reference === `EXCHANGE-IQD-DEP-${request.transactionId}`
      );
    case "DIGITAL_WALLET_CASH_DEPOSIT":
      return (
        isPositiveSafeInteger(request.transactionId) &&
        isPositiveSafeInteger(request.walletId) &&
        reference === `DIGITAL-WALLET-DEP-${request.transactionId}`
      );
    case "TERMINATION_SETTLEMENT":
      return (
        terminationSettlementReference(request) === reference &&
        parseTerminationSettlementReference(reference) != null
      );
    case "EMPLOYEE_ADVANCE":
      return employeeAdvanceReference(request) === reference;
    case "ACCRUAL_CORRECTION_REFUND":
      return (
        isPositiveSafeInteger(request.correctionRequestId) &&
        isPositiveSafeInteger(request.obligationId) &&
        isPositiveSafeInteger(request.originalSettlementReceiptId) &&
        typeof request.obligationSourceHash === "string" &&
        /^[a-f0-9]{64}$/.test(request.obligationSourceHash) &&
        typeof request.expectedAmount === "string" &&
        /^(?:0|[1-9]\d*)\.\d{2}$/.test(request.expectedAmount) &&
        money(request.expectedAmount).gt(0) &&
        typeof request.providerEvidenceReference === "string" &&
        request.providerEvidenceReference.trim() ===
          request.providerEvidenceReference &&
        request.providerEvidenceReference.length > 0 &&
        reference === `ACCRUAL-REFUND-${request.correctionRequestId}`
      );
    case "VOUCHER_CANCELLATION":
      return (
        isPositiveSafeInteger(request.originalReceiptId) &&
        (request.originalCreatorId == null ||
          isPositiveSafeInteger(request.originalCreatorId)) &&
        (request.originalDirection === "IN" ||
          request.originalDirection === "OUT") &&
        ["CASH", "CARD", "TRANSFER", "CHECK", "WALLET"].includes(
          request.originalPaymentMethod,
        ) &&
        (request.originalReferenceNumber == null ||
          typeof request.originalReferenceNumber === "string") &&
        (request.originalCheckNumber == null ||
          typeof request.originalCheckNumber === "string") &&
        (request.originalCardLastFour == null ||
          typeof request.originalCardLastFour === "string") &&
        (request.originalCategoryId == null ||
          isPositiveSafeInteger(request.originalCategoryId)) &&
        isPositiveSafeInteger(request.attempt) &&
        (request.attempt === 1
          ? request.priorCancellationReceiptId == null &&
            request.reissueReason == null
          : isPositiveSafeInteger(Number(request.priorCancellationReceiptId)) &&
            typeof request.reissueReason === "string" &&
            request.reissueReason.trim() === request.reissueReason &&
            request.reissueReason.length >= 5) &&
        reference === `CANCEL-VCH-${request.originalReceiptId}`
      );
  }
}

export function encodeSystemPaymentRequest(
  request: SystemPaymentRequest,
): string {
  return `${SYSTEM_REQUEST_PREFIX}${JSON.stringify(request)}`;
}

export function parseSystemPaymentRequest(
  note: string | null | undefined,
): SystemPaymentRequest | null {
  if (!note || !hasSystemPaymentRequestEnvelope(note)) return null;
  try {
    const parsed = JSON.parse(note.slice(SYSTEM_REQUEST_PREFIX.length)) as {
      kind?: unknown;
    };
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.kind !== "string"
    )
      return null;
    switch (parsed.kind) {
      case "ASSET_ACQUISITION":
      case "ASSET_MAINTENANCE":
      case "ASSET_SUPPLIER_SETTLEMENT":
      case "PURCHASE_SUPPLIER":
      case "PURCHASE_SUPPLIER_USD":
      case "PURCHASE_SHIPPING":
      case "EXCHANGE_IQD_DEPOSIT":
      case "DIGITAL_WALLET_CASH_DEPOSIT":
      case "TERMINATION_SETTLEMENT":
      case "EMPLOYEE_ADVANCE":
      case "ACCRUAL_CORRECTION_REFUND":
      case "VOUCHER_CANCELLATION":
        return parsed as SystemPaymentRequest;
      default:
        // Legacy/unknown system requests are not generic vouchers. Returning null
        // makes the reserved-reference guard fail closed before any cash effect.
        return null;
    }
  } catch {
    return null;
  }
}

/** يُنشئ سند قبض (IN) أو صرف (OUT) ذريّاً.
 *
 * Maker-Checker: كل سند صرف يُسجَّل بـapprovalStatus=PENDING_APPROVAL، بصرف النظر
 * عن المبلغ أو صفة المُنشئ، بلا قيد دفتر ولا تأثير على الرصيد/الصندوق. الاعتماد اللاحق
 * من مالك نشط مختلف عبر approveVoucher() هو منفذ الأثر المالي الوحيد (SOD).
 * سند القبض يحتفظ بسياسة الاعتماد القائمة.
 */
export interface PrelockedVoucherContext {
  monthCloseGateBranchId?: number;
  actor?: {
    userId: number;
    role: string;
    branchId: number | null;
    isOwner: boolean;
    isActive: boolean;
    accessExpiresAt?: Date | null;
  };
  treasuryCashSources?: readonly LockedCashSource[];
  drawerCashSources?: readonly LockedCashSource[];
}

export async function createVoucherTx(
  tx: Tx,
  input: VoucherInput,
  actor: Actor,
  options?: {
    installmentTarget?: { lineId: number; effectKey: string };
    prelockedCashRoute?: { shiftId: number | null; cashBucket: "DRAWER" | "TREASURY" };
    systemRequest?: SystemPaymentRequest;
    /** يؤجل اعتماد المالك حتى تربط الوحدة الأم السند بمصدره داخل المعاملة نفسها. */
    deferOwnerAutoApproval?: boolean;
    /** إذن تجاوز صريح للمقاصة بين الفروع عبر بروتوكول نظامي معتمد (VULN-FIN-02). */
    allowInterBranchClearing?: boolean;
    /** أقفال مسبقة (بوابة الإقفال، الفاعل، مصدر النقد) لمنع انعكاس القفل بعد employees. */
    prelockedContext?: PrelockedVoucherContext;
  },
): Promise<VoucherResult> {
  const normalizedReferenceNumber = input.referenceNumber?.trim() || null;
  const normalizedInternalNote = options?.systemRequest
    ? encodeSystemPaymentRequest(options.systemRequest)
    : input.internalNote?.trim() || null;
  const reservedReferenceHadOuterWhitespace =
    normalizedReferenceNumber != null &&
    input.referenceNumber !== normalizedReferenceNumber &&
    isSystemPaymentReference(normalizedReferenceNumber);
  const reservedEnvelopeHadOuterWhitespace =
    normalizedInternalNote != null &&
    !options?.systemRequest &&
    input.internalNote !== normalizedInternalNote &&
    hasSystemPaymentRequestEnvelope(normalizedInternalNote);
  // سند القبض ينشئ إيصالاً وقيد PAYMENT_IN ويحرّك ذمة الطرف فوراً. لا يكفي
  // مرجع يكتبه الموظف لإثبات مال خارجي؛ ارفضه قبل idempotency أو أي قراءة DB.
  if (
    input.voucherType === "RECEIPT" &&
    options?.systemRequest?.kind !== "VOUCHER_CANCELLATION"
  ) {
    assertInboundPaymentMethodEnabled(input.paymentMethod);
  }
  if (input.paymentMethod === "EXCHANGE") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "سند الصيرفة يُنشأ حصراً من شاشة «تسديد مورد عبر الصيرفة» لضمان تحريك الطرفين ذرّياً",
    });
  }
  if (!input.clientRequestId?.trim()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "مفتاح idempotency إلزامي لإنشاء السند",
    });
  }
  // Validate the privileged envelope before idempotency lookup/replay. A stale key must never
  // turn reserved metadata or a non-canonical source request into an accepted operation.
  if (
    reservedEnvelopeHadOuterWhitespace ||
    (!options?.systemRequest &&
      hasSystemPaymentRequestEnvelope(input.internalNote))
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "بادئة الملاحظات النظامية محجوزة",
    });
  }
  if (
    reservedReferenceHadOuterWhitespace ||
    (!options?.systemRequest &&
      isSystemPaymentReference(normalizedReferenceNumber))
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "مرجع السند النظامي محجوز",
    });
  }
  if (
    options?.systemRequest &&
    !isCanonicalSystemPaymentRequest(
      options.systemRequest,
      normalizedReferenceNumber,
    )
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "طلب الدفع النظامي لا يطابق مرجعه canonical — أوقف الإنشاء وراجع الوحدة المصدرية",
    });
  }
  // Idempotency: تكرار نفس المفتاح يُعاد بنتيجة السند الأول (لا قيد/نقد مزدوج).
  // المفتاح immutable حتى بعد الرفض/العكس: إعادة الإصدار تحتاج مفتاحاً جديداً صريحاً. حذف المفتاح
  // القديم كان يسمح لمحاولة شبكة متأخرة بإحياء السند الميت وإعادة تحريك النقد/الذمة.
  if (input.clientRequestId) {
    const existingSplitConflict = await findIdempotentRefId(
      tx,
      "voucher.create.split",
      input.clientRequestId,
    );
    if (existingSplitConflict != null) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعارض مفتاح عدم التكرار مع سند مقسّم سابق",
          why: "مفتاح الطلب استُخدم سابقاً لإنشاء سند قبض مقسّم ولا يمكن إعادة استخدامه لسند فردي مختلف",
          doThis: "حدّث الشاشة لتوليد مفتاح طلب جديد قبل حفظ السند",
        }),
      });
    }
    const existingRefId = await findIdempotentRefId(tx, "voucher.create", input.clientRequestId);
    if (existingRefId != null) {
      const r = (
        await tx
          .select()
          .from(receipts)
          .where(eq(receipts.id, existingRefId))
          .limit(1)
      )[0];
      if (!r) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "سند idempotency مفقود — تحقّق من الإيصال",
        });
      }
      const isDead =
        r.status === "REVERSED" ||
        r.status === "FAILED" ||
        r.approvalStatus === "REJECTED";
      {
        const storedPartyId = r.partyId != null ? Number(r.partyId) : null;
        const requestedPartyId =
          input.partyType === "OTHER" ? null : (input.partyId ?? null);
        const storedInvoiceId =
          r.invoiceId != null ? Number(r.invoiceId) : null;
        const requestedInvoiceId = input.invoiceId ?? null;
        const storedCategoryId =
          r.voucherCategoryId != null ? Number(r.voucherCategoryId) : null;
        const requestedCategoryId = input.voucherCategoryId ?? null;
        const requestedDirection =
          input.voucherType === "RECEIPT" ? "IN" : "OUT";
        const requestedReference = normalizedReferenceNumber;
        const requestedInternalNote = normalizedInternalNote;
        const requestedDescription = input.description?.trim() || null;
        const requestedCounterpartyName =
          input.counterpartyName?.trim() || null;
        const requestedCheckNumber = input.checkNumber?.trim() || null;
        const requestedCardLastFour = input.cardLastFour?.trim() || null;
        const requestedAttachmentUrl = input.attachmentUrl?.trim() || null;
        const requestedVoucherDate =
          input.voucherDate?.trim().slice(0, 10) || null;
        const storedVoucherDate = r.voucherDate
          ? new Date(r.voucherDate).toISOString().slice(0, 10)
          : null;
        const storedPartyType =
          r.partyType === "OTHER" &&
          typeof r.internalNote === "string" &&
          r.internalNote.startsWith("DELIVERY_PARTY:")
            ? "DELIVERY_PARTY"
            : (r.partyType ?? null);
        if (
          Number(r.branchId) !== Number(input.branchId) ||
          r.direction !== requestedDirection ||
          r.paymentMethod !== input.paymentMethod ||
          storedPartyType !== (input.partyType ?? null) ||
          storedPartyId !== requestedPartyId ||
          storedInvoiceId !== requestedInvoiceId ||
          storedCategoryId !== requestedCategoryId ||
          (r.referenceNumber ?? null) !== requestedReference ||
          (r.internalNote ?? null) !== requestedInternalNote ||
          (r.description?.trim() || null) !== requestedDescription ||
          (r.counterpartyName?.trim() || null) !== requestedCounterpartyName ||
          (r.checkNumber?.trim() || null) !== requestedCheckNumber ||
          (r.cardLastFour?.trim() || null) !== requestedCardLastFour ||
          (r.attachmentUrl?.trim() || null) !== requestedAttachmentUrl ||
          (requestedVoucherDate != null &&
            storedVoucherDate !== requestedVoucherDate) ||
          money(r.amount).toFixed(2) !== money(input.amount).toFixed(2)
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "تعارض idempotency: المفتاح مستعمَل لسند بطرف/فرع/مبلغ/فاتورة مختلفة",
          });
        }
        if (isDead) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "مفتاح idempotency مرتبط بسند منتهٍ أو معكوس؛ أعد الإصدار من المسار الصريح بمفتاح جديد",
          });
        }
        await assertSupplierVoucherReplayTx(tx, input, existingRefId);
        await assertSupplierAdvanceRefundReplayTx(tx, input, existingRefId);
        const snapRows = await tx
          .select({ action: auditLogs.action, newValue: auditLogs.newValue })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.entityType, "receipt"),
              eq(auditLogs.entityId, String(existingRefId)),
              inArray(auditLogs.action, [
                "voucher.balanceSnapshot",
                "voucher.supplierReceiptPurpose",
                "voucher.supplierOverpay",
              ]),
            ),
          );
        const snap = snapRows.find((row) => row.action === "voucher.balanceSnapshot")
          ?.newValue as
          | {
              balanceBefore?: string;
              balanceAfter?: string;
              excessUnallocatedAmount?: string;
            }
          | undefined;
        return {
          receiptId: existingRefId,
          voucherNumber: r.voucherNumber ?? "",
          direction: (r.direction as "IN" | "OUT") ?? "IN",
          approvalStatus:
            (r.approvalStatus as VoucherResult["approvalStatus"]) ?? "APPROVED",
          ...(snap?.balanceBefore != null ? { balanceBefore: snap.balanceBefore } : {}),
          ...(snap?.balanceAfter != null ? { balanceAfter: snap.balanceAfter } : {}),
          ...(snap?.excessUnallocatedAmount != null
            ? { excessUnallocatedAmount: snap.excessUnallocatedAmount }
            : {}),
        };
      }
    }
  }
  const advanceRefundPlan = !options?.systemRequest
    ? await prepareSupplierAdvanceRefundTx(tx, input, actor) : null;
  if (options?.systemRequest?.kind === "VOUCHER_CANCELLATION" && options.systemRequest.originalDirection === "OUT")
    await assertAdvanceOriginalCancellationTx(tx, options.systemRequest.originalReceiptId);
  const supplierBookPlan = !options?.systemRequest && input.voucherType === "PAYMENT" && input.partyType === "SUPPLIER" && input.partyId && ["CASH", "CARD", "TRANSFER", "WALLET"].includes(input.paymentMethod)
    ? await prepareSupplierBookVoucherTx(tx, { supplierId: input.partyId, branchId: input.branchId, amount: input.amount, voucherDate: input.voucherDate ?? baghdadToday(), allocations: input.supplierAllocations, allowSupplierOverpay: input.allowSupplierOverpay }, actor) : null;

  if (
    (supplierBookPlan ||
      (input.voucherType === "PAYMENT" &&
        input.partyType === "SUPPLIER" &&
        input.allowSupplierOverpay === true)) &&
    input.supplierCashSource &&
    (input.paymentMethod !== "CASH" ||
      input.supplierCashSource.mode !== "TREASURY" ||
      input.supplierCashSource.shiftId != null)
  )
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذر اختيار مصدر نقد السند", why: "تسوية الذمة الدفترية أو الدفع الزائد للمورد تدعم الخزينة الإدارية فقط بلا وردية، والطريقة غير النقدية لا تقبل مصدراً نقدياً", doThis: "استخدم مصدر الخزينة للسند النقدي واحذف مصدر النقد عند التحويل" }) });
  const supplierSettlement = !options?.systemRequest && !supplierBookPlan
    ? await prepareSupplierVoucherSettlementTx(tx, input, actor)
    : null;
  const amount = money(input.amount);
  if (amount.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "مبلغ السند يجب أن يكون موجباً",
    });
  }
  const description = input.description?.trim();
  if (!description) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "وصف السند مطلوب" });
  }
  // تَحقّقات الإلزام المَشروط (vouchers-pro):
  if (input.paymentMethod === "TRANSFER" && !normalizedReferenceNumber) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "الرقم المرجعي إلزامي لطريقة الدفع «تحويل» (للتطابق مع كَشف البنك)",
    });
  }
  if (input.paymentMethod === "CARD") {
    const tail = input.cardLastFour?.trim() ?? "";
    // A governed reversal may mirror a pre-governance CARD receipt that never
    // stored the last four, and TERMINATION_SETTLEMENT allows reference-only CARD
    // when paymentEvidenceReference carries the external POS/bank slip reference.
    const allowsMissingLastFour =
      options?.systemRequest?.kind === "VOUCHER_CANCELLATION" ||
      (options?.systemRequest?.kind === "TERMINATION_SETTLEMENT" &&
        tail === "" &&
        Boolean(options.systemRequest.paymentEvidenceReference?.trim()));
    if (!/^\d{4}$/.test(tail) && !allowsMissingLastFour) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "آخر ٤ من البطاقة إلزامي لطريقة الدفع «بطاقة» (٤ أرقام)",
      });
    }
  }
  if (input.paymentMethod === "CHECK" && !input.checkNumber?.trim()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "رقم الصكّ إلزامي لطريقة الدفع «صكّ»",
    });
  }
  // المُرفق **اختياريّ دائماً** (٣١/٧، قرار المالك: لا مُرفق إلزامي في النظام كله) — أُلغيت عَتبة
  // إلزام المُرفق التي كانت تَرفض السندات ≥ ٢٥٠.٠٠٠ د.ع بلا attachmentUrl.
  // attachment-upload (٥/٧): المُرفق إمّا data URL صورة مضغوطة (رفع من الواجهة الجديدة) أو رابط/مَسار
  // نصّي كما كان سابقاً (اختبارات vouchers-pro القائمة تُرسل روابط https:// عادية عمداً — تبقى صالحة).
  // لا فرض صيغة صورة هنا؛ الطباعة/العرض يُميّزان data:image بأنفسهما (voucherPrint.ts، Vouchers.tsx).

  const direction: "IN" | "OUT" =
    input.voucherType === "RECEIPT" ? "IN" : "OUT";

  // تَحقّق الفئة (إن مُرّرت) — الاتجاه يَجب أن يَتسق مع نوع السند.
  const requiresCategoryAccounting =
    input.partyType === "OTHER" && !options?.systemRequest;
  if (requiresCategoryAccounting && input.voucherCategoryId == null) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "فئة السند والحساب المقابل إلزاميان لسندات «أخرى» — عيّن فئة محاسبية مهيأة قبل الحفظ",
    });
  }
  let categoryPostingRole: VoucherCategoryPostingRole | null = null;
  if (input.voucherCategoryId != null) {
    if (requiresCategoryAccounting) {
      const category = await loadVoucherCategoryForPosting(
        tx,
        input.voucherCategoryId,
        direction,
        { lock: true },
      );
      categoryPostingRole = category.postingRole;
    } else if (options?.systemRequest?.kind !== "VOUCHER_CANCELLATION") {
      await validateCategory(tx, input.voucherCategoryId, direction);
    }
  }

  // attachment-upload (٥/٧): ربط سند بفاتورة — العميل فقط (السندات receipts.invoiceId يُشير لـinvoices
  // وهي فواتير بيع دائماً؛ المشتريات/الموردون تُدار عبر أوامر الشراء بلا عمود مماثل بعد).
  if (input.invoiceId != null && input.partyType !== "CUSTOMER") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "ربط السند بفاتورة مُتاح لسندات العميل فقط",
    });
  }

  // بضاعة الأمانة (ش٥): يُرفَع لو كان الصرف لمودِع أمانة (اعتماد ثنائيّ دائماً).
  let forcePendingApproval = false;
  // تَحقّق الطرف: يَجب أن يَكون نشطاً.
  if (input.partyType === "CUSTOMER") {
    if (!input.partyId)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "العميل مطلوب لسند مرتبط بعميل",
      });
    const c = (
      await tx
        .select()
        .from(customers)
        .where(eq(customers.id, input.partyId))
        .limit(1)
    )[0];
    if (!c)
      throw new TRPCError({ code: "NOT_FOUND", message: "العميل غير موجود" });
    if (!c.isActive) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يمكن إصدار سند لعميل مُعطَّل",
      });
    }
    if (input.invoiceId != null) {
      const inv = (
        await tx
          .select()
          .from(invoices)
          .where(eq(invoices.id, input.invoiceId))
          .limit(1)
      )[0];
      if (!inv)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "الفاتورة المرتبطة غير موجودة",
        });
      if (Number(inv.customerId) !== Number(input.partyId)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "الفاتورة المرتبطة لا تخصّ هذا العميل",
        });
      }
      // VULN-FIN-02: منع سداد فاتورة فرع آخر بسند قبض محلي
      if (
        Number(inv.branchId) !== Number(input.branchId) &&
        options?.systemRequest?.kind !== "VOUCHER_CANCELLATION" &&
        !options?.allowInterBranchClearing
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "لا يمكن سداد فاتورة فرع آخر بسند قبض محلي",
            why: `الفاتورة المرتبطة #${inv.id} تتبع الفرع (${inv.branchId}) بينما السند صادر من الفرع (${input.branchId})`,
            doThis: "سدّد الفاتورة من فرعها الأصلي أو استخدم مقاصة تسوية بين الفروع المعتمدة",
          }),
        });
      }
      // المُستبدَلة كانت تمرّ: `correct.ts` يتركها بـ`total` كاملاً و`returnedTotal` مُصفَّراً
      // ⇒ تجتاز فلتر «مستحقّة» وتُعرَض للمحاسب في مُنتقي الفواتير بمتبقٍّ = إجماليها، فيُربَط
      // بها قبضٌ بينما الالتزام الحقيقيّ على البديلة (مالٌ يُنسَب لمستندٍ عُكِس بالكامل).
      // ⚠️ السند المضادّ (إلغاء) مُستثنى: عكسُ تخصيصٍ سابق يجب أن يبقى ممكناً مهما صارت
      // حالة الفاتورة لاحقاً، وإلّا احتُجز مالٌ مخصَّصٌ لفاتورةٍ ماتت بلا أيّ مخرج.
      if (
        options?.systemRequest?.kind !== "VOUCHER_CANCELLATION" &&
        isDeadInvoice(inv)
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "لا يمكن الربط بفاتورة ملغاة أو مرتجعة أو مستبدَلة بمصحّحة",
        });
      }
      // التحقق الاستباقي عند الإنشاء (حتى للسندات المعلقة): منع إنشاء سند مربوط بفاتورة مسددة بالكامل أو بمبلغ يتجاوز المتبقي
      if (
        input.voucherType === "RECEIPT" &&
        options?.systemRequest?.kind !== "VOUCHER_CANCELLATION"
      ) {
        const net = money(inv.total).minus(money(inv.returnedTotal ?? "0"));
        const paid = money(inv.paidAmount);
        const remaining = net.minus(paid);
        if (remaining.lte(0)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذر ربط السند بالفاتورة",
              why: `الفاتورة المرتبطة #${inv.id} مسددة بالكامل بالفعل`,
              doThis: "اترك الربط بالفاتورة فارغاً لقيد المبلغ على رصيد حساب العميل",
            }),
          });
        }
        if (money(input.amount).gt(remaining)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذر ربط السند بالفاتورة",
              why: `مبلغ السند (${money(input.amount).toFixed(2)}) يتجاوز المتبقّي على الفاتورة (${remaining.toFixed(2)})`,
              doThis: "اترك الربط بالفاتورة فارغاً لقيده على حساب العميل، أو قسّمه على فواتيره",
            }),
          });
        }
      }
    }
  } else if (input.partyType === "SUPPLIER") {
    if (!input.partyId)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "المورد مطلوب لسند مرتبط بمورد",
      });
    const sup = (
      await tx
        .select()
        .from(suppliers)
        .where(eq(suppliers.id, input.partyId))
        .limit(1)
    )[0];
    if (!sup)
      throw new TRPCError({ code: "NOT_FOUND", message: "المورد غير موجود" });
    if (!sup.isActive) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يمكن إصدار سند لمورد مُعطَّل",
      });
    }
    if (direction === "OUT" && !options?.systemRequest && !supplierSettlement && !supplierBookPlan) {
      await assertNoNativeSupplierDebtForGenericPaymentTx(tx, input.partyId, {
        currentRead: false,
      });
    }
    // بضاعة الأمانة (ش٥): أيّ صرفٍ لمودِع أمانة يمرّ باعتمادٍ ثنائيّ **دائماً** مهما صغُر المبلغ
    // (قرار المالك ٣ — يغلق التفاف «سند حرّ تحت العتبة بفاعل واحد»). + سقف ≤ المستحق (currentBalance)
    // يُعاد فحصه عند الاعتماد تحت القفل. §٥ حاصرة ٢.
    if (direction === "OUT" && sup.supplierKind === "CONSIGNOR") {
      if (input.allowSupplierOverpay) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر السماح بالدفع الزائد لمودِع الأمانة",
            why: "حسابات مودِعي الأمانة مقيدة بالمستحق الفعلي المبيع فقط",
            doThis: "أزل خيار الدفع الزائد أو ادفع ضمن حدود الرصيد المستحق للمودِع",
          }),
        });
      }
      forcePendingApproval = true;
      if (money(sup.currentBalance ?? "0").lt(amount)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `مبلغ الصرف يتجاوز مستحقّ المودِع (${money(sup.currentBalance ?? "0").toFixed(2)})`,
        });
      }
    }
  } else if (input.partyType === "DELIVERY_PARTY") {
    if (!input.partyId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر إصدار سند لجهة التوصيل",
          why: "جهة التوصيل غير محدّدة",
          doThis: "اختر جهة التوصيل من القائمة ثم أعد المحاولة",
        }),
      });
    }
    const [dp] = await tx
      .select()
      .from(deliveryParties)
      .where(eq(deliveryParties.id, input.partyId))
      .limit(1);
    if (!dp) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إصدار سند لجهة التوصيل",
          why: "جهة التوصيل غير مسجّلة بالنظام أو حُذفت",
          doThis: "تحقّق من معرّف جهة التوصيل من شاشة جهات التوصيل",
        }),
      });
    }
    if (!dp.isActive) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر إصدار سند لجهة التوصيل",
          why: "حساب جهة التوصيل مُعطّل حالياً",
          doThis: "فعّل جهة التوصيل من شاشة إدارة جهات التوصيل قبل إصدار السند",
        }),
      });
    }
    if (dp.branchId != null && Number(dp.branchId) !== Number(input.branchId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر إصدار سند لجهة التوصيل",
          why: "جهة التوصيل تتبع فرعاً آخر يختلف عن فرع السند",
          doThis:
            "اختر جهة توصيل تابعة لنفس فرع السند أو اختر الفرع المطابق للجهة",
        }),
      });
    }
  } else if (input.partyType === "OTHER") {
    if (!input.counterpartyName?.trim()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "اسم الطرف المقابل إلزامي لسندات «أخرى»",
      });
    }
  }

  // أساسا التاريخ متمايزان عمداً (إصلاح انحدار #604):
  //  - الحارس «لا تأريخ في المستقبل» يقيس بيوم **بغداد** (متسامح): مستخدمٌ في بغداد بعد منتصف
  //    الليل يرسل تاريخ يومه المحلّي، فلا يجوز أن يُرفض بوصفه «مستقبلاً» لأنّ UTC ما زال أمس.
  //  - أمّا **الختم الافتراضيّ** فيوم UTC: `entryDate` يُشتقّ من `voucherDate`، وكلّ قارئٍ ماليّ
  //    يرشّح على أساس UTC (`utcDayRange`/`todayUtcDate` — إطار businessDay §٦). ختمُ يوم بغداد
  //    كان يُخرج كل سندٍ يُنشأ بين ٢١:٠٠ و٢٤:٠٠ UTC من نافذة يومه في تقرير التدفّق النقديّ
  //    والخزينة — أساسٌ مزدوجٌ صامت، وهو بالضبط ما يحذّر منه توثيق `baghdadToday` نفسه.
  const today = baghdadToday();
  const voucherDate = (input.voucherDate?.trim() || todayUtcDate()).slice(
    0,
    10,
  );
  if (voucherDate > today) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `لا يجوز تأريخ السند في المستقبل (${voucherDate})`,
    });
  }

  // بوابة الفرع تتسلسل مع اعتماد إقفال الشركة. نعيد فحص تاريخ السند بعد نيلها حتى لا
  // يُنشأ PENDING_APPROVAL بأثر رجعي بعد أن التزم القفل في أثناء الانتظار.
  if (options?.prelockedContext?.monthCloseGateBranchId !== input.branchId) {
    await lockBranchMonthCloseGate(tx, input.branchId);
  }
  await assertPeriodOpen(tx, utcDayStart(voucherDate));

  const voucherNumber = await nextVoucherNumber(
    tx,
    input.voucherType,
    input.branchId,
  );
  // المسار الأول — الدستور المالي: سند القبض التشغيلي ينفذ مباشرةً في درج الكاشير المستلم الفعلي.
  // بوابات الاعتماد محصورة في الصرف (خروج مال MONEY_OUT) والطلبات النظامية (محو أثر ERASE_EFFECT).
  const prelockedActor = options?.prelockedContext?.actor;
  const hasPrelockedActiveOwner =
    prelockedActor != null &&
    prelockedActor.userId === Number(actor.userId) &&
    prelockedActor.isActive &&
    prelockedActor.isOwner &&
    (prelockedActor.accessExpiresAt == null ||
      prelockedActor.accessExpiresAt.getTime() > Date.now());
  const actorAuthority = hasPrelockedActiveOwner
    ? null
    : await loadCurrentOperationalAuthorityTx(tx, actor.userId);
  const exceedsPaymentVoucherCap =
    direction === "OUT" &&
    actorAuthority != null &&
    !actorAuthority.isOwner &&
    !isPaymentVoucherWithinCap(toDbMoney(money(input.amount)), actorAuthority.caps);
  const needsApproval =
    direction === "OUT" ||
    exceedsPaymentVoucherCap ||
    forcePendingApproval ||
    options?.systemRequest != null;
  const resolvedActor = hasPrelockedActiveOwner
    ? { ...actor, isOwner: true }
    : await resolveApprovalActor(tx, actor);
  const ownerApprovalPlan = planApproval({
    actor: resolvedActor,
    trigger: voucherApprovalTrigger(
      direction,
      options?.systemRequest?.kind ?? null,
    ),
  });
  const ownerAutoApproves =
    needsApproval &&
    resolvedActor.isOwner &&
    ownerApprovalPlan.executeNow &&
    !options?.deferOwnerAutoApproval &&
    // الطلبات النظامية تربط المستند الأم بعد رجوع الإنشاء؛ تعتمدها الوحدة الأم بعد اكتمال الربط.
    (!options?.systemRequest ||
      options.systemRequest.kind === "VOUCHER_CANCELLATION" ||
      options.systemRequest.kind === "EMPLOYEE_ADVANCE" ||
      options.systemRequest.kind === "TERMINATION_SETTLEMENT" ||
      options.systemRequest.kind === "PURCHASE_SUPPLIER" ||
      options.systemRequest.kind === "PURCHASE_SUPPLIER_USD");

  // shiftId + cashBucket — سياسة الخزينة الإدارية vs درج الكاشير (تدقيق ١٧/٦).
  //  - PENDING_APPROVAL: لا نَقفل وردية ولا نُحدّد دلواً (لا تأثير على الصندوق حتى الاعتماد).
  let shiftId: number | null = null;
  let cashBucket: "DRAWER" | "TREASURY" | null = null;
  if (!needsApproval) {
    if (input.paymentMethod === "CASH") {
      const g = options?.prelockedCashRoute ?? await shiftIdForCashTx(tx, actor, input.branchId, "سند نقدي");
      shiftId = g.shiftId;
      cashBucket = g.cashBucket;
    } else {
      shiftId = await openShiftIdTx(tx, actor.userId, input.branchId);
    }
  }

  if (needsApproval && direction === "OUT") {
    assertNonPhysicalOutReceipt({
      classification: "DEFERRED_APPROVAL",
      paymentMethod: input.paymentMethod,
      cashBucket: null,
      approvalStatus: "PENDING_APPROVAL",
      operation: "إنشاء طلب سند صرف",
    });
  }
  await lockMaterializedCashReceiptSourceForWrite(tx, {
    branchId: input.branchId,
    shiftId,
    cashBucket,
    paymentMethod: input.paymentMethod,
    status: needsApproval ? "PENDING" : "COMPLETED",
    approvalStatus: needsApproval ? "PENDING_APPROVAL" : "APPROVED",
  });
  // C-03: توحيد ترتيب الأقفال القياسي (shift/cashSource -> [invoice] -> party -> receipt)
  // قبل إدراج صفّ الإيصال وتحديثه لمنع انقلاب ABBA مع مسارات البيع والتسوية.
  if (!needsApproval) {
    if (input.partyType === "CUSTOMER" && input.partyId) {
      if (input.invoiceId != null) {
        await tx
          .select({ id: invoices.id })
          .from(invoices)
          .where(eq(invoices.id, input.invoiceId))
          .for("update")
          .limit(1);
      }
      await tx
        .select({ id: customers.id })
        .from(customers)
        .where(eq(customers.id, input.partyId))
        .for("update")
        .limit(1);
    } else if (input.partyType === "SUPPLIER" && input.partyId) {
      await tx
        .select({ id: suppliers.id })
        .from(suppliers)
        .where(eq(suppliers.id, input.partyId))
        .for("update")
        .limit(1);
    } else if (
      input.partyType === "DELIVERY_PARTY" &&
      input.partyId &&
      direction === "IN"
    ) {
      await tx
        .select({ id: deliveryParties.id })
        .from(deliveryParties)
        .where(eq(deliveryParties.id, input.partyId))
        .for("update")
        .limit(1);
    }
  }
  const dpRow =
    input.partyType === "DELIVERY_PARTY" && input.partyId
      ? (
          await tx
            .select({ name: deliveryParties.name })
            .from(deliveryParties)
            .where(eq(deliveryParties.id, input.partyId))
            .limit(1)
        )[0]
      : null;
  const effectiveCounterpartyName =
    input.partyType === "DELIVERY_PARTY"
      ? (dpRow?.name ?? input.counterpartyName?.trim() ?? null)
      : input.counterpartyName?.trim() || null;
  const effectiveInternalNote =
    input.partyType === "DELIVERY_PARTY"
      ? normalizedInternalNote
        ? `DELIVERY_PARTY:${input.partyId}:${normalizedInternalNote}`
        : `DELIVERY_PARTY:${input.partyId}`
      : normalizedInternalNote;

  const rRes = await tx.insert(receipts).values({
    branchId: input.branchId,
    invoiceId:
      input.partyType === "CUSTOMER" ? (input.invoiceId ?? null) : null,
    shiftId,
    cashBucket,
    direction,
    amount: toDbMoney(amount),
    paymentMethod: input.paymentMethod,
    referenceNumber: normalizedReferenceNumber,
    checkNumber: input.checkNumber?.trim() || null,
    cardLastFour: input.cardLastFour?.trim() || null,
    status: needsApproval ? "PENDING" : "COMPLETED",
    voucherNumber,
    partyType: input.partyType === "DELIVERY_PARTY" ? "OTHER" : input.partyType,
    partyId: input.partyType === "OTHER" ? null : (input.partyId ?? null),
    description,
    createdBy: actor.userId,
    // vouchers-pro:
    voucherCategoryId: input.voucherCategoryId ?? null,
    counterpartyName: effectiveCounterpartyName,
    voucherDate: new Date(voucherDate),
    attachmentUrl: input.attachmentUrl?.trim() || null,
    internalNote: effectiveInternalNote,
    approvalStatus: needsApproval ? "PENDING_APPROVAL" : "APPROVED",
  });
  const receiptId = extractInsertId(rRes);
  if (needsApproval && exceedsPaymentVoucherCap) {
    await logAuditTx(tx, actor, {
      action: "voucher.approvalRequired",
      entityType: "receipt",
      entityId: String(receiptId),
      branchId: input.branchId,
      newValue: {
        version: 1,
        trigger:
          voucherApprovalTrigger(
            direction,
            options?.systemRequest?.kind ?? null,
          ) ?? "MONEY_OUT",
        reason: "PAYMENT_VOUCHER_CAP_EXCEEDED",
        exceedsPaymentVoucherCap: true,
        maxPaymentVoucherAmountIqd:
          actorAuthority?.caps.maxPaymentVoucherAmountIqd ?? null,
        amount: toDbMoney(amount),
      },
    });
  }
  if (supplierBookPlan) await recordSupplierBookVoucherMarkerTx(tx, receiptId, input, supplierBookPlan, actor);
  if (
    input.partyType === "SUPPLIER" &&
    input.voucherType === "RECEIPT" &&
    (input.supplierReceiptPurpose != null ||
      input.supplierAdvanceRefundReceiptId != null)
  ) {
    await logAuditTx(tx, actor, {
      action: "voucher.supplierReceiptPurpose",
      entityType: "receipt",
      entityId: String(receiptId),
      branchId: input.branchId,
      newValue: {
        version: 1,
        purpose: input.supplierReceiptPurpose ?? "ADVANCE_REFUND",
        supplierId: input.partyId,
        branchId: input.branchId,
      },
    });
  }
  if (
    input.partyType === "SUPPLIER" &&
    input.voucherType === "PAYMENT" &&
    input.allowSupplierOverpay === true
  ) {
    await logAuditTx(tx, actor, {
      action: "voucher.supplierOverpay",
      entityType: "receipt",
      entityId: String(receiptId),
      branchId: input.branchId,
      newValue: {
        version: 1,
        allowSupplierOverpay: true,
        supplierId: input.partyId,
        branchId: input.branchId,
        amount: toDbMoney(amount),
      },
    });
  }
  if (supplierSettlement) {
    const [supplierReceipt] = await tx.select().from(receipts).where(eq(receipts.id, receiptId));
    await createSupplierVoucherSettlementTx(tx, supplierReceipt!, input, supplierSettlement, actor);
  }

  let resultBalanceBefore: string | undefined;
  let resultBalanceAfter: string | undefined;
  let resultExcessUnallocated: string | undefined;

  // الأثر المالي يُطبَّق فقط عند الاعتماد (PENDING_APPROVAL ⇒ صفّ معلَّق بلا أثَر).
  if (!needsApproval) {
    const supplierKindForPosting =
      input.partyType === "SUPPLIER" && input.partyId
        ? ((
            await tx
              .select({ kind: suppliers.supplierKind })
              .from(suppliers)
              .where(eq(suppliers.id, input.partyId))
              .limit(1)
          )[0]?.kind ?? null)
        : null;
    const posting = voucherPostingPlan({
      entryType: direction === "IN" ? "PAYMENT_IN" : "PAYMENT_OUT",
      partyType: input.partyType,
      paymentMethod: input.paymentMethod,
      cashBucket,
      amount,
      referenceNumber: input.referenceNumber,
      categoryPostingRole,
      supplierKind: supplierKindForPosting,
    });
    if (!posting) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "تعذر بناء قيد السند من طريقة الدفع والطرف المحددين",
      });
    }
    await postEntry(tx, {
      entryType: direction === "IN" ? "PAYMENT_IN" : "PAYMENT_OUT",
      branchId: input.branchId,
      createdBy: actor.userId,
      receiptId,
      invoiceId: input.partyType === "CUSTOMER" ? (input.invoiceId ?? null) : null,
      customerId:
        input.partyType === "CUSTOMER" ? (input.partyId ?? null) : null,
      supplierId:
        input.partyType === "SUPPLIER" ? (input.partyId ?? null) : null,
      deliveryPartyId:
        input.partyType === "DELIVERY_PARTY" ? (input.partyId ?? null) : null,
      amount,
      paymentMethod: input.paymentMethod,
      postingIntent: posting.intent,
      postingSourceComponents: posting.sourceComponents,
      // يُفرض قفل الفترة على تاريخ السند الفعلي لا تاريخ اليوم — سند بتاريخ رجعي داخل فترة مُقفَلة
      // كان يمرّ لأن postEntry يأخذ new Date() افتراضاً (تدقيق ١٧/٧: قفل الفترة مخترَق عبر السندات).
      entryDate: new Date(voucherDate),
    });

    // تخصيص السند لفاتورته: الربط قرارُ تخصيصٍ ماليّ لا حاشية توثيقية (انظر invoiceAllocation.ts).
    // بلا هذا كانت الفاتورة تعرض «المدفوع: ٠» فوق سجلّ دفعاتٍ يحوي هذا الإيصال نفسه، و`sales.pay`
    // يشتقّ المتبقّي من `paidAmount` وحده ⇒ يُحصَّل المبلغ مرّةً ثانية بلا أيّ حارس.
    //
    // ⚠️ **يسبق تعديل رصيد الطرف عمداً** (فحص الحمل ٣١/٨/٢٦ — إتمام تقويم ترتيب الأقفال):
    // التخصيص يأخذ `FOR UPDATE` على صفّ الفاتورة، وتعديلُ الرصيد يأخذ X ضمنياً على صفّ العميل.
    // كان الترتيب «عميل ← فاتورة» بينما كل نظائره تأخذ «فاتورة ← عميل» (sale/payment،
    // delivery/dispatch، returnService) ⇒ ABBA بين محاسبٍ يخصّص سنداً على فاتورةٍ حيّة وكاشيرٍ
    // يقبض عليها في اللحظة نفسها. الكتابتان مستقلّتان (التخصيص لا يقرأ العميل ولا يمسّه) فالتبديل
    // لا يغيّر أثراً ماليّاً — ويبقى كلاهما في معاملةٍ واحدة تتراجع كاملةً عند أيّ رمي.
    if (input.partyType === "CUSTOMER" && input.invoiceId != null) {
      await allocateVoucherToInvoiceTx(tx, {
        invoiceId: input.invoiceId,
        voucherReceiptId: receiptId,
        amount,
        direction,
        paymentMethod: input.paymentMethod,
        voucherBranchId: input.branchId,
        allowInterBranchClearing: options?.allowInterBranchClearing,
        installmentEffect: direction === "IN" ? { sourceReceiptId: receiptId, effectReceiptId: receiptId,
          effectKey: options?.installmentTarget?.effectKey ?? `VOUCHER:${receiptId}`,
          selectedLineId: options?.installmentTarget?.lineId } : undefined,
      });
    }

    if (input.partyType === "CUSTOMER" && input.partyId) {
      if (input.invoiceId == null) {
        if (direction === "IN") await settleCustomerReceiptTx(tx, receiptId, actor);
        else await consumeCustomerReceiptCreditTx(tx, receiptId, actor);
      }
      const [custBefore] = await tx
        .select({ currentBalance: customers.currentBalance })
        .from(customers)
        .where(eq(customers.id, input.partyId))
        .for("update");
      const delta = direction === "IN" ? amount.neg() : amount;
      await adjustCustomerBalance(
        tx,
        input.partyId,
        delta,
      );
      if (custBefore) {
        resultBalanceBefore = toDbMoney(custBefore.currentBalance);
        resultBalanceAfter = toDbMoney(money(custBefore.currentBalance).plus(delta));
        resultExcessUnallocated = "0.00";
      }
    } else if (input.partyType === "SUPPLIER" && input.partyId) {
      const [supBefore] = await tx
        .select({ currentBalance: suppliers.currentBalance })
        .from(suppliers)
        .where(eq(suppliers.id, input.partyId))
        .for("update");
      await adjustSupplierBalance(tx, input.partyId, amount);
      if (advanceRefundPlan) await applySupplierAdvanceRefundTx(tx, receiptId, advanceRefundPlan, actor);
      if (supBefore) {
        resultBalanceBefore = toDbMoney(supBefore.currentBalance);
        resultBalanceAfter = toDbMoney(money(supBefore.currentBalance).plus(amount));
        resultExcessUnallocated = "0.00";
      }
    } else if (input.partyType === "DELIVERY_PARTY" && input.partyId && direction === "IN") {
      const [dpBefore] = await tx
        .select({ currentBalance: deliveryParties.currentBalance })
        .from(deliveryParties)
        .where(eq(deliveryParties.id, input.partyId))
        .for("update");
      const delta = amount.neg();
      await adjustDeliveryBalance(
        tx,
        input.partyId,
        delta,
      );
      if (dpBefore) {
        resultBalanceBefore = toDbMoney(dpBefore.currentBalance);
        resultBalanceAfter = toDbMoney(money(dpBefore.currentBalance).plus(delta));
        resultExcessUnallocated = "0.00";
      }
      await appendDeliveryLedgerEntry(tx, {
        eventKey: `VOUCHER:${receiptId}:COD_REMITTED`,
        partyId: input.partyId,
        branchId: input.branchId,
        entryType: "COD_REMITTED",
        amount: toDbMoney(amount),
        notes: description,
        actorUserId: actor.userId,
        occurredAt: new Date(voucherDate),
      });
    }

    if (resultBalanceBefore != null && resultBalanceAfter != null && input.partyId != null) {
      await logAuditTx(tx, actor, {
        action: "voucher.balanceSnapshot",
        entityType: "receipt",
        entityId: String(receiptId),
        branchId: input.branchId,
        newValue: {
          version: 1,
          partyType: input.partyType,
          partyId: input.partyId,
          balanceBefore: resultBalanceBefore,
          balanceAfter: resultBalanceAfter,
          excessUnallocatedAmount: resultExcessUnallocated ?? "0.00",
        },
      });
    }

    // البَصمة بَعد كل الكتابات ⇒ تَختم السند بكل عناصره المُستقرّة.
    const hash = computeSignature({
      id: receiptId,
      amount: toDbMoney(amount),
      partyType:
        input.partyType === "DELIVERY_PARTY" ? "OTHER" : input.partyType,
      partyId: input.partyType === "OTHER" ? null : (input.partyId ?? null),
      paymentMethod: input.paymentMethod,
      voucherDate,
      voucherNumber,
      createdBy: actor.userId,
      approvedBy: null, // لا اعتماد مَطلوب
      branchId: input.branchId,
    });
    await tx
      .update(receipts)
      .set({ signatureHash: hash })
      .where(eq(receipts.id, receiptId));
  }

  if (input.clientRequestId) {
    await recordIdempotencyKey(
      tx,
      "voucher.create",
      input.clientRequestId,
      receiptId,
    );
  }

  if (ownerAutoApproves) {
    // الاستيراد الديناميكي يمنع دورة create ⇄ approval وقت تهيئة الوحدات؛ الاعتماد نفسه
    // يجري داخل tx الحالية، لذلك لا يمكن أن يبقى طلب المالك معلّقاً إذا فشل الأثر المالي.
    const { approveVoucherTx } = await import("./approval");
    const approvalOptions = {
      ...((supplierBookPlan || input.allowSupplierOverpay) && input.supplierCashSource
        ? { cashSource: input.supplierCashSource }
        : {}),
      ...(options?.prelockedContext
        ? { prelockedContext: options.prelockedContext }
        : {}),
    };
    const approval = await approveVoucherTx(
      tx,
      receiptId,
      resolvedActor,
      Object.keys(approvalOptions).length > 0 ? approvalOptions : undefined,
    );
    if (approval.balanceBefore != null) resultBalanceBefore = approval.balanceBefore;
    if (approval.balanceAfter != null) resultBalanceAfter = approval.balanceAfter;
    if (approval.excessUnallocatedAmount != null) {
      resultExcessUnallocated = approval.excessUnallocatedAmount;
    }
    await logAuditTx(
      tx,
      {
        user: {
          id: resolvedActor.userId,
          branchId: resolvedActor.branchId ?? null,
        } as never,
        req: undefined as never,
      },
      {
        action: "voucher.approve",
        entityType: "receipt",
        entityId: receiptId,
        branchId: input.branchId,
        newValue: {
          voucherNumber: approval.voucherNumber,
          signatureHash: approval.signatureHash,
          approvalAuthority: "OWNER_AUTO",
        },
      },
    );
  }

  return {
    receiptId,
    voucherNumber,
    direction,
    approvalStatus:
      needsApproval && !ownerAutoApproves ? "PENDING_APPROVAL" : "APPROVED",
    ...(resultBalanceBefore != null ? { balanceBefore: resultBalanceBefore } : {}),
    ...(resultBalanceAfter != null ? { balanceAfter: resultBalanceAfter } : {}),
    ...(resultExcessUnallocated != null
      ? { excessUnallocatedAmount: resultExcessUnallocated }
      : {}),
  };
}

/** يعتمد سنداً نظامياً للمالك داخل معاملة الوحدة الأم، بعد اكتمال كل روابط المصدر. */
export async function finalizeOwnerSystemVoucherTx(
  tx: Tx,
  receiptId: number,
  actor: Actor,
  options?: {
    cashSource?: { mode: "DRAWER" | "TREASURY"; shiftId?: number | null };
  },
): Promise<boolean> {
  const resolvedActor = await resolveApprovalActor(tx, actor);
  if (!resolvedActor.isOwner) return false;
  const { approveVoucherTx } = await import("./approval");
  const approval = await approveVoucherTx(tx, receiptId, resolvedActor, options);
  await logAuditTx(
    tx,
    {
      user: {
        id: resolvedActor.userId,
        branchId: resolvedActor.branchId ?? null,
      } as never,
      req: undefined as never,
    },
    {
      action: "voucher.approve",
      entityType: "receipt",
      entityId: receiptId,
      branchId: resolvedActor.branchId ?? null,
      newValue: {
        voucherNumber: approval.voucherNumber,
        signatureHash: approval.signatureHash,
        approvalAuthority: "OWNER_AUTO",
      },
    },
  );
  return true;
}

/** طلب دفع نظامي يعيد استعمال عقد السند الواحد؛ طلب الموظف معلّق، وطلب المالك النشط معتمد تلقائياً. */
export async function createSystemPaymentRequestTx(
  tx: Tx,
  input: Omit<VoucherInput, "voucherType">,
  actor: Actor,
  request: SystemPaymentRequest,
  options?: { prelockedContext?: PrelockedVoucherContext },
): Promise<VoucherResult> {
  const result = await createVoucherTx(
    tx,
    { ...input, voucherType: "PAYMENT" },
    actor,
    {
      systemRequest: request,
      ...(options?.prelockedContext
        ? { prelockedContext: options.prelockedContext }
        : {}),
    },
  );
  // ن-٢-هـ (Codex ٢٩/٨): إشعارُ المُعتمِدين مركزيّاً هنا — كلّ مسارٍ يُنشئ سنداً
  // PENDING_APPROVAL يُخطر تلقائياً بلا حاجةِ كلِّ مُستدعٍ لتذكّر الوصلة. الهوك يفرغ
  // بعد commit — لا يفرغ على rollback (راجع `tx.ts.drainPostCommitHooks`).
  if (result.approvalStatus === "PENDING_APPROVAL") {
    enqueuePostCommit(tx, () =>
      notifyApprovalPendingByReceipt(result.receiptId),
    );
  }
  return result;
}

/**
 * Canonical accrual-correction refund request. It is always an OTHER receipt,
 * stays PENDING_APPROVAL, and has no cash/journal effect until a second owner
 * validates the locked source obligation in the approval service.
 */
export async function createSystemReceiptRequestTx(
  tx: Tx,
  input: Omit<VoucherInput, "voucherType">,
  actor: Actor,
  request: Extract<SystemPaymentRequest, { kind: "ACCRUAL_CORRECTION_REFUND" }>,
  options?: { deferOwnerAutoApproval?: boolean },
): Promise<VoucherResult> {
  if (
    input.partyType !== "OTHER" ||
    input.partyId != null ||
    input.voucherCategoryId != null ||
    !input.counterpartyName?.trim()
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "طلب استرداد تصحيح الاستحقاق يتطلب طرف OTHER موثقاً بلا فئة يدوية",
    });
  }
  if (!input.attachmentUrl?.trim()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "مرفق دليل استرداد المبلغ إلزامي",
    });
  }
  const result = await createVoucherTx(
    tx,
    { ...input, voucherType: "RECEIPT" },
    actor,
    {
      systemRequest: request,
      deferOwnerAutoApproval: options?.deferOwnerAutoApproval,
    },
  );
  // ن-٢-هـ (Codex ٢٩/٨): إشعار مركزيّ لطلب استرداد تصحيح الاستحقاق أيضاً.
  if (result.approvalStatus === "PENDING_APPROVAL") {
    enqueuePostCommit(tx, () =>
      notifyApprovalPendingByReceipt(result.receiptId),
    );
  }
  return result;
}

export async function createVoucher(
  input: VoucherInput,
  actor: Actor,
): Promise<VoucherResult> {
  const splitLegs =
    input.payments && input.payments.length > 0 ? input.payments : null;
  if (splitLegs && input.voucherType !== "RECEIPT") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تقسيم الدفع مدعوم لسندات القبض فقط",
        why: "أُرسلت أجزاء دفع مقسّمة مع سند صرف، والتقسيم مخصّص لعمليات استلام المبالغ",
        doThis: "استعمل سند قبض لتقسيم المبلغ المستلم أو اختر وسيلة صرف واحدة لسند الصرف",
      }),
    });
  }
  // الحارس الخارجي يمنع حتى فتح transaction عند إعادة المحاولة غير الموثقة.
  // يبقى الحارس داخل createVoucherTx دفاعاً عن المستدعين الذين يملكون Tx أصلاً.
  if (input.voucherType === "RECEIPT") {
    if (splitLegs) {
      let sumLegs = money(0);
      const seenAttemptIds = new Set<number>();
      for (const leg of splitLegs) {
        assertInboundPaymentMethodEnabled(leg.method);
        const legAmt = money(leg.amount);
        if (legAmt.lte(0)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر حفظ سند القبض المقسّم",
              why: "مبلغ كل جزء في سند القبض المقسّم يجب أن يكون أكبر من صفر",
              doThis: "أدخل مبلغاً موجباً لكل من شطر النقد وشطر البطاقة أو ألغِ التقسيم",
            }),
          });
        }
        if (leg.method === "CASH" && (leg.externalPaymentAttemptId != null || leg.externalPaymentDeviceId?.trim())) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر حفظ الشق النقدي في سند القبض",
              why: "الشق النقدي لا يحمل محاولة دفع خارجية لأن النقد يُقبض مباشرةً",
              doThis: "أزل ربط جهاز الدفع عن شطر النقد وأبقِه لشطر البطاقة فقط",
            }),
          });
        }
        if (leg.externalPaymentAttemptId != null) {
          if (!leg.externalPaymentDeviceId?.trim()) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "تعذّر التحقق من شطر البطاقة في سند القبض",
                why: "معرّف جهاز محاولة الدفع مفقود للشق غير النقدي",
                doThis: "أكّد عملية البطاقة من نفس الجهاز ثم أعد حفظ السند",
              }),
            });
          }
          const aid = Number(leg.externalPaymentAttemptId);
          if (seenAttemptIds.has(aid)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "تعذّر حفظ سند القبض المقسّم",
                why: `محاولة الدفع الخارجي #${aid} مكرّرة في أكثر من جزء داخل السند`,
                doThis: "استخدم محاولة بطاقة واحدة لشطر البطاقة أو أكّد محاولة مستقلة لكل شطر",
              }),
            });
          }
          seenAttemptIds.add(aid);
        }
        sumLegs = sumLegs.plus(legAmt);
      }
      if (input.amount && !money(input.amount).eq(sumLegs)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "مجموع التقسيم لا يطابق مبلغ سند القبض",
            why: `مجموع أجزاء الدفع (${sumLegs.toFixed(2)}) لا يطابق مبلغ سند القبض (${money(input.amount).toFixed(2)})`,
            doThis: "عدّل مبلغ النقد أو البطاقة ليتساوى مجموعهما مع إجمالي السند تماماً",
          }),
        });
      }
    } else {
      assertInboundPaymentMethodEnabled(input.paymentMethod);
    }
  }
  const needsSupplierBookGate = async (tx: Tx) =>
    input.partyType === "CUSTOMER" ||
    (input.voucherType === "RECEIPT" && input.partyType === "SUPPLIER") ||
    (input.voucherType === "PAYMENT" &&
      input.partyType === "SUPPLIER" &&
      !!input.partyId &&
      !isSystemPaymentReference(input.referenceNumber) &&
      (await supplierScopeNeedsBookGateTx(tx, Number(input.partyId), {
        allowOverpay: Boolean(input.allowSupplierOverpay),
      })));

  if (splitLegs) {
    const splitTotalStr = splitLegs
      .reduce((acc, l) => acc.plus(money(l.amount)), money(0))
      .toFixed(2);
    const splitEnvelopeHash = idempotencyHash({
      branchId: Number(input.branchId),
      voucherType: input.voucherType,
      partyType: input.partyType ?? null,
      partyId: input.partyId ?? null,
      invoiceId: input.invoiceId ?? null,
      voucherCategoryId: input.voucherCategoryId ?? null,
      description: input.description?.trim() ?? null,
      totalAmount: splitTotalStr,
      legs: splitLegs.map((l) => ({
        method: l.method,
        amount: toDbMoney(money(l.amount)),
        attemptId: l.externalPaymentAttemptId ?? null,
        deviceId: l.externalPaymentDeviceId ?? null,
        referenceNumber: l.referenceNumber?.trim() || null,
        cardLastFour: l.cardLastFour?.trim() || null,
      })),
    });
    return withMysqlDeadlockRetry(() =>
      withSupplierBookVoucherTx(needsSupplierBookGate, async (tx) => {
        let splitEnvelopeReplay: number | null = null;
        if (input.clientRequestId) {
          const singleConflict = await findIdempotentRefId(
            tx,
            "voucher.create",
            input.clientRequestId,
          );
          if (singleConflict != null) {
            throw new TRPCError({
              code: "CONFLICT",
              message: appErrorMessage({
                what: "تعارض مفتاح عدم التكرار مع سند فردي سابق",
                why: "مفتاح الطلب استُخدم سابقاً لسند فردي ولا يمكن إعادة إرساله كسند مقسّم",
                doThis: "حدّث الشاشة لتوليد مفتاح طلب جديد قبل حفظ السند المقسّم",
              }),
            });
          }
          splitEnvelopeReplay = await checkIdempotency(
            tx,
            "voucher.create.split",
            input.clientRequestId,
            splitEnvelopeHash,
          );
        }
        const legResults: VoucherResult[] = [];
        for (let idx = 0; idx < splitLegs.length; idx++) {
          const leg = splitLegs[idx]!;
          const legReqId = `${input.clientRequestId}:leg:${idx}`;
          const existingLegRefId = await findIdempotentRefId(
            tx,
            "voucher.create",
            legReqId,
          );
          let resolvedRef = leg.referenceNumber?.trim() || input.referenceNumber?.trim() || null;
          let lockedChannel: "POS" | "PRINT_POS" | "SALES_COLLECTION" | null = null;
          if (leg.method !== "CASH" && leg.externalPaymentAttemptId != null) {
            const [attemptPreview] = await tx
              .select({
                channel: externalPaymentAttempts.channel,
                externalReference: externalPaymentAttempts.externalReference,
              })
              .from(externalPaymentAttempts)
              .where(eq(externalPaymentAttempts.id, Number(leg.externalPaymentAttemptId)))
              .limit(1);
            lockedChannel =
              attemptPreview?.channel === "POS" || attemptPreview?.channel === "PRINT_POS"
                ? attemptPreview.channel
                : "SALES_COLLECTION";
            if (existingLegRefId != null) {
              resolvedRef = attemptPreview?.externalReference ?? resolvedRef;
            } else {
              const lockedAttempt = await lockConfirmedExternalPaymentAttempt(
                tx,
                {
                  branchId: input.branchId,
                  channel: lockedChannel,
                  method: leg.method,
                  amount: leg.amount,
                  attemptId: leg.externalPaymentAttemptId,
                  deviceId: leg.externalPaymentDeviceId ?? null,
                },
                actor,
              );
              resolvedRef = lockedAttempt.externalReference;
            }
          }
          const { payments: _ignoredPayments, ...baseVoucherInput } = input;
          const resolvedInternalNote =
            baseVoucherInput.internalNote?.trim() ||
            (lockedChannel && leg.externalPaymentAttemptId != null && resolvedRef
              ? JSON.stringify({
                  externalPaymentReference: resolvedRef,
                  externalPaymentAttemptId: Number(leg.externalPaymentAttemptId),
                })
              : baseVoucherInput.internalNote);
          const legRes = await createVoucherTx(
            tx,
            {
              ...baseVoucherInput,
              amount: leg.amount,
              paymentMethod: leg.method,
              referenceNumber: resolvedRef,
              internalNote: resolvedInternalNote,
              cardLastFour:
                leg.method === "CARD"
                  ? (leg.cardLastFour ?? input.cardLastFour ?? "0000")
                  : null,
              clientRequestId: legReqId,
            },
            actor,
          );
          if (lockedChannel && leg.externalPaymentAttemptId != null) {
            await consumeExternalReceiptAllocationsTx(
              tx,
              {
                branchId: input.branchId,
                channel: lockedChannel,
                method: leg.method,
                amount: leg.amount,
                attemptId: leg.externalPaymentAttemptId,
                deviceId: leg.externalPaymentDeviceId ?? null,
              },
              [legRes.receiptId],
              actor,
            );
          }
          if (existingLegRefId == null && legRes.approvalStatus === "PENDING_APPROVAL") {
            enqueuePostCommit(tx, () =>
              notifyApprovalPendingByReceipt(legRes.receiptId),
            );
          }
          legResults.push(legRes);
        }
        const first = legResults[0]!;
        const last = legResults[legResults.length - 1]!;
        if (input.clientRequestId && splitEnvelopeReplay == null) {
          await recordIdempotencyKey(
            tx,
            "voucher.create.split",
            input.clientRequestId,
            first.receiptId,
            splitEnvelopeHash,
          );
        }
        return {
          ...first,
          receiptIds: legResults.map((r) => r.receiptId),
          voucherNumbers: legResults.map((r) => r.voucherNumber),
          balanceAfter: last.balanceAfter ?? first.balanceAfter,
          excessUnallocatedAmount: last.excessUnallocatedAmount,
        };
      }),
    );
  }

  return withMysqlDeadlockRetry(() =>
    withSupplierBookVoucherTx(
      needsSupplierBookGate,
      async (tx) => {
        const result = await createVoucherTx(tx, input, actor);
        // ن-٢-هـ (Codex ٢٩/٨): مسارُ الراوتر (`vouchers.create`) يمرّ هنا — إشعارٌ
        // مركزيٌّ يُغني عن حاجةِ الراوتر لاستدعاءِ notifier يدوياً.
        if (result.approvalStatus === "PENDING_APPROVAL") {
          enqueuePostCommit(tx, () =>
            notifyApprovalPendingByReceipt(result.receiptId),
          );
        }
        return result;
      },
    ),
  );
}
