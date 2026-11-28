import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import {
  charityBeneficiaries,
  charityDisbursements,
  receipts,
} from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import {
  assertApprovedTreasuryOutAvailable,
  assertCashOutAvailable,
  assertNonPhysicalOutReceipt,
  authorizeExternalTreasuryDisbursement,
  type CashBucket,
} from "../cash/cashAvailability";
import { money, round2, toDateStr, toDbMoney } from "../money";
import type { Actor } from "../tx";
import { computeSignature, nextVoucherNumber } from "../voucher/helpers";
import {
  postSadaqahSettlementEntryTx,
  postZakatSettlementEntryTx,
} from "./posting";

export type CharityPaymentMethod = "CASH" | "CARD" | "TRANSFER" | "WALLET";

export interface ExecuteCharityDisbursementInput {
  kind: "SADAQAH_RUN" | "ZAKAT_ASSESSMENT";
  sadaqahRunId?: number | null;
  zakatAssessmentId?: number | null;
  branchId: number;
  beneficiaryId?: number | null;
  beneficiaryName?: string | null;
  amount: string;
  paymentMethod: CharityPaymentMethod;
  cashBucket?: CashBucket | null;
  shiftId?: number | null;
  referenceNumber?: string | null;
  notes?: string | null;
  clientRequestId: string;
  makerUserIds: Array<number | null | undefined>;
}

export interface ExecutedCharityDisbursementResult {
  disbursementId: number;
  receiptId: number;
  voucherNumber: string;
  accountingEntryId: number;
  amount: string;
  beneficiaryName: string;
  replayed: boolean;
}

/**
 * المنفّذ المركزي الوحيد لإخراج أموال الزكاة أو الصدقة من الخزينة/الدرج/المصرف/المحفظة.
 *
 * يطبّق حراس النقد المركزيين في المستودع حرفياً:
 * - خزينة الفرع (`CASH` + `TREASURY`): `authorizeExternalTreasuryDisbursement` (إثبات مالك نشط)
 *   متبوعاً بـ `assertApprovedTreasuryOutAvailable`.
 * - درج وردية (`CASH` + `DRAWER`): `assertCashOutAvailable` على الوردية المفتوحة.
 * - وسائل غير نقدية (`CARD` / `TRANSFER` / `WALLET`): `assertNonPhysicalOutReceipt` مع إلزام رقم مرجع.
 */
