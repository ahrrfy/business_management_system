import { fulfillmentChargePayments, fulfillmentCharges } from "../../drizzle/fulfillmentSchema";
import { digitalIntentSettlements } from "../../drizzle/digitalSettlementSchema";
// posExternalPayment — إثباتُ القبض غير النقديّ: INITIATED ⇒ CONFIRMED ⇒ استهلاكٌ مرّةً واحدة.
//
// ⚠️ **قاعدةُ صياغةٍ حاكمة لكلّ رسالةٍ في هذا الملفّ:** رفضُه يقع **والزبون واقفٌ وبطاقتُه في
// يده**، ولذلك يجب أن يُميّز بلا لبس بين معنيَين يخلطهما الكاشير فيرفض بيعاً مشروعاً:
//   • «الطريقة ممنوعةٌ أصلاً» — ليست من هنا: تلك رسالةُ `assertInboundPaymentMethodEnabled`
//     (الصكّ والتيليكوم وحدهما)، ومصدرُها [`shared/inboundPaymentPolicy.ts`].
//   • «الطريقة مفتوحةٌ والإثبات ناقص» — كلُّ ما في هذا الملفّ. فالبطاقة والتحويل والمحفظة
//     **مفتوحةٌ للقبض** (سياسة ١٦/٨: بوّابةُ إثباتٍ لا إقفال)، والناقصُ شهادةُ نجاح العملية.
// ⇒ كلُّ `why` هنا يقول ما ينقص من الإثبات، ولا يقول أبداً إنّ الطريقة معطّلة؛ و`doThis` يحيل
//   إلى الزرّ باسمه في الشاشة («تأكيد نجاح الدفع لدى المزوّد») لا إلى «راجع المدير».
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  digitalSaleIntents,
  accountingEntries,
  auditLogs,
  deliveryParties,
  deliveryRemittances,
  externalPaymentAttempts,
  invoices,
  receipts,
  salesControlRequests,
  workOrders,
} from "../../drizzle/schema";
import { getDb, type Tx } from "../db";
import { extractInsertId } from "../lib/insertId";
import { rethrowIfTransactionFatal } from "../lib/txFatalError";
import { appErrorMessage } from "@shared/errors";
import { paymentMethodCompact } from "@shared/terms";
import { isDupEntry } from "@shared/errorMap.ar";
import { logger } from "../logger";
import { money, round2, toDbMoney } from "./money";
import { assertPosPaymentMethodEnabled } from "./posPaymentPolicy";
import { assertInboundPaymentMethodEnabled } from "./inboundPaymentPolicy";
import { createSaleInTx, DIGITAL_SALE_CAPABILITY, notifySaleCustomerAfterCommit,
} from "./sale/create";
import type { CreateSaleInput, CreateSaleResult } from "./sale/types";
import { withTx, type Actor } from "./tx";
import type {
  CheckoutChargesInput,
  CheckoutChargesResult,
} from "../../shared/checkoutCharges";
import {
  composeCheckoutChargesInTx,
  hasCheckoutCharges,
} from "./checkoutCharges";

export type PosExternalPaymentMethod = "CARD" | "CHECK" | "TRANSFER" | "WALLET";
export type PosExternalPaymentChannel =
  | "POS" | "PRINT_POS"
  | "SALES_COLLECTION";

export type ExternalPaymentVerificationPolicy =
  | "SELF_TERMINAL"
  | "INDEPENDENT_APPROVAL";

export type ExternalPaymentBusinessBinding = {
  type: "INSTALLMENT_LINE";
  id: number;
};

export interface ExternalPaymentAttemptInput {
  branchId: number;
  channel: PosExternalPaymentChannel;
  method: PosExternalPaymentMethod;
  amount: string;
  reference: string;
  requestId: string;
  deviceId: string;
  /** سياسة خادمية؛ راوتر الأقساط يفرضها ولا يأخذها من العميل. */
  verificationPolicy?: ExternalPaymentVerificationPolicy;
  /** مستند العمل الذي لا يجوز استهلاك المحاولة خارجه. */
  businessBinding?: ExternalPaymentBusinessBinding | null;
}

export interface ExternalPaymentBindingInput {
  branchId: number;
  channel: PosExternalPaymentChannel;
  method: string;
  amount: string;
  attemptId?: number | null;
  deviceId?: string | null;
  digitalSaleIntentId?: number | null;
  verificationPolicy?: ExternalPaymentVerificationPolicy;
  businessBinding?: ExternalPaymentBusinessBinding | null;
  /** Server-computed receipt allocations; never accepted from a router. */
  allocationReceiptIds?: number[];
  /** Server-only: verified salesControlRequests requester whose confirmed SELF_TERMINAL proof is executed by an independent reviewer. */
  authorizedAttemptOwnerUserId?: number | null;
}

export type LockedExternalPaymentAttempt = typeof externalPaymentAttempts.$inferSelect;

export const INSTALLMENT_EXTERNAL_PAYMENT_PROVIDER =
  "INSTALLMENT_DUAL_CONTROL";

function verificationPolicyOf(
  row: LockedExternalPaymentAttempt,
): ExternalPaymentVerificationPolicy {
  return row.providerCode === INSTALLMENT_EXTERNAL_PAYMENT_PROVIDER
    ? "INDEPENDENT_APPROVAL"
    : "SELF_TERMINAL";
}

function providerCodeFor(input: ExternalPaymentAttemptInput): string {
  return input.verificationPolicy === "INDEPENDENT_APPROVAL"
    ? INSTALLMENT_EXTERNAL_PAYMENT_PROVIDER
    : input.method;
}

function accountReferenceFor(input: {
  branchId: number;
  method: string;
  businessBinding?: ExternalPaymentBusinessBinding | null;
}): string {
  const base = `BRANCH:${input.branchId}:${input.method}`;
  if (!input.businessBinding) return base;
  return `${base}:${input.businessBinding.type}:${input.businessBinding.id}`;
}

function assertVerificationInput(
  input: Pick<
    ExternalPaymentAttemptInput,
    "verificationPolicy" | "businessBinding"
  >,
): void {
  const policy = input.verificationPolicy ?? "SELF_TERMINAL";
  if (policy === "INDEPENDENT_APPROVAL") {
    if (
      input.businessBinding?.type !== "INSTALLMENT_LINE" ||
      !Number.isSafeInteger(input.businessBinding.id) ||
      input.businessBinding.id <= 0
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر فتح محاولة دفعٍ باعتمادٍ مستقلّ",
          why: "هذا المسار خاصٌّ بتحصيل الأقساط ويلزمه رقمُ القسط الذي يُسدَّد، والطلب وصل بلا رقمٍ صالح",
          doThis: "افتح خطة الأقساط واضغط تحصيل على القسط المطلوب — لا تفتح المحاولة من شاشة القبض العامّة",
        }),
      });
    }
    return;
  }
  if (input.businessBinding != null) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر فتح محاولة الدفع",
        why: "الطلب يحمل ربطاً بقسطٍ بينما سياسة توثيقه «تأكيدٌ ذاتيّ من جهاز الكاشير»، والقسط لا يُسدَّد إلّا باعتماد موظّفٍ ثانٍ",
        doThis: "لتحصيل قسطٍ استعمل زرّ التحصيل داخل خطة الأقساط؛ ولقبضٍ عاديّ أعِد المحاولة بلا ربط قسط",
      }),
    });
  }
}

function assertVerificationBinding(
  row: LockedExternalPaymentAttempt,
  input: {
    branchId: number;
    method?: string;
    verificationPolicy?: ExternalPaymentVerificationPolicy;
    businessBinding?: ExternalPaymentBusinessBinding | null;
  },
): ExternalPaymentVerificationPolicy {
  const actualPolicy = verificationPolicyOf(row);
  const expectedPolicy = input.verificationPolicy ?? "SELF_TERMINAL";
  if (actualPolicy !== expectedPolicy) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر استعمال إثبات الدفع في هذه الشاشة",
        why: "الإثبات فُتح بسياسة توثيقٍ غير التي تطلبها هذه الشاشة (تحصيلُ قسطٍ باعتماد موظّفَين ≠ قبضٌ يؤكّده الكاشير على جهازه)",
        doThis: "أتمِم العملية من الشاشة التي فُتح منها الإثبات؛ وإن أردتَ القبض هنا فأكّد دفعاً جديداً بمرجع عمليةٍ جديد",
      }),
    });
  }
  if (
    row.accountReference !==
    accountReferenceFor({ ...input, method: input.method ?? row.paymentMethod })
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر استعمال إثبات الدفع على هذا المستند",
        why: "الإثبات مربوطٌ بفرعٍ أو طريقةٍ أو قسطٍ غير الذي يُستهلَك عليه الآن — والمرجع الواحد لا يُنسَب لمستندَين",
        doThis: "افتح المستند الذي فُتح له الإثبات وأتمِمه، أو أكّد دفعاً جديداً بمرجع العملية الصحيح لهذا المستند",
      }),
    });
  }
  return actualPolicy;
}

function assertAttemptActorAuthority(
  row: LockedExternalPaymentAttempt,
  policy: ExternalPaymentVerificationPolicy,
  actor: Actor,
  trustedDigitalRecovery: boolean,
  authorizedAttemptOwnerUserId?: number | null,
): void {
  if (trustedDigitalRecovery) return;
  if (policy === "INDEPENDENT_APPROVAL") {
    if (
      row.confirmedBy == null ||
      Number(row.createdBy) === Number(row.confirmedBy)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر سداد القسط",
          why: "تحصيل القسط يلزمه موظّفان: واحدٌ يفتح المحاولة وآخرُ يعتمدها — وهذه لم يعتمدها أحدٌ بعد، أو اعتمدها من فتحها",
          doThis: "اطلب من موظّفٍ آخر أن يعتمد المحاولة من شاشة خطة الأقساط، ثمّ أعِد السداد من حسابه",
        }),
      });
    }
    if (Number(row.createdBy) === actor.userId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر سداد القسط بحسابك",
          why: "أنت من فتح محاولة التحصيل، وفصلُ المهام يمنع أن يكون الفاتحُ هو المُسدِّد",
          doThis: "اطلب من الموظّف الذي اعتمد المحاولة أن ينفّذ السداد من حسابه",
        }),
      });
    }
    if (Number(row.confirmedBy) !== actor.userId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر سداد القسط بحسابك",
          why: "المحاولة اعتمدها موظّفٌ آخر، والاعتمادُ يستهلكه معتمِدُه وحده كي يبقى القبض منسوباً إلى من شهد به",
          doThis: "اطلب من الموظّف الذي اعتمد المحاولة أن يُتمّ السداد، أو افتح محاولةً جديدة يعتمدها من سيُسدّد",
        }),
      });
    }
    return;
  }
  const allowedOwners = new Set<number>([actor.userId]);
  if (
    authorizedAttemptOwnerUserId != null &&
    Number.isSafeInteger(authorizedAttemptOwnerUserId) &&
    authorizedAttemptOwnerUserId > 0
  ) {
    allowedOwners.add(authorizedAttemptOwnerUserId);
  }
  if (!allowedOwners.has(Number(row.createdBy))) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر إتمام القبض بهذا الإثبات",
        why: "الإثبات فتحه كاشيرٌ آخر، وهو يُستهلَك على يد من فتحه وأكّده كي يبقى القبض منسوباً إليه",
        doThis: "اطلب من الكاشير الذي فتحه أن يُتمّ البيع من جهازه؛ وإن تعذّر فألغِ العملية على جهاز الدفع وأعِدها من جهازك بمرجعٍ جديد",
      }),
    });
  }
  if (
    row.confirmedBy == null ||
    !allowedOwners.has(Number(row.confirmedBy)) ||
    Number(row.confirmedBy) !== Number(row.createdBy)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر إتمام القبض بهذا الإثبات",
        why: "الإثبات لم يُثبَّت مؤكَّداً باسم صاحبه المخوَّل — الفتحُ وحده لا يكفي، والتأكيدُ هو ما يشهد بنجاح العملية لدى المزوّد",
        doThis: "اضغط «تأكيد نجاح الدفع لدى المزوّد» بعد ظهور العملية ناجحةً على الجهاز، ثمّ أعِد إتمام البيع",
      }),
    });
  }
}

export type ConfirmedPosSalePaymentLeg = NonNullable<
  CreateSaleInput["payment"]
> & {
  externalPaymentAttemptId?: number | null;
  /** حجز داخلي للبطاقات الرقمية؛ لا يقبله راوتر البيع العام. */
  externalPaymentIntentId?: number | null;
};

export type ConfirmedPosSaleInput = Omit<
  CreateSaleInput,
  "payment" | "payments"
