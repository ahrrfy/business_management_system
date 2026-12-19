// تمويل الخزينة (إيداع رأس مال / رصيد افتتاحيّ للخزينة) — العهدة الوسيطة (imprest، ٢٨/٧/٢٦).
//
// لماذا: نموذج العهدة الوسيطة يسحب عهدة كل وردية **من الخزينة** (openShift ⇒ TREASURY OUT). فإن لم
// تُموَّل الخزينة أولاً بمصدرٍ خارجيّ (رأس مال المالك) يصير رصيدها سالباً. هذه الخدمة هي البوّابة الوحيدة
// لضخّ نقدٍ خارجيّ في الخزينة: تُنشئ إيصال TREASURY IN + قيد TREASURY_FUNDING (revenue=cost=0). تُقصَر
// على admin/manager قديماً أو مفوّض بالإجراء حالياً (وضع نقدٍ في الخزنة)، مقيّدة بفرع المنفذ، وidempotent (نقرٌ مزدوج لا
// يضاعف رأس المال). التبرير (الوصف) إلزاميّ للسجلّ التدقيقي. — راجع getTreasuryBalance/sendTransfer للنمط.
//
// ملاحظة حوكمة (مؤجَّلة بقرار المالك): التمويل حاليّاً فعلٌ مباشرٌ بمدير واحد + سجلّ تدقيق. يمكن رفعه إلى
// اعتمادٍ ثنائيّ (maker-checker) لاحقاً إن أراد المالك ضبطاً أشدّ ضدّ «تمويلٍ وهميّ يُخفي عجزاً».

import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { eq, like, sql } from "drizzle-orm";
import { branches, receipts } from "../../drizzle/schema";
import type { Tx } from "../db";
import { extractInsertId } from "../lib/insertId";
import { getTreasuryBalance } from "./cashTransferService";
import { findIdempotentRefId, recordIdempotencyKey } from "./idempotency";
import { createPostingIntent, creditLine, debitLine } from "./accounting/postingEngine";
import { postEntry } from "./ledgerService";
import { money, toDateStr, toDbMoney } from "./money";
import { nextCounterValue } from "./numbering";
import { withTx, type Actor } from "./tx";
import {
  assertCashOutAvailable,
  assertTreasuryOutException,
  lockCashSourceForUpdate,
} from "./cash/cashAvailability";
import { assertOperationAuthorityTx } from "./authorization/operationAuthority";
import { assertPeriodOpen } from "./periodLockService";

export interface FundTreasuryInput {
  branchId: number;
  amount: string; // > 0
  description: string; // تبرير إلزاميّ (مصدر رأس المال/القرار)
  notes?: string | null;
  clientRequestId: string; // idempotency
}

export interface FundTreasuryResult {
  receiptId: number;
  referenceNumber: string;
  treasuryBalanceAfter: string;
}

/** رقم إيداع خزينة TF-<فرع>-YYYYMMDD-NNNN عبر عدّاد documentCounters الذرّي. */
async function nextFundingNumber(tx: Tx, branchId: number): Promise<string> {
  const ymd = toDateStr().replace(/-/g, "");
  const prefix = `TF-${branchId}-${ymd}-`;
  const counterKey = `treasury_funding_${branchId}_${ymd}`;
  const seq = await nextCounterValue(tx, counterKey);
  return prefix + String(seq).padStart(4, "0");
}

