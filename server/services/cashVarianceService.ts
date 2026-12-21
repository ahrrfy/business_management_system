import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "../../shared/errors";
import { assertOperationAuthorityTx } from "./authorization/operationAuthority";
import { and, asc, desc, eq, gt, like, lt, or, sql } from "drizzle-orm";
import { digitalIntentSettlements } from "../../drizzle/digitalSettlementSchema";
import {
  accountingEntries,
  branches,
  cashCustodyCounts,
  cashDailyReconciliations,
  cashVarianceEvidenceDocuments,
  cashVarianceCaseEvents,
  cashVarianceCases,
  employeeAdvances,
  employees,
  receipts,
  shifts,
  users,
} from "../../drizzle/schema";
import type {
  CashVarianceEventType,
  CashVarianceReasonCode,
  CashVarianceSettlementMode,
  CashVarianceSourceType,
} from "../../shared/cashVariance";
import {
  CASH_VARIANCE_EVIDENCE_MAX_BYTES,
  CASH_VARIANCE_EVIDENCE_MIME_TYPES,
  CASH_VARIANCE_EVIDENCE_REFERENCE_MAX_LENGTH,
  CASH_VARIANCE_EVIDENCE_REFERENCE_MIN_LENGTH,
  isCashVarianceReasonAllowed,
  resolveCashVarianceCounterAccountRole,
} from "../../shared/cashVariance";
import type { Tx } from "../db";
import { extractInsertId } from "../lib/insertId";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  type AccountRole,
  type JournalLine,
  type PostingProfile,
  type PostingSourceComponents,
} from "./accounting/postingEngine";
import {
  assertApprovedTreasuryOutAvailable,
  assertCashOutAvailable,
  authorizeExternalTreasuryDisbursement,
  lockCashSourceForUpdate,
} from "./cash/cashAvailability";
import { buildDailyCashEvidenceTx } from "./cashDailyReconciliationService";
import { postEntry, type EntryType } from "./ledgerService";
import { money, toDbMoney } from "./money";
import { todayUtcDate } from "./businessDay";
import { logAuditTx, type AuditMetadata } from "./auditService";
import { withTx, type Actor } from "./tx";
import { assertApprover, resolveApprovalActor } from "./approval/ownerGate";
import {
  cashVarianceApprovalRetainsLegacy,
  cashVarianceApprovalTrigger,
} from "@shared/approvalTriggers";
import { autoDecideForActiveOwner } from "./approval/ownerAutoDecision";

export interface RegisterCashVarianceEvidenceInput {
  branchId: number;
  fileName: string;
  dataUrl: string;
  clientRequestId: string;
}

export interface ProposeCashVarianceInput {
  sourceType: CashVarianceSourceType;
  /** CUSTODY: receipts.id للوارد المعلّق؛ DAILY_TREASURY: cashDailyReconciliations.id. */
  sourceId: number;
  reasonCode: CashVarianceReasonCode;
  reason: string;
  evidenceDocumentId: number;
  evidenceReference: string;
  clientRequestId: string;
  /** نمط تسوية عجز العهدة: ذمّة موظف (افتراضي) أو خسارة معتمدة من المالك (للمفصول/المنقول). */
  settlementMode?: CashVarianceSettlementMode;
}

export interface DecideCashVarianceInput {
  caseId: number;
  expectedVersion: number;
  clientRequestId: string;
  note?: string | null;
}

export interface CashVariancePostingPlan {
  sourceType: CashVarianceSourceType;
  varianceType: "SHORTAGE" | "SURPLUS";
  direction: "IN" | "OUT";
  adjustmentAmount: string;
  counterAccountRole: "EMPLOYEE_ADVANCES" | "LOSSES" | "OTHER_LIABILITY";
  entryType: EntryType;
  postingProfile: Extract<
    PostingProfile,
    | "CASH_CUSTODY_SHORTAGE"
    | "CASH_CUSTODY_SHORTAGE_LOSS"
    | "CASH_CUSTODY_SURPLUS"
    | "CASH_DAILY_SHORTAGE"
    | "CASH_DAILY_SURPLUS"
  >;
  entryAmount: string;
  lines: JournalLine[];
  sourceComponents: PostingSourceComponents;
}

function hashRequest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function normalizeRequiredText(
  value: string,
  fieldLabel: string,
  minimum: number,
  maximum: number,
): string {
  const normalized = value.trim();
  if (normalized.length < minimum || normalized.length > maximum) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `${fieldLabel} مطلوب بطول من ${minimum} إلى ${maximum} محرفاً`,
    });
  }
  return normalized;
}

function assertBranchScope(actor: Actor, branchId: number): void {
  if (actor.role !== "admin" && Number(actor.branchId) !== Number(branchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "لا يمكنك إدارة فرق نقد لفرع آخر",
    });
  }
}

async function assertCashVarianceOperation(tx: Tx, actor: Actor, path: string): Promise<void> {
  await assertOperationAuthorityTx(tx, actor, path, ["admin", "manager", "accountant"].includes(actor.role ?? ""));
}

function addComponent(
  target: Partial<Record<AccountRole, string>>,
  role: AccountRole,
  amount: string,
): void {
  target[role] = amount;
}

/**
 * الخطة الوحيدة للقيد:
 * - عجز العهدة فقط ذمة على المسؤول المشتق من عقدها في EMPLOYEE_ADVANCES.
 * - عجز الخزينة اليومية المعتمد LOSSES لأنه لا يوجد سجل حيازة يثبت مسؤولاً بعينه.
 * - الزيادة OTHER_LIABILITY معلّقة، لا إيراد ولا ربح مخترع.
 * - عهدة CH/CD تصفّر CASH_IN_TRANSIT بالمبلغ المعلن كاملاً وتثبت الفعلي في الخزينة.
 */
export function buildCashVariancePostingPlan(input: {
  sourceType: CashVarianceSourceType;
  expectedAmount: string;
  actualAmount: string;
  settlementMode?: CashVarianceSettlementMode;
}): CashVariancePostingPlan {
  const expected = money(input.expectedAmount);
  const actual = money(input.actualAmount);
  if (!expected.isFinite() || !actual.isFinite() || expected.isNegative() || actual.isNegative()) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "مبالغ فرق النقد غير صالحة" });
  }
  const variance = actual.minus(expected);
  if (variance.abs().lte("0.005")) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "لا يوجد فرق نقد لتسويته" });
  }

  const shortage = variance.isNegative();
  const varianceType = shortage ? "SHORTAGE" : "SURPLUS";
  const settlementMode: CashVarianceSettlementMode = input.settlementMode ?? "EMPLOYEE_LIABILITY";
  const adjustmentAmount = variance.abs().toFixed(2);
  const counterAccountRole = resolveCashVarianceCounterAccountRole(
    input.sourceType,
    varianceType,
    settlementMode,
  );
  const lines: JournalLine[] = [];
  const roleDebits: Partial<Record<AccountRole, string>> = {};
  const roleCredits: Partial<Record<AccountRole, string>> = {};

  if (input.sourceType === "CUSTODY") {
    if (actual.isPositive()) {
      lines.push(debitLine("TREASURY_CASH", actual));
      addComponent(roleDebits, "TREASURY_CASH", actual.toFixed(2));
    } else {
      addComponent(roleDebits, "TREASURY_CASH", "0.00");
    }
    if (shortage) {
      if (settlementMode === "OWNER_APPROVED_LOSS") {
        lines.push(debitLine("LOSSES", variance.abs()));
        addComponent(roleDebits, "LOSSES", adjustmentAmount);
      } else {
        lines.push(debitLine("EMPLOYEE_ADVANCES", variance.abs()));
        addComponent(roleDebits, "EMPLOYEE_ADVANCES", adjustmentAmount);
      }
    } else {
      lines.push(creditLine("OTHER_LIABILITY", variance));
      addComponent(roleCredits, "OTHER_LIABILITY", adjustmentAmount);
    }
    lines.push(creditLine("CASH_IN_TRANSIT", expected));
    addComponent(roleCredits, "CASH_IN_TRANSIT", expected.toFixed(2));
    return {
      sourceType: input.sourceType,
      varianceType,
      direction: shortage ? "OUT" : "IN",
      adjustmentAmount,
      counterAccountRole,
      entryType: "CASH_TRANSFER_IN",
      postingProfile: shortage
        ? settlementMode === "OWNER_APPROVED_LOSS"
          ? "CASH_CUSTODY_SHORTAGE_LOSS"
          : "CASH_CUSTODY_SHORTAGE"
        : "CASH_CUSTODY_SURPLUS",
      entryAmount: actual.toFixed(2),
      lines,
      sourceComponents: { roleDebits, roleCredits },
    };
  }

  if (shortage) {
    lines.push(debitLine("LOSSES", variance.abs()));
    lines.push(creditLine("TREASURY_CASH", variance.abs()));
    addComponent(roleDebits, "LOSSES", adjustmentAmount);
    addComponent(roleCredits, "TREASURY_CASH", adjustmentAmount);
  } else {
    lines.push(debitLine("TREASURY_CASH", variance));
    lines.push(creditLine("OTHER_LIABILITY", variance));
    addComponent(roleDebits, "TREASURY_CASH", adjustmentAmount);
    addComponent(roleCredits, "OTHER_LIABILITY", adjustmentAmount);
  }
  return {
    sourceType: input.sourceType,
    varianceType,
    direction: shortage ? "OUT" : "IN",
    adjustmentAmount,
    counterAccountRole,
    entryType: "ADJUST",
    postingProfile: shortage ? "CASH_DAILY_SHORTAGE" : "CASH_DAILY_SURPLUS",
    entryAmount: adjustmentAmount,
    lines,
    sourceComponents: { roleDebits, roleCredits },
  };
}

/**
 * نوعُ الفرق كما **ستراه الخطّة** — الصيغةُ نفسها التي يستعملها
 * `buildCashVariancePostingPlan` (المعدود − المتوقَّع).
 *
 * ⚠️ لا يُشتقّ من عمود `variance`: ذاك منقولٌ من مستند العدّ/المطابقة عند الاقتراح، والخطّة
 * تطرح بنفسها. وتصنيفُ بوّابة الاعتماد يجب أن يتبع **الأثر الذي سيقع** لا لقطةً بجانبه،
 * وإلّا صُنِّف عجزٌ زيادةً فسقطت البوّابة عن نقدٍ يغادر الخزينة.
 */
function varianceKindOf(
  row: Pick<typeof cashVarianceCases.$inferSelect, "expectedAmount" | "actualAmount">,
): "SHORTAGE" | "SURPLUS" {
  return money(String(row.actualAmount)).minus(money(String(row.expectedAmount))).isNegative()
    ? "SHORTAGE"
    : "SURPLUS";
}

