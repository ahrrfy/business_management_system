import { settleCustomerReceiptTx, consumeCustomerReceiptCreditTx, reverseCustomerReceiptSettlementTx } from "../customerReceiptSettlement";
import { prepareSupplierBookVoucherTx, applySupplierBookVoucherTx, type LiveSupplierBookVoucherPlan } from "../purchase/supplierBookSettlement";
// اعتماد/رفض سند مُعلَّق (Maker-Checker، SOD-04: مالك نشط والمُعتمِد ≠ المُنشئ بلا استثناء).
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { assertAdvanceOriginalCancellationTx, restoreSupplierAdvanceRefundTx, prepareSupplierAdvanceRefundTx } from "../purchase/advanceRefund";
import { readAdvanceRefundEvidence } from "../purchase/advanceRefundEvidence";
import { logAuditTx } from "../auditService";
import { nextExchangeExecutionSeq } from "../exchange/helpers";
import { allocateVoucherToInvoiceTx } from "./invoiceAllocation";
import { pendingInstallmentTargetTx } from "../installment/receiptClaims";
import { assertInstallmentReceiptNotReversedTx } from "../installment/receiptAllocations";
import { assertNoNativeSupplierDebtForGenericPaymentTx } from "./supplierNativePaymentGuard";
import { linkedSupplierVoucherRequest, supplierVoucherConflict } from "./supplierPaymentLink";
import { assertBranchOwnership } from "./helpers";
import { createSupplierVoucherSettlementTx, prepareSupplierVoucherSettlementTx, withSupplierBookVoucherTx, receiptNeedsSupplierBookGateTx, loadSupplierBookVoucherMarkerTx, recordSupplierBookVoucherMarkerTx } from "./supplierSettlement";
import { decideSupplierPaymentInTx, SUPPLIER_PAYMENT_TREASURY_DECISION_CAPABILITY } from "../purchase/supplierPayments";
import {
  autoSettleCustomerAccountTx,
  autoSettleSupplierAccountTx,
} from "../reconciliation/autoSettlementService";
import Decimal from "decimal.js";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  accountingEntries,
  accrualObligationEvents,
  assetMaintenance,
  auditLogs,
  cashTransfers,
  customers,
  deliveryParties,
  digitalWalletTransactions,
  digitalWallets,
  employeeLoanRequests,
  employees,
  employeeSpotBonuses,
  employeeTerminations,
  exchangeHouses,
  exchangeTransactions,
  expenses,
  fixedAssets,
  idempotencyKeys,
  invoices,
  journalEntries,
  journalLines,
  purchaseOrders,
  receipts,
  shifts,
  suppliers,
  users,
} from "../../../drizzle/schema";
import {
  activateAdvanceForApprovedVoucherTx,
  assertEmployeeAdvanceVoucherRequestTx,
} from "../advances";
import {
  adjustCustomerBalance,
  adjustDeliveryBalance,
  adjustSupplierBalance,
  postEntry,
} from "../ledgerService";
import { appendDeliveryLedgerEntry } from "../delivery/lifecycle";
import { baghdadToday } from "../businessDay";
import { money, toDateStr, toDbMoney } from "../money";
import { openShiftIdTx, requireOpenShiftIdTx, shiftIdForCashTx } from "../shiftService";
import {
  assertApprovedTreasuryOutAvailable,
  assertCashOutAvailable,
  assertCashTransferAvailable,
  assertNonPhysicalOutReceipt,
  authorizeExternalTreasuryDisbursement,
  lockCashSourceForUpdate,
  type CashAccountRef,
  type ExternalTreasuryDisbursementApproval,
} from "../cash/cashAvailability";
import { type Actor, withTx } from "../tx";
import { unapplySupplierBookSettlementSourceTx } from "../purchase/supplierBookSettlement";
import { assertApprover, resolveApprovalActor } from "../approval/ownerGate";
import {
  voucherApprovalRetainsLegacy,
  voucherApprovalTrigger,
} from "@shared/approvalTriggers";
import { computeSignature } from "./helpers";
import type { PartyType, PaymentMethod } from "./types";
import {
  createSystemPaymentRequestTx,
  isCanonicalSystemPaymentRequest,
  hasSystemPaymentRequestEnvelope,
  isSystemPaymentReference,
  parseTerminationSettlementReference,
  parseSystemPaymentRequest,
  terminationSettlementReference,
  type PrelockedVoucherContext,
  type SystemPaymentRequest,
} from "./create";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  signedPostingLines,
  type AccountRole,
  type PostingIntent,
  type PostingProfile,
  type PostingSourceComponents,
} from "../accounting/postingEngine";
import {
  expenseAccrualSettlement,
  fixedAssetAccrualSettlement,
} from "../accounting/accrualPosting";
import {
  assertAccrualRequestBindingTx,
  lockAccrualRecognitionTx,
  transitionAccrualObligationTx,
} from "../accounting/accrualObligations";
import {
  rejectAccrualCorrectionRefundTx,
  settleAccrualCorrectionRefundTx,
} from "../accounting/accrualCorrection";
import { postExchangeControlReclassification } from "../exchange/controlClassification";
import { loadVoucherCategoryForPosting } from "./categoryAccounting";
import { voucherPostingPlan } from "./posting";
import type { VoucherCategoryPostingRole } from "../../../shared/voucherCategoryAccounting";
import { settleTerminationVoucherTx } from "../terminationSettlementService";
import { closeDeferredSaleRefundEffectsTx } from "../reversal/deferredRefund";
import type { PayrollPaymentMethod } from "../payroll/types";
import type { Tx } from "../../db";
import {
  cancelLockedEmployeeAdvanceTx,
  lockUntouchedEmployeeAdvanceForCancellationTx,
  type LockedEmployeeAdvanceCancellation,
} from "../advances";
import {
  expensePaymentResubmitDescriptionSuffix,
  expensePaymentResubmitKey,
  parseExpensePaymentResubmitDescription,
  parseExpensePaymentResubmitKey,
} from "./resubmitLineage";
import { withMysqlDeadlockRetry } from "./deadlockRetry";
import {
  pendingPurchaseSupplierPaymentsTx,
  purchaseCashSettlementUsesClearingTx,
  purchaseOrderPayableBalanceTx,
} from "../purchase/internal";
import {
  assertPurchaseUsdResubmissionAvailableTx,
  assertPurchaseUsdSettlementMaterializedTx,
  materializePurchaseUsdSettlementTx,
  reversePurchaseUsdSettlementTx,
} from "../purchase/usdSettlement";

type VoucherPostingPlan = {
  intent: PostingIntent;
  sourceComponents: PostingSourceComponents;
};

type AccrualSettlementSystemRequest = Extract<
  SystemPaymentRequest,
  {
    kind:
      | "ASSET_ACQUISITION"
      | "ASSET_MAINTENANCE"
      | "ASSET_SUPPLIER_SETTLEMENT"
      | "PURCHASE_SHIPPING";
  }
>;

function isAccrualSettlementSystemRequest(
  request: SystemPaymentRequest | null,
): request is AccrualSettlementSystemRequest {
  return (
    request?.kind === "ASSET_ACQUISITION" ||
    request?.kind === "ASSET_MAINTENANCE" ||
    request?.kind === "ASSET_SUPPLIER_SETTLEMENT" ||
    request?.kind === "PURCHASE_SHIPPING"
  );
}

async function assertAccrualSettlementReceiptBindingTx(
  tx: Tx,
  receipt: typeof receipts.$inferSelect,
  request: AccrualSettlementSystemRequest,
  expectedStatus:
    | "PAYMENT_PENDING"
    | "ACCRUED_UNPAID"
    | "PAYABLE_UNSETTLED"
    | "PAID"
    | ReadonlyArray<
        "PAYMENT_PENDING" | "ACCRUED_UNPAID" | "PAYABLE_UNSETTLED" | "PAID"
      >,
) {
  const branchId = Number(receipt.branchId);
  const amount = money(receipt.amount);
  const obligation = await assertAccrualRequestBindingTx(tx, {
    obligationId: request.obligationId,
    sourceHash: request.obligationSourceHash,
    branchId,
    amount: toDbMoney(amount),
    beneficiaryType: request.beneficiaryType,
    beneficiaryId: request.beneficiaryId,
    beneficiaryName: request.beneficiaryNameSnapshot,
    evidenceReference: request.sourceEvidenceReference,
  });
  const expectedKind =
    request.kind === "ASSET_ACQUISITION"
      ? "ASSET_ACQUISITION_CASH"
      : request.kind === "ASSET_SUPPLIER_SETTLEMENT"
        ? "ASSET_ACQUISITION_SUPPLIER"
        : request.kind;
  const receiptPartyMatches =
    request.kind === "ASSET_SUPPLIER_SETTLEMENT"
      ? receipt.partyType === "SUPPLIER" &&
        Number(receipt.partyId) === request.supplierId &&
        request.beneficiaryType === "SUPPLIER" &&
        request.beneficiaryId === request.supplierId
      : receipt.partyType === "OTHER" && receipt.partyId == null;
  const sourceForeignKeysMatch =
    request.kind === "PURCHASE_SHIPPING"
      ? Number(obligation.purchaseOrderId) === request.purchaseOrderId
      : request.kind === "ASSET_MAINTENANCE"
        ? Number(obligation.assetId) === request.assetId &&
          Number(obligation.maintenanceId) === request.maintenanceId
        : Number(obligation.assetId) === request.assetId;
  const paymentRequestEvents = await tx
    .select()
    .from(accrualObligationEvents)
    .where(
      and(
        eq(accrualObligationEvents.obligationId, request.obligationId),
        eq(accrualObligationEvents.eventType, "PAYMENT_REQUESTED"),
        eq(accrualObligationEvents.receiptId, Number(receipt.id)),
      ),
    )
    .for("update")
    .limit(2);
  const paymentRequestEvent = paymentRequestEvents[0];
  const expectedStatuses = Array.isArray(expectedStatus)
    ? expectedStatus
    : [expectedStatus];
  if (
    obligation.kind !== expectedKind ||
    !expectedStatuses.includes(
      obligation.status as (typeof expectedStatuses)[number],
    ) ||
    obligation.plannedPaymentMethod !== receipt.paymentMethod ||
    receipt.direction !== "OUT" ||
    !sourceForeignKeysMatch ||
    !receiptPartyMatches ||
    (receipt.counterpartyName ?? "") !== request.beneficiaryNameSnapshot ||
    paymentRequestEvents.length !== 1 ||
    !paymentRequestEvent ||
    paymentRequestEvent.accountingEntryId != null ||
    paymentRequestEvent.reviewerId != null ||
    Number(paymentRequestEvent.actorId) !== Number(receipt.createdBy ?? 0) ||
    !money(paymentRequestEvent.amount).eq(amount) ||
    paymentRequestEvent.evidenceReference !== request.sourceEvidenceReference
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "طلب تسوية الاستحقاق لا يطابق الالتزام أو المستفيد أو حدث طلب الدفع المثبت",
    });
  }
  return obligation;
}

function terminationVoucherPaymentMethod(
  direction: "IN" | "OUT",
  paymentMethod: PaymentMethod,
): PayrollPaymentMethod {
  if (direction !== "OUT") {
    throw new TRPCError({
      code: "CONFLICT",
      message: "طلب تسوية نهاية الخدمة يجب أن يكون سند صرف",
    });
  }
  switch (paymentMethod) {
    case "CASH":
    case "CARD":
    case "TRANSFER":
    case "WALLET":
      return paymentMethod;
    case "CHECK":
    case "EXCHANGE":
      throw new TRPCError({
        code: "CONFLICT",
        message: "طريقة دفع تسوية نهاية الخدمة لا تطابق عقد الرواتب",
      });
  }
}

function voucherPaymentAssetRole(
  method: PaymentMethod,
  direction: "IN" | "OUT",
  cashBucket: "DRAWER" | "TREASURY" | null,
): AccountRole | null {
  switch (method) {
    case "CASH":
      return cashBucket === "DRAWER"
        ? "CASH"
        : cashBucket === "TREASURY"
          ? "TREASURY_CASH"
          : null;
    case "CARD":
    case "TRANSFER":
      return "CARD_BANK";
    case "CHECK":
      // A received cheque is an asset in hand. An issued cheque clears the bank;
      // it must never reduce CHECKS_RECEIVABLE.
      return direction === "IN" ? "CHECKS_RECEIVABLE" : "CARD_BANK";
    case "WALLET":
      return "PAYMENT_WALLET";
    case "EXCHANGE":
      return null;
  }
}

function signedSourceComponents(
  debitRole: AccountRole,
  creditRole: AccountRole,
  signedAmount: ReturnType<typeof money>,
): PostingSourceComponents {
  const absolute = signedAmount.abs();
  return signedAmount.isNegative()
    ? {
        roleDebits: { [creditRole]: absolute },
        roleCredits: { [debitRole]: absolute },
      }
    : {
        roleDebits: { [debitRole]: absolute },
        roleCredits: { [creditRole]: absolute },
      };
}

function twoRolePostingPlan(
  profile: PostingProfile,
  entryType: "PURCHASE" | "PAYMENT_IN" | "PAYMENT_OUT" | "ADJUST",
  debitRole: AccountRole,
  creditRole: AccountRole,
  signedAmount: ReturnType<typeof money>,
): VoucherPostingPlan {
  const sourceComponents = signedSourceComponents(
    debitRole,
    creditRole,
    signedAmount,
  );
  return {
    intent: createPostingIntent(
      profile,
      entryType,
      signedPostingLines(debitRole, creditRole, signedAmount),
      sourceComponents,
    ),
    sourceComponents,
  };
}

export function resolveCancellationSupplierKindFromOriginalPosting(evidence: {
  postingProfiles: Array<string | null | undefined>;
  journalRoles: Array<string | null | undefined>;
  fallbackSupplierKind: "REGULAR" | "CONSIGNOR" | null;
}): "REGULAR" | "CONSIGNOR" | null {
  const profiles = evidence.postingProfiles.filter(
    (p): p is string => typeof p === "string" && p.length > 0,
  );
  const roles = evidence.journalRoles.filter(
    (r): r is string => typeof r === "string" && r.length > 0,
  );
  if (
    profiles.some(
      (p) =>
        p === "PAYMENT_OUT_CONSIGNOR" || p === "PAYMENT_IN_CONSIGNOR_REFUND",
    ) ||
    roles.some((r) => r === "CONSIGNMENT_PAYABLE")
  ) {
    return "CONSIGNOR";
  }
  if (
    profiles.some(
      (p) =>
        p === "PAYMENT_OUT_SUPPLIER" || p === "PAYMENT_IN_SUPPLIER_REFUND",
    ) ||
    roles.some((r) => r === "AP" || r === "ACCOUNTS_PAYABLE")
  ) {
    return "REGULAR";
  }
  return evidence.fallbackSupplierKind;
}

function approvedVoucherPostingPlan(args: {
  direction: "IN" | "OUT";
  paymentMethod: PaymentMethod;
  cashBucket: "DRAWER" | "TREASURY" | null;
  partyType: PartyType | null;
  amount: ReturnType<typeof money>;
  referenceNumber: string | null;
  systemKind: SystemPaymentRequest["kind"] | null;
  categoryPostingRole?: VoucherCategoryPostingRole | null;
  categoryReversalOfDirection?: "IN" | "OUT" | null;
  originalDirectionForCancellation?: "IN" | "OUT" | null;
  purchaseCashClearing: boolean;
  supplierKind?: "REGULAR" | "CONSIGNOR" | "SUPPLIER" | null;
}): VoucherPostingPlan | null {
  const assetRole = voucherPaymentAssetRole(
    args.paymentMethod,
    args.originalDirectionForCancellation ?? args.direction,
    args.cashBucket,
  );
  if (!assetRole) return null;

  if (args.systemKind === "ASSET_SUPPLIER_SETTLEMENT") {
    return twoRolePostingPlan(
      "PAYMENT_OUT_SUPPLIER",
      "PAYMENT_OUT",
      "AP",
      assetRole,
      args.amount,
    );
  }
  if (args.systemKind === "ASSET_ACQUISITION") {
    return fixedAssetAccrualSettlement(assetRole, args.amount);
  }
  if (args.systemKind === "PURCHASE_SUPPLIER") {
    const liabilityRole = args.purchaseCashClearing
      ? ("OTHER_LIABILITY" as const)
      : ("AP" as const);
    return args.direction === "OUT"
      ? twoRolePostingPlan(
          args.purchaseCashClearing
            ? "PAYMENT_OUT_PURCHASE_CASH_CLEARING"
            : "PAYMENT_OUT_SUPPLIER",
          "PAYMENT_OUT",
          liabilityRole,
          assetRole,
          args.amount,
        )
      : twoRolePostingPlan(
          args.purchaseCashClearing
            ? "PAYMENT_IN_PURCHASE_CASH_CLEARING"
            : "PAYMENT_IN_SUPPLIER_REFUND",
          "PAYMENT_IN",
          assetRole,
          liabilityRole,
          args.amount,
        );
  }
  if (
    args.systemKind === "PURCHASE_SHIPPING" ||
    args.systemKind === "ASSET_MAINTENANCE"
  ) {
    // Recognition already posted Dr expense / Cr ACCRUED_EXPENSES. Approval
    // clears that liability and is the sole cash materialization point.
    return expenseAccrualSettlement(assetRole, args.amount);
  }
  if (args.systemKind === "EMPLOYEE_ADVANCE") {
    return args.direction === "OUT"
      ? twoRolePostingPlan(
          "PAYMENT_OUT_EMPLOYEE_ADVANCE",
          "PAYMENT_OUT",
          "EMPLOYEE_ADVANCES",
          assetRole,
          args.amount,
        )
      : twoRolePostingPlan(
          "PAYMENT_IN_OTHER",
          "PAYMENT_IN",
          assetRole,
          "EMPLOYEE_ADVANCES",
          args.amount,
        );
  }

  if (args.partyType === "CUSTOMER") {
    return args.direction === "IN"
      ? twoRolePostingPlan(
          "PAYMENT_IN_CUSTOMER",
          "PAYMENT_IN",
          assetRole,
          "AR",
          args.amount,
        )
      : twoRolePostingPlan(
          "PAYMENT_OUT_CUSTOMER_REFUND",
          "PAYMENT_OUT",
          "AR",
          assetRole,
          args.amount,
        );
  }
  if (args.partyType === "SUPPLIER") {
    const isConsignor = args.supplierKind === "CONSIGNOR";
    const liabilityRole = isConsignor ? "CONSIGNMENT_PAYABLE" : "AP";
    return args.direction === "OUT"
      ? twoRolePostingPlan(
          isConsignor ? "PAYMENT_OUT_CONSIGNOR" : "PAYMENT_OUT_SUPPLIER",
          "PAYMENT_OUT",
          liabilityRole,
          assetRole,
          args.amount,
        )
      : twoRolePostingPlan(
          isConsignor
            ? "PAYMENT_IN_CONSIGNOR_REFUND"
            : "PAYMENT_IN_SUPPLIER_REFUND",
          "PAYMENT_IN",
          assetRole,
          liabilityRole,
          args.amount,
        );
  }
  if (args.partyType === "DELIVERY_PARTY") {
    if (args.originalDirectionForCancellation === "IN") {
      return twoRolePostingPlan(
        "PAYMENT_OUT_DELIVERY_FLOAT_REVERSAL",
        "PAYMENT_OUT",
        "DELIVERY_FLOAT",
        assetRole,
        args.amount,
      );
    }
    if (args.originalDirectionForCancellation === "OUT") {
      return twoRolePostingPlan(
        "PAYMENT_IN_COURIER_PAYABLE_REVERSAL",
        "PAYMENT_IN",
        assetRole,
        "COURIER_PAYABLE",
        args.amount,
      );
    }
    return args.direction === "IN"
      ? twoRolePostingPlan(
          "PAYMENT_IN_DELIVERY_PARTY",
          "PAYMENT_IN",
          assetRole,
          "DELIVERY_FLOAT",
          args.amount,
        )
      : twoRolePostingPlan(
          "PAYMENT_OUT_COURIER",
          "PAYMENT_OUT",
          "COURIER_PAYABLE",
          assetRole,
          args.amount,
        );
  }

  if (args.partyType === "OTHER" && args.categoryPostingRole) {
    return (
      voucherPostingPlan({
        entryType: args.direction === "IN" ? "PAYMENT_IN" : "PAYMENT_OUT",
        partyType: args.partyType,
        paymentMethod: args.paymentMethod,
        cashBucket: args.cashBucket,
        amount: args.amount,
        referenceNumber: args.referenceNumber,
        categoryPostingRole: args.categoryPostingRole,
        categoryReversalOfDirection: args.categoryReversalOfDirection,
      }) ?? null
    );
  }

  return null;
}

export interface ApproveVoucherResult {
  receiptId: number;
  voucherNumber: string;
  approvalStatus: "APPROVED";
  signatureHash: string;
  replayed: boolean;
  balanceBefore?: string;
  balanceAfter?: string;
  excessUnallocatedAmount?: string;
}

/** اعتماد سند مُعلَّق (Maker-Checker): يُسجّل الأثر المالي ويُختم بـsignatureHash.
 *
 * عقد المالك: المُعتمِد حساب users نشط وisOwner=true — هذا وحده هو الحارس (٣/٩/٢٦).
 * ⭐ **قرار المالك:** «لا اعتماد ثانٍ بعد المالك؛ المالك أعلى سلطة» — أُزيل شرط «مختلفٌ عن
 * المُنشئ» الذي كان يمنع مالكاً وحيداً فعّالاً (يُنشئ سنداته ويعتمدها بنفسه) من اعتماد أيّ سندٍ
 * أنشأه هو شخصياً، رغم وجود مُلّاكٍ آخرين نشطين في النظام لم يكونوا طرفاً في ذلك السند تحديداً.
 * الاعتمادُ الذاتيّ للمالك يبقى كاملَ الأثر التدقيقيّ: createdBy وapprovedBy يُسجَّلان كما هما.
 * إعادة اعتماد سند APPROVED idempotent: تعيد البصمة بلا أي كتابة أو أثر مالي ثانٍ.
 */
