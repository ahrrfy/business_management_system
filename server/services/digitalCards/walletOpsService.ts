/**
 * عمليات محفظة المزوّد (ش٩): إيداع، سحب، تعديل باعتمادٍ ثانٍ، كشف حساب، مطابقة يومية.
 *
 * الثابت الحاكم (معيار خروج ش٩): **رصيد الجهاز يُعاد إنتاجه من سجلّ حركاته** —
 * `currentBalance` ليس رقماً مستقلاً بل حاصلُ جمع حركات `digitalWalletTransactions` بإشاراتها،
 * وكل حركة تحمل `balanceAfter` المحسوب تحت القفل. `assertBalanceReproducible` تُثبت ذلك.
 *
 * المعالجة المحاسبية (§٦.١): الإيداع **حركة أصل** لا مشترياتٍ ولا مصروفاً —
 * سند صرف OUT من الخزينة + قيد `DIGITAL_WALLET_DEPOSIT` بصفر أثر P&L.
 *
 * فصل المهام: طلب التعديل (`requestAdjustment`) لا يمسّ الرصيد؛ الاعتماد بمديرٍ **آخر**
 * (`approveAdjustment`) هو ما يُحرّكه — نفس اصطلاح تسوية المخزون وسندات الصرف.
 */
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, asc, desc, eq, gte, lt, lte, ne, notInArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import {
  branches,
  digitalProviders,
  digitalWalletReconciliations,
  digitalWalletTransactions,
  digitalWallets,
  receipts,
  shifts,
  suppliers,
  users,
} from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { adjustSupplierBalance, postEntry } from "../ledgerService";
import { assertCashOutAvailable, lockCashSourceForUpdate } from "../cash/cashAvailability";
import { money, sumMoney, toDbMoney } from "../money";
import { requireDb as requireServiceDb, withTx, type Actor } from "../tx";
import { logAuditTx } from "../auditService";
import { rethrowIfTransactionFatal } from "../../lib/txFatalError";
import {
  createSystemPaymentRequestTx,
  finalizeOwnerSystemVoucherTx,
} from "../voucher/create";
import { resolveApprovalActor } from "../approval/ownerGate";
import { loadCurrentOperationalAuthorityTx } from "../authorization/currentOperationalAuthority";
import { assertInboundPaymentMethodEnabled } from "../inboundPaymentPolicy";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";

/** الحركات التي تزيد الرصيد؛ ما عداها يُنقصه. مصدرُ حقيقةٍ واحد لإشارة كل نوع. */
const INBOUND_TYPES = new Set([
  "OPENING",
  "DEPOSIT",
  "SALE_REVERSAL",
  "GIFT_REVERSAL",
  "EXPENSE_REVERSAL",
]);

function signedAmount(type: string, direction: string, amount: string) {
  // الاتجاه المخزَّن هو الحاكم؛ النوع تصنيفٌ دلاليّ. كلاهما يُكتب معاً ولا ينفصلان.
  return direction === "IN" ? money(amount) : money(amount).neg();
}

async function auditLog(tx: Tx, actor: Actor, action: string, entityId: number, details: unknown): Promise<void> {
  try {
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: actor.branchId },
      {
        action,
        entityType: "digitalWallet",
        entityId: String(entityId),
        newValue: details,
      },
    );
  } catch (err) {
    rethrowIfTransactionFatal(err);
    // best-effort
  }
}

/** يقفل المحفظة ويعيد صفّها — كل تغييرِ رصيدٍ يمرّ من هنا. */
async function lockWallet(tx: Tx, walletId: number) {
  const [w] = await tx.select().from(digitalWallets).where(eq(digitalWallets.id, walletId)).for("update");
  if (!w) throw new TRPCError({ code: "NOT_FOUND", message: "المحفظة غير موجودة" });
  return w;
}

function assertWalletBranch(branchId: number, actor: Actor): void {
  if (actor.role !== "admin" && !actor.isOwner && Number(actor.branchId) !== branchId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "رصيد جهاز المزوّد يخص فرعاً آخر" });
  }
}

/** يُنشئ حركة محفظة ويُحدّث الرصيد ذرّياً. القلب المشترك لكل عمليات ش٩. */
async function applyWalletMovement(
  tx: Tx,
  input: {
    walletId: number;
    type:
      | "OPENING"
      | "DEPOSIT"
      | "WITHDRAWAL"
      | "ADJUSTMENT"
      | "SALE_CONSUMPTION"
      | "SALE_REVERSAL"
      | "GIFT_CONSUMPTION"
      | "GIFT_REVERSAL"
      | "EXPENSE_CONSUMPTION"
      | "EXPENSE_REVERSAL";
    amount: string;
    direction: "IN" | "OUT";
    transactionNumber: string;
    clientRequestId: string;
    receiptId?: number | null;
    intentId?: number | null;
    notes?: string | null;
    status?: "ACTIVE" | "PENDING_APPROVAL";
    approvedBy?: number | null;
  },
  actor: Actor,
): Promise<{ transactionId: number; balanceAfter: string }> {
  const w = await lockWallet(tx, input.walletId);
  assertWalletBranch(Number(w.branchId), actor);
  if (!w.isActive) throw new TRPCError({ code: "BAD_REQUEST", message: `المحفظة «${w.name}» معطَّلة` });

  const delta = signedAmount(input.type, input.direction, input.amount);
  if (money(input.amount).lte(0)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "المبلغ يجب أن يكون أكبر من صفر" });
  }
  const next = money(w.currentBalance).plus(delta);
  if (next.lt(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `العملية تجعل رصيد «${w.name}» سالباً (المتوفّر ${w.currentBalance})`,
    });
  }
  // السحب لا يمسّ المحجوز: المحجوز التزامٌ لعمليات بيعٍ جارية، فلا يُسحب من تحتها.
  if (input.direction === "OUT" && next.lt(money(w.reservedBalance))) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `لا يمكن السحب تحت الرصيد المحجوز (${w.reservedBalance}) — أنهِ عمليات البيع الجارية أوّلاً`,
    });
  }

  const res = await tx.insert(digitalWalletTransactions).values({
    walletId: input.walletId,
    branchId: Number(w.branchId),
    type: input.type,
    direction: input.direction,
    amount: toDbMoney(money(input.amount)),
    balanceAfter: toDbMoney(next),
    transactionNumber: input.transactionNumber,
    clientRequestId: input.clientRequestId,
    receiptId: input.receiptId ?? null,
    intentId: input.intentId ?? null,
    status: input.status ?? "ACTIVE",
    approvedBy: input.approvedBy ?? null,
    createdBy: actor.userId,
    notes: input.notes ?? null,
  });
  const transactionId = extractInsertId(res);

  await tx
    .update(digitalWallets)
    .set({ currentBalance: toDbMoney(next) })
    .where(eq(digitalWallets.id, input.walletId));

  return { transactionId, balanceAfter: toDbMoney(next) };
}

/* ────────── الإيداع (§٦.١) ────────── */

export type WalletDepositFundingRail = "TREASURY" | "DRAWER" | "TRANSFER" | "CREDIT";

export interface WalletDepositInput {
  walletId: number;
  amount: string;
  paymentMethod?: "CASH" | "TRANSFER" | "CREDIT";
  fundingSource?: WalletDepositFundingRail;
  cashBucket?: "TREASURY" | "DRAWER";
  shiftId?: number | null;
  /** مرجع الحوالة من كشف البنك — إلزاميّ للتحويل. */
  referenceNumber?: string | null;
  clientRequestId: string;
  notes?: string | null;
}