async function latestEventTx(tx: Tx, caseId: number, lock = false) {
  let query = tx
    .select()
    .from(cashVarianceCaseEvents)
    .where(eq(cashVarianceCaseEvents.caseId, caseId))
    .orderBy(desc(cashVarianceCaseEvents.version))
    .limit(1);
  if (lock) query = query.for("update") as typeof query;
  return (await query)[0] ?? null;
}

function eventStatus(eventType: CashVarianceEventType) {
  return eventType;
}

const EVIDENCE_MIME_SET = new Set<string>(CASH_VARIANCE_EVIDENCE_MIME_TYPES);

function parseEvidenceDataUrl(dataUrl: string) {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match || !EVIDENCE_MIME_SET.has(match[1])) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "نوع ملف دليل فرق النقد غير مسموح" });
  }
  const content = Buffer.from(match[2], "base64");
  if (
    content.length === 0 ||
    content.length > CASH_VARIANCE_EVIDENCE_MAX_BYTES ||
    content.toString("base64").replace(/=+$/, "") !== match[2].replace(/=+$/, "")
  ) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "ملف دليل فرق النقد فارغ أو تالف أو يتجاوز 5MB" });
  }
  return {
    content,
    contentType: match[1],
    evidenceType: match[1] === "application/pdf" ? "PDF" as const : "IMAGE" as const,
    contentHash: createHash("sha256").update(content).digest("hex"),
  };
}

async function lockEvidenceTx(
  tx: Tx,
  input: { id: number; branchId: number; ownerUserId: number; expectedHash?: string | null },
) {
  const row = (
    await tx.select().from(cashVarianceEvidenceDocuments)
      .where(eq(cashVarianceEvidenceDocuments.id, input.id)).for("update").limit(1)
  )[0];
  if (!row || Number(row.branchId) !== input.branchId || Number(row.createdByUserId) !== input.ownerUserId) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "دليل فرق النقد غير موجود أو لا يخص المنشئ والفرع" });
  }
  const content = Buffer.from(row.content);
  const actualHash = createHash("sha256").update(content).digest("hex");
  if (
    !EVIDENCE_MIME_SET.has(row.contentType) ||
    content.length === 0 ||
    content.length > CASH_VARIANCE_EVIDENCE_MAX_BYTES ||
    actualHash !== row.contentHash ||
    (input.expectedHash != null && actualHash !== input.expectedHash)
  ) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "سلامة دليل فرق النقد أو بصمته غير صالحة" });
  }
  return row;
}

export async function registerCashVarianceEvidence(
  input: RegisterCashVarianceEvidenceInput,
  actor: Actor,
  auditCtx: AuditMetadata = { userId: actor.userId, branchId: actor.branchId },
) {
  assertBranchScope(actor, input.branchId);
  const fileName = normalizeRequiredText(input.fileName, "اسم ملف الدليل", 1, 255);
  const parsed = parseEvidenceDataUrl(input.dataUrl);
  const requestHash = hashRequest({
    branchId: input.branchId,
    fileName,
    contentType: parsed.contentType,
    contentHash: parsed.contentHash,
    actorUserId: actor.userId,
  });
  return withTx(async (tx) => {
    await assertCashVarianceOperation(tx, actor, "treasury.cashVariance.registerEvidence");
    const replay = (
      await tx.select().from(cashVarianceEvidenceDocuments)
        .where(eq(cashVarianceEvidenceDocuments.registrationClientRequestId, input.clientRequestId))
        .limit(1)
    )[0];
    if (replay) {
      if (replay.registrationRequestHash !== requestHash) {
        throw new TRPCError({ code: "CONFLICT", message: "مفتاح تسجيل الدليل مستعمل لملف مختلف" });
      }
      await lockEvidenceTx(tx, {
        id: Number(replay.id), branchId: input.branchId, ownerUserId: actor.userId,
        expectedHash: parsed.contentHash,
      });
      return { evidenceDocumentId: Number(replay.id), contentHash: replay.contentHash, idempotent: true };
    }
    const inserted = await tx.insert(cashVarianceEvidenceDocuments).values({
      branchId: input.branchId,
      evidenceType: parsed.evidenceType,
      fileName,
      contentType: parsed.contentType,
      contentHash: parsed.contentHash,
      content: parsed.content,
      createdByUserId: actor.userId,
      registrationClientRequestId: input.clientRequestId,
      registrationRequestHash: requestHash,
    });
    const evidenceDocumentId = extractInsertId(inserted);
    await logAuditTx(tx, auditCtx, {
      action: "treasury.cash_variance.evidence.register",
      entityType: "cash_variance_evidence",
      entityId: evidenceDocumentId,
      branchId: input.branchId,
      newValue: { fileName, contentType: parsed.contentType, contentHash: parsed.contentHash, byteLength: parsed.content.length },
    });
    return { evidenceDocumentId, contentHash: parsed.contentHash, idempotent: false };
  });
}

function cashVarianceDecisionPolicy(
  row: Pick<
    typeof cashVarianceCases.$inferSelect,
    "proposedByUserId" | "countedByUserId" | "responsibleUserId" | "settlementMode"
  >,
  status: CashVarianceEventType,
  actor: Actor,
) {
  if (status !== "PROPOSED") {
    return { canDecide: false, canApprove: false, canReject: false, blockedReason: "حُسمت حالة فرق النقد بالفعل." } as const;
  }
  if (actor.isOwner) {
    return { canDecide: true, canApprove: true, canReject: true, blockedReason: null } as const;
  }
  if (Number(row.proposedByUserId) === actor.userId) {
    return { canDecide: false, canApprove: false, canReject: false, blockedReason: "لا يمكنك اعتماد تسوية اقترحتها أنت." } as const;
  }
  if (Number(row.countedByUserId) === actor.userId) {
    return { canDecide: false, canApprove: false, canReject: false, blockedReason: "لا يمكنك اعتماد فرق العد الذي نفذته أنت." } as const;
  }
  if (row.responsibleUserId != null && Number(row.responsibleUserId) === actor.userId) {
    return { canDecide: false, canApprove: false, canReject: false, blockedReason: "لا يمكنك اعتماد قضية فرق نقد أنت مسؤول عنها." } as const;
  }
  if (row.settlementMode === "OWNER_APPROVED_LOSS") {
    return {
      canDecide: false,
      canApprove: false,
      canReject: true,
      blockedReason: "اعتماد عجز العهدة كخسارة معتمدة محصور بالمالك فقط (يمكنك رفض المقترح فقط).",
    } as const;
  }
  return { canDecide: true, canApprove: true, canReject: true, blockedReason: null } as const;
}

async function loadIdempotentProposal(
  tx: Tx,
  input: ProposeCashVarianceInput,
  actor: Actor,
  requestHash: string,
) {
  const existing = (
    await tx
      .select()
      .from(cashVarianceCases)
      .where(eq(cashVarianceCases.proposalClientRequestId, input.clientRequestId))
      .limit(1)
  )[0];
  if (!existing) return null;
  assertBranchScope(actor, Number(existing.branchId));
  if (existing.proposalRequestHash !== requestHash) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "مفتاح محاولة الاقتراح مستعمل لحمولة مختلفة",
    });
  }
  if (existing.evidenceDocumentId == null || existing.evidenceContentHash == null) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "قضية فرق النقد لا تحمل دليلاً موثقاً" });
  }
  await lockEvidenceTx(tx, {
    id: Number(existing.evidenceDocumentId),
    branchId: Number(existing.branchId),
    ownerUserId: Number(existing.proposedByUserId),
    expectedHash: existing.evidenceContentHash,
  });
  const latest = await latestEventTx(tx, Number(existing.id));
  if (!latest) throw new TRPCError({ code: "CONFLICT", message: "سجل حالة فرق النقد ناقص" });
  return {
    caseId: Number(existing.id),
    status: eventStatus(latest.eventType),
    version: Number(latest.version),
    variance: String(existing.variance),
    idempotent: true,
  };
}

async function candidateBranchTx(
  tx: Tx,
  sourceType: CashVarianceSourceType,
  sourceId: number,
): Promise<number> {
  if (sourceType === "CUSTODY") {
    const row = (
      await tx
        .select({ branchId: receipts.branchId })
        .from(receipts)
        .where(eq(receipts.id, sourceId))
        .limit(1)
    )[0];
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "عهدة النقد غير موجودة" });
    if (row.branchId == null) throw new TRPCError({ code: "CONFLICT", message: "عهدة النقد بلا فرع" });
    return Number(row.branchId);
  }
  const row = (
    await tx
      .select({ branchId: cashDailyReconciliations.branchId })
      .from(cashDailyReconciliations)
      .where(eq(cashDailyReconciliations.id, sourceId))
      .limit(1)
  )[0];
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "مطابقة الخزينة غير موجودة" });
  return Number(row.branchId);
}

