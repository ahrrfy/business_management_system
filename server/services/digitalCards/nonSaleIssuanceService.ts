import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  branches,
  digitalCurrentPrices,
  digitalOfferingBranches,
  digitalOfferings,
  digitalPriceVersions,
  digitalProviders,
  digitalSaleIntentItems,
  digitalSaleIntents,
  digitalWalletReservations,
  digitalWalletTransactions,
  digitalWallets,
  products,
  productUnits,
  productVariants,
} from "../../../drizzle/schema";
import { normalizeDigitalSaleReference } from "../../../shared/digitalSale";
import { appErrorMessage } from "../../../shared/errors";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { normalizeIraqPhoneE164, phoneSuffix10 } from "../../lib/phone";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import { adjustSupplierBalance, postEntry } from "../ledgerService";
import { money, sumMoney, toDbMoney } from "../money";
import type { Actor } from "../tx";

export type DigitalNonSaleKind = "GIFT" | "EXPENSE";

export interface DigitalNonSaleLineInput {
  offeringId: number;
  priceVersionId: number;
  providerReference?: string | null;
  providerBasketKey?: string | null;
  student?: {
    studentName: string;
    studentPhone: string;
  } | null;
}

export interface ResolvedDigitalNonSaleLine {
  input: DigitalNonSaleLineInput;
  lineKey: string;
  offeringId: number;
  variantId: number;
  productUnitId: number;
  providerId: number;
  supplierId: number;
  settlementMode: "PREPAID" | "POSTPAID";
  walletId: number | null;
  name: string;
  offeringType: string;
  subscriptionDurationDays: number | null;
  priceVersionId: number;
  sellPrice: string;
  providerShare: string;
  marginAmount: string;
  providerReference: string | null;
  providerBasketKey: string | null;
  studentName: string | null;
  studentPhone: string | null;
}

function isDuplicateKeyErr(error: unknown): boolean {
  const err = error as { code?: string; errno?: number; cause?: { code?: string; errno?: number } };
  return (
    err?.code === "ER_DUP_ENTRY" ||
    err?.errno === 1062 ||
    err?.cause?.code === "ER_DUP_ENTRY" ||
    err?.cause?.errno === 1062
  );
}