export async function deposit(
  tx: Tx,
  input: WalletDepositInput & {
    paymentMethod?: "CASH" | "TRANSFER";
    fundingSource?: "TREASURY" | "DRAWER" | "TRANSFER";
  },
  actor: Actor,
): Promise<{ transactionId: number; receiptId: number; balanceAfter: string; pendingApproval?: boolean; fundingRail: "TREASURY" | "DRAWER" | "TRANSFER" }>;
export async function deposit(
  tx: Tx,
  input: WalletDepositInput,
  actor: Actor,
): Promise<{ transactionId: number; receiptId: number | null; balanceAfter: string; pendingApproval?: boolean; fundingRail: WalletDepositFundingRail }>;
export async function deposit(
  tx: Tx,
  input: WalletDepositInput,
  actor: Actor,
): Promise<{ transactionId: number; receiptId: number | null; balanceAfter: string; pendingApproval?: boolean; fundingRail: WalletDepositFundingRail }> {
  const amount = money(input.amount);
  const rail: WalletDepositFundingRail =
    input.fundingSource ??
    (input.paymentMethod === "CREDIT"
      ? "CREDIT"
      : input.paymentMethod === "TRANSFER"
        ? "TRANSFER"
        : input.cashBucket === "DRAWER"
          ? "DRAWER"
          : "TREASURY");

  const depositBankReference = input.referenceNumber?.trim() || null;
  if (rail === "TRANSFER" && !depositBankReference) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مرجع الحوالة مطلوب لإيداع المحفظة بالتحويل",
        why: "لم يُدخَل رقم مرجع الحوالة المصرفية المرتبط بشحن المحفظة",
        doThis: "أدخل رقم مرجع الحوالة من إشعار البنك ثم أعد حفظ الشحن",
      }),
    });
  }
  if (amount.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مبلغ الشحن غير صالح",
        why: "المبلغ يجب أن يكون أكبر من صفر",
        doThis: "أدخل مبلغ شحن موجباً بالدينار العراقي ثم أعد المحاولة",
      }),
    });
  }

  let cashBranchHint: number | null = null;
  let drawerShiftId: number | null = null;
  let prelockedDrawerSource: Awaited<ReturnType<typeof lockCashSourceForUpdate>> | undefined;

  if (rail === "TREASURY" || rail === "DRAWER") {
    const [preview] = await tx
      .select({ branchId: digitalWallets.branchId })
      .from(digitalWallets)
      .where(eq(digitalWallets.id, input.walletId))
      .limit(1);
    if (!preview) throw new TRPCError({ code: "NOT_FOUND", message: "المحفظة غير موجودة" });
    cashBranchHint = Number(preview.branchId);
    assertWalletBranch(cashBranchHint, actor);
    if (rail === "TREASURY") {
      await lockCashSourceForUpdate(tx, {
        branchId: cashBranchHint,
        cashBucket: "TREASURY",
        shiftId: null,
      });
    } else {
      let targetShiftId = input.shiftId != null ? Number(input.shiftId) : null;
      if (!targetShiftId) {
        const [myShift] = await tx
          .select({ id: shifts.id })
          .from(shifts)
          .where(
            and(
              eq(shifts.branchId, cashBranchHint),
              eq(shifts.userId, actor.userId),
              eq(shifts.status, "OPEN"),
            ),
          )
          .orderBy(desc(shifts.id))
          .limit(1);
        if (myShift) {
          targetShiftId = Number(myShift.id);
        }
      }
      if (!targetShiftId) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر شحن المحفظة من درج الوردية",
            why: "لا توجد وردية مفتوحة باسمك حالياً في هذا الفرع",
            doThis: "افتح ورديتك النقدية أو حدّد وردية صراحةً بصلاحية مدير، أو اشحن من الخزينة/بالآجل",
          }),
        });
      }
      const [shiftRow] = await tx
        .select({ id: shifts.id, branchId: shifts.branchId, status: shifts.status, userId: shifts.userId })
        .from(shifts)
        .where(eq(shifts.id, targetShiftId))
        .limit(1);
      if (!shiftRow || shiftRow.status !== "OPEN" || Number(shiftRow.branchId) !== cashBranchHint) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر شحن المحفظة من درج الوردية",
            why: "الوردية المحدّدة مغلقة أو تتبع فرعاً آخر",
            doThis: "اختر وردية مفتوحة في نفس فرع المحفظة أو اشحن من الخزينة/بالآجل",
          }),
        });
      }
      if (
        Number(shiftRow.userId) !== actor.userId &&
        actor.role !== "admin" &&
        actor.role !== "manager" &&
        !actor.isOwner
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا يجوز الصرف من درج وردية مستخدم آخر",
            why: "الوردية المختارة مفتوحة باسم موظف آخر وحسابك لا يملك صلاحية الإدارة عليها",
            doThis: "استخدم ورديتك المفتوحة أو اشحن المحفظة عبر الخزينة/بالآجل",
          }),
        });
      }
      drawerShiftId = targetShiftId;
      prelockedDrawerSource = await lockCashSourceForUpdate(tx, {
        branchId: cashBranchHint,
        cashBucket: "DRAWER",
        shiftId: drawerShiftId,
      });
      await assertCashOutAvailable(
        tx,
        {
          branchId: cashBranchHint,
          cashBucket: "DRAWER",
          shiftId: drawerShiftId,
          amount: toDbMoney(amount),
          operation: "شحن محفظة المزوّد من درج الوردية",
        },
        { prelockedSource: prelockedDrawerSource },
      );
    }
  }

  const w = await lockWallet(tx, input.walletId);
  if (cashBranchHint != null && Number(w.branchId) !== cashBranchHint) {
    throw new TRPCError({ code: "CONFLICT", message: "تغيّر فرع المحفظة أثناء الإيداع — أعد المحاولة" });
  }
  assertWalletBranch(Number(w.branchId), actor);
  if (!w.isActive) throw new TRPCError({ code: "BAD_REQUEST", message: `المحفظة «${w.name}» معطَّلة` });

  // Idempotent replay check before creating receipts/entries
  const [existingTx] = await tx
    .select({
      id: digitalWalletTransactions.id,
      receiptId: digitalWalletTransactions.receiptId,
      balanceAfter: digitalWalletTransactions.balanceAfter,
      status: digitalWalletTransactions.status,
    })
    .from(digitalWalletTransactions)
    .where(
      and(
        eq(digitalWalletTransactions.walletId, input.walletId),
        eq(digitalWalletTransactions.clientRequestId, input.clientRequestId),
      ),
    )
    .limit(1);
  if (existingTx) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "طلب إيداع مكرّر على المحفظة",
        why: "يوجد شحن مسجّل بنفس معرّف العملية لهذه المحفظة",
        doThis: "راجع كشف حساب المحفظة للتحقق من الحركة القائمة قبل إرسال شحن جديد",
      }),
    });
  }

  const [prov] = await tx
    .select({ supplierId: digitalProviders.supplierId, supplierName: suppliers.name })
    .from(digitalProviders)
    .innerJoin(suppliers, eq(digitalProviders.supplierId, suppliers.id))
    .where(eq(digitalProviders.id, Number(w.providerId)))
    .limit(1);

  /* ── المسار ١: شحن بالآجل على ذمّة المزوّد (DR DIGITAL_WALLET / CR AP) ── */
  if (rail === "CREDIT") {
    if (!prov?.supplierId) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر شحن المحفظة بالآجل",
          why: "المورّد المرتبط بالمزوّد غير موجود لتسجيل الذمّة الآجلة",
          doThis: "راجع ربط المزوّد بسجل المورّدين في شاشة المزوّدين أولاً",
        }),
      });
    }
    const supplierId = Number(prov.supplierId);
    const creditNote = [
      `شحن محفظة «${w.name}» بالآجل على ذمّة ${prov.supplierName}`,
      depositBankReference ? `مرجع المزوّد: ${depositBankReference}` : null,
      input.notes?.trim() || null,
    ]
      .filter(Boolean)
      .join(" — ");

    const mv = await applyWalletMovement(
      tx,
      {
        walletId: input.walletId,
        type: "DEPOSIT",
        amount: toDbMoney(amount),
        direction: "IN",
        transactionNumber: `DWDC-${input.walletId}-${input.clientRequestId.slice(0, 12)}`,
        clientRequestId: input.clientRequestId,
        receiptId: null,
        notes: creditNote,
      },
      actor,
    );

    const creditDepositComponents = {
      roleDebits: { DIGITAL_WALLET: amount },
      roleCredits: { AP: amount },
    };
    await postEntry(tx, {
      entryType: "PURCHASE",
      branchId: Number(w.branchId),
      supplierId,
      amount,
      revenue: money(0),
      cost: money(0),
      profit: money(0),
      dedupeKey: `DIGITAL:WDEP:AP:${mv.transactionId}`,
      notes: creditNote,
      createdBy: actor.userId,
      postingSourceComponents: creditDepositComponents,
      postingIntent: createPostingIntent(
        "PURCHASE_DIGITAL_WALLET",
        "PURCHASE",
        [
          debitLine("DIGITAL_WALLET", amount),
          creditLine("AP", amount),
        ],
        creditDepositComponents,
      ),
    });
    await adjustSupplierBalance(tx, supplierId, amount);

    await auditLog(tx, actor, "digitalCards.wallet.depositCredit", input.walletId, {
      amount: toDbMoney(amount),
      supplierId,
      balanceAfter: mv.balanceAfter,
    });
    return { ...mv, receiptId: null, pendingApproval: false, fundingRail: "CREDIT" };
  }

  /* ── المسار ٢: شحن نقدي مباشر من درج الوردية المفتوحة (DR DIGITAL_WALLET / CR CASH) ── */
  if (rail === "DRAWER") {
    const drawerAuthority = await loadCurrentOperationalAuthorityTx(tx, actor.userId);
    const drawerCap = drawerAuthority.explicitCaps?.maxPaymentVoucherAmountIqd;
    if (!drawerAuthority.isOwner && drawerCap != null && amount.gt(money(drawerCap))) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "مبلغ شحن المحفظة من الدرج يتجاوز سقف الصرف المسموح لك",
          why: `المبلغ (${toDbMoney(amount)} د.ع) يتجاوز حد سند الصرف المقرّر (${money(drawerCap).toFixed(2)} د.ع)`,
          doThis: "اشحن المحفظة عبر الخزينة لإخضاعها للاعتماد الثنائي أو قسّم المبلغ ضمن السقف المسموح",
        }),
      });
    }
    const drawerRef = `DWDD-${input.walletId}-${input.clientRequestId.slice(0, 12)}`;
    const receiptRes = await tx.insert(receipts).values({
      branchId: Number(w.branchId),
      shiftId: drawerShiftId,
      direction: "OUT",
      amount: toDbMoney(amount),
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      referenceNumber: drawerRef,
      status: "COMPLETED",
      partyType: "OTHER",
      description: `إيداع رصيد من درج الوردية في محفظة «${w.name}» لدى ${prov?.supplierName ?? "مزوّد"}${depositBankReference ? " — مرجع: " + depositBankReference : ""}${input.notes ? " — " + input.notes : ""}`,
      createdBy: actor.userId,
    });
    const receiptId = extractInsertId(receiptRes);

    const mv = await applyWalletMovement(
      tx,
      {
        walletId: input.walletId,
        type: "DEPOSIT",
        amount: toDbMoney(amount),
        direction: "IN",
        transactionNumber: `DWDD-${input.walletId}-${receiptId}`,
        clientRequestId: input.clientRequestId,
        receiptId,
        notes: [
          `شحن من درج وردية #${drawerShiftId}`,
          input.notes?.trim() || null,
        ].filter(Boolean).join(" — "),
      },
      actor,
    );

    await postEntry(tx, {
      entryType: "DIGITAL_WALLET_DEPOSIT",
      branchId: Number(w.branchId),
      receiptId,
      digitalWalletId: input.walletId,
      amount,
      revenue: money(0),
      cost: money(0),
      profit: money(0),
      dedupeKey: `DIGITAL:WDEP:${mv.transactionId}`,
      notes: `إيداع رصيد محفظة كروت من درج وردية #${drawerShiftId}`,
      createdBy: actor.userId,
      postingSourceComponents: {
        roleDebits: { DIGITAL_WALLET: amount },
        roleCredits: { CASH: amount },
      },
      postingIntent: createPostingIntent(
        "DIGITAL_WALLET_DEPOSIT_ASSET",
        "DIGITAL_WALLET_DEPOSIT",
        [
          debitLine("DIGITAL_WALLET", amount),
          creditLine("CASH", amount),
        ],
        {
          roleDebits: { DIGITAL_WALLET: amount },
          roleCredits: { CASH: amount },
        },
      ),
    });

    await auditLog(tx, actor, "digitalCards.wallet.depositDrawer", input.walletId, {
      amount: toDbMoney(amount),
      shiftId: drawerShiftId,
      receiptId,
      balanceAfter: mv.balanceAfter,
    });
    return { ...mv, receiptId, pendingApproval: false, fundingRail: "DRAWER" };
  }

  /* ── المسار ٣ و ٤: خزينة (TREASURY) أو تحويل/بطاقة (TRANSFER) ── */
  const legacyMethod: "CASH" | "TRANSFER" = rail === "TRANSFER" ? "TRANSFER" : "CASH";
  const authority = await loadCurrentOperationalAuthorityTx(tx, actor.userId);
  const explicitVoucherCap = authority.explicitCaps?.maxPaymentVoucherAmountIqd;
  const transferExceedsVoucherCap =
    legacyMethod !== "CASH" &&
    !authority.isOwner &&
    explicitVoucherCap != null &&
    amount.gt(money(explicitVoucherCap));

  if (legacyMethod === "CASH" || transferExceedsVoucherCap) {
    // المزود امين خارجي؛ النقد من الخزينة دائما او الحوالة المتجاوزة لسقف الصرف تتطلب اعتماد مالك ثان (Maker-Checker).
    const pendingNotes = legacyMethod !== "CASH" && depositBankReference
      ? [input.notes?.trim(), `مرجع الحوالة: ${depositBankReference}`].filter(Boolean).join(" — ")
      : (input.notes ?? null);
    const pendingRes = await tx.insert(digitalWalletTransactions).values({
      walletId: input.walletId,
      branchId: Number(w.branchId),
      type: "DEPOSIT",
      direction: "IN",
      amount: toDbMoney(amount),
      balanceAfter: toDbMoney(money(w.currentBalance)),
      transactionNumber: `DWD-P-${input.walletId}-${input.clientRequestId.slice(0, 12)}`,
      clientRequestId: input.clientRequestId,
      receiptId: null,
      status: "PENDING_APPROVAL",
      createdBy: actor.userId,
      notes: pendingNotes,
    });
    const transactionId = extractInsertId(pendingRes);
    const request = await createSystemPaymentRequestTx(tx, {
      branchId: Number(w.branchId),
      amount: toDbMoney(amount),
      paymentMethod: legacyMethod,
      partyType: "OTHER",
      counterpartyName: prov?.supplierName ?? "مزود البطاقات الرقمية",
      description: `طلب ايداع رصيد في محفظة «${w.name}»${depositBankReference ? ` (مرجع: ${depositBankReference})` : ""}`,
      referenceNumber: `DIGITAL-WALLET-DEP-${transactionId}`,
      clientRequestId: `digital-wallet-deposit-${transactionId}`,
    }, actor, {
      kind: "DIGITAL_WALLET_CASH_DEPOSIT",
      transactionId,
      walletId: input.walletId,
      expectedAmount: toDbMoney(amount),
    });
    await tx
      .update(digitalWalletTransactions)
      .set({ receiptId: request.receiptId })
      .where(eq(digitalWalletTransactions.id, transactionId));
    const ownerApproved = await finalizeOwnerSystemVoucherTx(
      tx,
      request.receiptId,
      actor,
    );
    const [updatedWallet] = ownerApproved
      ? await tx
          .select({ currentBalance: digitalWallets.currentBalance })
          .from(digitalWallets)
          .where(eq(digitalWallets.id, input.walletId))
          .limit(1)
      : [];
    await auditLog(tx, actor, "digitalCards.wallet.depositRequested", input.walletId, {
      amount: toDbMoney(amount),
      paymentMethod: legacyMethod,
      requestReceiptId: request.receiptId,
      exceededVoucherCap: transferExceedsVoucherCap,
    });
    return {
      transactionId,
      receiptId: request.receiptId,
      balanceAfter: toDbMoney(money(updatedWallet?.currentBalance ?? w.currentBalance)),
      pendingApproval: !ownerApproved,
      fundingRail: rail,
    };
  }

  // التحويل غير النقدي نافذ في مساره القائم؛ لا يمس خزينة النقد.
  const receiptRes = await tx.insert(receipts).values({
    branchId: Number(w.branchId),
    shiftId: null,
    direction: "OUT",
    amount: toDbMoney(amount),
    paymentMethod: legacyMethod,
    cashBucket: null,
    referenceNumber: depositBankReference ?? input.clientRequestId,
    status: "COMPLETED",
    partyType: "OTHER",
    description: `إيداع رصيد في محفظة «${w.name}» لدى ${prov?.supplierName ?? "مزوّد"}${input.notes ? " — " + input.notes : ""}`,
    createdBy: actor.userId,
  });
  const receiptId = extractInsertId(receiptRes);

  const mv = await applyWalletMovement(
    tx,
    {
      walletId: input.walletId,
      type: "DEPOSIT",
      amount: toDbMoney(amount),
      direction: "IN",
      transactionNumber: `DWD-${input.walletId}-${receiptId}`,
      clientRequestId: input.clientRequestId,
      receiptId,
      notes: input.notes ?? null,
    },
    actor,
  );
  const depositAssetRole = "CARD_BANK" as const;

  // حركة أصل: صفر أثر P&L — ليست مشترياتٍ ولا مصروفاً (§٦.١).
  await postEntry(tx, {
    entryType: "DIGITAL_WALLET_DEPOSIT",
    branchId: Number(w.branchId),
    receiptId,
    digitalWalletId: input.walletId,
    amount,
    revenue: money(0),
    cost: money(0),
    profit: money(0),
    dedupeKey: `DIGITAL:WDEP:${mv.transactionId}`,
    notes: "إيداع رصيد محفظة كروت",
    createdBy: actor.userId,
    postingSourceComponents: {
      roleDebits: { DIGITAL_WALLET: amount },
      roleCredits: { [depositAssetRole]: amount },
    },
    postingIntent: createPostingIntent(
      "DIGITAL_WALLET_DEPOSIT_ASSET",
      "DIGITAL_WALLET_DEPOSIT",
      [
        debitLine("DIGITAL_WALLET", amount),
        creditLine(depositAssetRole, amount),
      ],
      {
        roleDebits: { DIGITAL_WALLET: amount },
        roleCredits: { [depositAssetRole]: amount },
      },
    ),
  });

  await auditLog(tx, actor, "digitalCards.wallet.deposit", input.walletId, {
    amount: toDbMoney(amount),
    balanceAfter: mv.balanceAfter,
  });
  return { ...mv, receiptId, pendingApproval: false, fundingRail: "TRANSFER" };
}

