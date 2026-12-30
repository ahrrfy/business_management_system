/**
 * شطب نيّةٍ عالقة (٣٠/٧/٢٦، قرار المالك) — مسار إنهاء `NEEDS_REVIEW`.
 *
 * **المشكلة التي يحلّها:** كرتٌ صدر من جهاز المزوّد ثمّ ضاع البيع (انقطاع/إغلاق متصفّح).
 * النيّة تعلق في `NEEDS_REVIEW`، وحجزُ محفظتها **لا يُحرَّر عمداً** (المال مستحقّ فعلاً)
 * لكن لم يكن ثمّة ما يُنهيها ⇒ الحجز مجمَّدٌ أبداً، والرصيد المتاح يتآكل بكل حالة،
 * والمطابقة اليومية تُظهر فرقاً دائماً لا يُغلق.
 *
 * **لماذا هو خسارة لا تسوية:** دفعنا حصة المزوّد ولم نقبض من زبون. فالقيد `DIGITAL_WRITEOFF`
 * **cost-only** (revenue=0، cost=الحصة، profit=−الحصة) على نمط `DELIVERY_WRITEOFF` — لا حركة
 * أصلٍ صفرية كبقية `DIGITAL_WALLET_*`. الدفاتر تُظهر الخسارة ولا تُخفيها.
 *
 * **لماذا باعتمادٍ ثنائيّ:** الشطب بابُ إخفاء عجزٍ بفاعلٍ واحد — لذا طالبٌ ثمّ معتمِدٌ آخر
 * (مالك النظام وحده مستثنى بصفته المرجع النهائي).
 * الطلب **لا يمسّ مالاً إطلاقاً**؛ كل الأثر المالي في الاعتماد وحده وداخل معاملة واحدة.
 *
 * **مساران بحسب نمط التسوية** (كلاهما ينتهي بنفس الخسارة، ويختلفان في مصدرها):
 *   • PREPAID — الجهاز خصم فعلاً: الحجز يُستهلَك ورصيد المحفظة ينزل بالحصة فيطابق الواقع.
 *   • POSTPAID — المزوّد سيُطالبنا: ذمّته ترتفع بالحصة (لا محفظة ولا حجز أصلاً).
 */
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { assertServiceOperationTx, type ServiceOperationActor } from "../authorization/operationAuthority";
import { and, eq, inArray } from "drizzle-orm";
import {
  digitalProviders,
  digitalSaleIntentItems,
  digitalSaleIntents,
  digitalSaleReviewResolutions,
  digitalWalletReservations,
  digitalWalletTransactions,
  digitalWallets,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { adjustSupplierBalance, postEntry } from "../ledgerService";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import { money, sumMoney, toDbMoney } from "../money";
import type { Actor } from "../tx";
import { logAuditTx } from "../auditService";
import { rethrowIfTransactionFatal } from "../../lib/txFatalError";
import { resolveApprovalActor } from "../approval/ownerGate";
import { releaseIntentInventory } from "./inventoryReservationService";
import { assertCaptureResolvedBeforeClosure } from "./captureDisposition";

async function auditLog(tx: Tx, actor: Actor, action: string, entityId: number, details: unknown): Promise<void> {
  try {
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: actor.branchId },
      {
        action,
        entityType: "digitalSaleIntent",
        entityId: String(entityId),
        newValue: details,
      },
    );
  } catch (err) {
    rethrowIfTransactionFatal(err);
    // best-effort — نفس اصطلاح بقية خدمات الوحدة (لا يُسقِط عمليةً مالية لأجل سطر تدقيق).
  }
}

async function lockIntent(tx: Tx, intentId: number) {
  const [intent] = await tx
    .select()
    .from(digitalSaleIntents)
    .where(eq(digitalSaleIntents.id, intentId))
    .for("update");
  if (!intent) throw new TRPCError({ code: "NOT_FOUND", message: "النيّة غير موجودة" });
  return intent;
}

/**
 * البنود التي **صدرت كروتها فعلاً** — هي وحدها موضوع الشطب. البند الفاشل/المعلّق لا كلفة له
 * (لم يخصم الجهاز شيئاً) فشطبه يُحمّل المكتبة خسارةً لم تقع.
 */
async function issuedItems(tx: Tx, intentId: number) {
  return tx
    .select({
      id: digitalSaleIntentItems.id,
      providerId: digitalSaleIntentItems.providerId,
      providerShare: digitalSaleIntentItems.providerShareSnapshot,
      providerReference: digitalSaleIntentItems.providerReference,
    })
    .from(digitalSaleIntentItems)
    .where(
      and(
        eq(digitalSaleIntentItems.intentId, intentId),
        eq(digitalSaleIntentItems.fulfillmentStatus, "SUCCESS"),
      ),
    );
}