export async function resolveDigitalNonSaleLinesTx(
  tx: Tx,
  branchId: number,
  lines: readonly DigitalNonSaleLineInput[],
): Promise<{
  resolved: ResolvedDigitalNonSaleLine[];
  totalProviderShare: string;
  totalSellPrice: string;
}> {
  if (!lines.length) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر إصدار البطاقات الرقمية",
        why: "قائمة البطاقات والاشتراكات المطلوبة فارغة",
        doThis: "اختر بطاقة رقمية أو اشتراكاً واحداً على الأقل ثم أعد المحاولة",
      }),
    });
  }
  const [branch] = await tx
    .select({ id: branches.id, isActive: branches.isActive })
    .from(branches)
    .where(eq(branches.id, branchId))
    .limit(1);
  if (!branch || branch.isActive !== true) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر إصدار البطاقات الرقمية",
        why: "الفرع المحدّد غير موجود أو معطّل",
        doThis: "اختر فرعاً تشغيلياً مفعّلاً ثم أعد المحاولة",
      }),
    });
  }

  const resolved: ResolvedDigitalNonSaleLine[] = [];
  const seenRefs = new Set<string>();
  const baskets = new Map<string, { providerId: number; providerReference: string | null }>();

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const [row] = await tx
      .select({
        offeringId: digitalOfferings.id,
        variantId: digitalOfferings.variantId,
        productUnitId: digitalOfferings.productUnitId,
        providerId: digitalOfferings.providerId,
        supplierId: digitalProviders.supplierId,
        name: products.name,
        offeringType: digitalOfferings.offeringType,
        subscriptionDurationDays: digitalOfferings.subscriptionDurationDays,
        isActive: digitalOfferings.isActive,
        productActive: products.isActive,
        productType: products.productType,
        variantActive: productVariants.isActive,
        unitActive: productUnits.isActive,
        requiresStudentData: digitalOfferings.requiresStudentData,
        priceValidityHours: digitalOfferings.priceValidityHours,
        providerActive: digitalProviders.isActive,
        settlementMode: digitalProviders.settlementMode,
        referencePolicy: digitalProviders.referencePolicy,
        branchActive: digitalOfferingBranches.isActive,
        walletId: digitalOfferingBranches.walletId,
        currentVersionId: digitalCurrentPrices.priceVersionId,
        sellPrice: digitalPriceVersions.sellPrice,
        providerShare: digitalPriceVersions.providerShare,
        marginAmount: digitalPriceVersions.marginAmount,
        validFrom: digitalPriceVersions.validFrom,
        validUntil: digitalPriceVersions.validUntil,
      })
      .from(digitalOfferings)
      .innerJoin(products, eq(digitalOfferings.productId, products.id))
      .innerJoin(productVariants, eq(digitalOfferings.variantId, productVariants.id))
      .innerJoin(productUnits, eq(digitalOfferings.productUnitId, productUnits.id))
      .innerJoin(digitalProviders, eq(digitalOfferings.providerId, digitalProviders.id))
      .innerJoin(
        digitalOfferingBranches,
        and(
          eq(digitalOfferingBranches.offeringId, digitalOfferings.id),
          eq(digitalOfferingBranches.branchId, branchId),
        ),
      )
      .leftJoin(
        digitalCurrentPrices,
        and(
          eq(digitalCurrentPrices.offeringId, digitalOfferings.id),
          eq(digitalCurrentPrices.branchId, branchId),
        ),
      )
      .leftJoin(digitalPriceVersions, eq(digitalCurrentPrices.priceVersionId, digitalPriceVersions.id))
      .where(eq(digitalOfferings.id, line.offeringId))
      .limit(1);

    if (!row) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "البطاقة غير متاحة في هذا الفرع",
          why: `لا يوجد ربط فعّال للبطاقة #${line.offeringId} مع الفرع المحدّد`,
          doThis: "راجع تفعيل البطاقة للفرع في شاشة البطاقات والاشتراكات أو اختر بطاقة أخرى",
        }),
      });
    }
    if (
      !row.isActive ||
      !row.providerActive ||
      !row.branchActive ||
      !row.productActive ||
      !row.variantActive ||
      !row.unitActive ||
      row.productType !== "DIGITAL_CARD"
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `تعذّر إصدار «${row.name}»`,
          why: "البطاقة أو المزوّد المرتبط بها معطّل حالياً في هذا الفرع",
          doThis: "فعّل البطاقة والمزوّد من شاشة البطاقات الرقمية أو اختر بطاقة نشطة",
        }),
      });
    }
    if (row.currentVersionId == null || row.sellPrice == null || row.providerShare == null || row.marginAmount == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `«${row.name}» بلا سعر وتكلفة منشورة لهذا الفرع`,
          why: "لم تُنشر دفعة أسعار اليوم لهذه البطاقة في الفرع المحدّد",
          doThis: "انشر سعر البطاقة وتكلفتها من شاشة أسعار اليوم أولاً ثم أعد الصرف",
        }),
      });
    }
    if (Number(row.currentVersionId) !== line.priceVersionId) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `تغيّرت نسخة تسعير «${row.name}»`,
          why: "نُشرت نسخة سعر أحدث للبطاقة بعد فتح النافذة",
          doThis: "أزل البطاقة وأعد اختيارها لتحميل التسعير الحالي قبل الصرف",
        }),
      });
    }
    if (row.validUntil != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `انتهى سريان تسعير «${row.name}»`,
          why: "نسخة السعر الحالية مغلقة السريان",
          doThis: "انشر سعراً محدّثاً من شاشة أسعار اليوم قبل الصرف",
        }),
      });
    }
    if (row.priceValidityHours != null && row.validFrom != null) {
      const ageHours = (Date.now() - new Date(row.validFrom).getTime()) / 3_600_000;
      if (ageHours > row.priceValidityHours) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: `تسعير «${row.name}» يحتاج تحديثاً`,
            why: "تجاوز السعر المنشور مدة صلاحية التسعير المحدّدة للبطاقة",
            doThis: "حدّث وانشر أسعار اليوم من شاشة التسعير ثم أعد الصرف",
          }),
        });
      }
    }

    const policy = row.referencePolicy ?? "REQUIRED";
    const rawRef = policy === "NONE" ? "" : normalizeDigitalSaleReference(line.providerReference ?? "");
    if (policy === "REQUIRED" && !rawRef) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `رقم العملية أو الاشتراك مطلوب للبطاقة «${row.name}»`,
          why: "سياسة المزوّد تلزم بتوثيق الرقم المرجعي الفريد لكل عملية إصدار",
          doThis: "أدخل رقم العملية الظاهر في جهاز المزوّد ثم أعد الحفظ",
        }),
      });
    }
    if (rawRef.length > 120) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "الرقم المرجعي طويل جداً",
          why: `طول الرقم المرجعي (${rawRef.length}) يتجاوز الحد الأقصى المسموح (120 محرفاً)`,
          doThis: "أدخل الرقم المرجعي الصحيح كما يظهر في إيصال جهاز المزوّد دون نصوص إضافية",
        }),
      });
    }
    const providerReference = policy === "NONE" ? null : (rawRef || null);

    let studentName: string | null = null;
    let studentPhone: string | null = null;
    if (row.requiresStudentData) {
      if (!line.student?.studentName?.trim()) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: `«${row.name}» يتطلّب إدخال اسم الطالب/المشترك`,
            why: "الاشتراك التعليمي لا يُصدر بلا توثيق اسم المشترك وهاتفه",
            doThis: "أدخل اسم المشترك ورقم هاتفه العراقي ثم أعد المحاولة",
          }),
        });
      }
      studentName = line.student.studentName.trim();
      studentPhone = normalizeIraqPhoneE164(line.student.studentPhone ?? "");
      if ((phoneSuffix10(studentPhone) ?? "").length < 10) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "هاتف المشترك غير صالح",
            why: "رقم الهاتف المدخل لا يطابق صيغة الهاتف العراقي المعتمد",
            doThis: "أدخل رقماً عراقياً كاملاً يبدأ بـ 07 أو +9647 ثم أعد الحفظ",
          }),
        });
      }
    }

    if (row.settlementMode === "PREPAID" && row.walletId == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `«${row.name}» بلا محفظة مربوطة بهذا الفرع`,
          why: "المزوّد مسبق الدفع لكن لم تُربط محفظة جهاز بالبطاقة في هذا الفرع",
          doThis: "اربط المحفظة بالبطاقة من شاشة البطاقات والاشتراكات قبل الصرف",
        }),
      });
    }

    const basketKey = line.providerBasketKey?.trim().toLowerCase() || null;
    if (basketKey) {
      const existingBasket = baskets.get(basketKey);
      if (existingBasket) {
        if (existingBasket.providerId !== Number(row.providerId) || existingBasket.providerReference !== providerReference) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعارض في بيانات سلة المزوّد",
              why: "بنود السلة الواحدة تحمل أكثر من مزوّد أو أكثر من رقم عملية",
              doThis: "تأكد أن كل سلة مزوّد تخص مزوّداً واحداً ورقم عملية واحداً",
            }),
          });
        }
      } else {
        baskets.set(basketKey, { providerId: Number(row.providerId), providerReference });
        if (providerReference) {
          const refKey = `${Number(row.providerId)}:${providerReference.toLocaleLowerCase("en")}`;
          if (seenRefs.has(refKey)) {
            throw new TRPCError({
              code: "CONFLICT",
              message: appErrorMessage({
                what: "الرقم المرجعي مكرّر داخل نفس السند",
                why: `المرجع «${providerReference}» أُدخل لأكثر من عملية لدى المزوّد ذاته`,
                doThis: "راجع أرقام العمليات أو اجمع بطاقات العملية الواحدة في سلة مزوّد واحدة",
              }),
            });
          }
          seenRefs.add(refKey);
        }
      }
    } else if (providerReference) {
      const refKey = `${Number(row.providerId)}:${providerReference.toLocaleLowerCase("en")}`;
      if (seenRefs.has(refKey)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "الرقم المرجعي مكرّر داخل نفس السند",
            why: `المرجع «${providerReference}» أُدخل لأكثر من بطاقة لدى المزوّد ذاته`,
            doThis: "تحقق من رقم العملية لكل بطاقة من جهاز المزوّد ثم أعد الحفظ",
          }),
        });
      }
      seenRefs.add(refKey);
    }

    resolved.push({
      input: line,
      lineKey: `non-sale-${idx + 1}`,
      offeringId: Number(row.offeringId),
      variantId: Number(row.variantId),
      productUnitId: Number(row.productUnitId),
      providerId: Number(row.providerId),
      supplierId: Number(row.supplierId),
      settlementMode: row.settlementMode as "PREPAID" | "POSTPAID",
      walletId: row.walletId != null ? Number(row.walletId) : null,
      name: row.name,
      offeringType: row.offeringType,
      subscriptionDurationDays: row.subscriptionDurationDays,
      priceVersionId: Number(row.currentVersionId),
      sellPrice: row.sellPrice,
      providerShare: row.providerShare,
      marginAmount: row.marginAmount,
      providerReference,
      providerBasketKey: basketKey,
      studentName,
      studentPhone,
    });
  }

  return {
    resolved,
    totalProviderShare: toDbMoney(sumMoney(resolved.map((r) => r.providerShare))),
    totalSellPrice: toDbMoney(sumMoney(resolved.map((r) => r.sellPrice))),
  };
}