async function loadProposalSourceTx(
  tx: Tx,
  input: ProposeCashVarianceInput,
  branchId: number,
) {
  if (input.sourceType === "CUSTODY") {
    const receipt = (
      await tx
        .select()
        .from(receipts)
        .where(eq(receipts.id, input.sourceId))
        .for("update")
        .limit(1)
    )[0];
    const reference = receipt?.referenceNumber ?? "";
    if (
      !receipt ||
      receipt.status !== "PENDING" ||
      receipt.direction !== "IN" ||
      receipt.paymentMethod !== "CASH" ||
      receipt.cashBucket !== "TREASURY" ||
      receipt.approvalStatus !== "APPROVED" ||
      (!reference.startsWith("CH-") && !reference.startsWith("CD-"))
    ) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "المصدر ليس عهدة CH/CD ذات فرق مفتوح" });
    }
    if (Number(receipt.branchId) !== branchId) {
      throw new TRPCError({ code: "CONFLICT", message: "فرع عهدة النقد تغيّر" });
    }
    const count = (
      await tx
        .select()
        .from(cashCustodyCounts)
        .where(eq(cashCustodyCounts.treasuryReceiptId, input.sourceId))
        .orderBy(desc(cashCustodyCounts.id))
        .limit(1)
    )[0];
    if (!count || count.status !== "VARIANCE_OPEN") {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "لا يوجد عدّ عهدة بفرق مفتوح" });
    }
    const custodySources = await tx
      .select({
        id: receipts.id,
        amount: receipts.amount,
        shiftId: receipts.shiftId,
        createdBy: receipts.createdBy,
      })
      .from(receipts)
      .where(
        and(
          eq(receipts.branchId, branchId),
          eq(receipts.referenceNumber, reference),
          eq(receipts.direction, "OUT"),
          eq(receipts.paymentMethod, "CASH"),
          eq(receipts.cashBucket, "DRAWER"),
          eq(receipts.status, "COMPLETED"),
          eq(receipts.approvalStatus, "APPROVED"),
        ),
      )
      .for("update");
    const matchingSources = custodySources.filter((source) =>
      money(source.amount).eq(count.declaredAmount),
    );
    if (matchingSources.length !== 1) {
      throw new TRPCError({ code: "CONFLICT", message: "عقد تسليم العهدة غير مطابق أو غير فريد" });
    }
    const custodySource = matchingSources[0];
    let responsibleUserId = custodySource.createdBy == null
      ? null
      : Number(custodySource.createdBy);
    if (custodySource.shiftId != null) {
      const shift = (
        await tx
          .select({ userId: shifts.userId, branchId: shifts.branchId })
          .from(shifts)
          .where(eq(shifts.id, Number(custodySource.shiftId)))
          .limit(1)
      )[0];
      if (!shift || Number(shift.branchId) !== branchId) {
        throw new TRPCError({ code: "CONFLICT", message: "مالك وردية عقد العهدة غير صالح" });
      }
      responsibleUserId = Number(shift.userId);
    }
    if (responsibleUserId == null) {
      throw new TRPCError({ code: "CONFLICT", message: "عقد العهدة لا يحدد مسلّماً مسؤولاً" });
    }
    return {
      custodyReceiptId: Number(receipt.id),
      custodyCountId: Number(count.id),
      dailyReconciliationId: null,
      sourceVersion: 1,
      sourceReference: reference,
      sourceEvidenceHash: null,
      expectedAmount: toDbMoney(count.declaredAmount),
      actualAmount: toDbMoney(count.countedAmount),
      variance: toDbMoney(count.variance),
      countedByUserId: Number(count.countedByUserId),
      responsibleUserId,
    };
  }

  const daily = (
    await tx
      .select()
      .from(cashDailyReconciliations)
      .where(eq(cashDailyReconciliations.id, input.sourceId))
      .for("update")
      .limit(1)
  )[0];
  if (!daily || daily.status !== "VARIANCE_OPEN" || money(daily.variance).abs().lte("0.005")) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "مطابقة الخزينة لا تحمل فرقاً مفتوحاً" });
  }
  if (Number(daily.branchId) !== branchId) {
    throw new TRPCError({ code: "CONFLICT", message: "فرع مطابقة الخزينة تغيّر" });
  }
  return {
    custodyReceiptId: null,
    custodyCountId: null,
    dailyReconciliationId: Number(daily.id),
    sourceVersion: Number(daily.version),
    sourceReference: `DAILY:${daily.businessDate}`,
    sourceEvidenceHash: daily.evidenceHash,
    expectedAmount: toDbMoney(daily.expectedTreasuryCash),
    actualAmount: toDbMoney(daily.countedTreasuryCash),
    variance: toDbMoney(daily.variance),
    countedByUserId: Number(daily.countedByUserId),
    responsibleUserId: null,
  };
}

export async function proposeCashVarianceCase(
  input: ProposeCashVarianceInput,
  actor: Actor,
  auditCtx: AuditMetadata = { userId: actor.userId, branchId: actor.branchId },
) {
  if (!isCashVarianceReasonAllowed(input.sourceType, input.reasonCode)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "سبب فرق النقد غير صالح لنوع المصدر المحدد",
    });
  }
  const reason = normalizeRequiredText(input.reason, "سبب فرق النقد", 10, 500);
  const evidenceReference = normalizeRequiredText(
    input.evidenceReference,
    "دليل فرق النقد",
    CASH_VARIANCE_EVIDENCE_REFERENCE_MIN_LENGTH,
    CASH_VARIANCE_EVIDENCE_REFERENCE_MAX_LENGTH,
  );
  const settlementMode: CashVarianceSettlementMode =
    input.settlementMode ?? "EMPLOYEE_LIABILITY";
  const requestHash = hashRequest({
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    reasonCode: input.reasonCode,
    reason,
    evidenceReference,
    evidenceDocumentId: input.evidenceDocumentId,
    proposedByUserId: actor.userId,
    ...(settlementMode === "OWNER_APPROVED_LOSS" ? { settlementMode } : {}),
  });

  const result = await withTx(async (tx) => {
    await assertCashVarianceOperation(tx, actor, "treasury.cashVariance.propose");
    const replay = await loadIdempotentProposal(tx, input, actor, requestHash);
    if (replay) return replay;

    const branchId = await candidateBranchTx(tx, input.sourceType, input.sourceId);
    assertBranchScope(actor, branchId);
    // LOCK ORDER 1/3: company financial gate (withTx) -> treasury branch.
    await lockCashSourceForUpdate(tx, {
      branchId,
      cashBucket: "TREASURY",
      shiftId: null,
    });
    // LOCK ORDER 2/3: source document follows the branch lock.
    const source = await loadProposalSourceTx(tx, input, branchId);
    const evidence = await lockEvidenceTx(tx, {
      id: input.evidenceDocumentId,
      branchId,
      ownerUserId: actor.userId,
    });
    if (!money(source.actualAmount).minus(source.expectedAmount).eq(source.variance)) {
      throw new TRPCError({ code: "CONFLICT", message: "مبالغ فرق النقد غير متسقة" });
    }

    const isCustodyShortage =
      input.sourceType === "CUSTODY" && money(source.variance).isNegative();
    if (settlementMode === "OWNER_APPROVED_LOSS" && !isCustodyShortage) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "خيار «خسارة معتمدة من المالك» محصور بعجز العهد النقدية فقط",
          why: "لا يُستعمل هذا الخيار إلا عند عجز عهدة نقدية (CD/CH) لتفادي توقف إغلاق اليوم النقدي عند فصل أو نقل الموظف.",
          doThis: "اختر النمط الافتراضي لبقية حالات الفروقات النقدية.",
        }),
      });
    }
    const requiresResponsible =
      isCustodyShortage && settlementMode !== "OWNER_APPROVED_LOSS";
    const responsibleUserId = requiresResponsible ? source.responsibleUserId : null;
    if (
      requiresResponsible &&
      (responsibleUserId == null ||
        !Number.isInteger(Number(responsibleUserId)) ||
        Number(responsibleUserId) <= 0)
    ) {
      throw new TRPCError({ code: "CONFLICT", message: "عقد العهدة الناقصة لا يحدد موظفاً مسؤولاً صالحاً" });
    }
    const resolvedProposer = await resolveApprovalActor(tx, actor);
    if (
      !resolvedProposer.isOwner &&
      (Number(source.countedByUserId) === actor.userId ||
        (responsibleUserId != null && Number(responsibleUserId) === actor.userId) ||
        (settlementMode === "OWNER_APPROVED_LOSS" &&
          source.responsibleUserId != null &&
          Number(source.responsibleUserId) === actor.userId))
    ) {
      throw new TRPCError({ code: "FORBIDDEN", message: "منفذ العد أو الموظف المسؤول لا ينشئ قضية فرق النقد" });
    }
    let responsibleEmployee: typeof employees.$inferSelect | null = null;
    let responsible: {
      id: number;
      name: string | null;
      username: string | null;
      branchId: number | null;
      isActive: boolean | null;
    } | null = null;
    if (responsibleUserId != null) {
      responsibleEmployee = (
        await tx
          .select()
          .from(employees)
          .where(eq(employees.userId, Number(responsibleUserId)))
          .for("update")
          .limit(1)
      )[0] ?? null;
      if (
        !responsibleEmployee ||
        responsibleEmployee.isActive !== true ||
        responsibleEmployee.employmentStatus === "terminated" ||
        Number(responsibleEmployee.branchId) !== branchId
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "مسؤول عجز العهدة يجب أن يكون موظفاً فعالاً مرتبطاً بحساب في الفرع",
        });
      }
      responsible = (
        await tx
          .select({ id: users.id, name: users.name, username: users.username, branchId: users.branchId, isActive: users.isActive })
          .from(users)
          .where(eq(users.id, Number(responsibleUserId)))
          .limit(1)
      )[0] ?? null;
      if (!responsible || !responsible.isActive || Number(responsible.branchId) !== branchId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "مسؤول عجز العهدة غير موجود أو معطّل أو لا ينتمي إلى الفرع",
        });
      }
    }

    const existingSource = input.sourceType === "CUSTODY"
      ? (
          await tx
            .select({ id: cashVarianceCases.id })
            .from(cashVarianceCases)
            .where(eq(cashVarianceCases.activeCustodyCountId, source.custodyCountId!))
            .limit(1)
        )[0]
      : (
          await tx
            .select({ id: cashVarianceCases.id })
            .from(cashVarianceCases)
            .where(
              and(
                eq(cashVarianceCases.dailyReconciliationId, source.dailyReconciliationId!),
                eq(cashVarianceCases.sourceVersion, source.sourceVersion),
              ),
            )
            .limit(1)
        )[0];
    if (existingSource) {
      throw new TRPCError({ code: "CONFLICT", message: "يوجد اقتراح تسوية لهذا الفرق والإصدار بالفعل" });
    }

    const inserted = await tx.insert(cashVarianceCases).values({
      branchId,
      sourceType: input.sourceType,
      custodyReceiptId: source.custodyReceiptId,
      custodyCountId: source.custodyCountId,
      activeCustodyCountId:
        input.sourceType === "CUSTODY" ? source.custodyCountId : null,
      settlementMode,
      dailyReconciliationId: source.dailyReconciliationId,
      sourceVersion: source.sourceVersion,
      sourceReference: source.sourceReference,
      sourceEvidenceHash: source.sourceEvidenceHash,
      expectedAmount: source.expectedAmount,
      actualAmount: source.actualAmount,
      variance: source.variance,
      reasonCode: input.reasonCode,
      reason,
      evidenceReference,
      evidenceDocumentId: Number(evidence.id),
      evidenceContentHash: evidence.contentHash,
      responsibleUserId,
      responsibleEmployeeId: responsibleEmployee == null ? null : Number(responsibleEmployee.id),
      responsibleNameSnapshot:
        responsible == null
          ? null
          : responsible.name ?? responsible.username ?? `#${responsible.id}`,
      countedByUserId: source.countedByUserId,
      proposedByUserId: actor.userId,
      proposalClientRequestId: input.clientRequestId,
      proposalRequestHash: requestHash,
    });
    const caseId = extractInsertId(inserted);
    await tx.insert(cashVarianceCaseEvents).values({
      caseId,
      version: 1,
      eventType: "PROPOSED",
      clientRequestId: input.clientRequestId,
      requestHash,
      actorUserId: actor.userId,
    });
    await logAuditTx(tx, auditCtx, {
      action: "treasury.cash_variance.propose",
      entityType: "cash_variance_case",
      entityId: caseId,
      branchId,
      newValue: {
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        reasonCode: input.reasonCode,
        evidenceDocumentId: Number(evidence.id),
        evidenceContentHash: evidence.contentHash,
      },
    });
    return {
      caseId,
      status: "PROPOSED" as const,
      version: 1,
      variance: source.variance,
      idempotent: false,
    };
  });
  const approved = await autoDecideForActiveOwner(actor, {
    kind: "cash.variance.approve",
    id: result.caseId,
    expectedVersion: result.version,
  });
  return approved ? { ...result, status: "APPROVED" as const } : result;
}