> & {
  serviceCharges?: CheckoutChargesInput["serviceCharges"];
  approvedChargeAllocations?: CheckoutChargesInput["approvedChargeAllocations"];
  chargePayments?: CheckoutChargesInput["chargePayments"];
  payment?: ConfirmedPosSalePaymentLeg | null;
  payments?: ConfirmedPosSalePaymentLeg[] | null;
  /** حارس القناة العامة؛ تُبقي الاستدعاءات الداخلية القديمة خارج نطاق شريحة POS. */
  requireExternalPaymentAttempt?: boolean;
};

function normalizedReference(value: string): string {
  const reference = value.trim();
  if (!reference) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
      what: "تعذّر تأكيد الدفع الخارجي",
      why: "حقل «مرجع العملية» فارغ، والقبضُ غير النقديّ لا يُقيَّد بلا رقم إشعارٍ يربطه بعملية المزوّد",
      doThis: "انسخ رقم الإشعار من شاشة جهاز الدفع (أو رقم التحويل أو عملية المحفظة) إلى حقل «مرجع العملية» ثمّ أكّد",
    }),
    });
  }
  if (reference.length > 100) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
      what: "تعذّر تأكيد الدفع الخارجي",
      why: `«مرجع العملية» طوله ${reference.length} محرفاً والحدّ 100 — الحقل لرقم الإشعار وحده لا لوصفٍ`,
      doThis: "اكتب رقم الإشعار كما يظهر على الجهاز فقط، وضع أيّ تفصيلٍ إضافيّ في ملاحظات الفاتورة",
    }),
    });
  }
  return reference.toUpperCase();
}

function accountReference(branchId: number, method: PosExternalPaymentMethod,
): string {
  // الحسابات الخارجية التفصيلية غير مُهيّأة بعد؛ هذا نطاق ثابت وصادق: حساب طريقة الدفع لهذا الفرع.
  return `BRANCH:${branchId}:${method}`;
}

function fingerprintMatchesIgnoringAmount(
  row: LockedExternalPaymentAttempt,
  input: ExternalPaymentAttemptInput,
  actor: Actor,
): boolean {
  return (
    Number(row.branchId) === input.branchId
    && row.channel === input.channel
    && row.paymentMethod === input.method
    && row.normalizedReference === normalizedReference(input.reference)
    && row.deviceId === input.deviceId.trim()
    && Number(row.createdBy) === actor.userId
    && row.providerCode === providerCodeFor(input)
    && row.accountReference === accountReferenceFor(input)
  );
}

function fingerprintMatches(
  row: LockedExternalPaymentAttempt,
  input: ExternalPaymentAttemptInput,
  actor: Actor,
): boolean {
  return (
    fingerprintMatchesIgnoringAmount(row, input, actor)
    && money(row.amount).eq(money(input.amount))
  );
}

function duplicateConsumedReferenceError(
  normalized: string,
  row: { invoiceId?: number | null; receiptId?: number | null; consumedAt?: Date | null },
  heading = "تعذّر استخدام مرجع دفع مستهلك مسبقاً",
): TRPCError {
  const isConsumed =
    row.consumedAt != null || row.invoiceId != null || row.receiptId != null;
  const consumedDoc =
    row.invoiceId != null
      ? ` في الفاتورة رقم #${Number(row.invoiceId)}`
      : row.receiptId != null
        ? ` في الإيصال رقم #${Number(row.receiptId)}`
        : "";
  return new TRPCError({
    code: "CONFLICT",
    message: appErrorMessage({
      what: isConsumed ? heading : "تعذّر تسجيل هذه العملية",
      why: isConsumed
        ? `مرجع العملية «${normalized}» مستهلك مسبقاً${consumedDoc}، والمرجع أحادي الاستعمال لمنع ازدواج القبض`
        : `مرجع العملية «${normalized}» مسجَّلٌ سلفاً على إثبات دفعٍ آخر، والمرجع أحادي الاستعمال كي لا يُقيَّد قبضٌ واحد مرّتين`,
      doThis:
        "تحقّق من إيصال جهاز الدفع وأدخِل رقم المرجع الجديد الصحيح للعملية الحالية؛ وإن أردت مراجعة العملية السابقة فافتح مستندها",
      action:
        row.invoiceId != null
          ? {
              label: "عرض الفاتورة السابقة",
              href: `/invoices/${Number(row.invoiceId)}`,
            }
          : {
              label: "سجل المبيعات",
              href: "/invoices",
            },
    }),
  });
}

function publicAttempt(row: LockedExternalPaymentAttempt) {
  return {
    attemptId: Number(row.id),
    state: row.state,
    reference: row.externalReference,
    amount: row.amount,
    method: row.paymentMethod,
  };
}

function assertChannelPaymentMethodEnabled(
  channel: PosExternalPaymentChannel,
  method: string | null | undefined,
): void {
  if (channel === "SALES_COLLECTION") {
    assertInboundPaymentMethodEnabled(method);
    return;
  }
  assertPosPaymentMethodEnabled(method);
}

/**
 * ينشئ INITIATED فقط. لا إيصال ولا فاتورة ولا ذمّة هنا؛ التأكيد والاستهلاك خطوتان منفصلتان.
 * requestId يجعل إعادة إرسال نفس النقرة idempotent، بينما قيد المرجع العالمي يحسم السباق الحقيقي.
 */
export async function initiateExternalPaymentAttempt(input: ExternalPaymentAttemptInput, actor: Actor,
) {
  // fail-closed قبل أي قراءة/كتابة: لا يوجد مزوّد موثوق أو تسوية تؤكد القبض.
  assertChannelPaymentMethodEnabled(input.channel, input.method);
  assertVerificationInput(input);
  const amount = money(input.amount);
  if (!amount.isFinite() || !amount.gt(0)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
      what: "تعذّر تأكيد الدفع الخارجي",
      why: `المبلغ المُرسَل «${String(input.amount)}» ليس عدداً موجباً، ولا يُفتَح إثباتُ قبضٍ بمبلغٍ صفريّ أو سالب`,
      doThis: "صحّح مبلغ الدفع في الشاشة ليكون أكبر من صفر، ثمّ اضغط «تأكيد نجاح الدفع لدى المزوّد» من جديد",
    }),
    });
  }
  const reference = input.reference.trim();
  const normalized = normalizedReference(reference);
  const requestId = input.requestId.trim();
  if (!requestId || requestId.length > 80) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
      what: "تعذّر تأكيد الدفع الخارجي",
      why: `الطلب وصل بلا معرّفٍ صالحٍ يمنع التكرار (طوله ${requestId.length} والحدّ 80، ولا يصحّ فارغاً) — وهو ما يمنع تسجيل قبضين لضغطةٍ واحدة`,
      doThis: "أعِد تحميل شاشة الكاشير ثمّ أعِد التأكيد؛ فإن تكرّر الرفض فأبلِغ مسؤول النظام — العطب في الشاشة لا في عمليّتك",
    }),
    });
  }
  const deviceId = input.deviceId.trim();
  if (!deviceId || deviceId.length > 64) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
      what: "تعذّر تأكيد الدفع الخارجي",
      why: `هويّة جهاز الكاشير غير صالحة (طولها ${deviceId.length} والحدّ 64، ولا تصحّ فارغة)، والإثبات يُقفَل على الجهاز الذي جرت عليه العملية`,
      doThis: "أعِد تحميل الشاشة على جهاز الكاشير نفسه ثمّ أعِد التأكيد؛ فإن تكرّر فأبلِغ مسؤول النظام بأنّ الجهاز لا يُصدِر هويّته",
    }),
    });
  }

  try {
    return await withTx(async (tx) => {
      const digitalClientReqId = requestId.endsWith(":card") ? requestId.slice(0, -5) : null;
      const [closedIntent] = digitalClientReqId
        ? await tx
            .select({ status: digitalSaleIntents.status })
            .from(digitalSaleIntents)
            .where(eq(digitalSaleIntents.clientRequestId, digitalClientReqId))
            .for("update")
            .limit(1)
        : [];
      if (closedIntent && ["CANCELLED", "EXPIRED", "WRITTEN_OFF"].includes(closedIntent.status)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر فتح محاولة الدفع الخارجي",
            why: "أمر البيع الرقمي المرتبط بهذا الطلب أُغلق مسبقاً ولا يقبل قبضاً جديداً",
            doThis: "ابدأ عملية بيع جديدة في التبويب قبل تمرير البطاقة",
          }),
        });
      }
      const existing = (await tx
        .select()
        .from(externalPaymentAttempts)
        .where(and(
          eq(externalPaymentAttempts.createdBy, actor.userId),
          eq(externalPaymentAttempts.requestId, requestId),
        ),
          )
        .for("update")
        .limit(1))[0];
      if (existing) {
        if (fingerprintMatches(existing, input, actor)) {
          return publicAttempt(existing);
        }
        if (closedIntent?.status === "FINALIZED") {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر فتح محاولة الدفع الخارجي",
              why: "أمر البيع الرقمي المرتبط بهذا الطلب ثُبّت بفاتورة سابقة بإثبات مختلف",
              doThis: "استرجع الفاتورة الأصلية من سجل المبيعات أو ابدأ عملية بيع جديدة",
            }),
          });
        }
        const canRepriceExisting =
          existing.consumedAt == null &&
          existing.invoiceId == null &&
          existing.receiptId == null &&
          (existing.state === "INITIATED" || existing.state === "CONFIRMED") &&
          fingerprintMatchesIgnoringAmount(existing, input, actor);
        if (canRepriceExisting) {
          const linkedIntent = (
            await tx
              .select({ id: digitalSaleIntents.id })
              .from(digitalSaleIntents)
              .where(eq(digitalSaleIntents.externalPaymentAttemptId, existing.id))
              .limit(1)
          )[0];
          if (!linkedIntent) {
            const nextAmount = toDbMoney(amount);
            const amountUnchanged = money(existing.amount).eq(amount);
            const isIndependentApproval =
              verificationPolicyOf(existing) === "INDEPENDENT_APPROVAL";
            const approvalPatch = amountUnchanged
              ? {}
              : isIndependentApproval
                ? {
                    state: "INITIATED" as const,
                    confirmedAt: null,
                    confirmedBy: null,
                  }
                : existing.state === "CONFIRMED"
                  ? { confirmedAt: new Date(), confirmedBy: actor.userId }
                  : {};
            await tx
              .update(externalPaymentAttempts)
              .set({
                amount: nextAmount,
                ...approvalPatch,
              })
              .where(eq(externalPaymentAttempts.id, existing.id));
            return publicAttempt({
              ...existing,
              amount: nextAmount,
              ...approvalPatch,
            });
          }
        }
        throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
          what: "تعذّر تأكيد الدفع الخارجي",
          why: `نفس معرّف الطلب سُجِّل قبل قليل بإثباتٍ آخر (مبلغه ${money(existing.amount).toFixed(2)} ومرجعه ${existing.externalReference})، وإعادةُ الإرسال لا تُبدّل إثباتاً قائماً`,
          doThis: "أعِد تحميل شاشة الكاشير لتبدأ محاولةً جديدة، ثمّ أدخِل مرجع العملية والمبلغ الصحيحين وأكّد",
          action: { label: "سجل المبيعات", href: "/invoices" },
        }),
        });
      }

      const byReference = (
        await tx
          .select()
          .from(externalPaymentAttempts)
          .where(eq(externalPaymentAttempts.normalizedReference, normalized))
          .for("update")
          .limit(1)
      )[0];
      if (byReference) {
        const isUnconsumed =
          byReference.consumedAt == null &&
          byReference.invoiceId == null &&
          byReference.receiptId == null &&
          (byReference.state === "INITIATED" || byReference.state === "CONFIRMED");
        if (
          isUnconsumed &&
          fingerprintMatchesIgnoringAmount(byReference, input, actor)
        ) {
          const linkedIntent = (
            await tx
              .select({ id: digitalSaleIntents.id })
              .from(digitalSaleIntents)
              .where(eq(digitalSaleIntents.externalPaymentAttemptId, byReference.id))
              .limit(1)
          )[0];
          if (!linkedIntent) {
            const nextAmount = toDbMoney(amount);
            const amountUnchanged = money(byReference.amount).eq(amount);
            const isIndependentApproval =
              verificationPolicyOf(byReference) === "INDEPENDENT_APPROVAL";
            const approvalPatch = amountUnchanged
              ? {}
              : isIndependentApproval
                ? {
                    state: "INITIATED" as const,
                    confirmedAt: null,
                    confirmedBy: null,
                  }
                : byReference.state === "CONFIRMED"
                  ? { confirmedAt: new Date(), confirmedBy: actor.userId }
                  : {};
            await tx
              .update(externalPaymentAttempts)
              .set({
                amount: nextAmount,
                requestId,
                ...approvalPatch,
              })
              .where(eq(externalPaymentAttempts.id, byReference.id));
            return publicAttempt({
              ...byReference,
              amount: nextAmount,
              requestId,
              ...approvalPatch,
            });
          }
        }
        throw duplicateConsumedReferenceError(normalized, byReference);
      }

      const inserted = await tx.insert(externalPaymentAttempts).values({
        branchId: input.branchId,
        channel: input.channel,
        paymentMethod: input.method,
        amount: toDbMoney(amount),
        providerCode: providerCodeFor(input),
        accountReference: accountReferenceFor(input),
        deviceId,
        externalReference: reference,
        normalizedReference: normalized,
        state: "INITIATED",
        requestId,
        createdBy: actor.userId,
      });
      const id = extractInsertId(inserted);
      const row = (await tx.select().from(externalPaymentAttempts).where(eq(externalPaymentAttempts.id, id)).limit(1))[0]!;
      return publicAttempt(row);
    });
  } catch (error) {
    if (!isDupEntry(error)) throw error;

    // سباق إعادة إرسال requestId نفسه: استرجع الفائز فقط إن كانت البصمة مطابقة.
    const db = getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: appErrorMessage({
      what: "تعذّر إكمال تأكيد الدفع الخارجي",
      why: "الاتصال بقاعدة البيانات منقطعٌ الآن، فلا سبيل للتحقّق من الإثبات المسجَّل",
      doThis: "لا تُمرّر البطاقة ثانيةً — تحقّق من حالة العملية على جهاز الدفع، وأبلِغ مسؤول النظام، وأعِد التأكيد بعد عودة الاتصال",
    }),
      });
    const existing = (await db
      .select()
      .from(externalPaymentAttempts)
      .where(and(
        eq(externalPaymentAttempts.createdBy, actor.userId),
        eq(externalPaymentAttempts.requestId, requestId),
      ),
        )
      .limit(1))[0];
    if (existing && fingerprintMatches(existing, input, actor)) return publicAttempt(existing);
    const dupRow = (
      await db
        .select({
          invoiceId: externalPaymentAttempts.invoiceId,
          receiptId: externalPaymentAttempts.receiptId,
          consumedAt: externalPaymentAttempts.consumedAt,
        })
        .from(externalPaymentAttempts)
        .where(eq(externalPaymentAttempts.normalizedReference, normalized))
        .limit(1)
    )[0];
    throw duplicateConsumedReferenceError(normalized, dupRow ?? {});
  }
}