export async function issueOrReserveDigitalNonSaleTx(
  tx: Tx,
  opts: {
    kind: DigitalNonSaleKind;
    branchId: number;
    documentKey: string;
    documentLabel: string;
    resolved: readonly ResolvedDigitalNonSaleLine[];
    totalSellPrice: string;
    reserveOnly: boolean;
    entryDate?: Date;
    actor: Actor;
  },
): Promise<{ intentId: number }> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 24 * 3_600_000);
  const paymentMethod = opts.kind === "GIFT" ? "GIFT" : "PETTY_CASH";
  const intentRes = await tx.insert(digitalSaleIntents).values({
    clientRequestId: opts.documentKey,
    branchId: opts.branchId,
    shiftId: null,
    createdBy: opts.actor.userId,
    status: opts.reserveOnly ? "PREPARED" : "FINALIZED",
    cartFingerprint: opts.documentKey.slice(0, 64),
    paymentMethod,
    expectedTotal: opts.totalSellPrice,
    expiresAt,
  });
  const intentId = extractInsertId(intentRes);

  const basketOwners = new Map<string, number>();
  try {
    for (const r of opts.resolved) {
      const ownerId = r.providerBasketKey ? basketOwners.get(r.providerBasketKey) ?? null : null;
      const itemRes = await tx.insert(digitalSaleIntentItems).values({
        intentId,
        lineKey: r.lineKey,
        providerBasketKey: r.providerBasketKey,
        referenceOwnerItemId: ownerId,
        offeringId: r.offeringId,
        providerId: r.providerId,
        priceVersionId: r.priceVersionId,
        sellPriceSnapshot: r.sellPrice,
        providerShareSnapshot: r.providerShare,
        marginSnapshot: r.marginAmount,
        providerReference: r.providerReference,
        fulfillmentStatus: opts.reserveOnly ? "PENDING" : "SUCCESS",
        confirmedBy: opts.reserveOnly ? null : opts.actor.userId,
        confirmedAt: opts.reserveOnly ? null : now,
        studentNameSnapshot: r.studentName,
        studentPhoneSnapshot: r.studentPhone,
      });
      const itemId = extractInsertId(itemRes);
      if (r.providerBasketKey && ownerId == null) {
        basketOwners.set(r.providerBasketKey, itemId);
      }
    }
  } catch (error) {
    if (isDuplicateKeyErr(error)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "الرقم المرجعي مستخدم مسبقاً",
          why: "الرقم المرجعي مسجّل في عملية سابقة لدى المزوّد نفسه",
          doThis: "تحقق من رقم العملية الفعلي في إيصال جهاز المزوّد ثم أعد المحاولة",
        }),
      });
    }
    throw error;
  }

  const needByWallet = new Map<number, string[]>();
  const postpaidByProvider = new Map<number, { supplierId: number; shares: string[] }>();
  for (const r of opts.resolved) {
    if (r.settlementMode === "PREPAID" && r.walletId != null) {
      const list = needByWallet.get(r.walletId) ?? [];
      list.push(r.providerShare);
      needByWallet.set(r.walletId, list);
    } else {
      const prev = postpaidByProvider.get(r.providerId) ?? { supplierId: r.supplierId, shares: [] };
      prev.shares.push(r.providerShare);
      postpaidByProvider.set(r.providerId, prev);
    }
  }

  for (const walletId of Array.from(needByWallet.keys()).sort((a, b) => a - b)) {
    const [wallet] = await tx
      .select({
        id: digitalWallets.id,
        name: digitalWallets.name,
        isActive: digitalWallets.isActive,
        currentBalance: digitalWallets.currentBalance,
        reservedBalance: digitalWallets.reservedBalance,
        branchId: digitalWallets.branchId,
      })
      .from(digitalWallets)
      .where(eq(digitalWallets.id, walletId))
      .for("update");
    if (!wallet || Number(wallet.branchId) !== opts.branchId) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "محفظة المزوّد غير موجودة لهذا الفرع",
          why: `تعذّر العثور على محفظة مرتبطة بالمعرّف #${walletId} ضمن الفرع المحدّد`,
          doThis: "راجع ربط المحفظة بالفرع في شاشة أرصدة أجهزة المزوّدين",
        }),
      });
    }
    if (!wallet.isActive) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `المحفظة «${wallet.name}» معطّلة`,
          why: "لا يمكن السحب من محفظة جهاز معطّلة",
          doThis: "فعّل المحفظة من شاشة أرصدة أجهزة المزوّدين أو راجع مدير الفرع",
        }),
      });
    }
    const need = sumMoney(needByWallet.get(walletId)!);
    const available = money(wallet.currentBalance).minus(money(wallet.reservedBalance));
    if (available.lt(need)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `رصيد «${wallet.name}» لا يكفي`,
          why: `المتاح ${toDbMoney(available)} د.ع والمطلوب ${toDbMoney(need)} د.ع`,
          doThis: "اشحن محفظة جهاز المزوّد أولاً ثم أعد الصرف",
        }),
      });
    }

    if (opts.reserveOnly) {
      await tx.insert(digitalWalletReservations).values({
        walletId,
        intentId,
        amount: toDbMoney(need),
        status: "ACTIVE",
      });
      await tx
        .update(digitalWallets)
        .set({ reservedBalance: toDbMoney(money(wallet.reservedBalance).plus(need)) })
        .where(eq(digitalWallets.id, walletId));
    } else if (need.gt(0)) {
      const nextBalance = money(wallet.currentBalance).minus(need);
      await tx.insert(digitalWalletTransactions).values({
        walletId,
        branchId: opts.branchId,
        type: opts.kind === "GIFT" ? "GIFT_CONSUMPTION" : "EXPENSE_CONSUMPTION",
        direction: "OUT",
        amount: toDbMoney(need),
        balanceAfter: toDbMoney(nextBalance),
        transactionNumber: `DW-${opts.kind}-${intentId}-${walletId}`,
        clientRequestId: `${opts.documentKey}:W:${walletId}`,
        intentId,
        createdBy: opts.actor.userId,
        notes: `${opts.kind === "GIFT" ? "صرف هدية كروت" : "صرف نثرية كروت"} — ${opts.documentLabel}`,
      });
      await tx
        .update(digitalWallets)
        .set({ currentBalance: toDbMoney(nextBalance) })
        .where(eq(digitalWallets.id, walletId));

      await postEntry(tx, {
        entryType: "DIGITAL_WALLET_CONSUMPTION",
        branchId: opts.branchId,
        digitalWalletId: walletId,
        amount: need,
        revenue: money(0),
        cost: money(0),
        profit: money(0),
        ...(opts.entryDate ? { entryDate: opts.entryDate } : {}),
        dedupeKey: `DIGITAL:WCONS:${opts.documentKey}:${walletId}`,
        notes: `${opts.kind === "GIFT" ? "استهلاك محفظة لهدية" : "استهلاك محفظة لنثرية"} — ${opts.documentLabel}`,
        createdBy: opts.actor.userId,
        postingIntent: createPostingIntent(
          "DIGITAL_WALLET_CONSUMPTION_SALE",
          "DIGITAL_WALLET_CONSUMPTION",
          [debitLine("INVENTORY", need), creditLine("DIGITAL_WALLET", need)],
        ),
      });
    }
  }

  if (!opts.reserveOnly) {
    for (const providerId of Array.from(postpaidByProvider.keys()).sort((a, b) => a - b)) {
      const entry = postpaidByProvider.get(providerId)!;
      const amount = sumMoney(entry.shares);
      if (amount.lte(0)) continue;
      await postEntry(tx, {
        entryType: "PURCHASE",
        supplierId: entry.supplierId,
        branchId: opts.branchId,
        amount,
        revenue: money(0),
        cost: money(0),
        profit: money(0),
        ...(opts.entryDate ? { entryDate: opts.entryDate } : {}),
        dedupeKey: `DIGITAL:AP:${opts.documentKey}:${providerId}`,
        notes: `استحقاق مزوّد كروت — ${opts.documentLabel}`,
        createdBy: opts.actor.userId,
        postingIntent: createPostingIntent(
          "PURCHASE_DIGITAL",
          "PURCHASE",
          [debitLine("INVENTORY", amount), creditLine("AP", amount)],
        ),
      });
      await adjustSupplierBalance(tx, entry.supplierId, amount);
    }
  }

  return { intentId };
}

