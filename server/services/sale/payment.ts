// تسجيل دفعة لاحقة على فاتورة آجلة؛ يُحدّث الحالة والذمم.
import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { deliveryConsignments, invoices, onlineOrders, receipts, shifts } from "../../../drizzle/schema";
import { fulfillmentCharges } from "../../../drizzle/fulfillmentSchema";
import { allocateCombinedPaymentLegs } from "@shared/checkoutCharges";
import { appErrorMessage } from "@shared/errors";
import { invoiceStatusLabel } from "@shared/invoiceStatus";
import { paymentMethodCompact } from "@shared/terms";
import { extractInsertId } from "../../lib/insertId";
import { findIdempotentRefId, idempotencyHash, recordIdempotencyKey } from "../idempotency";
import {
  adjustCustomerBalance,
  computeInvoiceStatus,
  postEntry,
} from "../ledgerService";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";
import { money, round2, toDbMoney } from "../money";
import { openShiftIdTx } from "../shiftService";
import { lockCashSourceForUpdate } from "../cash/cashAvailability";
import { type Actor, withTx } from "../tx";
import type { Tx } from "../../db";
import { assertInboundPaymentMethodEnabled } from "../inboundPaymentPolicy";
import type { PaymentMethod } from "./types";
import { paymentAssetRole } from "./paymentPosting";
import {
  assertExternalPaymentReplay,
  consumeExternalReceiptAllocationsTx,
  lockConfirmedExternalPaymentAttempt,
} from "../posExternalPayment";
import { chargeRemaining, collectInvoiceChargesInTx } from "../fulfillment/charges";
import { assertNoInTransitConsignment } from "../delivery/guards";
import { prelockInvoiceCounterCollectionTx } from "../delivery/guards";
import { registerCounterCollectionTx } from "../delivery/counterCollection";
import { getInvoiceBadDebtWriteOffTotalTx } from "../commissions/badDebtWriteOff";
import { loadInvoiceDeliveryFeeHeldTx } from "../delivery/dispatchInvoice";
import { recordDeliveryFeeHeldInTx } from "../delivery/feeHeld";
import { retryOnDeadlock } from "../../lib/retryDeadlock";

import { applyInstallmentReceiptEffectTx } from "../installment/receiptAllocations";
import { awardDeliveredOnlineOrderPoints } from "../storeAdmin/loyaltyService";

export interface PaymentSettlementLegInput {
  amount: string;
  method: PaymentMethod;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
}

export interface ProcessPaymentInput {
  invoiceId: number;
  amount?: string;
  method?: PaymentMethod;
  reference?: string | null;
  payments?: PaymentSettlementLegInput[];
  shiftId?: number | null;
  /** إن حُدِّد، يُرفض الدفع على فاتورة فرعٍ مغاير (عزل الفروع لغير المدير). */
  enforceBranchId?: number | null;
  /** Idempotency: نفس الـmagic key يُعاد تشغيله بنتيجة العملية الأولى (لا تكرّر دفعة عند النقر المزدوج). */
  clientRequestId?: string | null;
  /** إثبات غير نقدي مؤكّد؛ إلزامي لكل CARD/TRANSFER/WALLET ويُستهلك مع الإيصال. */
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
  /** السماح بتحصيل الفاتورة بالبطاقة/الكاونتر أثناء كون الطرد بالطريق مع تحديث مطالبة المندوب ذرّياً. */
  allowInTransitCounter?: boolean;
  /** مبلغ أجرة التوصيل المقبوضة مع الفاتورة (مثل سحبة بطاقة واحدة تشمل البضاعة + أجرة التوصيل). */
  includeDeliveryFeeAmount?: string | null;
  /** تأكيد تسليم الطرد فوراً عند تصفير كامل المطلوب عند الباب (0 د.ع). */
  confirmDeliveryNow?: boolean;
  /**
   * فحصٌ حارس يُنفَّذ **داخل** معاملة الدفع بعد مسار الـreplay وقبل إدراج الإيصال (ش٥):
   * فحصه في معاملةٍ مستقلّة قبل النداء يفتح TOCTOU (الحارس يلتزم ويحرّر أقفال فجوته قبل أن
   * يُدرَج الإيصال ⇒ كودُ كارتٍ يُقبَض مرّتين تحت التزامن)، ويصطدم بإيصال العملية نفسها عند
   * إعادة الإرسال المشروعة. هنا يتخطّاه الـreplay وتبقى أقفاله حيّةً حتى التزام الإدراج.
   */
  preInsertCheck?: (tx: Tx) => Promise<void>;
}