function correctionRequestId(value: string): number | null {
  const match = /^sales-control-(\d+)-additional$/.exec(value);
  return match ? Number(match[1]) : null;
}

async function isRecoverableStaleCorrectionProofTx(
  tx: Tx,
  previousRequestKey: string,
  nextRequestKey: string,
  actor: Actor,
): Promise<boolean> {
  const previousId = correctionRequestId(previousRequestKey);
  const nextId = correctionRequestId(nextRequestKey);
  if (previousId == null || nextId == null || previousId === nextId) return false;
  const rows = await tx.select({
    id: salesControlRequests.id,
    invoiceId: salesControlRequests.invoiceId,
    branchId: salesControlRequests.branchId,
    requestType: salesControlRequests.requestType,
    status: salesControlRequests.status,
    reviewedBy: salesControlRequests.reviewedBy,
  }).from(salesControlRequests).where(sql`${salesControlRequests.id} IN (${previousId}, ${nextId})`);
  const previous = rows.find((row) => Number(row.id) === previousId);
  const next = rows.find((row) => Number(row.id) === nextId);
  return Boolean(
    previous
    && next
    && previous.status === "STALE"
    && Number(previous.reviewedBy) === actor.userId
    && next.status === "PENDING"
    && Number(previous.invoiceId) === Number(next.invoiceId)
    && Number(previous.branchId) === Number(next.branchId)
    && ["SALES_REISSUE", "SALES_EXCHANGE"].includes(previous.requestType)
    && ["SALES_REISSUE", "SALES_EXCHANGE"].includes(next.requestType),
  );
}

/**
 * ينشئ إثبات قبضٍ غير نقدي مؤكداً داخل المعاملة التي يحددها المستدعي. في اعتماد التصحيح
 * تُستعمل معاملة تمهيدية مستقلة عمداً: جهاز الدفع خارجي ولا يمكن لـROLLBACK إعادة المال؛
 * لذلك يجب أن يبقى الدليل CONFIRMED قابلاً للاستهلاك عند إعادة المحاولة إن فشل ترحيل الفاتورة.
 */
export async function createConfirmedExternalPaymentAttemptTx(
  tx: Tx,
  input: ExternalPaymentAttemptInput,
  actor: Actor,
): Promise<LockedExternalPaymentAttempt> {
  assertChannelPaymentMethodEnabled(input.channel, input.method);
  assertVerificationInput(input);
  const amount = money(input.amount);
  if (!amount.isFinite() || !amount.gt(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر اعتماد قبض فرق التصحيح",
        why: "مبلغ الفرق غير النقدي ليس مبلغاً موجباً صالحاً",
        doThis: "حدّث الطلب وتحقّق من مبلغ الفرق قبل تمرير العملية على جهاز الدفع",
      }),
    });
  }
  const reference = input.reference.trim();
  const normalized = normalizedReference(reference);
  const requestId = input.requestId.trim();
  if (!requestId || requestId.length > 80) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر اعتماد قبض فرق التصحيح",
        why: "معرّف الاعتماد غير صالح لمنع تكرار القبض",
        doThis: "حدّث شاشة الاعتماد ثم أعد المحاولة من الطلب نفسه",
      }),
    });
  }
  const deviceId = input.deviceId.trim();
  if (!deviceId || deviceId.length > 64) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر اعتماد قبض فرق التصحيح",
        why: "هوية جهاز المراجع فارغة أو غير صالحة",
        doThis: "حدّث الشاشة على الجهاز الذي نُفّذ عليه الدفع ثم أعد الاعتماد",
      }),
    });
  }

  const existing = (
    await tx.select().from(externalPaymentAttempts).where(and(
      eq(externalPaymentAttempts.createdBy, actor.userId),
      eq(externalPaymentAttempts.requestId, requestId),
    )).limit(1)
  )[0];
  if (existing) {
    if (!fingerprintMatches(existing, input, actor) || existing.state !== "CONFIRMED") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر اعتماد قبض فرق التصحيح",
          why: "معرّف الاعتماد مرتبط بإثبات مختلف أو غير مؤكّد",
          doThis: "حدّث شاشة الاعتماد وتحقّق من مرجع جهاز الدفع قبل إعادة المحاولة",
        }),
      });
    }
    return existing;
  }

  const duplicateReference = (
    await tx.select()
      .from(externalPaymentAttempts)
      .where(eq(externalPaymentAttempts.normalizedReference, normalized))
      .for("update")
      .limit(1)
  )[0];
  if (duplicateReference) {
    // إن أصبح طلب التصحيح STALE بعد قبض الجهاز، يبقى الدليل CONFIRMED بلا إيصال. يسمح طلب
    // بديل للمراجع نفسه بإعادة استعمال المرجع/الجهاز المطابقين (أو تحديث مبلغه قبل الاستهلاك)
    // بدلاً من تمرير البطاقة ثانيةً. أي اختلاف يبقى تعارضاً صريحاً، والاستهلاك الأحادي يحسم السباق.
    if (
      duplicateReference.state === "CONFIRMED" &&
      duplicateReference.invoiceId == null &&
      duplicateReference.receiptId == null &&
      duplicateReference.consumedAt == null &&
      fingerprintMatchesIgnoringAmount(duplicateReference, input, actor) &&
      (await isRecoverableStaleCorrectionProofTx(
        tx,
        duplicateReference.requestId,
        input.requestId,
        actor,
      ))
    ) {
      if (!money(duplicateReference.amount).eq(amount)) {
        const nextAmount = toDbMoney(amount);
        await tx
          .update(externalPaymentAttempts)
          .set({
            amount: nextAmount,
            requestId,
            confirmedAt: new Date(),
            confirmedBy: actor.userId,
          })
          .where(eq(externalPaymentAttempts.id, duplicateReference.id));
        return { ...duplicateReference, amount: nextAmount, requestId };
      }
      return duplicateReference;
    }
    throw duplicateConsumedReferenceError(
      normalized,
      duplicateReference,
      "تعذّر اعتماد قبض فرق التصحيح",
    );
  }

  const confirmedAt = new Date();
  const inserted = await tx.insert(externalPaymentAttempts).values({
    branchId: input.branchId,
    channel: input.channel,
    paymentMethod: input.method,
    amount: toDbMoney(amount),
    providerCode: providerCodeFor(input),
    accountReference: accountReferenceFor(input),
    deviceId,
    externalReference: reference,
    normalizedReference: normalized,
    state: "CONFIRMED",
    requestId,
    createdBy: actor.userId,
    confirmedBy: actor.userId,
    confirmedAt,
  });
  const id = extractInsertId(inserted);
  const row = (
    await tx.select().from(externalPaymentAttempts)
      .where(eq(externalPaymentAttempts.id, id)).limit(1)
  )[0];
  if (!row) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: appErrorMessage({
        what: "تعذّر اعتماد قبض فرق التصحيح",
        why: "لم يمكن استرجاع إثبات الدفع بعد تسجيله داخل المعاملة",
        doThis: "تحقّق من حالة جهاز الدفع ثم أعد الاعتماد؛ لم تُحفظ الفاتورة البديلة",
      }),
    });
  }
  return row;
}

/** انتقال INITIATED→CONFIRMED مسجّل في الخادم؛ لا يغيّر الفاتورة أو الدفتر بعد. */
export async function confirmExternalPaymentAttempt(
  input: { attemptId: number; branchId: number; channel: PosExternalPaymentChannel; deviceId: string;
    verificationPolicy?: ExternalPaymentVerificationPolicy;
    businessBinding?: ExternalPaymentBusinessBinding | null;
  },
  actor: Actor,
) {
  // لا يجوز تحويل مرجعٍ ذاتي الإدخال إلى CONFIRMED مهما كان الدور.
  assertPosPaymentMethodEnabled("CARD");
  return withTx(async (tx) => {
    const row = (await tx
      .select()
      .from(externalPaymentAttempts)
      .where(eq(externalPaymentAttempts.id, input.attemptId))
      .for("update")
      .limit(1))[0];
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({
      what: "تعذّر تأكيد الدفع الخارجي",
      why: `لا إثباتَ دفعٍ بالرقم ${input.attemptId} في السجلّ — يبدو أنّ الشاشة تحمل محاولةً قديمة`,
      doThis: "أعِد تحميل شاشة الكاشير، ثمّ أدخِل مرجع العملية واضغط «تأكيد نجاح الدفع لدى المزوّد» من جديد",
    }),
      });
    if (Number(row.branchId) !== input.branchId || row.channel !== input.channel) {
      throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({
        what: "تعذّر تأكيد الدفع الخارجي",
        why: "الإثبات فُتح على فرعٍ أو شاشةٍ أخرى، ولا يعبر بينهما كي لا يُنسَب قبضُ فرعٍ إلى غيره",
        doThis: "أكّده من الفرع والشاشة اللذين فُتح منهما، أو أكّد دفعاً جديداً هنا بمرجع عمليةٍ جديد",
      }),
      });
    }
    const policy = assertVerificationBinding(row, input);
    if (policy === "INDEPENDENT_APPROVAL") {
      if (Number(row.createdBy) === actor.userId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر اعتماد محاولة تحصيل القسط",
            why: "أنت من فتح المحاولة، وفصلُ المهام يوجب أن يعتمدها موظّفٌ آخر شهدَ نجاح العملية",
            doThis: "اطلب من زميلٍ مخوَّل أن يعتمد المحاولة من شاشة خطة الأقساط ثمّ يُتمّ السداد من حسابه",
          }),
        });
      }
    } else if (Number(row.createdBy) !== actor.userId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر تأكيد الدفع الخارجي",
          why: "الإثبات فتحه كاشيرٌ آخر، والتأكيدُ شهادةٌ على نجاح العملية يوقّعها من فتحها",
          doThis: "اطلب من الكاشير الذي فتحه أن يؤكّده ويُتمّ البيع، أو ألغِ العملية على الجهاز وأعِدها من شاشتك بمرجعٍ جديد",
        }),
      });
    }
    if (row.deviceId !== input.deviceId.trim()) {
      throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({
        what: "تعذّر تأكيد الدفع الخارجي",
        why: "الإثبات مقفولٌ على الجهاز الذي مُرِّرت عليه العملية، والتأكيد يجري الآن من جهازٍ آخر",
        doThis: "أكمِل التأكيد والبيع من الجهاز الذي فُتح عليه الإثبات؛ وإن كان معطّلاً فألغِ العملية عليه وأعِدها من هنا بمرجعٍ جديد",
      }),
      });
    }
    if (row.state === "CONFIRMED") return publicAttempt(row);
    if (row.requestId.endsWith(":card")) {
      const digitalClientReqId = row.requestId.slice(0, -5);
      const [closedIntent] = await tx
        .select({ status: digitalSaleIntents.status })
        .from(digitalSaleIntents)
        .where(eq(digitalSaleIntents.clientRequestId, digitalClientReqId))
        .for("update")
        .limit(1);
      if (closedIntent && ["CANCELLED", "EXPIRED", "WRITTEN_OFF", "FINALIZED"].includes(closedIntent.status)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر تأكيد الدفع الخارجي",
            why: "أمر البيع الرقمي المرتبط بهذا الطلب أُغلق مسبقاً قبل تأكيد البطاقة",
            doThis: "لا تُعد تمرير البطاقة؛ راجع إيصال الجهاز وابدأ عملية جديدة عند عدم السحب",
          }),
        });
      }
    }
    if (row.state !== "INITIATED") {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
        what: "تعذّر تأكيد الدفع الخارجي",
        why: `حالة الإثبات ${row.state} لا INITIATED، والتأكيد لا يقع إلّا على محاولةٍ ما تزال مفتوحة`,
        doThis: "أدخِل مرجع العملية من جديد لتُفتَح محاولةٌ جديدة ثمّ أكّدها؛ ولا تُمرّر البطاقة ثانيةً قبل التحقّق من الجهاز",
      }),
      });
    }
    if (row.invoiceId != null || row.receiptId != null) {
      // الشرط «أو» ⇒ قد يكون أحدُ الرقمين فارغاً: نذكر الموجود وحده بدل طباعة صفرٍ كاذب.
      const consumedOn = row.invoiceId != null
        ? `الفاتورة رقم ${Number(row.invoiceId)}`
        : `الإيصال رقم ${Number(row.receiptId)}`;
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
        what: "تعذّر تأكيد الدفع الخارجي",
        why: `الإثبات استُهلك سلفاً على ${consumedOn}، ولا يُقبض المرجع الواحد مرّتين`,
        doThis: "افتح ذلك المستند وتحقّق أنّه المطلوب؛ وإن كانت عمليةً جديدة فأدخِل مرجعاً جديداً وأكّده",
      }),
      });
    }
    await tx
      .update(externalPaymentAttempts)
      .set({ state: "CONFIRMED", confirmedBy: actor.userId, confirmedAt: new Date(),
      })
      .where(eq(externalPaymentAttempts.id, row.id));
    return publicAttempt({ ...row, state: "CONFIRMED", confirmedBy: actor.userId, confirmedAt: new Date(),
    });
  });
}