/* ─── ① الطلب — بلا أيّ أثرٍ ماليّ ─────────────────────────────────────────── */

export async function requestWriteoff(
  tx: Tx,
  input: { intentId: number; reason: string },
  actor: Actor & ServiceOperationActor,
): Promise<{ intentId: number; issuedCount: number; amount: string }> {
  await assertServiceOperationTx(tx, actor, "digitalCards.sales.requestWriteoff");
  const reason = input.reason.trim();
  if (reason.length < 3) throw new TRPCError({ code: "BAD_REQUEST", message: "اكتب سبباً واضحاً للشطب" });

  const intent = await lockIntent(tx, input.intentId);
  const resolvedRequester = await resolveApprovalActor(tx, actor, { current: true });
  if (actor.role !== "admin" && !resolvedRequester.isOwner && Number(intent.branchId) !== Number(actor.branchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر تقديم طلب الشطب",
        why: "نية البيع المحددة تتبع فرع آخر خارج نطاق صلاحيتك",
        doThis: "تحقق من العمل ضمن فرعك المسند أو راجع الإدارة",
      }),
    });
  }
  await assertCaptureResolvedBeforeClosure(tx, intent);
  if (intent.status === "WRITEOFF_PENDING") {
    throw new TRPCError({ code: "CONFLICT", message: "للنيّة طلب شطبٍ معلّق — ينتظر اعتماد مديرٍ آخر" });
  }
  if (intent.status !== "NEEDS_REVIEW") {
    throw new TRPCError({
      code: "CONFLICT",
      message: "الشطب لا يكون إلا لنيّةٍ تحت المراجعة — لا تُشطب نيّةٌ مثبَّتة أو ملغاة",
    });
  }
  const [pendingRes] = await tx
    .select({ id: digitalSaleReviewResolutions.id })
    .from(digitalSaleReviewResolutions)
    .where(
      and(
        eq(digitalSaleReviewResolutions.intentId, input.intentId),
        eq(digitalSaleReviewResolutions.status, "PENDING"),
      ),
    )
    .limit(1);
  if (pendingRes) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر تقديم طلب الشطب",
        why: `يوجد قرار مراجعة معلّق (#${pendingRes.id}) على هذه النية`,
        doThis: "اعتمد أو ارفض قرار المراجعة المعلّق أولاً قبل فتح طلب شطب جديد",
      }),
    });
  }

  const items = await issuedItems(tx, input.intentId);
  if (items.length === 0) {
    // حارس: نيّةٌ بلا كرتٍ صادر تُلغى بلا شطبٍ ولا خسارة (`cancelIntent` يحرّر حجزها).
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "لا كرت صادراً في هذه النيّة — ألغِها بدل شطبها (الإلغاء يحرّر الحجز بلا خسارة)",
    });
  }

  await tx
    .update(digitalSaleIntents)
    .set({
      status: "WRITEOFF_PENDING",
      writeoffRequestedBy: actor.userId,
      writeoffRequestedAt: new Date(),
      writeoffReason: reason,
    })
    .where(eq(digitalSaleIntents.id, input.intentId));

  const amount = sumMoney(items.map((i) => i.providerShare));
  await auditLog(tx, actor, "digitalCards.intent.writeoffRequested", input.intentId, {
    issuedCount: items.length,
    amount: toDbMoney(amount),
    reason,
  });

  const resolvedActor = await resolveApprovalActor(tx, actor);
  if (resolvedActor.isOwner) {
    await approveWriteoff(tx, { intentId: input.intentId }, { ...actor, isOwner: true, role: "admin" });
  }

  return { intentId: input.intentId, issuedCount: items.length, amount: toDbMoney(amount) };
}

/* ─── ② الاعتماد — كلّ الأثر المالي هنا، وداخل معاملة واحدة ────────────────── */

