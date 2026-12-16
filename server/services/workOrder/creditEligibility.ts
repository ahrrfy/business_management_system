import Decimal from "decimal.js";
import { inArray } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { isCreditSaleWithinCap } from "@shared/atomicPermissions";
import { customers } from "../../../drizzle/schema";
import { loadCurrentOperationalAuthorityTx } from "../authorization/currentOperationalAuthority";
import { getCustomerInTransitCodExposure } from "../delivery/inTransitCodExposure";
import { money, round2, toDbMoney } from "../money";

export type CustomerCreditPolicy = "NO_CUSTOMER" | "CASH_ONLY" | "CREDIT_ELIGIBLE";

export interface HandoverCreditEligibility {
  customerCreditPolicy: CustomerCreditPolicy;
  creditDirectAllowed: boolean;
  creditBlockReason: string | null;
}

export interface CreditEligibilityTarget {
  key: number;
  customerId: number | null;
  remainingDue: string | number;
  alreadyBookedAmount?: string | number | null;
}

/**
 * يحسب أهلية الترحيل المباشر لذمة العميل عند الاستلام بشكل آمن للخصوصية
 * (لا يُسرّب أرقام creditLimit أو currentBalance إلى الأدوار غير المرتفعة).
 */
export async function computeHandoverCreditEligibilities(
  db: any,
  targets: readonly CreditEligibilityTarget[],
  actor: { userId: number; role?: string; isOwner?: boolean },
): Promise<Map<number, HandoverCreditEligibility>> {
  const result = new Map<number, HandoverCreditEligibility>();
  if (targets.length === 0) return result;

  const customerIds = Array.from(
    new Set(
      targets
        .map((t) => (t.customerId != null ? Number(t.customerId) : 0))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  );

  const customerById = new Map<
    number,
    {
      creditLimit: string | null;
      currentBalance: string | null;
      isActive: boolean;
      deletedAt: Date | null;
    }
  >();

  if (customerIds.length > 0 && typeof db?.select === "function") {
    const rows = await db
      .select({
        id: customers.id,
        creditLimit: customers.creditLimit,
        currentBalance: customers.currentBalance,
        isActive: customers.isActive,
        deletedAt: customers.deletedAt,
      })
      .from(customers)
      .where(inArray(customers.id, customerIds));
    for (const row of rows) {
      customerById.set(Number(row.id), {
        creditLimit: row.creditLimit != null ? String(row.creditLimit) : null,
        currentBalance: row.currentBalance != null ? String(row.currentBalance) : null,
        isActive: row.isActive !== false,
        deletedAt: row.deletedAt ?? null,
      });
    }
  }

  const boundedPositiveCustomerIds = customerIds.filter((id) => {
    const c = customerById.get(id);
    return (
      c != null &&
      c.deletedAt == null &&
      c.isActive &&
      c.creditLimit != null &&
      money(c.creditLimit).gt(0) &&
      money(c.currentBalance ?? "0").gt(0)
    );
  });
  const inTransitMap =
    boundedPositiveCustomerIds.length > 0
      ? await getCustomerInTransitCodExposure(db, boundedPositiveCustomerIds)
      : new Map<number, { freshInTransitCod: string }>();

  let actorAuthority: Awaited<ReturnType<typeof loadCurrentOperationalAuthorityTx>> | null =
    null;
  try {
    actorAuthority = await loadCurrentOperationalAuthorityTx(db, actor.userId);
  } catch (err) {
    if (
      !(
        err instanceof TRPCError &&
        err.message.includes("حساب منفذ العملية غير موجود في سجل المستخدمين")
      )
    ) {
      actorAuthority = null;
    }
  }
  const actorIsOwner = Boolean(actor.isOwner || actorAuthority?.isOwner);
  const actorCaps = actorAuthority?.explicitCaps;

  for (const target of targets) {
    const cid = target.customerId != null ? Number(target.customerId) : null;
    const remD = round2(money(target.remainingDue ?? "0"));
    if (cid == null || cid <= 0) {
      result.set(target.key, {
        customerCreditPolicy: "NO_CUSTOMER",
        creditDirectAllowed: false,
        creditBlockReason:
          "الطلب غير مربوط بعميل مسجّل — حصّل كامل المبلغ أو اربط الطلب بعميل أولاً.",
      });
      continue;
    }
    const cust = customerById.get(cid);
    if (!cust || cust.deletedAt != null || !cust.isActive) {
      result.set(target.key, {
        customerCreditPolicy: "CASH_ONLY",
        creditDirectAllowed: false,
        creditBlockReason: "حساب العميل معطّل أو غير فعّال — لا يُسمح بالبيع الآجل.",
      });
      continue;
    }
    if (cust.creditLimit != null && money(cust.creditLimit).isZero()) {
      result.set(target.key, {
        customerCreditPolicy: "CASH_ONLY",
        creditDirectAllowed: false,
        creditBlockReason:
          "هذا العميل نقدي فقط — يلزم اعتماد المدير لترحيل المتبقي لذمته.",
      });
      continue;
    }

    if (remD.gt(0) && cust.creditLimit != null) {
      const limitD = money(cust.creditLimit);
      const rawBalD = money(cust.currentBalance ?? "0");
      const alreadyBookedD = Decimal.max(0, round2(money(target.alreadyBookedAmount ?? "0")));
      const netDeltaD = round2(remD.minus(alreadyBookedD));
      if (Decimal.max(0, round2(rawBalD.plus(netDeltaD))).gt(limitD)) {
        const freshCodD = money(inTransitMap.get(cid)?.freshInTransitCod ?? "0");
        const effectiveBalD = Decimal.max(0, round2(rawBalD.minus(freshCodD)));
        if (Decimal.max(0, round2(effectiveBalD.plus(netDeltaD))).gt(limitD)) {
          result.set(target.key, {
            customerCreditPolicy: "CREDIT_ELIGIBLE",
            creditDirectAllowed: false,
            creditBlockReason:
              "المتبقي يتجاوز السقف الائتماني المتاح للعميل — يلزم اعتماد المدير.",
          });
          continue;
        }
      }
    }

    if (
      remD.gt(0) &&
      !actorIsOwner &&
      actorCaps?.maxCreditSaleLimitIqd !== undefined &&
      !isCreditSaleWithinCap(toDbMoney(remD), actorCaps)
    ) {
      result.set(target.key, {
        customerCreditPolicy: "CREDIT_ELIGIBLE",
        creditDirectAllowed: false,
        creditBlockReason:
          "المتبقي يتجاوز سقف البيع الآجل المسموح لحسابك — يلزم اعتماد المدير.",
      });
      continue;
    }

    result.set(target.key, {
      customerCreditPolicy: "CREDIT_ELIGIBLE",
      creditDirectAllowed: true,
      creditBlockReason: null,
    });
  }

  return result;
}