export async function consumeReservedDigitalGiftTx(
  tx: Tx,
  opts: {
    documentKey: string;
    documentLabel: string;
    branchId: number;
    actor: Actor;
  },
): Promise<{ intentId: number; totalProviderShare: string } | null> {
  const [intent] = await tx
    .select()
    .from(digitalSaleIntents)
    .where(eq(digitalSaleIntents.clientRequestId, opts.documentKey))
    .for("update")
    .limit(1);
  if (!intent) return null;
  if (intent.status !== "PREPARED") {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر اعتماد سند هدية البطاقات الرقمية",
        why: `حجز الهدية الرقمية لم يعد في حالة الجاهزية للاعتماد (الحالة الحالية: ${intent.status})`,
        doThis: "ألغِ السند المعلّق وأنشئ سند هدية جديداً برصيد محفظة فعّال",
      }),
    });
  }

  const intentId = Number(intent.id);
  const items = await tx
    .select({
      id: digitalSaleIntentItems.id,
      offeringId: digitalSaleIntentItems.offeringId,
      providerId: digitalSaleIntentItems.providerId,
      providerShare: digitalSaleIntentItems.providerShareSnapshot,
      providerReference: digitalSaleIntentItems.providerReference,
      fulfillmentStatus: digitalSaleIntentItems.fulfillmentStatus,
      settlementMode: digitalProviders.settlementMode,
      referencePolicy: digitalProviders.referencePolicy,
      supplierId: digitalProviders.supplierId,
      walletId: digitalOfferingBranches.walletId,
    })
    .from(digitalSaleIntentItems)
    .innerJoin(digitalProviders, eq(digitalSaleIntentItems.providerId, digitalProviders.id))
    .leftJoin(
      digitalOfferingBranches,
      and(
        eq(digitalOfferingBranches.offeringId, digitalSaleIntentItems.offeringId),
        eq(digitalOfferingBranches.branchId, opts.branchId),
      ),
    )
    .where(eq(digitalSaleIntentItems.intentId, intentId))
    .orderBy(asc(digitalSaleIntentItems.id))
    .for("update");

  if (!items.length || items.some((it) => it.fulfillmentStatus !== "PENDING")) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر اعتماد سند هدية البطاقات الرقمية",
        why: "بنود الهدية الرقمية المحجوزة غير مكتملة أو تغيّرت حالتها قبل الاعتماد",
        doThis: "ألغِ السند المعلّق وأعد إنشاء الهدية ببيانات البطاقة الحالية",
      }),
    });
  }
  if (items.some((it) => (it.referencePolicy ?? "REQUIRED") === "REQUIRED" && !it.providerReference)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر اعتماد سند هدية البطاقات الرقمية",
        why: "الرقم المرجعي لعملية المزوّد مفقود من السند المعلّق",
        doThis: "ألغِ السند المعلّق وأعد إنشاءه مع إدخال الرقم المرجعي الصحيح",
      }),
    });
  }

  const expectedPrepaidByWallet = new Map<number, ReturnType<typeof money>>();
  for (const it of items) {
    if (it.settlementMode !== "PREPAID") continue;
    if (it.walletId == null) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر اعتماد سند هدية البطاقات الرقمية",
          why: "إحدى بطاقات الهدية مسبقة الدفع لم تعد مربوطة بمحفظة في هذا الفرع",
          doThis: "اربط المحفظة بالبطاقة في شاشة البطاقات الرقمية أو ألغِ السند المعلّق",
        }),
      });
    }
    const wid = Number(it.walletId);
    expectedPrepaidByWallet.set(wid, (expectedPrepaidByWallet.get(wid) ?? money(0)).plus(money(it.providerShare)));
  }

  const reservations = await tx
    .select()
    .from(digitalWalletReservations)
    .where(and(eq(digitalWalletReservations.intentId, intentId), eq(digitalWalletReservations.status, "ACTIVE")))
    .orderBy(asc(digitalWalletReservations.walletId))
    .for("update");

  const activeResByWallet = new Map(reservations.map((r) => [Number(r.walletId), money(r.amount)]));
  if (
    activeResByWallet.size !== expectedPrepaidByWallet.size ||
    Array.from(expectedPrepaidByWallet.entries()).some(([wid, reqAmt]) => {
      const resAmt = activeResByWallet.get(wid);
      return !resAmt || !resAmt.eq(reqAmt);
    })
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر اعتماد سند هدية البطاقات الرقمية",
        why: "حجز رصيد المحفظة المرتبط بالسند المعلّق مفقود أو لم يعد يطابق تكلفة البطاقات",
        doThis: "ألغِ السند المعلّق وأنشئ سند هدية جديداً لحجز الرصيد بشكل سليم",
      }),
    });
  }

  for (const r of reservations) {
    const walletId = Number(r.walletId);
    const [wallet] = await tx
      .select()
      .from(digitalWallets)
      .where(eq(digitalWallets.id, walletId))
      .for("update");
    if (!wallet) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "المحفظة غير موجودة",
          why: `تعذّر العثور على المحفظة #${walletId} المرتبطة بحجز الهدية`,
          doThis: "راجع قائمة محافظ المزوّدين في الفرع قبل إعادة المحاولة",
        }),
      });
    }
    const amount = money(r.amount);
    if (money(wallet.currentBalance).lt(amount) || money(wallet.reservedBalance).lt(amount)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `رصيد «${wallet.name}» لم يعد يغطي الحجز المعلّق`,
          why: "الرصيد الفعلي أو المحجوز للمحفظة أقل من قيمة حجز سند الهدية",
          doThis: "اشحن المحفظة أو راجع كشف حركاتها قبل اعتماد السند",
        }),
      });
    }
    const nextBalance = money(wallet.currentBalance).minus(amount);
    const nextReserved = money(wallet.reservedBalance).minus(amount);
    await tx.insert(digitalWalletTransactions).values({
      walletId,
      branchId: opts.branchId,
      type: "GIFT_CONSUMPTION",
      direction: "OUT",
      amount: toDbMoney(amount),
      balanceAfter: toDbMoney(nextBalance),
      transactionNumber: `DW-GIFT-${intentId}-${walletId}`,
      clientRequestId: `${opts.documentKey}:W:${walletId}`,
      intentId,
      createdBy: opts.actor.userId,
      notes: `صرف هدية كروت معتمدة — ${opts.documentLabel}`,
    });
    await tx
      .update(digitalWallets)
      .set({ currentBalance: toDbMoney(nextBalance), reservedBalance: toDbMoney(nextReserved) })
      .where(eq(digitalWallets.id, walletId));
    await tx
      .update(digitalWalletReservations)
      .set({ status: "CONSUMED", consumedAt: new Date() })
      .where(eq(digitalWalletReservations.id, Number(r.id)));
    await postEntry(tx, {
      entryType: "DIGITAL_WALLET_CONSUMPTION",
      branchId: opts.branchId,
      digitalWalletId: walletId,
      amount,
      revenue: money(0),
      cost: money(0),
      profit: money(0),
      dedupeKey: `DIGITAL:WCONS:${opts.documentKey}:${walletId}`,
      notes: `استهلاك محفظة لهدية معتمدة — ${opts.documentLabel}`,
      createdBy: opts.actor.userId,
      postingIntent: createPostingIntent(
        "DIGITAL_WALLET_CONSUMPTION_SALE",
        "DIGITAL_WALLET_CONSUMPTION",
        [debitLine("INVENTORY", amount), creditLine("DIGITAL_WALLET", amount)],
      ),
    });
  }

  const postpaidByProvider = new Map<number, { supplierId: number; shares: string[] }>();
  for (const it of items) {
    if (it.settlementMode !== "POSTPAID") continue;
    const pid = Number(it.providerId);
    const prev = postpaidByProvider.get(pid) ?? { supplierId: Number(it.supplierId), shares: [] };
    prev.shares.push(it.providerShare);
    postpaidByProvider.set(pid, prev);
  }
  for (const providerId of Array.from(postpaidByProvider.keys()).sort((a, b) => a - b)) {
    const entry = postpaidByProvider.get(providerId)!;
    const amount = sumMoney(entry.shares);
    if (amount.lte(0)) continue;
    await postEntry(tx, {
      entryType: "PURCHASE",
      supplierId: entry.supplierId,
      branchId: opts.branchId,
      amount,
      revenue: money(0),
      cost: money(0),
      profit: money(0),
      dedupeKey: `DIGITAL:AP:${opts.documentKey}:${providerId}`,
      notes: `استحقاق مزوّد كروت لهدية معتمدة — ${opts.documentLabel}`,
      createdBy: opts.actor.userId,
      postingIntent: createPostingIntent(
        "PURCHASE_DIGITAL",
        "PURCHASE",
        [debitLine("INVENTORY", amount), creditLine("AP", amount)],
      ),
    });
    await adjustSupplierBalance(tx, entry.supplierId, amount);
  }

  const now = new Date();
  await tx
    .update(digitalSaleIntentItems)
    .set({ fulfillmentStatus: "SUCCESS", confirmedBy: opts.actor.userId, confirmedAt: now })
    .where(eq(digitalSaleIntentItems.intentId, intentId));
  await tx
    .update(digitalSaleIntents)
    .set({ status: "FINALIZED" })
    .where(eq(digitalSaleIntents.id, intentId));

  return {
    intentId,
    totalProviderShare: toDbMoney(sumMoney(items.map((it) => it.providerShare))),
  };
}