export interface ApproveVoucherOptions {
  cashSource?: {
    mode: "DRAWER" | "TREASURY";
    shiftId?: number | null;
  };
  /**
   * تجاوز محكوم وصريح لمصدر الصرف عندما تُغلق وردية الدرج الأصلية لسند
   * TERMINATION_SETTLEMENT أو EMP-BONUS قبل الاعتماد. لا يُنفَّذ تحويل صامت أبداً؛
   * يلزم اختيار صريح من المالك للخزينة أو لوردية مفتوحة مع سبب موثّق.
   */
  cashSourceOverride?: {
    mode: "DRAWER" | "TREASURY";
    shiftId?: number | null;
    reason: string;
  };
  prelockedContext?: PrelockedVoucherContext;
}

export async function approveVoucher(
  receiptId: number,
  actor: Actor,
  options?: ApproveVoucherOptions,
): Promise<ApproveVoucherResult> {
  return withSupplierBookVoucherTx(tx => receiptNeedsSupplierBookGateTx(tx, receiptId), tx => approveVoucherTx(tx, receiptId, actor, options));
}

/**
 * النسخة الذرية من اعتماد السند. تستعملها عملية الإنشاء عندما يكون المنشئ مالكاً،
 * كي يقع إنشاء الطلب واعتماده وأثره المالي في معاملة واحدة بلا نافذة طلب معلّق.
 */