/**
 * يقفل محاولة مؤكدة قبل أي كتابة أعمال. صفّ المحاولة يبقى مقفولاً حتى التزام/تراجع معاملة البيع،
 * لذلك لا يستطيع POS وPrintPOS استهلاك المرجع نفسه بالتوازي.
 */
export async function lockConfirmedExternalPaymentAttempt(
  tx: Tx,
  input: ExternalPaymentBindingInput,
  actor: Actor,
): Promise<LockedExternalPaymentAttempt> {
  assertChannelPaymentMethodEnabled(input.channel, input.method);
  if (input.method === "CASH") {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
      what: "تعذّر إتمام القبض النقديّ",
      why: "الطلب وصل نقداً ومعه إثبات دفعٍ خارجيّ، والنقدُ يدخل الدرج مباشرةً بلا جهاز",
      doThis: "إن قبضتَ نقداً فأتمِم البيع بلا تأكيد دفعٍ خارجيّ؛ وإن مرّرتَ البطاقة فاختر «بطاقة» ليُستهلَك إثبات الجهاز مع الإيصال",
    }),
    });
  }
  if (!input.attemptId) {
    // ⚠️ «أكّد الدفع الخارجي قبل إتمام البيع» أوّلَ النصّ: تُطابقه اختبارات fail-closed
    // (`posPaymentFailClosedApi`) بالتعبير النمطيّ — أعِد صياغة ما بعده لا هو.
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
      what: "أكّد الدفع الخارجي قبل إتمام البيع",
      why: `طريقة ${paymentMethodCompact(input.method)} مفتوحةٌ للقبض، لكنّ هذا البيع وصل بلا إثباتٍ مؤكَّدٍ من جهاز الدفع يُستهلَك مع الإيصال`,
      doThis: "أدخِل «مرجع العملية» واضغط «تأكيد نجاح الدفع لدى المزوّد» حتى تظهر «الدفع مؤكّد خادمياً»، ثمّ أتمِم البيع",
    }),
    });
  }
  const row = (await tx
    .select()
    .from(externalPaymentAttempts)
    .where(eq(externalPaymentAttempts.id, input.attemptId))
    .for("update")
    .limit(1))[0];
  if (!row) throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
    what: "تعذّر إتمام البيع",
    why: `الإثبات المُرفَق بالبيع (رقم ${input.attemptId}) غير موجودٍ في السجلّ`,
    doThis: "أعِد تحميل شاشة الكاشير وأكّد الدفع من جديد قبل إتمام البيع — ولا تُمرّر البطاقة ثانيةً قبل التحقّق من الجهاز",
  }),
    });
  if (Number(row.branchId) !== input.branchId || row.channel !== input.channel) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذّر إتمام البيع بهذا الإثبات",
      why: "الإثبات فُتح على فرعٍ أو شاشةٍ أخرى، ولا يعبر بينهما كي لا يُنسَب قبضُ فرعٍ إلى غيره",
      doThis: "أتمِم البيع من الفرع والشاشة اللذين أُكّد فيهما الدفع، أو أكّد دفعاً جديداً هنا بمرجع عمليةٍ جديد",
    }),
    });
  }
  const verificationPolicy = assertVerificationBinding(row, input);
  if (row.paymentMethod !== input.method) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذّر إتمام البيع",
      why: `الإثبات مؤكَّدٌ على «${paymentMethodCompact(row.paymentMethod)}» والبيع يُتمّ بـ«${paymentMethodCompact(input.method)}» — والقبضُ يُنسَب إلى طريقته لا إلى ما يُختار في الشاشة`,
      doThis: "اختر في الشاشة الطريقة التي أُكّد بها الدفع فعلاً؛ وإن كانت الطريقة الأخرى هي الصحيحة فألغِ العملية على الجهاز وأعِدها بها ثمّ أكّد",
    }),
    });
  }
  if (!money(row.amount).eq(money(input.amount))) {
    // فرقٌ باتّجاهه: الكاشير يحتاج أن يعرف أيّ الرقمين يُصحَّح، لا أنّهما «لا يتطابقان».
    const gap = money(input.amount).minus(money(row.amount));
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذّر إتمام البيع",
      why: `الإثبات مؤكَّدٌ على ${money(row.amount).toFixed(2)} والبيع يطلب ${money(input.amount).toFixed(2)} — الفرق ${gap.abs().toFixed(2)} ${gap.gt(0) ? "زيادةً في البيع" : "نقصاً عن الجهاز"}`,
      doThis: "إن كان الصحيح ما على الجهاز فصحّح مبلغ البيع ليطابقه؛ وإلّا ألغِ العملية على الجهاز وأعِد تمريرها بالمبلغ الصحيح ثمّ أكّد من جديد",
    }),
    });
  }
  if ((row.deviceId ?? null) !== (input.deviceId?.trim() || null)) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذّر إتمام البيع",
      why: "الإثبات مقفولٌ على الجهاز الذي مُرِّرت عليه العملية، والبيع يُتمّ الآن من جهازٍ آخر",
      doThis: "أتمِم البيع من الجهاز الذي أُكّد عليه الدفع؛ وإن تعذّر فألغِ العملية على جهاز الدفع وأعِدها من هذا الجهاز بمرجعٍ جديد",
    }),
    });
  }
  if (row.state !== "CONFIRMED" || row.confirmedAt == null) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
      what: "تعذّر إتمام البيع — الدفع الخارجي غير مؤكّد بعد",
      why: `الطريقة نفسها مفتوحةٌ للقبض، والناقصُ شهادةُ نجاح العملية لدى المزوّد: حالة الإثبات ${row.state} لا CONFIRMED`,
      doThis: "اضغط «تأكيد نجاح الدفع لدى المزوّد» بعد ظهور العملية ناجحةً على الجهاز، ثمّ أتمِم البيع",
    }),
    });
  }
  if (row.invoiceId != null || row.receiptId != null || row.consumedAt != null) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذّر إتمام البيع بهذا الإثبات",
      why: row.invoiceId != null
        ? `الإثبات استُهلك في الفاتورة رقم ${Number(row.invoiceId)}، والمرجع الواحد يُقبض مرّةً واحدة`
        : "الإثبات مُعلَّمٌ مستهلَكاً في بيعٍ سابق، والمرجع الواحد يُقبض مرّةً واحدة",
      doThis: "افتح البيع السابق وتحقّق أنّه هو المطلوب؛ وإن كانت عمليةً جديدة فمرّرها على الجهاز وأكّدها بمرجعٍ جديد",
    }),
    });
  }
  const linkedIntent = (await tx
    .select({ id: digitalSaleIntents.id })
    .from(digitalSaleIntents)
    .where(eq(digitalSaleIntents.externalPaymentAttemptId, row.id))
    .limit(1))[0];
  if (linkedIntent && Number(linkedIntent.id) !== input.digitalSaleIntentId) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذّر إتمام البيع بهذا الإثبات",
      why: `الإثبات محجوزٌ لبيع بطاقاتٍ رقمية آخر (نيّة رقم ${Number(linkedIntent.id)})، ولا يُصرَف إلّا عليه`,
      doThis: "أكمِل بيع البطاقات الرقمية المرتبط به من شاشة البطاقات، أو أكّد دفعاً جديداً لهذا البيع بمرجعٍ جديد",
    }),
    });
  }
  if (input.digitalSaleIntentId != null && (!linkedIntent || Number(linkedIntent.id) !== input.digitalSaleIntentId)) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذّر إصدار البطاقات الرقمية",
      why: `الإثبات المؤكَّد ليس المربوط بنيّة البيع الرقميّ رقم ${input.digitalSaleIntentId} — والربطُ بينهما أحاديٌّ كي لا تُصرَف كروتٌ بقبضٍ يخصّ بيعاً آخر`,
      doThis: "افتح النيّة من شاشة البطاقات الرقمية واستعمل إثباتها المرتبط بها؛ وإن ضاع الربط فأبلِغ المدير لإنقاذ النيّة",
    }),
    });
  }
  // إنقاذ نيّة رقمية NEEDS_REVIEW ينفّذه مدير بعد إصدار الكروت. الربط الفريد بالنيّة
  // هو التفويض هنا؛ نبقي createdBy/confirmedBy الأصليين ولا ننسب التأكيد إلى المدير.
  const trustedDigitalRecovery = input.digitalSaleIntentId != null
    && linkedIntent != null
    && Number(linkedIntent.id) === input.digitalSaleIntentId
    && (actor.role === "admin" || actor.role === "manager");
  assertAttemptActorAuthority(
    row,
    verificationPolicy,
    actor,
    trustedDigitalRecovery,
    input.authorizedAttemptOwnerUserId,
  );
  return row;
}