export async function releaseReservedDigitalGiftTx(
  tx: Tx,
  documentKey: string,
  actorUserId?: number | null,
): Promise<boolean> {
  const [intent] = await tx
    .select({ id: digitalSaleIntents.id })
    .from(digitalSaleIntents)
    .where(eq(digitalSaleIntents.clientRequestId, documentKey))
    .for("update")
    .limit(1);
  if (!intent) return false;
  const intentId = Number(intent.id);
  const reservations = await tx
    .select()
    .from(digitalWalletReservations)
    .where(and(eq(digitalWalletReservations.intentId, intentId), eq(digitalWalletReservations.status, "ACTIVE")))
    .orderBy(asc(digitalWalletReservations.walletId))
    .for("update");
  for (const r of reservations) {
    const walletId = Number(r.walletId);
    const [wallet] = await tx
      .select({ reservedBalance: digitalWallets.reservedBalance })
      .from(digitalWallets)
      .where(eq(digitalWallets.id, walletId))
      .for("update");
    if (wallet) {
      const nextReserved = money(wallet.reservedBalance).minus(money(r.amount));
      await tx
        .update(digitalWallets)
        .set({ reservedBalance: toDbMoney(nextReserved.lt(0) ? money(0) : nextReserved) })
        .where(eq(digitalWallets.id, walletId));
    }
    await tx
      .update(digitalWalletReservations)
      .set({ status: "RELEASED", releasedAt: new Date() })
      .where(eq(digitalWalletReservations.id, Number(r.id)));
  }
  await tx
    .update(digitalSaleIntentItems)
    .set({ providerReference: null, fulfillmentStatus: "FAILED", confirmedAt: new Date(), confirmedBy: actorUserId ?? null })
    .where(eq(digitalSaleIntentItems.intentId, intentId));
  await tx
    .update(digitalSaleIntents)
    .set({ status: "CANCELLED" })
    .where(eq(digitalSaleIntents.id, intentId));
  return true;
}