export async function approveVoucherTx(
  tx: Tx,
  receiptId: number,
  actor: Actor,
  options?: ApproveVoucherOptions,
): Promise<ApproveVoucherResult> {
  const [preview] = await tx
    .select()
    .from(receipts)
    .where(eq(receipts.id, receiptId))
    .limit(1);
  const [linkedTransferPreview] = preview
    ? await tx
        .select()
        .from(cashTransfers)
        .where(eq(cashTransfers.sentReceiptId, receiptId))
        .limit(1)
    : [];
  const [linkedSpotBonusPreview] =
    preview && preview.referenceNumber?.startsWith("EMP-BONUS:")
      ? await tx
          .select()
          .from(employeeSpotBonuses)
          .where(eq(employeeSpotBonuses.voucherId, receiptId))
          .limit(1)
      : [];
  if (!preview || (preview.voucherNumber == null && !linkedTransferPreview)) {
    throw new TRPCError({ code: "NOT_FOUND", message: "السند غير موجود" });
  }
  if (preview.internalNote?.startsWith("COMPONENT_REFUND_PENDING:")) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "بانتظار تأكيد الرد الخارجي الفعلي",
        why: "هذا السند مرتبط بحق مكوّن أصلي ولم يصل إثبات تنفيذ مزود الدفع بعد",
        doThis:
          "افتح حالة النقص والتعويض وأدخل مرجع الرد الحقيقي لتأكيد السند نفسه دون إنشاء رد جديد",
      }),
    });
  }
  const [approverPreview] = await tx
    .select()
    .from(users)
    .where(eq(users.id, actor.userId))
    .limit(1);
  if (!approverPreview?.isActive || !approverPreview.isOwner) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "اعتماد السندات محصور بحساب مالك نشط",
    });
  }
  const previewApproverActor: Actor = {
    userId: actor.userId,
    branchId: Number(approverPreview.branchId ?? actor.branchId),
    role: approverPreview.role,
    isOwner: true,
  };
  let supplierBookMarker = await loadSupplierBookVoucherMarkerTx(tx, receiptId);
  const [overpayAuditRow] =
    preview.direction === "OUT" && preview.partyType === "SUPPLIER"
      ? await tx
          .select({ id: auditLogs.id })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.action, "voucher.supplierOverpay"),
              eq(auditLogs.entityType, "receipt"),
              eq(auditLogs.entityId, String(receiptId)),
            ),
          )
          .limit(1)
      : [];
  const hasSupplierOverpayAudit = Boolean(overpayAuditRow);
  const effectiveAllowSupplierOverpay = Boolean(
    supplierBookMarker?.allowSupplierOverpay || hasSupplierOverpayAudit,
  );
  if (supplierBookMarker?.cashSource) {
    if (options?.cashSource && (options.cashSource.mode !== supplierBookMarker.cashSource.mode || (options.cashSource.shiftId ?? null) !== (supplierBookMarker.cashSource.shiftId ?? null))) throw supplierVoucherConflict("مصدر نقد السند الدفتري لا يطابق المصدر المحفوظ");
    options = { ...options, cashSource: supplierBookMarker.cashSource };
  }
  if ((supplierBookMarker || hasSupplierOverpayAudit) && options?.cashSource && (preview.paymentMethod !== "CASH" || options.cashSource.mode !== "TREASURY" || options.cashSource.shiftId != null))
    throw supplierVoucherConflict("تسوية السند الدفترية تدعم الخزينة الإدارية فقط ولا تقبل وردية أو مصدراً نقدياً لطريقة غير نقدية");
  let supplierBookPlan: LiveSupplierBookVoucherPlan | null = null;
  let supplierRequest = await linkedSupplierVoucherRequest(tx, receiptId);
  if (!supplierRequest && preview.direction === "OUT" && preview.partyType === "SUPPLIER" && preview.status === "PENDING" &&
    ["CASH", "CARD", "TRANSFER", "WALLET"].includes(preview.paymentMethod) &&
    preview.approvalStatus === "PENDING_APPROVAL" && !hasSystemPaymentRequestEnvelope(preview.internalNote) && !isSystemPaymentReference(preview.referenceNumber)) {
    if (preview.paymentMethod === "CASH") await lockCashSourceForUpdate(tx, { branchId: Number(preview.branchId), cashBucket: "TREASURY", shiftId: null });
    const [creator] = await tx.select().from(users).where(eq(users.id, preview.createdBy!)).limit(1);
    if (!creator?.isActive) throw supplierVoucherConflict("مقدم سند الصرف غير نشط؛ أعد تقديم السند من حساب نشط");
    const originalActor: Actor = { userId: creator.id, branchId: Number(creator.branchId ?? preview.branchId), role: creator.role };
    const originalInput = { voucherType: "PAYMENT" as const, branchId: Number(preview.branchId), amount: preview.amount,
      paymentMethod: preview.paymentMethod as PaymentMethod, partyType: "SUPPLIER" as const, partyId: preview.partyId,
      description: preview.description ?? "سداد المورد", referenceNumber: preview.referenceNumber, clientRequestId: `VOUCHER-UPGRADE:${receiptId}`,
      ...(effectiveAllowSupplierOverpay ? { allowSupplierOverpay: true } : {}) };
    supplierBookPlan = await prepareSupplierBookVoucherTx(
      tx,
      {
        supplierId: Number(preview.partyId),
        branchId: Number(preview.branchId),
        amount: preview.amount,
        receiptId,
        voucherDate: toDateStr(preview.voucherDate ?? preview.createdAt),
        allocations: supplierBookMarker?.allocations,
        allowSupplierOverpay: effectiveAllowSupplierOverpay,
      },
      previewApproverActor,
    );
    if (supplierBookPlan && !supplierBookMarker) {
      await recordSupplierBookVoucherMarkerTx(tx, receiptId, originalInput, supplierBookPlan, originalActor);
      supplierBookMarker = await loadSupplierBookVoucherMarkerTx(tx, receiptId);
    }
    if (supplierBookMarker && !supplierBookPlan) throw supplierVoucherConflict("لم يعد دليل رصيد السند الدفتري صالحاً للاعتماد");
    const allocations = !supplierBookPlan ? await prepareSupplierVoucherSettlementTx(tx, originalInput, originalActor) : null;
    if (allocations) {
      await createSupplierVoucherSettlementTx(tx, preview, originalInput, allocations, originalActor);
      supplierRequest = await linkedSupplierVoucherRequest(tx, receiptId);
    }
  }
  if (supplierRequest) {
    const supplierVoucherNumber = String(preview.voucherNumber ?? "");
    await assertBranchOwnership(tx, previewApproverActor, preview.branchId, "سند المورد");
    if (preview.status === "COMPLETED" && preview.approvalStatus === "APPROVED" && supplierRequest.status === "APPROVED" && preview.signatureHash) {
      return { receiptId, voucherNumber: supplierVoucherNumber, approvalStatus: "APPROVED", signatureHash: preview.signatureHash, replayed: true };
    }
    const [supBefore] = await tx
      .select({ currentBalance: suppliers.currentBalance })
      .from(suppliers)
      .where(eq(suppliers.id, Number(preview.partyId)))
      .for("share")
      .limit(1);
    const result = await decideSupplierPaymentInTx(tx, { requestId: supplierRequest.id, decisionKey: `VOUCHER-APPROVE:${receiptId}`, action: "APPROVE", reviewReason: `اعتماد وصرف سند ${preview.voucherNumber}` }, previewApproverActor, SUPPLIER_PAYMENT_TREASURY_DECISION_CAPABILITY);
    if (result.status !== "APPROVED") throw supplierVoucherConflict("لم يكتمل اعتماد طلب السداد المرتبط");
    const [completed] = await tx.select().from(receipts).where(eq(receipts.id, receiptId)).for("share").limit(1);
    if (!completed?.signatureHash) throw supplierVoucherConflict("لم يكتمل ختم سند الصرف المرتبط");
    const [supAfter] = await tx
      .select({ currentBalance: suppliers.currentBalance })
      .from(suppliers)
      .where(eq(suppliers.id, Number(preview.partyId)))
      .limit(1);
    const balanceBefore = supBefore ? toDbMoney(supBefore.currentBalance) : undefined;
    const balanceAfter = supAfter ? toDbMoney(supAfter.currentBalance) : undefined;
    if (balanceBefore != null && balanceAfter != null && preview.partyId != null) {
      await logAuditTx(tx, previewApproverActor, {
        action: "voucher.balanceSnapshot",
        entityType: "receipt",
        entityId: String(receiptId),
        branchId: Number(preview.branchId),
        newValue: {
          version: 1,
          partyType: "SUPPLIER",
          partyId: Number(preview.partyId),
          balanceBefore,
          balanceAfter,
          excessUnallocatedAmount: "0.00",
        },
      });
    }
    return {
      receiptId,
      voucherNumber: supplierVoucherNumber,
      approvalStatus: "APPROVED",
      signatureHash: completed.signatureHash,
      replayed: result.idempotent,
      ...(balanceBefore != null ? { balanceBefore } : {}),
      ...(balanceAfter != null ? { balanceAfter } : {}),
      excessUnallocatedAmount: "0.00",
    };
  }
  const cashOutPreview =
    preview.direction === "OUT" && preview.paymentMethod === "CASH";
  const cashInPreview =
    preview.direction === "IN" && preview.paymentMethod === "CASH";
  const systemRequestPreview = parseSystemPaymentRequest(preview.internalNote);
  if (
    !linkedSpotBonusPreview &&
    (isSystemPaymentReference(preview.referenceNumber) ||
      hasSystemPaymentRequestEnvelope(preview.internalNote)) &&
    (!systemRequestPreview ||
      !isCanonicalSystemPaymentRequest(
        systemRequestPreview,
        preview.referenceNumber,
      ))
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "مرجع نظامي بلا payload موثوق — أوقف الاعتماد وراجع التدقيق",
    });
  }
  let employeeAdvanceDrawer: number | null = null;
  let pinnedOutDrawerShiftId: number | null = null;
  let closedDrawerFallbackPreview: {
    kind: "EMP_BONUS" | "TERMINATION_SETTLEMENT";
    originalShiftId: number | null;
    mode: "DRAWER" | "TREASURY";
    shiftId: number | null;
    reason: string;
  } | null = null;
  const resolveOpenShiftInBranchTx = async (
    candidateShiftId: number | null | undefined,
    expectedBranchId: number,
  ): Promise<number | null> => {
    if (candidateShiftId == null) return null;
    const [lockedShift] = await tx
      .select({
        id: shifts.id,
        status: shifts.status,
        branchId: shifts.branchId,
      })
      .from(shifts)
      .where(eq(shifts.id, Number(candidateShiftId)))
      .for("update")
      .limit(1);
    if (
      lockedShift &&
      lockedShift.status === "OPEN" &&
      Number(lockedShift.branchId) === expectedBranchId
    ) {
      return Number(lockedShift.id);
    }
    return null;
  };
  if (
    systemRequestPreview?.kind === "EMPLOYEE_ADVANCE" &&
    preview.approvalStatus !== "APPROVED" &&
    preview.paymentMethod === "CASH"
  ) {
    const targetBranchId = Number(preview.branchId);
    if (options?.cashSource?.mode === "TREASURY" || preview.cashBucket === "TREASURY") {
      employeeAdvanceDrawer = null;
      if (options?.cashSource) {
        options = { ...options, cashSource: { mode: "TREASURY" } };
      }
    } else if (options?.cashSource?.mode === "DRAWER") {
      if (options.cashSource.shiftId != null) {
        employeeAdvanceDrawer = await resolveOpenShiftInBranchTx(
          options.cashSource.shiftId,
          targetBranchId,
        );
      } else if (preview.shiftId != null) {
        employeeAdvanceDrawer = await resolveOpenShiftInBranchTx(
          Number(preview.shiftId),
          targetBranchId,
        );
      } else {
        const [actorOpenShift] = await tx
          .select({ id: shifts.id })
          .from(shifts)
          .where(
            and(
              eq(shifts.userId, actor.userId),
              eq(shifts.branchId, targetBranchId),
              eq(shifts.status, "OPEN"),
            ),
          )
          .orderBy(asc(shifts.id))
          .limit(1);
        employeeAdvanceDrawer =
          actorOpenShift != null
            ? await resolveOpenShiftInBranchTx(
                Number(actorOpenShift.id),
                targetBranchId,
              )
            : null;
      }
      if (employeeAdvanceDrawer == null) {
        options = { ...options, cashSource: { mode: "TREASURY" } };
      } else {
        pinnedOutDrawerShiftId = employeeAdvanceDrawer;
      }
    } else if (preview.shiftId != null) {
      // لا تكتب shiftId الخاص بوردية المالك الشخصية فوق shiftId الكاشير الأصلي:
      // إن كانت الوردية الأصلية ما تزال مفتوحة فاستخدمها، وإن أُغلقت فوجّه الصرف للخزينة.
      employeeAdvanceDrawer = await resolveOpenShiftInBranchTx(
        Number(preview.shiftId),
        targetBranchId,
      );
      pinnedOutDrawerShiftId = employeeAdvanceDrawer;
    } else {
      employeeAdvanceDrawer = null;
    }
  } else if (
    cashOutPreview &&
    preview.approvalStatus !== "APPROVED" &&
    ((linkedSpotBonusPreview &&
      preview.cashBucket === "DRAWER" &&
      preview.shiftId != null) ||
      (systemRequestPreview?.kind === "TERMINATION_SETTLEMENT" &&
        systemRequestPreview.cashBucket === "DRAWER"))
  ) {
    const fallbackKind = linkedSpotBonusPreview
      ? ("EMP_BONUS" as const)
      : ("TERMINATION_SETTLEMENT" as const);
    const origShiftId = linkedSpotBonusPreview
      ? Number(preview.shiftId)
      : (systemRequestPreview?.kind === "TERMINATION_SETTLEMENT"
          ? systemRequestPreview.shiftId ?? null
          : null);
    const openOriginalShiftId = await resolveOpenShiftInBranchTx(
      origShiftId,
      Number(preview.branchId),
    );
    if (options?.cashSourceOverride) {
      const overrideReason = options.cashSourceOverride.reason.trim();
      if (overrideReason.length < 5) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "سبب تغيير مصدر الصرف مطلوب",
            why: "تحويل مصدر صرف سند بعد إغلاق الوردية الأصلية يتطلب سبباً تدقيقياً واضحاً (5 أحرف على الأقل)",
            doThis: "أدخل سبب اختيار المصدر البديل ثم أعد اعتماد السند",
          }),
        });
      }
      if (openOriginalShiftId != null) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "الوردية الأصلية المثبتة ما زالت مفتوحة",
            why: `لا يُسمح بتغيير مصدر الصرف طالما الوردية الأصلية (#${openOriginalShiftId}) ما زالت مفتوحة وصالحة`,
            doThis: "اعتمد السند على ورديته الأصلية دون تجاوز المصدر، أو ارفض الطلب وأعد إصداره",
          }),
        });
      }
      if (options.cashSourceOverride.mode === "DRAWER") {
        const targetShiftId = options.cashSourceOverride.shiftId ?? null;
        const resolvedTargetShift = await resolveOpenShiftInBranchTx(
          targetShiftId,
          Number(preview.branchId),
        );
        if (resolvedTargetShift == null) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "الوردية البديلة المختارة غير صالحة للصرف",
              why: "يجب اختيار وردية مفتوحة حالياً وتتبع نفس فرع السند عند الصرف من الدرج",
              doThis: "اختر وردية مفتوحة صالحة في الفرع أو اختر الصرف الصريح من خزينة الفرع",
            }),
          });
        }
        closedDrawerFallbackPreview = {
          kind: fallbackKind,
          originalShiftId: origShiftId,
          mode: "DRAWER",
          shiftId: resolvedTargetShift,
          reason: overrideReason,
        };
      } else {
        closedDrawerFallbackPreview = {
          kind: fallbackKind,
          originalShiftId: origShiftId,
          mode: "TREASURY",
          shiftId: null,
          reason: overrideReason,
        };
      }
    } else if (openOriginalShiftId == null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what:
            fallbackKind === "EMP_BONUS"
              ? "تعذّر اعتماد صرف المكافأة — الوردية المثبتة أُغلقت"
              : "تعذّر اعتماد صرف تسوية نهاية الخدمة — الوردية المثبتة أُغلقت",
          why: "الوردية الأصلية المثبتة على طلب الصرف أُغلقت قبل الاعتماد ولا يجوز تحويل العهدة صامتاً دون اختيار صريح",
          doThis:
            fallbackKind === "EMP_BONUS"
              ? "اختر صراحةً الصرف من خزينة الفرع أو وردية مفتوحة أخرى مع سبب موثّق عند الاعتماد، أو ارفض السند وأعد الصرف"
              : "اختر صراحةً الصرف من خزينة الفرع أو وردية مفتوحة أخرى مع سبب موثّق عند الاعتماد، أو ارفض السند وأعد إصداره بمصدر صرف جديد",
        }),
      });
    }
  } else if (
    cashOutPreview &&
    preview.approvalStatus !== "APPROVED" &&
    preview.shiftId != null &&
    !options?.cashSource &&
    !linkedSpotBonusPreview &&
    systemRequestPreview?.kind !== "VOUCHER_CANCELLATION" &&
    systemRequestPreview?.kind !== "PURCHASE_SHIPPING" &&
    systemRequestPreview?.kind !== "TERMINATION_SETTLEMENT"
  ) {
    pinnedOutDrawerShiftId = await resolveOpenShiftInBranchTx(
      Number(preview.shiftId),
      Number(preview.branchId),
    );
  }
  let cancellationOriginalPreview: typeof preview | null = null;
  let cancellationAttemptIdsPreview: number[] = [];
  if (systemRequestPreview?.kind === "VOUCHER_CANCELLATION") {
    [cancellationOriginalPreview] = await tx
      .select()
      .from(receipts)
      .where(eq(receipts.id, systemRequestPreview.originalReceiptId))
      .limit(1);
    if (!cancellationOriginalPreview) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "سند القبض الأصلي لطلب الإلغاء مفقود",
      });
    }
    if (!preview.referenceNumber) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "طلب إلغاء السند لا يحمل مرجع سلسلة canonical",
      });
    }
    cancellationAttemptIdsPreview = (
      await tx
        .select({ id: receipts.id })
        .from(receipts)
        .where(eq(receipts.referenceNumber, preview.referenceNumber))
        .orderBy(asc(receipts.id))
    ).map((row) => Number(row.id));
    if (!cancellationAttemptIdsPreview.includes(receiptId)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "محاولة الإلغاء الحالية مفقودة من سلسلة الطلبات",
      });
    }
  }
  let preResolvedCashIn: {
    shiftId: number | null;
    cashBucket: "DRAWER" | "TREASURY";
  } | null = null;
  let preResolvedCancellationOut: {
    shiftId: number | null;
    cashBucket: "DRAWER" | "TREASURY";
  } | null = null;
  let externalTreasuryApproval: ExternalTreasuryDisbursementApproval | null =
    null;
  let prelockedExchangeHouse: typeof exchangeHouses.$inferSelect | null = null;
  let prelockedDigitalWallet: typeof digitalWallets.$inferSelect | null = null;
  if (cashInPreview && cancellationOriginalPreview) {
    const cancellationBucket = cancellationOriginalPreview.cashBucket as
      | "DRAWER"
      | "TREASURY"
      | null;
    if (
      cancellationOriginalPreview.paymentMethod !== "CASH" ||
      cancellationBucket == null
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "طلب إلغاء الصرف النقدي لا يطابق مصدر النقد الأصلي",
      });
    }
    if (
      cancellationBucket === "DRAWER" &&
      cancellationOriginalPreview.shiftId != null
    ) {
      const openOriginalShiftId = await resolveOpenShiftInBranchTx(
        Number(cancellationOriginalPreview.shiftId),
        Number(cancellationOriginalPreview.branchId),
      );
      preResolvedCashIn =
        openOriginalShiftId != null
          ? { shiftId: openOriginalShiftId, cashBucket: "DRAWER" }
          : { shiftId: null, cashBucket: "TREASURY" };
    } else {
      preResolvedCashIn = {
        shiftId: null,
        cashBucket: "TREASURY",
      };
    }
  }
  if (cashOutPreview) {
    const cancellationBucket = cancellationOriginalPreview?.cashBucket as
      | "DRAWER"
      | "TREASURY"
      | null
      | undefined;
    if (cancellationOriginalPreview && cancellationBucket == null) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "طلب إلغاء قبض نقدي بلا مصدر نقد أصلي",
      });
    }
    if (cancellationOriginalPreview) {
      if (
        cancellationBucket === "DRAWER" &&
        cancellationOriginalPreview.shiftId != null
      ) {
        const openOriginalShiftId = await resolveOpenShiftInBranchTx(
          Number(cancellationOriginalPreview.shiftId),
          Number(cancellationOriginalPreview.branchId),
        );
        preResolvedCancellationOut =
          openOriginalShiftId != null
            ? { shiftId: openOriginalShiftId, cashBucket: "DRAWER" }
            : { shiftId: null, cashBucket: "TREASURY" };
      } else {
        preResolvedCancellationOut = {
          shiftId: null,
          cashBucket: "TREASURY",
        };
      }
    }
    const source: CashAccountRef = cancellationOriginalPreview
      ? {
          branchId: Number(cancellationOriginalPreview.branchId),
          cashBucket: preResolvedCancellationOut!.cashBucket,
          shiftId: preResolvedCancellationOut!.shiftId,
        }
      : closedDrawerFallbackPreview != null
        ? {
            branchId: Number(preview.branchId),
            cashBucket: closedDrawerFallbackPreview.mode,
            shiftId: closedDrawerFallbackPreview.shiftId,
          }
      : pinnedOutDrawerShiftId != null
        ? {
            branchId: Number(preview.branchId),
            cashBucket: "DRAWER" as const,
            shiftId: pinnedOutDrawerShiftId,
          }
      : systemRequestPreview?.kind === "PURCHASE_SHIPPING" &&
          systemRequestPreview.fundingSource === "DRAWER"
        ? {
            branchId: Number(preview.branchId),
            cashBucket: "DRAWER" as const,
            shiftId: systemRequestPreview.shiftId,
          }
      : linkedSpotBonusPreview &&
          preview.cashBucket === "DRAWER" &&
          preview.shiftId != null
        ? {
            branchId: Number(preview.branchId),
            cashBucket: "DRAWER" as const,
            shiftId: Number(preview.shiftId),
          }
      : systemRequestPreview?.kind === "TERMINATION_SETTLEMENT" &&
          systemRequestPreview.cashBucket === "DRAWER"
        ? {
            branchId: Number(preview.branchId),
            cashBucket: "DRAWER" as const,
            shiftId: systemRequestPreview.shiftId ?? null,
          }
        : {
            branchId: Number(preview.branchId),
            cashBucket: "TREASURY" as const,
            shiftId: null,
          };
    if (source.cashBucket === "TREASURY") {
      // إعادة اقتناء أصل قد تعكس CASH في فرع المصدر ثم تصرف من فرع الهدف.
      // كلا الحسابين يجب أن يُقفلا قبل asset/receipt وبترتيب هوية ثابت؛ قفل الهدف
      // وحده يصنع دورة target→source مقابل cash transfer source→target.
      const disbursementBranchIds = linkedTransferPreview
        ? [
            Number(linkedTransferPreview.fromBranchId),
            Number(linkedTransferPreview.toBranchId),
          ]
        : [source.branchId];
      const prelockedActor =
        options?.prelockedContext?.actor?.userId === Number(actor.userId)
          ? options.prelockedContext.actor
          : undefined;
      externalTreasuryApproval = await authorizeExternalTreasuryDisbursement(
        tx,
        {
          actor,
          makerUserIds: [
            preview.createdBy,
            cancellationOriginalPreview?.createdBy,
          ],
          branchIds: disbursementBranchIds,
          operation: cancellationOriginalPreview
            ? "اعتماد إلغاء سند قبض نقدي"
            : "اعتماد سند الصرف النقدي",
          ...(options?.prelockedContext?.treasuryCashSources
            ? { prelockedTreasurySources: options.prelockedContext.treasuryCashSources }
            : {}),
          ...(prelockedActor
            ? {
                prelockedActiveOwner: {
                  userId: prelockedActor.userId,
                  isActive: prelockedActor.isActive,
                  isOwner: prelockedActor.isOwner,
                },
              }
            : {}),
        },
      );
      if (systemRequestPreview?.kind === "EXCHANGE_IQD_DEPOSIT") {
        [prelockedExchangeHouse] = await tx
          .select()
          .from(exchangeHouses)
          .where(eq(exchangeHouses.id, systemRequestPreview.exchangeHouseId))
          .for("update")
          .limit(1);
        if (!prelockedExchangeHouse) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "الصيرفة المرتبطة بطلب الإيداع مفقودة",
          });
        }
      }
      if (systemRequestPreview?.kind === "DIGITAL_WALLET_CASH_DEPOSIT") {
        [prelockedDigitalWallet] = await tx
          .select()
          .from(digitalWallets)
          .where(eq(digitalWallets.id, systemRequestPreview.walletId))
          .for("update")
          .limit(1);
        if (!prelockedDigitalWallet) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "المحفظة المرتبطة بطلب الإيداع مفقودة",
          });
        }
      }
    } else if (
      systemRequestPreview?.kind === "PURCHASE_SHIPPING" &&
      systemRequestPreview.fundingSource === "DRAWER" &&
      !cancellationOriginalPreview
    ) {
      // Source -> user -> receipt -> PO. Lock even a closed source for completed
      // replay; pending approval validates OPEN/owner below before any cash write.
      if (source.shiftId == null) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "مصدر نقد الشحن غير مكتمل",
            why: "تصريح الدرج بلا وردية مثبتة",
            doThis: "راجع تصريح المنشئ قبل اعتماد الصرف",
          }),
        });
      }
      await tx
        .select({ id: shifts.id })
        .from(shifts)
        .where(eq(shifts.id, source.shiftId))
        .for("update")
        .limit(1);
    } else if (
      options?.prelockedContext?.drawerCashSources?.some(
        (s) =>
          s.branchId === source.branchId &&
          s.cashBucket === "DRAWER" &&
          s.shiftId === source.shiftId,
      )
    ) {
      // Drawer cash source was already locked FOR UPDATE before employees FOR UPDATE.
    } else {
      await lockCashSourceForUpdate(tx, source);
    }
  } else if (cashInPreview) {
    const previewCashUser =
      preview.createdBy != null
        ? (
            await tx
              .select({ id: users.id, role: users.role, branchId: users.branchId })
              .from(users)
              .where(eq(users.id, Number(preview.createdBy)))
              .limit(1)
          )[0]
        : null;
    const previewCashActor: Actor = previewCashUser
      ? {
          userId: Number(previewCashUser.id),
          branchId: Number(previewCashUser.branchId ?? preview.branchId),
          role: previewCashUser.role,
        }
      : previewApproverActor;

    preResolvedCashIn =
      preResolvedCashIn ??
      (await shiftIdForCashTx(
        tx,
        previewCashActor,
        Number(preview.branchId),
        "اعتماد سند قبض نقدي",
      ));
    await lockCashSourceForUpdate(tx, {
      branchId: Number(preview.branchId),
      cashBucket: preResolvedCashIn.cashBucket,
      shiftId: preResolvedCashIn.shiftId,
    });
  } else if (systemRequestPreview?.kind === "DIGITAL_WALLET_CASH_DEPOSIT") {
    [prelockedDigitalWallet] = await tx
      .select()
      .from(digitalWallets)
      .where(eq(digitalWallets.id, systemRequestPreview.walletId))
      .for("update")
      .limit(1);
    if (!prelockedDigitalWallet) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر اعتماد طلب ايداع المحفظة الرقمية",
          why: "المحفظة المرتبطة بطلب الايداع غير موجودة في سجلات النظام",
          doThis: "تحقق من حالة محفظة المزود ثم ارفض الطلب التالف وانشئ طلبا جديدا",
        }),
      });
    }
  }
  // Match cancellation/bounce ownership: actual cash first, then invoice/plan/lines, then receipts.
  // Saved APPROVED replay must return its original result even after its source was reversed.
  if (preview.approvalStatus !== "APPROVED" && cancellationOriginalPreview?.partyType === "CUSTOMER"
    && cancellationOriginalPreview.invoiceId != null) {
    await tx.select({ id: invoices.id }).from(invoices)
      .where(eq(invoices.id, cancellationOriginalPreview.invoiceId)).for("update");
    await assertInstallmentReceiptNotReversedTx(tx, cancellationOriginalPreview.invoiceId, cancellationOriginalPreview.id, receiptId);
  }
  // قفل مشاركة يكفي لتثبيت isActive/isOwner حتى نهاية المعاملة، ويبقى متوافقاً
  // مع FK createdBy في كتّاب النقد الآخرين. الترتيب الحاكم للنقد: source → user SHARE → receipt.
  const prelockedApprover =
    options?.prelockedContext?.actor?.userId === Number(actor.userId)
      ? options.prelockedContext.actor
      : undefined;
  const approver = prelockedApprover
    ? {
        isActive: prelockedApprover.isActive,
        isOwner: prelockedApprover.isOwner,
        role: prelockedApprover.role,
        branchId: prelockedApprover.branchId,
      }
    : (
        await tx
          .select()
          .from(users)
          .where(eq(users.id, actor.userId))
          .for("share")
          .limit(1)
      )[0];
  if (!approver?.isActive || !approver.isOwner) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "اعتماد السندات محصور بحساب مالك نشط",
    });
  }
  if (
    approver.role !== approverPreview.role ||
    Number(approver.branchId ?? actor.branchId) !==
      Number(approverPreview.branchId ?? actor.branchId)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "تغيّرت صلاحيات المالك أثناء الاعتماد — أعد المحاولة",
    });
  }
  const receiptIdsToLock = Array.from(
    new Set(
      systemRequestPreview?.kind === "VOUCHER_CANCELLATION"
        ? [
            systemRequestPreview.originalReceiptId,
            ...cancellationAttemptIdsPreview,
          ]
        : [receiptId],
    ),
  ).sort((left, right) => left - right);
  const lockedReceiptRows = await tx
    .select()
    .from(receipts)
    .where(inArray(receipts.id, receiptIdsToLock))
    .orderBy(asc(receipts.id))
    .for("update");
  const r = lockedReceiptRows.find((row) => Number(row.id) === receiptId);
  const [linkedTransfer] = r
    ? await tx
        .select()
        .from(cashTransfers)
        .where(eq(cashTransfers.sentReceiptId, Number(r.id)))
        .for("update")
        .limit(1)
    : [];
  const [linkedSpotBonus] =
    r && r.referenceNumber?.startsWith("EMP-BONUS:")
      ? await tx
          .select()
          .from(employeeSpotBonuses)
          .where(eq(employeeSpotBonuses.voucherId, Number(r.id)))
          .for("update")
          .limit(1)
      : [];
  if (!r || (r.voucherNumber == null && !linkedTransfer)) {
    throw new TRPCError({ code: "NOT_FOUND", message: "السند غير موجود" });
  }
  const effectiveVoucherNumber = String(
    r.voucherNumber ?? linkedTransfer?.transferNumber ?? "",
  );
  if (systemRequestPreview?.kind === "VOUCHER_CANCELLATION") {
    const lockedIds = lockedReceiptRows.map((row) => Number(row.id));
    const currentAttemptIds = (
      await tx
        .select({ id: receipts.id })
        .from(receipts)
        .where(eq(receipts.referenceNumber, String(preview.referenceNumber)))
        .orderBy(asc(receipts.id))
    ).map((row) => Number(row.id));
    if (
      lockedIds.length !== receiptIdsToLock.length ||
      JSON.stringify(currentAttemptIds) !==
        JSON.stringify(cancellationAttemptIdsPreview)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "تغيّرت سلسلة محاولات إلغاء السند أثناء الاعتماد؛ أعد المحاولة على أحدث حالة",
      });
    }
  }
  if (
    (cashOutPreview || cashInPreview) &&
    (r.direction !== preview.direction ||
      r.paymentMethod !== "CASH" ||
      Number(r.branchId) !== Number(preview.branchId))
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "تغيّر مصدر السند النقدي أثناء الاعتماد — أعد المحاولة",
    });
  }
  // بالفعل لا بالإجراء: إجراءٌ واحد (`approveVoucher`) يحمل ثلاثةَ تصنيفاتٍ متمايزة —
  // `OUT` خروجُ مال · `IN` مع إلغاءِ سندٍ أو استردادِ تصحيحِ استحقاق محوُ أثرٍ منشور ·
  // و`IN` العاديّ لا مالَ يخرج ولا أثرَ يُمحى ⇒ `null` **وضابطُه مُستبقًى بقرار المالك**
  // (٢/٩/٢٦) لأنّه البوّابةُ الوحيدة على نقدٍ مجهول المصدر يدخل الخزينة. التفصيل ودليلُه
  // في `shared/approvalTriggers.ts`.
  //
  // ⭐ **قرار المالك (٣/٩/٢٦) يُنفَّذ هنا مباشرةً — لا عبر علَم `ownerOnlyApproval`:** ذلك
  // العلَم مُقفَلٌ عمداً (`rolloutFlags.ts`) حتى تكتمل ثلاثةُ أشياء لا صلة لواحدٍ منها بهذا
  // الفعل (سجلّ solo-execution · مستدعي `planApproval` · مساري تسوية مخزون/تكلفة). فصلُ
  // المهام «غير صانع الطلب» على سندٍ يُخرج مالاً أو يمحو أثراً منشوراً أُلغي **بلا انتظار
  // العلَم**، بنفس تصنيف `voucherApprovalTrigger`/`voucherApprovalRetainsLegacy` أعلاه
  // حرفياً — فحين يكتمل العلَم يصير هذا الشرط زائداً بلا أثر (النتيجتان متطابقتان دائماً).
  // والمُستبقى بقرار ٢/٩ (سند قبضٍ عاديّ) لم يمسّه قرار ٣/٩ ويبقى كما هو.
  //
  // التصنيفُ يُشتقّ من `systemRequestPreview` لا من `systemRequest` كي يبقى الفحصُ في
  // موضعه الأصليّ بلا إعادة ترتيب؛ وتطابُقُهما مفروضٌ في السطور التالية مباشرةً، وأيُّ
  // اختلافٍ يرمي `CONFLICT` فيتراجع كلُّ شيء — فلا مسارَ يمرّ بتصنيفٍ منحرف.
  assertApprover({
    actor: await resolveApprovalActor(tx, actor),
    trigger: voucherApprovalTrigger(
      r.direction,
      systemRequestPreview?.kind ?? null,
    ),
    retainLegacy: voucherApprovalRetainsLegacy(
      r.direction,
      systemRequestPreview?.kind ?? null,
    ),
    subject: `سند ${effectiveVoucherNumber}`,
    legacy: () => {
      if (
        voucherApprovalRetainsLegacy(
          r.direction,
          systemRequestPreview?.kind ?? null,
        ) &&
        r.createdBy != null &&
        Number(r.createdBy) === actor.userId
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "لا يجوز اعتماد سند أنشأته بنفسك — يلزم مالك آخر",
        });
      }
    },
  });
  const systemRequest = parseSystemPaymentRequest(r.internalNote);
  if (JSON.stringify(systemRequest) !== JSON.stringify(systemRequestPreview)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "تغيّر ارتباط الطلب النظامي أثناء الاعتماد — أعد المحاولة",
    });
  }
  if (r.approvalStatus === "APPROVED") {
    if (!r.signatureHash)
      throw new TRPCError({
        code: "CONFLICT",
        message: "السند معتمد بلا بصمة سلامة — راجع التدقيق",
      });
    return {
      receiptId,
      voucherNumber: effectiveVoucherNumber,
      approvalStatus: "APPROVED" as const,
      signatureHash: String(r.signatureHash),
      replayed: true,
    };
  }
  if (r.approvalStatus === "REJECTED") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "السند مرفوض — لا يمكن اعتماده",
    });
  }
  if (r.status === "REVERSED") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "السند ملغى — لا يمكن اعتماده",
    });
  }
  if (r.approvalStatus !== "PENDING_APPROVAL" || r.status !== "PENDING") {
    throw new TRPCError({
      code: "CONFLICT",
      message: "السند ليس طلباً معلّقاً صالحاً للاعتماد",
    });
  }
  if (linkedTransfer) {
    if (
      !approver.isOwner &&
      r.createdBy != null &&
      Number(r.createdBy) === actor.userId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذر اعتماد التحويل النقدي المعلق",
          why: "لا يجوز لمنشئ سند التحويل اعتماده بنفسه حفاظا على فصل المهام",
          doThis: "اطلب من مالك نشط اعتماد سند التحويل النقدي من طابور الاعتماد",
        }),
      });
    }
    if (
      linkedTransfer.status !== "IN_TRANSIT" ||
      r.direction !== "OUT" ||
      r.paymentMethod !== "CASH" ||
      Number(linkedTransfer.fromBranchId) !== Number(r.branchId) ||
      !money(linkedTransfer.amount).eq(money(r.amount))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر اعتماد التحويل النقدي المعلق",
          why: "حالة التحويل النقدي المرتبط بالسند او مبلغه لم تعد تطابق طلب الارسال المعلق",
          doThis: "حدث شاشة التحويلات النقدية وتحقق من عدم الغاء التحويل او استلامه مسبقا",
        }),
      });
    }
  }
  if (r.referenceNumber?.startsWith("EMP-BONUS:")) {
    if (
      !linkedSpotBonus ||
      linkedSpotBonus.status !== "APPROVED" ||
      r.direction !== "OUT" ||
      r.paymentMethod !== "CASH" ||
      Number(linkedSpotBonus.branchId) !== Number(r.branchId) ||
      !money(linkedSpotBonus.amount).eq(money(r.amount))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر اعتماد صرف المكافاة الاستثنائية المعلقة",
          why: "حالة المكافاة المرتبطة بالسند او مبلغها لم تعد تطابق طلب الصرف المعلق",
          doThis: "تحقق من سجل المكافات الاستثنائية وارفض السند التالف عند الحاجة",
        }),
      });
    }
  }
  if (!systemRequest && r.direction === "IN" && r.partyType === "SUPPLIER") {
    await prepareSupplierAdvanceRefundTx(tx, { voucherType: "RECEIPT", branchId: Number(r.branchId),
      partyType: "SUPPLIER", partyId: r.partyId, amount: r.amount, paymentMethod: r.paymentMethod as PaymentMethod,
      description: r.description ?? "استرداد مورد", clientRequestId: `approve:${r.id}` }, actor);
  }
  if (
    r.direction === "OUT" &&
    r.partyType === "SUPPLIER" &&
    r.partyId &&
    !systemRequest && !supplierBookPlan
  ) {
    await assertNoNativeSupplierDebtForGenericPaymentTx(tx, Number(r.partyId));
  }
  let cancellationOriginal: typeof r | null = null;
  let cancellationSourceRequest: SystemPaymentRequest | null = null;
  let cancellationPurchaseOrder: typeof purchaseOrders.$inferSelect | null =
    null;
  if (systemRequest?.kind === "VOUCHER_CANCELLATION") {
    cancellationOriginal =
      lockedReceiptRows.find(
        (row) => Number(row.id) === systemRequest.originalReceiptId,
      ) ?? null;
    if (
      !cancellationOriginal ||
      (cancellationOriginal.direction !== "IN" &&
        cancellationOriginal.direction !== "OUT") ||
      r.direction !==
        (cancellationOriginal.direction === "IN" ? "OUT" : "IN") ||
      cancellationOriginal.direction !== systemRequest.originalDirection ||
      cancellationOriginal.paymentMethod !== r.paymentMethod ||
      cancellationOriginal.paymentMethod !==
        systemRequest.originalPaymentMethod ||
      cancellationOriginal.approvalStatus !== "APPROVED" ||
      cancellationOriginal.status !== "COMPLETED" ||
      cancellationOriginal.voucherNumber == null ||
      (cancellationOriginal.paymentMethod === "CASH" &&
        cancellationOriginal.cashBucket == null) ||
      Number(cancellationOriginal.branchId) !== Number(r.branchId) ||
      money(cancellationOriginal.amount).toFixed(2) !==
        money(r.amount).toFixed(2) ||
      (cancellationOriginal.partyType ?? null) !== (r.partyType ?? null) ||
      Number(cancellationOriginal.partyId ?? 0) !== Number(r.partyId ?? 0) ||
      (r.counterpartyName?.trim() || null) !==
        (cancellationOriginal.partyType === "OTHER"
          ? cancellationOriginal.counterpartyName?.trim() ||
            `إلغاء سند ${cancellationOriginal.voucherNumber}`
          : null) ||
      Number(cancellationOriginal.createdBy ?? 0) !==
        Number(systemRequest.originalCreatorId ?? 0) ||
      (cancellationOriginal.referenceNumber?.trim() || null) !==
        systemRequest.originalReferenceNumber ||
      (cancellationOriginal.checkNumber?.trim() || null) !==
        systemRequest.originalCheckNumber ||
      (cancellationOriginal.cardLastFour?.trim() || null) !==
        systemRequest.originalCardLastFour ||
      Number(cancellationOriginal.voucherCategoryId ?? 0) !==
        Number(systemRequest.originalCategoryId ?? 0) ||
      Number(r.voucherCategoryId ?? 0) !==
        Number(cancellationOriginal.voucherCategoryId ?? 0) ||
      (r.checkNumber?.trim() || null) !==
        (cancellationOriginal.checkNumber?.trim() || null) ||
      (r.cardLastFour?.trim() || null) !==
        (cancellationOriginal.cardLastFour?.trim() || null)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "سند القبض الأصلي تغيّر أو لم يعد صالحاً للإلغاء",
      });
    }
    // إلغاءُ السند مُبوَّبٌ في الحالتين معاً فلا يبلغه استبقاءٌ (`voucherApprovalRetainsLegacy`
    // تُعيد `false` دائماً هنا): عكسُ سندِ قبضٍ يُنتج إيصالاً `OUT` (خروجُ مال)، وعكسُ سندِ
    // صرفٍ يُنتج `IN` على مستندٍ منشور (محوُ أثر). ⭐ قرار المالك (٣/٩/٢٦، الشرح أعلى الدالّة):
    // فصلُ المهام الثاني — منشئُ **القبض الأصليّ** لا يعتمد إلغاءه — أُلغي هنا مباشرةً بلا
    // انتظار علَم `ownerOnlyApproval`.
    assertApprover({
      actor: await resolveApprovalActor(tx, actor),
      trigger: voucherApprovalTrigger(r.direction, systemRequest.kind),
      retainLegacy: voucherApprovalRetainsLegacy(
        r.direction,
        systemRequest.kind,
      ),
      subject: `إلغاء سند ${cancellationOriginal.voucherNumber}`,
      legacy: () => {
        if (
          voucherApprovalRetainsLegacy(r.direction, systemRequest.kind) &&
          cancellationOriginal!.createdBy != null &&
          Number(cancellationOriginal!.createdBy) === actor.userId
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "لا يجوز لمن أنشأ القبض اعتماد إلغائه — يلزم مالك آخر",
          });
        }
      },
    });
    cancellationSourceRequest = parseSystemPaymentRequest(
      cancellationOriginal.internalNote,
    );
    if (
      (isSystemPaymentReference(cancellationOriginal.referenceNumber) ||
        hasSystemPaymentRequestEnvelope(cancellationOriginal.internalNote)) &&
      (!cancellationSourceRequest ||
        !isCanonicalSystemPaymentRequest(
          cancellationSourceRequest,
          cancellationOriginal.referenceNumber,
        ))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "مرجع السند الأصلي نظامي بلا payload موثوق — أوقف الإلغاء وراجع التدقيق",
      });
    }
    const materializedEntries = await tx
      .select({
        id: accountingEntries.id,
        entryType: accountingEntries.entryType,
        amount: accountingEntries.amount,
        customerId: accountingEntries.customerId,
        supplierId: accountingEntries.supplierId,
        purchaseOrderId: accountingEntries.purchaseOrderId,
      })
      .from(accountingEntries)
      .where(eq(accountingEntries.receiptId, Number(cancellationOriginal.id)))
      .for("update")
      .limit(
        cancellationSourceRequest?.kind === "PURCHASE_SUPPLIER_USD" ? 4 : 2,
      );
    const materialized = materializedEntries[0];
    if (cancellationSourceRequest?.kind === "PURCHASE_SUPPLIER_USD") {
      await assertPurchaseUsdSettlementMaterializedTx(
        tx,
        cancellationOriginal,
        cancellationSourceRequest,
      );
    } else if (
      materializedEntries.length !== 1 ||
      !materialized ||
      materialized.entryType !==
        (cancellationOriginal.direction === "IN"
          ? "PAYMENT_IN"
          : "PAYMENT_OUT") ||
      !money(materialized.amount).eq(money(cancellationOriginal.amount)) ||
      Number(materialized.customerId ?? 0) !==
        (cancellationOriginal.partyType === "CUSTOMER"
          ? Number(cancellationOriginal.partyId ?? 0)
          : 0) ||
      Number(materialized.supplierId ?? 0) !==
        (cancellationOriginal.partyType === "SUPPLIER"
          ? Number(cancellationOriginal.partyId ?? 0)
          : 0)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "تعذر إثبات القيد المالي المنفذ لسند القبض الأصلي؛ أوقف الإلغاء وراجع التدقيق",
      });
    }
    if (cancellationSourceRequest?.kind === "PURCHASE_SUPPLIER") {
      cancellationPurchaseOrder =
        (
          await tx
            .select()
            .from(purchaseOrders)
            .where(
              eq(purchaseOrders.id, cancellationSourceRequest.purchaseOrderId),
            )
            .for("update")
            .limit(1)
        )[0] ?? null;
      if (
        !cancellationPurchaseOrder ||
        cancellationOriginal.direction !== "OUT" ||
        cancellationOriginal.partyType !== "SUPPLIER" ||
        cancellationOriginal.partyId == null ||
        Number(cancellationPurchaseOrder.branchId) !==
          Number(cancellationOriginal.branchId) ||
        Number(cancellationPurchaseOrder.supplierId) !==
          Number(cancellationOriginal.partyId) ||
        !/^[0-9a-f]{16}$/i.test(cancellationSourceRequest.requestToken) ||
        cancellationOriginal.referenceNumber !==
          `PO-PAY-${cancellationPurchaseOrder.poNumber}-${cancellationSourceRequest.requestToken}` ||
        typeof cancellationSourceRequest.expectedAmount !== "string" ||
        !money(cancellationSourceRequest.expectedAmount).eq(
          money(cancellationOriginal.amount),
        ) ||
        typeof cancellationSourceRequest.sourceTotal !== "string" ||
        !money(cancellationPurchaseOrder.total).eq(
          money(cancellationSourceRequest.sourceTotal),
        ) ||
        Number(materialized.purchaseOrderId ?? 0) !==
          Number(cancellationPurchaseOrder.id) ||
        money(cancellationPurchaseOrder.paidAmount).lt(
          money(cancellationOriginal.amount),
        )
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "رابط دفعة أمر الشراء أو تخصيصها تغيّر؛ أوقف الإلغاء وراجع التدقيق",
        });
      }
    }
    const cancellationAttempts = await tx
      .select({
        id: receipts.id,
        status: receipts.status,
        approvalStatus: receipts.approvalStatus,
        referenceNumber: receipts.referenceNumber,
        internalNote: receipts.internalNote,
      })
      .from(receipts)
      .where(
        eq(
          receipts.referenceNumber,
          `CANCEL-VCH-${systemRequest.originalReceiptId}`,
        ),
      )
      .orderBy(asc(receipts.id))
      .for("update");
    const currentAttemptIndex = cancellationAttempts.findIndex(
      (attempt) => Number(attempt.id) === receiptId,
    );
    const attemptChainValid = cancellationAttempts.every((attempt, index) => {
      const request = parseSystemPaymentRequest(attempt.internalNote);
      const prior = index === 0 ? null : cancellationAttempts[index - 1];
      return (
        request?.kind === "VOUCHER_CANCELLATION" &&
        isCanonicalSystemPaymentRequest(request, attempt.referenceNumber) &&
        request.originalReceiptId === systemRequest.originalReceiptId &&
        request.attempt === index + 1 &&
        request.priorCancellationReceiptId ===
          (prior == null ? null : Number(prior.id)) &&
        (prior == null ||
          prior.status === "FAILED" ||
          prior.status === "REVERSED" ||
          prior.approvalStatus === "REJECTED")
      );
    });
    if (
      !attemptChainValid ||
      currentAttemptIndex !== cancellationAttempts.length - 1 ||
      systemRequest.attempt !== currentAttemptIndex + 1
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "تسلسل محاولات إلغاء السند غير موثق أو أن الطلب ليس أحدث محاولة",
      });
    }
    if (
      cancellationSourceRequest &&
      cancellationSourceRequest.kind !== "EMPLOYEE_ADVANCE" &&
      cancellationSourceRequest.kind !== "PURCHASE_SUPPLIER" &&
      cancellationSourceRequest.kind !== "PURCHASE_SUPPLIER_USD"
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "العملية النظامية تُعكس من وحدتها المصدرية فقط",
      });
    }
  }
  const amount = money(r.amount);
  const advanceRefundCancellation = cancellationOriginal
    ? await readAdvanceRefundEvidence(tx, cancellationOriginal.id) : null;
  if (cancellationOriginal?.direction === "OUT") await assertAdvanceOriginalCancellationTx(tx, cancellationOriginal.id);
  const direction = r.direction as "IN" | "OUT";
  const branchId = Number(r.branchId);
  const partyType = r.partyType as PartyType | null;
  const isDeliveryParty =
    r.partyType === "OTHER" &&
    r.partyId != null &&
    typeof r.internalNote === "string" &&
    r.internalNote.startsWith("DELIVERY_PARTY:");
  const effectivePartyType: PartyType | null = isDeliveryParty
    ? "DELIVERY_PARTY"
    : partyType;
  const partyId = r.partyId != null ? Number(r.partyId) : null;
  const paymentMethod = r.paymentMethod as PaymentMethod;
  const postingReferenceNumber =
    cancellationOriginal?.referenceNumber ?? r.referenceNumber;
  const isEmployeeAdvance =
    systemRequest?.kind === "EMPLOYEE_ADVANCE" ||
    cancellationSourceRequest?.kind === "EMPLOYEE_ADVANCE";
  let lockedEmployeeAdvanceCancellation: LockedEmployeeAdvanceCancellation | null =
    null;
  if (isEmployeeAdvance) {
    const advanceRequest =
      systemRequest?.kind === "EMPLOYEE_ADVANCE"
        ? systemRequest
        : cancellationSourceRequest?.kind === "EMPLOYEE_ADVANCE"
          ? cancellationSourceRequest
          : null;
    const advanceReceipt = cancellationOriginal ?? r;
    if (!advanceRequest) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "بيانات المصدر النظامي لسلفة الموظف مفقودة",
      });
    }
    await assertEmployeeAdvanceVoucherRequestTx(
      tx,
      {
        id: Number(advanceReceipt.id),
        branchId:
          advanceReceipt.branchId != null
            ? Number(advanceReceipt.branchId)
            : null,
        direction: String(advanceReceipt.direction),
        amount: String(advanceReceipt.amount),
        paymentMethod: String(advanceReceipt.paymentMethod),
        partyType: advanceReceipt.partyType,
        referenceNumber: advanceReceipt.referenceNumber,
        createdBy:
          advanceReceipt.createdBy != null
            ? Number(advanceReceipt.createdBy)
            : null,
      },
      advanceRequest,
      { requireMaterialized: cancellationOriginal != null },
    );
    if (
      cancellationOriginal &&
      cancellationSourceRequest?.kind === "EMPLOYEE_ADVANCE"
    ) {
      lockedEmployeeAdvanceCancellation =
        await lockUntouchedEmployeeAdvanceForCancellationTx(tx, {
          originalReceiptId: Number(cancellationOriginal.id),
          employeeId: cancellationSourceRequest.employeeId,
          branchId: cancellationSourceRequest.branchId,
          expectedAmount: cancellationSourceRequest.expectedAmount,
        });
    }
  }
  let categoryPostingRole: VoucherCategoryPostingRole | null = null;
  let categoryReversalOfDirection: "IN" | "OUT" | null = null;
  if (
    effectivePartyType === "OTHER" &&
    !isEmployeeAdvance &&
    !linkedTransfer &&
    !linkedSpotBonus
  ) {
    if (cancellationOriginal) {
      if (cancellationOriginal.voucherCategoryId == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "سند القبض الأصلي بلا فئة محاسبية؛ عيّن تصنيفاً تاريخياً معتمداً قبل اعتماد الإلغاء",
        });
      }
      const category = await loadVoucherCategoryForPosting(
        tx,
        Number(cancellationOriginal.voucherCategoryId),
        cancellationOriginal.direction as "IN" | "OUT",
        { allowInactive: true, lock: true },
      );
      categoryPostingRole = category.postingRole;
      categoryReversalOfDirection = cancellationOriginal.direction as
        | "IN"
        | "OUT";
    } else if (!systemRequest) {
      if (r.voucherCategoryId == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "سند OTHER بلا فئة محاسبية؛ عيّن فئة وحساباً مقابلاً معتمدين قبل الاعتماد",
        });
      }
      const category = await loadVoucherCategoryForPosting(
        tx,
        Number(r.voucherCategoryId),
        direction,
        { allowInactive: true, lock: true },
      );
      categoryPostingRole = category.postingRole;
    }
  }
  let systemAsset: typeof fixedAssets.$inferSelect | null = null;
  let systemExchangeTxn: typeof exchangeTransactions.$inferSelect | null = null;
  let systemWalletTxn: typeof digitalWalletTransactions.$inferSelect | null =
    null;
  let systemAccrualObligation: Awaited<
    ReturnType<typeof assertAccrualRequestBindingTx>
  > | null = null;

  if (isAccrualSettlementSystemRequest(systemRequest)) {
    systemAccrualObligation = await assertAccrualSettlementReceiptBindingTx(
      tx,
      r,
      systemRequest,
      "PAYMENT_PENDING",
    );
    if (systemRequest.kind !== "ASSET_SUPPLIER_SETTLEMENT") {
      const recognition = await lockAccrualRecognitionTx(
        tx,
        systemRequest.obligationId,
      );
      if (
        Number(recognition.obligation.id) !==
          Number(systemAccrualObligation.id) ||
        recognition.obligation.sourceHash !== systemAccrualObligation.sourceHash
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "قيد الاعتراف لا يطابق التزام طلب التسوية",
        });
      }
    }
  }

  if (systemRequest?.kind === "VOUCHER_CANCELLATION") {
    if (r.referenceNumber !== `CANCEL-VCH-${systemRequest.originalReceiptId}`) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "مرجع طلب إلغاء القبض غير متطابق",
      });
    }
  } else if (systemRequest?.kind === "TERMINATION_SETTLEMENT") {
    const canonicalReference = terminationSettlementReference(systemRequest);
    const parsedReference = parseTerminationSettlementReference(
      r.referenceNumber,
    );
    const evidence =
      systemRequest.paymentEvidenceReference === null
        ? null
        : typeof systemRequest.paymentEvidenceReference === "string"
          ? systemRequest.paymentEvidenceReference.trim() || null
          : undefined;
    if (
      !Number.isSafeInteger(systemRequest.terminationId) ||
      systemRequest.terminationId <= 0 ||
      !Number.isSafeInteger(systemRequest.employeeId) ||
      systemRequest.employeeId <= 0 ||
      typeof systemRequest.expectedAmount !== "string" ||
      !Number.isSafeInteger(systemRequest.attempt) ||
      systemRequest.attempt <= 0 ||
      (systemRequest.originReturnEventId !== null &&
        (!Number.isSafeInteger(systemRequest.originReturnEventId) ||
          systemRequest.originReturnEventId <= 0)) ||
      !Number.isSafeInteger(systemRequest.obligationId) ||
      systemRequest.obligationId <= 0 ||
      typeof systemRequest.settlementSnapshotHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(systemRequest.settlementSnapshotHash) ||
      evidence === undefined ||
      canonicalReference == null ||
      parsedReference == null ||
      r.referenceNumber !== canonicalReference ||
      parsedReference.terminationId !== systemRequest.terminationId ||
      parsedReference.attempt !== systemRequest.attempt ||
      parsedReference.originReturnEventId !== systemRequest.originReturnEventId
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "ارتباط طلب تسوية نهاية الخدمة غير صالح",
      });
    }
    const [termination] = await tx
      .select()
      .from(employeeTerminations)
      .where(eq(employeeTerminations.id, systemRequest.terminationId))
      .for("update")
      .limit(1);
    const [employee] = await tx
      .select({
        id: employees.id,
        branchId: employees.branchId,
        employmentStatus: employees.employmentStatus,
      })
      .from(employees)
      .where(eq(employees.id, systemRequest.employeeId))
      .for("update")
      .limit(1);
    const expectedTermCashBucket =
      paymentMethod === "CASH"
        ? (termination?.settlementCashBucket ?? "TREASURY")
        : null;
    const requestedTermCashBucket =
      paymentMethod === "CASH"
        ? (systemRequest.cashBucket ?? "TREASURY")
        : null;
    const expectedTermShiftId =
      expectedTermCashBucket === "DRAWER" &&
      termination?.settlementShiftId != null
        ? Number(termination.settlementShiftId)
        : null;
    const requestedTermShiftId =
      requestedTermCashBucket === "DRAWER" && systemRequest.shiftId != null
        ? Number(systemRequest.shiftId)
        : null;
    const cardLast4Trim = r.cardLastFour?.trim() || null;
    const validCardEvidence =
      paymentMethod !== "CARD" ||
      ((cardLast4Trim == null || /^\d{4}$/.test(cardLast4Trim)) &&
        (cardLast4Trim != null || evidence != null) &&
        (cardLast4Trim === evidence || Boolean(evidence)));
    if (
      !termination ||
      termination.status !== "completed" ||
      Number(termination.employeeId) !== systemRequest.employeeId ||
      !employee ||
      Number(employee.id) !== systemRequest.employeeId ||
      Number(employee.branchId) !== branchId ||
      employee.employmentStatus !== "terminated" ||
      termination.settlementPaymentMethod !== paymentMethod ||
      expectedTermCashBucket !== requestedTermCashBucket ||
      expectedTermShiftId !== requestedTermShiftId ||
      (termination.settlementPaymentReference?.trim() || null) !== evidence ||
      termination.settlementSnapshotHash !==
        systemRequest.settlementSnapshotHash ||
      !money(termination.settlement).eq(amount) ||
      !money(systemRequest.expectedAmount).eq(amount) ||
      (paymentMethod === "CASH" && evidence !== null) ||
      (paymentMethod !== "CASH" && evidence === null) ||
      !validCardEvidence ||
      (paymentMethod !== "CARD" && r.cardLastFour != null) ||
      r.checkNumber != null
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "تغيّر سجل إنهاء الخدمة أو مبلغ تسويته — أوقف الصرف وراجع الموارد البشرية",
      });
    }
  } else if (
    systemRequest?.kind === "ASSET_ACQUISITION" ||
    systemRequest?.kind === "ASSET_MAINTENANCE"
  ) {
    const assetId = systemRequest.assetId;
    [systemAsset] = await tx
      .select()
      .from(fixedAssets)
      .where(eq(fixedAssets.id, assetId))
      .for("update")
      .limit(1);
    if (
      !systemAsset ||
      systemAsset.status === "disposed" ||
      systemAsset.status === "retired"
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "الأصل المرتبط بطلب الدفع تغيّر أو لم يعد صالحاً",
      });
    }
    if (systemRequest.kind === "ASSET_ACQUISITION") {
      if (
        Number(systemAsset.branchId) !== branchId ||
        systemAsset.supplierId != null ||
        systemAsset.isActive !== true ||
        r.referenceNumber !== `ASSET-ACQ-${assetId}` ||
        !money(systemAsset.purchaseValue).eq(amount)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "طلب اقتناء الأصل لا يطابق الأصل الحالي",
        });
      }
    } else {
      if (
        Number(systemAsset.branchId) !== branchId ||
        systemAsset.isActive === false
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "الأصل غير نافذ أو انتقل من فرع طلب الصيانة",
        });
      }
      const [maintenance] = await tx
        .select()
        .from(assetMaintenance)
        .where(eq(assetMaintenance.id, systemRequest.maintenanceId))
        .for("update")
        .limit(1);
      if (
        !maintenance ||
        Number(maintenance.assetId) !== assetId ||
        r.referenceNumber !== `ASSET-MAINT-${systemRequest.maintenanceId}` ||
        !money(maintenance.cost).eq(amount)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "طلب دفع الصيانة لا يطابق سجل الصيانة",
        });
      }
    }
  } else if (systemRequest?.kind === "EXCHANGE_IQD_DEPOSIT") {
    [systemExchangeTxn] = await tx
      .select()
      .from(exchangeTransactions)
      .where(eq(exchangeTransactions.id, systemRequest.transactionId))
      .for("update")
      .limit(1);
    if (
      !prelockedExchangeHouse ||
      !systemExchangeTxn ||
      Number(prelockedExchangeHouse.id) !== systemRequest.exchangeHouseId ||
      Number(systemExchangeTxn.exchangeHouseId) !==
        systemRequest.exchangeHouseId ||
      Number(systemExchangeTxn.branchId) !== branchId ||
      systemExchangeTxn.type !== "DEPOSIT" ||
      systemExchangeTxn.currency !== "IQD" ||
      systemExchangeTxn.status !== "PENDING_APPROVAL" ||
      Number(systemExchangeTxn.receiptId) !== receiptId ||
      Number(systemExchangeTxn.createdBy ?? 0) !== Number(r.createdBy ?? 0) ||
      r.referenceNumber !== `EXCHANGE-IQD-DEP-${systemRequest.transactionId}` ||
      typeof systemRequest.expectedAmount !== "string" ||
      !money(systemRequest.expectedAmount).eq(amount) ||
      !money(systemExchangeTxn.iqdAmount).eq(amount)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "طلب إيداع الصيرفة تغيّر أو لم يعد صالحاً",
      });
    }
  } else if (systemRequest?.kind === "DIGITAL_WALLET_CASH_DEPOSIT") {
    [systemWalletTxn] = await tx
      .select()
      .from(digitalWalletTransactions)
      .where(eq(digitalWalletTransactions.id, systemRequest.transactionId))
      .for("update")
      .limit(1);
    if (
      !prelockedDigitalWallet ||
      !systemWalletTxn ||
      Number(prelockedDigitalWallet.id) !== systemRequest.walletId ||
      Number(prelockedDigitalWallet.branchId) !== branchId ||
      prelockedDigitalWallet.isActive !== true ||
      Number(systemWalletTxn.walletId) !== systemRequest.walletId ||
      Number(systemWalletTxn.branchId) !== branchId ||
      systemWalletTxn.type !== "DEPOSIT" ||
      systemWalletTxn.direction !== "IN" ||
      systemWalletTxn.status !== "PENDING_APPROVAL" ||
      Number(systemWalletTxn.receiptId) !== receiptId ||
      Number(systemWalletTxn.createdBy) !== Number(r.createdBy ?? 0) ||
      r.referenceNumber !==
        `DIGITAL-WALLET-DEP-${systemRequest.transactionId}` ||
      typeof systemRequest.expectedAmount !== "string" ||
      !money(systemRequest.expectedAmount).eq(amount) ||
      !money(systemWalletTxn.amount).eq(amount)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "طلب إيداع المحفظة تغيّر أو لم يعد صالحاً",
      });
    }
  }

  // سند الصرف العادي يُموَّل من الخزينة دائماً. طلب إلغاء قبضٍ مادي هو الاستثناء
  // التعويضي المحصور: يعكس دلو/وردية القبض الأصلية كي يتصافر الحساب نفسه.
  let shiftId: number | null;
  let cashBucket: "DRAWER" | "TREASURY" | null = null;
  const approverActor: Actor = {
    userId: actor.userId,
    branchId: Number(approver.branchId ?? actor.branchId),
    role: approver.role,
    isOwner: true,
  };
  if (paymentMethod === "CASH" && direction === "OUT") {
    if (cancellationOriginal) {
      if (preResolvedCancellationOut) {
        shiftId = preResolvedCancellationOut.shiftId;
        cashBucket = preResolvedCancellationOut.cashBucket;
      } else {
        shiftId =
          cancellationOriginal.shiftId != null
            ? Number(cancellationOriginal.shiftId)
            : null;
        cashBucket = cancellationOriginal.cashBucket as "DRAWER" | "TREASURY";
      }
    } else if (closedDrawerFallbackPreview != null) {
      shiftId = closedDrawerFallbackPreview.shiftId;
      cashBucket = closedDrawerFallbackPreview.mode;
    } else if (pinnedOutDrawerShiftId != null) {
      shiftId = pinnedOutDrawerShiftId;
      cashBucket = "DRAWER";
    } else if (
      linkedSpotBonus &&
      r.cashBucket === "DRAWER" &&
      r.shiftId != null
    ) {
      const [pinnedShift] = await tx
        .select({
          id: shifts.id,
          status: shifts.status,
          branchId: shifts.branchId,
        })
        .from(shifts)
        .where(eq(shifts.id, Number(r.shiftId)))
        .limit(1);
      if (
        !pinnedShift ||
        pinnedShift.status !== "OPEN" ||
        Number(pinnedShift.branchId) !== branchId
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذر اعتماد صرف المكافاة من درج الوردية",
            why: "الوردية المثبتة على طلب صرف المكافاة اغلقت قبل الاعتماد",
            doThis: "ارفض السند المعلق واعد صرف المكافاة من وردية مفتوحة او من الخزينة",
          }),
        });
      }
      shiftId = Number(r.shiftId);
      cashBucket = "DRAWER";
    } else if (
      systemRequest?.kind === "TERMINATION_SETTLEMENT" &&
      systemRequest.cashBucket === "DRAWER"
    ) {
      if (systemRequest.shiftId == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر اعتماد صرف تسوية نهاية الخدمة من الدرج",
            why: "لم يُحدَّد معرّف وردية مفتوحة على طلب صرف التسوية",
            doThis: "اختر وردية مفتوحة صالحة أو اصرف التسوية من خزينة الفرع",
          }),
        });
      }
      const [pinnedShift] = await tx
        .select({
          id: shifts.id,
          status: shifts.status,
          branchId: shifts.branchId,
        })
        .from(shifts)
        .where(eq(shifts.id, Number(systemRequest.shiftId)))
        .limit(1);
      if (
        !pinnedShift ||
        pinnedShift.status !== "OPEN" ||
        Number(pinnedShift.branchId) !== branchId
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر اعتماد صرف تسوية نهاية الخدمة من درج الوردية",
            why: "الوردية المثبتة على طلب صرف التسوية أُغلقت أو لا تتبع فرع الموظف",
            doThis: "افتح وردية صالحة أو أعد إصدار الصرف من خزينة الفرع",
          }),
        });
      }
      shiftId = Number(systemRequest.shiftId);
      cashBucket = "DRAWER";
    } else if (
      (systemRequest?.kind === "PURCHASE_SHIPPING" &&
        systemRequest.fundingSource === "DRAWER") ||
      options?.cashSource?.mode === "DRAWER"
    ) {
      const frozenShipping =
        systemRequest?.kind === "PURCHASE_SHIPPING" &&
        systemRequest.fundingSource === "DRAWER";
      if (
        frozenShipping &&
        (systemRequest.shiftId == null || r.createdBy == null ||
          (options?.cashSource &&
            (options.cashSource.mode !== "DRAWER" ||
              (options.cashSource.shiftId != null &&
                options.cashSource.shiftId !== systemRequest.shiftId))))
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "مصدر نقد الشحن لا يطابق تصريح المنشئ",
            why: "لا يجوز تبديل الدرج المثبت عند اعتماد الصرف",
            doThis: "اعتمد المصدر الأصلي الصحيح أو ارفض الطلب وراجع التصريح",
          }),
        });
      }
      const explicitShift = frozenShipping
        ? systemRequest.shiftId
        : options?.cashSource?.shiftId;
      const g = await shiftIdForCashTx(
        tx,
        frozenShipping
          ? { userId: Number(r.createdBy), branchId, role: "cashier" }
          : approverActor,
        branchId,
        frozenShipping
          ? "صرف الشحن من درج المنشئ المثبت"
          : "اعتماد سند صرف شحن من درج الوردية",
        "RETAIL",
        explicitShift,
      );
      shiftId = g.shiftId;
      cashBucket = g.cashBucket;
    } else {
      shiftId = null;
      cashBucket = "TREASURY";
    }
  } else if (paymentMethod === "CASH") {
    const creatorUser =
      r.createdBy != null
        ? (
            await tx
              .select({ id: users.id, role: users.role, branchId: users.branchId })
              .from(users)
              .where(eq(users.id, Number(r.createdBy)))
              .limit(1)
          )[0]
        : null;
    const creatorCashActor: Actor = creatorUser
      ? {
          userId: Number(creatorUser.id),
          branchId: Number(creatorUser.branchId ?? branchId),
          role: creatorUser.role,
        }
      : approverActor;

    const g =
      preResolvedCashIn ??
      (await shiftIdForCashTx(
        tx,
        creatorCashActor,
        branchId,
        "اعتماد سند قبض نقدي",
      ));
    shiftId = g.shiftId;
    cashBucket = g.cashBucket;
  } else {
    shiftId = null;
    cashBucket = null;
  }

  let systemPurchaseOrder: typeof purchaseOrders.$inferSelect | null = null;
  if (
    systemRequest?.kind === "PURCHASE_SUPPLIER" ||
    systemRequest?.kind === "PURCHASE_SHIPPING"
  ) {
    systemPurchaseOrder =
      (
        await tx
          .select()
          .from(purchaseOrders)
          .where(eq(purchaseOrders.id, systemRequest.purchaseOrderId))
          .for("update")
          .limit(1)
      )[0] ?? null;
    if (
      !systemPurchaseOrder ||
      Number(systemPurchaseOrder.branchId) !== branchId
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "أمر الشراء المرتبط بطلب الدفع مفقود أو من فرع آخر",
      });
    }
    const expectedReference =
      systemRequest.kind === "PURCHASE_SUPPLIER"
        ? `PO-PAY-${systemPurchaseOrder.poNumber}-${systemRequest.requestToken}`
        : `SHIP-${systemPurchaseOrder.poNumber}-${systemRequest.requestToken}`;
    if (!/^[0-9a-f]{16}$/i.test(systemRequest.requestToken)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "رمز مصدر طلب دفع أمر الشراء غير صالح",
      });
    }
    if (r.referenceNumber !== expectedReference) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "مرجع طلب دفع أمر الشراء غير متطابق",
      });
    }
    if (
      typeof systemRequest.expectedAmount !== "string" ||
      !money(systemRequest.expectedAmount).eq(amount)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "مبلغ طلب دفع أمر الشراء لا يطابق مصدره",
      });
    }
    if (
      systemRequest.kind === "PURCHASE_SUPPLIER" &&
      (effectivePartyType !== "SUPPLIER" ||
        partyId == null ||
        Number(systemPurchaseOrder.supplierId) !== partyId ||
        typeof systemRequest.sourceTotal !== "string" ||
        !money(systemPurchaseOrder.total).eq(
          money(systemRequest.sourceTotal),
        ) ||
        (systemRequest.liabilityAccount === "CASH_CLEARING" &&
          systemPurchaseOrder.settlementType !== "CASH"))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "مورد طلب الدفع لا يطابق أمر الشراء",
      });
    }
    if (systemRequest.kind === "PURCHASE_SUPPLIER") {
      const expectedCashClearing =
        systemPurchaseOrder.settlementType === "CASH" &&
        (await purchaseCashSettlementUsesClearingTx(
          tx,
          Number(systemPurchaseOrder.id),
        ));
      if (
        (systemRequest.liabilityAccount === "CASH_CLEARING") !==
        expectedCashClearing
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "حساب تسوية طلب دفع أمر الشراء لا يطابق قيده المثبت",
        });
      }
    }
    if (
      systemRequest.kind === "PURCHASE_SHIPPING" &&
      (typeof systemRequest.sourceShippingTotal !== "string" ||
        !money(systemPurchaseOrder.shippingCost)
          .plus(money(systemPurchaseOrder.customsCost))
          .eq(money(systemRequest.sourceShippingTotal)))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "تكلفة الشحن المرتبطة بطلب الدفع تغيّرت",
      });
    }
    if (systemRequest.kind === "PURCHASE_SHIPPING") {
      const declaredPaymentReference =
        systemRequest.paymentReference?.trim() || null;
      const actualPaymentReference =
        paymentMethod === "CARD"
          ? r.cardLastFour?.trim() || null
          : paymentMethod === "TRANSFER" || paymentMethod === "CHECK"
            ? r.checkNumber?.trim() || null
            : null;
      const referenceRequired =
        paymentMethod === "CARD" ||
        paymentMethod === "TRANSFER" ||
        paymentMethod === "CHECK";
      if (
        (referenceRequired &&
          (!declaredPaymentReference ||
            actualPaymentReference !== declaredPaymentReference)) ||
        (!referenceRequired && declaredPaymentReference != null) ||
        (paymentMethod === "CARD" &&
          !/^\d{4}$/.test(declaredPaymentReference ?? "")) ||
        (paymentMethod !== "CARD" && r.cardLastFour != null) ||
        (paymentMethod !== "TRANSFER" &&
          paymentMethod !== "CHECK" &&
          r.checkNumber != null)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "مرجع أداة دفع الشحن لا يطابق الطلب الأصلي؛ أوقف الاعتماد وراجع طريقة الدفع",
        });
      }
    }
    if (
      systemRequest.kind === "PURCHASE_SUPPLIER" &&
      money(systemPurchaseOrder.paidAmount)
        .plus(amount)
        .gt(money(systemPurchaseOrder.total))
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "دفعة المورد المعلّقة تتجاوز المتبقي على أمر الشراء",
      });
    }
    if (systemRequest.kind === "PURCHASE_SUPPLIER") {
      const payableBalance = await purchaseOrderPayableBalanceTx(
        tx,
        Number(systemPurchaseOrder.id),
      );
      if (amount.gt(payableBalance)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `الرصيد الدفتري المستحق على أمر الشراء (${payableBalance.toFixed(2)}) أقل من طلب الدفع — راجع المرتجعات والمدفوعات اللاحقة`,
        });
      }
    }
  }

  const purchaseCashClearing =
    (systemRequest?.kind === "PURCHASE_SUPPLIER" &&
      systemRequest.liabilityAccount === "CASH_CLEARING") ||
    (cancellationSourceRequest?.kind === "PURCHASE_SUPPLIER" &&
      cancellationSourceRequest.liabilityAccount === "CASH_CLEARING");

  let resolvedSupplierKind: "REGULAR" | "CONSIGNOR" | null = null;
  if (effectivePartyType === "SUPPLIER" && partyId != null) {
    const [supKindRow] = await tx
      .select({ kind: suppliers.supplierKind })
      .from(suppliers)
      .where(eq(suppliers.id, partyId))
      .limit(1);
    const currentSupplierKind = supKindRow?.kind ?? null;
    if (cancellationOriginal) {
      const origEntries = await tx
        .select({
          entryPostingProfile: accountingEntries.postingProfile,
          journalId: journalEntries.id,
          journalPostingProfile: journalEntries.postingProfile,
        })
        .from(accountingEntries)
        .leftJoin(
          journalEntries,
          eq(journalEntries.entryId, accountingEntries.id),
        )
        .where(eq(accountingEntries.receiptId, Number(cancellationOriginal.id)));
      const origJournalIds = Array.from(
        new Set(
          origEntries
            .map((row) => (row.journalId != null ? Number(row.journalId) : 0))
            .filter((id) => id > 0),
        ),
      );
      const origLines =
        origJournalIds.length > 0
          ? await tx
              .select({ role: journalLines.role })
              .from(journalLines)
              .where(inArray(journalLines.journalId, origJournalIds))
          : [];
      resolvedSupplierKind = resolveCancellationSupplierKindFromOriginalPosting({
        postingProfiles: origEntries.flatMap((row) => [
          row.entryPostingProfile,
          row.journalPostingProfile,
        ]),
        journalRoles: origLines.map((row) => row.role),
        fallbackSupplierKind: currentSupplierKind,
      });
    } else {
      resolvedSupplierKind = currentSupplierKind;
    }
  }

  // كل دفعة مورد تعيد فحص AP الحالي تحت القفل؛ مرتجع أو دفعة أخرى بين الطلب
  // والاعتماد قد تخفض المستحق لأي مورد، لا المودِع فقط.
  if (
    effectivePartyType === "SUPPLIER" &&
    partyId != null &&
    direction === "OUT" &&
    systemRequest?.kind !== "PURCHASE_SUPPLIER_USD" &&
    !advanceRefundCancellation &&
    !purchaseCashClearing
  ) {
    const [sup] = await tx
      .select({ kind: suppliers.supplierKind, bal: suppliers.currentBalance })
      .from(suppliers)
      .where(eq(suppliers.id, partyId))
      .for("update")
      .limit(1);
    if (!sup) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "المورد المرتبط بسند الصرف مفقود",
      });
    }
    if (money(sup.bal ?? "0").lt(amount)) {
      const overpayAudit =
        sup.kind !== "CONSIGNOR" &&
        (Boolean(supplierBookMarker?.allowSupplierOverpay) ||
          Boolean(
            (
              await tx
                .select({ id: auditLogs.id })
                .from(auditLogs)
                .where(
                  and(
                    eq(auditLogs.action, "voucher.supplierOverpay"),
                    eq(auditLogs.entityType, "receipt"),
                    eq(auditLogs.entityId, String(receiptId)),
                  ),
                )
                .limit(1)
            )[0],
          ));
      if (!overpayAudit) {
        const label =
          sup.kind === "CONSIGNOR" ? "مستحقّ المودِع" : "الرصيد المستحق للمورد";
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${label} (${money(sup.bal ?? "0").toFixed(2)}) أقلّ من مبلغ الصرف — أعد الطلب بعد مراجعة الكشف`,
        });
      }
    }
  }

  if (direction === "OUT" && paymentMethod === "CASH" && cashBucket != null) {
    if (linkedTransfer) {
      await assertCashTransferAvailable(tx, {
        source: { branchId: Number(r.branchId), cashBucket: "TREASURY" },
        destination: {
          branchId: Number(linkedTransfer.toBranchId),
          cashBucket: "TREASURY",
        },
        amount: money(r.amount),
        operation: "اعتماد تحويل نقدي بين الفروع",
      });
    } else if (cashBucket === "TREASURY") {
      if (!externalTreasuryApproval) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "إثبات اعتماد مالك الصرف الخارجي مفقود",
        });
      }
      await assertApprovedTreasuryOutAvailable(
        tx,
        {
          branchId,
          amount,
          operation: cancellationOriginal
            ? "اعتماد إلغاء سند قبض نقدي"
            : "اعتماد سند الصرف النقدي",
        },
        externalTreasuryApproval,
      );
    } else {
      await assertCashOutAvailable(tx, {
        branchId,
        cashBucket,
        shiftId,
        amount,
        operation: cancellationOriginal
          ? "اعتماد إلغاء سند قبض من درج الوردية"
          : "اعتماد سند صرف شحن من درج الوردية",
      });
    }
  } else if (direction === "OUT") {
    assertNonPhysicalOutReceipt({
      classification: "NON_CASH_METHOD",
      paymentMethod,
      cashBucket,
      operation: "اعتماد سند صرف غير نقدي",
    });
  }

  const isAccrualCorrectionRefundMovement =
    systemRequest?.kind === "ACCRUAL_CORRECTION_REFUND";
  const specializedAssetMovement =
    Boolean(linkedTransfer) ||
    Boolean(linkedSpotBonus) ||
    systemRequest?.kind === "EXCHANGE_IQD_DEPOSIT" ||
    systemRequest?.kind === "DIGITAL_WALLET_CASH_DEPOSIT" ||
    systemRequest?.kind === "TERMINATION_SETTLEMENT" ||
    isAccrualCorrectionRefundMovement ||
    systemRequest?.kind === "PURCHASE_SUPPLIER_USD" ||
    cancellationSourceRequest?.kind === "PURCHASE_SUPPLIER_USD";
  const terminationSettlementPlan =
    systemRequest?.kind === "TERMINATION_SETTLEMENT"
      ? {
          terminationId: systemRequest.terminationId,
          employeeId: systemRequest.employeeId,
          attempt: systemRequest.attempt,
          originReturnEventId: systemRequest.originReturnEventId,
          settlementSnapshotHash: systemRequest.settlementSnapshotHash,
          obligationId: systemRequest.obligationId,
          paymentMethod: terminationVoucherPaymentMethod(
            direction,
            paymentMethod,
          ),
        }
      : null;
  const standardPosting = specializedAssetMovement
    ? null
    : approvedVoucherPostingPlan({
        direction,
        paymentMethod,
        cashBucket,
        partyType: effectivePartyType,
        amount,
        referenceNumber: postingReferenceNumber,
        systemKind:
          cancellationSourceRequest?.kind ?? systemRequest?.kind ?? null,
        categoryPostingRole,
        categoryReversalOfDirection,
        originalDirectionForCancellation:
          cancellationOriginal?.direction === "IN" ||
          cancellationOriginal?.direction === "OUT"
            ? cancellationOriginal.direction
            : null,
        purchaseCashClearing,
        supplierKind: resolvedSupplierKind,
      });
  if (!specializedAssetMovement && !standardPosting) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "تعذر تحديد الحساب المقابل للسند قبل الاعتماد؛ عيّن تصنيفاً محاسبياً موثوقاً ثم أعد المحاولة.",
    });
  }

  const approvedAt = new Date();
  const voucherDate = terminationSettlementPlan
    ? baghdadToday(approvedAt)
    : r.voucherDate
      ? toDateStr(new Date(r.voucherDate))
      : toDateStr(approvedAt);

  await tx
    .update(receipts)
    .set({
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: actor.userId,
      approvedAt,
      shiftId,
      cashBucket,
      ...(linkedTransfer || linkedSpotBonus || isEmployeeAdvance
        ? {
            executedBy: actor.userId,
            executedAt: approvedAt,
            ...(linkedTransfer && r.voucherNumber == null
              ? { voucherNumber: effectiveVoucherNumber }
              : {}),
          }
        : {}),
      ...(terminationSettlementPlan
        ? { voucherDate: new Date(`${voucherDate}T00:00:00.000Z`) }
        : {}),
      ...(cancellationOriginal
        ? { voucherCategoryId: cancellationOriginal.voucherCategoryId }
        : {}),
    })
    .where(eq(receipts.id, receiptId));

  if (closedDrawerFallbackPreview != null) {
    if (terminationSettlementPlan) {
      await tx
        .update(employeeTerminations)
        .set({
          settlementCashBucket: closedDrawerFallbackPreview.mode,
          settlementShiftId: closedDrawerFallbackPreview.shiftId,
        })
        .where(eq(employeeTerminations.id, terminationSettlementPlan.terminationId));
    }
    await logAuditTx(tx, actor, {
      action: "voucher.approve.closedDrawerFallback",
      entityType: "receipt",
      entityId: String(receiptId),
      branchId,
      newValue: {
        kind: closedDrawerFallbackPreview.kind,
        originalShiftId: closedDrawerFallbackPreview.originalShiftId,
        targetMode: closedDrawerFallbackPreview.mode,
        targetShiftId: closedDrawerFallbackPreview.shiftId,
        reason: closedDrawerFallbackPreview.reason,
      },
    });
  }

  if (terminationSettlementPlan) {
    await settleTerminationVoucherTx(tx, {
      terminationId: terminationSettlementPlan.terminationId,
      employeeId: terminationSettlementPlan.employeeId,
      branchId,
      receiptId,
      amount,
      paymentMethod: terminationSettlementPlan.paymentMethod,
      cashBucket,
      actorUserId: actor.userId,
      occurredAt: approvedAt,
      attempt: terminationSettlementPlan.attempt,
      originReturnEventId: terminationSettlementPlan.originReturnEventId,
      settlementSnapshotHash: terminationSettlementPlan.settlementSnapshotHash,
      expectedObligationId: terminationSettlementPlan.obligationId,
    });
  }

  if (systemRequest?.kind === "ACCRUAL_CORRECTION_REFUND") {
    const [approvedReceipt] = await tx
      .select()
      .from(receipts)
      .where(eq(receipts.id, receiptId))
      .limit(1);
    if (!approvedReceipt) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "سند قبض استرداد التصحيح مفقود بعد الاعتماد",
      });
    }
    await settleAccrualCorrectionRefundTx(tx, {
      receipt: approvedReceipt,
      request: systemRequest,
      approver: approverActor,
      occurredAt: approvedAt,
    });
  }

  if (systemRequest?.kind === "PURCHASE_SUPPLIER_USD") {
    await materializePurchaseUsdSettlementTx(tx, {
      receipt: r,
      request: systemRequest,
      approverUserId: actor.userId,
    });
  }

  if (cancellationOriginal) {
    await restoreSupplierAdvanceRefundTx(tx, cancellationOriginal.id, receiptId, actor);
    if (cancellationSourceRequest?.kind !== "PURCHASE_SUPPLIER_USD") {
      await unapplySupplierBookSettlementSourceTx(tx, {
        sourceReceiptId: Number(cancellationOriginal.id),
        reversalKey: `VOUCHER_CANCELLATION:${receiptId}`,
      }, actor);
    }
  }

  if (
    cancellationOriginal &&
    cancellationSourceRequest?.kind === "PURCHASE_SUPPLIER_USD"
  ) {
    await reversePurchaseUsdSettlementTx(tx, {
      originalReceipt: cancellationOriginal,
      cancellationReceipt: r,
      request: cancellationSourceRequest,
      approverUserId: actor.userId,
    });
  }

  if (lockedEmployeeAdvanceCancellation) {
    await cancelLockedEmployeeAdvanceTx(tx, lockedEmployeeAdvanceCancellation);
  }

  if (cancellationOriginal) {
    await tx
      .update(receipts)
      .set({ status: "REVERSED" })
      .where(eq(receipts.id, Number(cancellationOriginal.id)));
  }

  if (systemRequest?.kind === "ASSET_ACQUISITION" && systemAsset) {
    await tx
      .update(fixedAssets)
      .set({ isActive: true })
      .where(eq(fixedAssets.id, systemRequest.assetId));
  }

  if (
    systemRequest?.kind === "EXCHANGE_IQD_DEPOSIT" &&
    systemExchangeTxn &&
    prelockedExchangeHouse
  ) {
    const nextIqd = money(prelockedExchangeHouse.balanceIqd).plus(amount);
    await tx
      .update(exchangeHouses)
      .set({ balanceIqd: toDbMoney(nextIqd) })
      .where(eq(exchangeHouses.id, systemRequest.exchangeHouseId));
    const executionSeq = await nextExchangeExecutionSeq(tx);
    const executedAt = new Date();
    await tx
      .update(exchangeTransactions)
      .set({
        status: "ACTIVE",
        executionSeq,
        executedAt,
        balanceIqdAfter: toDbMoney(nextIqd),
        balanceUsdAfter: toDbMoney(money(prelockedExchangeHouse.balanceUsd)),
      })
      .where(eq(exchangeTransactions.id, systemRequest.transactionId));
    const exchangeDepositComponents = signedSourceComponents(
      "EXCHANGE_WALLET_IQD",
      "TREASURY_CASH",
      amount,
    );
    await postEntry(tx, {
      entryType: "EXCHANGE_DEPOSIT",
      branchId,
      exchangeHouseId: systemRequest.exchangeHouseId,
      receiptId,
      amount,
      revenue: money(0),
      cost: money(0),
      profit: money(0),
      postingIntent: createPostingIntent(
        "EXCHANGE_DEPOSIT_IQD",
        "EXCHANGE_DEPOSIT",
        signedPostingLines("EXCHANGE_WALLET_IQD", "TREASURY_CASH", amount),
        exchangeDepositComponents,
      ),
      postingSourceComponents: exchangeDepositComponents,
      dedupeKey: `EXDEP:${systemExchangeTxn.txnNumber}`,
      notes: systemExchangeTxn.notes ?? undefined,
      createdBy: actor.userId,
    });
    await postExchangeControlReclassification(tx, {
      exchangeHouseId: systemRequest.exchangeHouseId,
      currency: "IQD",
      beforeSignedIqd: prelockedExchangeHouse.balanceIqd,
      afterSignedIqd: nextIqd,
      sourceKey: systemExchangeTxn.txnNumber,
      notes: `إعادة تصنيف رصيد بيت الصرافة بعد اعتماد إيداع ${systemExchangeTxn.txnNumber}`,
      createdBy: actor.userId,
    });
  }

  if (
    systemRequest?.kind === "DIGITAL_WALLET_CASH_DEPOSIT" &&
    systemWalletTxn &&
    prelockedDigitalWallet
  ) {
    const next = money(prelockedDigitalWallet.currentBalance).plus(amount);
    await tx
      .update(digitalWallets)
      .set({ currentBalance: toDbMoney(next) })
      .where(eq(digitalWallets.id, systemRequest.walletId));
    await tx
      .update(digitalWalletTransactions)
      .set({
        status: "ACTIVE",
        balanceAfter: toDbMoney(next),
        approvedBy: actor.userId,
        approvedAt: new Date(),
      })
      .where(eq(digitalWalletTransactions.id, systemRequest.transactionId));
    const walletDepositCreditRole = paymentMethod === "CASH" ? "TREASURY_CASH" : "CARD_BANK";
    const digitalDepositComponents = signedSourceComponents(
      "DIGITAL_WALLET",
      walletDepositCreditRole,
      amount,
    );
    await postEntry(tx, {
      entryType: "DIGITAL_WALLET_DEPOSIT",
      branchId,
      receiptId,
      digitalWalletId: systemRequest.walletId,
      amount,
      revenue: money(0),
      cost: money(0),
      profit: money(0),
      postingIntent: createPostingIntent(
        "DIGITAL_WALLET_DEPOSIT_ASSET",
        "DIGITAL_WALLET_DEPOSIT",
        signedPostingLines("DIGITAL_WALLET", walletDepositCreditRole, amount),
        digitalDepositComponents,
      ),
      postingSourceComponents: digitalDepositComponents,
      dedupeKey: `DIGITAL:WDEP:${systemRequest.transactionId}`,
      notes: "إيداع رصيد محفظة كروت بعد اعتماد المالك",
      createdBy: actor.userId,
    });
  }

  if (linkedTransfer) {
    await postEntry(tx, {
      entryType: "CASH_TRANSFER_OUT",
      postingIntent: createPostingIntent(
        "CASH_TRANSFER_OUT_IN_TRANSIT",
        "CASH_TRANSFER_OUT",
        [
          debitLine("CASH_IN_TRANSIT", r.amount),
          creditLine("TREASURY_CASH", r.amount),
        ],
      ),
      branchId: Number(r.branchId),
      receiptId: Number(r.id),
      amount: money(r.amount),
      dedupeKey: "CT_OUT:" + linkedTransfer.transferNumber,
      notes: linkedTransfer.notes ?? undefined,
      createdBy: actor.userId,
    });
  }

  if (linkedSpotBonus) {
    const spotBonusAssetRole =
      cashBucket === "DRAWER" ? "CASH" : "TREASURY_CASH";
    const spotBonusComponents: PostingSourceComponents = {
      roleDebits: { SALARIES: amount },
      roleCredits: { [spotBonusAssetRole]: amount },
    };
    await postEntry(tx, {
      entryType: "PAYMENT_OUT",
      branchId,
      receiptId: Number(r.id),
      amount,
      paymentMethod: "CASH",
      postingIntent: createPostingIntent(
        "PAYMENT_OUT_EXPENSE",
        "PAYMENT_OUT",
        signedPostingLines("SALARIES", spotBonusAssetRole, amount),
        spotBonusComponents,
      ),
      postingSourceComponents: spotBonusComponents,
      dedupeKey: `EMPLOYEE_SPOT_BONUS_CASH:${linkedSpotBonus.id}`,
      notes: r.description ?? undefined,
      createdBy: actor.userId,
    });
    await tx
      .update(employeeSpotBonuses)
      .set({
        status: "PAID",
        paidAt: approvedAt,
        voucherId: Number(r.id),
      })
      .where(eq(employeeSpotBonuses.id, linkedSpotBonus.id));
  }

  // الأثر المالي:
  if (standardPosting) {
    const settlesRecognizedAccrual =
      systemRequest?.kind === "PURCHASE_SHIPPING" ||
      systemRequest?.kind === "ASSET_MAINTENANCE" ||
      systemRequest?.kind === "ASSET_ACQUISITION";
    await postEntry(tx, {
      entryType: direction === "IN" ? "PAYMENT_IN" : "PAYMENT_OUT",
      branchId,
      receiptId,
      invoiceId:
        effectivePartyType === "CUSTOMER" && r.invoiceId != null
          ? Number(r.invoiceId)
          : null,
      customerId: effectivePartyType === "CUSTOMER" ? partyId : null,
      supplierId: effectivePartyType === "SUPPLIER" ? partyId : null,
      deliveryPartyId:
        effectivePartyType === "DELIVERY_PARTY" && partyId != null
          ? partyId
          : null,
      purchaseOrderId: systemPurchaseOrder
        ? Number(systemPurchaseOrder.id)
        : cancellationPurchaseOrder
          ? Number(cancellationPurchaseOrder.id)
          : null,
      purchaseLiabilityAccount:
        systemRequest?.kind === "PURCHASE_SUPPLIER" ||
        cancellationSourceRequest?.kind === "PURCHASE_SUPPLIER"
          ? purchaseCashClearing
            ? "CASH_CLEARING"
            : "AP"
          : null,
      amount,
      paymentMethod,
      postingIntent: standardPosting.intent,
      postingSourceComponents: standardPosting.sourceComponents,
      dedupeKey:
        systemRequest?.kind === "ASSET_ACQUISITION"
          ? `ASSET_ACQ:${systemRequest.assetId}`
          : undefined,
      notes: cancellationOriginal
        ? `إلغاء سند ${cancellationOriginal.voucherNumber}`
        : systemRequest?.kind === "ASSET_ACQUISITION"
          ? `اقتناء أصل نقدي ${systemAsset?.code ?? systemRequest.assetId}`
          : r.description ?? undefined,
      // الاعتراف يعود لتاريخ الاستلام/الصيانة/الحيازة، أمّا التسوية النقدية
      // فهي واقعة مستقلة في تاريخ اعتمادها الفعلي ولا تُرحّل إلى شهر الطلب.
      entryDate: settlesRecognizedAccrual
        ? new Date()
        : new Date(
            r.voucherDate ? toDateStr(new Date(r.voucherDate)) : toDateStr(),
          ),
      createdBy:
        direction === "IN" || settlesRecognizedAccrual
          ? Number(r.createdBy ?? actor.userId)
          : actor.userId,
    });
  }
  if (
    systemAccrualObligation &&
    isAccrualSettlementSystemRequest(systemRequest)
  ) {
    const settlementEntries = await tx
      .select({
        id: accountingEntries.id,
        entryType: accountingEntries.entryType,
        branchId: accountingEntries.branchId,
        amount: accountingEntries.amount,
      })
      .from(accountingEntries)
      .where(eq(accountingEntries.receiptId, receiptId))
      .for("update")
      .limit(2);
    const settlementEntry = settlementEntries[0];
    if (
      settlementEntries.length !== 1 ||
      !settlementEntry ||
      settlementEntry.entryType !== "PAYMENT_OUT" ||
      Number(settlementEntry.branchId) !== branchId ||
      !money(settlementEntry.amount).eq(amount)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "قيد تسوية الاستحقاق غير وحيد أو لا يطابق السند المعتمد",
      });
    }
    await transitionAccrualObligationTx(tx, {
      obligationId: Number(systemAccrualObligation.id),
      expectedStatus: "PAYMENT_PENDING",
      nextStatus: "PAID",
      eventType: "PAYMENT_SETTLED",
      actorId: Number(r.createdBy),
      reviewerId: actor.userId,
      receiptId,
      accountingEntryId: Number(settlementEntry.id),
      evidenceReference: systemRequest.sourceEvidenceReference,
      dedupeKey: `ACCRUAL:PAYMENT_SETTLED:${systemAccrualObligation.id}:${receiptId}`,
    });
    if (systemAccrualObligation.expenseId != null && cashBucket === "DRAWER") {
      await tx
        .update(expenses)
        .set({
          receiptId,
          shiftId,
          cashBucket,
          paymentMethod: "CASH",
          source: "CASH",
          status: "ACTIVE",
        })
        .where(eq(expenses.id, Number(systemAccrualObligation.expenseId)));
    }
  }
  let approvalBalanceBefore: string | undefined;
  let approvalBalanceAfter: string | undefined;
  let approvalExcessUnallocated: string | undefined;

  // قفل الفترة على تاريخ السند الفعلي لا لحظة الاعتماد (تدقيق ١٧/٧) — يمنع اعتماد سند بتاريخ رجعي
  // داخل فترة مُقفَلة. voucherDate عمود DATE (drizzle يُصنّفه string لكن mysql2 يعيد Date) ⇒ new Date
  // يعمل للحالتين، وtoDateStr = toISOString.slice(0,10) مطابق لدلالة assertPeriodOpen.
  if (effectivePartyType === "CUSTOMER" && partyId) {
    // تخصيص السند لفاتورته عند **الاعتماد** لا الطلب (الأثر المالي كلّه هنا). حالةُ الفاتورة
    // تُعاد فحصها داخل allocateVoucherToInvoiceTx تحت القفل: بين الطلب والاعتماد قد تُلغى
    // الفاتورة أو تُصحَّح فيصير تخصيص المال لها نسبةً لمستندٍ ميت.
    //
    // ⚠️ **يسبق تعديل رصيد العميل** — مرآةُ `voucher/create.ts` حرفياً (٣١/٨/٢٦): التخصيص
    // يقفل صفّ الفاتورة والتعديلُ يقفل صفّ العميل ضمنياً، فالترتيب القانونيّ «فاتورة ← عميل»
    // كما في sale/payment وdelivery/dispatch وreturnService. **الإنشاء والاعتماد يجب أن
    // يتحرّكا معاً**: تقويمُ أحدهما وحده يصنع ABBA بينهما — محاسبٌ يعتمد سنداً معلَّقاً على
    // فاتورة، وكاشيرٌ يسجّل سنداً مباشراً على نفس الفاتورة والعميل في اللحظة ذاتها. وخطرُه
    // غيرُ متكافئ: `createVoucher` محميّ بـ`withMysqlDeadlockRetry` بينما الاعتماد بلا غلاف.
    const installmentTarget = await pendingInstallmentTargetTx(tx, r.invoiceId, r, true);
    const reversedCustomerAllocation = cancellationOriginal
      ? await reverseCustomerReceiptSettlementTx(tx, Number(cancellationOriginal.id), receiptId, actor)
      : false;
    if (!reversedCustomerAllocation && r.invoiceId != null) {
      const allocation = await allocateVoucherToInvoiceTx(tx, {
        invoiceId: Number(r.invoiceId),
        voucherReceiptId: receiptId,
        amount,
        direction,
        paymentMethod,
        voucherBranchId: Number(r.branchId),
        gracefulSettledInvoice: !cancellationOriginal,
        restoreReversedRefund: cancellationOriginal?.direction === "OUT",
        installmentEffect: cancellationOriginal ? { sourceReceiptId: cancellationOriginal.id, effectReceiptId: receiptId,
          effectKey: `REVERSE:${receiptId}`, reverseEffectReceiptId: cancellationOriginal.id }
          : direction === "IN" ? { sourceReceiptId: receiptId, effectReceiptId: receiptId,
            effectKey: `VOUCHER:${receiptId}`, selectedLineId: installmentTarget } : undefined,
      });

      if (!allocation.allocated) {
        // EDGE-FIN-01: الفاتورة سُدّدت مسبقاً أو أُلغيت أو لا يمكن استيعاب مبلغ السند عليها بالكامل.
        // منعاً لتعليق السند في DEADLOCK دائم، يتم فك ربط الفاتورة من السند وقيد المبلغ
        // بالكامل على رصيد حساب العميل مع توثيق ذلك في الملاحظات الداخلية وسجل التدقيق.
        const unallocatedNote =
          allocation.unallocatedReason === "DELIVERY_ACTIVE"
            ? `[تنبيه اعتماد: الفاتورة #${r.invoiceId} لها إرسالية نشطة — يبقى تحصيلها في مسار التوصيل ويُوزع السند العام على الفواتير المؤهلة]`
            : allocation.unallocatedReason === "ALREADY_SETTLED"
            ? `[تنبيه اعتماد: الفاتورة #${r.invoiceId} مسددة مسبقاً بالكامل — فُكّ ربط السند بها وقُيّد المبلغ على رصيد العميل]`
            : allocation.unallocatedReason === "DEAD_INVOICE"
              ? `[تنبيه اعتماد: الفاتورة #${r.invoiceId} ملغاة أو مرتجعة أو مستبدلة — فُكّ ربط السند بها وقُيّد المبلغ على رصيد العميل]`
              : allocation.unallocatedReason === "EXCEEDS_REMAINING"
                ? `[تنبيه اعتماد: مبلغ السند يتجاوز المتبقي على الفاتورة #${r.invoiceId} — فُكّ ربط السند بها وقُيّد المبلغ بالكامل على رصيد العميل]`
                : `[تنبيه اعتماد: تعذر تخصيص الفاتورة #${r.invoiceId} (${allocation.unallocatedReason}) — فُكّ ربط السند بها وقُيّد المبلغ على رصيد العميل]`;

        const updatedInternalNote = r.internalNote
          ? `${r.internalNote}\n${unallocatedNote}`
          : unallocatedNote;

        await tx
          .update(receipts)
          .set({
            invoiceId: null,
            internalNote: updatedInternalNote,
          })
          .where(eq(receipts.id, receiptId));

        await logAuditTx(
          tx,
          {
            userId: actor.userId,
            branchId,
          },
          {
            action: "voucher.unlink_invoice_on_approval",
            entityType: "receipt",
            entityId: receiptId,
            branchId,
            oldValue: { invoiceId: Number(r.invoiceId) },
            newValue: {
              invoiceId: null,
              unallocatedReason: allocation.unallocatedReason,
              amount: toDbMoney(amount),
            },
          },
        );
      }
    }
    if (!cancellationOriginal) {
      const [currentReceipt] = await tx.select({ invoiceId: receipts.invoiceId }).from(receipts).where(eq(receipts.id, receiptId));
      if (currentReceipt?.invoiceId == null) {
        if (direction === "IN") await settleCustomerReceiptTx(tx, receiptId, actor);
        else await consumeCustomerReceiptCreditTx(tx, receiptId, actor);
      }
    }
    const [custBefore] = await tx
      .select({ currentBalance: customers.currentBalance })
      .from(customers)
      .where(eq(customers.id, partyId))
      .for("update");
    const custDelta = direction === "IN" ? amount.neg() : amount;
    await adjustCustomerBalance(
      tx,
      partyId,
      custDelta,
    );
    if (custBefore) {
      approvalBalanceBefore = toDbMoney(custBefore.currentBalance);
      approvalBalanceAfter = toDbMoney(money(custBefore.currentBalance).plus(custDelta));
      approvalExcessUnallocated = "0.00";
    }
    if (direction === "IN" && cancellationOriginal?.direction === "OUT") {
      // Restore the original source first, then use its proven credit FIFO. The
      // counter receipt itself is never treated as a second source of collection.
      await autoSettleCustomerAccountTx(tx, partyId, actor);
    }
    // ردُّ بيعٍ مؤجَّل (تحويل/صك/محفظة) صار مصروفاً باعتماد سنده: أغلِق أثرَي السجلّ اللذين
    // تركهما المحرّك مفتوحَين بقصد — `PAID_AMOUNT` (نطاق البيع) والرصيد الدائن المعلَّق — كي لا
    // يبقى السجلُّ يبلّغ ردّاً غير مدفوعٍ وائتماناً بعد صرف المال (Codex P2). `direction === "OUT"`
    // شرطٌ صريح: القبضُ (IN) على العميل ليس ردّاً.
    if (
      direction === "OUT" &&
      r.invoiceId != null &&
      typeof r.internalNote === "string" &&
      r.internalNote.startsWith("SALE_CUSTOMER_REFUND:")
    ) {
      await closeDeferredSaleRefundEffectsTx(
        tx,
        {
          invoiceId: Number(r.invoiceId),
          receiptId,
          amount,
          reason: `اعتماد سند صرف استرداد ${r.voucherNumber}`,
        },
        actor,
      );
    }
  } else if (
    effectivePartyType === "SUPPLIER" &&
    partyId &&
    systemRequest?.kind !== "PURCHASE_SUPPLIER_USD" &&
    cancellationSourceRequest?.kind !== "PURCHASE_SUPPLIER_USD" &&
    !purchaseCashClearing
  ) {
    const [supBefore] = await tx
      .select({ currentBalance: suppliers.currentBalance })
      .from(suppliers)
      .where(eq(suppliers.id, partyId))
      .for("update");
    const supDelta = direction === "OUT" ? amount.neg() : amount;
    await adjustSupplierBalance(
      tx,
      partyId,
      supDelta,
    );
    if (supBefore) {
      approvalBalanceBefore = toDbMoney(supBefore.currentBalance);
      approvalBalanceAfter = toDbMoney(money(supBefore.currentBalance).plus(supDelta));
      if (direction === "OUT") {
        approvalExcessUnallocated =
          supplierBookPlan?.excessUnallocatedAmount ??
          toDbMoney(Decimal.max(0, amount.minus(Decimal.max(0, money(supBefore.currentBalance)))));
      } else {
        approvalExcessUnallocated = "0.00";
      }
    }
    if (direction === "OUT" && !supplierBookPlan && !advanceRefundCancellation) {
      const [sRec] = await tx
        .select({ currentBalance: suppliers.currentBalance })
        .from(suppliers)
        .where(eq(suppliers.id, partyId));
      if (sRec && money(sRec.currentBalance).lte(0)) {
        await autoSettleSupplierAccountTx(tx, partyId, actor);
      }
    }
  } else if (effectivePartyType === "DELIVERY_PARTY" && partyId) {
    const affectsDeliveryCustodyFloat =
      (direction === "IN" && !cancellationOriginal) ||
      (direction === "OUT" && cancellationOriginal?.direction === "IN");
    if (affectsDeliveryCustodyFloat) {
      const [dpBefore] = await tx
        .select({ currentBalance: deliveryParties.currentBalance })
        .from(deliveryParties)
        .where(eq(deliveryParties.id, partyId))
        .for("update");
      const dpDelta = direction === "IN" ? amount.neg() : amount;
      await adjustDeliveryBalance(tx, partyId, dpDelta);
      if (dpBefore) {
        approvalBalanceBefore = toDbMoney(dpBefore.currentBalance);
        approvalBalanceAfter = toDbMoney(
          money(dpBefore.currentBalance).plus(dpDelta),
        );
        approvalExcessUnallocated = "0.00";
      }
      await appendDeliveryLedgerEntry(tx, {
        eventKey:
          direction === "IN"
            ? `VOUCHER:${receiptId}:COD_REMITTED`
            : `VOUCHER:${receiptId}:COD_REMITTED_REVERSAL`,
        partyId,
        branchId,
        entryType: "COD_REMITTED",
        amount: toDbMoney(direction === "IN" ? amount : amount.neg()),
        notes: r.description,
        actorUserId: actor.userId,
        occurredAt: approvedAt,
      });
    }
  }
  if (systemRequest?.kind === "PURCHASE_SUPPLIER" && systemPurchaseOrder) {
    await tx
      .update(purchaseOrders)
      .set({
        paidAmount: toDbMoney(
          money(systemPurchaseOrder.paidAmount).plus(amount),
        ),
      })
      .where(eq(purchaseOrders.id, Number(systemPurchaseOrder.id)));
  } else if (
    cancellationSourceRequest?.kind === "PURCHASE_SUPPLIER" &&
    cancellationPurchaseOrder
  ) {
    await tx
      .update(purchaseOrders)
      .set({
        paidAmount: toDbMoney(
          money(cancellationPurchaseOrder.paidAmount).minus(amount),
        ),
      })
      .where(eq(purchaseOrders.id, Number(cancellationPurchaseOrder.id)));
  }

  if (systemRequest?.kind === "EMPLOYEE_ADVANCE") {
    await activateAdvanceForApprovedVoucherTx(
      tx,
      {
        id: receiptId,
        branchId: r.branchId != null ? Number(r.branchId) : null,
        direction,
        amount: String(r.amount),
        paymentMethod,
        partyType: r.partyType,
        referenceNumber: r.referenceNumber,
        createdBy: r.createdBy != null ? Number(r.createdBy) : null,
        approvedBy: actor.userId,
        createdAt: r.createdAt,
      },
      systemRequest,
    );
  }

  if (supplierBookPlan) {
    const entries = await tx.select({ id: accountingEntries.id }).from(accountingEntries).where(and(eq(accountingEntries.receiptId, receiptId), eq(accountingEntries.entryType, "PAYMENT_OUT"))).for("share").limit(2);
    if (entries.length !== 1) throw supplierVoucherConflict("قيد صرف السند الدفتري غير وحيد");
    await applySupplierBookVoucherTx(tx, { receiptId, accountingEntryId: Number(entries[0].id), plan: supplierBookPlan }, previewApproverActor);
  }

  if (approvalBalanceBefore != null && approvalBalanceAfter != null && partyId != null && effectivePartyType) {
    await logAuditTx(tx, actor, {
      action: "voucher.balanceSnapshot",
      entityType: "receipt",
      entityId: String(receiptId),
      branchId,
      newValue: {
        version: 1,
        partyType: effectivePartyType,
        partyId,
        balanceBefore: approvalBalanceBefore,
        balanceAfter: approvalBalanceAfter,
        excessUnallocatedAmount: approvalExcessUnallocated ?? "0.00",
      },
    });
  }

  // البَصمة بعد إكمال كل التَغييرات.
  const hash = computeSignature({
    id: receiptId,
    amount: toDbMoney(amount),
    partyType: partyType ?? "OTHER",
    partyId,
    paymentMethod,
    voucherDate: String(voucherDate).slice(0, 10),
    voucherNumber: effectiveVoucherNumber,
    createdBy: r.createdBy != null ? Number(r.createdBy) : 0,
    approvedBy: actor.userId,
    branchId,
  });
  await tx
    .update(receipts)
    .set({ signatureHash: hash })
    .where(eq(receipts.id, receiptId));

  return {
    receiptId,
    voucherNumber: effectiveVoucherNumber,
    approvalStatus: "APPROVED" as const,
    signatureHash: hash,
    replayed: false,
    ...(approvalBalanceBefore != null ? { balanceBefore: approvalBalanceBefore } : {}),
    ...(approvalBalanceAfter != null ? { balanceAfter: approvalBalanceAfter } : {}),
    ...(approvalExcessUnallocated != null
      ? { excessUnallocatedAmount: approvalExcessUnallocated }
      : {}),
  };
}