async function assertCustodySourceStillOpenTx(tx: Tx, row: typeof cashVarianceCases.$inferSelect) {
  if (row.custodyReceiptId == null || row.custodyCountId == null) {
    throw new TRPCError({ code: "CONFLICT", message: "مرجع عهدة فرق النقد ناقص" });
  }
  const receipt = (
    await tx
      .select()
      .from(receipts)
      .where(eq(receipts.id, Number(row.custodyReceiptId)))
      .for("update")
      .limit(1)
  )[0];
  if (
    !receipt ||
    receipt.status !== "PENDING" ||
    receipt.direction !== "IN" ||
    receipt.paymentMethod !== "CASH" ||
    receipt.cashBucket !== "TREASURY" ||
    receipt.approvalStatus !== "APPROVED" ||
    receipt.referenceNumber !== row.sourceReference
  ) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "عهدة النقد لم تعد مفتوحة للتسوية" });
  }
  const latestCount = (
    await tx
      .select()
      .from(cashCustodyCounts)
      .where(eq(cashCustodyCounts.treasuryReceiptId, Number(row.custodyReceiptId)))
      .orderBy(desc(cashCustodyCounts.id))
      .limit(1)
  )[0];
  if (
    !latestCount ||
    Number(latestCount.id) !== Number(row.custodyCountId) ||
    latestCount.status !== "VARIANCE_OPEN" ||
    !money(latestCount.declaredAmount).eq(row.expectedAmount) ||
    !money(latestCount.countedAmount).eq(row.actualAmount) ||
    !money(latestCount.variance).eq(row.variance)
  ) {
    throw new TRPCError({ code: "CONFLICT", message: "تغيّر عدّ العهدة بعد اقتراح التسوية" });
  }

  const sourceRows = await tx
    .select({ id: receipts.id, amount: receipts.amount })
    .from(receipts)
    .where(
      and(
        eq(receipts.branchId, Number(row.branchId)),
        eq(receipts.referenceNumber, row.sourceReference),
        eq(receipts.direction, "OUT"),
        eq(receipts.paymentMethod, "CASH"),
        eq(receipts.cashBucket, "DRAWER"),
        eq(receipts.status, "COMPLETED"),
        eq(receipts.approvalStatus, "APPROVED"),
      ),
    )
    .for("update");
  const matching = sourceRows.filter((source) => money(source.amount).eq(row.expectedAmount));
  if (matching.length !== 1) {
    throw new TRPCError({ code: "CONFLICT", message: "سند خروج العهدة غير مطابق أو غير فريد" });
  }
  const stageEntries = await tx
    .select({ entryType: accountingEntries.entryType, amount: accountingEntries.amount })
    .from(accountingEntries)
    .where(eq(accountingEntries.receiptId, Number(matching[0].id)));
  if (
    stageEntries.filter(
      (entry) => entry.entryType === "CASH_TRANSFER_OUT" && money(entry.amount).eq(row.expectedAmount),
    ).length !== 1
  ) {
    throw new TRPCError({ code: "CONFLICT", message: "قيد CASH_IN_TRANSIT الأصلي مفقود أو متكرر" });
  }
  return receipt;
}

async function assertDailySourceStillOpenTx(tx: Tx, row: typeof cashVarianceCases.$inferSelect) {
  if (row.dailyReconciliationId == null) {
    throw new TRPCError({ code: "CONFLICT", message: "مرجع المطابقة اليومية ناقص" });
  }
  const daily = (
    await tx
      .select()
      .from(cashDailyReconciliations)
      .where(eq(cashDailyReconciliations.id, Number(row.dailyReconciliationId)))
      .for("update")
      .limit(1)
  )[0];
  if (
    !daily ||
    daily.status !== "VARIANCE_OPEN" ||
    Number(daily.version) !== Number(row.sourceVersion) ||
    !money(daily.expectedTreasuryCash).eq(row.expectedAmount) ||
    !money(daily.countedTreasuryCash).eq(row.actualAmount) ||
    !money(daily.variance).eq(row.variance) ||
    daily.evidenceHash !== row.sourceEvidenceHash
  ) {
    throw new TRPCError({ code: "CONFLICT", message: "تغيّرت المطابقة اليومية بعد اقتراح التسوية" });
  }
  const evidence = await buildDailyCashEvidenceTx(
    tx,
    Number(row.branchId),
    daily.businessDate,
  );
  if (
    evidence.evidenceHash !== daily.evidenceHash ||
    !money(evidence.expectedTreasuryCash).eq(row.expectedAmount)
  ) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "تغيّرت حركات الخزينة؛ أعد الجرد قبل التسوية" });
  }
  return daily;
}

async function lockDecisionSourceTx(tx: Tx, candidate: typeof cashVarianceCases.$inferSelect) {
  if (candidate.sourceType === "CUSTODY") {
    if (candidate.custodyReceiptId == null) {
      throw new TRPCError({ code: "CONFLICT", message: "مرجع عهدة فرق النقد ناقص" });
    }
    await tx
      .select({ id: receipts.id })
      .from(receipts)
      .where(eq(receipts.id, Number(candidate.custodyReceiptId)))
      .for("update")
      .limit(1);
  } else {
    if (candidate.dailyReconciliationId == null) {
      throw new TRPCError({ code: "CONFLICT", message: "مرجع المطابقة اليومية ناقص" });
    }
    await tx
      .select({ id: cashDailyReconciliations.id })
      .from(cashDailyReconciliations)
      .where(eq(cashDailyReconciliations.id, Number(candidate.dailyReconciliationId)))
      .for("update")
      .limit(1);
  }
}

async function insertVarianceReceiptTx(
  tx: Tx,
  values: typeof receipts.$inferInsert,
): Promise<number> {
  const inserted = await tx.insert(receipts).values(values);
  return extractInsertId(inserted);
}