export const recordTopup = deposit;

/* ────────── السحب ────────── */

export async function withdraw(
  tx: Tx,
  input: {
    walletId: number;
    amount: string;
    paymentMethod: "CASH" | "TRANSFER";
    /** مرجع الحوالة من كشف البنك — إلزاميّ للتحويل. */
    referenceNumber?: string | null;
    clientRequestId: string;
    notes?: string | null;
  },
  actor: Actor,
): Promise<{ transactionId: number; receiptId: number; balanceAfter: string }> {
  // السحب من محفظة المزوّد يُثبت قبضاً لدينا. التحويل المكتوب يدوياً لا يثبت
  // وصول المال؛ ارفضه قبل قفل المحفظة أو إنقاصها أو إنشاء الإيصال/القيد.
  assertInboundPaymentMethodEnabled(input.paymentMethod);
  // مرجعٌ داخليّ (UUID) لا يُطابَق بكشف البنك؛ التحويل بلا مرجعٍ حقيقيّ = نقدٌ بلا أثر.
  const bankReference = input.referenceNumber?.trim() || null;
  if (input.paymentMethod !== "CASH" && !bankReference) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "مرجع الحوالة مطلوب لسحب المحفظة بالتحويل" });
  }
  const amount = money(input.amount);
  let cashBranchHint: number | null = null;
  if (input.paymentMethod === "CASH") {
    const [preview] = await tx
      .select({ branchId: digitalWallets.branchId })
      .from(digitalWallets)
      .where(eq(digitalWallets.id, input.walletId))
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر سحب رصيد المحفظة",
          why: "المحفظة غير موجودة أو أُزيلت",
          doThis: "حدّث قائمة المحافظ واختر محفظة فعّالة قبل إعادة المحاولة",
        }),
      });
    }
    cashBranchHint = Number(preview.branchId);
    assertWalletBranch(cashBranchHint, actor);
    // التزام ترتيب الأقفال القياسي (branch/cashSource -> wallet -> receipt) وفرض حارس اليوم المالي المغلق وعدم السالبية
    await lockCashSourceForUpdate(tx, {
      branchId: cashBranchHint,
      cashBucket: "TREASURY",
      shiftId: null,
    });
  }
  const w = await lockWallet(tx, input.walletId);
  if (cashBranchHint != null && Number(w.branchId) !== cashBranchHint) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تغيّر فرع المحفظة أثناء السحب",
        why: "تغيّر ارتباط فرع المحفظة بين لحظة التحقق وقفل السجل",
        doThis: "حدّث الشاشة وتحقق من فرع المحفظة ثم أعد تسجيل السحب",
      }),
    });
  }
  assertWalletBranch(Number(w.branchId), actor);

  // سند قبض IN إلى الخزينة — الرصيد عاد من جهاز المزوّد إلينا.
  const receiptRes = await tx.insert(receipts).values({
    branchId: Number(w.branchId),
    shiftId: null,
    direction: "IN",
    amount: toDbMoney(amount),
    paymentMethod: input.paymentMethod,
    cashBucket: input.paymentMethod === "CASH" ? "TREASURY" : null,
    referenceNumber: bankReference ?? input.clientRequestId,
    status: "COMPLETED",
    partyType: "OTHER",
    description: `سحب رصيد من محفظة «${w.name}»${input.notes ? " — " + input.notes : ""}`,
    createdBy: actor.userId,
  });
  const receiptId = extractInsertId(receiptRes);

  const mv = await applyWalletMovement(
    tx,
    {
      walletId: input.walletId,
      type: "WITHDRAWAL",
      amount: toDbMoney(amount),
      direction: "OUT",
      transactionNumber: `DWW-${input.walletId}-${receiptId}`,
      clientRequestId: input.clientRequestId,
      receiptId,
      notes: input.notes ?? null,
    },
    actor,
  );
  const withdrawalAssetRole = input.paymentMethod === "CASH" ? "TREASURY_CASH" : "CARD_BANK";

  await postEntry(tx, {
    entryType: "DIGITAL_WALLET_WITHDRAWAL",
    branchId: Number(w.branchId),
    receiptId,
    digitalWalletId: input.walletId,
    amount,
    revenue: money(0),
    cost: money(0),
    profit: money(0),
    dedupeKey: `DIGITAL:WWDR:${mv.transactionId}`,
    notes: "سحب رصيد محفظة كروت",
    createdBy: actor.userId,
    postingSourceComponents: {
      roleDebits: { [withdrawalAssetRole]: amount },
      roleCredits: { DIGITAL_WALLET: amount },
    },
    postingIntent: createPostingIntent(
      "DIGITAL_WALLET_WITHDRAWAL_ASSET",
      "DIGITAL_WALLET_WITHDRAWAL",
      [
        debitLine(withdrawalAssetRole, amount),
        creditLine("DIGITAL_WALLET", amount),
      ],
      {
        roleDebits: { [withdrawalAssetRole]: amount },
        roleCredits: { DIGITAL_WALLET: amount },
      },
    ),
  });

  await auditLog(tx, actor, "digitalCards.wallet.withdraw", input.walletId, {
    amount: toDbMoney(amount),
    balanceAfter: mv.balanceAfter,
  });
  return { ...mv, receiptId };
}