/** بصمة idempotency: نفس المفتاح لا يجوز أن يعيد فاتورةً بمحاولة أخرى. */
export async function assertExternalPaymentReplay(
  tx: Tx,
  invoiceId: number,
  input: ExternalPaymentBindingInput,
  actor: Actor,
  expectedReceiptId?: number | null,
): Promise<void> {
  assertChannelPaymentMethodEnabled(input.channel, input.method);
  if (input.method === "CASH") {
    if (input.attemptId != null) throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذّر إعادة إرسال البيع النقديّ",
      why: "الفاتورة الأصلية نقديةٌ بلا إثباتٍ خارجيّ، والإعادة وصلت ومعها إثبات دفع — فالمفتاح الواحد يصف بيعَين مختلفَين",
      doThis: "أعِد تحميل الشاشة واقرأ حالة الفاتورة الأصلية أوّلاً؛ وإن أردتَ قبضاً بالبطاقة فسجّله دفعةً على تلك الفاتورة لا بيعاً جديداً",
    }),
      });
    return;
  }
  // ⚠️ «أكّد الدفع الخارجي» أوّلَ النصّ: يُطابقه `nonCashScreensEnabled` بالتعبير النمطيّ.
  if (!input.attemptId) throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
    what: "أكّد الدفع الخارجي قبل إعادة المحاولة",
    why: "الإعادة وصلت بلا رقم الإثبات، والمقارنةُ مع البيع الأصليّ تجري على الإثبات نفسه لا على المبلغ وحده",
    doThis: "أعِد تحميل الشاشة لتسترجع إثبات العملية الأصليّ ثمّ أعِد الإرسال — ولا تُمرّر البطاقة ثانيةً قبل ذلك",
  }),
    });
  const row = (await tx
    .select()
    .from(externalPaymentAttempts)
    .where(eq(externalPaymentAttempts.id, input.attemptId))
    .limit(1))[0];
  const [digitalSettlement] = row && input.digitalSaleIntentId != null ? await tx.select().from(digitalIntentSettlements)
    .where(and(eq(digitalIntentSettlements.intentId, input.digitalSaleIntentId), eq(digitalIntentSettlements.invoiceId, invoiceId)))
    .limit(1) : [];
  const validDigitalSettlement = digitalSettlement?.status === "COMPLETED" && digitalSettlement.approvedBy != null
    && digitalSettlement.collectionReceiptId === row?.receiptId && row?.invoiceId == null
    && money(digitalSettlement.capturedAmount).eq(row.amount) && !input.allocationReceiptIds?.length;
  if (!row ||
    row.state !== "CONFIRMED" ||
    row.confirmedAt == null ||
    row.consumedAt == null ||
    (!validDigitalSettlement && Number(row.invoiceId) !== invoiceId) || row.receiptId == null) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: `تعذّر إعادة إرسال البيع (تعارض idempotency على الفاتورة ${invoiceId})`,
      why: "الإثبات المُرفَق ليس الذي قُبض به البيع الأصليّ، أو لم يُستهلَك عليه بعد",
      doThis: "أعِد تحميل الشاشة واقرأ الفاتورة من قائمة المبيعات: إن كانت مسجَّلةً فلا تُعِد الإرسال، وإلّا فابدأ بيعاً جديداً بإثباتٍ جديد",
    }),
    });
  }
  if (
    expectedReceiptId != null &&
    Number(row.receiptId) !== Number(expectedReceiptId)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: `تعذّر إعادة إرسال البيع (تعارض idempotency على الفاتورة ${invoiceId})`,
        why: `الإثبات مرتبطٌ بالإيصال رقم ${Number(row.receiptId)} بينما المتوقَّع لهذه الإعادة الإيصال رقم ${Number(expectedReceiptId)}`,
        doThis: "افتح الفاتورة من قائمة المبيعات وراجع إيصالها قبل أيّ إعادة، وأبلِغ مسؤول النظام برقمَي الإيصال إن اختلفا فعلاً",
      }),
    });
  }
  const receipt = (
    await tx
      .select({
        id: receipts.id,
        invoiceId: receipts.invoiceId,
        amount: receipts.amount,
        paymentMethod: receipts.paymentMethod,
        referenceNumber: receipts.referenceNumber,
      })
      .from(receipts)
      .where(eq(receipts.id, Number(row.receiptId)))
      .limit(1)
  )[0];
  const allocated = input.allocationReceiptIds?.length
    ? await tx
        .select()
        .from(receipts)
        .where(inArray(receipts.id, input.allocationReceiptIds))
    : null;
  const allocatedAmount = allocated?.reduce(
    (sum, r) => sum.plus(money(r.amount)),
    money("0"),
  );
  const validAllocations =
    allocated &&
    allocated.length === new Set(input.allocationReceiptIds).size &&
    allocated.every(
      (r) =>
        Number(r.invoiceId) === invoiceId &&
        r.direction === "IN" &&
        r.paymentMethod === row.paymentMethod &&
        r.status === "COMPLETED" &&
        (r.referenceNumber === row.externalReference ||
          r.internalNote ===
            JSON.stringify({
              externalPaymentReference: row.externalReference,
              externalPaymentAttemptId: Number(row.id),
            })),
    ) &&
    allocated.some((r) => Number(r.id) === Number(row.receiptId));
  if (
    !receipt ||
    (validDigitalSettlement ? receipt.invoiceId != null : Number(receipt.invoiceId) !== invoiceId) ||
    receipt.paymentMethod !== row.paymentMethod ||
    !(allocated
      ? validAllocations && allocatedAmount!.eq(money(row.amount))
      : money(receipt.amount).eq(money(row.amount))) ||
    !(allocated
      ? validAllocations
      : (receipt.referenceNumber?.trim() || null) ===
        row.externalReference.trim())
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: `تعذّر إعادة إرسال البيع (تعارض idempotency على الفاتورة ${invoiceId})`,
        why: "إيصال الفاتورة لا يطابق الإثبات في فاتورته أو طريقته أو مبلغه أو مرجعه",
        doThis: "افتح الفاتورة وراجع إيصالها؛ ولا تُعِد الإرسال قبل أن يفحص مسؤول النظام سبب الاختلاف",
      }),
    });
  }
  if (
    Number(row.branchId) !== input.branchId || row.channel !== input.channel || row.paymentMethod !== input.method || !money(row.amount).eq(money(input.amount))) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: `تعذّر إعادة إرسال البيع (تعارض idempotency على الفاتورة ${invoiceId})`,
      why: `بيانات هذه الإعادة تخالف البيع الأصليّ: المسجَّل ${paymentMethodCompact(row.paymentMethod)} بمبلغ ${money(row.amount).toFixed(2)}، والوارد ${paymentMethodCompact(input.method)} بمبلغ ${money(input.amount).toFixed(2)}`,
      doThis: "أعِد تحميل الشاشة واقرأ الفاتورة الأصلية؛ ولبيعٍ مختلف ابدأ عمليةً جديدة بمفتاحٍ وإثباتٍ جديدين",
    }),
    });
  }
  const verificationPolicy = assertVerificationBinding(row, input);
  if (row.deviceId !== (input.deviceId?.trim() || null)) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: `تعذّر إعادة إرسال البيع (تعارض idempotency على الفاتورة ${invoiceId})`,
      why: "الإعادة وصلت من جهازٍ غير الذي مُرِّر عليه الدفع في البيع الأصليّ",
      doThis: "أعِد الإرسال من الجهاز الأصليّ؛ وإن كان معطّلاً فافتح الفاتورة من قائمة المبيعات وتأكّد من تسجيلها بدل إعادة الإرسال",
    }),
    });
  }
  let linkedIntentId: number | null = null;
  if (input.digitalSaleIntentId != null) {
    const linkedIntent = (await tx
      .select({ id: digitalSaleIntents.id })
      .from(digitalSaleIntents)
      .where(eq(digitalSaleIntents.externalPaymentAttemptId, row.id))
      .limit(1))[0];
    if (!linkedIntent || Number(linkedIntent.id) !== input.digitalSaleIntentId) {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
        what: "تعذّر إعادة إرسال بيع البطاقات الرقمية (تعارض idempotency)",
        why: `الإثبات ليس المربوط بنيّة البيع الرقميّ رقم ${input.digitalSaleIntentId}`,
        doThis: "افتح النيّة من شاشة البطاقات الرقمية وأكمِلها بإثباتها المرتبط — ولا تُصدَر كروتٌ بإثباتٍ يخصّ بيعاً آخر",
      }),
      });
    }
    linkedIntentId = Number(linkedIntent.id);
  }
  const trustedDigitalRecovery = linkedIntentId != null && (actor.role === "admin" || actor.role === "manager");
  assertAttemptActorAuthority(
    row,
    verificationPolicy,
    actor,
    trustedDigitalRecovery,
    input.authorizedAttemptOwnerUserId,
  );
}

/** A primary charge receipt must prove actual allocation rows and their exact financial entries. */
function isCollectibleFulfillmentCharge(
  charge: typeof fulfillmentCharges.$inferSelect,
): boolean {
  if (charge.status === "APPROVED") return true;
  return (
    charge.status === "COMPLETED" &&
    charge.completedBy != null &&
    charge.completedAt != null &&
    (charge.completionEvidence?.trim().length ?? 0) >= 5
  );
}

async function isUnifiedCheckoutChargeReceiptTx(tx:Tx,receipt:typeof receipts.$inferSelect):Promise<boolean>{
  try {
    const note=JSON.parse(receipt.internalNote??"null"),declared=note?.checkoutChargeCollection;
    if(!declared||typeof declared.sourceHash!=="string"||!/^[a-f0-9]{64}$/.test(declared.sourceHash)||typeof declared.requestId!=="string"||!Array.isArray(declared.allocations))return false;
    const allocated=await tx.select({payment:fulfillmentChargePayments,charge:fulfillmentCharges}).from(fulfillmentChargePayments)
      .innerJoin(fulfillmentCharges,eq(fulfillmentCharges.id,fulfillmentChargePayments.chargeId))
      .where(and(eq(fulfillmentChargePayments.receiptId,receipt.id),eq(fulfillmentChargePayments.kind,"COLLECTION"))).for("update");
    if(!allocated.length||declared.allocations.length!==allocated.length||receipt.partyType!=="CUSTOMER")return false;
    const total=allocated.reduce((sum,row)=>sum.plus(money(row.payment.amount)),money("0"));
    if(!total.eq(receipt.amount)||declared.allocatedAmount!==total.toFixed(2))return false;
    const entries=await tx.select().from(accountingEntries).where(and(eq(accountingEntries.receiptId,receipt.id),eq(accountingEntries.entryType,"PAYMENT_IN")));
    if(entries.length!==allocated.length)return false;
    for(const {payment,charge} of allocated){
      const link=declared.allocations.find((row:{paymentId?:number})=>row.paymentId===payment.id);
      const entry=entries.find(row=>row.dedupeKey===`CHECKOUT_CHARGE:${charge.id}:R:${receipt.id}`);
      if(!link||link.chargeId!==charge.id||link.receiptId!==receipt.id||!money(link.amount).eq(payment.amount)||!money(payment.amount).gt(0)
        ||payment.branchId!==receipt.branchId||charge.branchId!==receipt.branchId||payment.createdBy!==receipt.createdBy||payment.sourceHash!==declared.sourceHash
        ||charge.customerId!==receipt.partyId||!isCollectibleFulfillmentCharge(charge)||charge.category==="SHOP_EXPENSE"
        ||(money(charge.externalCost).gt(0)&&charge.createdBy===charge.approvedBy)
        ||!entry||entry.branchId!==receipt.branchId||entry.customerId!==charge.customerId||entry.createdBy!==receipt.createdBy||!money(entry.amount).eq(payment.amount))return false;
      if(charge.customerId==null){
        if(charge.status!=="COMPLETED"||charge.category!=="SERVICE"||!money(charge.externalCost).isZero()||!money(charge.paidAmount).eq(charge.amount)||charge.createdBy!==receipt.createdBy||charge.approvedBy!==charge.createdBy||charge.completedBy!==charge.createdBy
          ||charge.payeeSupplierId!=null||charge.payeePartyId!=null||charge.payeeUserId!=null||charge.payeeName!=null||!money(entry.revenue).eq(payment.amount))return false;
        const [audit]=await tx.select({proof:auditLogs.newValue}).from(auditLogs).where(and(eq(auditLogs.action,"delivery.fulfillment.charges.checkoutService"),eq(auditLogs.entityId,String(charge.id)),eq(auditLogs.userId,charge.createdBy))).limit(1);
        const policy=typeof audit?.proof==="string"?JSON.parse(audit.proof):audit?.proof;
        if(!policy||typeof policy!=="object"||!("policy" in policy)||policy.policy!=="SERVICE_ZERO_EXTERNAL_COST_V1"
          ||!("actorUserId" in policy)||policy.actorUserId!==charge.createdBy||!("branchId" in policy)||policy.branchId!==receipt.branchId
          ||!("cap" in policy)||typeof policy.cap!=="string"||!("operationAmount" in policy)||typeof policy.operationAmount!=="string"
          ||!money(policy.cap).gt(0)||money(policy.operationAmount).gt(policy.cap)||money(charge.amount).gt(policy.operationAmount))return false;
      }else if(!money(entry.revenue).isZero())return false;
    }
    return true;
  }catch(err){rethrowIfTransactionFatal(err);return false;}
}