/** يضخّ نقداً خارجياً في خزينة فرعٍ (TREASURY IN مكتمل + قيد TREASURY_FUNDING). */
export async function fundTreasury(
  input: FundTreasuryInput,
  actor: Actor,
): Promise<FundTreasuryResult> {
  return withTx(async (tx) => {
    const canonicalAuthorized = await assertOperationAuthorityTx(tx, actor, "treasury.fundTreasury", true);
    const elevated = actor.role === "admin" || Boolean(actor.isOwner);
    if (!elevated && actor.role !== "manager" && !canonicalAuthorized) {
      throw new TRPCError({ code: "FORBIDDEN", message: "تمويل الخزينة للمدير فأعلى" });
    }
    if (!elevated && Number(actor.branchId) !== Number(input.branchId)) {
      throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكنك تمويل خزينة فرعٍ غير فرعك" });
    }
    if (!input.clientRequestId?.trim()) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "مفتاح idempotency إلزامي لتمويل الخزينة" });
    }
    // Idempotency: تكرار نفس المفتاح يُعيد نتيجة الإيداع الأول (لا رأس مال مزدوج).
    const existingRefId = await findIdempotentRefId(tx, "treasury.fund", input.clientRequestId);
    if (existingRefId != null) {
      const r = (await tx.select().from(receipts).where(eq(receipts.id, existingRefId)).limit(1))[0];
      if (!r) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "سند تمويل idempotency مفقود" });
      }
      if (Number(r.branchId) !== Number(input.branchId) || money(r.amount).toFixed(2) !== money(input.amount).toFixed(2)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "تعارض idempotency: المفتاح مستعمَل لتمويلٍ بفرع/مبلغ مختلف",
        });
      }
      const balAfter = await getTreasuryBalance(tx, Number(input.branchId));
      return {
        receiptId: existingRefId,
        referenceNumber: r.referenceNumber ?? "",
        treasuryBalanceAfter: toDbMoney(balAfter),
      };
    }

    const amount = money(input.amount);
    if (amount.lte(0)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "مبلغ التمويل يجب أن يكون موجباً" });
    }
    const description = input.description?.trim();
    if (!description) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "تبرير التمويل مطلوب (مصدر رأس المال/القرار) للسجل التدقيقي" });
    }

    // وجود الفرع مستقل عن التفويض المثبّت قبل idempotency وأي حركة مالية.
    const branch = (await tx.select().from(branches).where(eq(branches.id, input.branchId)).limit(1))[0];
    if (!branch) throw new TRPCError({ code: "BAD_REQUEST", message: "فرع غير موجود" });
    // القفل يسبق الترقيم والإيصال: تمويلان متزامنان لا يملكان FK/S على الفرع
    // ثم يحاولان ترقية القفل إلى X عبر قارئ الرصيد، كما يضمن رقمين متسلسلين مرئيين.
    await lockCashSourceForUpdate(tx, {
      branchId: input.branchId,
      cashBucket: "TREASURY",
    });

    const referenceNumber = await nextFundingNumber(tx, input.branchId);

    const rRes = await tx.insert(receipts).values({
      branchId: input.branchId,
      shiftId: null, // حركة خزينة (لا درج)
      direction: "IN",
      amount: toDbMoney(amount),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      referenceNumber,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      partyType: "OTHER",
      description: `تمويل الخزينة (رأس مال/رصيد افتتاحيّ): ${description}${input.notes ? " — " + input.notes.trim() : ""}`,
      createdBy: actor.userId,
    });
    const receiptId = extractInsertId(rRes);

    // قيد TREASURY_FUNDING (مصدر خارجيّ → خزينة، revenue/cost=0). dedupeKey فريد لكل إيداع.
    await postEntry(tx, {
      entryType: "TREASURY_FUNDING",
      postingIntent: createPostingIntent("TREASURY_FUNDING_CAPITAL", "TREASURY_FUNDING", [
        debitLine("TREASURY_CASH", amount),
        creditLine("CAPITAL", amount),
      ]),
      branchId: input.branchId,
      receiptId,
      amount,
      dedupeKey: `TREASURY_FUNDING:${referenceNumber}`,
      notes: input.notes ?? undefined,
    });

    await recordIdempotencyKey(tx, "treasury.fund", input.clientRequestId, receiptId);

    const balAfter = await getTreasuryBalance(tx, input.branchId);
    return { receiptId, referenceNumber, treasuryBalanceAfter: toDbMoney(balAfter) };
  });
}

export interface ReverseTreasuryFundingInput {
  receiptId: number;
  reason: string;
  clientRequestId: string;
}

export interface ReverseTreasuryFundingResult {
  originalReceiptId: number;
  reversalReceiptId: number;
  reversalReferenceNumber: string;
  treasuryBalanceAfter: string;
}