export async function approveCashVarianceCase(
  input: DecideCashVarianceInput,
  actor: Actor,
  auditCtx: AuditMetadata = { userId: actor.userId, branchId: actor.branchId },
) {
  const note = input.note?.trim() || null;
  if (note && note.length > 500) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "ملاحظة الاعتماد طويلة" });
  }
  const requestHash = hashRequest({
    action: "APPROVE",
    caseId: input.caseId,
    expectedVersion: input.expectedVersion,
    note,
    actorUserId: actor.userId,
  });

  return withTx(async (tx) => {
    await assertCashVarianceOperation(tx, actor, "treasury.cashVariance.approve");
    const candidate = (
      await tx
        .select()
        .from(cashVarianceCases)
        .where(eq(cashVarianceCases.id, input.caseId))
        .limit(1)
    )[0];
    if (!candidate) throw new TRPCError({ code: "NOT_FOUND", message: "حالة فرق النقد غير موجودة" });
    assertBranchScope(actor, Number(candidate.branchId));

    // LOCK ORDER 1/6 and 2/6: financial gate is held by withTx, then treasury branch.
    await lockCashSourceForUpdate(tx, {
      branchId: Number(candidate.branchId),
      cashBucket: "TREASURY",
      shiftId: null,
    });
    // LOCK ORDER 3/6: source document before the case row.
    await lockDecisionSourceTx(tx, candidate);
    // LOCK ORDER 4/6: immutable case head serializes its append-only event stream.
    const row = (
      await tx
        .select()
        .from(cashVarianceCases)
        .where(eq(cashVarianceCases.id, input.caseId))
        .for("update")
        .limit(1)
    )[0];
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "حالة فرق النقد غير موجودة" });
    if (row.evidenceDocumentId == null || row.evidenceContentHash == null) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "لا يمكن اعتماد قضية بلا دليل موثق" });
    }
    await lockEvidenceTx(tx, {
      id: Number(row.evidenceDocumentId),
      branchId: Number(row.branchId),
      ownerUserId: Number(row.proposedByUserId),
      expectedHash: row.evidenceContentHash,
    });

    const replay = (
      await tx
        .select()
        .from(cashVarianceCaseEvents)
        .where(eq(cashVarianceCaseEvents.clientRequestId, input.clientRequestId))
        .limit(1)
    )[0];
    if (replay) {
      if (
        Number(replay.caseId) !== input.caseId ||
        replay.eventType !== "APPROVED" ||
        replay.requestHash !== requestHash
      ) {
        throw new TRPCError({ code: "CONFLICT", message: "مفتاح الاعتماد مستعمل لطلب مختلف" });
      }
      return {
        caseId: input.caseId,
        status: "APPROVED" as const,
        version: Number(replay.version),
        adjustmentReceiptId: Number(replay.adjustmentReceiptId),
        accountingEntryId: Number(replay.accountingEntryId),
        advanceId: replay.advanceId == null ? null : Number(replay.advanceId),
        idempotent: true,
      };
    }

    const latest = await latestEventTx(tx, input.caseId, true);
    if (!latest || latest.eventType !== "PROPOSED") {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "حالة فرق النقد محسومة بالفعل" });
    }
    if (Number(latest.version) !== input.expectedVersion) {
      throw new TRPCError({ code: "CONFLICT", message: "تغير إصدار حالة فرق النقد؛ حدّث الشاشة" });
    }
    // تصنيفُ الفعل يتبع **اتّجاه الإيصال الذي ستكتبه الخطّة** لا عمودَ `variance` المنقول من
    // المستند: `buildCashVariancePostingPlan` يشتقّ العجز من (المعدود − المتوقَّع) بنفسه،
    // فاشتقاقُه هنا بالصيغة ذاتها يمنع انحرافَ التصنيف عن الأثر إن اختلفت اللقطتان.
    const varianceKind = varianceKindOf(row);
    // **العجزُ خروجُ مال** — مُثبَتٌ أدناه في هذه الدالّة: `plan.direction === "OUT"` يستدعي
    // `assertCashOutAvailable` على خزينة الفرع ثمّ يُدرج إيصالاً `OUT/CASH/TREASURY` مكتملاً
    // ومعتمَداً؛ وهو نفسُ ما يُنقص النقد المتوقَّع. و**الزيادةُ** إيصالٌ `IN` وقيدٌ
    // Dr خزينة / Cr التزامٌ آخر — إنشاءٌ لا عكس ⇒ تصنيفُها `null`، **وضابطُها مُستبقًى**
    // بـ`retainLegacy` حتى يحسمه المالك (نظيرُ سند القبض العاديّ). التفصيل ودليلُه في
    // `shared/approvalTriggers.ts`. والفحوصُ الثلاثة تُنقل إلى `legacy` حرفياً.
    const approvedActor = await resolveApprovalActor(tx, actor);
    assertApprover({
      actor: approvedActor,
      trigger: cashVarianceApprovalTrigger(varianceKind, "APPROVE"),
      retainLegacy: cashVarianceApprovalRetainsLegacy(varianceKind, "APPROVE"),
      subject: `حالة فرق نقد #${input.caseId}`,
      legacy: () => {
        if (Number(row.proposedByUserId) === actor.userId) {
          throw new TRPCError({ code: "FORBIDDEN", message: "لا يجوز لمن اقترح التسوية اعتمادها" });
        }
        if (Number(row.countedByUserId) === actor.userId) {
          throw new TRPCError({ code: "FORBIDDEN", message: "لا يجوز لمن نفذ العد اعتماد فرق العد نفسه" });
        }

        if (row.responsibleUserId != null && Number(row.responsibleUserId) === actor.userId) {
          throw new TRPCError({ code: "FORBIDDEN", message: "لا يجوز للموظف المسؤول اعتماد قضية فرق النقد الخاصة به" });
        }
      },
    });

    const rowSettlementMode = (row.settlementMode ?? "EMPLOYEE_LIABILITY") as CashVarianceSettlementMode;
    if (rowSettlementMode === "OWNER_APPROVED_LOSS" && !approvedActor.isOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "اعتماد عجز العهدة كخسارة محصور بالمالك فقط",
          why: "تحويل عجز العهدة إلى مصروف خسائر بدلاً من ذمّة على الموظف يتطلب قرار المالك المباشر.",
          doThis: "أرسل القضية إلى المالك لاعتمادها أو ارفضها وأنشئ اقتراحاً على ذمّة الموظف الفعّال.",
        }),
      });
    }
    const requiresResponsible =
      row.sourceType === "CUSTODY" &&
      money(row.variance).isNegative() &&
      rowSettlementMode !== "OWNER_APPROVED_LOSS";
    if (requiresResponsible) {
      if (row.responsibleUserId == null || row.responsibleEmployeeId == null) {
        throw new TRPCError({ code: "CONFLICT", message: "عجز العهدة لا يحمل هوية مسؤول مكتملة" });
      }
      const responsible = (
        await tx
          .select({
            employeeId: employees.id,
            employeeUserId: employees.userId,
            employeeBranchId: employees.branchId,
            employeeIsActive: employees.isActive,
            employmentStatus: employees.employmentStatus,
            userId: users.id,
            userIsActive: users.isActive,
            userBranchId: users.branchId,
          })
          .from(employees)
          .innerJoin(users, eq(users.id, employees.userId))
          .where(eq(employees.id, Number(row.responsibleEmployeeId)))
          .for("update")
          .limit(1)
      )[0];
      if (
        !responsible ||
        Number(responsible.employeeUserId) !== Number(row.responsibleUserId) ||
        Number(responsible.userId) !== Number(row.responsibleUserId) ||
        responsible.employeeIsActive !== true ||
        responsible.userIsActive !== true ||
        responsible.employmentStatus === "terminated" ||
        Number(responsible.employeeBranchId) !== Number(row.branchId) ||
        Number(responsible.userBranchId) !== Number(row.branchId)
      ) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "هوية موظف عجز العهدة لم تعد صالحة" });
      }
    } else if (row.responsibleUserId != null || row.responsibleEmployeeId != null) {
      throw new TRPCError({ code: "CONFLICT", message: "لا يجوز إسناد فرق غير عجز العهدة إلى موظف" });
    }

    const sourceDocument = row.sourceType === "CUSTODY"
      ? await assertCustodySourceStillOpenTx(tx, row)
      : await assertDailySourceStillOpenTx(tx, row);
    const plan = buildCashVariancePostingPlan({
      sourceType: row.sourceType,
      expectedAmount: String(row.expectedAmount),
      actualAmount: String(row.actualAmount),
      settlementMode: rowSettlementMode,
    });
    const now = new Date();

    if (row.sourceType === "CUSTODY") {
      await tx
        .update(receipts)
        .set({ status: "COMPLETED", approvedBy: actor.userId, approvedAt: now })
        .where(
          and(
            eq(receipts.id, Number(row.custodyReceiptId)),
            eq(receipts.status, "PENDING"),
          ),
        );
    }

    // LOCK ORDER 5/6: materialized receipt rows are read only after branch/source/case locks.
    if (plan.direction === "OUT") {
      await assertCashOutAvailable(tx, {
        branchId: Number(row.branchId),
        cashBucket: "TREASURY",
        shiftId: null,
        amount: plan.adjustmentAmount,
        operation: "تسوية عجز نقد معتمدة",
      });
    }
    const adjustmentReceiptId = await insertVarianceReceiptTx(tx, {
      branchId: Number(row.branchId),
      direction: plan.direction,
      amount: plan.adjustmentAmount,
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      referenceNumber: `CV-${row.id}`,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: actor.userId,
      approvedAt: now,
      voucherDate: new Date(`${todayUtcDate()}T00:00:00.000Z`),
      createdAt: now,
      partyType: "OTHER",
      counterpartyName: row.responsibleNameSnapshot,
      description:
        `${plan.varianceType === "SHORTAGE" ? "تسوية عجز" : "تعليق زيادة"} ` +
        `لحالة فرق النقد #${row.id} — ${row.reason}`,
      internalNote: `المصدر ${row.sourceReference}؛ الدليل ${row.evidenceReference}`,
      createdBy: Number(row.proposedByUserId),
    });

    // LOCK ORDER 6/6: posting is last; any period/journal failure rolls back every prior write.
    const postingIntent = createPostingIntent(
      plan.postingProfile,
      plan.entryType,
      plan.lines,
      plan.sourceComponents,
    );
    await postEntry(tx, {
      entryType: plan.entryType,
      postingIntent,
      postingSourceComponents: plan.sourceComponents,
      branchId: Number(row.branchId),
      receiptId: adjustmentReceiptId,
      amount: money(plan.entryAmount),
      revenue: money(0),
      cost: money(0),
      profit: money(0),
      dedupeKey: `CASH_VARIANCE:${row.id}`,
      createdBy: actor.userId,
      notes: `${row.sourceReference}: ${
        plan.counterAccountRole === "EMPLOYEE_ADVANCES"
          ? "عجز عهدة محمل كذمة موظف"
          : plan.counterAccountRole === "LOSSES"
            ? row.sourceType === "CUSTODY"
              ? "عجز عهدة معتمد من المالك كمصروف خسائر"
              : "عجز خزينة يومي معتمد كمصروف خسائر"
            : "زيادة معلقة كالتزام"
      }`,
    });
    const accountingEntry = (
      await tx
        .select({ id: accountingEntries.id })
        .from(accountingEntries)
        .where(eq(accountingEntries.dedupeKey, `CASH_VARIANCE:${row.id}`))
        .limit(1)
    )[0];
    if (!accountingEntry) {
      throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "تعذر تثبيت قيد فرق النقد" });
    }

    let advanceId: number | null = null;
    if (plan.counterAccountRole === "EMPLOYEE_ADVANCES") {
      if (row.responsibleEmployeeId == null) {
        throw new TRPCError({ code: "CONFLICT", message: "قيد ذمة عجز العهدة بلا موظف مسؤول" });
      }
      const advanceInsert = await tx.insert(employeeAdvances).values({
        employeeId: Number(row.responsibleEmployeeId),
        branchId: Number(row.branchId),
        amount: plan.adjustmentAmount,
        remaining: plan.adjustmentAmount,
        monthlyDeduction: null,
        sourceType: "OTHER_DEDUCTION",
        payrollPeriod: null,
        status: "ACTIVE",
        receiptId: adjustmentReceiptId,
        note: `ذمة عجز نقد — قضية #${row.id} — ${row.sourceReference}`.slice(0, 255),
        createdBy: actor.userId,
        grantedAt: now,
      });
      advanceId = extractInsertId(advanceInsert);
    }

    if (row.sourceType === "DAILY_TREASURY") {
      const daily = sourceDocument as typeof cashDailyReconciliations.$inferSelect;
      if (daily.businessDate === todayUtcDate()) {
        const refreshed = await buildDailyCashEvidenceTx(
          tx,
          Number(row.branchId),
          daily.businessDate,
        );
        if (!money(refreshed.expectedTreasuryCash).eq(row.actualAmount)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "سند التسوية لم يوصل رصيد اليوم إلى النقد الفعلي",
          });
        }
      }
      if (daily.evidenceHash !== row.sourceEvidenceHash) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "بصمة دليل المطابقة التاريخية لا تطابق القضية",
        });
      }
      await tx
        .update(cashDailyReconciliations)
        .set({
          status: "RESOLVED_WITH_ADJUSTMENT",
          version: sql`${cashDailyReconciliations.version} + 1`,
        })
        .where(
          and(
            eq(cashDailyReconciliations.id, Number(row.dailyReconciliationId)),
            eq(cashDailyReconciliations.version, Number(row.sourceVersion)),
          ),
        );
    }

    const version = Number(latest.version) + 1;
    await tx.insert(cashVarianceCaseEvents).values({
      caseId: Number(row.id),
      version,
      eventType: "APPROVED",
      clientRequestId: input.clientRequestId,
      requestHash,
      actorUserId: actor.userId,
      note,
      counterAccountRole: plan.counterAccountRole,
      resolvedVariance: String(row.variance),
      adjustmentReceiptId,
      accountingEntryId: Number(accountingEntry.id),
      advanceId,
    });
    await logAuditTx(tx, auditCtx, {
      action: "treasury.cash_variance.approve",
      entityType: "cash_variance_case",
      entityId: Number(row.id),
      branchId: Number(row.branchId),
      newValue: { version, evidenceDocumentId: Number(row.evidenceDocumentId), evidenceContentHash: row.evidenceContentHash },
    });
    return {
      caseId: Number(row.id),
      status: "APPROVED" as const,
      version,
      adjustmentReceiptId,
      accountingEntryId: Number(accountingEntry.id),
      advanceId,
      idempotent: false,
    };
  });
}

