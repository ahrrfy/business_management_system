import { createHash } from "node:crypto";
import Decimal from "decimal.js";
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { deriveCashInHandFromLedger } from "@shared/partyExposure";
import {
  accountingEntries,
  branches,
  deliveryConsignments,
  deliveryEvents,
  deliveryLedgerEntries,
  deliveryParties,
  users,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { logAuditTx } from "../auditService";
import { adjustDeliveryBalance, postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import { effectiveDeliveryLedgerEntrySql } from "./legacyLedger";
import { appendDeliveryEvent, appendDeliveryLedgerEntry } from "./lifecycle";
import { shortfallAssignedForConsignmentTx } from "./openParcelPredicates";
import {
  deliveryFeeAccrualIntent,
  deliveryFeeSettlementIntent,
  deliveryRemitIntent,
} from "./posting";
import type { DeliveryTxActor } from "./types";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";

interface ParcelOffsetAllocation {
  consignmentId: number;
  consignmentNumber?: string;
  amount: string;
  prevStatus: string;
  prevMoneyStatus: string;
  prevSettledAt: string | null;
}

interface ShopFeeAutoOffsetPayload {
  cycleKey: string;
  partyId: number;
  partyName?: string;
  consignmentNumber?: string;
  branchId: number;
  invoiceId: number | null;
  offsetAmount: string;
  totalFee: string;
  partyBalanceBefore?: string;
  partyBalanceAfter?: string;
  remitAccountingAmount: string;
  fromShortfall: string;
  fromPartyLedgerCash: string;
  parcelAllocations: ParcelOffsetAllocation[];
}

function buildCycleKey(
  consignmentId: number,
  dispatchedAt: Date | null | undefined,
  operationKey: string,
): string {
  return createHash("sha256")
    .update(
      `${consignmentId}:${dispatchedAt ? new Date(dispatchedAt).toISOString() : ""}:${operationKey}`,
    )
    .digest("hex")
    .slice(0, 20);
}

export async function findActiveShopFeeAutoOffsetTx(
  tx: Tx,
  consignmentId: number,
): Promise<ShopFeeAutoOffsetPayload | null> {
  const events = await tx
    .select({
      id: deliveryEvents.id,
      eventType: deliveryEvents.eventType,
      payload: deliveryEvents.payload,
    })
    .from(deliveryEvents)
    .where(
      and(
        eq(deliveryEvents.consignmentId, consignmentId),
        inArray(deliveryEvents.eventType, [
          "SHOP_FEE_AUTO_OFFSET",
          "SHOP_FEE_AUTO_OFFSET_REVERSED",
        ]),
      ),
    )
    .orderBy(asc(deliveryEvents.id))
    .for("share");

  const reversedCycles = new Set<string>();
  for (const ev of events) {
    if (ev.eventType === "SHOP_FEE_AUTO_OFFSET_REVERSED") {
      const p = ev.payload as { reversedCycleKey?: unknown } | null;
      if (typeof p?.reversedCycleKey === "string") {
        reversedCycles.add(p.reversedCycleKey);
      }
    }
  }

  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (ev.eventType !== "SHOP_FEE_AUTO_OFFSET") continue;
    const p = ev.payload as Partial<ShopFeeAutoOffsetPayload> | null;
    if (
      p &&
      typeof p.cycleKey === "string" &&
      !reversedCycles.has(p.cycleKey) &&
      typeof p.offsetAmount === "string" &&
      money(p.offsetAmount).gt(0)
    ) {
      return {
        cycleKey: p.cycleKey,
        partyId: Number(p.partyId),
        branchId: Number(p.branchId),
        invoiceId: p.invoiceId == null ? null : Number(p.invoiceId),
        offsetAmount: p.offsetAmount,
        totalFee: String(p.totalFee ?? p.offsetAmount),
        remitAccountingAmount: String(p.remitAccountingAmount ?? "0.00"),
        fromShortfall: String(p.fromShortfall ?? "0.00"),
        fromPartyLedgerCash: String(p.fromPartyLedgerCash ?? "0.00"),
        parcelAllocations: Array.isArray(p.parcelAllocations)
          ? p.parcelAllocations
          : [],
      };
    }
  }
  return null;
}

export async function activeShopFeeAutoOffsetAmountTx(
  tx: Tx,
  consignmentId: number,
): Promise<{ offsetAmount: Decimal; cycleKey: string | null }> {
  const active = await findActiveShopFeeAutoOffsetTx(tx, consignmentId);
  if (!active) return { offsetAmount: money(0), cycleKey: null };
  return {
    offsetAmount: round2(money(active.offsetAmount)),
    cycleKey: active.cycleKey,
  };
}

/**
 * أُوقف الاستقطاع المسبق عند الإسناد (`PF-13`): أجرة التوصيل لا تُستحق ولا تُخصم من عهدة
 * طرود أخرى قبل التسليم الفعلي (`DELIVERED`) حتى لا ينقلب النقد الفعلي بيد الجهة سالباً.
 * أُبقيت الدالة كـ no-op آمن للتوافق مع المستدعين، بينما تستمر `reverseAutoOffsetShopDeliveryFeeTx`
 * في عكس أي صفوف تاريخية سبق تطبيق المقاصة المسبقة عليها (والتي قيّدت بـ `Decimal.min(outstandingClaim, verifiedCustody)`).
 */
export async function autoOffsetShopDeliveryFeeOnDispatchTx(
  tx: Tx,
  input: {
    consignmentId: number;
    actor: DeliveryTxActor;
    operationKey: string;
  },
): Promise<{ offsetAmount: string; fullySettled: boolean } | null> {
  const existingActive = await findActiveShopFeeAutoOffsetTx(
    tx,
    input.consignmentId,
  );
  if (existingActive) {
    return {
      offsetAmount: existingActive.offsetAmount,
      fullySettled: true,
    };
  }
  return { offsetAmount: "0.00", fullySettled: false };
}

/**
 * عكس التسوية التلقائية لأجور «التوصيل على المكتبة» عند إلغاء الإسناد أو رجوع الطرد غير مُسلَّم،
 * بحيث تعود ذمة جهة التوصيل كما كانت بدقة صفر انحراف.
 */
export async function reverseAutoOffsetShopDeliveryFeeTx(
  tx: Tx,
  input: {
    consignmentId: number;
    actor: DeliveryTxActor;
    operationKey: string;
    reason?: string | null;
  },
): Promise<{ restoredAmount: string } | null> {
  const active = await findActiveShopFeeAutoOffsetTx(tx, input.consignmentId);
  if (!active) return null;

  const offsetAmount = round2(money(active.offsetAmount));
  if (offsetAmount.lte(0)) return null;

  const now = new Date();
  const revKey = createHash("sha256")
    .update(`${input.consignmentId}:${active.cycleKey}:${input.operationKey}`)
    .digest("hex")
    .slice(0, 20);

  await adjustDeliveryBalance(tx, active.partyId, offsetAmount);

  const fromShortfall = round2(money(active.fromShortfall));
  if (fromShortfall.gt(0)) {
    await appendDeliveryLedgerEntry(tx, {
      eventKey: `CN:${input.consignmentId}:SHOP_SF_REV:${revKey}`,
      partyId: active.partyId,
      branchId: active.branchId,
      entryType: "SHORTFALL_ASSIGNED",
      shortfallReason: "OTHER",
      amount: toDbMoney(fromShortfall),
      notes: `استرجاع عجز سابق بعد إلغاء إسناد ${input.consignmentId}${input.reason ? ` — ${input.reason}` : ""}`,
      actorUserId: input.actor.userId,
      occurredAt: now,
    });
  }

  const fromPartyLedgerCash = round2(money(active.fromPartyLedgerCash));
  if (fromPartyLedgerCash.gt(0)) {
    await appendDeliveryLedgerEntry(tx, {
      eventKey: `CN:${input.consignmentId}:SHOP_FLOAT_REV:${revKey}`,
      partyId: active.partyId,
      branchId: active.branchId,
      entryType: "COD_COLLECTED",
      amount: toDbMoney(fromPartyLedgerCash),
      notes: `استرجاع ذمة جهة التوصيل بعد إلغاء إسناد ${input.consignmentId}${input.reason ? ` — ${input.reason}` : ""}`,
      actorUserId: input.actor.userId,
      occurredAt: now,
    });
  }

  const revAffectedInvoiceIds = new Set<number>();
  if (active.invoiceId != null) {
    revAffectedInvoiceIds.add(Number(active.invoiceId));
  }
  for (const alloc of active.parcelAllocations) {
    const amt = round2(money(alloc.amount));
    if (amt.lte(0)) continue;
    const [targetCn] = await tx
      .select()
      .from(deliveryConsignments)
      .where(eq(deliveryConsignments.id, Number(alloc.consignmentId)))
      .for("update")
      .limit(1);
    if (targetCn) {
      if (targetCn.invoiceId != null) {
        revAffectedInvoiceIds.add(Number(targetCn.invoiceId));
      }
      const nextCollected = round2(
        Decimal.max(0, money(targetCn.collectedAmount ?? "0").minus(amt)),
      );
      await tx
        .update(deliveryConsignments)
        .set({
          collectedAmount: toDbMoney(nextCollected),
          status: (alloc.prevStatus || "DISPATCHED") as typeof targetCn.status,
          moneyStatus: (alloc.prevMoneyStatus ||
            "UNSETTLED") as typeof targetCn.moneyStatus,
          settledAt: alloc.prevSettledAt ? new Date(alloc.prevSettledAt) : null,
        })
        .where(eq(deliveryConsignments.id, Number(targetCn.id)));

      await appendDeliveryLedgerEntry(tx, {
        eventKey: `CN:${targetCn.id}:SHOP_PARCEL_REV:${input.consignmentId}:${revKey}`,
        partyId: active.partyId,
        consignmentId: Number(targetCn.id),
        branchId: active.branchId,
        entryType: "COD_COLLECTED",
        amount: toDbMoney(amt),
        notes: `استرجاع عهدة طرد بعد إلغاء مقاصة أجرة الإرسالية #${input.consignmentId}`,
        actorUserId: input.actor.userId,
        occurredAt: now,
      });
    }
  }

  await postEntry(tx, {
    entryType: "DELIVERY_FEE",
    postingIntent: deliveryFeeAccrualIntent(offsetAmount.neg()),
    dedupeKey: `DELIVERY_FEE_ACCRUAL_REV:SHOP:${input.consignmentId}:${revKey}`,
    branchId: active.branchId,
    invoiceId: active.invoiceId,
    deliveryPartyId: active.partyId,
    amount: offsetAmount.neg(),
    cost: offsetAmount.neg(),
    profit: offsetAmount,
    notes: `عكس استحقاق أجرة التوصيل على المكتبة للإرسالية #${input.consignmentId}`,
  });

  const remitAccountingAmount = round2(money(active.remitAccountingAmount));
  if (remitAccountingAmount.gt(0)) {
    await postEntry(tx, {
      entryType: "DELIVERY_REMIT",
      postingIntent: deliveryRemitIntent(
        remitAccountingAmount.neg(),
        "TREASURY",
      ),
      postingSourceComponents: {
        roleDebits: { DELIVERY_FLOAT: remitAccountingAmount },
        roleCredits: { TREASURY_CASH: remitAccountingAmount },
      },
      dedupeKey: `DELIVERY_REMIT_REV:SHOP_OFFSET:${input.consignmentId}:${revKey}`,
      branchId: active.branchId,
      invoiceId: active.invoiceId,
      deliveryPartyId: active.partyId,
      amount: remitAccountingAmount.neg(),
      notes: `إعادة ذمة جهة التوصيل بعد إلغاء الإرسالية #${input.consignmentId}`,
    });
    await postEntry(tx, {
      entryType: "DELIVERY_FEE",
      postingIntent: deliveryFeeSettlementIntent(
        remitAccountingAmount.neg(),
        "TREASURY",
      ),
      postingSourceComponents: {
        roleDebits: { TREASURY_CASH: remitAccountingAmount },
        roleCredits: { COURIER_PAYABLE: remitAccountingAmount },
      },
      dedupeKey: `DELIVERY_FEE_OFFSET_REV:SHOP:${input.consignmentId}:${revKey}`,
      branchId: active.branchId,
      invoiceId: active.invoiceId,
      deliveryPartyId: active.partyId,
      amount: remitAccountingAmount.neg(),
      notes: `عكس تسوية أجرة التوصيل على المكتبة للإرسالية #${input.consignmentId}`,
    });
  }

  await tx
    .update(deliveryConsignments)
    .set({ feeSettledAt: null })
    .where(eq(deliveryConsignments.id, input.consignmentId));

  await appendDeliveryEvent(tx, {
    eventKey: `CN:${input.consignmentId}:SHOP_AUTO_OFFSET_REV:${revKey}`,
    consignmentId: input.consignmentId,
    eventType: "SHOP_FEE_AUTO_OFFSET_REVERSED",
    actorUserId: input.actor.userId,
    payload: {
      reversedCycleKey: active.cycleKey,
      restoredAmount: toDbMoney(offsetAmount),
      reason: input.reason ?? null,
    },
  });

  const [revAuditUser] =
    input.actor.userId != null && input.actor.userId > 0
      ? await tx.select({ id: users.id }).from(users).where(eq(users.id, input.actor.userId)).limit(1)
      : [];
  const [revAuditBranch] =
    active.branchId > 0
      ? await tx.select({ id: branches.id }).from(branches).where(eq(branches.id, active.branchId)).limit(1)
      : [];
  await logAuditTx(
    tx,
    {
      userId: revAuditUser ? input.actor.userId : null,
      branchId: revAuditBranch ? active.branchId : null,
    },
    {
      action: "delivery.shop_fee_auto_offset_reversed",
      entityType: "deliveryConsignment",
      entityId: input.consignmentId,
      branchId: revAuditBranch ? active.branchId : undefined,
      newValue: {
        partyId: active.partyId,
        restoredAmount: toDbMoney(offsetAmount),
        reason: input.reason ?? null,
      },
    },
  );

  for (const affectedInvId of Array.from(revAffectedInvoiceIds)) {
    await syncInvoiceSadaqahInTx(tx, affectedInvId, input.actor.userId, {
      effectiveDate: now,
    });
  }

  return { restoredAmount: toDbMoney(offsetAmount) };
}