/* ────────── التعديل باعتمادٍ ثانٍ (SOD) ────────── */

/**
 * طلب تعديل رصيد — **لا يمسّ الرصيد إطلاقاً**. يُنشئ حركةً بحالة `PENDING_APPROVAL`
 * تبقى محايدةً حتى يعتمدها مديرٌ **آخر**. سببُ الفصل: تعديل الرصيد يدوياً هو الباب
 * الوحيد لتغطية عجزٍ أو اختلاس، فلا يُترك لفاعلٍ واحد.
 */
export async function requestAdjustment(
  tx: Tx,
  input: {
    walletId: number;
    amount: string;
    direction: "IN" | "OUT";
    reason: string;
    clientRequestId: string;
    reconciliationId?: number | null;
    supersedePending?: boolean;
  },
  actor: Actor,
): Promise<{ transactionId: number; autoApproved: boolean; reconciliationClosed: boolean; balanceAfter?: string }> {
  const w = await lockWallet(tx, input.walletId);
  assertWalletBranch(Number(w.branchId), actor);
  if (!w.isActive) {
    throw new TRPCError({ code: "CONFLICT", message: "المحفظة معطّلة ولا تقبل تعديلات جديدة" });
  }
  const amount = money(input.amount);
  if (amount.lte(0)) throw new TRPCError({ code: "BAD_REQUEST", message: "المبلغ يجب أن يكون أكبر من صفر" });
  const reason = input.reason.trim();
  if (!reason) throw new TRPCError({ code: "BAD_REQUEST", message: "سبب التعديل مطلوب" });

  // إعادة إرسال بنفس مفتاح الطلب (idempotent replay)
  const [replay] = await tx
    .select({
      id: digitalWalletTransactions.id,
      status: digitalWalletTransactions.status,
      balanceAfter: digitalWalletTransactions.balanceAfter,
      notes: digitalWalletTransactions.notes,
    })
    .from(digitalWalletTransactions)
    .where(
      and(
        eq(digitalWalletTransactions.walletId, input.walletId),
        eq(digitalWalletTransactions.type, "ADJUSTMENT"),
        eq(digitalWalletTransactions.clientRequestId, input.clientRequestId),
      ),
    )
    .limit(1);
  if (replay) {
    return {
      transactionId: Number(replay.id),
      autoApproved: replay.status === "ACTIVE",
      reconciliationClosed: /\[RECONCILIATION:\d+\]/.test(replay.notes ?? ""),
      balanceAfter: replay.balanceAfter,
    };
  }

  // حارس منع تكرار طلب تعديل رصيد معلّق على نفس المحفظة — مع الاستبدال الذري للطلبات القديمة عند معالجة مطابقة أحدث أو طلب صريح
  const existingPendingRows = await tx
    .select({
      id: digitalWalletTransactions.id,
      notes: digitalWalletTransactions.notes,
    })
    .from(digitalWalletTransactions)
    .where(
      and(
        eq(digitalWalletTransactions.walletId, input.walletId),
        eq(digitalWalletTransactions.type, "ADJUSTMENT"),
        eq(digitalWalletTransactions.status, "PENDING_APPROVAL"),
      ),
    )
    .orderBy(asc(digitalWalletTransactions.id))
    .for("update");
  if (existingPendingRows.length > 0) {
    const shouldSupersede =
      input.supersedePending === true ||
      (input.reconciliationId != null && input.supersedePending !== false);
    if (!shouldSupersede) {
      const idsLabel = existingPendingRows.map((r) => `#${r.id}`).join("، ");
      const firstId = existingPendingRows[0].id;
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر إنشاء طلب تعديل رصيد مكرر",
          why: `يوجد بالفعل طلب تعديل رصيد معلّق (${idsLabel}) على هذه المحفظة`,
          doThis: `احسم الطلب المعلّق #${firstId} (اعتماداً أو رفضاً أو سحباً) قبل فتح طلب تعديل جديد`,
        }),
      });
    }
    const supersededAt = new Date();
    for (const stale of existingPendingRows) {
      const updatedNotes = [stale.notes?.trim(), `[استُبدل بتصحيح أحدث: ${reason}]`]
        .filter(Boolean)
        .join(" — ");
      await tx
        .update(digitalWalletTransactions)
        .set({
          status: "REVERSED",
          approvedBy: actor.userId,
          approvedAt: supersededAt,
          notes: updatedNotes,
        })
        .where(
          and(
            eq(digitalWalletTransactions.id, stale.id),
            eq(digitalWalletTransactions.status, "PENDING_APPROVAL"),
          ),
        );
      await auditLog(tx, actor, "digitalCards.wallet.adjustSuperseded", input.walletId, {
        supersededTransactionId: Number(stale.id),
        reconciliationId: input.reconciliationId ?? null,
        reason,
      });
    }
  }

  const res = await tx.insert(digitalWalletTransactions).values({
    walletId: input.walletId,
    branchId: Number(w.branchId),
    type: "ADJUSTMENT",
    direction: input.direction,
    amount: toDbMoney(amount),
    // الرصيد **لم يتغيّر بعد**: نُثبّت الرصيد الحاليّ كمرجع، ويُعاد حسابه عند الاعتماد تحت القفل.
    balanceAfter: w.currentBalance,
    transactionNumber: `DWA-${input.walletId}-${input.clientRequestId.slice(0, 12)}`,
    clientRequestId: input.clientRequestId,
    status: "PENDING_APPROVAL",
    createdBy: actor.userId,
    notes: reason,
  });
  const transactionId = extractInsertId(res);

  await auditLog(tx, actor, "digitalCards.wallet.adjustRequested", input.walletId, {
    amount: toDbMoney(amount),
    direction: input.direction,
    reconciliationId: input.reconciliationId ?? null,
  });
  const resolvedActor = await resolveApprovalActor(tx, actor);
  if (resolvedActor.isOwner) {
    const approved = await approveAdjustment(
      tx,
      { transactionId, reconciliationId: input.reconciliationId ?? null },
      resolvedActor,
    );
    return {
      transactionId,
      autoApproved: true,
      reconciliationClosed: approved.reconciliationClosed,
      balanceAfter: approved.balanceAfter,
    };
  }
  return { transactionId, autoApproved: false, reconciliationClosed: false };
}