/** يُستهلك الصف المقفول في نفس معاملة invoice+receipt+ledger؛ أي فشل لاحق يعيد الأربعة معاً. */
export async function bindExternalPaymentAttempt(
  tx: Tx,
  attemptId: number,
  invoiceId: number | null,
  receiptId: number,
): Promise<void> {
  const receipt = (await tx.select().from(receipts).where(eq(receipts.id,receiptId)).for("update").limit(1))[0];
  const proof = (await tx.select().from(externalPaymentAttempts).where(eq(externalPaymentAttempts.id,attemptId)).for("update").limit(1))[0];
  const workOrder = invoiceId == null && receipt?.workOrderId != null
    ? (await tx.select({branchId:workOrders.branchId}).from(workOrders).where(eq(workOrders.id,Number(receipt.workOrderId))).limit(1))[0] : null;
  let realChargeCollection = false;
  let realDigitalCollection = false;
  let realDeliveryCollection = false;
  let realVoucherCollection = false;
  if (invoiceId == null && receipt && proof) {
    const [source] = await tx.select({ settlement: digitalIntentSettlements, intent: digitalSaleIntents })
      .from(digitalIntentSettlements).innerJoin(digitalSaleIntents, eq(digitalSaleIntents.id, digitalIntentSettlements.intentId))
      .where(eq(digitalIntentSettlements.collectionReceiptId, receiptId)).for("update").limit(1);
    const [entry] = source ? await tx.select().from(accountingEntries).where(and(
      eq(accountingEntries.receiptId, receiptId), eq(accountingEntries.entryType, "PAYMENT_IN"),
      eq(accountingEntries.dedupeKey, `DIGITAL:HOLD:${source.intent.id}`))).limit(1) : [];
    realDigitalCollection = source != null && source.settlement.approvedBy != null
      && source.intent.externalPaymentAttemptId === attemptId && source.intent.branchId === receipt.branchId
      && source.intent.paymentMethod === proof.paymentMethod && money(source.intent.expectedTotal).eq(receipt.amount)
      && money(source.settlement.capturedAmount).eq(receipt.amount) && money(proof.amount).eq(receipt.amount)
      && entry != null && entry.invoiceId == null && entry.customerId == null && money(entry.amount).eq(receipt.amount);
  }
  if (invoiceId == null && receipt && receipt.workOrderId == null) {
    const allocations = await tx.select({payment:fulfillmentChargePayments,charge:fulfillmentCharges})
      .from(fulfillmentChargePayments).innerJoin(fulfillmentCharges,eq(fulfillmentCharges.id,fulfillmentChargePayments.chargeId))
      .where(and(eq(fulfillmentChargePayments.receiptId,receiptId),eq(fulfillmentChargePayments.kind,"COLLECTION")))
      .orderBy(fulfillmentCharges.id,fulfillmentChargePayments.id).for("update");
    const allocated = allocations.reduce((sum,r)=>sum.plus(money(r.payment.amount)),money("0"));
    const excess = money(receipt.amount).minus(allocated);
    const entry = (await tx.select().from(accountingEntries).where(and(eq(accountingEntries.receiptId,receiptId),
      eq(accountingEntries.dedupeKey,`FULFILLMENT_CHARGE_COLLECTION:R:${receiptId}`),eq(accountingEntries.entryType,"PAYMENT_IN"))).limit(1))[0];
    let declared:
      | {allocatedAmount?:string;excessLiabilityAmount?:string}|undefined;
    try { const note:unknown=JSON.parse(receipt.internalNote??"null");
      if(note&&typeof note==="object"&&"fulfillmentChargeCollection" in note)declared=note.fulfillmentChargeCollection as typeof declared;
    } catch { /* Missing/malformed allocation evidence fails closed below. */ }
    realChargeCollection = allocations.length>0 && allocated.gt(0) && excess.gte(0)
      && receipt.partyType==="CUSTOMER" && receipt.partyId!=null
      && allocations.every(
        (r) =>money(r.payment.amount).gt(0)&&r.payment.branchId===receipt.branchId
        &&r.charge.branchId===receipt.branchId&&r.charge.customerId===receipt.partyId
        &&isCollectibleFulfillmentCharge(r.charge)&&r.charge.category!=="SHOP_EXPENSE")
      && entry!=null&&entry.branchId===receipt.branchId&&entry.customerId===receipt.partyId&&money(entry.amount).eq(money(receipt.amount))
      && declared?.allocatedAmount===allocated.toFixed(2)&&declared?.excessLiabilityAmount===excess.toFixed(2)
      && (!excess.gt(0)||entry.notes?.includes(`فائض أمانة عميل ${excess.toFixed(2)}`)===true);
    if(!realChargeCollection)realChargeCollection=await isUnifiedCheckoutChargeReceiptTx(tx,receipt);
    if (
      !realChargeCollection &&
      proof &&
      receipt.partyType === "OTHER" &&
      money(proof.amount).eq(money(receipt.amount))
    ) {
      let deliveryMeta:
        | { kind?: string; partyId?: number; remittanceId?: number | null }
        | undefined;
      try {
        const parsed: unknown = JSON.parse(receipt.internalNote ?? "null");
        if (parsed && typeof parsed === "object" && "deliveryCollection" in parsed) {
          deliveryMeta = (parsed as { deliveryCollection?: typeof deliveryMeta })
            .deliveryCollection;
        }
      } catch {
        /* Malformed delivery metadata fails closed */
      }
      if (
        deliveryMeta?.kind === "REMITTANCE" &&
        typeof deliveryMeta.remittanceId === "number" &&
        typeof deliveryMeta.partyId === "number"
      ) {
        const [rm] = await tx
          .select({
            id: deliveryRemittances.id,
            branchId: deliveryRemittances.branchId,
            partyId: deliveryRemittances.partyId,
            remittanceNumber: deliveryRemittances.remittanceNumber,
          })
          .from(deliveryRemittances)
          .where(eq(deliveryRemittances.id, deliveryMeta.remittanceId))
          .limit(1);
        realDeliveryCollection =
          rm != null &&
          Number(rm.branchId) === Number(receipt.branchId) &&
          Number(rm.partyId) === deliveryMeta.partyId &&
          rm.remittanceNumber === receipt.referenceNumber;
      } else if (
        deliveryMeta?.kind === "BALANCE_SETTLE" &&
        typeof deliveryMeta.partyId === "number" &&
        receipt.referenceNumber === `DLV-SETTLE-${deliveryMeta.partyId}`
      ) {
        const [dp] = await tx
          .select({ id: deliveryParties.id, branchId: deliveryParties.branchId })
          .from(deliveryParties)
          .where(eq(deliveryParties.id, deliveryMeta.partyId))
          .limit(1);
        realDeliveryCollection =
          dp != null &&
          (dp.branchId == null || Number(dp.branchId) === Number(receipt.branchId));
      }
    }
    if (
      !realChargeCollection &&
      !realDeliveryCollection &&
      proof &&
      receipt.voucherNumber != null &&
      money(proof.amount).eq(money(receipt.amount))
    ) {
      const [vEntry] = await tx
        .select({
          branchId: accountingEntries.branchId,
          amount: accountingEntries.amount,
        })
        .from(accountingEntries)
        .where(
          and(
            eq(accountingEntries.receiptId, receiptId),
            eq(accountingEntries.entryType, "PAYMENT_IN"),
          ),
        )
        .limit(1);
      realVoucherCollection =
        vEntry != null &&
        Number(vEntry.branchId) === Number(receipt.branchId) &&
        money(vEntry.amount).eq(money(receipt.amount));
    }
  }
  if (!receipt || !proof || receipt.direction !== "IN" || receipt.status !== "COMPLETED" || receipt.approvalStatus !== "APPROVED"
    || receipt.paymentMethod !== proof.paymentMethod || Number(receipt.branchId) !== Number(proof.branchId)
    || (invoiceId != null ? Number(receipt.invoiceId) !== invoiceId : receipt.invoiceId != null || (!realDigitalCollection && !realChargeCollection && !realDeliveryCollection && !realVoucherCollection && (!workOrder || Number(workOrder.branchId) !== Number(proof.branchId))))) {
    throw feeTenderError("رأس إثبات القبض يجب أن يرتبط بإيصال منفذ من نفس الفرع والوسيلة ومصدر فاتورة أو أمر شغل أو تخصيص أجور حقيقي");
  }
  const result: any = await tx
    .update(externalPaymentAttempts)
    .set({ invoiceId, receiptId, consumedAt: new Date() })
    .where(and(
      eq(externalPaymentAttempts.id, attemptId),
      eq(externalPaymentAttempts.state, "CONFIRMED"),
      sql`${externalPaymentAttempts.invoiceId} IS NULL`,
      sql`${externalPaymentAttempts.receiptId} IS NULL`,
    ),
    );
  if (Number(result?.[0]?.affectedRows ?? result?.affectedRows ?? 0) !== 1) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذّر ربط القبض بالفاتورة — تراجعت العملية بالكامل",
      why: `الإثبات رقم ${attemptId} لم يعد قابلاً للاستهلاك مرّةً واحدة (استُهلك بالتوازي أو تغيّرت حالته أثناء الحفظ)`,
      doThis: "أعِد تحميل الشاشة وتحقّق من قائمة المبيعات أنّ الفاتورة لم تُسجَّل — ولا تُمرّر البطاقة ثانيةً قبل ذلك",
    }),
    });
  }
}

/**
 * منفذ الاستهلاك الحاكم لكل قبضٍ غير نقديّ في نواة المبيعات.
 *
 * يقفل المحاولة المؤكدة ويتحقق من الفرع/القناة/الطريقة/المبلغ/الجهاز/الفاعل، ثم يترك
 * للكاتب المالي إنشاء الفاتورة والإيصال داخل **المعاملة نفسها**، وأخيراً يربط المحاولة
 * بالإيصال مرةً واحدة. أي فشل في الكاتب أو الربط يُرجع القبض والفاتورة والقيد معاً.
 */
export async function consumeConfirmedExternalPaymentAttemptTx<T>(
  tx: Tx,
  input: ExternalPaymentBindingInput,
  actor: Actor,
  consume: (attempt: LockedExternalPaymentAttempt) => Promise<{
    invoiceId: number;
    receiptId: number;
    value: T;
  }>,
): Promise<T> {
  const attempt = await lockConfirmedExternalPaymentAttempt(
    tx,
    input,
    actor,
  );
  const consumed = await consume(attempt);
  await bindExternalPaymentAttempt(
    tx,
    Number(attempt.id),
    consumed.invoiceId,
    consumed.receiptId,
  );
  return consumed.value;
}

function coreSaleInput(
  input: ConfirmedPosSaleInput,
  reference?: string,
  referencesByLegIndex?: ReadonlyMap<number, string>,
): CreateSaleInput {
  const {
    requireExternalPaymentAttempt: _required,
    payment,
    payments,
    ...rest
  } = input;
  const mappedPayments =
    Array.isArray(payments) && payments.length > 0
      ? payments.map((leg, idx) => ({
          amount: leg.amount,
          method: leg.method,
          reference: referencesByLegIndex?.get(idx) ?? leg.reference ?? null,
        }))
      : undefined;
  return {
    ...rest,
    ...(mappedPayments ? { payments: mappedPayments } : {}),
    payment: payment
      ? {
          amount: payment.amount,
          method: payment.method,
          reference: reference ?? payment.reference ?? null,
        }
      : null,
  };
}

/**
 * تركيب قناة POS: التأكيد الخارجي + الفاتورة + الإيصال + الاستهلاك في معاملة واحدة.
 * نواة البيع العامة تبقى قابلةً لمساراتها الداخلية، أمّا الراوتر العام والبطاقات الرقمية فيمران هنا.
 */
/** Server-selected, persisted allocations; the caller owns their locked source documents. */
export async function consumeExternalReceiptAllocationsTx(
  tx: Tx,
  binding: ExternalPaymentBindingInput,
  receiptIds: number[],
  actor: Actor,
): Promise<void> {
  const rows = await tx
    .select()
    .from(receipts)
    .where(inArray(receipts.id, receiptIds))
    .for("update");
  const first = rows.find((r) => Number(r.id) === receiptIds[0]);
  if (
    !first ||
    rows.length !== new Set(receiptIds).size ||
    rows.some(
      (r) =>
        r.direction !== "IN" ||
        r.status !== "COMPLETED" ||
        r.approvalStatus !== "APPROVED" ||
        r.paymentMethod !== binding.method ||
        Number(r.branchId) !== binding.branchId ||
        Number(r.createdBy) !== actor.userId,
    ) ||
    !rows
      .reduce((sum, r) => sum.plus(money(r.amount)), money("0"))
      .eq(money(binding.amount))
  ) {
    throw feeTenderError(
      "إيصالات التخصيص لا تطابق القبض المؤكد في المبلغ أو الوسيلة أو الفرع أو القابض",
    );
  }
  const row = (
    await tx
      .select()
      .from(externalPaymentAttempts)
      .where(eq(externalPaymentAttempts.id, binding.attemptId ?? -1))
      .for("update")
      .limit(1)
  )[0];
  if (row?.consumedAt != null) {
    const policy = assertVerificationBinding(row, binding);
    assertAttemptActorAuthority(row, policy, actor, false);
    if (
      row.state !== "CONFIRMED" ||
      row.confirmedAt == null ||
      row.channel !== binding.channel ||
      Number(row.branchId) !== binding.branchId ||
      row.paymentMethod !== binding.method ||
      row.deviceId !== binding.deviceId?.trim() ||
      !money(row.amount).eq(money(binding.amount)) ||
      Number(row.receiptId) !== Number(first.id) ||
      (row.invoiceId ?? null) !== (first.invoiceId ?? null)
    ) {
      throw feeTenderError(
        "إثبات القبض مستهلك على تخصيص أو جهاز أو مستند مختلف",
      );
    }
  } else {
    const confirmed = await lockConfirmedExternalPaymentAttempt(
      tx,
      binding,
      actor,
    );
    await bindExternalPaymentAttempt(
      tx,
      Number(confirmed.id),
      first.invoiceId ?? null,
      Number(first.id),
    );
  }
  const proof =
    row ??
    (
      await tx
        .select()
        .from(externalPaymentAttempts)
        .where(eq(externalPaymentAttempts.id, binding.attemptId!))
        .limit(1)
    )[0]!;
  for (const receipt of rows) {
    const note = JSON.stringify({
      externalPaymentReference: proof.externalReference,
      externalPaymentAttemptId: Number(proof.id),
    });
    let allocationProof: {externalPaymentReference?:unknown;externalPaymentAttemptId?:unknown}|null=null;
    try { allocationProof=receipt.internalNote?JSON.parse(receipt.internalNote):null; } catch { /* invalid stored proof fails closed below */ }
    if (
      receipt.referenceNumber !== proof.externalReference &&
      !(allocationProof?.externalPaymentReference===proof.externalReference&&allocationProof?.externalPaymentAttemptId===Number(proof.id))
    ) {
      throw feeTenderError("مرجع الإيصال لا يطابق إثبات عملية المزوّد");
    }
    if (receipt.internalNote == null) await tx.update(receipts).set({internalNote:note}).where(eq(receipts.id,Number(receipt.id)));
  }
}