/** Record a later payment against a credit invoice; updates status + AR. */
export async function processPayment(input: ProcessPaymentInput, actor: Actor) {
  const deliveryFeeIncluded = round2(money(input.includeDeliveryFeeAmount ?? "0"));
  if (
    input.includeDeliveryFeeAmount != null &&
    input.includeDeliveryFeeAmount.trim() !== "" &&
    deliveryFeeIncluded.lte(0)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر شمول أجرة التوصيل بالدفعة",
        why: `مبلغ أجرة التوصيل المُرسَل (${deliveryFeeIncluded.toFixed(2)}) يجب أن يكون أكبر من صفر`,
        doThis: "أدخِل قيمة أجرة التوصيل الفعلية أو ألغِ خيار شمول أجرة التوصيل",
      }),
    });
  }
  const effectiveAllowInTransitCounter = Boolean(
    input.allowInTransitCounter ||
      deliveryFeeIncluded.gt(0) ||
      input.confirmDeliveryNow,
  );
  const legs: PaymentSettlementLegInput[] =
    input.payments && input.payments.length > 0
      ? input.payments.map((leg) => ({
          amount: leg.amount,
          method: leg.method,
          reference: leg.reference ?? null,
          externalPaymentAttemptId: leg.externalPaymentAttemptId ?? null,
          externalPaymentDeviceId:
            leg.externalPaymentDeviceId ??
            input.externalPaymentDeviceId ??
            null,
        }))
      : [
          {
            amount: input.amount ?? "0",
            method: (input.method ?? "CASH") as PaymentMethod,
            reference: input.reference ?? null,
            externalPaymentAttemptId: input.externalPaymentAttemptId ?? null,
            externalPaymentDeviceId: input.externalPaymentDeviceId ?? null,
          },
        ];

  const feeCarrierLegIndex =
    legs[0]?.method !== "CASH"
      ? 0
      : legs.findIndex((l) => l.method !== "CASH") >= 0
        ? legs.findIndex((l) => l.method !== "CASH")
        : 0;
  const expectedAttemptAmountForLeg = (idx: number, legAmountStr: string) =>
    deliveryFeeIncluded.gt(0) && idx === feeCarrierLegIndex
      ? toDbMoney(round2(money(legAmountStr).plus(deliveryFeeIncluded)))
      : legAmountStr;

  const seenAttemptIds = new Set<number>();
  for (const leg of legs) {
    // يسبق idempotency وقراءة الفاتورة؛ المرجع اليدوي ليس تسوية بنكية أو مزوّداً موثوقاً.
    assertInboundPaymentMethodEnabled(leg.method);
    if (leg.method === "CASH") {
      if (
        leg.externalPaymentAttemptId != null ||
        leg.externalPaymentDeviceId?.trim()
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تسجيل الدفعة النقدية",
            why: "الطلب يحمل محاولة دفعٍ خارجية (بطاقة/تحويل)، والنقد يدخل الدرج مباشرةً بلا جهاز",
            doThis:
              "إن قبضتَ نقداً فأعِد المحاولة بلا ربط جهاز؛ وإن قبضتَ بالبطاقة فاختر «بطاقة» لتُستهلَك محاولة الجهاز مع الإيصال",
          }),
        });
      }
    } else if (
      !leg.externalPaymentAttemptId ||
      !leg.externalPaymentDeviceId?.trim()
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          // ⚠️ «أكّد الدفع الخارجي» أوّلَ النصّ: تُطابقه اختبارات fail-closed في `nonCashScreensEnabled`
          // و`posPaymentFailClosedApi` بالتعبير النمطيّ — أعِد صياغة ما بعده لا هو.
          what: "أكّد الدفع الخارجي على هذا الجهاز قبل تسجيل الدفعة",
          why: "غير النقد لا يُقيَّد بإقرار الموظّف وحده — يلزمه إثباتٌ مؤكَّدٌ من جهاز الدفع يُستهلَك مرّةً واحدة مع الإيصال",
          doThis:
            "نفّذ العملية على جهاز الدفع حتى تظهر «تأكّد الدفع الخارجي»، ثمّ اضغط تسجيل الدفعة؛ وإن رفض الجهاز فاقبض نقداً بدل تسجيل قبضٍ بلا إثبات",
        }),
      });
    } else {
      const attemptId = Number(leg.externalPaymentAttemptId);
      if (seenAttemptIds.has(attemptId)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تسجيل الدفعة المجزأة",
            why: `محاولة الدفع الخارجي رقم ${attemptId} مكرّرة في أكثر من جزء داخل نفس التحصيل`,
            doThis:
              "أكّد كل دفعة غير نقدية بمحاولة جهاز مستقلة قبل تسجيل الدفعة",
          }),
        });
      }
      seenAttemptIds.add(attemptId);
    }
  }

  return retryOnDeadlock(() =>
    withTx(async (tx) => {
      // Idempotency (نمط جذري ١): قبل أيّ replay، نتحقّق أنّ الإيصال المخزَّن يخصّ نفس الفاتورة
      // وفرع المستخدم الحقيقي. كان الـreplay يَعود قبل enforceBranchId وقبل أيّ ربط بـinput.invoiceId
      // ⇒ مفتاح يُعاد استعماله على فاتورة مختلفة كان يُرجع نجاحاً صامتاً (no-op) فيتلقّى الكاشير «مدفوع»
      // ولا تُسجَّل دفعةٌ ثانية فعلياً ⇒ منفذ سرقة نقد. التأكيد يغلق الفئة بأكملها.
      if (input.clientRequestId) {
        const existingRefId = await findIdempotentRefId(
          tx,
          "sale.pay",
          input.clientRequestId,
        );
        if (existingRefId != null) {
          const firstReplayRow = (
            await tx
              .select()
              .from(receipts)
              .where(eq(receipts.id, existingRefId))
              .limit(1)
          )[0];
          let parsedPayMeta: {
            includeDeliveryFeeAmount?: string;
            salePayLegs?: Array<{
              method: string;
              amount: string;
              receiptIds: number[];
            }>;
          } | null = null;
          try {
            parsedPayMeta = firstReplayRow?.internalNote
              ? JSON.parse(firstReplayRow.internalNote)
              : null;
          } catch {
            parsedPayMeta = null;
          }
          if (parsedPayMeta?.salePayLegs?.length) {
            const savedFeeD = round2(
              money(parsedPayMeta.includeDeliveryFeeAmount ?? "0"),
            );
            const firstInvoiceIdMatch =
              firstReplayRow &&
              Number(firstReplayRow.invoiceId) === Number(input.invoiceId);
            if (!firstInvoiceIdMatch) {
              throw new TRPCError({
                code: "CONFLICT",
                message: appErrorMessage({
                  what: "تعذّر تسجيل الدفعة",
                  why: `تعارض idempotency: مفتاح هذه العملية مستعمَلٌ سلفاً لدفعةٍ على فاتورةٍ أخرى (${firstReplayRow ? `رقم ${Number(firstReplayRow.invoiceId)}` : "لم يعد إيصالها موجوداً"})`,
                  doThis:
                    "أعِد تحميل شاشة الفاتورة وابدأ عملية تحصيلٍ جديدة — لا تُعِد إرسال الطلب نفسه؛ وتحقّق أولاً من كشف الفاتورة أنّ المبلغ لم يُقبَض فعلاً",
                }),
              });
            }
            if (
              parsedPayMeta.salePayLegs.length !== legs.length ||
              !savedFeeD.eq(deliveryFeeIncluded)
            ) {
              throw new TRPCError({
                code: "CONFLICT",
                message: appErrorMessage({
                  what: "تعذّر تسجيل الدفعة",
                  why: "تعارض idempotency: تفاصيل الدفعات المجزأة لا تطابق العملية المسجَّلة سلفاً بهذا المفتاح",
                  doThis:
                    "أعِد تحميل الفاتورة وتحقّق من الإيصالات المُثبَتة قبل إرسال دفعةٍ جديدة",
                }),
              });
            }
            for (let idx = 0; idx < legs.length; idx++) {
              const leg = legs[idx]!;
              const savedLeg = parsedPayMeta.salePayLegs[idx]!;
              if (
                money(savedLeg.amount).toFixed(2) !==
                  money(leg.amount).toFixed(2) ||
                savedLeg.method !== leg.method ||
                savedLeg.receiptIds.length === 0
              ) {
                throw new TRPCError({
                  code: "CONFLICT",
                  message: appErrorMessage({
                    what: "تعذّر تسجيل الدفعة",
                    why: "تعارض idempotency: تفاصيل الدفعات المجزأة لا تطابق العملية المسجَّلة سلفاً بهذا المفتاح",
                    doThis:
                      "أعِد تحميل الفاتورة وتحقّق من الإيصالات المُثبَتة قبل إرسال دفعةٍ جديدة",
                  }),
                });
              }
              if (leg.method !== "CASH") {
                await assertExternalPaymentReplay(
                  tx,
                  input.invoiceId,
                  {
                    branchId: Number(firstReplayRow.branchId),
                    channel: "SALES_COLLECTION",
                    method: leg.method,
                    amount: expectedAttemptAmountForLeg(idx, leg.amount),
                    attemptId: leg.externalPaymentAttemptId,
                    deviceId: leg.externalPaymentDeviceId,
                    allocationReceiptIds: savedLeg.receiptIds,
                  },
                  actor,
                  Number(savedLeg.receiptIds[0]!),
                );
              }
            }
          } else if (legs.length === 1) {
            const singleLeg = legs[0]!;
            const r = firstReplayRow;
            if (!r || Number(r.invoiceId) !== Number(input.invoiceId)) {
              throw new TRPCError({
                code: "CONFLICT",
                message: appErrorMessage({
                  what: "تعذّر تسجيل الدفعة",
                  why: `تعارض idempotency: مفتاح هذه العملية مستعمَلٌ سلفاً لدفعةٍ على فاتورةٍ أخرى (${r ? `رقم ${Number(r.invoiceId)}` : "لم يعد إيصالها موجوداً"})`,
                  doThis:
                    "أعِد تحميل شاشة الفاتورة وابدأ عملية تحصيلٍ جديدة — لا تُعِد إرسال الطلب نفسه؛ وتحقّق أولاً من كشف الفاتورة أنّ المبلغ لم يُقبَض فعلاً",
                }),
              });
            }
            if (
              money(r.amount).toFixed(2) !== money(singleLeg.amount).toFixed(2)
            ) {
              throw new TRPCError({
                code: "CONFLICT",
                message: appErrorMessage({
                  what: "تعذّر تسجيل الدفعة",
                  why: `تعارض idempotency: المفتاح نفسه سُجِّل به مبلغ ${money(r.amount).toFixed(2)} والآن يُرسَل ${money(singleLeg.amount).toFixed(2)}`,
                  doThis: `الدفعة الأولى (${money(r.amount).toFixed(2)}) مُثبَتةٌ فعلاً — أعِد تحميل الفاتورة، وإن بقي مستحقٌّ فسجّل الفرق بعملية تحصيلٍ جديدة`,
                }),
              });
            }
            if ((r.paymentMethod ?? null) !== (singleLeg.method ?? null)) {
              throw new TRPCError({
                code: "CONFLICT",
                message: appErrorMessage({
                  what: "تعذّر تسجيل الدفعة",
                  why: `تعارض idempotency: المفتاح نفسه سُجِّل بطريقة «${paymentMethodCompact(r.paymentMethod)}» والآن يُرسَل بطريقة «${paymentMethodCompact(singleLeg.method)}»`,
                  doThis:
                    "أعِد تحميل الفاتورة وتحقّق من الإيصال المُثبَت؛ ولتصحيح طريقة السداد المسجَّلة اعكس الإيصال وسجّله بطريقته الصحيحة",
                }),
              });
            }
            if (singleLeg.method !== "CASH") {
              await assertExternalPaymentReplay(
                tx,
                input.invoiceId,
                {
                  branchId: Number(r.branchId),
                  channel: "SALES_COLLECTION",
                  method: singleLeg.method,
                  amount: singleLeg.amount,
                  attemptId: singleLeg.externalPaymentAttemptId,
                  deviceId: singleLeg.externalPaymentDeviceId,
                },
                actor,
                Number(r.id),
              );
            } else if (
              (r.referenceNumber ?? null) !==
              (singleLeg.reference?.trim() || null)
            ) {
              throw new TRPCError({
                code: "CONFLICT",
                message: appErrorMessage({
                  what: "تعذّر تسجيل الدفعة",
                  why: `تعارض idempotency: الإيصال المُثبَت بهذا المفتاح يحمل مرجعاً مختلفاً (${r.referenceNumber ?? "بلا مرجع"})`,
                  doThis:
                    "أعِد تحميل الفاتورة وراجع الإيصال المُثبَت؛ ولتصحيح المرجع وحده عدّله على الإيصال بدل إعادة إرسال دفعةٍ ثانية",
                }),
              });
            }
          } else {
            const allInvoiceReceipts = await tx
              .select()
              .from(receipts)
              .where(eq(receipts.invoiceId, input.invoiceId));
            const matchedReceipts = allInvoiceReceipts
              .filter(
                (row) =>
                  row.direction === "IN" && Number(row.id) >= existingRefId,
              )
              .sort((a, b) => Number(a.id) - Number(b.id))
              .slice(0, legs.length);
            if (
              matchedReceipts.length !== legs.length ||
              Number(matchedReceipts[0]?.id) !== existingRefId
            ) {
              throw new TRPCError({
                code: "CONFLICT",
                message: appErrorMessage({
                  what: "تعذّر تسجيل الدفعة",
                  why: "تعارض idempotency: مفتاح هذه العملية مستعمَلٌ سلفاً لتحصيلٍ مختلف",
                  doThis: "أعِد تحميل شاشة الفاتورة وابدأ عملية تحصيلٍ جديدة",
                }),
              });
            }
            for (let idx = 0; idx < legs.length; idx++) {
              const leg = legs[idx]!;
              const r = matchedReceipts[idx]!;
              if (
                money(r.amount).toFixed(2) !== money(leg.amount).toFixed(2) ||
                (r.paymentMethod ?? null) !== (leg.method ?? null)
              ) {
                throw new TRPCError({
                  code: "CONFLICT",
                  message: appErrorMessage({
                    what: "تعذّر تسجيل الدفعة",
                    why: "تعارض idempotency: تفاصيل الدفعات المجزأة لا تطابق العملية المسجَّلة سلفاً بهذا المفتاح",
                    doThis:
                      "أعِد تحميل الفاتورة وتحقّق من الإيصالات المُثبَتة قبل إرسال دفعةٍ جديدة",
                  }),
                });
              }
              if (leg.method !== "CASH") {
                await assertExternalPaymentReplay(
                  tx,
                  input.invoiceId,
                  {
                    branchId: Number(r.branchId),
                    channel: "SALES_COLLECTION",
                    method: leg.method,
                    amount: leg.amount,
                    attemptId: leg.externalPaymentAttemptId,
                    deviceId: leg.externalPaymentDeviceId,
                  },
                  actor,
                  Number(r.id),
                );
              }
            }
          }
          // أعِد قراءة الفاتورة لإرجاع حالتها الحديثة (replay آمن، لا كتابة).
          const inv = (
            await tx
              .select()
              .from(invoices)
              .where(eq(invoices.id, input.invoiceId))
              .limit(1)
          )[0];
          if (
            input.enforceBranchId != null &&
            inv &&
            Number(inv.branchId) !== input.enforceBranchId
          ) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: appErrorMessage({
                what: "لا تملك صلاحية على فاتورة فرع آخر",
                why: `الفاتورة تخصّ الفرع رقم ${Number(inv.branchId)} وأنت مقيَّدٌ بالفرع رقم ${input.enforceBranchId} — عزل الفروع يمنع دخول تحصيل فرعٍ في درج فرعٍ آخر`,
                doThis:
                  "حصّل الفاتورة من كاشير فرعها، أو اطلب من المدير تحصيلها (عبورُ الفروع له وحده)",
              }),
            });
          }
          return {
            invoiceId: input.invoiceId,
            paidAmount: inv?.paidAmount ?? "0.00",
            status: inv?.status ?? "PENDING",
            idempotentReplay: true as const,
          };
        }
      }

      let amount = money(0);
      for (const leg of legs) {
        const legAmount = money(leg.amount);
        const allowZeroFeeOnlyLeg =
          legs.length === 1 && legAmount.isZero() && deliveryFeeIncluded.gt(0);
        if (legAmount.lt(0) || (!allowZeroFeeOnlyLeg && legAmount.lte(0))) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر تسجيل الدفعة",
              why: `المبلغ يجب أن يكون موجباً، والمُرسَل ${legAmount.toFixed(2)}`,
              doThis:
                "أدخِل المبلغ المقبوض فعلاً؛ ولإرجاع مالٍ إلى الزبون استعمل المرتجع أو سند الصرف لا دفعةً بالسالب",
            }),
          });
        }
        amount = amount.plus(legAmount);
      }
      if (
        input.amount != null &&
        input.payments &&
        input.payments.length > 0 &&
        !money(input.amount).eq(amount)
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تسجيل الدفعة المجزأة",
            why: `مجموع الدفعات المجزأة (${amount.toFixed(2)}) لا يطابق إجمالي الدفعة المحدّد (${money(input.amount).toFixed(2)})`,
            doThis:
              "تأكّد من مطابقة مجموع الأجزاء للمبلغ المراد تحصيله ثم أعِد المحاولة",
          }),
        });
      }

      // ترتيب الأقفال العام يشمل CASH IN: source→document→receipt. إلغاء/مرتجع الفاتورة
      // يحتاج المصدر أولاً كي يرد النقد؛ إبقاء الدفع invoice→shift يصنع دورة معه.
      const invPreview = (
        await tx
          .select({ branchId: invoices.branchId })
          .from(invoices)
          .where(eq(invoices.id, input.invoiceId))
          .limit(1)
      )[0];
      if (!invPreview) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر تسجيل الدفعة",
            why: `الفاتورة رقم ${input.invoiceId} غير موجودة — يبدو أنها حُذفت أو أنّ الرابط قديم`,
            doThis:
              "ابحث عن الفاتورة برقمها أو باسم الزبون من قائمة المبيعات وحصّلها من هناك",
          }),
        });
      }
      if (
        input.enforceBranchId != null &&
        Number(invPreview.branchId) !== input.enforceBranchId
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا تملك صلاحية على فاتورة فرع آخر",
            why: `الفاتورة تخصّ الفرع رقم ${Number(invPreview.branchId)} وأنت مقيَّدٌ بالفرع رقم ${input.enforceBranchId} — عزل الفروع يمنع دخول تحصيل فرعٍ في درج فرعٍ آخر`,
            doThis:
              "حصّل الفاتورة من كاشير فرعها، أو اطلب من المدير تحصيلها (عبورُ الفروع له وحده)",
          }),
        });
      }
      const hasCashLeg = legs.some((leg) => leg.method === "CASH");
      const hasCardLeg = legs.some((leg) => leg.method === "CARD");
      let prelockedShiftId: number | null = null;
      if (hasCashLeg) {
        prelockedShiftId =
          input.shiftId ??
          (await openShiftIdTx(tx, actor.userId, Number(invPreview.branchId)));
        if (prelockedShiftId == null) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذّر تحصيل الدفعة نقداً",
              why: "لا وردية مفتوحة لك على هذا الفرع، والنقد لا يُقبَض بلا درجٍ يدخله فيُحاسَب عليه في تسوية اليوم",
              doThis:
                "افتح وردية على درجك من شاشة الخزينة ← الورديات ثمّ أعِد التحصيل، أو اقبض بالبطاقة/التحويل (لا يمسّان الدرج)",
            }),
          });
        }
        await lockCashSourceForUpdate(tx, {
          branchId: Number(invPreview.branchId),
          cashBucket: "DRAWER",
          shiftId: prelockedShiftId,
        });
      } else if (hasCardLeg && input.shiftId != null) {
        const sRows = await tx
          .select()
          .from(shifts)
          .where(eq(shifts.id, input.shiftId))
          .for("update")
          .limit(1);
        const s = sRows[0];
        if (
          s &&
          s.status === "OPEN" &&
          Number(s.branchId) === Number(invPreview.branchId) &&
          Number(s.userId) === Number(actor.userId)
        ) {
          prelockedShiftId = Number(s.id);
        } else {
          prelockedShiftId = await openShiftIdTx(
            tx,
            actor.userId,
            Number(invPreview.branchId),
          );
        }
      } else if (hasCardLeg) {
        prelockedShiftId = await openShiftIdTx(
          tx,
          actor.userId,
          Number(invPreview.branchId),
        );
      }

      const writePayment = async (
        referenceByLegIndex: Map<number, string | null>,
      ) => {
        await prelockInvoiceCounterCollectionTx(
          tx,
          input.invoiceId,
          effectiveAllowInTransitCounter
            ? ({
                allowFulfillmentCounter: true,
                allowInTransitCounter: true,
              } as never)
            : undefined,
        );
        const rows = await tx
          .select()
          .from(invoices)
          .where(eq(invoices.id, input.invoiceId))
          .for("update")
          .limit(1);
        const inv = rows[0];
        if (!inv) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: appErrorMessage({
              what: "تعذّر تسجيل الدفعة",
              why: `الفاتورة رقم ${input.invoiceId} لم تعد موجودة — حُذفت بين فتح الشاشة وحفظ الدفعة`,
              doThis:
                "أعِد تحميل قائمة المبيعات وابحث عن الفاتورة برقمها أو باسم الزبون، ولا تسلّم إيصالاً قبل ثبوت القبض",
            }),
          });
        }
        if (Number(inv.branchId) !== Number(invPreview.branchId)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر تسجيل الدفعة",
              why: `تغيّر فرع الفاتورة أثناء الدفع (كان ${Number(invPreview.branchId)} وصار ${Number(inv.branchId)}) — والدفع يُقفل على فرعٍ واحد كي لا يدخل النقد درج فرعٍ غير فرعها`,
              doThis: "أعِد تحميل الفاتورة وتحقّق من فرعها ثمّ أعِد التحصيل",
            }),
          });
        }
        // عزل الفرع: غير المدير لا يدفع على فاتورة فرع آخر (منع IDOR).
        if (
          input.enforceBranchId != null &&
          Number(inv.branchId) !== input.enforceBranchId
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "لا تملك صلاحية على فاتورة فرع آخر",
              why: `الفاتورة تخصّ الفرع رقم ${Number(inv.branchId)} وأنت مقيَّدٌ بالفرع رقم ${input.enforceBranchId} — عزل الفروع يمنع دخول تحصيل فرعٍ في درج فرعٍ آخر`,
              doThis:
                "حصّل الفاتورة من كاشير فرعها، أو اطلب من المدير تحصيلها (عبورُ الفروع له وحده)",
            }),
          });
        }
        const lockedCharges = (
          await tx
            .select()
            .from(fulfillmentCharges)
            .where(
              and(
                eq(fulfillmentCharges.invoiceId, input.invoiceId),
                inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
              ),
            )
            .orderBy(asc(fulfillmentCharges.id))
            .for("update")
        ).filter((c) => money(chargeRemaining(c)).gt(0));
        const extraUnpaid = lockedCharges.reduce(
          (sum, c) => sum.plus(money(chargeRemaining(c))),
          money(0),
        );
        const allowReturnedExtraOnly =
          inv.status === "RETURNED" && extraUnpaid.gt(0);
        if (
          inv.status === "CANCELLED" ||
          inv.status === "SUPERSEDED" ||
          (inv.status === "RETURNED" && !allowReturnedExtraOnly)
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: `تعذّر التحصيل على الفاتورة ${inv.invoiceNumber}`,
              why: `حالتها «${invoiceStatusLabel(inv.status)}» — والمستند المنتهي لا يقبل قبضاً جديداً عليه`,
              doThis:
                inv.status === "SUPERSEDED"
                  ? "حصّل على الفاتورة البديلة التي حلّت محلّها (تجدها من كشف الفاتورة)"
                  : "أنشئ فاتورةً جديدة بما يُباع فعلاً وحصّل عليها؛ ولردّ مالٍ قُبض سابقاً استعمل المرتجع أو سند الصرف",
            }),
          });
        }

        const isFeeOnlyCollection = amount.isZero() && deliveryFeeIncluded.gt(0);
        let hasActiveOrDeliveredConsignment = false;
        if (deliveryFeeIncluded.gt(0)) {
          const existingConsignments = await tx
            .select({
              id: deliveryConsignments.id,
              status: deliveryConsignments.status,
              parcelStatus: deliveryConsignments.parcelStatus,
            })
            .from(deliveryConsignments)
            .where(eq(deliveryConsignments.invoiceId, input.invoiceId))
            .for("update");
          hasActiveOrDeliveredConsignment = existingConsignments.some(
            (c) =>
              (c.status !== "CANCELLED" && c.status !== "RETURNED") ||
              c.parcelStatus === "DELIVERED",
          );
          if (!hasActiveOrDeliveredConsignment) {
            if (inv.deliveryFree === true) {
              throw new TRPCError({
                code: "CONFLICT",
                message: appErrorMessage({
                  what: "تعذر قبض أجرة توصيل على فاتورة مشمولة بالتوصيل المجاني",
                  why: `الفاتورة ${inv.invoiceNumber} معفاة من أجرة التوصيل على الزبون ولا يجوز تحصيل أجرة عليها`,
                  doThis: "ألغ شمول أجرة التوصيل وحصل متبقي قيمة الفاتورة فقط",
                }),
              });
            }
            if (round2(money(inv.deliveryFee ?? "0")).gt(0)) {
              throw new TRPCError({
                code: "CONFLICT",
                message: appErrorMessage({
                  what: "أجرة التوصيل مدرجة أصلاً ضمن إجمالي الفاتورة",
                  why: `الفاتورة ${inv.invoiceNumber} تتضمن أجرة توصيل (${round2(money(inv.deliveryFee ?? "0")).toFixed(2)} د.ع) ضمن قيمتها الإجمالية`,
                  doThis: "ألغ شمول أجرة التوصيل الإضافية وحصل رصيد الفاتورة فقط لمنع التحصيل المزدوج",
                }),
              });
            }
            const alreadyHeld =
              (await loadInvoiceDeliveryFeeHeldTx(tx, [input.invoiceId])).get(
                input.invoiceId,
              ) ?? money(0);
            if (alreadyHeld.gt(0)) {
              throw new TRPCError({
                code: "CONFLICT",
                message: appErrorMessage({
                  what: "أجرة التوصيل مقبوضة مسبقاً على هذه الفاتورة",
                  why: `يوجد إيصال أمانة أجرة توصيل مثبت على الفاتورة بقيمة ${alreadyHeld.toFixed(2)} د.ع`,
                  doThis: "ألغ شمول أجرة التوصيل وحصل متبقي البضاعة فقط، وستُربط الأمانة تلقائياً عند إسناد المندوب",
                }),
              });
            }
          }
        }
        if (inv.status === "PAID" && !extraUnpaid.gt(0) && !isFeeOnlyCollection) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              // ⚠️ «مدفوعة بالكامل» متعاقَدٌ عليها: يطابقها `voucherInvoiceAllocation.test.ts` حارساً
              // لِبابِ التحصيل المزدوج. أعِد صياغة ما حولها لا هي.
              what: `الفاتورة ${inv.invoiceNumber} مدفوعة بالكامل`,
              why: `المسدَّد ${money(inv.paidAmount).toFixed(2)} من إجمالي ${money(inv.total).toFixed(2)} — ولا يُقبض على مستندٍ لا مستحقَّ عليه (بابُ تحصيلٍ مزدوج)`,
              doThis:
                "راجع كشف الفاتورة قبل قبض أيّ مبلغ؛ وإن كان الزبون يسدّد فاتورةً أخرى فافتحها من كشف حسابه وحصّل عليها",
            }),
          });
        }
        const badDebtWrittenOff = await getInvoiceBadDebtWriteOffTotalTx(tx, input.invoiceId);
        const goodsRemainingRaw = allowReturnedExtraOnly
          ? money(0)
          : money(inv.total)
              .minus(money(inv.returnedTotal ?? "0"))
              .minus(money(inv.paidAmount))
              .minus(badDebtWrittenOff);
        const goodsRemaining = goodsRemainingRaw.gt(0)
          ? goodsRemainingRaw
          : money(0);
        const totalRemaining = allowReturnedExtraOnly
          ? extraUnpaid
          : goodsRemainingRaw.lt(0) && extraUnpaid.isZero()
            ? goodsRemainingRaw
            : goodsRemaining.plus(extraUnpaid);
        if (totalRemaining.lte(0) && !isFeeOnlyCollection) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: `لا يوجد مبلغ مستحق على الفاتورة ${inv.invoiceNumber}`,
              why: `الإجمالي ${money(inv.total).toFixed(2)} والمرتجع منه ${money(inv.returnedTotal ?? "0").toFixed(2)} والمسدَّد ${money(inv.paidAmount).toFixed(2)}، فالمتبقّي ${totalRemaining.toFixed(2)}`,
              doThis: totalRemaining.lt(0)
                ? "الزبون دفع زيادةً عن المستحقّ — ردّ الفرق بسند صرفٍ على حسابه بدل قبض المزيد"
                : "لا تقبض شيئاً على هذه الفاتورة؛ افتح كشف حساب الزبون وحصّل على فاتورةٍ ما تزال مستحقّة",
            }),
          });
        }
        if (amount.gt(totalRemaining)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              // ⚠️ «تتجاوز المتبقي» متعاقَدٌ عليها: تطابقها ثلاثة اختبارات لحارس الدفع الزائد.
              what: `الدفعة (${amount.toFixed(2)}) تتجاوز المتبقي على الفاتورة ${inv.invoiceNumber} (${totalRemaining.toFixed(2)})`,
              why: `الفرق ${amount.minus(totalRemaining).toFixed(2)} زائدٌ عن المستحقّ، وقبضُه يقلب ذمّة الزبون إلى دائنٍ بلا مستند`,
              doThis: `أنقص المبلغ إلى ${totalRemaining.toFixed(2)}، واقبض الزائد على فاتورةٍ أخرى مستحقّة أو سجّله دفعةً مقدَّمة بسند قبضٍ على حساب الزبون`,
            }),
          });
        }

        // إن مُرِّر shiftId: تَحقّق من حالة الوردية وملكيتها (M5 + M9).
        if (hasCashLeg && input.shiftId != null) {
          const sRows = await tx
            .select()
            .from(shifts)
            .where(eq(shifts.id, input.shiftId))
            .for("update")
            .limit(1);
          const s = sRows[0];
          if (!s) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: appErrorMessage({
                what: "تعذّر تحصيل الدفعة نقداً",
                why: `الوردية رقم ${input.shiftId} المرسَلة مع الطلب غير موجودة — يبدو أنّ الشاشة تحمل وردية قديمة`,
                doThis:
                  "أعِد تحميل الشاشة لتلتقط ورديتك المفتوحة، أو افتح وردية على درجك من الخزينة ← الورديات ثمّ أعِد التحصيل",
              }),
            });
          }
          if (s.status !== "OPEN") {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: "تعذّر تحصيل الدفعة نقداً — الوردية مغلقة",
                why: `الوردية رقم ${Number(s.id)} أُقفِلت وصدر تقريرها (Z)، والمغلقة لا تقبل حركة نقدٍ جديدة وإلّا انحرف نقدُها المعدود عمّا يُظهره التقرير`,
                doThis:
                  "افتح وردية جديدة على درجك من الخزينة ← الورديات ثمّ أعِد التحصيل؛ ولا تُدخِل النقد في الدرج قبل أن يُثبَّت الإيصال",
              }),
            });
          }
          if (Number(s.branchId) !== Number(inv.branchId)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "تعذّر تحصيل الدفعة نقداً — الوردية لا تخص فرع الفاتورة",
                why: `الوردية درجٌ في الفرع رقم ${Number(s.branchId)} والفاتورة في الفرع رقم ${Number(inv.branchId)} — وقبضُها هنا يُدرِج نقد فرعٍ في تقرير فرعٍ آخر فلا يُسوّى`,
                doThis:
                  "حصّل من وردية فرع الفاتورة نفسه؛ وإن كنتَ في فرعٍ آخر فاتركها لكاشير فرعها",
              }),
            });
          }
          if (Number(s.userId) !== Number(actor.userId)) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: appErrorMessage({
                what: "لا تَستطيع التسجيل على وردية مستخدم آخر",
                why: `الوردية رقم ${Number(s.id)} مفتوحةٌ لموظّفٍ آخر، ونقدُها يُحاسَب عليه هو في تسوية درجه`,
                doThis:
                  "افتح وردية على درجك من الخزينة ← الورديات وحصّل عليها، أو سلّم النقد إلى صاحب الوردية ليقبض هو",
              }),
            });
          }
        }
        // انسب الدفع النقدي لوردية الموظّف المفتوحة إن لم يُمرَّر صراحةً (تسوية الصندوق).
        const shiftId = prelockedShiftId;
        // حارس بنيوي: حظر تحصيل أي فاتورة شحنتها بالطريق مع المندوب إلا عبر مسار البطاقة/الكاونتر الموثّق.
        await assertNoInTransitConsignment(
          tx,
          input.invoiceId,
          effectiveAllowInTransitCounter
            ? ({
                allowFulfillmentCounter: true,
                allowInTransitCounter: true,
              } as never)
            : { allowFulfillmentCounter: true },
        );
        if (input.preInsertCheck) await input.preInsertCheck(tx);

        const combinedPlan = isFeeOnlyCollection
          ? {
              allocations: legs.map(() => ({
                goodsAmount: "0.00",
                chargeAmount: "0.00",
              })),
            }
          : allocateCombinedPaymentLegs({
              goodsDue: goodsRemaining,
              extraTotal: extraUnpaid,
              legs: legs.map((l) => ({
                method: l.method,
                amount: l.amount,
                reference: l.reference ?? null,
                externalPaymentAttemptId: l.externalPaymentAttemptId ?? null,
                externalPaymentDeviceId: l.externalPaymentDeviceId ?? null,
              })),
            });
        const chargePendings = lockedCharges.map((row) => ({
          row,
          remaining: money(chargeRemaining(row)),
        }));

        const effectiveChargeClientRequestId =
          input.clientRequestId?.trim() ||
          `SALE-PAY:${input.invoiceId}:${randomUUID()}`;

        const receiptIds: number[] = [];
        const receiptIdsByLegIndex: number[][] = legs.map(() => []);
        let nextPaymentMethod: string | null = inv.paymentMethod ?? null;
        let installmentPaidBefore = money(inv.paidAmount);
        let goodsAppliedTotal = money(0);
        for (let idx = 0; idx < legs.length; idx++) {
          const leg = legs[idx]!;
          const splitAlloc = combinedPlan.allocations[idx]!;
          const goodsLegAmount = money(splitAlloc.goodsAmount);
          const chargeLegAmount = money(splitAlloc.chargeAmount);
          const legRef =
            leg.method === "CASH"
              ? leg.reference?.trim() || null
              : (referenceByLegIndex.get(idx) ?? null);
          if (goodsLegAmount.gt(0)) {
            const rRes = await tx.insert(receipts).values({
              invoiceId: input.invoiceId,
              branchId: Number(inv.branchId),
              shiftId: leg.method === "CASH" || leg.method === "CARD" ? shiftId : null,
              // cashBucket=DRAWER للنقد، NULL لغير النقد — مرآة لـcreateSale ولـvoucherService.
              cashBucket: leg.method === "CASH" ? "DRAWER" : null,
              direction: "IN",
              amount: toDbMoney(goodsLegAmount),
              paymentMethod: leg.method,
              referenceNumber: legRef,
              status: "COMPLETED",
              createdBy: actor.userId,
            });
            const legReceiptId = extractInsertId(rRes);
            await applyInstallmentReceiptEffectTx(
              tx,
              { ...inv, paidAmount: toDbMoney(installmentPaidBefore) },
              goodsLegAmount,
              {
                sourceReceiptId: legReceiptId,
                effectReceiptId: legReceiptId,
                effectKey: `SALE:${legReceiptId}`,
              },
            );
            installmentPaidBefore = installmentPaidBefore.plus(goodsLegAmount);
            goodsAppliedTotal = goodsAppliedTotal.plus(goodsLegAmount);
            receiptIds.push(legReceiptId);
            receiptIdsByLegIndex[idx]!.push(legReceiptId);
            nextPaymentMethod = mixedAwarePaymentMethod(
              nextPaymentMethod,
              leg.method,
            );

            const paymentRole = paymentAssetRole(
              leg.method,
              leg.method === "CASH" ? "DRAWER" : null,
              "IN",
            );
            const paymentPostingSource = {
              roleDebits: { [paymentRole]: goodsLegAmount },
              roleCredits: { AR: goodsLegAmount },
            };
            await postEntry(tx, {
              entryType: "PAYMENT_IN",
              branchId: Number(inv.branchId),
              invoiceId: input.invoiceId,
              receiptId: legReceiptId,
              customerId: inv.customerId,
              amount: goodsLegAmount,
              postingIntent: createPostingIntent(
                "PAYMENT_IN_CUSTOMER",
                "PAYMENT_IN",
                [
                  debitLine(paymentRole, goodsLegAmount),
                  creditLine("AR", goodsLegAmount),
                ],
                paymentPostingSource,
              ),
              postingSourceComponents: paymentPostingSource,
            });
          }
          if (chargeLegAmount.gt(0)) {
            if (
              leg.method !== "CASH" &&
              leg.method !== "CARD" &&
              leg.method !== "TRANSFER" &&
              leg.method !== "WALLET"
            ) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: "تعذّر تحصيل الأجور الإضافية بهذه الوسيلة",
                  why: `وسيلة الدفع «${paymentMethodCompact(leg.method)}» غير مفعلة لقبض الأجور المرتبطة بالفاتورة`,
                  doThis: "اختر نقداً أو بطاقة أو تحويلاً أو محفظة إلكترونية",
                }),
              });
            }
            let remCharge = chargeLegAmount;
            const chargeAllocs: Array<{ chargeId: number; amount: string }> = [];
            for (const target of chargePendings) {
              if (!remCharge.gt(0)) break;
              if (!target.remaining.gt(0)) continue;
              const take = remCharge.lt(target.remaining)
                ? remCharge
                : target.remaining;
              chargeAllocs.push({
                chargeId: target.row.id,
                amount: toDbMoney(take),
              });
              target.remaining = target.remaining.minus(take);
              remCharge = remCharge.minus(take);
            }
            const chargeCollection = await collectInvoiceChargesInTx(
              tx,
              {
                branchId: Number(inv.branchId),
                invoiceId: input.invoiceId,
                customerId: inv.customerId,
                clientRequestId: effectiveChargeClientRequestId,
                sourceHash: idempotencyHash({
                  invoiceId: input.invoiceId,
                  clientRequestId: effectiveChargeClientRequestId,
                  idx,
                }),
                paymentIndex: idx,
                tender: {
                  method: leg.method,
                  cashBucket: leg.method === "CASH" ? "DRAWER" : null,
                  shiftId: leg.method === "CASH" || leg.method === "CARD" ? shiftId : null,
                  reference: legRef,
                  externalPaymentAttemptId: leg.externalPaymentAttemptId ?? null,
                },
                allocations: chargeAllocs,
                skipCounterSettlement: true,
              },
              actor,
            );
            receiptIds.push(chargeCollection.receiptId);
            receiptIdsByLegIndex[idx]!.push(chargeCollection.receiptId);
          }
        }

        let feeHeldReceiptId: number | null = null;
        if (deliveryFeeIncluded.gt(0)) {
          const feeLeg = legs[feeCarrierLegIndex]!;
          if (
            feeLeg.method !== "CASH" &&
            feeLeg.method !== "CARD" &&
            feeLeg.method !== "TRANSFER" &&
            feeLeg.method !== "WALLET"
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "تعذّر قبض أجرة التوصيل بهذه الوسيلة",
                why: `وسيلة الدفع «${paymentMethodCompact(feeLeg.method)}» غير مفعلة لأمانة أجرة التوصيل`,
                doThis: "استخدم البطاقة أو النقد لقبض أجرة التوصيل",
              }),
            });
          }
          const feeLegRef =
            feeLeg.method === "CASH"
              ? feeLeg.reference?.trim() || null
              : (referenceByLegIndex.get(feeCarrierLegIndex) ?? null);
          const feeHeldRes = await recordDeliveryFeeHeldInTx(tx, {
            branchId: Number(inv.branchId),
            shiftId:
              feeLeg.method === "CASH" || feeLeg.method === "CARD"
                ? shiftId
                : null,
            invoiceId: input.invoiceId,
            amount: deliveryFeeIncluded,
            tender: {
              method: feeLeg.method,
              reference: feeLegRef,
              externalPaymentAttemptId: feeLeg.externalPaymentAttemptId ?? null,
              externalPaymentDeviceId: feeLeg.externalPaymentDeviceId ?? null,
              combinedWithPaymentIndex:
                receiptIdsByLegIndex[feeCarrierLegIndex]!.length > 0
                  ? feeCarrierLegIndex
                  : 0,
            },
            actorUserId: actor.userId,
            description: "أجرة توصيل مقبوضة بالبطاقة/الكاونتر عند التسليم",
          });
          feeHeldReceiptId = feeHeldRes.receiptId;
          receiptIds.push(feeHeldRes.receiptId);
          receiptIdsByLegIndex[feeCarrierLegIndex]!.push(feeHeldRes.receiptId);
        }

        for (const { leg, index } of nonCashIndexed) {
          await consumeExternalReceiptAllocationsTx(
            tx,
            {
              branchId: Number(inv.branchId),
              channel: "SALES_COLLECTION",
              method: leg.method,
              amount: expectedAttemptAmountForLeg(index, leg.amount),
              attemptId: leg.externalPaymentAttemptId,
              deviceId: leg.externalPaymentDeviceId,
            },
            receiptIdsByLegIndex[index]!,
            actor,
          );
        }

        const firstReceiptId = receiptIds[0]!;
        if (
          input.clientRequestId &&
          (extraUnpaid.gt(0) ||
            deliveryFeeIncluded.gt(0) ||
            receiptIds.length !== legs.length)
        ) {
          const [firstRow] = await tx
            .select({ internalNote: receipts.internalNote })
            .from(receipts)
            .where(eq(receipts.id, firstReceiptId))
            .limit(1);
          let existingNote: Record<string, unknown> = {};
          if (firstRow?.internalNote) {
            try {
              const parsed = JSON.parse(firstRow.internalNote);
              existingNote =
                parsed && typeof parsed === "object" && !Array.isArray(parsed)
                  ? (parsed as Record<string, unknown>)
                  : { legacyInternalNote: firstRow.internalNote };
            } catch {
              existingNote = { legacyInternalNote: firstRow.internalNote };
            }
          }
          await tx
            .update(receipts)
            .set({
              internalNote: JSON.stringify({
                ...existingNote,
                ...(deliveryFeeIncluded.gt(0)
                  ? {
                      includeDeliveryFeeAmount: toDbMoney(deliveryFeeIncluded),
                    }
                  : {}),
                salePayLegs: legs.map((l, idx) => ({
                  method: l.method,
                  amount: toDbMoney(money(l.amount)),
                  receiptIds: receiptIdsByLegIndex[idx]!,
                })),
              }),
            })
            .where(eq(receipts.id, firstReceiptId));
        }
        if (input.clientRequestId) {
          await recordIdempotencyKey(
            tx,
            "sale.pay",
            input.clientRequestId,
            firstReceiptId,
          );
        }

        const newPaid = money(inv.paidAmount).plus(goodsAppliedTotal);
        const status = computeInvoiceStatus(
          inv.total,
          toDbMoney(newPaid),
          inv.returnedTotal ?? "0",
        );
        if (goodsAppliedTotal.gt(0)) {
          await tx
            .update(invoices)
            .set({
              paidAmount: toDbMoney(newPaid),
              status,
              paymentDate: new Date(),
              paymentMethod: nextPaymentMethod,
            })
            .where(eq(invoices.id, input.invoiceId));
          if (inv.customerId) {
            await adjustCustomerBalance(
              tx,
              Number(inv.customerId),
              goodsAppliedTotal.neg(),
            );
          }
        }
        const deliveryClaimChanged = await registerCounterCollectionTx(tx, {
          invoiceId: input.invoiceId,
          amount,
          actorUserId: actor.userId,
          refKey: input.clientRequestId ?? `RECEIPT:${firstReceiptId}`,
          receiptId: firstReceiptId,
          receiptIds,
          allowInTransitCounter: effectiveAllowInTransitCounter,
          convertCourierFeeToCounter:
            hasActiveOrDeliveredConsignment && feeHeldReceiptId != null
              ? { receiptId: feeHeldReceiptId, amount: deliveryFeeIncluded }
              : null,
          confirmDeliveryIfZeroRemaining: Boolean(input.confirmDeliveryNow),
        });
        if (
          !hasActiveOrDeliveredConsignment &&
          feeHeldReceiptId != null &&
          deliveryFeeIncluded.gt(0)
        ) {
          const existingPlannedFee = round2(money(inv.plannedDeliveryFee ?? "0"));
          const nextPlannedFee = existingPlannedFee.gt(deliveryFeeIncluded)
            ? existingPlannedFee
            : deliveryFeeIncluded;
          await tx
            .update(invoices)
            .set({
              hasDelivery: true,
              deliveryFeeCollection: "COUNTER",
              plannedDeliveryFee: toDbMoney(nextPlannedFee),
            })
            .where(eq(invoices.id, input.invoiceId));
        }
        if (
          deliveryFeeIncluded.gt(0) &&
          hasActiveOrDeliveredConsignment &&
          !deliveryClaimChanged?.feeConvertedToCounter
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذر قبض أجرة التوصيل من الكاونتر لهذه الفاتورة",
              why: "الإرسالية المرتبطة بالفاتورة ليست قيد التوصيل بأجرة مندوب قابلة للتحويل (ربما سُلِّمت أو سُوّيت أو أُلغيت للتو)",
              doThis:
                "حدّث شاشة الفاتورة وألغِ شمول أجرة التوصيل ثم حصّل متبقي البضاعة فقط",
            }),
          });
        }

        await syncInvoiceSadaqahInTx(tx, input.invoiceId, actor.userId);

        if (
          status === "PAID" &&
          inv.sourceType === "ONLINE" &&
          !deliveryClaimChanged?.deliveryConfirmed
        ) {
          const walkInOrders = await tx
            .select({
              id: onlineOrders.id,
              orderNumber: onlineOrders.orderNumber,
              branchId: onlineOrders.branchId,
              customerId: onlineOrders.customerId,
              total: onlineOrders.total,
            })
            .from(onlineOrders)
            .where(
              and(
                eq(onlineOrders.invoiceId, input.invoiceId),
                eq(onlineOrders.status, "PROCESSING"),
              ),
            )
            .for("update");
          for (const ord of walkInOrders) {
            const [liveConsignment] = await tx
              .select({ id: deliveryConsignments.id })
              .from(deliveryConsignments)
              .where(
                and(
                  eq(deliveryConsignments.branchId, Number(ord.branchId)),
                  eq(deliveryConsignments.invoiceId, input.invoiceId),
                  ne(deliveryConsignments.parcelStatus, "CANCELLED"),
                ),
              )
              .limit(1);
            if (liveConsignment) continue;
            await tx
              .update(onlineOrders)
              .set({ status: "DELIVERED" })
              .where(eq(onlineOrders.id, Number(ord.id)));
            if (ord.customerId != null) {
              await awardDeliveredOnlineOrderPoints(tx, {
                onlineOrderId: Number(ord.id),
                customerId: Number(ord.customerId),
                total: String(ord.total),
              });
            }
          }
        }

        return {
          invoiceId: input.invoiceId,
          receiptId: firstReceiptId,
          receiptIds,
          ...(feeHeldReceiptId != null ? { feeHeldReceiptId } : {}),
          paidAmount: toDbMoney(newPaid),
          status,
          ...(deliveryClaimChanged
            ? {
                deliveryClaimChanged,
                ...(deliveryClaimChanged.notice
                  ? { notice: deliveryClaimChanged.notice }
                  : {}),
                ...(deliveryClaimChanged.deliveryConfirmed
                  ? { deliveryConfirmed: true }
                  : {}),
                ...(deliveryClaimChanged.feeConvertedToCounter
                  ? { feeConvertedToCounter: true }
                  : {}),
              }
            : {}),
        };
      };

      const nonCashIndexed = legs
        .map((leg, index) => ({ leg, index }))
        .filter((item) => item.leg.method !== "CASH")
        .sort(
          (a, b) =>
            Number(a.leg.externalPaymentAttemptId ?? 0) -
            Number(b.leg.externalPaymentAttemptId ?? 0),
        );

      if (nonCashIndexed.length > 0) {
        const referenceByLegIndex = new Map<number, string | null>();
        for (const { leg, index } of nonCashIndexed) {
          const lockedAttempt = await lockConfirmedExternalPaymentAttempt(
            tx,
            {
              branchId: Number(invPreview.branchId),
              channel: "SALES_COLLECTION",
              method: leg.method,
              amount: expectedAttemptAmountForLeg(index, leg.amount),
              attemptId: leg.externalPaymentAttemptId,
              deviceId: leg.externalPaymentDeviceId,
            },
            actor,
          );
          referenceByLegIndex.set(index, lockedAttempt.externalReference);
        }
        return writePayment(referenceByLegIndex);
      }

      return writePayment(new Map());
    }),
  );
}

/**
 * طريقة الدفع المعروضة على الفاتورة بعد دفعةٍ جديدة.
 *
 * فارغة ⇒ الطريقة الجديدة · مطابقة ⇒ كما هي · مختلفة ⇒ `MIXED`.
 * لا تُستعمَل قطّ في حسابٍ ماليّ — العَرض والفلترة فقط؛ التفصيل الحاكم في `receipts`.
 */
export function mixedAwarePaymentMethod(
  current: string | null | undefined,
  incoming: string,
): string {
  if (!current) return incoming;
  return current === incoming ? current : "MIXED";
}
