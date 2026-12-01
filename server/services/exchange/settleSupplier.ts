// تسديد ذمّة مورد عبر الصيرفة: يخفض المحفظة (مبدأ+عمولة) ودين المورد؛ يُسجّل فرق الصرف والعمولة.
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { eq } from "drizzle-orm";
import { exchangeHouses, exchangeTransactions, purchaseOrders, receipts, suppliers } from "../../../drizzle/schema";
import { extractInsertId } from "../../lib/insertId";
import { checkIdempotency, idempotencyHash, recordIdempotencyKey } from "../idempotency";
import { adjustExchangeBalanceIqd, adjustSupplierBalance, adjustSupplierBalanceUsd, postEntry } from "../ledgerService";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import { money, round2, toDateStr, toDbMoney } from "../money";
import { withGovernanceTx, withTx, type Actor } from "../tx";
import { computeSignature, nextVoucherNumber } from "../voucher/helpers";
import { assertNonPhysicalOutReceipt } from "../cash/cashAvailability";
import { lockBranchMonthCloseGate } from "../reports/monthCloseGate";
import { lockHouse, nextExchangeExecutionSeq, nextTxnNumber, toDbRate } from "./helpers";
import { calculateSignedUsdMovement, persistSignedUsdControl } from "./reverse";
import { postExchangeControlReclassification } from "./controlClassification";
import { assertPurchaseBranch } from "../purchase/internal";
import { appErrorMessage } from "@shared/errors";
import { applyExchangeAccountSettlementTx, applyExchangeInvoiceSettlementTx, prepareExchangeInvoiceSettlementTx } from "./supplierInvoiceSettlement";
import { prepareSupplierBookExchangeTx } from "../purchase/supplierBookSettlement";

export interface SettleSupplierInput {
  exchangeHouseId: number;
  branchId: number;
  supplierId: number;
  purchaseOrderId?: number | null;
  allocationMode?: "ACCOUNT";
  currency: "USD" | "IQD";
  /** المبلغ المخصوم من المحفظة (المبدأ) بعملة المحفظة. */
  walletAmount: string;
  /** الدين الديناري المُطفأ من ذمّة المورد. */
  settledIqd?: string | null;
  /** مبلغ الدولار الذي وصل إلى المورد وأُطفئ من الفاتورة. */
  settledUsd?: string | null;
  /** عمولة الصيرفة بعملة المحفظة (تُخصم من المحفظة، مصروف). */
  commission?: string | null;
  /** سعر الصرف وقت التسديد (للتدقيق، عملة USD). */
  exchangeRate?: string | null;
  notes?: string | null;
  clientRequestId?: string | null;
  confirmNegative?: boolean;
}

/** تسديد ذمّة مورد عبر الصيرفة. يخفض المحفظة (مبدأ+عمولة) ودين المورد؛ يُسجّل فرق الصرف والعمولة.
 *  ⚠️ لا يمسّ الخزينة (النقد غادر عند الإيداع). فرق الصرف = settledIqd − (walletAmount بالدينار بالكلفة). */