export async function approveAdjustment(
  tx: Tx,
  input: { transactionId: number; reconciliationId?: number | null },
  actor: Actor,
): Promise<{ transactionId: number; balanceAfter: string; reconciliationClosed: boolean }> {
  // Canonical parent-first lock order: digitalWallets -> digitalWalletTransactions -> digitalWalletReconciliations
  const [previewPending] = await tx
    .select({ walletId: digitalWalletTransactions.walletId })
    .from(digitalWalletTransactions)
    .where(eq(digitalWalletTransactions.id, input.transactionId))
    .limit(1);
  if (!previewPending) throw new TRPCError({ code: "NOT_FOUND", message: "طلب التعديل غير موجود" });
  const walletId = Number(previewPending.walletId);
  const w = await lockWallet(tx, walletId);
  const [pending] = await tx
    .select()
    .from(digitalWalletTransactions)
    .where(eq(digitalWalletTransactions.id, input.transactionId))
    .for("update");
  if (!pending) throw new TRPCError({ code: "NOT_FOUND", message: "طلب التعديل غير موجود" });
  if (pending.type !== "ADJUSTMENT") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر معالجة الحركة من مسار تعديل المحفظة",
        why: "هذه الحركة تمثّل إيداعاً معلّقاً وليست طلب تعديل رصيد",
        doThis: "عالجها عبر اعتماد أو رفض سند الصرف المرتبط بها في شاشة الخزينة",
      }),
    });
  }
  if (pending.status !== "PENDING_APPROVAL") {
    throw new TRPCError({ code: "CONFLICT", message: "الطلب عولِج مسبقاً" });
  }
  const resolvedActor = await resolveApprovalActor(tx, actor);
  // فصل المهام: المُعتمِد ≠ الطالب. مالك النظام وحده مستثنى بصفته المرجع النهائي.
  if (Number(pending.createdBy) === actor.userId && !resolvedActor.isOwner) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "لا يعتمد التعديل من طلبه — يلزم مديرٌ آخر",
    });
  }

  assertWalletBranch(Number(w.branchId), actor);
  const delta = signedAmount(pending.type, pending.direction, pending.amount);
  const next = money(w.currentBalance).plus(delta);
  if (next.lt(0)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الاعتماد يجعل الرصيد سالباً — راجِع المبلغ" });
  }
  if (pending.direction === "OUT" && next.lt(money(w.reservedBalance))) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الاعتماد ينزل بالرصيد تحت المحجوز" });
  }

  await tx
    .update(digitalWalletTransactions)
    .set({ status: "ACTIVE", approvedBy: actor.userId, approvedAt: new Date(), balanceAfter: toDbMoney(next) })
    .where(and(eq(digitalWalletTransactions.id, input.transactionId), eq(digitalWalletTransactions.status, "PENDING_APPROVAL")));

  await tx.update(digitalWallets).set({ currentBalance: toDbMoney(next) }).where(eq(digitalWallets.id, walletId));

  const adjustmentAmount = money(pending.amount);
  const adjustmentSourceComponents = pending.direction === "IN"
    ? {
        roleDebits: { DIGITAL_WALLET: adjustmentAmount },
        roleCredits: { OTHER_REVENUE: adjustmentAmount },
      }
    : {
        roleDebits: { LOSSES: adjustmentAmount },
        roleCredits: { DIGITAL_WALLET: adjustmentAmount },
      };
  await postEntry(tx, {
    entryType: "DIGITAL_WALLET_ADJUSTMENT",
    branchId: Number(w.branchId),
    digitalWalletId: walletId,
    amount: adjustmentAmount,
    revenue: money(0),
    cost: money(0),
    profit: money(0),
    dedupeKey: `DIGITAL:WADJ:${input.transactionId}`,
    notes: `تعديل رصيد محفظة (${pending.direction}) — ${pending.notes ?? ""}`.trim(),
    createdBy: actor.userId,
    postingSourceComponents: adjustmentSourceComponents,
    postingIntent: pending.direction === "IN"
      ? createPostingIntent(
        "DIGITAL_WALLET_ADJUSTMENT_GAIN",
        "DIGITAL_WALLET_ADJUSTMENT",
        [
          debitLine("DIGITAL_WALLET", adjustmentAmount),
          creditLine("OTHER_REVENUE", adjustmentAmount),
        ],
        adjustmentSourceComponents,
      )
      : createPostingIntent(
        "DIGITAL_WALLET_ADJUSTMENT_LOSS",
        "DIGITAL_WALLET_ADJUSTMENT",
        [
          debitLine("LOSSES", adjustmentAmount),
          creditLine("DIGITAL_WALLET", adjustmentAmount),
        ],
        adjustmentSourceComponents,
      ),
  });

  // إغلاق تلقائي ذري لسطر المطابقة المفتوحة إذا رُبط صراحةً أو أصبح الرصيد الجديد يطابق الرصيد الفعلي على الجهاز
  let reconciliationClosed = false;
  if (input.reconciliationId != null) {
    await resolveVariance(
      tx,
      { reconciliationId: input.reconciliationId, adjustmentTransactionId: input.transactionId },
      resolvedActor,
    );
    reconciliationClosed = true;
  } else {
    const [openRec] = await tx
      .select()
      .from(digitalWalletReconciliations)
      .where(
        and(
          eq(digitalWalletReconciliations.walletId, walletId),
          eq(digitalWalletReconciliations.status, "VARIANCE_OPEN"),
        ),
      )
      .for("update")
      .limit(1);
    if (openRec && !/\[ADJUSTMENT:\d+\]/.test(openRec.notes ?? "")) {
      const recVariance = money(openRec.variance);
      const recDir = recVariance.gt(0) ? "IN" : "OUT";
      const matchesVariance =
        !recVariance.isZero() &&
        pending.direction === recDir &&
        adjustmentAmount.eq(recVariance.abs());
      const matchesActual = next.eq(money(openRec.actualBalance));
      if (matchesVariance || matchesActual) {
        const adjustmentMarker = `[RECONCILIATION:${openRec.id}]`;
        const reconciliationMarker = `[ADJUSTMENT:${input.transactionId}]`;
        await tx
          .update(digitalWalletTransactions)
          .set({ notes: [pending.notes?.trim(), adjustmentMarker].filter(Boolean).join(" ") })
          .where(eq(digitalWalletTransactions.id, input.transactionId));
        await tx
          .update(digitalWalletReconciliations)
          .set({
            status: "RESOLVED",
            reviewedBy: actor.userId,
            reviewedAt: new Date(),
            notes: [openRec.notes?.trim(), reconciliationMarker].filter(Boolean).join(" "),
          })
          .where(eq(digitalWalletReconciliations.id, openRec.id));
        await auditLog(tx, actor, "digitalCards.wallet.varianceResolved", walletId, {
          reconciliationId: Number(openRec.id),
          adjustmentTransactionId: input.transactionId,
          autoClosedOnApprove: true,
        });
        reconciliationClosed = true;
      }
    }
  }

  if (reconciliationClosed) {
    await tx
      .update(digitalWalletTransactions)
      .set({
        status: "REVERSED",
        approvedBy: actor.userId,
        approvedAt: new Date(),
        notes: sql`CONCAT(COALESCE(TRIM(${digitalWalletTransactions.notes}), ''), ' — [أُلغي لإغلاق المطابقة بتصحيح معتمد #' , ${input.transactionId}, ']')`,
      })
      .where(
        and(
          eq(digitalWalletTransactions.walletId, walletId),
          eq(digitalWalletTransactions.type, "ADJUSTMENT"),
          eq(digitalWalletTransactions.status, "PENDING_APPROVAL"),
          ne(digitalWalletTransactions.id, input.transactionId),
        ),
      );
  }

  await auditLog(tx, actor, "digitalCards.wallet.adjustApproved", walletId, {
    transactionId: input.transactionId,
    balanceAfter: toDbMoney(next),
    reconciliationClosed,
  });
  return { transactionId: input.transactionId, balanceAfter: toDbMoney(next), reconciliationClosed };
}

export async function rejectAdjustment(
  tx: Tx,
  input: { transactionId: number; reason?: string | null },
  actor: Actor,
): Promise<void> {
  const [pending] = await tx
    .select()
    .from(digitalWalletTransactions)
    .where(eq(digitalWalletTransactions.id, input.transactionId))
    .for("update");
  if (!pending) throw new TRPCError({ code: "NOT_FOUND", message: "طلب التعديل غير موجود" });
  if (pending.type !== "ADJUSTMENT") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر معالجة الحركة من مسار تعديل المحفظة",
        why: "هذه الحركة تمثّل إيداعاً معلّقاً وليست طلب تعديل رصيد",
        doThis: "عالجها عبر اعتماد أو رفض سند الصرف المرتبط بها في شاشة الخزينة",
      }),
    });
  }
  assertWalletBranch(Number(pending.branchId), actor);
  if (pending.status !== "PENDING_APPROVAL") {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر رفض طلب تعديل الرصيد",
        why: "الطلب عولِج مسبقاً ولم يعد في حالة انتظار الاعتماد",
        doThis: "حدّث قائمة الطلبات المعلّقة للاطلاع على الحالة الحالية",
      }),
    });
  }
  const cleanReason = input.reason?.trim() || null;
  const updatedNotes = cleanReason
    ? [pending.notes?.trim(), `[مرفوض: ${cleanReason}]`].filter(Boolean).join(" — ")
    : pending.notes;
  await tx
    .update(digitalWalletTransactions)
    .set({
      status: "REVERSED",
      approvedBy: actor.userId,
      approvedAt: new Date(),
      notes: updatedNotes,
    })
    .where(and(eq(digitalWalletTransactions.id, input.transactionId), eq(digitalWalletTransactions.status, "PENDING_APPROVAL")));
  await auditLog(tx, actor, "digitalCards.wallet.adjustRejected", Number(pending.walletId), {
    transactionId: input.transactionId,
    reason: cleanReason,
  });
}