/** عكس تغذية رأس المال للخزينة (TF-*) بسند تعويضي معاكس (CANCEL-TF-*) دون كسر ثبات السجل الأصلي. */
export async function reverseTreasuryFunding(
  input: ReverseTreasuryFundingInput,
  actor: Actor,
): Promise<ReverseTreasuryFundingResult> {
  const reason = input.reason?.trim() ?? "";
  if (reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب عكس تغذية رأس المال قصير جداً",
        why: `السبب المُرسل (${reason.length} أحرف) أقل من الحد الأدنى المطلوب للتوثيق التدقيقي (٥ أحرف)`,
        doThis: "اكتب سبباً واضحاً يبيّن ملابسات الخطأ في سند التمويل ثم أعد الإرسال",
      }),
    });
  }
  if (!input.clientRequestId?.trim()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "معرّف طلب عكس التمويل مفقود",
        why: "يلزم مفتاح عدم تكرار صالح لمنع سحب مبلغ التمويل من الخزينة مرتين",
        doThis: "أغلق نافذة تمويل الخزينة وافتحها من جديد ليُولَّد معرّف طلب صالح",
      }),
    });
  }

  return withTx(async (tx) => {
    const canonicalAuthorized = await assertOperationAuthorityTx(
      tx,
      actor,
      "treasury.reverseTreasuryFunding",
      true,
    );
    const elevated = actor.role === "admin" || Boolean(actor.isOwner);
    if (!elevated && actor.role !== "manager" && !canonicalAuthorized) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "ليست لديك صلاحية عكس تغذية رأس المال",
          why: "عكس سند تمويل الخزينة محصور بالمالك أو المدير المفوّض بإدارة الخزينة",
          doThis: "اطلب من المالك أو مدير الخزينة تنفيذ عكس السند",
        }),
      });
    }

    const existingRefId = await findIdempotentRefId(
      tx,
      "treasury.reverseFunding",
      input.clientRequestId,
    );
    if (existingRefId != null) {
      const rev = (await tx.select().from(receipts).where(eq(receipts.id, existingRefId)).limit(1))[0];
      if (!rev) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "سند عكس تمويل idempotency مفقود" });
      }
      const balAfter = await getTreasuryBalance(tx, Number(rev.branchId));
      return {
        originalReceiptId: input.receiptId,
        reversalReceiptId: existingRefId,
        reversalReferenceNumber: rev.referenceNumber ?? "",
        treasuryBalanceAfter: toDbMoney(balAfter),
      };
    }

    // قراءة أولية لتحديد الفرع، ثم قفل الخزينة أولاً (source → receipt) منعاً لأي تعاكس أقفال.
    const [origCandidate] = await tx
      .select({ id: receipts.id, branchId: receipts.branchId })
      .from(receipts)
      .where(eq(receipts.id, input.receiptId))
      .limit(1);
    if (!origCandidate) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: `سند تمويل الخزينة #${input.receiptId} غير صالح للعكس`,
          why: "لم يُعثر على سند إيداع رأس مال مكتمل (TF-*) بهذا المعرّف في الخزينة",
          doThis: "تحقق من رقم معرّف سند التمويل الأصلي من جدول حركات الخزينة ثم أعد المحاولة",
        }),
      });
    }

    const branchId = Number(origCandidate.branchId);
    if (!elevated && Number(actor.branchId) !== branchId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر عكس تمويل خزينة فرع آخر",
          why: `سند التمويل يتبع الفرع #${branchId} بينما صلاحيتك محصورة بالفرع #${actor.branchId}`,
          doThis: "اطلب من مدير الفرع المعني أو المالك تنفيذ عكس التمويل",
        }),
      });
    }

    await assertPeriodOpen(tx, new Date());
    await lockCashSourceForUpdate(tx, { branchId, cashBucket: "TREASURY" });

    const [orig] = await tx
      .select()
      .from(receipts)
      .where(eq(receipts.id, input.receiptId))
      .for("update")
      .limit(1);

    if (
      !orig ||
      orig.direction !== "IN" ||
      orig.cashBucket !== "TREASURY" ||
      orig.paymentMethod !== "CASH" ||
      orig.status !== "COMPLETED" ||
      !orig.referenceNumber?.startsWith("TF-")
    ) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: `سند تمويل الخزينة #${input.receiptId} غير صالح للعكس`,
          why: "لم يُعثر على سند إيداع رأس مال مكتمل (TF-*) بهذا المعرّف في الخزينة",
          doThis: "تحقق من رقم معرّف سند التمويل الأصلي من جدول حركات الخزينة ثم أعد المحاولة",
        }),
      });
    }

    const reversalReferenceNumber = `CANCEL-${orig.referenceNumber}`;
    const [alreadyReversed] = await tx
      .select({ id: receipts.id })
      .from(receipts)
      .where(eq(receipts.referenceNumber, reversalReferenceNumber))
      .for("update")
      .limit(1);
    if (alreadyReversed) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `تم عكس سند تمويل الخزينة ${orig.referenceNumber} مسبقاً`,
          why: `يوجد سند عكس مسجّل بالفعل بالمرجع ${reversalReferenceNumber}`,
          doThis: "حدّث لوحة الخزينة لمراجعة الرصيد المحدّث ولا حاجة لتكرار العكس",
        }),
      });
    }

    const amount = money(orig.amount);
    assertTreasuryOutException("TREASURY_FUNDING_REVERSAL_COMPENSATION");
    await assertCashOutAvailable(tx, {
      branchId,
      cashBucket: "TREASURY",
      amount,
      operation: "عكس تغذية رأس المال للخزينة",
    });

    const revRes = await tx.insert(receipts).values({
      branchId,
      shiftId: null,
      direction: "OUT",
      amount: toDbMoney(amount),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      referenceNumber: reversalReferenceNumber,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      partyType: "OTHER",
      description: `عكس تغذية رأس المال (${orig.referenceNumber}): ${reason}`,
      createdBy: actor.userId,
    });
    const reversalReceiptId = extractInsertId(revRes);

    await postEntry(tx, {
      entryType: "TREASURY_FUNDING",
      postingIntent: createPostingIntent("TREASURY_FUNDING_CAPITAL", "TREASURY_FUNDING", [
        debitLine("CAPITAL", amount),
        creditLine("TREASURY_CASH", amount),
      ]),
      branchId,
      receiptId: reversalReceiptId,
      amount: amount.negated(),
      dedupeKey: `TREASURY_FUNDING_REV:${orig.referenceNumber}`,
      notes: reason,
    });

    await recordIdempotencyKey(
      tx,
      "treasury.reverseFunding",
      input.clientRequestId,
      reversalReceiptId,
    );

    const balAfter = await getTreasuryBalance(tx, branchId);
    return {
      originalReceiptId: Number(orig.id),
      reversalReceiptId,
      reversalReferenceNumber,
      treasuryBalanceAfter: toDbMoney(balAfter),
    };
  });
}