export async function rejectCashVarianceCase(
  input: DecideCashVarianceInput & { reason: string },
  actor: Actor,
  auditCtx: AuditMetadata = { userId: actor.userId, branchId: actor.branchId },
) {
  const reason = normalizeRequiredText(input.reason, "سبب رفض التسوية", 10, 500);
  const requestHash = hashRequest({
    action: "REJECT",
    caseId: input.caseId,
    expectedVersion: input.expectedVersion,
    reason,
    actorUserId: actor.userId,
  });
  return withTx(async (tx) => {
    await assertCashVarianceOperation(tx, actor, "treasury.cashVariance.reject");
    const candidate = (
      await tx.select().from(cashVarianceCases).where(eq(cashVarianceCases.id, input.caseId)).limit(1)
    )[0];
    if (!candidate) throw new TRPCError({ code: "NOT_FOUND", message: "حالة فرق النقد غير موجودة" });
    assertBranchScope(actor, Number(candidate.branchId));
    await lockCashSourceForUpdate(tx, {
      branchId: Number(candidate.branchId),
      cashBucket: "TREASURY",
      shiftId: null,
    });
    await lockDecisionSourceTx(tx, candidate);
    const row = (await tx
      .select()
      .from(cashVarianceCases)
      .where(eq(cashVarianceCases.id, input.caseId))
      .for("update")
      .limit(1))[0];
    if (!row || row.evidenceDocumentId == null || row.evidenceContentHash == null) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "لا يمكن رفض قضية بلا دليل موثق" });
    }
    await lockEvidenceTx(tx, {
      id: Number(row.evidenceDocumentId),
      branchId: Number(row.branchId),
      ownerUserId: Number(row.proposedByUserId),
      expectedHash: row.evidenceContentHash,
    });
    const replay = (
      await tx.select().from(cashVarianceCaseEvents).where(eq(cashVarianceCaseEvents.clientRequestId, input.clientRequestId)).limit(1)
    )[0];
    if (replay) {
      if (replay.eventType !== "REJECTED" || replay.requestHash !== requestHash) {
        throw new TRPCError({ code: "CONFLICT", message: "مفتاح الرفض مستعمل لطلب مختلف" });
      }
      return { caseId: input.caseId, status: "REJECTED" as const, version: Number(replay.version), idempotent: true };
    }
    const latest = await latestEventTx(tx, input.caseId, true);
    if (!latest || latest.eventType !== "PROPOSED") {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "حالة فرق النقد محسومة بالفعل" });
    }
    if (Number(latest.version) !== input.expectedVersion) {
      throw new TRPCError({ code: "CONFLICT", message: "تغير إصدار حالة فرق النقد" });
    }
    // **الرفضُ حرّ**: لا إيصال ولا `postEntry` ولا مسَّ خزينة — حدثٌ `REJECTED` وأثرٌ تدقيقيّ
    // فقط. ⇒ `null` بالتصنيفين معاً (عجزاً كان أو زيادة)، فيتحرّر الجمود حين يكون المقترحُ
    // هو المالكَ نفسه. والفحصُ القائم يُنقل إلى `legacy` حرفياً بلا حرف.
    assertApprover({
      actor: await resolveApprovalActor(tx, actor),
      trigger: cashVarianceApprovalTrigger(varianceKindOf(row), "REJECT"),
      retainLegacy: cashVarianceApprovalRetainsLegacy(varianceKindOf(row), "REJECT"),
      subject: `رفض حالة فرق نقد #${input.caseId}`,
      legacy: () => {
        if (
          Number(candidate.proposedByUserId) === actor.userId ||
          Number(candidate.countedByUserId) === actor.userId ||
          Number(candidate.responsibleUserId) === actor.userId
        ) {
          throw new TRPCError({ code: "FORBIDDEN", message: "قرار فرق النقد يحتاج مراجعاً مستقلاً" });
        }
      },
    });
    if (
      row.sourceType === "DAILY_TREASURY" &&
      row.dailyReconciliationId != null
    ) {
      await tx
        .update(cashDailyReconciliations)
        .set({
          version: sql`${cashDailyReconciliations.version} + 1`,
        })
        .where(
          and(
            eq(cashDailyReconciliations.id, Number(row.dailyReconciliationId)),
            eq(cashDailyReconciliations.version, Number(row.sourceVersion)),
          ),
        );
    }
    const version = Number(latest.version) + 1;
    await tx.insert(cashVarianceCaseEvents).values({
      caseId: input.caseId,
      version,
      eventType: "REJECTED",
      clientRequestId: input.clientRequestId,
      requestHash,
      actorUserId: actor.userId,
      note: reason,
    });
    // فك قفل العدّ المستقل عند الرفض (T2 / 0448) حتى لا يتجمّد السحب النقدي للأبد
    if (row.sourceType === "CUSTODY" && row.activeCustodyCountId != null) {
      await tx
        .update(cashVarianceCases)
        .set({ activeCustodyCountId: null })
        .where(eq(cashVarianceCases.id, input.caseId));
    }
    await logAuditTx(tx, auditCtx, {
      action: "treasury.cash_variance.reject",
      entityType: "cash_variance_case",
      entityId: input.caseId,
      branchId: Number(row.branchId),
      newValue: { version, reason, evidenceDocumentId: Number(row.evidenceDocumentId), evidenceContentHash: row.evidenceContentHash },
    });
    return { caseId: input.caseId, status: "REJECTED" as const, version, idempotent: false };
  });
}

export async function listCashVarianceCases(
  input: {
    /** Internal pending-review projection; checks the actual decision operation instead of the list operation. */
    reviewOperation?: "treasury.cashVariance.approve" | "treasury.cashVariance.reject";
    branchId?: number;
    status?: CashVarianceEventType;
    limit?: number;
    cursor?: { createdAt: Date; id: number } | null;
  },
  actor: Actor,
) {
  return withTx(async (tx) => {
    await assertCashVarianceOperation(tx, actor, input.reviewOperation ?? "treasury.cashVariance.list");
    let branchId = input.branchId ?? actor.branchId;
    if ((branchId == null || Number(branchId) <= 0) && actor.role === "admin") {
      const [firstActiveBranch] = await tx
        .select({ id: branches.id })
        .from(branches)
        .where(eq(branches.isActive, true))
        .orderBy(asc(branches.id))
        .limit(1);
      if (!firstActiveBranch) {
        return { rows: [], hasMore: false, nextCursor: null, total: 0 };
      }
      branchId = Number(firstActiveBranch.id);
    }
    assertBranchScope(actor, branchId);
    const runner = tx;
    const latestVersions = runner
      .select({
        caseId: cashVarianceCaseEvents.caseId,
        version: sql<number>`MAX(${cashVarianceCaseEvents.version})`.as("latestVersion"),
      })
      .from(cashVarianceCaseEvents)
      .groupBy(cashVarianceCaseEvents.caseId)
      .as("cashVarianceLatestVersions");
    const baseWhere = and(
      eq(cashVarianceCases.branchId, branchId),
      input.reviewOperation ? eq(cashVarianceCaseEvents.eventType, "PROPOSED") : input.status ? eq(cashVarianceCaseEvents.eventType, input.status) : undefined,
    );
    const oldestFirst = !!input.reviewOperation || input.status === "PROPOSED";
    const cursorWhere = input.cursor == null
      ? undefined
      : oldestFirst
        ? or(
            gt(cashVarianceCases.createdAt, input.cursor.createdAt),
            and(
              eq(cashVarianceCases.createdAt, input.cursor.createdAt),
              gt(cashVarianceCases.id, input.cursor.id),
            ),
          )
        : or(
            lt(cashVarianceCases.createdAt, input.cursor.createdAt),
            and(
              eq(cashVarianceCases.createdAt, input.cursor.createdAt),
              lt(cashVarianceCases.id, input.cursor.id),
            ),
          );
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
    const total = Number((await runner
      .select({ count: sql<number>`COUNT(*)` })
      .from(cashVarianceCases)
      .innerJoin(latestVersions, eq(latestVersions.caseId, cashVarianceCases.id))
      .innerJoin(
        cashVarianceCaseEvents,
        and(
          eq(cashVarianceCaseEvents.caseId, cashVarianceCases.id),
          eq(cashVarianceCaseEvents.version, latestVersions.version),
        ),
      )
      .where(baseWhere))[0]?.count ?? 0);
    const pageRows = await runner
      .select({
        case: cashVarianceCases,
        latestEvent: cashVarianceCaseEvents,
        evidenceFileName: cashVarianceEvidenceDocuments.fileName,
        evidenceMimeType: cashVarianceEvidenceDocuments.contentType,
        evidenceSha256: cashVarianceEvidenceDocuments.contentHash,
        evidenceByteLength: sql<number | null>`OCTET_LENGTH(${cashVarianceEvidenceDocuments.content})`,
      })
      .from(cashVarianceCases)
      .innerJoin(latestVersions, eq(latestVersions.caseId, cashVarianceCases.id))
      .innerJoin(
        cashVarianceCaseEvents,
        and(
          eq(cashVarianceCaseEvents.caseId, cashVarianceCases.id),
          eq(cashVarianceCaseEvents.version, latestVersions.version),
        ),
      )
      .leftJoin(
        cashVarianceEvidenceDocuments,
        eq(cashVarianceEvidenceDocuments.id, cashVarianceCases.evidenceDocumentId),
      )
      .where(and(baseWhere, cursorWhere))
      .orderBy(
        oldestFirst ? asc(cashVarianceCases.createdAt) : desc(cashVarianceCases.createdAt),
        oldestFirst ? asc(cashVarianceCases.id) : desc(cashVarianceCases.id),
      )
      .limit(limit + 1);
    const hasMore = pageRows.length > limit;
    const page = hasMore ? pageRows.slice(0, limit) : pageRows;
    const rows = page.map(({ case: row, latestEvent, evidenceFileName, evidenceMimeType, evidenceSha256, evidenceByteLength }) => ({
      ...row,
      status: latestEvent.eventType,
      version: Number(latestEvent.version),
      latestEvent,
      evidenceDocument:
        evidenceFileName && evidenceMimeType && evidenceSha256
          ? {
              id: Number(row.evidenceDocumentId),
              fileName: evidenceFileName,
              mimeType: evidenceMimeType,
              byteLength: Number(evidenceByteLength ?? 0),
              sha256: evidenceSha256,
            }
          : null,
    }));
    const last = page.at(-1)?.case;
    return {
      rows,
      hasMore,
      nextCursor: hasMore && last
        ? { createdAt: last.createdAt, id: Number(last.id) }
        : null,
      total,
    };
  }, { gate: "NONE" });
}