function feeTenderError(why: string): TRPCError {
  return new TRPCError({
    code: "CONFLICT",
    message: appErrorMessage({
      what: "تعذّر تخصيص قبض أجرة التوصيل",
      why,
      doThis:
        "راجع مبلغ العملية ووسيلة القبض وإثبات نجاحها؛ أعد المحاولة بنفس المفتاح دون تمرير البطاقة ثانية",
    }),
  });
}

/** One external attempt is consumed on its primary receipt; allocations never consume it again. */
async function createConfirmedFeeTenderSaleInTx(
  tx: Tx,
  input: ConfirmedPosSaleInput,
  actor: Actor,
  capability?: typeof DIGITAL_SALE_CAPABILITY,
): Promise<CreateSaleResult> {
  const tender = input.deliveryFeeTender ?? { method: "CASH" as const };
  const legs = input.payments?.length
    ? input.payments
    : input.payment
      ? [input.payment]
      : [];
  const groups = legs.map((leg, idx) => ({
    leg,
    idx,
    fee: false,
    amount: money(leg.amount),
  }));
  const fee = money(input.deliveryFeeHeld!);
  const combined = tender.combinedWithPaymentIndex;
  if (combined != null) {
    const group = groups[combined];
    if (
      !Number.isInteger(combined) ||
      !group ||
      group.leg.method !== tender.method ||
      (tender.externalPaymentAttemptId != null &&
        tender.externalPaymentAttemptId !== group.leg.externalPaymentAttemptId)
    ) {
      throw feeTenderError("تخصيص الأجرة لا يطابق دفعة البضاعة أو إثباتها");
    }
    group.fee = true;
    group.amount = group.amount.plus(fee);
  } else {
    groups.push({
      idx: -1,
      fee: true,
      amount: fee,
      leg: {
        amount: fee.toFixed(2),
        method: tender.method,
        reference: tender.reference,
        externalPaymentAttemptId: tender.externalPaymentAttemptId,
      },
    });
  }
  const ids = new Set<number>();
  for (const group of groups) {
    assertPosPaymentMethodEnabled(group.leg.method);
    if (group.leg.method === "CASH") {
      if (group.leg.externalPaymentAttemptId != null)
        throw feeTenderError("القبض النقدي لا يستهلك إثبات دفع خارجي");
    } else if (group.leg.externalPaymentAttemptId != null) {
      if (ids.has(group.leg.externalPaymentAttemptId))
        throw feeTenderError(
          "إثبات واحد مكرر في تخصيصين مستقلين؛ اربط الأجرة بدفعة البضاعة المشتركة",
        );
      ids.add(group.leg.externalPaymentAttemptId);
    }
  }
  const existing = input.clientRequestId
    ? (
        await tx
          .select({ id: invoices.id })
          .from(invoices)
          .where(eq(invoices.sourceId, input.clientRequestId))
          .limit(1)
      )[0]
    : null;
  const attempts = new Map<number, LockedExternalPaymentAttempt>();
  const refs = new Map<number, string>();
  let feeReference = tender.reference;
  for (const group of [...groups].sort(
    (a, b) =>
      (a.leg.externalPaymentAttemptId ?? 0) -
      (b.leg.externalPaymentAttemptId ?? 0),
  )) {
    if (group.leg.method === "CASH") continue;
    const binding: ExternalPaymentBindingInput = {
      branchId: input.branchId,
      channel: "POS",
      method: group.leg.method,
      amount: group.amount.toFixed(2),
      attemptId: group.leg.externalPaymentAttemptId,
      deviceId:
        group.idx === -1
          ? (tender.externalPaymentDeviceId ?? input.deviceId)
          : input.deviceId,
      digitalSaleIntentId: group.leg.externalPaymentIntentId,
    };
    const attempt = existing
      ? (
          await tx
            .select()
            .from(externalPaymentAttempts)
            .where(eq(externalPaymentAttempts.id, binding.attemptId ?? -1))
            .limit(1)
        )[0]
      : await lockConfirmedExternalPaymentAttempt(tx, binding, actor);
    if (!attempt)
      throw feeTenderError(
        "إثبات القبض مفقود؛ استرجع العملية المؤكدة قبل إعادة الحفظ",
      );
    attempts.set(group.idx, attempt);
    if (group.idx >= 0) refs.set(group.idx, attempt.externalReference);
    if (group.fee) feeReference = attempt.externalReference;
  }
  const core = coreSaleInput(input, refs.get(0), refs);
  if (input.deliveryFeeTender != null)
    core.deliveryFeeTender = {
      ...tender,
      reference: feeReference,
      externalPaymentAttemptId:
        combined != null
          ? legs[combined]?.externalPaymentAttemptId
          : tender.externalPaymentAttemptId,
    };
  const sale = await createSaleInTx(tx, core, actor, capability);
  const preIds = new Set(input.preCollected?.receiptIds ?? []);
  const rows = (
    await tx
      .select()
      .from(receipts)
      .where(
        and(
          eq(receipts.invoiceId, sale.invoiceId),
          eq(receipts.direction, "IN"),
        ),
      )
      .orderBy(receipts.id)
  ).filter((r) => !preIds.has(Number(r.id)));
  const feeRow = rows.find(
    (r) => r.referenceNumber === `DLV-FEE-INV-${sale.invoiceId}`,
  );
  const goodsRows = rows.filter(
    (r) => !r.referenceNumber?.startsWith("DLV-FEE-"),
  );
  if (!feeRow) throw feeTenderError("إيصال أمانة الأجرة غير موجود");
  // The sale keeps noncash in full and returns excess cash as change. Fee money
  // is separate from this goods-only budget, including on idempotent replay.
  const nonCashGoods = legs.reduce((sum, leg) => leg.method === "CASH" ? sum : sum.plus(round2(money(leg.amount))), money(0));
  const cashGoodsBudget = round2(money(sale.total).minus(round2(money(input.preCollected?.amount ?? "0"))).minus(nonCashGoods));
  let cashGoodsRemaining = cashGoodsBudget.gt(0) ? cashGoodsBudget : money(0);
  let goodsReceiptIndex = 0;
  for (const group of groups) {
    let goodsAmount = group.idx >= 0 ? round2(money(group.leg.amount)) : money(0);
    if (group.idx >= 0 && group.leg.method === "CASH") {
      goodsAmount = goodsAmount.lt(cashGoodsRemaining) ? goodsAmount : cashGoodsRemaining;
      cashGoodsRemaining = round2(cashGoodsRemaining.minus(goodsAmount));
    }
    const expectedAmount = group.leg.method === "CASH"
      ? goodsAmount.plus(group.fee ? fee : money(0))
      : group.amount;
    const allocation = [
      ...(goodsAmount.gt(0) ? [goodsRows[goodsReceiptIndex++]] : []),
      ...(group.fee ? [feeRow] : []),
    ];
    if (
      allocation.some(
        (r) =>
          !r ||
          r.paymentMethod !== group.leg.method ||
          r.status !== "COMPLETED",
      ) ||
      !allocation
        .reduce((sum, r) => sum.plus(money(r.amount)), money("0"))
        .eq(expectedAmount)
    ) {
      throw feeTenderError(
        "مجموع الإيصالات المخصصة لا يطابق مبلغ القبض المؤكد أو وسيلته",
      );
    }
    if (group.leg.method === "CASH") continue;
    const attempt = attempts.get(group.idx)!;
    if (sale.idempotentReplay) {
      await assertExternalPaymentReplay(
        tx,
        sale.invoiceId,
        {
          branchId: input.branchId,
          channel: "POS",
          method: group.leg.method,
          amount: group.amount.toFixed(2),
          attemptId: group.leg.externalPaymentAttemptId,
          deviceId:
            group.idx === -1
              ? (tender.externalPaymentDeviceId ?? input.deviceId)
              : input.deviceId,
          digitalSaleIntentId: group.leg.externalPaymentIntentId,
          allocationReceiptIds: allocation.map((r) => Number(r.id)),
        },
        actor,
        Number(allocation[0].id),
      );
    } else {
      await bindExternalPaymentAttempt(
        tx,
        Number(attempt.id),
        sale.invoiceId,
        Number(allocation[0].id),
      );
      const allocationNote = JSON.stringify({externalPaymentReference:attempt.externalReference,externalPaymentAttemptId:Number(attempt.id)});
      for (const allocatedReceipt of allocation) if (allocatedReceipt.internalNote == null) {
        await tx.update(receipts).set({internalNote:allocationNote}).where(eq(receipts.id,Number(allocatedReceipt.id)));
      }
    }
  }
  if (goodsReceiptIndex !== goodsRows.length) throw feeTenderError("عدد إيصالات البضاعة لا يطابق تخصيصات القبض المحتفظ بها");
  return sale;
}