/** سحب طلب التعديل المعلق من قِبل مُنشئه نفسه (أو مالك النظام) لتحرير القفل وإنشاء طلب صحيح. */
export async function withdrawAdjustment(
  tx: Tx,
  input: { transactionId: number; reason?: string | null },
  actor: Actor,
): Promise<void> {
  // Canonical lock order matching approveVoucherTx: receipts -> digitalWallets -> digitalWalletTransactions
  const [previewPending] = await tx
    .select({
      walletId: digitalWalletTransactions.walletId,
      type: digitalWalletTransactions.type,
      receiptId: digitalWalletTransactions.receiptId,
    })
    .from(digitalWalletTransactions)
    .where(eq(digitalWalletTransactions.id, input.transactionId))
    .limit(1);
  if (!previewPending) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "طلب التعديل غير موجود",
        why: `تعذّر العثور على طلب تعديل الرصيد #${input.transactionId}`,
        doThis: "حدّث شاشة المراجعة وتحقق من رقم الطلب المعلّق",
      }),
    });
  }
  let prelockedReceipt: {
    id: number;
    status: string;
    approvalStatus: string;
    internalNote: string | null;
  } | null = null;
  if (previewPending.type === "DEPOSIT" && previewPending.receiptId != null) {
    const [r] = await tx
      .select({
        id: receipts.id,
        status: receipts.status,
        approvalStatus: receipts.approvalStatus,
        internalNote: receipts.internalNote,
      })
      .from(receipts)
      .where(eq(receipts.id, Number(previewPending.receiptId)))
      .for("update")
      .limit(1);
    prelockedReceipt = r ?? null;
  }
  await lockWallet(tx, Number(previewPending.walletId));
  const [pending] = await tx
    .select()
    .from(digitalWalletTransactions)
    .where(eq(digitalWalletTransactions.id, input.transactionId))
    .for("update");
  if (!pending) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "طلب التعديل غير موجود",
        why: `تعذّر العثور على طلب تعديل الرصيد #${input.transactionId}`,
        doThis: "حدّث شاشة المراجعة وتحقق من رقم الطلب المعلّق",
      }),
    });
  }
  if (pending.type !== "ADJUSTMENT" && pending.type !== "DEPOSIT") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر سحب الحركة",
        why: "سحب الطلبات المعلّقة محصور بطلبات تعديل الرصيد وطلبات إيداع المحفظة المعلّقة",
        doThis: "راجع كشف المحفظة للتحقق من نوع الحركة",
      }),
    });
  }
  assertWalletBranch(Number(pending.branchId), actor);
  if (pending.status !== "PENDING_APPROVAL") {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر سحب الطلب المعلّق",
        why: "الطلب عولِج مسبقاً ولم يعد في حالة انتظار الاعتماد",
        doThis: "حدّث قائمة الطلبات المعلّقة للاطلاع على حالتها الحالية",
      }),
    });
  }
  const resolvedActor = await resolveApprovalActor(tx, actor);
  const canWithdrawDeposit =
    pending.type === "DEPOSIT" &&
    (Number(pending.createdBy) === actor.userId ||
      resolvedActor.isOwner ||
      actor.role === "admin" ||
      actor.role === "manager");
  if (pending.type === "ADJUSTMENT" && Number(pending.createdBy) !== actor.userId && !resolvedActor.isOwner) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر سحب طلب التعديل",
        why: "سحب الطلب متاح لمنشئه نفسه أو لمالك النظام فقط",
        doThis: "استخدم «رفض الطلب» بصفتك مديراً مراجعاً مع توثيق سبب الرفض",
      }),
    });
  }
  if (pending.type === "DEPOSIT" && !canWithdrawDeposit) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر سحب طلب الإيداع المعلّق",
        why: "سحب طلب إيداع المحفظة المعلّق محصور بمنشئه أو مدير الفرع أو مالك النظام",
        doThis: "اطلب من منشئ الطلب أو مدير الفرع سحب الإيداع المعلّق",
      }),
    });
  }
  const cleanReason = input.reason?.trim() || "سحب الطلب من قِبل منشئه";
  const updatedNotes = [pending.notes?.trim(), `[مسحوب: ${cleanReason}]`].filter(Boolean).join(" — ");
  if (pending.type === "DEPOSIT" && pending.receiptId != null) {
    const linkedReceipt =
      prelockedReceipt && Number(prelockedReceipt.id) === Number(pending.receiptId)
        ? prelockedReceipt
        : (
            await tx
              .select({
                id: receipts.id,
                status: receipts.status,
                approvalStatus: receipts.approvalStatus,
                internalNote: receipts.internalNote,
              })
              .from(receipts)
              .where(eq(receipts.id, Number(pending.receiptId)))
              .for("update")
              .limit(1)
          )[0];
    if (linkedReceipt) {
      if (linkedReceipt.approvalStatus === "APPROVED" || linkedReceipt.status === "COMPLETED") {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر سحب طلب الإيداع المعلّق",
            why: "سند الصرف المرتبط بالإيداع قد اعتُمد وصُرف بالفعل",
            doThis: "حدّث كشف المحفظة أو عالج الحركة كعملية مكتملة",
          }),
        });
      }
      await tx
        .update(receipts)
        .set({
          status: "FAILED",
          approvalStatus: "REJECTED",
          internalNote: [linkedReceipt.internalNote?.trim(), `[سحب إيداع المحفظة: ${cleanReason}]`]
            .filter(Boolean)
            .join(" — ")
            .slice(0, 1000),
        })
        .where(eq(receipts.id, Number(linkedReceipt.id)));
    }
  }
  await tx
    .update(digitalWalletTransactions)
    .set({
      status: "REVERSED",
      approvedBy: actor.userId,
      approvedAt: new Date(),
      notes: updatedNotes,
    })
    .where(and(eq(digitalWalletTransactions.id, input.transactionId), eq(digitalWalletTransactions.status, "PENDING_APPROVAL")));
  await auditLog(
    tx,
    actor,
    pending.type === "DEPOSIT" ? "digitalCards.wallet.depositWithdrawn" : "digitalCards.wallet.adjustWithdrawn",
    Number(pending.walletId),
    {
      transactionId: input.transactionId,
      receiptId: pending.receiptId ?? null,
      reason: cleanReason,
    },
  );
}

export async function withdrawAdjustmentWithTx(
  input: { transactionId: number; reason?: string | null },
  actor: Actor,
): Promise<void> {
  return withTx((tx) => withdrawAdjustment(tx, input, actor));
}

export async function listPendingAdjustmentsWithDb(
  filters: { branchId?: number | null; walletId?: number } = {},
) {
  return listPendingAdjustments(requireServiceDb(), filters);
}

/** قائمة كل طلبات تصحيح الرصيد المعلقة عبر المحافظ — تُغذّي تبويب «عمليات تحتاج معالجة» وصندوق القرارات. */
export async function listPendingAdjustments(
  db: DB,
  filters: { branchId?: number | null; walletId?: number } = {},
) {
  const creator = alias(users, "digitalPendingAdjCreator");
  const conds = [
    eq(digitalWalletTransactions.type, "ADJUSTMENT"),
    eq(digitalWalletTransactions.status, "PENDING_APPROVAL"),
  ];
  if (filters.branchId != null) conds.push(eq(digitalWalletTransactions.branchId, filters.branchId));
  if (filters.walletId != null) conds.push(eq(digitalWalletTransactions.walletId, filters.walletId));

  return db
    .select({
      id: digitalWalletTransactions.id,
      transactionNumber: digitalWalletTransactions.transactionNumber,
      walletId: digitalWalletTransactions.walletId,
      walletName: digitalWallets.name,
      walletCode: digitalWallets.code,
      currentWalletBalance: digitalWallets.currentBalance,
      providerId: digitalWallets.providerId,
      providerName: suppliers.name,
      branchId: digitalWalletTransactions.branchId,
      branchName: branches.name,
      direction: digitalWalletTransactions.direction,
      amount: digitalWalletTransactions.amount,
      notes: digitalWalletTransactions.notes,
      createdBy: digitalWalletTransactions.createdBy,
      createdByName: creator.name,
      createdByUsername: creator.username,
      createdAt: digitalWalletTransactions.createdAt,
    })
    .from(digitalWalletTransactions)
    .innerJoin(digitalWallets, eq(digitalWalletTransactions.walletId, digitalWallets.id))
    .innerJoin(digitalProviders, eq(digitalWallets.providerId, digitalProviders.id))
    .innerJoin(suppliers, eq(digitalProviders.supplierId, suppliers.id))
    .innerJoin(branches, eq(digitalWalletTransactions.branchId, branches.id))
    .leftJoin(creator, eq(digitalWalletTransactions.createdBy, creator.id))
    .where(and(...conds))
    .orderBy(desc(digitalWalletTransactions.id))
    .limit(200);
}

/* ────────── كشف الحساب ────────── */

export async function statement(
  db: DB,
  input: { walletId: number; from?: string; to?: string; limit?: number },
) {
  const creator = alias(users, "digitalWalletCreator");
  const approver = alias(users, "digitalWalletApprover");
  const conds = [eq(digitalWalletTransactions.walletId, input.walletId)];
  if (input.from) {
    const fromBaghdadStartUtc = new Date(
      new Date(`${input.from}T00:00:00.000Z`).getTime() - 3 * 60 * 60 * 1000,
    );
    conds.push(gte(digitalWalletTransactions.createdAt, fromBaghdadStartUtc));
  }
  if (input.to) {
    const toBaghdadEndExclusiveUtc = new Date(
      new Date(`${input.to}T00:00:00.000Z`).getTime() + 21 * 60 * 60 * 1000,
    );
    conds.push(lt(digitalWalletTransactions.createdAt, toBaghdadEndExclusiveUtc));
  }

  const rows = await db
    .select({
      id: digitalWalletTransactions.id,
      transactionNumber: digitalWalletTransactions.transactionNumber,
      type: digitalWalletTransactions.type,
      direction: digitalWalletTransactions.direction,
      amount: digitalWalletTransactions.amount,
      balanceAfter: digitalWalletTransactions.balanceAfter,
      status: digitalWalletTransactions.status,
      invoiceId: digitalWalletTransactions.invoiceId,
      receiptId: digitalWalletTransactions.receiptId,
      notes: digitalWalletTransactions.notes,
      createdAt: digitalWalletTransactions.createdAt,
      createdBy: digitalWalletTransactions.createdBy,
      createdByName: creator.name,
      createdByUsername: creator.username,
      approvedBy: digitalWalletTransactions.approvedBy,
      approvedByName: approver.name,
      approvedByUsername: approver.username,
      approvedAt: digitalWalletTransactions.approvedAt,
    })
    .from(digitalWalletTransactions)
    .leftJoin(creator, eq(digitalWalletTransactions.createdBy, creator.id))
    .leftJoin(approver, eq(digitalWalletTransactions.approvedBy, approver.id))
    .where(and(...conds))
    .orderBy(desc(digitalWalletTransactions.id))
    .limit(Math.min(input.limit ?? 200, 500));

  if (!input.from && !input.to) {
    const seenIds = rows.map((r) => Number(r.id));
    const olderPending = await db
      .select({
        id: digitalWalletTransactions.id,
        transactionNumber: digitalWalletTransactions.transactionNumber,
        type: digitalWalletTransactions.type,
        direction: digitalWalletTransactions.direction,
        amount: digitalWalletTransactions.amount,
        balanceAfter: digitalWalletTransactions.balanceAfter,
        status: digitalWalletTransactions.status,
        invoiceId: digitalWalletTransactions.invoiceId,
        receiptId: digitalWalletTransactions.receiptId,
        notes: digitalWalletTransactions.notes,
        createdAt: digitalWalletTransactions.createdAt,
        createdBy: digitalWalletTransactions.createdBy,
        createdByName: creator.name,
        createdByUsername: creator.username,
        approvedBy: digitalWalletTransactions.approvedBy,
        approvedByName: approver.name,
        approvedByUsername: approver.username,
        approvedAt: digitalWalletTransactions.approvedAt,
      })
      .from(digitalWalletTransactions)
      .leftJoin(creator, eq(digitalWalletTransactions.createdBy, creator.id))
      .leftJoin(approver, eq(digitalWalletTransactions.approvedBy, approver.id))
      .where(
        and(
          eq(digitalWalletTransactions.walletId, input.walletId),
          eq(digitalWalletTransactions.status, "PENDING_APPROVAL"),
          ...(seenIds.length ? [notInArray(digitalWalletTransactions.id, seenIds)] : []),
        ),
      )
      .orderBy(desc(digitalWalletTransactions.id));
    if (olderPending.length > 0) {
      return [...olderPending, ...rows];
    }
  }

  return rows;
}

/**
 * معيار خروج ش٩: الرصيد المخزَّن = مجموع الحركات **الفعّالة** بإشاراتها.
 * طلبات التعديل المعلّقة والمرفوضة لا تدخل الحساب (لم تمسّ الرصيد أصلاً).
 */