export async function approveWriteoff(
  tx: Tx,
  input: { intentId: number },
  actor: Actor & ServiceOperationActor,
): Promise<{ intentId: number; writtenOff: number; loss: string }> {
  await assertServiceOperationTx(tx, actor, "digitalCards.sales.approveWriteoff", ["digitalCards.sales.approveReviewResolution"]);

  const intent = await lockIntent(tx, input.intentId);
  await assertCaptureResolvedBeforeClosure(tx, intent);
  if (intent.status === "WRITTEN_OFF") {
    throw new TRPCError({ code: "CONFLICT", message: "النيّة مشطوبة مسبقاً" });
  }
  if (intent.status !== "WRITEOFF_PENDING") {
    throw new TRPCError({ code: "CONFLICT", message: "لا طلب شطبٍ معلّقاً على هذه النيّة" });
  }
  // فصل المهام: المُعتمِد ≠ الطالب. مالك النظام وحده مستثنى بصفته المرجع النهائي.
  const resolvedApprover = await resolveApprovalActor(tx, actor, { current: true });
  if (Number(intent.writeoffRequestedBy) === actor.userId && !resolvedApprover.isOwner) {
    throw new TRPCError({ code: "FORBIDDEN", message: "لا يعتمد الشطب من طلبه — يلزم مديرٌ آخر" });
  }
  // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط يعبُران (owner مُطبَّع ⇒ admin)؛ المدير لا يشطب نيّة فرعٍ آخر.
  if (actor.role !== "admin" && !resolvedApprover.isOwner && Number(intent.branchId) !== Number(actor.branchId)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "النيّة تخصّ فرعاً آخر" });
  }

  const items = await issuedItems(tx, input.intentId);
  if (items.length === 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "لا كرت صادراً في هذه النيّة" });
  }
  const branchId = Number(intent.branchId);
  const reason = intent.writeoffReason ?? "";

  /* أنماط التسوية لكل مزوّدٍ في النيّة — الحصة تعود من مصدرها الصحيح. */
  const providerIds = Array.from(new Set(items.map((i) => Number(i.providerId))));
  const providers = await tx
    .select({
      id: digitalProviders.id,
      supplierId: digitalProviders.supplierId,
    })
    .from(digitalProviders)
    .where(inArray(digitalProviders.id, providerIds));
  const modeById = new Map(providers.map((p) => [Number(p.id), p]));
  const issuedByProvider = new Map<number, ReturnType<typeof money>>();
  for (const item of items) {
    const providerId = Number(item.providerId);
    issuedByProvider.set(
      providerId,
      (issuedByProvider.get(providerId) ?? money(0)).plus(money(item.providerShare)),
    );
  }

  /* ② أ — المسبق: استهلاك الحجز وخفض الرصيد بالحصة (مطابقةً لما خصمه الجهاز فعلاً). */
  const reservations = await tx
    .select()
    .from(digitalWalletReservations)
    .where(eq(digitalWalletReservations.intentId, input.intentId));
  if (reservations.some((reservation) => reservation.status !== "ACTIVE")) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر شطب حجز محفظة البطاقة الرقمية",
        why: "حجز المحفظة المرتبط بهذه العملية عُولج مسبقاً ولم يعد نشطاً",
        doThis: "حدّث تفاصيل العملية للتحقق من حالتها الحالية",
      }),
    });
  }
  const prepaidProviderIds = new Set<number>();

  // قفلٌ بترتيب walletId تصاعدياً — نفس اصطلاح `prepare`/`approveReversal` (منع deadlock).
  for (const r of [...reservations].sort((a, b) => Number(a.walletId) - Number(b.walletId))) {
    const walletId = Number(r.walletId);
    const [w] = await tx
      .select({
        id: digitalWallets.id,
        providerId: digitalWallets.providerId,
        branchId: digitalWallets.branchId,
        currentBalance: digitalWallets.currentBalance,
        reservedBalance: digitalWallets.reservedBalance,
      })
      .from(digitalWallets)
      .where(eq(digitalWallets.id, walletId))
      .for("update");
    if (!w) throw new TRPCError({ code: "NOT_FOUND", message: "المحفظة غير موجودة" });

    const providerId = Number(w.providerId);
    if (prepaidProviderIds.has(providerId)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعارض في ربط محافظ المزوّد",
          why: `المزوّد رقم ${providerId} مرتبط بأكثر من محفظة في نفس عملية البيع`,
          doThis: "راجع إعدادات محافظ البطاقات الرقمية مع الإدارة",
        }),
      });
    }
    if (Number(w.branchId) !== branchId) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعارض فرع محفظة البطاقة الرقمية",
          why: "حجز المحفظة يتبع فرعاً مختلفاً عن فرع العملية الحالية",
          doThis: "تأكد من فرع المحفظة واطلب مراجعة مدير النظام",
        }),
      });
    }
    prepaidProviderIds.add(providerId);

    const reservedAmount = money(r.amount);
    const issuedAmount = issuedByProvider.get(providerId) ?? money(0);
    if (issuedAmount.gt(reservedAmount)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "حصة المزوّد تتجاوز المبلغ المحجوز بالمحفظة",
          why: "قيمة البطاقات الصادرة أعلى من رصيد الحجز المسجّل لهذه العملية",
          doThis: "راجع سجل حركات محفظة البطاقات الرقمية قبل المتابعة",
        }),
      });
    }
    const nextBalance = money(w.currentBalance).minus(issuedAmount);
    const nextReserved = money(w.reservedBalance).minus(reservedAmount);
    if (nextBalance.lt(0)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "الشطب يجعل رصيد المحفظة سالباً — راجِع الحركات" });
    }
    if (nextReserved.lt(0)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "الرصيد المحجوز في المحفظة أقل من قيمة الحجز",
          why: "رصيد الحجوزات المسجل على المحفظة لا يغطي مبلغ حجز هذه العملية",
          doThis: "راجع كشف حركات المحفظة مع المحاسب أو المدير",
        }),
      });
    }

    if (issuedAmount.gt(0)) {
      await tx.insert(digitalWalletTransactions).values({
        walletId,
        branchId: Number(w.branchId),
        type: "WRITEOFF",
        direction: "OUT",
        amount: toDbMoney(issuedAmount),
        balanceAfter: toDbMoney(nextBalance),
        transactionNumber: `DWO-${input.intentId}-${walletId}`,
        clientRequestId: `WOFF:${input.intentId}:${walletId}`,
        createdBy: actor.userId,
        approvedBy: actor.userId,
        approvedAt: new Date(),
        notes: `شطب نيّة عالقة #${input.intentId} — ${reason}`.trim(),
      });
      // The issued code is first recognized as digital inventory, then the aggregate
      // DIGITAL_WRITEOFF entry below expenses that inventory. This preserves the
      // wallet-to-inventory asset trail even when finalization never produced an invoice.
      await postEntry(tx, {
        entryType: "DIGITAL_WALLET_CONSUMPTION",
        branchId,
        digitalWalletId: walletId,
        amount: issuedAmount,
        revenue: money(0),
        cost: money(0),
        profit: money(0),
        dedupeKey: `DIGITAL:WCONS:WOFF:${input.intentId}:${walletId}`,
        notes: `إثبات مخزون كروت مشطوب من نيّة #${input.intentId}`,
        createdBy: actor.userId,
        postingIntent: createPostingIntent(
          "DIGITAL_WALLET_CONSUMPTION_SALE",
          "DIGITAL_WALLET_CONSUMPTION",
          [debitLine("INVENTORY", issuedAmount), creditLine("DIGITAL_WALLET", issuedAmount)],
        ),
      });
    }

    await tx
      .update(digitalWallets)
      .set({
        currentBalance: toDbMoney(nextBalance),
        // Consume only confirmed successes; release the unused part of the reservation.
        reservedBalance: toDbMoney(nextReserved),
      })
      .where(eq(digitalWallets.id, walletId));

    await tx
      .update(digitalWalletReservations)
      .set(issuedAmount.gt(0)
        ? { amount: toDbMoney(issuedAmount), status: "CONSUMED", consumedAt: new Date() }
        : { status: "RELEASED", releasedAt: new Date() })
      .where(eq(digitalWalletReservations.id, Number(r.id)));
  }

  /* ② ب — الآجل: ذمّة المزوّد ترتفع بالحصة (سيُطالبنا بكرتٍ أصدره). */
  const postpaidByProvider = new Map<number, { supplierId: number; amount: ReturnType<typeof money> }>();
  for (const i of items) {
    const providerId = Number(i.providerId);
    if (prepaidProviderIds.has(providerId)) continue;
    const provider = modeById.get(providerId);
    if (!provider) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "مزوّد البطاقة الرقمية غير موجود",
          why: "تعذّر العثور على سجل المزوّد المرتبط ببند البطاقة الرقمية",
          doThis: "راجع قائمة مزوّدي البطاقات الرقمية وتأكد من سلامة الربط",
        }),
      });
    }
    const previous = postpaidByProvider.get(providerId);
    postpaidByProvider.set(providerId, {
      supplierId: Number(provider.supplierId),
      amount: (previous?.amount ?? money(0)).plus(money(i.providerShare)),
    });
  }
  for (const providerId of Array.from(postpaidByProvider.keys()).sort((a, b) => a - b)) {
    const payable = postpaidByProvider.get(providerId)!;
    await postEntry(tx, {
      entryType: "PURCHASE",
      supplierId: payable.supplierId,
      branchId,
      amount: payable.amount,
      revenue: money(0),
      cost: money(0),
      profit: money(0),
      dedupeKey: `DIGITAL:APWOFF:${input.intentId}:${providerId}`,
      notes: `استحقاق مزوّد لكروت مشطوبة من نيّة #${input.intentId}`,
      createdBy: actor.userId,
      postingIntent: createPostingIntent(
        "PURCHASE_DIGITAL",
        "PURCHASE",
        [debitLine("INVENTORY", payable.amount), creditLine("AP", payable.amount)],
      ),
    });
    await adjustSupplierBalance(tx, payable.supplierId, payable.amount);
  }

  /* ② ج — القيد: خسارةٌ بمقدار الحصة كاملةً، أياً كان مصدرها. */
  const loss = sumMoney(items.map((i) => i.providerShare));
  await postEntry(tx, {
    entryType: "DIGITAL_WRITEOFF",
    branchId,
    amount: loss,
    revenue: money(0),
    cost: loss,
    profit: money(0).minus(loss),
    dedupeKey: `DIGITAL:WOFF:${input.intentId}`,
    notes: `شطب نيّة كروت عالقة #${input.intentId} — ${reason}`.trim(),
    createdBy: actor.userId,
    postingIntent: createPostingIntent(
      "DIGITAL_WRITEOFF_EXPENSE",
      "DIGITAL_WRITEOFF",
      [debitLine("LOSSES", loss), creditLine("INVENTORY", loss)],
    ),
  });

  // الشطب يثبت خسارة الكروت الصادرة فقط؛ البضاعة العادية لم تُفوتر ولم تُسلّم، فتتحرر.
  await releaseIntentInventory(tx, input.intentId);

  await tx
    .update(digitalSaleIntents)
    .set({ status: "WRITTEN_OFF", writeoffApprovedBy: actor.userId, writeoffApprovedAt: new Date() })
    .where(eq(digitalSaleIntents.id, input.intentId));

  await auditLog(tx, actor, "digitalCards.intent.writeoffApproved", input.intentId, {
    writtenOff: items.length,
    loss: toDbMoney(loss),
    requestedBy: intent.writeoffRequestedBy,
    reason,
    references: items.map((i) => i.providerReference).filter(Boolean),
  });

  return { intentId: input.intentId, writtenOff: items.length, loss: toDbMoney(loss) };
}