export interface RejectVoucherResult {
  receiptId: number;
  voucherNumber: string;
  approvalStatus: "REJECTED";
}

/** رفض سند مُعلَّق — لا أثر مالي (لم يُسجَّل قيد ولا تَغيَّر رصيد). يَبقى للسجل التَدقيقي.
 *  نفس عقد المالك وفصل المهام: مالك نشط مختلف عن المنشئ فقط. */
export async function rejectVoucher(
  receiptId: number,
  actor: Actor,
  reason: string,
): Promise<RejectVoucherResult> {
  return withTx(async (tx) => {
    // لا يلزم قفل X على حساب المالك؛ SHARE يثبت صفات التفويض ويتوافق مع FK createdBy.
    const [approver] = await tx
      .select()
      .from(users)
      .where(eq(users.id, actor.userId))
      .for("share")
      .limit(1);
    if (!approver?.isActive || !approver.isOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "رفض السندات محصور بحساب مالك نشط",
      });
    }
    const supplierRequest = await linkedSupplierVoucherRequest(tx, receiptId);
    if (supplierRequest) {
      const reasonText = reason.trim().slice(0, 500);
      if (!reasonText) throw supplierVoucherConflict("سبب رفض سند المورد مطلوب");
      await decideSupplierPaymentInTx(tx, { requestId: supplierRequest.id, decisionKey: `VOUCHER-REJECT:${receiptId}`,
          action: "REJECT",
          reviewReason: reasonText,
        },
        actor,
        SUPPLIER_PAYMENT_TREASURY_DECISION_CAPABILITY,
      );
      const [receipt] = await tx
        .select()
        .from(receipts)
        .where(eq(receipts.id, receiptId))
        .for("share")
        .limit(1);
      return {
        receiptId,
        voucherNumber: receipt!.voucherNumber!,
        approvalStatus: "REJECTED" as const,
      };
    }
    const r = (
      await tx
        .select()
        .from(receipts)
        .where(eq(receipts.id, receiptId))
        .for("update")
        .limit(1)
    )[0];
    const [linkedTransfer] = r
      ? await tx
          .select()
          .from(cashTransfers)
          .where(eq(cashTransfers.sentReceiptId, receiptId))
          .for("update")
          .limit(1)
      : [];
    const [linkedSpotBonus] =
      r && r.referenceNumber?.startsWith("EMP-BONUS:")
        ? await tx
            .select()
            .from(employeeSpotBonuses)
            .where(eq(employeeSpotBonuses.voucherId, receiptId))
            .for("update")
            .limit(1)
        : [];
    if (!r || (r.voucherNumber == null && !linkedTransfer)) {
      throw new TRPCError({ code: "NOT_FOUND", message: "السند غير موجود" });
    }
    if (r.internalNote?.startsWith("COMPONENT_REFUND_PENDING:"))
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "حق رد مصدر معتمد ينتظر التنفيذ",
          why: "رفض السند وحده لا يسقط حق العميل أو يعكس تسوية المكوّن",
          doThis:
            "راجع حالة النقص والتعويض وأكمل إثبات الرد الأصلي؛ صحّح خطة الرد من نفس الحالة قبل أي محاولة أخرى",
        }),
      });
    if (r.approvalStatus !== "PENDING_APPROVAL") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "السند ليس في انتظار الموافقة",
      });
    }
    // المسار و-٣ (١٧/٨): إلغاء سندٍ معلَّق يقلبه `REVERSED` **ويُبقي** `approvalStatus` معلَّقاً
    // (`cancel.ts` — لا أثر ماليّ فلا يُغيّر حالة الاعتماد). فكان يبقى في طابور الاعتماد ويقبل
    // «رفضاً» لاحقاً ⇒ حالة مستحيلة `REVERSED + REJECTED`، وأخطر: يُطلق حدث `PAYMENT_REJECTED`
    // على التزامٍ سبق أن أُلغي طلبه. `approveVoucher` يحرس `REVERSED` صراحةً — والرفض لم يكن.
    if (r.status === "REVERSED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "السند ملغى — لا يمكن رفضه (الإلغاء أنهى الطلب أصلاً)",
      });
    }
    // **الرفضُ حرّ**: لا `postEntry` ولا إيصالَ أثرٍ ولا مسَّ رصيدِ عميلٍ أو مورّد — الحالة
    // تصير `FAILED/REJECTED`، والمعلَّقاتُ المرتبطة (صيرفة · محفظة · التزامُ استحقاق) تعود
    // إلى ما قبل الطلب وكلُّها `PENDING_APPROVAL` لم تُنشر قطّ. ⇒ `null`، وهو نفسُ
    // `REJECT_IS_FREE` في كل مسارات المشتريات، وأثرُه المقصود فكُّ جمودٍ مضمون: المالكُ
    // الذي أنشأ السند يسحب طلبه بنفسه بدل أن يبقى معلّقاً إذ لا أحدَ فوقه.
    // ⚠️ ولا مُصنِّفَ لهذا الفعل: `voucherApprovalTrigger` بلا معامل `action` — التصنيف هنا
    // صريحٌ حتى يُضيفه القائد (`voucherRejectionTrigger`) فيُحوَّل هذا الموضع إليه.
    // ⭐ قرار المالك (٣/٩/٢٦): الرفضُ كالاعتماد سواء — أُلغي هنا مباشرةً بلا انتظار العلَم
    // (retainLegacy غير ممرَّرة عمداً كـ`true`، فتبقى `legacy()` نفسها مصدر الحقيقة الوحيد).
    assertApprover({
      actor: await resolveApprovalActor(tx, actor),
      trigger: null,
      subject: `رفض سند ${r.voucherNumber ?? linkedTransfer?.transferNumber ?? receiptId}`,
      legacy: () => {
        // القديمُ "لا يجوز رفض سند أنشأته بنفسك — يلزم مالك آخر" أُلغي عمداً (الرفضُ حرّ).
      },
    });

    const trimmedReason = reason.trim().slice(0, 500);
    if (!trimmedReason) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "سبب الرفض مطلوب (للسجل التَدقيقي)",
      });
    }
    const occurredAt = new Date();
    const noteSuffix = `\n[رُفض ${occurredAt.toISOString().slice(0, 19)}: ${trimmedReason}]`;
    const systemRequest = parseSystemPaymentRequest(r.internalNote);
    if (
      !linkedSpotBonus &&
      (isSystemPaymentReference(r.referenceNumber) ||
        hasSystemPaymentRequestEnvelope(r.internalNote)) &&
      (!systemRequest ||
        !isCanonicalSystemPaymentRequest(systemRequest, r.referenceNumber))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "مرجع نظامي بلا payload canonical؛ أوقف الرفض وراجع سجل التدقيق",
      });
    }
    if (systemRequest?.kind === "ACCRUAL_CORRECTION_REFUND") {
      const reviewerActor: Actor = {
        userId: actor.userId,
        branchId: Number(approver.branchId ?? actor.branchId),
        role: approver.role,
        isOwner: true,
      };
      await rejectAccrualCorrectionRefundTx(tx, {
        receipt: r,
        request: systemRequest,
        reviewer: reviewerActor,
        rejectionReason: trimmedReason,
        occurredAt,
      });
    }
    if (isAccrualSettlementSystemRequest(systemRequest)) {
      const reviewerActor: Actor = {
        userId: actor.userId,
        branchId: Number(approver.branchId ?? actor.branchId),
        role: approver.role,
        isOwner: true,
      };
      const obligation = await assertAccrualSettlementReceiptBindingTx(
        tx,
        r,
        systemRequest,
        "PAYMENT_PENDING",
      );
      await transitionAccrualObligationTx(tx, {
        obligationId: Number(obligation.id),
        expectedStatus: "PAYMENT_PENDING",
        nextStatus:
          obligation.kind === "ASSET_ACQUISITION_SUPPLIER"
            ? "PAYABLE_UNSETTLED"
            : "ACCRUED_UNPAID",
        eventType: "PAYMENT_REJECTED",
        actorId: Number(r.createdBy),
        reviewerId: reviewerActor.userId,
        receiptId: Number(r.id),
        evidenceReference: systemRequest.sourceEvidenceReference,
        dedupeKey: `ACCRUAL:PAYMENT_REJECTED:${obligation.id}:${r.id}`,
      });
    }
    // internalNote للطلبات النظامية payload خادمي قابل للتحقق؛ لا نخلط به نص الرفض.
    const newInternal = systemRequest
      ? r.internalNote
      : (r.internalNote ?? "") + noteSuffix;
    await pendingInstallmentTargetTx(tx, r.invoiceId, r, true);
    const newDescription = systemRequest
      ? `${r.description ?? "طلب دفع نظامي"}${noteSuffix}`
      : r.description;

    await tx
      .update(receipts)
      .set({
        status: "FAILED",
        approvalStatus: "REJECTED",
        approvedBy: actor.userId,
        approvedAt: occurredAt,
        internalNote: newInternal,
        description: newDescription,
      })
      .where(eq(receipts.id, receiptId));

    if (systemRequest?.kind === "EXCHANGE_IQD_DEPOSIT") {
      const [pending] = await tx
        .select()
        .from(exchangeTransactions)
        .where(eq(exchangeTransactions.id, systemRequest.transactionId))
        .for("update")
        .limit(1);
      if (
        !pending ||
        pending.status !== "PENDING_APPROVAL" ||
        Number(pending.receiptId) !== receiptId
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "طلب إيداع الصيرفة المرتبط بالرفض تغيّر",
        });
      }
      await tx
        .update(exchangeTransactions)
        .set({ status: "REVERSED" })
        .where(eq(exchangeTransactions.id, systemRequest.transactionId));
    }

    if (systemRequest?.kind === "DIGITAL_WALLET_CASH_DEPOSIT") {
      const [pending] = await tx
        .select()
        .from(digitalWalletTransactions)
        .where(eq(digitalWalletTransactions.id, systemRequest.transactionId))
        .for("update")
        .limit(1);
      if (
        !pending ||
        pending.status !== "PENDING_APPROVAL" ||
        Number(pending.receiptId) !== receiptId
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "طلب إيداع المحفظة المرتبط بالرفض تغيّر",
        });
      }
      await tx
        .update(digitalWalletTransactions)
        .set({
          status: "REVERSED",
          approvedBy: actor.userId,
          approvedAt: new Date(),
        })
        .where(eq(digitalWalletTransactions.id, systemRequest.transactionId));
    }

    if (linkedTransfer && linkedTransfer.status !== "RECEIVED") {
      await tx
        .update(cashTransfers)
        .set({
          status: "CANCELLED",
          cancelledBy: actor.userId,
          cancelledAt: occurredAt,
          cancellationReason: trimmedReason,
        })
        .where(eq(cashTransfers.id, linkedTransfer.id));
    }
    if (linkedSpotBonus && linkedSpotBonus.status === "APPROVED") {
      await tx
        .update(employeeSpotBonuses)
        .set({ voucherId: null })
        .where(eq(employeeSpotBonuses.id, linkedSpotBonus.id));
    }
    if (systemRequest?.kind === "EMPLOYEE_ADVANCE") {
      await tx
        .update(employeeLoanRequests)
        .set({ receiptId: null })
        .where(
          and(
            eq(employeeLoanRequests.receiptId, receiptId),
            eq(employeeLoanRequests.status, "APPROVED"),
          ),
        );
    }

    return {
      receiptId,
      voucherNumber: String(
        r.voucherNumber ?? linkedTransfer?.transferNumber ?? "",
      ),
      approvalStatus: "REJECTED" as const,
    };
  });
}