export async function reproduceBalance(db: DB, walletId: number): Promise<string> {
  const rows = await db
    .select({
      type: digitalWalletTransactions.type,
      direction: digitalWalletTransactions.direction,
      amount: digitalWalletTransactions.amount,
    })
    .from(digitalWalletTransactions)
    .where(and(eq(digitalWalletTransactions.walletId, walletId), eq(digitalWalletTransactions.status, "ACTIVE")))
    .orderBy(asc(digitalWalletTransactions.id));
  return toDbMoney(sumMoney(rows.map((r) => signedAmount(r.type, r.direction, r.amount))));
}

export async function assertBalanceReproducible(db: DB, walletId: number): Promise<boolean> {
  const [w] = await db
    .select({ currentBalance: digitalWallets.currentBalance })
    .from(digitalWallets)
    .where(eq(digitalWallets.id, walletId))
    .limit(1);
  if (!w) return false;
  return money(await reproduceBalance(db, walletId)).eq(money(w.currentBalance));
}

/* ────────── المطابقة اليومية (§٥.١١) ────────── */

/**
 * تسجيل الرصيد الفعليّ الظاهر على جهاز المزوّد ومقارنته بالمتوقَّع.
 * **لا تُعدّل الرصيد إطلاقاً** — معالجة الفرق تكون بطلب `ADJUSTMENT` مستقلّ باعتمادٍ ثانٍ.
 */
export async function reconcile(
  tx: Tx,
  input: { walletId: number; businessDate: string; actualBalance: string; notes?: string | null },
  actor: Actor,
): Promise<{ reconciliationId: number; expectedBalance: string; variance: string; status: string }> {
  const w = await lockWallet(tx, input.walletId);
  assertWalletBranch(Number(w.branchId), actor);
  const expected = money(w.currentBalance);
  const actual = money(input.actualBalance);
  if (actual.lt(0)) throw new TRPCError({ code: "BAD_REQUEST", message: "الرصيد الفعليّ لا يكون سالباً" });
  const variance = actual.minus(expected); // موقَّع: سالب = عجز، موجب = زيادة.
  const status = variance.isZero() ? "MATCHED" : "VARIANCE_OPEN";

  // يُسمح بأكثر من مطابقة في اليوم الواحد (تبديل الشفتات أو إعادة العدّ) بشرط عدم بقاء فرق مفتوح غير معالج.
  const [openVariance] = await tx
    .select({
      id: digitalWalletReconciliations.id,
      businessDate: digitalWalletReconciliations.businessDate,
    })
    .from(digitalWalletReconciliations)
    .where(
      and(
        eq(digitalWalletReconciliations.walletId, input.walletId),
        eq(digitalWalletReconciliations.status, "VARIANCE_OPEN"),
      ),
    )
    .for("update")
    .limit(1);
  if (openVariance) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر تسجيل مطابقة جديدة للمحفظة",
        why: `يوجد فرق مطابقة مفتوح (#${openVariance.id} بتاريخ ${openVariance.businessDate}) على هذه المحفظة`,
        doThis: "عالج فرق المطابقة المفتوح أو ألغه لإعادة العدّ من تبويب «عمليات تحتاج معالجة» قبل تسجيل مطابقة جديدة",
      }),
    });
  }

  const res = await tx.insert(digitalWalletReconciliations).values({
    walletId: input.walletId,
    branchId: Number(w.branchId),
    businessDate: input.businessDate,
    expectedBalance: toDbMoney(expected),
    actualBalance: toDbMoney(actual),
    variance: toDbMoney(variance),
    status: status as "MATCHED" | "VARIANCE_OPEN",
    countedBy: actor.userId,
    notes: input.notes ?? null,
  });
  const reconciliationId = extractInsertId(res);

  await auditLog(tx, actor, "digitalCards.wallet.reconciled", input.walletId, {
    businessDate: input.businessDate,
    variance: toDbMoney(variance),
    status,
  });

  return { reconciliationId, expectedBalance: toDbMoney(expected), variance: toDbMoney(variance), status };
}

export async function listReconciliations(db: DB, filters: { walletId?: number; branchId?: number | null; status?: string }) {
  const counter = alias(users, "digitalReconciliationCounter");
  const reviewer = alias(users, "digitalReconciliationReviewer");
  const conds = [];
  if (filters.walletId != null) conds.push(eq(digitalWalletReconciliations.walletId, filters.walletId));
  if (filters.branchId != null) conds.push(eq(digitalWalletReconciliations.branchId, filters.branchId));
  if (filters.status) {
    conds.push(eq(digitalWalletReconciliations.status, filters.status as "MATCHED" | "VARIANCE_OPEN" | "RESOLVED"));
  }
  return db
    .select({
      id: digitalWalletReconciliations.id,
      walletId: digitalWalletReconciliations.walletId,
      walletName: digitalWallets.name,
      branchName: branches.name,
      businessDate: digitalWalletReconciliations.businessDate,
      expectedBalance: digitalWalletReconciliations.expectedBalance,
      actualBalance: digitalWalletReconciliations.actualBalance,
      variance: digitalWalletReconciliations.variance,
      status: digitalWalletReconciliations.status,
      notes: digitalWalletReconciliations.notes,
      countedBy: digitalWalletReconciliations.countedBy,
      countedByName: counter.name,
      countedByUsername: counter.username,
      reviewedBy: digitalWalletReconciliations.reviewedBy,
      reviewedByName: reviewer.name,
      reviewedByUsername: reviewer.username,
      reviewedAt: digitalWalletReconciliations.reviewedAt,
      createdAt: digitalWalletReconciliations.createdAt,
    })
    .from(digitalWalletReconciliations)
    .innerJoin(digitalWallets, eq(digitalWalletReconciliations.walletId, digitalWallets.id))
    .innerJoin(branches, eq(digitalWalletReconciliations.branchId, branches.id))
    .leftJoin(counter, eq(digitalWalletReconciliations.countedBy, counter.id))
    .leftJoin(reviewer, eq(digitalWalletReconciliations.reviewedBy, reviewer.id))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(digitalWalletReconciliations.businessDate), desc(digitalWalletReconciliations.id))
    .limit(200);
}

/** يربط فرقاً مُعالَجاً بتعديلٍ معتمَد ويقفل المطابقة. */
export async function resolveVariance(
  tx: Tx,
  input: { reconciliationId: number; adjustmentTransactionId: number },
  actor: Actor,
): Promise<void> {
  // Canonical parent-first lock order: digitalWallets -> digitalWalletReconciliations
  const [previewRec] = await tx
    .select({ walletId: digitalWalletReconciliations.walletId })
    .from(digitalWalletReconciliations)
    .where(eq(digitalWalletReconciliations.id, input.reconciliationId))
    .limit(1);
  if (!previewRec) throw new TRPCError({ code: "NOT_FOUND", message: "المطابقة غير موجودة" });
  await lockWallet(tx, Number(previewRec.walletId));
  const [rec] = await tx
    .select()
    .from(digitalWalletReconciliations)
    .where(eq(digitalWalletReconciliations.id, input.reconciliationId))
    .for("update");
  if (!rec) throw new TRPCError({ code: "NOT_FOUND", message: "المطابقة غير موجودة" });
  assertWalletBranch(Number(rec.branchId), actor);
  if (
    rec.status === "RESOLVED" &&
    (rec.notes ?? "").includes(`[ADJUSTMENT:${input.adjustmentTransactionId}]`)
  ) {
    return;
  }
  if (rec.status !== "VARIANCE_OPEN") {
    throw new TRPCError({ code: "CONFLICT", message: "لا فرق مفتوحاً في هذه المطابقة" });
  }
  const [adj] = await tx
    .select({
      id: digitalWalletTransactions.id,
      walletId: digitalWalletTransactions.walletId,
      status: digitalWalletTransactions.status,
      type: digitalWalletTransactions.type,
      amount: digitalWalletTransactions.amount,
      direction: digitalWalletTransactions.direction,
      notes: digitalWalletTransactions.notes,
      createdAt: digitalWalletTransactions.createdAt,
      approvedAt: digitalWalletTransactions.approvedAt,
    })
    .from(digitalWalletTransactions)
    .where(eq(digitalWalletTransactions.id, input.adjustmentTransactionId))
    .limit(1);
  if (!adj || adj.type !== "ADJUSTMENT" || adj.status !== "ACTIVE") {
    throw new TRPCError({ code: "BAD_REQUEST", message: "يلزم تعديلٌ معتمَد لمعالجة الفرق" });
  }
  if (Number(adj.walletId) !== Number(rec.walletId)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "التعديل يخصّ محفظةً أخرى" });
  }

  const [walletNow] = await tx
    .select({ currentBalance: digitalWallets.currentBalance })
    .from(digitalWallets)
    .where(eq(digitalWallets.id, Number(rec.walletId)))
    .limit(1);

  const variance = money(rec.variance);
  const expectedDirection = variance.gt(0) ? "IN" : "OUT";
  const matchesOriginalVariance =
    !variance.isZero() &&
    adj.direction === expectedDirection &&
    money(adj.amount).eq(variance.abs());
  const matchesCurrentActual =
    walletNow != null && money(walletNow.currentBalance).eq(money(rec.actualBalance));

  if (!matchesOriginalVariance && !matchesCurrentActual) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "التعديل لا يطابق فرق المطابقة في المبلغ أو الاتجاه",
    });
  }
  const usedMarker = /\[RECONCILIATION:\d+\]/;
  if (usedMarker.test(adj.notes ?? "")) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "استُخدم هذا التعديل سابقاً لإغلاق مطابقة أخرى",
    });
  }
  if (!adj.approvedAt) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "يجب أن يكون التعديل معتمداً لمعالجة هذه المطابقة",
    });
  }

  const adjustmentMarker = `[RECONCILIATION:${input.reconciliationId}]`;
  const reconciliationMarker = `[ADJUSTMENT:${input.adjustmentTransactionId}]`;
  await tx
    .update(digitalWalletTransactions)
    .set({ notes: [adj.notes?.trim(), adjustmentMarker].filter(Boolean).join(" ") })
    .where(eq(digitalWalletTransactions.id, input.adjustmentTransactionId));

  await tx
    .update(digitalWalletReconciliations)
    .set({
      status: "RESOLVED",
      reviewedBy: actor.userId,
      reviewedAt: new Date(),
      notes: [rec.notes?.trim(), reconciliationMarker].filter(Boolean).join(" "),
    })
    .where(eq(digitalWalletReconciliations.id, input.reconciliationId));
  await auditLog(tx, actor, "digitalCards.wallet.varianceResolved", Number(rec.walletId), {
    reconciliationId: input.reconciliationId,
    adjustmentTransactionId: input.adjustmentTransactionId,
  });
}