export async function reverseDigitalNonSaleTx(
  tx: Tx,
  opts: {
    kind: DigitalNonSaleKind;
    documentKey: string;
    documentLabel: string;
    branchId: number;
    reason: string;
    actor: Actor;
  },
): Promise<boolean> {
  const [intent] = await tx
    .select({ id: digitalSaleIntents.id, status: digitalSaleIntents.status })
    .from(digitalSaleIntents)
    .where(eq(digitalSaleIntents.clientRequestId, opts.documentKey))
    .for("update")
    .limit(1);
  if (!intent || intent.status !== "FINALIZED") return false;
  const intentId = Number(intent.id);

  const walletTxs = await tx
    .select()
    .from(digitalWalletTransactions)
    .where(
      and(
        eq(digitalWalletTransactions.intentId, intentId),
        inArray(digitalWalletTransactions.type, ["GIFT_CONSUMPTION", "EXPENSE_CONSUMPTION"]),
      ),
    )
    .orderBy(asc(digitalWalletTransactions.walletId))
    .for("update");

  const prepaidWalletIds = new Set<number>();
  for (const wtx of walletTxs) {
    const walletId = Number(wtx.walletId);
    prepaidWalletIds.add(walletId);
    const [wallet] = await tx
      .select({ id: digitalWallets.id, currentBalance: digitalWallets.currentBalance, providerId: digitalWallets.providerId })
      .from(digitalWallets)
      .where(eq(digitalWallets.id, walletId))
      .for("update");
    if (!wallet) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "المحفظة غير موجودة",
          why: `تعذّر العثور على المحفظة #${walletId} لعكس حركة الرصيد`,
          doThis: "راجع سجلات محافظ المزوّدين في الفرع قبل إعادة المحاولة",
        }),
      });
    }
    const amount = money(wtx.amount);
    const nextBalance = money(wallet.currentBalance).plus(amount);
    await tx.insert(digitalWalletTransactions).values({
      walletId,
      branchId: opts.branchId,
      type: opts.kind === "GIFT" ? "GIFT_REVERSAL" : "EXPENSE_REVERSAL",
      direction: "IN",
      amount: toDbMoney(amount),
      balanceAfter: toDbMoney(nextBalance),
      transactionNumber: `DWR-${opts.kind}-${intentId}-${walletId}`,
      clientRequestId: `${opts.documentKey}:REV:${walletId}`,
      intentId,
      createdBy: opts.actor.userId,
      notes: `${opts.kind === "GIFT" ? "عكس هدية كروت" : "إلغاء نثرية كروت"} — ${opts.documentLabel}: ${opts.reason}`,
    });
    await tx
      .update(digitalWallets)
      .set({ currentBalance: toDbMoney(nextBalance) })
      .where(eq(digitalWallets.id, walletId));
    await postEntry(tx, {
      entryType: "DIGITAL_WALLET_REVERSAL",
      branchId: opts.branchId,
      digitalWalletId: walletId,
      amount,
      revenue: money(0),
      cost: money(0),
      profit: money(0),
      dedupeKey: `DIGITAL:WREV:${opts.documentKey}:${walletId}`,
      notes: `إعادة رصيد محفظة بعكس ${opts.documentLabel}`,
      createdBy: opts.actor.userId,
      postingIntent: createPostingIntent(
        "DIGITAL_WALLET_REVERSAL_SALE",
        "DIGITAL_WALLET_REVERSAL",
        [debitLine("DIGITAL_WALLET", amount), creditLine("INVENTORY", amount)],
      ),
    });
  }

  const items = await tx
    .select({
      providerId: digitalSaleIntentItems.providerId,
      providerShare: digitalSaleIntentItems.providerShareSnapshot,
      settlementMode: digitalProviders.settlementMode,
      supplierId: digitalProviders.supplierId,
      walletId: digitalOfferingBranches.walletId,
    })
    .from(digitalSaleIntentItems)
    .innerJoin(digitalProviders, eq(digitalSaleIntentItems.providerId, digitalProviders.id))
    .leftJoin(
      digitalOfferingBranches,
      and(
        eq(digitalOfferingBranches.offeringId, digitalSaleIntentItems.offeringId),
        eq(digitalOfferingBranches.branchId, opts.branchId),
      ),
    )
    .where(eq(digitalSaleIntentItems.intentId, intentId));

  const postpaidByProvider = new Map<number, { supplierId: number; shares: string[] }>();
  for (const it of items) {
    if (it.walletId != null && prepaidWalletIds.has(Number(it.walletId))) continue;
    if (it.settlementMode !== "POSTPAID" && prepaidWalletIds.size > 0) continue;
    const pid = Number(it.providerId);
    const prev = postpaidByProvider.get(pid) ?? { supplierId: Number(it.supplierId), shares: [] };
    prev.shares.push(it.providerShare);
    postpaidByProvider.set(pid, prev);
  }
  for (const providerId of Array.from(postpaidByProvider.keys()).sort((a, b) => a - b)) {
    const entry = postpaidByProvider.get(providerId)!;
    const amount = sumMoney(entry.shares);
    if (amount.lte(0)) continue;
    await postEntry(tx, {
      entryType: "PURCHASE",
      supplierId: entry.supplierId,
      branchId: opts.branchId,
      amount: amount.neg(),
      revenue: money(0),
      cost: money(0),
      profit: money(0),
      dedupeKey: `DIGITAL:APREV:${opts.documentKey}:${providerId}`,
      notes: `عكس استحقاق مزوّد كروت — ${opts.documentLabel}`,
      createdBy: opts.actor.userId,
      postingIntent: createPostingIntent(
        "PURCHASE_DIGITAL",
        "PURCHASE",
        [debitLine("AP", amount), creditLine("INVENTORY", amount)],
      ),
    });
    await adjustSupplierBalance(tx, entry.supplierId, amount.neg());
  }

  await tx
    .update(digitalSaleIntentItems)
    .set({ providerReference: null })
    .where(eq(digitalSaleIntentItems.intentId, intentId));
  await tx
    .update(digitalSaleIntents)
    .set({ status: "CANCELLED" })
    .where(eq(digitalSaleIntents.id, intentId));
  return true;
}