export async function createConfirmedPosSaleInTx(
  tx: Tx,
  input: ConfirmedPosSaleInput,
  actor: Actor,
  capability?: typeof DIGITAL_SALE_CAPABILITY,
  externalChannel: "POS" | "PRINT_POS" = "POS",
): Promise<CreateSaleResult & Partial<CheckoutChargesResult>> {
  if (externalChannel === "PRINT_POS" && (hasCheckoutCharges(input) || money(input.deliveryFeeHeld ?? "0").gt(0))) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
      what: "تعذّر تثبيت بيع الاستقبال الرقمي",
      why: "الطلب يحمل أجوراً أو توصيلاً خارج عقد الكروت المباشر",
      doThis: "افصل الأجور والتوصيل في عملية مستقلة قبل إصدار الكروت",
    }) });
  }
  if (hasCheckoutCharges(input)) {
    const composed = await composeCheckoutChargesInTx(
      tx,
      input,
      actor,
      "POS",
      async (resolved) => {
        const positiveLegs = resolved.payments?.filter((l) => money(l.amount).gt(0));
        const positiveSingle =
          resolved.payment && money(resolved.payment.amount).gt(0)
            ? resolved.payment
            : undefined;
        const core = coreSaleInput({
          ...input,
          ...resolved,
          payment: positiveLegs?.length ? undefined : positiveSingle,
          payments: positiveLegs?.length ? positiveLegs : undefined,
        } as ConfirmedPosSaleInput);
        core.extraChargeExposure = resolved.extraChargeExposure ?? null;
        const result = await createSaleInTx(tx, core, actor, capability);
        const preIds = new Set(input.preCollected?.receiptIds ?? []);
        const receiptIds = (
          await tx
            .select({ id: receipts.id })
            .from(receipts)
            .where(
              and(
                eq(receipts.invoiceId, result.invoiceId),
                eq(receipts.direction, "IN"),
              ),
            )
            .orderBy(receipts.id)
        )
          .map((r) => r.id)
          .filter((id) => !preIds.has(id));
        return { result, receiptIds };
      },
    );
    return {
      ...composed.result,
      checkoutReceipts: composed.checkoutReceipts,
      chargeAllocations: composed.chargeAllocations,
      checkoutPaymentSummary: composed.checkoutPaymentSummary,
    };
  }
  if (money(input.deliveryFeeHeld ?? "0").gt(0)) {
    return createConfirmedFeeTenderSaleInTx(tx, input, actor, capability);
  }
  if (Array.isArray(input.payments) && input.payments.length > 0) {
    for (const leg of input.payments) {
      assertPosPaymentMethodEnabled(leg.method);
      if (leg.method === "CASH" && leg.externalPaymentAttemptId != null) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر إتمام البيع النقديّ",
            why: "الطلب اختار النقد ومعه إثبات دفعٍ خارجيّ، والنقدُ يدخل الدرج مباشرةً بلا جهاز",
            doThis:
              "إن قبضتَ نقداً فأعِد إتمام البيع بلا تأكيد دفعٍ خارجيّ؛ وإن مرّرتَ البطاقة فاختر «بطاقة» ليُستهلَك إثبات الجهاز",
          }),
        });
      }
    }
    const nonCashLegs = input.payments
      .map((leg, idx) => ({ leg, idx }))
      .filter((item) => item.leg.method !== "CASH");
    const seenAttemptIds = new Set<number>();
    for (const { leg } of nonCashLegs) {
      if (leg.externalPaymentAttemptId != null) {
        if (seenAttemptIds.has(leg.externalPaymentAttemptId)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر إتمام الدفع المقسّم",
              why: `إثبات الدفع الخارجي رقم ${leg.externalPaymentAttemptId} مكرّر في أكثر من دفعة داخل نفس الفاتورة`,
              doThis: "أكّد لكل دفعة غير نقدية إثبات عملية مستقلّاً من جهاز الدفع",
            }),
          });
        }
        seenAttemptIds.add(leg.externalPaymentAttemptId);
      }
    }
    if (nonCashLegs.length === 0) {
      return createSaleInTx(tx, coreSaleInput(input), actor, capability);
    }

    const existingInvoice = input.clientRequestId
      ? (
          await tx
            .select({ id: invoices.id })
            .from(invoices)
            .where(eq(invoices.sourceId, input.clientRequestId))
            .limit(1)
        )[0]
      : null;
    const preIds = new Set(input.preCollected?.receiptIds ?? []);
    if (existingInvoice) {
      const replayRefs = new Map<number, string>();
      for (const { leg, idx } of nonCashLegs) {
        if (leg.externalPaymentAttemptId != null) {
          const att = (
            await tx
              .select({
                externalReference: externalPaymentAttempts.externalReference,
              })
              .from(externalPaymentAttempts)
              .where(eq(externalPaymentAttempts.id, leg.externalPaymentAttemptId))
              .limit(1)
          )[0];
          if (att?.externalReference) {
            replayRefs.set(idx, att.externalReference);
          }
        }
      }
      const replay = await createSaleInTx(
        tx,
        coreSaleInput(input, undefined, replayRefs),
        actor,
        capability,
      );
      const replayReceipts = (
        await tx
          .select({ id: receipts.id })
          .from(receipts)
          .where(
            and(
              eq(receipts.invoiceId, replay.invoiceId),
              eq(receipts.direction, "IN"),
              sql`${receipts.paymentMethod} <> 'CASH'`,
            ),
          )
          .orderBy(receipts.id)
      ).filter((r) => !preIds.has(Number(r.id)));
      for (let i = 0; i < nonCashLegs.length; i++) {
        const { leg } = nonCashLegs[i];
        const expectedReceiptId = replayReceipts[i]
          ? Number(replayReceipts[i].id)
          : -1;
        await assertExternalPaymentReplay(
          tx,
          replay.invoiceId,
          {
            branchId: input.branchId,
            channel: externalChannel,
            method: leg.method,
            amount: leg.amount,
            attemptId: leg.externalPaymentAttemptId,
            deviceId: input.deviceId,
            digitalSaleIntentId: leg.externalPaymentIntentId,
          },
          actor,
          expectedReceiptId,
        );
      }
      return replay;
    }

    const lockedByLegIndex = new Map<number, LockedExternalPaymentAttempt>();
    const refsByLegIndex = new Map<number, string>();
    const sortedNonCashLegs = [...nonCashLegs].sort(
      (a, b) =>
        (a.leg.externalPaymentAttemptId ?? 0) -
        (b.leg.externalPaymentAttemptId ?? 0),
    );
    for (const { leg, idx } of sortedNonCashLegs) {
      const attempt = await lockConfirmedExternalPaymentAttempt(
        tx,
        {
          branchId: input.branchId,
          channel: externalChannel,
          method: leg.method,
          amount: leg.amount,
          attemptId: leg.externalPaymentAttemptId,
          deviceId: input.deviceId,
          digitalSaleIntentId: leg.externalPaymentIntentId,
        },
        actor,
      );
      lockedByLegIndex.set(idx, attempt);
      refsByLegIndex.set(idx, attempt.externalReference);
    }

    const sale = await createSaleInTx(
      tx,
      coreSaleInput(input, undefined, refsByLegIndex),
      actor,
      capability,
    );
    if (sale.idempotentReplay) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر إتمام البيع — تراجعت الفاتورة بالكامل (تعارض idempotency أثناء استهلاك الإثبات)",
          why: "نواةُ البيع أعادت فاتورةً سابقة بينما الإثبات لم يُستهلَك بعد، وربطُه ثانيةً يُنتج قبضاً مزدوجاً",
          doThis:
            "أعِد تحميل الشاشة واقرأ الفاتورة من قائمة المبيعات قبل أيّ إعادة، وأبلِغ مسؤول النظام برقم مرجع العملية",
        }),
      });
    }

    const createdNonCashReceipts = (
      await tx
        .select({
          id: receipts.id,
          amount: receipts.amount,
          paymentMethod: receipts.paymentMethod,
        })
        .from(receipts)
        .where(
          and(
            eq(receipts.invoiceId, sale.invoiceId),
            eq(receipts.direction, "IN"),
            sql`${receipts.paymentMethod} <> 'CASH'`,
          ),
        )
        .orderBy(receipts.id)
    ).filter((r) => !preIds.has(Number(r.id)));
    for (let i = 0; i < nonCashLegs.length; i++) {
      const { leg, idx } = nonCashLegs[i];
      const attempt = lockedByLegIndex.get(idx)!;
      const receipt = createdNonCashReceipts[i];
      if (
        !receipt ||
        receipt.paymentMethod !== leg.method ||
        !money(receipt.amount).eq(money(attempt.amount))
      ) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: appErrorMessage({
            what: "تعذّر إتمام البيع — تراجعت الفاتورة بالكامل",
            why: `لم يُنشأ إيصالٌ يطابق الإثبات: المتوقَّع ${paymentMethodCompact(leg.method)} بمبلغ ${money(attempt.amount).toFixed(2)}، ولا تُقفَل فاتورةٌ بقبضٍ لا يطابق إثباته`,
            doThis:
              "لا تُمرّر البطاقة ثانيةً — تحقّق من حالة العملية على الجهاز، وأبلِغ مسؤول النظام بمرجع العملية قبل أيّ إعادة بيع",
          }),
        });
      }
      await bindExternalPaymentAttempt(
        tx,
        Number(attempt.id),
        sale.invoiceId,
        Number(receipt.id),
      );
    }
    return sale;
  }

  const payment = input.payment;
  if (payment) assertPosPaymentMethodEnabled(payment.method);
  if (!payment) {
    return createSaleInTx(tx, coreSaleInput(input), actor, capability);
  }
  // اشتراط المحاولة يُشتق من **الدفع نفسه** لا من علامةٍ يرسلها المستدعي: علامةٌ منسيّةٌ
  // (أو مستدعٍ جديد) كانت تكفي لتثبيت قبضٍ غير نقديّ بلا أيّ إثبات. النقد وحده يعبُر بلا محاولة.
  if (payment.method === "CASH") {
    if (payment.externalPaymentAttemptId != null) {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
        what: "تعذّر إتمام البيع النقديّ",
        why: "الطلب اختار النقد ومعه إثبات دفعٍ خارجيّ، والنقدُ يدخل الدرج مباشرةً بلا جهاز",
        doThis: "إن قبضتَ نقداً فأعِد إتمام البيع بلا تأكيد دفعٍ خارجيّ؛ وإن مرّرتَ البطاقة فاختر «بطاقة» ليُستهلَك إثبات الجهاز",
      }),
      });
    }
    return createSaleInTx(tx, coreSaleInput(input), actor, capability);
  }

  // الإعادة التسلسلية تُعيد الفاتورة فقط إن كانت محاولة القبض نفسها مرتبطة بها.
  // نترك createSaleInTx يعيد فحص بصمة السلة/العميل/الطريقة قبل كشف النتيجة.
  const existingInvoice = input.clientRequestId
    ? (await tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(eq(invoices.sourceId, input.clientRequestId))
        .limit(1))[0]
    : null;
  if (existingInvoice) {
    let replayRef: string | undefined;
    if (payment.externalPaymentAttemptId != null) {
      const att = (
        await tx
          .select({
            externalReference: externalPaymentAttempts.externalReference,
          })
          .from(externalPaymentAttempts)
          .where(eq(externalPaymentAttempts.id, payment.externalPaymentAttemptId))
          .limit(1)
      )[0];
      replayRef = att?.externalReference;
    }
    const replay = await createSaleInTx(tx, coreSaleInput(input, replayRef), actor, capability,
    );
    await assertExternalPaymentReplay(
      tx,
      replay.invoiceId,
      {
        branchId: input.branchId,
        channel: externalChannel,
        method: payment.method,
        amount: payment.amount,
        attemptId: payment.externalPaymentAttemptId,
        deviceId: input.deviceId,
        digitalSaleIntentId: payment.externalPaymentIntentId,
      },
      actor,
    );
    return replay;
  }

  return consumeConfirmedExternalPaymentAttemptTx(
    tx,
    {
      branchId: input.branchId,
      channel: externalChannel,
      method: payment.method,
      amount: payment.amount,
      attemptId: payment.externalPaymentAttemptId,
      deviceId: input.deviceId,
      digitalSaleIntentId: payment.externalPaymentIntentId,
    },
    actor,
    async (attempt) => {
      const sale = await createSaleInTx(tx, coreSaleInput(input, attempt.externalReference), actor, capability,
      );
  if (sale.idempotentReplay) {
    await assertExternalPaymentReplay(tx, sale.invoiceId, {
      branchId: input.branchId,
      channel: externalChannel,
      method: payment.method,
      amount: payment.amount,
      attemptId: payment.externalPaymentAttemptId,
      deviceId: input.deviceId,
      digitalSaleIntentId: payment.externalPaymentIntentId,
    }, actor,
        );
        // هذه الحالة لا تصل عملياً بعد lockConfirmed (المحاولة المستهلكة تُرفض)، لكن إبقاء
        // الحارس يجعل انحراف idempotency صريحاً بدل ربطٍ ثانٍ إن تغير ترتيب الاستدعاءات.
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر إتمام البيع — تراجعت الفاتورة بالكامل (تعارض idempotency أثناء استهلاك الإثبات)",
            why: "نواةُ البيع أعادت فاتورةً سابقة بينما الإثبات لم يُستهلَك بعد، وربطُه ثانيةً يُنتج قبضاً مزدوجاً",
            doThis: "أعِد تحميل الشاشة واقرأ الفاتورة من قائمة المبيعات قبل أيّ إعادة، وأبلِغ مسؤول النظام برقم مرجع العملية",
          }),
        });
  }

  const receipt = (await tx
    .select({ id: receipts.id, amount: receipts.amount, paymentMethod: receipts.paymentMethod,
          })
    .from(receipts)
    .where(eq(receipts.invoiceId, sale.invoiceId))
    .orderBy(desc(receipts.id))
    .limit(1))[0];
  if (!receipt || receipt.paymentMethod !== payment.method || !money(receipt.amount).eq(money(attempt.amount))) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: appErrorMessage({
        what: "تعذّر إتمام البيع — تراجعت الفاتورة بالكامل",
        why: `لم يُنشأ إيصالٌ يطابق الإثبات: المتوقَّع ${paymentMethodCompact(payment.method)} بمبلغ ${money(attempt.amount).toFixed(2)}، ولا تُقفَل فاتورةٌ بقبضٍ لا يطابق إثباته`,
        doThis: "لا تُمرّر البطاقة ثانيةً — تحقّق من حالة العملية على الجهاز، وأبلِغ مسؤول النظام بمرجع العملية قبل أيّ إعادة بيع",
      }),
    });
  }
      return {
        invoiceId: sale.invoiceId,
        receiptId: Number(receipt.id),
        value: sale,
      };
},
  );
}

export async function createConfirmedPosSale(
  input: ConfirmedPosSaleInput,
  actor: Actor,
): Promise<CreateSaleResult> {
  const result = await withTx((tx) => createConfirmedPosSaleInTx(tx, input, actor),
  );

  // حافظ على عقد createSale: الإشعار best-effort وبعد الالتزام، حتى في المسار النقدي.
  try {
    await notifySaleCustomerAfterCommit(coreSaleInput(input), result);
  } catch (error) {
    logger.warn(
      { err: error instanceof Error ? error.message : String(error), invoiceId: result.invoiceId,
      },
      "confirmed POS sale: تعذّر إرسال إشعار الشكر — تُجوهل",
    );
  }

  return result;
}