export async function getCashVarianceCase(
  caseId: number,
  actor: Actor,
  options?: { includeEvidenceContent?: boolean },
) {
  return withTx(async (tx) => {
    await assertCashVarianceOperation(tx, actor, "treasury.cashVariance.get");
    const row = (
      await tx
        .select()
        .from(cashVarianceCases)
        .where(eq(cashVarianceCases.id, caseId))
        .limit(1)
    )[0];
    if (!row) {
      throw new TRPCError({ code: "NOT_FOUND", message: "حالة فرق النقد غير موجودة" });
    }
    assertBranchScope(actor, Number(row.branchId));
    const events = await tx
      .select()
      .from(cashVarianceCaseEvents)
      .where(eq(cashVarianceCaseEvents.caseId, caseId))
      .orderBy(desc(cashVarianceCaseEvents.version));
    const latest = events[0];
    if (!latest) {
      throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "سجل حالة فرق النقد غير مكتمل" });
    }
    const evMeta = (
      await tx
        .select({
          id: cashVarianceEvidenceDocuments.id,
          fileName: cashVarianceEvidenceDocuments.fileName,
          mimeType: cashVarianceEvidenceDocuments.contentType,
          sha256: cashVarianceEvidenceDocuments.contentHash,
          byteLength: sql<number>`OCTET_LENGTH(${cashVarianceEvidenceDocuments.content})`,
          ...(options?.includeEvidenceContent ? { content: cashVarianceEvidenceDocuments.content } : {}),
        })
        .from(cashVarianceEvidenceDocuments)
        .where(eq(cashVarianceEvidenceDocuments.id, Number(row.evidenceDocumentId)))
        .limit(1)
    )[0];
    const rawBuf = options?.includeEvidenceContent && evMeta && "content" in evMeta && evMeta.content != null
      ? Buffer.from(evMeta.content as Buffer)
      : null;
    const origSurplus = money(row.variance ?? 0).gt(0) ? money(row.variance) : money(0);
    let settledSurplus = money(0);
    if (origSurplus.gt(0) && latest.eventType === "APPROVED") {
      const priorSettles = await tx
        .select({ amount: accountingEntries.amount })
        .from(accountingEntries)
        .where(
          like(
            accountingEntries.dedupeKey,
            `VARIANCE_SURPLUS_SETTLE:CASE:${caseId}:%`,
          ),
        );
      for (const s of priorSettles) {
        settledSurplus = settledSurplus.plus(money(s.amount ?? 0));
      }
    }
    const remainingSurplus = origSurplus.minus(settledSurplus).gt(0)
      ? origSurplus.minus(settledSurplus).toDecimalPlaces(2)
      : money(0);
    return {
      ...row,
      status: latest.eventType,
      version: Number(latest.version),
      latestEvent: latest,
      events,
      settledSurplus: toDbMoney(settledSurplus.toDecimalPlaces(2)),
      remainingSurplus: toDbMoney(remainingSurplus),
      evidenceDocument: evMeta
        ? {
            id: Number(evMeta.id),
            fileName: evMeta.fileName,
            mimeType: evMeta.mimeType,
            byteLength: Number(evMeta.byteLength ?? 0),
            sha256: evMeta.sha256,
            dataUrl: rawBuf ? `data:${evMeta.mimeType};base64,${rawBuf.toString("base64")}` : null,
          }
        : null,
      decisionPolicy: cashVarianceDecisionPolicy(row, latest.eventType, actor),
    };
  }, { gate: "NONE" });
}

export async function listCashVarianceResponsibleUsers(branchId: number, actor: Actor) {
  return withTx(async (tx) => {
    await assertCashVarianceOperation(tx, actor, "treasury.cashVariance.responsibleUsers");
    assertBranchScope(actor, branchId);
    return tx
      .select({
        id: users.id,
        employeeId: employees.id,
        name: users.name,
        username: users.username,
        role: users.role,
      })
      .from(employees)
      .innerJoin(users, eq(users.id, employees.userId))
      .where(
        and(
          eq(employees.branchId, branchId),
          eq(employees.isActive, true),
          eq(employees.employmentStatus, "active"),
          eq(users.branchId, branchId),
          eq(users.isActive, true),
        ),
      )
      .orderBy(users.name, users.id)
      .limit(500);
  }, { gate: "NONE" });
}

export type VarianceSurplusSettlementAction =
  | "REFUND_TO_CLAIMANT"
  | "RECLASSIFY_TO_REVENUE";

export interface SettleCashVarianceSurplusInput {
  sourceKind: "CASE" | "SHIFT";
  sourceId: number;
  action: VarianceSurplusSettlementAction;
  amount?: string | null;
  claimantName?: string | null;
  reason: string;
  clientRequestId: string;
}