/* ─── ③ الرفض — يعيدها للطابور بلا أثرٍ ماليّ ──────────────────────────────── */

export async function rejectWriteoff(
  tx: Tx,
  input: { intentId: number; reason?: string | null },
  actor: Actor & ServiceOperationActor,
): Promise<{ intentId: number }> {
  await assertServiceOperationTx(tx, actor, "digitalCards.sales.rejectWriteoff");
  const intent = await lockIntent(tx, input.intentId);
  const resolvedRejecter = await resolveApprovalActor(tx, actor, { current: true });
  if (actor.role !== "admin" && !resolvedRejecter.isOwner && Number(intent.branchId) !== Number(actor.branchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر رفض طلب الشطب",
        why: "نية البيع المحددة تتبع فرع آخر خارج نطاق صلاحيتك",
        doThis: "تحقق من العمل ضمن فرعك المسند أو راجع الإدارة",
      }),
    });
  }
  if (intent.status !== "WRITEOFF_PENDING") {
    throw new TRPCError({ code: "CONFLICT", message: "لا طلب شطبٍ معلّقاً على هذه النيّة" });
  }
  if (Number(intent.writeoffRequestedBy) === actor.userId && !resolvedRejecter.isOwner) {
    throw new TRPCError({ code: "FORBIDDEN", message: "لا يبتّ في الطلب من قدّمه — يلزم مديرٌ آخر" });
  }

  await tx
    .update(digitalSaleIntents)
    .set({
      status: "NEEDS_REVIEW",
      writeoffRequestedBy: null,
      writeoffRequestedAt: null,
      writeoffReason: null,
    })
    .where(eq(digitalSaleIntents.id, input.intentId));

  await auditLog(tx, actor, "digitalCards.intent.writeoffRejected", input.intentId, {
    requestedBy: intent.writeoffRequestedBy,
    requestReason: intent.writeoffReason,
    rejectReason: input.reason ?? null,
  });

  return { intentId: input.intentId };
}