export async function executeCharityDisbursementInTx(
  tx: Tx,
  input: ExecuteCharityDisbursementInput,
  actor: Actor,
): Promise<ExecutedCharityDisbursementResult> {
  const reqId = input.clientRequestId.trim();
  if (!reqId) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر تنفيذ سند الصرف الخيري",
        why: "معرف عدم التكرار (clientRequestId) فارغ",
        doThis: "أعد إرسال عملية الصرف من واجهة المنظومة لتوليد معرف طلب فريد",
      }),
    });
  }

  const [existing] = await tx
    .select()
    .from(charityDisbursements)
    .where(eq(charityDisbursements.clientRequestId, reqId))
    .limit(1);
  if (existing) {
    const requestedAmountD = round2(money(input.amount));
    const storedAmountD = round2(money(existing.amount));
    const sameKind = existing.kind === input.kind;
    const sameBranch = Number(existing.branchId) === Number(input.branchId);
    const sameSource =
      input.kind === "SADAQAH_RUN"
        ? existing.sadaqahRunId != null &&
          Number(existing.sadaqahRunId) === Number(input.sadaqahRunId)
        : existing.zakatAssessmentId != null &&
          Number(existing.zakatAssessmentId) === Number(input.zakatAssessmentId);
    const sameAmount =
      requestedAmountD.isFinite() && storedAmountD.eq(requestedAmountD);
    const sameMethod = existing.paymentMethod === input.paymentMethod;

    if (!sameKind || !sameBranch || !sameSource || !sameAmount || !sameMethod) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعارض في معرف عدم التكرار لعملية الصرف الخيري",
          why: "المعرف المرسل (clientRequestId) مستخدم مسبقاً لعملية صرف أخرى بنطاق أو مصدر أو مبلغ مختلف",
          doThis: "حدّث الشاشة وأعد إرسال طلب الصرف بمعرف طلب جديد",
        }),
      });
    }

    const [existingReceipt] = await tx
      .select({ voucherNumber: receipts.voucherNumber })
      .from(receipts)
      .where(eq(receipts.id, Number(existing.receiptId)))
      .limit(1);
    return {
      disbursementId: Number(existing.id),
      receiptId: Number(existing.receiptId),
      voucherNumber: existingReceipt?.voucherNumber ?? "",
      accountingEntryId: Number(existing.accountingEntryId),
      amount: String(existing.amount),
      beneficiaryName: existing.beneficiaryNameSnapshot,
      replayed: true,
    };
  }

  const amountD = round2(money(input.amount));
  if (!amountD.isFinite() || amountD.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مبلغ الصرف غير صالح",
        why: `المبلغ المدخل (${input.amount}) يجب أن يكون أكبر من الصفر`,
        doThis: "أدخل مبلغ صرف موجب لا يتجاوز الرصيد المستحق",
      }),
    });
  }

  let beneficiaryName = input.beneficiaryName?.trim() || "";
  const beneficiaryId = input.beneficiaryId != null ? Number(input.beneficiaryId) : null;
  if (beneficiaryId != null) {
    const [benef] = await tx
      .select()
      .from(charityBeneficiaries)
      .where(eq(charityBeneficiaries.id, beneficiaryId))
      .limit(1);
    if (!benef || !benef.isActive) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "جهة الصرف المختارة غير متاحة",
          why: "الجهة المستفيدة غير موجودة أو تم إيقاف تفعيلها",
          doThis: "اختر جهة مستفيدة نشطة من الدليل أو اكتب اسم المستفيد مباشرة",
        }),
      });
    }
    beneficiaryName = benef.name;
  }
  if (!beneficiaryName) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لم تُحدد جهة الصرف المستفيدة",
        why: "لا يجوز إخراج أموال الزكاة أو الصدقة دون توثيق المصرف الشرعي أو الجهة المستلمة",
        doThis: "اختر جهة من دليل المصارف أو أدخل اسم الجهة المستلمة قبل تأكيد الصرف",
      }),
    });
  }

  const operationLabel =
    input.kind === "ZAKAT_ASSESSMENT"
      ? "صرف فريضة الزكاة المعتمدة"
      : "صرف مسيّر الصدقة الشهري";

  let effectiveCashBucket: CashBucket | null = null;
  let effectiveShiftId: number | null = null;

  if (input.paymentMethod === "CASH") {
    effectiveCashBucket = input.cashBucket ?? "TREASURY";
    if (effectiveCashBucket === "TREASURY") {
      const treasuryApproval = await authorizeExternalTreasuryDisbursement(tx, {
        actor: {
          userId: actor.userId,
          branchId: input.branchId,
          role: actor.role,
          isOwner: actor.isOwner === true,
        },
        makerUserIds: input.makerUserIds,
        branchIds: [input.branchId],
        operation: `${operationLabel} من الخزينة`,
      });
      await assertApprovedTreasuryOutAvailable(
        tx,
        {
          branchId: input.branchId,
          amount: toDbMoney(amountD),
          operation: operationLabel,
        },
        treasuryApproval,
      );
      effectiveShiftId = null;
    } else {
      if (input.shiftId == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذر الصرف النقدي من درج الوردية",
            why: "لم يتم تحديد وردية مفتوحة للصرف منها",
            doThis: "اختر الصرف من الخزينة المركزية أو افتح وردية نشطة وحددها",
          }),
        });
      }
      effectiveShiftId = Number(input.shiftId);
      await assertCashOutAvailable(tx, {
        branchId: input.branchId,
        cashBucket: "DRAWER",
        shiftId: effectiveShiftId,
        amount: toDbMoney(amountD),
        operation: `${operationLabel} من الدرج`,
      });
    }
  } else {
    effectiveCashBucket = null;
    effectiveShiftId = null;
    const ref = input.referenceNumber?.trim() || "";
    if (!ref) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "رقم المرجع المالي مطلوب للصرف غير النقدي",
          why: `وسيلة الدفع المختارة (${input.paymentMethod}) تتطلب رقم إشعار تحويل أو إيصال بطاقة/محفظة`,
          doThis: "أدخل رقم إشعار الحوالة أو العملية المصرفية لإثبات التسوية",
        }),
      });
    }
    assertNonPhysicalOutReceipt({
      classification: "NON_CASH_METHOD",
      paymentMethod: input.paymentMethod,
      cashBucket: null,
      approvalStatus: "APPROVED",
      operation: operationLabel,
    });
  }

  const voucherNumber = await nextVoucherNumber(tx, "PAYMENT", input.branchId);
  const voucherDate = toDateStr();
  const now = new Date();
  const descriptionText =
    input.notes?.trim() ||
    `${operationLabel} — المستفيد: ${beneficiaryName}`;

  const [receiptRes] = await tx.insert(receipts).values({
    branchId: input.branchId,
    shiftId: effectiveShiftId,
    cashBucket: effectiveCashBucket,
    direction: "OUT",
    amount: toDbMoney(amountD),
    paymentMethod: input.paymentMethod,
    referenceNumber:
      input.referenceNumber?.trim() ||
      (input.kind === "ZAKAT_ASSESSMENT"
        ? `ZAKAT-CERT-${input.zakatAssessmentId}`
        : `SADAQAH-RUN-${input.sadaqahRunId}`),
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    approvedBy: actor.userId,
    approvedAt: now,
    executedBy: actor.userId,
    executedAt: now,
    createdBy: actor.userId,
    voucherNumber,
    voucherDate: new Date(`${voucherDate}T00:00:00Z`),
    partyType: "OTHER",
    counterpartyName: beneficiaryName,
    description: descriptionText.slice(0, 500),
    internalNote:
      input.kind === "ZAKAT_ASSESSMENT"
        ? `CHARITY_DISBURSEMENT:ZAKAT:${input.zakatAssessmentId}`
        : `CHARITY_DISBURSEMENT:SADAQAH:${input.sadaqahRunId}`,
  });
  const receiptId = extractInsertId(receiptRes);

  const signature = computeSignature({
    id: receiptId,
    amount: toDbMoney(amountD),
    partyType: "OTHER",
    partyId: null,
    paymentMethod: input.paymentMethod,
    voucherDate,
    voucherNumber,
    createdBy: actor.userId,
    approvedBy: actor.userId,
    branchId: input.branchId,
  });
  await tx
    .update(receipts)
    .set({ signatureHash: signature })
    .where(eq(receipts.id, receiptId));

  const accountingEntryId =
    input.kind === "ZAKAT_ASSESSMENT"
      ? await postZakatSettlementEntryTx(tx, {
          branchId: input.branchId,
          receiptId,
          paymentMethod: input.paymentMethod,
          cashBucket: effectiveCashBucket,
          amount: amountD,
          dedupeSuffix: reqId,
          createdBy: actor.userId,
          entryDate: now,
          notes: `أداء زكاة معتمدة (#${input.zakatAssessmentId}) — سند ${voucherNumber} — ${beneficiaryName}`,
        })
      : await postSadaqahSettlementEntryTx(tx, {
          branchId: input.branchId,
          receiptId,
          paymentMethod: input.paymentMethod,
          cashBucket: effectiveCashBucket,
          amount: amountD,
          dedupeSuffix: reqId,
          createdBy: actor.userId,
          entryDate: now,
          notes: `صرف صدقة شهرية (#${input.sadaqahRunId}) — سند ${voucherNumber} — ${beneficiaryName}`,
        });

  const [disbRes] = await tx.insert(charityDisbursements).values({
    kind: input.kind,
    sadaqahRunId: input.kind === "SADAQAH_RUN" ? Number(input.sadaqahRunId) : null,
    zakatAssessmentId:
      input.kind === "ZAKAT_ASSESSMENT" ? Number(input.zakatAssessmentId) : null,
    branchId: input.branchId,
    beneficiaryId,
    beneficiaryNameSnapshot: beneficiaryName.slice(0, 200),
    amount: toDbMoney(amountD),
    paymentMethod: input.paymentMethod,
    cashBucket: effectiveCashBucket,
    referenceNumber: input.referenceNumber?.trim() || null,
    receiptId,
    accountingEntryId,
    clientRequestId: reqId,
    notes: input.notes?.trim() ? input.notes.trim().slice(0, 500) : null,
    executedBy: actor.userId,
    executedAt: now,
  });
  const disbursementId = extractInsertId(disbRes);

  return {
    disbursementId,
    receiptId,
    voucherNumber,
    accountingEntryId,
    amount: toDbMoney(amountD),
    beneficiaryName,
    replayed: false,
  };
}