export async function settleCashVarianceSurplus(
  input: SettleCashVarianceSurplusInput,
  actor: Actor,
  auditCtx: AuditMetadata = { userId: actor.userId, branchId: actor.branchId },
) {
  if (!Number.isInteger(input.sourceId) || input.sourceId <= 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "معرّف مصدر فائض النقد غير صالح",
        why: `القيمة الممررة (${String(input.sourceId)}) ليست معرّفاً رقمياً موجباً`,
        doThis: "اختر قضية فرق نقد أو وردية مغلقة صحيحة من قائمة الفروقات ثم أعد المحاولة",
      }),
    });
  }
  const reason = normalizeRequiredText(
    input.reason,
    "سبب تسوية فائض النقد",
    10,
    500,
  );
  const clientRequestId = normalizeRequiredText(
    input.clientRequestId,
    "معرّف طلب تسوية الفائض",
    3,
    128,
  );
  const claimantName =
    input.action === "REFUND_TO_CLAIMANT"
      ? normalizeRequiredText(
          input.claimantName ?? "",
          "اسم المطالب بفائض النقد",
          2,
          120,
        )
      : input.claimantName?.trim() || null;
  const settleDedupeKey = `VARIANCE_SURPLUS_SETTLE:${input.sourceKind}:${input.sourceId}:${clientRequestId}`;
  const revenueDedupeKey = `VARIANCE_SURPLUS_REVENUE:${input.sourceKind}:${input.sourceId}:${clientRequestId}`;

  return withTx(async (tx) => {
    let branchId = 0;
    let sourceLabel = "";
    if (input.sourceKind === "CASE") {
      const [candidate] = await tx
        .select({
          id: cashVarianceCases.id,
          branchId: cashVarianceCases.branchId,
          sourceReference: cashVarianceCases.sourceReference,
        })
        .from(cashVarianceCases)
        .where(eq(cashVarianceCases.id, input.sourceId))
        .limit(1);
      if (!candidate) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "حالة فرق النقد غير موجودة",
            why: `لم يُعثر على قضية فرق نقد بالمعرّف #${input.sourceId}`,
            doThis: "حدّث قائمة فروقات الخزينة وتحقق من رقم القضية قبل تنفيذ التسوية",
          }),
        });
      }
      branchId = Number(candidate.branchId);
      sourceLabel = `قضية فرق نقد #${candidate.id} (${candidate.sourceReference})`;
    } else {
      const [candidate] = await tx
        .select({
          id: shifts.id,
          branchId: shifts.branchId,
        })
        .from(shifts)
        .where(eq(shifts.id, input.sourceId))
        .limit(1);
      if (!candidate) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "الوردية غير موجودة",
            why: `لم يُعثر على وردية بالمعرّف #${input.sourceId}`,
            doThis: "تحقق من رقم الوردية المغلقة في سجل الورديات ثم أعد المحاولة",
          }),
        });
      }
      branchId = Number(candidate.branchId);
      sourceLabel = `فائض وردية #${candidate.id}`;
    }

    assertBranchScope(actor, branchId);

    // اعتماد المالك النشط الإلزامي وقفل خزينة الفرع أولاً (احترام ترتيب الأقفال المركزي).
    const treasuryApproval = await authorizeExternalTreasuryDisbursement(tx, {
      branchIds: [branchId],
      makerUserIds: [],
      actor,
      operation:
        input.action === "REFUND_TO_CLAIMANT"
          ? "رد فائض نقد معلق لصاحبه المطالب"
          : "ترحيل فائض نقد غير مطالب به إلى إيرادات أخرى",
    });

    // فحص الإعادة بنفس clientRequestId قبل أي قيد جديد.
    const [existingSettle] = await tx
      .select()
      .from(accountingEntries)
      .where(eq(accountingEntries.dedupeKey, settleDedupeKey))
      .limit(1);
    if (existingSettle) {
      const [existingRevenue] =
        input.action === "RECLASSIFY_TO_REVENUE"
          ? await tx
              .select()
              .from(accountingEntries)
              .where(eq(accountingEntries.dedupeKey, revenueDedupeKey))
              .limit(1)
          : [undefined];
      if (
        (input.action === "RECLASSIFY_TO_REVENUE" && !existingRevenue) ||
        (input.amount != null &&
          !money(existingSettle.amount).eq(money(input.amount)))
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "معرّف طلب تسوية الفائض مستعمل لعملية مختلفة",
            why: "وصل طلب بمعرّف عملية مسجل سابقاً ولكن بنوع إجراء أو مبلغ مغاير",
            doThis: "أعد فتح نافذة التسوية لتوليد طلب جديد وتحقق من سجل القيود قبل الإرسال",
          }),
        });
      }
      return {
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
        action: input.action,
        settledAmount: toDbMoney(money(existingSettle.amount)),
        remainingSurplus: "0.00",
        outReceiptId:
          existingSettle.receiptId != null
            ? Number(existingSettle.receiptId)
            : null,
        inReceiptId:
          existingRevenue?.receiptId != null
            ? Number(existingRevenue.receiptId)
            : null,
        settlementEntryId: Number(existingSettle.id),
        revenueEntryId:
          existingRevenue?.id != null ? Number(existingRevenue.id) : null,
        idempotent: true,
      };
    }

    let originalSurplus = money(0);
    let varianceReceiptId: number | null = null;

    if (input.sourceKind === "CASE") {
      const [lockedCase] = await tx
        .select()
        .from(cashVarianceCases)
        .where(eq(cashVarianceCases.id, input.sourceId))
        .for("update")
        .limit(1);
      const latest = await latestEventTx(tx, input.sourceId, true);
      if (
        !lockedCase ||
        !latest ||
        latest.eventType !== "APPROVED" ||
        latest.counterAccountRole !== "OTHER_LIABILITY"
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يوجد فائض نقد معتمد كالتزام في هذه القضية لتسويته",
            why: `القضية #${input.sourceId} إما غير معتمدة بعد أو لم تُرحَّل إلى حساب الأمانات المعلقة`,
            doThis: "اعتمد قضية الفائض أولاً كالتزام معلق قبل رد الفائض أو ترحيله للإيرادات",
          }),
        });
      }
      originalSurplus = money(
        String(latest.resolvedVariance ?? lockedCase.variance ?? 0),
      );
      varianceReceiptId =
        latest.adjustmentReceiptId != null
          ? Number(latest.adjustmentReceiptId)
          : null;
    } else {
      const [lockedShift] = await tx
        .select()
        .from(shifts)
        .where(eq(shifts.id, input.sourceId))
        .for("update")
        .limit(1);
      if (!lockedShift || lockedShift.status !== "CLOSED") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن تسوية فائض وردية قبل إغلاقها وتسليم نقدها للخزينة",
            why: `الوردية #${input.sourceId} ما تزال مفتوحة ولم يُحسم جرد درجها بعد`,
            doThis: "أغلق الوردية واستلم نقدها في الخزينة أولاً ثم نفّذ تسوية الفائض",
          }),
        });
      }
      const surplusEntries = await tx
        .select()
        .from(accountingEntries)
        .where(
          or(
            and(
              eq(accountingEntries.entryType, "PAYMENT_IN"),
              or(
                eq(
                  accountingEntries.dedupeKey,
                  `SHIFT_VARIANCE_SURPLUS:${input.sourceId}`,
                ),
                like(
                  accountingEntries.dedupeKey,
                  `SHIFT_RECOUNT_SV_NEW:${input.sourceId}:%`,
                ),
              ),
            ),
            and(
              eq(accountingEntries.entryType, "PAYMENT_OUT"),
              like(
                accountingEntries.dedupeKey,
                `SHIFT_RECOUNT_SV_REV:${input.sourceId}:%`,
              ),
            ),
          ),
        )
        .for("update");
      let netSurplus = money(0);
      let latestPositiveReceiptId: number | null = null;
      for (const row of surplusEntries) {
        const amt = money(row.amount);
        if (row.entryType === "PAYMENT_IN") {
          netSurplus = netSurplus.plus(amt);
          if (amt.gt(0) && row.receiptId != null) {
            latestPositiveReceiptId = Number(row.receiptId);
          }
        } else {
          netSurplus = netSurplus.minus(amt);
        }
      }
      if (!netSurplus.gt(0)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يوجد فائض أمانات مسجل لهذه الوردية",
            why: `صافي قيود الفائض النشطة للوردية #${input.sourceId} (${toDbMoney(netSurplus)}) ليس موجباً أو أُلغي بإعادة العدّ`,
            doThis: "راجع تقرير إغلاق الوردية للتحقق من وجود فائض نقدي فعلي قائم",
          }),
        });
      }
      originalSurplus = netSurplus;
      varianceReceiptId = latestPositiveReceiptId;
    }

    if (!originalSurplus.gt(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "قيمة فائض النقد غير صالحة للتسوية",
          why: `إجمالي الفائض المسجل (${toDbMoney(originalSurplus)}) ليس موجباً`,
          doThis: "تأكد من اختيار سجل فائض نقدي موجب لا حالة عجز",
        }),
      });
    }

    let digitalRecovered = money(0);
    if (varianceReceiptId != null) {
      await tx
        .select({ id: receipts.id })
        .from(receipts)
        .where(eq(receipts.id, varianceReceiptId))
        .for("update")
        .limit(1);
      const digitalRows = await tx
        .select({
          status: digitalIntentSettlements.status,
          capturedAmount: digitalIntentSettlements.capturedAmount,
        })
        .from(digitalIntentSettlements)
        .where(eq(digitalIntentSettlements.collectionReceiptId, varianceReceiptId))
        .for("update");
      for (const d of digitalRows) {
        const captured = money(d.capturedAmount ?? 0);
        const reserved =
          d.status === "REQUESTED" || originalSurplus.gt(captured)
            ? originalSurplus
            : captured;
        digitalRecovered = digitalRecovered.add(reserved);
      }
    }

    const priorSettlements = await tx
      .select({ amount: accountingEntries.amount })
      .from(accountingEntries)
      .where(
        like(
          accountingEntries.dedupeKey,
          `VARIANCE_SURPLUS_SETTLE:${input.sourceKind}:${input.sourceId}:%`,
        ),
      )
      .for("update");
    let previouslySettled = money(0);
    for (const s of priorSettlements) {
      previouslySettled = previouslySettled.add(money(s.amount ?? 0));
    }

    const remainingSurplus = originalSurplus
      .sub(digitalRecovered)
      .sub(previouslySettled);
    if (!remainingSurplus.gt(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تمت تسوية كامل فائض النقد المعلق مسبقاً",
          why: `الفائض الأصلي (${toDbMoney(originalSurplus)}) استُنفد بالكامل بالتسويات السابقة`,
          doThis: "راجع دفتر القيود للتحقق من إيصال رد الفائض أو قيد ترحيله للإيرادات",
        }),
      });
    }

    const settleAmount =
      input.amount != null && String(input.amount).trim() !== ""
        ? money(input.amount)
        : remainingSurplus;
    if (!settleAmount.isFinite() || !settleAmount.gt(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مبلغ تسوية الفائض يجب أن يكون موجباً",
          why: `المبلغ المدخل (${String(input.amount)}) صفر أو سالب أو غير رقمي`,
          doThis: "أدخل مبلغاً موجباً لا يتجاوز الفائض المتبقي أو اتركه فارغاً لتسوية المتبقي كاملاً",
        }),
      });
    }
    if (settleAmount.gt(remainingSurplus)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "مبلغ التسوية يتجاوز الفائض المتبقي غير المسوّى",
          why: `المبلغ المطلوب (${toDbMoney(settleAmount)}) أكبر من الرصيد المعلق المتاح (${toDbMoney(remainingSurplus)})`,
          doThis: `خفّض مبلغ التسوية ليكون بحد أقصى ${toDbMoney(remainingSurplus)} د.ع`,
        }),
      });
    }

    const now = new Date();
    const voucherDay = new Date(`${todayUtcDate()}T00:00:00.000Z`);
    const refTag = `${input.sourceKind === "CASE" ? "C" : "S"}${input.sourceId}-${createHash("sha256").update(clientRequestId).digest("hex").slice(0, 8).toUpperCase()}`;

    let inReceiptId: number | null = null;
    let revenueEntryId: number | null = null;

    if (input.action === "REFUND_TO_CLAIMANT") {
      await assertApprovedTreasuryOutAvailable(
        tx,
        {
          branchId,
          amount: toDbMoney(settleAmount),
          operation: "رد فائض نقد معلق لصاحبه المطالب",
        },
        treasuryApproval,
      );
    } else {
      // ترحيل الفائض غير المطالب به لإيرادات أخرى عبر ساق قبض خزينة متوازنة مع ساق تصفية الالتزام
      // ليبقى رصيد الخزينة المادي ثابتاً تماماً ويُصفَّر التزام OTHER_LIABILITY لصالح OTHER_REVENUE.
      inReceiptId = await insertVarianceReceiptTx(tx, {
        branchId,
        shiftId: null,
        direction: "IN",
        amount: toDbMoney(settleAmount),
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
        referenceNumber: `VSS-IN-${refTag}`,
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        approvedBy: treasuryApproval.approverId,
        approvedAt: now,
        voucherDate: voucherDay,
        createdAt: now,
        partyType: "OTHER",
        counterpartyName: null,
        description: `ترحيل فائض نقد غير مطالب به لإيرادات أخرى (${sourceLabel}) — ${reason}`,
        internalNote: `تسوية فائض ${input.sourceKind}#${input.sourceId}`,
        createdBy: actor.userId,
      });
      const revComponents: PostingSourceComponents = {
        roleDebits: { TREASURY_CASH: toDbMoney(settleAmount) },
        roleCredits: { OTHER_REVENUE: toDbMoney(settleAmount) },
      };
      revenueEntryId = await postEntry(tx, {
        entryType: "PAYMENT_IN",
        postingIntent: createPostingIntent(
          "PAYMENT_IN_OTHER",
          "PAYMENT_IN",
          [
            debitLine("TREASURY_CASH", settleAmount),
            creditLine("OTHER_REVENUE", settleAmount),
          ],
          revComponents,
        ),
        postingSourceComponents: revComponents,
        branchId,
        receiptId: inReceiptId,
        amount: settleAmount,
        revenue: settleAmount,
        cost: money(0),
        profit: settleAmount,
        paymentMethod: "CASH",
        dedupeKey: revenueDedupeKey,
        createdBy: actor.userId,
        notes: `إثبات إيرادات أخرى من فائض نقد غير مطالب به (${sourceLabel}): ${reason}`,
      });
    }

    const outReceiptId = await insertVarianceReceiptTx(tx, {
      branchId,
      shiftId: null,
      direction: "OUT",
      amount: toDbMoney(settleAmount),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      referenceNumber:
        input.action === "REFUND_TO_CLAIMANT"
          ? `VSS-REF-${refTag}`
          : `VSS-OUT-${refTag}`,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: treasuryApproval.approverId,
      approvedAt: now,
      voucherDate: voucherDay,
      createdAt: now,
      partyType: "OTHER",
      counterpartyName: claimantName,
      description:
        input.action === "REFUND_TO_CLAIMANT"
          ? `رد فائض نقد معلق للمطالب (${claimantName}) — ${sourceLabel} — ${reason}`
          : `تصفية التزام فائض نقد غير مطالب به مقابل إيرادات أخرى (${sourceLabel}) — ${reason}`,
      internalNote: `تسوية فائض ${input.sourceKind}#${input.sourceId}`,
      createdBy: actor.userId,
    });
    const settleComponents: PostingSourceComponents = {
      roleDebits: { OTHER_LIABILITY: toDbMoney(settleAmount) },
      roleCredits: { TREASURY_CASH: toDbMoney(settleAmount) },
    };
    const settlementEntryId = await postEntry(tx, {
      entryType: "PAYMENT_OUT",
      postingIntent: createPostingIntent(
        "PAYMENT_OUT_OTHER",
        "PAYMENT_OUT",
        [
          debitLine("OTHER_LIABILITY", settleAmount),
          creditLine("TREASURY_CASH", settleAmount),
        ],
        settleComponents,
      ),
      postingSourceComponents: settleComponents,
      branchId,
      receiptId: outReceiptId,
      amount: settleAmount,
      revenue: money(0),
      cost: money(0),
      profit: money(0),
      paymentMethod: "CASH",
      dedupeKey: settleDedupeKey,
      createdBy: actor.userId,
      notes:
        input.action === "REFUND_TO_CLAIMANT"
          ? `رد فائض نقد معلق للمطالب ${claimantName} (${sourceLabel}): ${reason}`
          : `إقفال التزام فائض نقد غير مطالب به (${sourceLabel}): ${reason}`,
    });

    const remainingAfter = remainingSurplus.sub(settleAmount);
    await logAuditTx(tx, auditCtx, {
      action: "treasury.cash_variance.settle_surplus",
      entityType:
        input.sourceKind === "CASE" ? "cash_variance_case" : "shift",
      entityId: input.sourceId,
      branchId,
      newValue: {
        action: input.action,
        settledAmount: toDbMoney(settleAmount),
        remainingSurplus: toDbMoney(remainingAfter),
        claimantName,
        reason,
        outReceiptId,
        inReceiptId,
        settlementEntryId,
        revenueEntryId,
      },
    });

    return {
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      action: input.action,
      settledAmount: toDbMoney(settleAmount),
      remainingSurplus: toDbMoney(remainingAfter),
      outReceiptId,
      inReceiptId,
      settlementEntryId,
      revenueEntryId,
      idempotent: false,
    };
  });
}