export async function settleSupplierViaExchange(
  input: SettleSupplierInput,
  actor: Actor,
): Promise<{ txnId: number; txnNumber: string; fxDiff: string; receiptId: number | null; voucherNumber: string | null }> {
  const automatic = input.allocationMode === "ACCOUNT";
  if (automatic && (!input.clientRequestId || input.purchaseOrderId != null ||
    input.settledUsd != null || input.settledIqd != null)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
      what: "تعذّر تسجيل دفعة لحساب المورد",
      why: "الدفع التلقائي يقبل مبلغاً واحداً بعملة المحفظة",
      doThis: "أعد تسجيل الدفعة من شاشة تسديد المورد عبر الصيرفة",
    }) });
  }
  const payloadHash = idempotencyHash({
    allocationMode: input.allocationMode ?? null,
    branchId: input.branchId,
    supplierId: input.supplierId,
    exchangeHouseId: input.exchangeHouseId,
    purchaseOrderId: input.purchaseOrderId ?? null,
    currency: input.currency,
    walletAmount: toDbMoney(input.walletAmount),
    settledUsd: input.settledUsd != null ? toDbMoney(input.settledUsd) : null,
    settledIqd: input.settledIqd != null ? toDbMoney(input.settledIqd) : null,
    commission: toDbMoney(input.commission ?? 0),
    exchangeRate: input.exchangeRate ?? null,
    notes: input.notes ?? null,
  });
  const transaction = automatic ? withGovernanceTx : withTx;
  return transaction(async (tx) => {
    assertPurchaseBranch({ branchId: input.branchId }, actor);
    if (input.clientRequestId) {
      const existing = await checkIdempotency(tx, "exchange.settle", input.clientRequestId, payloadHash, { requireStoredHash: true });
      if (existing != null) {
        const t = (await tx.select().from(exchangeTransactions).where(eq(exchangeTransactions.id, existing)).limit(1))[0];
        if (t?.branchId != null) assertPurchaseBranch({ branchId: Number(t.branchId) }, actor);
        const receipt = t?.receiptId
          ? (await tx.select().from(receipts).where(eq(receipts.id, Number(t.receiptId))).limit(1))[0]
          : null;
        return { txnId: existing, txnNumber: t?.txnNumber ?? "", fxDiff: t?.fxDiff ?? "0.00", receiptId: receipt ? Number(receipt.id) : null, voucherNumber: receipt?.voucherNumber ?? null };
      }
    }
    const walletAmount = round2(input.walletAmount);
    let settledIqd = round2(input.settledIqd ?? 0);
    let settledUsd = round2(input.settledUsd ?? 0);
    const postedAt = new Date();
    const voucherDate = toDateStr(postedAt);
    const commission = round2(input.commission ?? 0);
    if (walletAmount.lte(0)) throw new TRPCError({ code: "BAD_REQUEST", message: "مبلغ التسديد يجب أن يكون موجباً" });
    if (commission.isNegative()) throw new TRPCError({ code: "BAD_REQUEST", message: "العمولة لا تكون سالبة" });

    // كل كاتب مالي في الفرع يبدأ ببوابة الفرع: تمنع سباق إقفال الشهر، وتوحّد
    // ترتيب الأقفال مع تخصيص المورد (branch→PO→supplier→invoice→house).
    await lockBranchMonthCloseGate(tx, input.branchId);
    let purchaseOrder: typeof purchaseOrders.$inferSelect | null = null;
    if (input.purchaseOrderId != null) {
      purchaseOrder = (await tx.select().from(purchaseOrders)
        .where(eq(purchaseOrders.id, input.purchaseOrderId)).for("update").limit(1))[0] ?? null;
      if (!purchaseOrder) throw new TRPCError({ code: "NOT_FOUND", message: "فاتورة الشراء غير موجودة" });
      assertPurchaseBranch(purchaseOrder, actor);
      if (Number(purchaseOrder.branchId) !== input.branchId) {
        throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({
          what: "تعذر تسديد أمر الشراء عبر الصيرفة", why: "فرع أمر الشراء لا يطابق فرع عملية التسديد",
          doThis: "اختر فرع أمر الشراء نفسه قبل تسجيل التسديد",
        }) });
      }
      if (!["CONFIRMED", "RECEIVED"].includes(purchaseOrder.status)) {
        throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
          what: "تعذر تسديد أمر الشراء عبر الصيرفة", why: "أمر الشراء ليس معتمداً أو مستلماً",
          doThis: "أكمل اعتماد واستلام أمر الشراء وفاتورة المورد قبل التسديد",
        }) });
      }
      if (Number(purchaseOrder.supplierId) !== input.supplierId) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "فاتورة الشراء لا تخص المورد المحدد" });
      }
      if (purchaseOrder.agreedCurrency !== "USD" || !purchaseOrder.usdTotal || !purchaseOrder.agreedRate) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "الفاتورة المحددة ليست فاتورة مورد دولارية" });
      }
      if (settledUsd.lte(0)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "أدخل مبلغ الدولار الذي سيصل إلى المورد" });
      }
      const remainingUsd = round2(
        money(purchaseOrder.usdTotal).minus(money(purchaseOrder.paidUsd)).minus(money(purchaseOrder.returnedUsd)),
      );
      if (settledUsd.gt(remainingUsd)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `الدفع (${settledUsd.toFixed(2)}$) يتجاوز المتبقي على الفاتورة (${remainingUsd.toFixed(2)}$)`,
        });
      }
      settledIqd = round2(settledUsd.times(money(purchaseOrder.agreedRate)));
    }
    const supplier = (await tx.select().from(suppliers).where(eq(suppliers.id, input.supplierId)).for("update").limit(1))[0];
    if (!supplier) throw new TRPCError({ code: "BAD_REQUEST", message: "المورد غير موجود" });
    if (!supplier.isActive)
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
        what: "تعذر سداد المورد", why: "حساب المورد غير نشط",
        doThis: "راجع حالة المورد قبل تسجيل الدفعة",
      }) });
    const accountSettlement = automatic ? await prepareSupplierBookExchangeTx(tx, {
      supplierId: input.supplierId, branchId: input.branchId,
      currency: input.currency, amount: toDbMoney(walletAmount), date: voucherDate,
      requestId: input.clientRequestId!,
    }, actor) : null;
    const currentSupplier = accountSettlement
      ? (await tx.select().from(suppliers).where(eq(suppliers.id, input.supplierId)).limit(1))[0] ?? supplier
      : supplier;
    const invoiceSettlement = automatic ? null : await prepareExchangeInvoiceSettlementTx(tx, {
      order: purchaseOrder, supplier: currentSupplier, settledIqd: toDbMoney(settledIqd), settledUsd: toDbMoney(settledUsd),
    }, actor);
    if (accountSettlement) {
      settledIqd = money(accountSettlement.amountIqd);
      settledUsd = money(accountSettlement.tenderUsd);
    } else if (invoiceSettlement) settledIqd = money(invoiceSettlement.amountIqd);
    const bookUsd = accountSettlement
      ? money(accountSettlement.appliedUsdDelta ?? accountSettlement.bookUsd)
      : settledUsd;
    if (settledIqd.lte(0)) throw new TRPCError({ code: "BAD_REQUEST", message: "الدين المُسوّى يجب أن يكون موجباً" });
    if (settledIqd.gt(money(currentSupplier.currentBalance))) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "قيمة التسديد تتجاوز رصيد المورد الدفتري" });
    }
    if (bookUsd.gt(0) && bookUsd.gt(money(currentSupplier.currentBalanceUsd))) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "مبلغ الدولار يتجاوز رصيد المورد الدولاري" });
    }

    const house = await lockHouse(tx, input.exchangeHouseId);
    const usdRate = money(house.usdCostRate); // عرض فقط؛ الحركة تستخدم carrying الموقّع أدناه.
    const controlBeforeIqd = input.currency === "USD"
      ? money(house.balanceUsdCarryingIqd)
      : money(house.balanceIqd);
    let controlAfterIqd = controlBeforeIqd;

    let walletCostIqd: Decimal;
    let commissionIqd: Decimal;
    let usdAmountCol = new Decimal(0);
    let iqdAmountCol = settledIqd;
    let finalUsdMovement: ReturnType<typeof calculateSignedUsdMovement> | null = null;
    let settlementFxDiff = new Decimal(0);

    if (input.currency === "USD") {
      if (purchaseOrder && !walletAmount.eq(settledUsd)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "عند الدفع من محفظة الدولار يجب أن يساوي المسحوب مبلغ الدولار الواصل للمورد" });
      }
      const oldUsd = money(house.balanceUsd);
      const oldCarrying = money(house.balanceUsdCarryingIqd);
      const sourceRate = input.exchangeRate
        ? money(input.exchangeRate)
        : oldUsd.isZero()
          ? settledIqd.div(walletAmount)
          : oldCarrying.abs().div(oldUsd.abs());
      if (sourceRate.lte(0)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "يلزم سعر مصدر موجب للتسديد الدولاري" });
      }
      const principalMovement = calculateSignedUsdMovement(
        oldUsd,
        oldCarrying,
        walletAmount.negated(),
        round2(walletAmount.times(sourceRate)),
      );
      walletCostIqd = round2(principalMovement.balanceCarryingIqd.minus(oldCarrying).abs());
      commissionIqd = commission.isZero() ? new Decimal(0) : round2(commission.times(sourceRate));
      finalUsdMovement = commission.isZero()
        ? principalMovement
        : calculateSignedUsdMovement(
          principalMovement.balanceUsd,
          principalMovement.balanceCarryingIqd,
          commission.negated(),
          commissionIqd,
        );
      // The supplier liability is extinguished at settledIqd, while the house
      // control moves at its exact signed carrying basis.  The FX line is the
      // balancing difference; commission remains a separate expense line.
      settlementFxDiff = round2(
        settledIqd
          .plus(commissionIqd)
          .plus(finalUsdMovement.balanceCarryingIqd.minus(oldCarrying)),
      );
      const totalUsdOut = walletAmount.plus(commission);
      const availUsd = money(house.balanceUsd);
      // يُطلَب التأكيد فقط عند أوّل عبورٍ من رصيدٍ غير سالب إلى سالب — لا عند تعميق دَينٍ قائم أصلاً.
      if (totalUsdOut.gt(availUsd) && availUsd.gte(0) && !input.confirmNegative) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "رصيد محفظة الدولار لا يكفي",
            why: `المتاح ${availUsd.toFixed(2)} $ والمطلوب مع العمولة ${totalUsdOut.toFixed(2)} $. سيصبح الفرق ديناً للصيرفة`,
            doThis: "راجع المبلغ قبل تأكيد السداد",
          }),
        });
      }
      await persistSignedUsdControl(tx, input.exchangeHouseId, finalUsdMovement);
      controlAfterIqd = finalUsdMovement.balanceCarryingIqd;
      usdAmountCol = walletAmount;
    } else {
      // لفاتورة USD المسحوب هو الدينار الفعلي، بينما settledIqd قيمة الدين الدفترية بسعر التثبيت.
      if (!purchaseOrder && !walletAmount.eq(settledIqd)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "للتسديد بالدينار يجب تساوي المبلغ المسحوب والدين المُسوّى" });
      }
      walletCostIqd = walletAmount;
      commissionIqd = commission;
      const totalIqdOut = walletAmount.plus(commission);
      const availIqd = money(house.balanceIqd);
      // يُطلَب التأكيد فقط عند أوّل عبورٍ من رصيدٍ غير سالب إلى سالب — لا عند تعميق دَينٍ قائم أصلاً.
      if (totalIqdOut.gt(availIqd) && availIqd.gte(0) && !input.confirmNegative) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "رصيد محفظة الدينار لا يكفي",
            why: `المتاح ${availIqd.toFixed(2)} د.ع والمطلوب مع العمولة ${totalIqdOut.toFixed(2)} د.ع. سيصبح الفرق ديناً للصيرفة`,
            doThis: "راجع المبلغ قبل تأكيد السداد",
          }),
        });
      }
      await adjustExchangeBalanceIqd(tx, input.exchangeHouseId, totalIqdOut.negated());
      controlAfterIqd = availIqd.minus(totalIqdOut);
      iqdAmountCol = walletAmount;
    }

    // فرق الصرف المحقَّق = الدين المُطفأ − كلفة ما خرج من المحفظة (بلا العمولة).
    const fxDiff = input.currency === "USD"
      ? settlementFxDiff
      : settledIqd.minus(walletCostIqd);

    // إطفاء دين المورد (التسديد الفعلي — هنا فقط).
    await adjustSupplierBalance(tx, input.supplierId, settledIqd.negated());
    if (bookUsd.gt(0)) {
      await adjustSupplierBalanceUsd(tx, input.supplierId, bookUsd.negated());
    }
    if (purchaseOrder && !invoiceSettlement) {
      await tx.update(purchaseOrders)
        .set({
          paidAmount: toDbMoney(money(purchaseOrder.paidAmount).plus(settledIqd)),
          paidUsd: toDbMoney(money(purchaseOrder.paidUsd).plus(settledUsd)),
        })
        .where(eq(purchaseOrders.id, Number(purchaseOrder.id)));
    }

    // قراءة الرصيد بعد كل الخصومات (لقطة الكشف).
    const after = (await tx.select().from(exchangeHouses).where(eq(exchangeHouses.id, input.exchangeHouseId)).limit(1))[0];

    const txnNumber = await nextTxnNumber(tx, input.branchId);
    const executionSeq = await nextExchangeExecutionSeq(tx);
    const executedAt = new Date();
    const txRes = await tx.insert(exchangeTransactions).values({
      txnNumber,
      exchangeHouseId: input.exchangeHouseId,
      branchId: input.branchId,
      type: "SETTLE",
      currency: input.currency,
      iqdAmount: toDbMoney(iqdAmountCol),
      usdAmount: toDbMoney(usdAmountCol),
      exchangeRate: settledUsd.gt(0)
        ? toDbRate(input.exchangeRate ? money(input.exchangeRate) : walletCostIqd.dividedBy(settledUsd))
        : (input.currency === "USD" ? toDbRate(money(input.exchangeRate ?? usdRate)) : "0.0000"),
      commission: toDbMoney(commission),
      commissionIqd: toDbMoney(commissionIqd),
      fxDiff: toDbMoney(fxDiff),
      supplierId: input.supplierId,
      purchaseOrderId: purchaseOrder ? Number(purchaseOrder.id) : null,
      settledUsd: toDbMoney(settledUsd),
      settledIqd: toDbMoney(settledIqd),
      balanceIqdAfter: after ? toDbMoney(money(after.balanceIqd)) : "0.00",
      balanceUsdAfter: after ? toDbMoney(money(after.balanceUsd)) : "0.00",
      status: "ACTIVE",
      executionSeq,
      executedAt,
      notes: input.notes ?? null,
      createdBy: actor.userId,
    });
    const txnId = extractInsertId(txRes);

    // سند الصرف والقيد وعملية الصيرفة في transaction واحدة: إما أن تُحفظ الأطراف كلها أو لا شيء.
    const voucherNumber = await nextVoucherNumber(tx, "PAYMENT", input.branchId);
    const description = `تسديد مورد «${supplier.name}» عبر صيرفة «${house.name}»`;
    assertNonPhysicalOutReceipt({
      classification: "NON_CASH_METHOD", paymentMethod: "EXCHANGE", cashBucket: null,
      operation: "تسديد المورد عبر محفظة الصيرفة",
    });
    const receiptRes = await tx.insert(receipts).values({
      branchId: input.branchId, shiftId: null, cashBucket: null, direction: "OUT",
      amount: toDbMoney(settledIqd), paymentMethod: "EXCHANGE", referenceNumber: txnNumber,
      status: "COMPLETED", voucherNumber, partyType: "SUPPLIER", partyId: input.supplierId,
      description, voucherDate: new Date(`${voucherDate}T00:00:00.000Z`),
      approvalStatus: "APPROVED", approvedBy: actor.userId, approvedAt: new Date(), createdBy: actor.userId,
    });
    const receiptId = extractInsertId(receiptRes);
    const signatureHash = computeSignature({
      id: receiptId, amount: toDbMoney(settledIqd), partyType: "SUPPLIER", partyId: input.supplierId,
      paymentMethod: "EXCHANGE", voucherDate, voucherNumber, createdBy: actor.userId,
      approvedBy: actor.userId, branchId: input.branchId,
    });
    await tx.update(receipts).set({ signatureHash }).where(eq(receipts.id, receiptId));
    await tx.update(exchangeTransactions).set({ receiptId }).where(eq(exchangeTransactions.id, txnId));
    const exchangeWalletRole = input.currency === "USD" ? "EXCHANGE_WALLET_USD" as const : "EXCHANGE_WALLET_IQD" as const;
    const settleComponents = {
      roleDebits: { AP: settledIqd },
      roleCredits: { [exchangeWalletRole]: settledIqd },
    } as const;

    // قيد التسديد (حركة إطفاء ذمّة، مُستثناة من الإيراد) مربوط بالسند.
    const accountingEntryId = await postEntry(tx, {
      entryType: "EXCHANGE_SETTLE",
      entryDate: postedAt,
      branchId: input.branchId,
      createdBy: actor.userId,
      receiptId,
      purchaseOrderId: purchaseOrder ? Number(purchaseOrder.id) : null,
      exchangeHouseId: input.exchangeHouseId,
      supplierId: input.supplierId,
      amount: settledIqd,
      dedupeKey: `EXSET:${txnNumber}`,
      notes: description,
      postingSourceComponents: settleComponents,
      postingIntent: createPostingIntent(
        "EXCHANGE_SETTLE_SUPPLIER",
        "EXCHANGE_SETTLE",
        [debitLine("AP", settledIqd), creditLine(exchangeWalletRole, settledIqd)],
        settleComponents,
      ),
    });

    if (accountSettlement) {
      await applyExchangeAccountSettlementTx(tx, accountSettlement, { txnId, receiptId, accountingEntryId }, actor);
    } else if (invoiceSettlement) {
      await applyExchangeInvoiceSettlementTx(tx, invoiceSettlement, {
        txnId, receiptId, entryDedupeKey: `EXSET:${txnNumber}`,
      }, actor);
    }

    // فرق الصرف المحقَّق (amount موقَّع، معزول عن إيراد البيع).
    if (!fxDiff.isZero()) {
      const fxAmount = fxDiff.abs();
      const fxComponents = fxDiff.isPositive()
        ? { roleDebits: { [exchangeWalletRole]: fxAmount }, roleCredits: { FX_GAIN: fxAmount } }
        : { roleDebits: { FX_LOSS: fxAmount }, roleCredits: { [exchangeWalletRole]: fxAmount } };
      await postEntry(tx, {
        entryType: "EXCHANGE_FX_DIFF",
        branchId: input.branchId,
        createdBy: actor.userId,
        purchaseOrderId: purchaseOrder ? Number(purchaseOrder.id) : null,
        exchangeHouseId: input.exchangeHouseId,
        supplierId: input.supplierId,
        amount: fxDiff,
        dedupeKey: `EXFX:${txnNumber}`,
        notes: fxDiff.isPositive() ? "مكسب صرف محقَّق" : "خسارة صرف محقَّقة",
        postingSourceComponents: fxComponents,
        postingIntent: fxDiff.isPositive()
          ? createPostingIntent(
            "EXCHANGE_FX_GAIN",
            "EXCHANGE_FX_DIFF",
            [debitLine(exchangeWalletRole, fxDiff), creditLine("FX_GAIN", fxDiff)],
            fxComponents,
          )
          : createPostingIntent(
            "EXCHANGE_FX_LOSS",
            "EXCHANGE_FX_DIFF",
            [debitLine("FX_LOSS", fxDiff.abs()), creditLine(exchangeWalletRole, fxDiff.abs())],
            fxComponents,
          ),
      });
    }

    // العمولة مصروف (cost=amount، profit سالب) — تظهر في P&L والكشف.
    if (commissionIqd.gt(0)) {
      const feeComponents = {
        roleDebits: { OPERATING_EXPENSE: commissionIqd },
        roleCredits: { [exchangeWalletRole]: commissionIqd },
      } as const;
      await postEntry(tx, {
        entryType: "EXCHANGE_FEE",
        branchId: input.branchId,
        createdBy: actor.userId,
        purchaseOrderId: purchaseOrder ? Number(purchaseOrder.id) : null,
        exchangeHouseId: input.exchangeHouseId,
        supplierId: input.supplierId,
        amount: commissionIqd,
        cost: commissionIqd,
        profit: commissionIqd.negated(),
        dedupeKey: `EXFEE:${txnNumber}`,
        notes: "عمولة صيرفة",
        postingSourceComponents: feeComponents,
        postingIntent: createPostingIntent(
          "EXCHANGE_FEE_EXPENSE",
          "EXCHANGE_FEE",
          [debitLine("OPERATING_EXPENSE", commissionIqd), creditLine(exchangeWalletRole, commissionIqd)],
          feeComponents,
        ),
      });
    }

    await postExchangeControlReclassification(tx, {
      exchangeHouseId: input.exchangeHouseId,
      currency: input.currency,
      beforeSignedIqd: controlBeforeIqd,
      afterSignedIqd: controlAfterIqd,
      sourceKey: txnNumber,
      notes: `تصنيف ذمة الصيرفة لتسوية المورد ${txnNumber}`,
      createdBy: actor.userId,
    });

    if (input.clientRequestId) {
      await recordIdempotencyKey(tx, "exchange.settle", input.clientRequestId, txnId, payloadHash);
    }
    return { txnId, txnNumber, fxDiff: toDbMoney(fxDiff), receiptId, voucherNumber };
  });
}