/** اعتماد طلب تصحيح مطابق وإغلاق فرق الرصيد في معاملة واحدة. */
export async function approveAndResolveVariance(
  tx: Tx,
  input: { reconciliationId: number; adjustmentTransactionId: number },
  actor: Actor,
): Promise<{ transactionId: number; balanceAfter: string }> {
  const approved = await approveAdjustment(
    tx,
    { transactionId: input.adjustmentTransactionId, reconciliationId: input.reconciliationId },
    actor,
  );
  return { transactionId: approved.transactionId, balanceAfter: approved.balanceAfter };
}

/**
 * إغلاق أو إلغاء مطابقة محفظة رقمية مفتوحة الفرق (`VARIANCE_OPEN`) ناتجة عن خطأ إدخال في الرصيد الفعلي
 * دون إجبار المستخدم على ترحيل قيود تعديل وهمية في الدفاتر.
 * - محكومة بمالك النظام أو مدير مستقل عن مُدخِل المطابقة (`countedBy`).
 * - عند `allowRecount = true` يُحذف الصف المفتوح بعد حفظ لقطة تدقيق كاملة لإتاحة إعادة المطابقة لليوم نفسه.
 * - عند `allowRecount = false` (الافتراضي) يُغلق الصف بحالة `RESOLVED` مع وسم `[DISMISSED: ...]`.
 */
export async function dismissVarianceWithTx(
  input: {
    reconciliationId: number;
    reason: string;
    allowRecount?: boolean;
    cancelPendingAdjustment?: boolean;
  },
  actor: Actor,
): Promise<{ reconciliationId: number; mode: "DISMISSED" | "VOIDED" }> {
  return withTx((tx) => dismissVariance(tx, input, actor));
}

export async function dismissVariance(
  tx: Tx,
  input: {
    reconciliationId: number;
    reason: string;
    allowRecount?: boolean;
    cancelPendingAdjustment?: boolean;
  },
  actor: Actor,
): Promise<{ reconciliationId: number; mode: "DISMISSED" | "VOIDED" }> {
  const reason = input.reason.trim();
  if (reason.length < 5 || reason.length > 300) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر إغلاق أو إلغاء فرق مطابقة المحفظة",
        why: "سبب الإجراء إلزامي ويجب أن يكون بين 5 و300 محرف",
        doThis: "اكتب سبباً واضحاً يوثّق خطأ الإدخال في المطابقة ثم أعد المحاولة",
      }),
    });
  }

  const [previewRec] = await tx
    .select({ walletId: digitalWalletReconciliations.walletId })
    .from(digitalWalletReconciliations)
    .where(eq(digitalWalletReconciliations.id, input.reconciliationId))
    .limit(1);
  if (previewRec) {
    await lockWallet(tx, Number(previewRec.walletId));
  }
  const [rec] = await tx
    .select()
    .from(digitalWalletReconciliations)
    .where(eq(digitalWalletReconciliations.id, input.reconciliationId))
    .for("update");
  if (!rec) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر إغلاق أو إلغاء فرق مطابقة المحفظة",
        why: `سجل المطابقة رقم ${input.reconciliationId} غير موجود`,
        doThis: "حدّث قائمة مطابقات المحفظة واختر مطابقة قائمة",
      }),
    });
  }
  assertWalletBranch(Number(rec.branchId), actor);
  if (rec.status !== "VARIANCE_OPEN") {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر إغلاق أو إلغاء فرق مطابقة المحفظة",
        why: "المطابقة ليست في حالة فرق مفتوح ولا يمكن إلغاؤها بعد الإغلاق",
        doThis: "حدّث شاشة المراجعة للتحقق من حالة المطابقة الحالية",
      }),
    });
  }
  if (/\[ADJUSTMENT:\d+\]/.test(rec.notes ?? "")) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر إغلاق أو إلغاء فرق مطابقة المحفظة",
        why: "هذه المطابقة مرتبطة بالفعل بحركة تعديل رصيد معتمدة",
        doThis: "راجع كشف المحفظة للتأكد من التعديل المرتبط بهذه المطابقة",
      }),
    });
  }

  const resolvedActor = await resolveApprovalActor(tx, actor);
  if (!resolvedActor.isOwner && Number(rec.countedBy) === actor.userId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر إغلاق أو إلغاء فرق مطابقة المحفظة",
        why: "أنت من سجّلت المطابقة بنفسك؛ يلزم اعتماد مالك النظام أو مدير مستقل لإغلاقها دون تعديل مالي",
        doThis: "اطلب من مالك النظام أو مدير آخر مستقل مراجعة وإغلاق هذه المطابقة",
      }),
    });
  }

  const pendingAdjRows = await tx
    .select({
      id: digitalWalletTransactions.id,
      notes: digitalWalletTransactions.notes,
    })
    .from(digitalWalletTransactions)
    .where(
      and(
        eq(digitalWalletTransactions.walletId, Number(rec.walletId)),
        eq(digitalWalletTransactions.type, "ADJUSTMENT"),
        eq(digitalWalletTransactions.status, "PENDING_APPROVAL"),
      ),
    )
    .orderBy(asc(digitalWalletTransactions.id))
    .for("update");
  if (pendingAdjRows.length > 0) {
    if (input.cancelPendingAdjustment) {
      const cancelledAt = new Date();
      for (const pendingAdj of pendingAdjRows) {
        await tx
          .update(digitalWalletTransactions)
          .set({
            status: "REVERSED",
            approvedBy: actor.userId,
            approvedAt: cancelledAt,
            notes: [pendingAdj.notes?.trim(), `[أُلغي لإعادة العدّ: ${reason}]`].filter(Boolean).join(" — "),
          })
          .where(eq(digitalWalletTransactions.id, pendingAdj.id));
        await auditLog(tx, actor, "digitalCards.wallet.adjustCancelledForRecount", Number(rec.walletId), {
          transactionId: Number(pendingAdj.id),
          reconciliationId: input.reconciliationId,
          reason,
        });
      }
    } else {
      const idsLabel = pendingAdjRows.map((r) => `#${r.id}`).join("، ");
      const firstId = pendingAdjRows[0].id;
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر إغلاق أو إلغاء فرق مطابقة المحفظة",
          why: `يوجد طلب تعديل رصيد معلّق (${idsLabel}) مرتبط بهذه المحفظة`,
          doThis: `ارفض أو اسحب طلب التعديل المعلّق #${firstId} أولاً (أو فعّل خيار إلغاء الطلب المعلّق مع إعادة العدّ) ثم أعد المحاولة`,
        }),
      });
    }
  }

  if (input.allowRecount) {
    await auditLog(tx, actor, "digitalCards.wallet.reconciliationVoided", Number(rec.walletId), {
      reconciliationId: input.reconciliationId,
      businessDate: rec.businessDate,
      expectedBalance: rec.expectedBalance,
      actualBalance: rec.actualBalance,
      variance: rec.variance,
      countedBy: rec.countedBy,
      notes: rec.notes,
      reason,
    });
    await tx
      .delete(digitalWalletReconciliations)
      .where(eq(digitalWalletReconciliations.id, input.reconciliationId));
    return { reconciliationId: input.reconciliationId, mode: "VOIDED" };
  }

  const marker = `[DISMISSED:${reason}]`;
  await tx
    .update(digitalWalletReconciliations)
    .set({
      status: "RESOLVED",
      reviewedBy: actor.userId,
      reviewedAt: new Date(),
      notes: [rec.notes?.trim(), marker].filter(Boolean).join(" "),
    })
    .where(eq(digitalWalletReconciliations.id, input.reconciliationId));

  await auditLog(tx, actor, "digitalCards.wallet.varianceDismissed", Number(rec.walletId), {
    reconciliationId: input.reconciliationId,
    businessDate: rec.businessDate,
    expectedBalance: rec.expectedBalance,
    actualBalance: rec.actualBalance,
    variance: rec.variance,
    reason,
  });
  return { reconciliationId: input.reconciliationId, mode: "DISMISSED" };
}

/** إلغاء مطابقة خاطئة مفتوحة الفرق وحذف صف اليوم بعد التوثيق التدقيقي لإتاحة إعادة العدّ. */
export async function voidReconciliation(
  tx: Tx,
  input: { reconciliationId: number; reason: string },
  actor: Actor,
): Promise<{ reconciliationId: number; mode: "VOIDED" }> {
  const res = await dismissVariance(tx, { ...input, allowRecount: true }, actor);
  return { reconciliationId: res.reconciliationId, mode: "VOIDED" };
}

/* ────────── تنبيه الرصيد المنخفض ────────── */

/** محافظ نزل متاحُها (الرصيد − المحجوز) تحت حدّ مزوّدها — شارةٌ تشغيلية للمدير. */
export async function lowBalanceWallets(db: DB, branchId: number | null) {
  const conds = [
    eq(digitalWallets.isActive, true),
    sql`${digitalProviders.lowBalanceThreshold} > 0`,
    lte(
      sql`${digitalWallets.currentBalance} - ${digitalWallets.reservedBalance}`,
      digitalProviders.lowBalanceThreshold,
    ),
  ];
  if (branchId != null) conds.push(eq(digitalWallets.branchId, branchId));

  return db
    .select({
      walletId: digitalWallets.id,
      walletName: digitalWallets.name,
      branchId: digitalWallets.branchId,
      branchName: branches.name,
      providerName: suppliers.name,
      currentBalance: digitalWallets.currentBalance,
      reservedBalance: digitalWallets.reservedBalance,
      threshold: digitalProviders.lowBalanceThreshold,
    })
    .from(digitalWallets)
    .innerJoin(digitalProviders, eq(digitalWallets.providerId, digitalProviders.id))
    .innerJoin(suppliers, eq(digitalProviders.supplierId, suppliers.id))
    .innerJoin(branches, eq(digitalWallets.branchId, branches.id))
    .where(and(...conds))
    .orderBy(asc(digitalWallets.id));
}