/**
 * إعادة تقديم صريحة لمحاولة دفع نظامية مرفوضة (مورد أو مصروف/أصل).
 * يبقى المصدر والسند المرفوض وسببهما للتدقيق، ويُنشأ طلب clearing واحد بلا أثر مسبق.
 * اسم التصدير القديم باقٍ لتوافق الراوتر والعملاء الحاليين.
 */
export async function resubmitRejectedExpensePayment(
  receiptId: number,
  actor: Actor,
  correction: {
    attachmentUrl?: string | null;
    note?: string | null;
    priorReceiptId: number;
    reissueReason: string;
  },
): Promise<{
  receiptId: number;
  voucherNumber: string;
  approvalStatus: "APPROVED" | "PENDING_APPROVAL" | "REJECTED";
  rootReceiptId: number;
  attempt: number;
  priorReceiptId: number;
  reissueReason: string;
  replayed: boolean;
}> {
  return withMysqlDeadlockRetry(() =>
    withTx(async (tx) => {
      const reissueReason = correction.reissueReason.trim();
      if (
        !Number.isSafeInteger(correction.priorReceiptId) ||
        correction.priorReceiptId <= 0 ||
        correction.priorReceiptId !== receiptId ||
        reissueReason.length < 5
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "إعادة إصدار طلب الدفع تتطلب السند المرفوض السابق نفسه وسبباً صريحاً من خمسة أحرف على الأقل",
        });
      }
      const [preview] = await tx
        .select()
        .from(receipts)
        .where(eq(receipts.id, receiptId))
        .limit(1);
      if (!preview || preview.branchId == null) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "محاولة الدفع النظامية المرفوضة غير موجودة",
        });
      }
      const previewRequest = parseSystemPaymentRequest(preview.internalNote);
      if (
        (isSystemPaymentReference(preview.referenceNumber) ||
          hasSystemPaymentRequestEnvelope(preview.internalNote)) &&
        (!previewRequest ||
          !isCanonicalSystemPaymentRequest(
            previewRequest,
            preview.referenceNumber,
          ))
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "طلب إعادة التقديم النظامي لا يحمل ارتباطاً canonical موثوقاً",
        });
      }
      if (previewRequest?.kind === "ACCRUAL_CORRECTION_REFUND") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "أعد طلب استرداد التصحيح من مسار تصحيح المصدر، لا من إعادة تقديم المصروف العامة",
        });
      }
      if (
        previewRequest?.kind !== "PURCHASE_SUPPLIER" &&
        previewRequest?.kind !== "PURCHASE_SUPPLIER_USD" &&
        previewRequest?.kind !== "PURCHASE_SHIPPING" &&
        previewRequest?.kind !== "ASSET_MAINTENANCE" &&
        previewRequest?.kind !== "ASSET_ACQUISITION"
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "إعادة التقديم الصريحة متاحة لطلب دفع مورد أو مصروف أو اقتناء أصل فقط",
        });
      }
      const branchId = Number(preview.branchId);
      if (
        actor.role !== "admin" &&
        !actor.isOwner &&
        (actor.branchId == null || Number(actor.branchId) !== branchId)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "طلب الدفع يخص فرعاً آخر",
        });
      }
      const frozenShippingDrawer =
        previewRequest?.kind === "PURCHASE_SHIPPING" &&
        previewRequest.fundingSource === "DRAWER";
      let shippingMaker: Actor = actor;
      let frozenShippingShift: typeof shifts.$inferSelect | undefined;
      if (frozenShippingDrawer) {
        // Same source -> maker -> receipt lock order as independent approval.
        // Closed sources may replay an already-paid replacement, never fund a new one.
        if (
          previewRequest.shiftId == null ||
          preview.createdBy == null ||
          preview.paymentMethod !== "CASH"
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذر إعادة إصدار طلب دفع الشحن",
              why: "طلب إعادة إصدار الشحن بلا دافع ودرج نقدي مثبتين",
              doThis: "راجع تصريح المنشئ ودليل الدفع في الفاتورة الأصلية قبل إعادة الإصدار",
            }),
          });
        }
        [frozenShippingShift] = await tx
          .select()
          .from(shifts)
          .where(eq(shifts.id, previewRequest.shiftId))
          .for("update")
          .limit(1);
        if (
          !frozenShippingShift ||
          Number(frozenShippingShift.branchId) !== branchId ||
          Number(frozenShippingShift.userId) !== Number(preview.createdBy)
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذر إعادة إصدار طلب دفع الشحن",
              why: "درج الشحن المثبت لا يخص دافع السند الأصلي أو فرعه",
              doThis: "راجع هوية الدافع وتصريح الوردية في المصدر الأصلي ولا تستبدلهما بدرج المدير",
            }),
          });
        }
        const [maker] = await tx
          .select({ id: users.id, role: users.role })
          .from(users)
          .where(eq(users.id, Number(preview.createdBy)))
          .for("share")
          .limit(1);
        if (!maker) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذر إعادة إصدار طلب دفع الشحن",
              why: "حساب دافع الشحن الأصلي غير موجود",
              doThis: "راجع مسؤول النظام للتحقق من هوية الدافع في دليل المصدر دون نسبتها للمعتمد",
            }),
          });
        }
        shippingMaker = { userId: Number(maker.id), branchId, role: maker.role };
      } else if (preview.paymentMethod === "CASH") {
        await lockCashSourceForUpdate(tx, {
          branchId,
          cashBucket: "TREASURY",
          shiftId: null,
        });
      }
      const [rejected] = await tx
        .select()
        .from(receipts)
        .where(eq(receipts.id, receiptId))
        .for("update")
        .limit(1);
      const request = parseSystemPaymentRequest(rejected?.internalNote);
      if (
        !rejected ||
        !request ||
        !isCanonicalSystemPaymentRequest(request, rejected.referenceNumber) ||
        (request?.kind !== "PURCHASE_SUPPLIER" &&
          request?.kind !== "PURCHASE_SUPPLIER_USD" &&
          request?.kind !== "PURCHASE_SHIPPING" &&
          request?.kind !== "ASSET_MAINTENANCE" &&
          request?.kind !== "ASSET_ACQUISITION") ||
        rejected.approvalStatus !== "REJECTED" ||
        rejected.status !== "FAILED" ||
        JSON.stringify(request) !== JSON.stringify(previewRequest) ||
        rejected.paymentMethod !== preview.paymentMethod ||
        (frozenShippingDrawer && rejected.createdBy !== preview.createdBy) ||
        !rejected.referenceNumber
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "محاولة الدفع لم تعد مرفوضة صالحة لإعادة التقديم",
        });
      }
      const lineageFamily =
        request.kind === "ASSET_ACQUISITION" ? "asset" : "expense";
      const inboundKeyRows = await tx
        .select({
          clientRequestId: idempotencyKeys.clientRequestId,
          refId: idempotencyKeys.refId,
        })
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.operation, "voucher.create"),
            eq(idempotencyKeys.refId, receiptId),
          ),
        )
        .for("update");
      const inboundLineage = inboundKeyRows
        .map((row) => ({
          row,
          parsed: parseExpensePaymentResubmitKey(row.clientRequestId),
        }))
        .filter(
          (
            item,
          ): item is typeof item & {
            parsed: NonNullable<
              ReturnType<typeof parseExpensePaymentResubmitKey>
            >;
          } => item.parsed?.family === lineageFamily,
        );
      if (inboundLineage.length > 1) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "سند إعادة إصدار الدفع مرتبط بأكثر من محاولة سابقة؛ أوقف العملية وراجع سجل التدقيق",
        });
      }
      const rootReceiptId =
        inboundLineage[0]?.parsed.rootReceiptId ?? receiptId;
      const priorAttempt = inboundLineage[0]?.parsed.attempt ?? 0;
      const lineagePrefix = `system-${lineageFamily}-resubmit-${rootReceiptId}`;
      const lineageKeyRows = await tx
        .select({
          clientRequestId: idempotencyKeys.clientRequestId,
          refId: idempotencyKeys.refId,
        })
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.operation, "voucher.create"),
            sql`${idempotencyKeys.clientRequestId} LIKE ${`${lineagePrefix}-A%`}`,
          ),
        )
        .for("update");
      const lineage = lineageKeyRows
        .map((row) => ({
          row,
          parsed: parseExpensePaymentResubmitKey(row.clientRequestId),
        }))
        .sort(
          (left, right) =>
            Number(left.parsed?.attempt ?? 0) -
            Number(right.parsed?.attempt ?? 0),
        );
      const lineageReceiptIds = lineage.map((item) => Number(item.row.refId));
      const lineageReceiptRows =
        lineageReceiptIds.length === 0
          ? []
          : await tx
              .select({ id: receipts.id, description: receipts.description })
              .from(receipts)
              .where(inArray(receipts.id, lineageReceiptIds))
              .orderBy(asc(receipts.id))
              .for("update");
      const lineageReceiptById = new Map(
        lineageReceiptRows.map((row) => [Number(row.id), row]),
      );
      const lineageIsCanonical =
        lineageReceiptRows.length === lineageReceiptIds.length &&
        lineage.every((item, index) => {
          const receipt = lineageReceiptById.get(Number(item.row.refId));
          const description = parseExpensePaymentResubmitDescription(
            receipt?.description,
          );
          const expectedPriorReceiptId =
            index === 0 ? rootReceiptId : Number(lineage[index - 1]?.row.refId);
          return (
            item.parsed?.family === lineageFamily &&
            item.parsed.rootReceiptId === rootReceiptId &&
            item.parsed.attempt === index + 1 &&
            description?.attempt === index + 1 &&
            description.priorReceiptId === expectedPriorReceiptId
          );
        });
      const selectedPriorIsCanonical =
        priorAttempt === 0
          ? rootReceiptId === receiptId
          : lineage[priorAttempt - 1]?.parsed?.attempt === priorAttempt &&
            Number(lineage[priorAttempt - 1]?.row.refId) === receiptId;
      if (!lineageIsCanonical || !selectedPriorIsCanonical) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "سلسلة محاولات إعادة إصدار الدفع غير متصلة أو غير مرتبة؛ لا يمكن إنشاء محاولة جديدة",
        });
      }
      const attempt = priorAttempt + 1;
      const clientRequestId = expensePaymentResubmitKey({
        family: lineageFamily,
        rootReceiptId,
        attempt,
      });
      if (
        request.kind === "PURCHASE_SUPPLIER" ||
        request.kind === "PURCHASE_SUPPLIER_USD"
      ) {
        if (
          !Number.isSafeInteger(request.purchaseOrderId) ||
          request.purchaseOrderId <= 0 ||
          !/^[0-9a-f]{16}$/i.test(request.requestToken) ||
          typeof request.expectedAmount !== "string" ||
          typeof request.sourceTotal !== "string" ||
          (request.kind === "PURCHASE_SUPPLIER_USD" &&
            (typeof request.sourceUsdTotal !== "string" ||
              typeof request.sourceAgreedRate !== "string")) ||
          rejected.direction !== "OUT" ||
          rejected.partyType !== "SUPPLIER" ||
          rejected.partyId == null ||
          !money(request.expectedAmount).eq(money(rejected.amount))
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "ارتباط طلب دفع المورد المرفوض غير صالح",
          });
        }
        const [purchaseOrder] = await tx
          .select()
          .from(purchaseOrders)
          .where(eq(purchaseOrders.id, request.purchaseOrderId))
          .for("update")
          .limit(1);
        if (
          !purchaseOrder ||
          Number(purchaseOrder.branchId) !== branchId ||
          Number(purchaseOrder.supplierId) !== Number(rejected.partyId) ||
          !money(purchaseOrder.total).eq(money(request.sourceTotal)) ||
          (request.kind === "PURCHASE_SUPPLIER_USD"
            ? purchaseOrder.agreedCurrency !== "USD" ||
              purchaseOrder.usdTotal == null ||
              purchaseOrder.agreedRate == null ||
              !money(purchaseOrder.usdTotal).eq(
                money(request.sourceUsdTotal),
              ) ||
              !money(purchaseOrder.agreedRate).eq(
                money(request.sourceAgreedRate),
              ) ||
              rejected.referenceNumber !==
                `PO-USD-PAY-${purchaseOrder.poNumber}-${request.requestToken}`
            : rejected.referenceNumber !==
              `PO-PAY-${purchaseOrder.poNumber}-${request.requestToken}`)
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "أمر الشراء المرتبط بطلب المورد تغيّر أو فُقد",
          });
        }

        const replacementDescription = [
          `إعادة تقديم دفعة مورد — أمر الشراء ${purchaseOrder.poNumber}`,
          correction.note?.trim(),
          expensePaymentResubmitDescriptionSuffix({
            attempt,
            priorReceiptId: receiptId,
            reissueReason,
          }),
        ]
          .filter(Boolean)
          .join(" — ");
        const replacementAttachmentUrl =
          correction.attachmentUrl?.trim() || rejected.attachmentUrl || null;
        const [existingKey] = await tx
          .select({ refId: idempotencyKeys.refId })
          .from(idempotencyKeys)
          .where(
            and(
              eq(idempotencyKeys.operation, "voucher.create"),
              eq(idempotencyKeys.clientRequestId, clientRequestId),
            ),
          )
          .for("update")
          .limit(1);
        if (existingKey) {
          const [replacement] = await tx
            .select()
            .from(receipts)
            .where(eq(receipts.id, Number(existingKey.refId)))
            .for("update")
            .limit(1);
          const replayableState =
            (replacement?.status === "PENDING" &&
              replacement.approvalStatus === "PENDING_APPROVAL") ||
            (replacement?.status === "FAILED" &&
              replacement.approvalStatus === "REJECTED") ||
            (replacement?.status === "COMPLETED" &&
              replacement.approvalStatus === "APPROVED");
          if (
            !replacement ||
            !replayableState ||
            replacement.voucherNumber == null ||
            Number(replacement.branchId) !== branchId ||
            replacement.direction !== "OUT" ||
            replacement.paymentMethod !== rejected.paymentMethod ||
            replacement.shiftId != null ||
            (replacement.status === "COMPLETED" &&
            replacement.paymentMethod === "CASH"
              ? replacement.cashBucket !== "TREASURY"
              : replacement.cashBucket != null) ||
            replacement.partyType !== "SUPPLIER" ||
            Number(replacement.partyId ?? 0) !== Number(rejected.partyId) ||
            replacement.referenceNumber !== rejected.referenceNumber ||
            replacement.internalNote !== rejected.internalNote ||
            replacement.description !== replacementDescription ||
            (replacement.attachmentUrl ?? null) !== replacementAttachmentUrl ||
            !money(replacement.amount).eq(money(rejected.amount))
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "تعارض مفتاح إعادة تقديم دفعة المورد مع سند مختلف",
            });
          }
          return {
            receiptId: Number(replacement.id),
            voucherNumber: String(replacement.voucherNumber),
            approvalStatus: replacement.approvalStatus as
              | "APPROVED"
              | "PENDING_APPROVAL"
              | "REJECTED",
            rootReceiptId,
            attempt,
            priorReceiptId: receiptId,
            reissueReason,
            replayed: true,
          };
        }

        const latestAttempt = lineage.at(-1)?.parsed?.attempt ?? 0;
        if (latestAttempt !== priorAttempt) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "المحاولة المختارة ليست أحدث محاولة مرفوضة؛ أعد تحميل السجل قبل إعادة الإصدار",
          });
        }
        if (request.kind === "PURCHASE_SUPPLIER_USD") {
          await assertPurchaseUsdResubmissionAvailableTx(tx, rejected, request);
        } else {
          const payable = await purchaseOrderPayableBalanceTx(
            tx,
            request.purchaseOrderId,
          );
          const pending = await pendingPurchaseSupplierPaymentsTx(
            tx,
            String(purchaseOrder.poNumber),
          );
          const available = payable.minus(pending);
          if (money(rejected.amount).gt(available)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `لم يعد على أمر الشراء رصيد متاح كافٍ لإعادة الطلب (${available.toFixed(2)})`,
            });
          }
          if (request.liabilityAccount !== "CASH_CLEARING") {
            const [supplier] = await tx
              .select({ currentBalance: suppliers.currentBalance })
              .from(suppliers)
              .where(eq(suppliers.id, Number(rejected.partyId)))
              .for("update")
              .limit(1);
            if (
              !supplier ||
              money(rejected.amount).gt(money(supplier.currentBalance ?? "0"))
            ) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message:
                  "لم يعد رصيد المورد الحالي كافياً لإعادة طلب الدفع — راجع الكشف",
              });
            }
          }
        }
        const replacement = await createSystemPaymentRequestTx(
          tx,
          {
            branchId,
            amount: toDbMoney(rejected.amount),
            paymentMethod: rejected.paymentMethod as PaymentMethod,
            checkNumber: rejected.checkNumber,
            cardLastFour: rejected.cardLastFour,
            partyType: "SUPPLIER",
            partyId: Number(rejected.partyId),
            description: replacementDescription,
            referenceNumber: rejected.referenceNumber,
            attachmentUrl: replacementAttachmentUrl,
            voucherDate: toDateStr(),
            clientRequestId,
          },
          actor,
          request,
        );
        return {
          receiptId: replacement.receiptId,
          voucherNumber: replacement.voucherNumber,
          approvalStatus: replacement.approvalStatus,
          rootReceiptId,
          attempt,
          priorReceiptId: receiptId,
          reissueReason,
          replayed: false,
        };
      }
      const rejectedAccrualObligation =
        await assertAccrualSettlementReceiptBindingTx(tx, rejected, request, [
          "ACCRUED_UNPAID",
          "PAYMENT_PENDING",
          "PAID",
        ]);
      const existingReplacement = async (
        expectedDescription: string,
        expectedAttachmentUrl: string | null,
      ) => {
        const [key] = await tx
          .select({ refId: idempotencyKeys.refId })
          .from(idempotencyKeys)
          .where(
            and(
              eq(idempotencyKeys.operation, "voucher.create"),
              eq(idempotencyKeys.clientRequestId, clientRequestId),
            ),
          )
          .for("update")
          .limit(1);
        if (!key) return null;
        const [replacement] = await tx
          .select()
          .from(receipts)
          .where(eq(receipts.id, Number(key.refId)))
          .for("update")
          .limit(1);
        if (!replacement) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "مرجع إعادة تقديم الدفع موجود لكن سنده مفقود — أوقف العملية وراجع التدقيق",
          });
        }
        const expectedObligationStatus =
          replacement.status === "PENDING" &&
          replacement.approvalStatus === "PENDING_APPROVAL"
            ? "PAYMENT_PENDING"
            : replacement.status === "FAILED" &&
                replacement.approvalStatus === "REJECTED"
              ? "ACCRUED_UNPAID"
              : replacement.status === "COMPLETED" &&
                  replacement.approvalStatus === "APPROVED"
                ? "PAID"
                : null;
        if (!expectedObligationStatus) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "محاولة إعادة إصدار الدفع انتهت بحالة لا تسمح بإعادة التشغيل أو إصدار محاولة ضمنية",
          });
        }
        const fundingStateMatches =
          expectedObligationStatus === "PAID"
            ? frozenShippingDrawer
              ? replacement.cashBucket === "DRAWER" &&
                Number(replacement.shiftId) === Number(frozenShippingShift?.id)
              : replacement.shiftId == null &&
                (replacement.paymentMethod === "CASH"
                  ? replacement.cashBucket === "TREASURY"
                  : replacement.cashBucket == null)
            : replacement.shiftId == null && replacement.cashBucket == null;
        if (
          Number(replacement.branchId) !== branchId ||
          replacement.direction !== "OUT" ||
          replacement.paymentMethod !== rejected.paymentMethod ||
          (frozenShippingDrawer && replacement.createdBy !== shippingMaker.userId) ||
          !fundingStateMatches ||
          (replacement.checkNumber ?? null) !==
            (rejected.checkNumber ?? null) ||
          (replacement.cardLastFour ?? null) !==
            (rejected.cardLastFour ?? null) ||
          replacement.partyType !== "OTHER" ||
          replacement.referenceNumber !== rejected.referenceNumber ||
          replacement.internalNote !== rejected.internalNote ||
          replacement.description !== expectedDescription ||
          (replacement.attachmentUrl ?? null) !== expectedAttachmentUrl ||
          !money(replacement.amount).eq(money(rejected.amount))
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "تعارض مفتاح إعادة التقديم مع سند دفع مختلف",
          });
        }
        await assertAccrualSettlementReceiptBindingTx(
          tx,
          replacement,
          request,
          expectedObligationStatus,
        );
        return {
          receiptId: Number(replacement.id),
          voucherNumber: String(replacement.voucherNumber ?? ""),
          approvalStatus: replacement.approvalStatus as
            | "APPROVED"
            | "PENDING_APPROVAL"
            | "REJECTED",
          rootReceiptId,
          attempt,
          priorReceiptId: receiptId,
          reissueReason,
          replayed: true,
        };
      };

      if (request.kind === "ASSET_ACQUISITION") {
        const [asset] = await tx
          .select()
          .from(fixedAssets)
          .where(eq(fixedAssets.id, request.assetId))
          .for("update")
          .limit(1);
        const accruals = await tx
          .select({
            entryType: accountingEntries.entryType,
            branchId: accountingEntries.branchId,
            receiptId: accountingEntries.receiptId,
            amount: accountingEntries.amount,
            postingProfile: accountingEntries.postingProfile,
          })
          .from(accountingEntries)
          .where(
            eq(accountingEntries.dedupeKey, `ASSET_ACCRUAL:${request.assetId}`),
          )
          .for("update")
          .limit(2);
        const accrual = accruals[0];
        if (
          !asset ||
          asset.status === "disposed" ||
          asset.status === "retired" ||
          asset.isActive !== true ||
          asset.supplierId != null ||
          Number(asset.branchId) !== branchId ||
          rejected.referenceNumber !== `ASSET-ACQ-${request.assetId}` ||
          !money(asset.purchaseValue).eq(money(rejected.amount)) ||
          accruals.length !== 1 ||
          !accrual ||
          accrual.entryType !== "ADJUST" ||
          accrual.receiptId != null ||
          Number(accrual.branchId) !== branchId ||
          !money(accrual.amount).eq(money(rejected.amount)) ||
          (accrual.postingProfile != null &&
            accrual.postingProfile !== "ADJUST_FIXED_ASSET_ACCRUAL")
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "الأصل أو قيد التزام اقتنائه تغيّر؛ لا يمكن إعادة تقديم الدفع قبل المراجعة",
          });
        }
        const replacementDescription = [
          `إعادة تقديم تسوية التزام اقتناء الأصل ${asset.code}`,
          correction.note?.trim(),
          expensePaymentResubmitDescriptionSuffix({
            attempt,
            priorReceiptId: receiptId,
            reissueReason,
          }),
        ]
          .filter(Boolean)
          .join(" — ");
        const replacementAttachmentUrl =
          correction.attachmentUrl?.trim() || rejected.attachmentUrl || null;
        const replay = await existingReplacement(
          replacementDescription,
          replacementAttachmentUrl,
        );
        if (replay) return replay;
        const latestAttempt = lineage.at(-1)?.parsed?.attempt ?? 0;
        if (latestAttempt !== priorAttempt) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "المحاولة المختارة ليست أحدث محاولة مرفوضة؛ أعد تحميل السجل قبل إعادة الإصدار",
          });
        }
        if (rejectedAccrualObligation.status !== "ACCRUED_UNPAID") {
          throw new TRPCError({
            code: "CONFLICT",
            message: "التزام اقتناء الأصل مرتبط بمحاولة دفع أخرى",
          });
        }
        const replacement = await createSystemPaymentRequestTx(
          tx,
          {
            branchId,
            amount: toDbMoney(rejected.amount),
            paymentMethod: rejected.paymentMethod as PaymentMethod,
            checkNumber: rejected.checkNumber,
            cardLastFour: rejected.cardLastFour,
            partyType: "OTHER",
            counterpartyName: rejected.counterpartyName?.trim() || asset.name,
            description: replacementDescription,
            referenceNumber: rejected.referenceNumber,
            attachmentUrl: replacementAttachmentUrl,
            voucherDate: toDateStr(),
            clientRequestId,
          },
          actor,
          request,
        );
        await transitionAccrualObligationTx(tx, {
          obligationId: Number(rejectedAccrualObligation.id),
          expectedStatus: "ACCRUED_UNPAID",
          nextStatus: "PAYMENT_PENDING",
          eventType: "PAYMENT_REQUESTED",
          actorId: actor.userId,
          receiptId: replacement.receiptId,
          evidenceReference: request.sourceEvidenceReference,
          dedupeKey: `ACCRUAL:PAYMENT_RESUBMITTED:${rejectedAccrualObligation.id}:${replacement.receiptId}`,
        });
        return {
          receiptId: replacement.receiptId,
          voucherNumber: replacement.voucherNumber,
          approvalStatus: replacement.approvalStatus,
          rootReceiptId,
          attempt,
          priorReceiptId: receiptId,
          reissueReason,
          replayed: false,
        };
      }

      if (rejectedAccrualObligation.expenseId == null) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "استحقاق المصروف لا يحمل رابط مصدر مثبتاً",
        });
      }
      const expenseMatches = await tx
        .select()
        .from(expenses)
        .where(eq(expenses.id, Number(rejectedAccrualObligation.expenseId)))
        .for("update")
        .limit(2);
      const expense = expenseMatches[0];
      if (
        expenseMatches.length !== 1 ||
        !expense ||
        expense.status !== "ACTIVE" ||
        Number(expense.branchId) !== branchId ||
        !money(expense.amount).eq(money(rejected.amount)) ||
        expense.referenceNumber !== rejected.referenceNumber
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "استحقاق المصروف المرتبط بالطلب مفقود أو تغيّر",
        });
      }
      const isShipping = request.kind === "PURCHASE_SHIPPING";
      const replacementDescription = [
        isShipping
          ? "إعادة تقديم تسوية مصروف شحن/كمرك"
          : "إعادة تقديم تسوية مصروف صيانة أصل",
        correction.note?.trim(),
        expensePaymentResubmitDescriptionSuffix({
          attempt,
          priorReceiptId: receiptId,
          reissueReason,
        }),
      ]
        .filter(Boolean)
        .join(" — ");
      const replacementAttachmentUrl =
        correction.attachmentUrl?.trim() || rejected.attachmentUrl || null;
      const replay = await existingReplacement(
        replacementDescription,
        replacementAttachmentUrl,
      );
      if (replay) return replay;
      if (frozenShippingDrawer && frozenShippingShift?.status !== "OPEN") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذر إنشاء محاولة دفع شحن بديلة",
            why: "الوردية المثبتة مغلقة ولا يمكن إنشاء صرف جديد منها",
            doThis: "راجع مسؤول الخزينة لتوثيق تسوية المصدر الأصلي قبل إصدار طلب بديل",
          }),
        });
      }
      const latestAttempt = lineage.at(-1)?.parsed?.attempt ?? 0;
      if (latestAttempt !== priorAttempt) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "المحاولة المختارة ليست أحدث محاولة مرفوضة؛ أعد تحميل السجل قبل إعادة الإصدار",
        });
      }
      if (rejectedAccrualObligation.status !== "ACCRUED_UNPAID") {
        throw new TRPCError({
          code: "CONFLICT",
          message: "استحقاق المصروف مرتبط بمحاولة دفع أخرى",
        });
      }
      const replacement = await createSystemPaymentRequestTx(
        tx,
        {
          branchId,
          amount: toDbMoney(rejected.amount),
          paymentMethod: rejected.paymentMethod as PaymentMethod,
          checkNumber: rejected.checkNumber,
          cardLastFour: rejected.cardLastFour,
          partyType: "OTHER",
          counterpartyName:
            rejected.counterpartyName?.trim() ||
            (isShipping ? "شركة النقل/الكمرك" : "جهة صيانة الأصل"),
          description: replacementDescription,
          referenceNumber: rejected.referenceNumber,
          attachmentUrl: replacementAttachmentUrl,
          voucherDate: toDateStr(),
          clientRequestId,
        },
        shippingMaker,
        request,
      );
      if (frozenShippingDrawer) {
        await logAuditTx(tx, { userId: actor.userId, branchId }, {
          action: "voucher.systemPayment.preserveDrawerMaker",
          entityType: "receipt",
          entityId: replacement.receiptId,
          branchId,
          newValue: {
            payerUserId: shippingMaker.userId,
            shiftId: frozenShippingShift?.id,
            priorReceiptId: receiptId,
            rootReceiptId,
            attempt,
            reissueReason,
          },
        });
      }
      // The settlement binding retains the actual payer; the separate atomic
      // audit above records the manager who initiated this reissue.
      await transitionAccrualObligationTx(tx, {
        obligationId: Number(rejectedAccrualObligation.id),
        expectedStatus: "ACCRUED_UNPAID",
        nextStatus: "PAYMENT_PENDING",
        eventType: "PAYMENT_REQUESTED",
        actorId: shippingMaker.userId,
        receiptId: replacement.receiptId,
        evidenceReference: request.sourceEvidenceReference,
        dedupeKey: `ACCRUAL:PAYMENT_RESUBMITTED:${rejectedAccrualObligation.id}:${replacement.receiptId}`,
      });
      return {
        receiptId: replacement.receiptId,
        voucherNumber: replacement.voucherNumber,
        approvalStatus: replacement.approvalStatus,
        rootReceiptId,
        attempt,
        priorReceiptId: receiptId,
        reissueReason,
        replayed: false,
      };
    }),
  );
}
