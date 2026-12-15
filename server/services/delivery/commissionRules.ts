/**
 * قواعد عمولة المندوب — CRUD + معاينة (Slice G، ٢٩/٨/٢٦).
 *
 * بلاغ المالك (٢٨/٨/٢٦): «محاسبياً لا تتم التسوية على المندوب والشركة يجب أن يكون كل شيء
 * مؤتمتاً تلقائياً». هذا الملف يُنجز **الطبقة القابلة للقراءة** — قواعدُ العمولة تُدخَل وتُقرَأ
 * ويُحسَب مبلغُها لأيّ إرسالية، لكن **بلا قيدٍ محاسبيّ تلقائيّ بعد**: القيدُ يمسّ ذمّةَ المندوب
 * وحسابَ مصروف العمولة، ويلزمه قرارُ المالك على النموذج (FLAT_PER_DELIVERY الافتراضيّ) قبل تفعيله.
 *
 * كلّ العمليّات محكومةٌ في `withTx` بمنطقٍ بسيط (لا فروع متزامنة). الفهرس `idx_courier_commission_party`
 * يخدم القراءة السريعة عند المعاينة والتسوية اللاحقة.
 */
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { courierCommissionRules } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { withTx } from "../tx";
import {
  computeCourierCommission,
  type CourierCommissionRuleInput,
  type CommissionQuote,
} from "@shared/courierCommission";

/** أعِد كلّ القواعد الفعّالة لجهةٍ (خاصّتها + العامّة الافتراضية). النشاط + النفاذ الزمني يُصفّى في الحساب. */
export async function listCommissionRulesForParty(
  tx: Pick<Tx, "select">,
  partyId: number,
  branchId?: number | null,
) {
  return tx
    .select()
    .from(courierCommissionRules)
    .where(
      and(
        or(eq(courierCommissionRules.partyId, partyId), isNull(courierCommissionRules.partyId)),
        branchId != null
          ? or(eq(courierCommissionRules.branchId, branchId), isNull(courierCommissionRules.branchId))
          : undefined,
      ),
    )
    .orderBy(
      sql`CASE WHEN ${courierCommissionRules.partyId} IS NOT NULL THEN 0 ELSE 1 END`,
      sql`CASE WHEN ${courierCommissionRules.branchId} IS NOT NULL THEN 0 ELSE 1 END`,
      desc(courierCommissionRules.effectiveFrom),
      desc(courierCommissionRules.id),
    );
}

export async function getCommissionRuleById(id: number) {
  return withTx(async (tx) => {
    const rows = await tx.select().from(courierCommissionRules).where(eq(courierCommissionRules.id, id)).limit(1);
    return rows[0] ?? null;
  });
}

/** كلّ القواعد (للإدارة العامّة). */
export async function listAllCommissionRules(tx: Tx) {
  return tx.select().from(courierCommissionRules);
}

export interface SaveCommissionRuleInput {
  id?: number | null;
  partyId?: number | null;
  ruleType: "FLAT_PER_DELIVERY" | "PERCENT_OF_FEE" | "PERCENT_OF_ORDER" | "HYBRID";
  flatAmount?: string | null;
  percentValue?: string | null;
  minGuarantee?: string | null;
  maxCap?: string | null;
  isActive?: boolean;
  branchId?: number | null;
  effectiveFrom?: Date | null;
  effectiveTo?: Date | null;
  notes?: string | null;
}

export async function saveCommissionRule(input: SaveCommissionRuleInput) {
  return withTx(async (tx) => {
    if (
      input.effectiveFrom != null &&
      input.effectiveTo != null &&
      input.effectiveTo.getTime() < input.effectiveFrom.getTime()
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "نطاق تاريخ سريان قاعدة العمولة غير صالح",
          why: "تاريخ نهاية السريان أقدم من تاريخ البداية",
          doThis: "اضبط تاريخ النهاية ليكون بعد تاريخ البداية أو اتركه مفتوحاً",
        }),
      });
    }
    const payload = {
      partyId: input.partyId ?? null,
      ruleType: input.ruleType,
      flatAmount: input.flatAmount ?? null,
      percentValue: input.percentValue ?? null,
      minGuarantee: input.minGuarantee ?? null,
      maxCap: input.maxCap ?? null,
      isActive: input.isActive ?? true,
      branchId: input.branchId ?? null,
      effectiveFrom: input.effectiveFrom ?? null,
      effectiveTo: input.effectiveTo ?? null,
      notes: input.notes ?? null,
    };
    if (payload.isActive) {
      const peerRules = await tx
        .select()
        .from(courierCommissionRules)
        .where(
          and(
            eq(courierCommissionRules.isActive, true),
            payload.partyId != null
              ? eq(courierCommissionRules.partyId, payload.partyId)
              : isNull(courierCommissionRules.partyId),
            payload.branchId != null
              ? eq(courierCommissionRules.branchId, payload.branchId)
              : isNull(courierCommissionRules.branchId),
            input.id != null ? ne(courierCommissionRules.id, input.id) : undefined,
          ),
        )
        .for("update");
      const newStart = payload.effectiveFrom ? payload.effectiveFrom.getTime() : -Infinity;
      const newEnd = payload.effectiveTo ? payload.effectiveTo.getTime() : Infinity;
      const overlapping = peerRules.find((r) => {
        const start = r.effectiveFrom ? new Date(r.effectiveFrom).getTime() : -Infinity;
        const end = r.effectiveTo ? new Date(r.effectiveTo).getTime() : Infinity;
        return newStart <= end && start <= newEnd;
      });
      if (overlapping) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تتداخل قاعدة عمولة المندوب مع قاعدة نشطة أخرى",
            why: `توجد قاعدة نشطة (#${overlapping.id}) لنفس الجهة والفرع ضمن نفس الفترة الزمنية`,
            doThis: "أغلق تاريخ سريان القاعدة السابقة أو عطّلها قبل تفعيل القاعدة الجديدة",
          }),
        });
      }
    }
    if (input.id != null) {
      await tx.update(courierCommissionRules).set(payload).where(eq(courierCommissionRules.id, input.id));
      return { id: input.id, updated: true };
    }
    const [row] = await tx.insert(courierCommissionRules).values(payload).$returningId();
    return { id: Number(row?.id), updated: false };
  });
}

export async function deleteCommissionRule(id: number) {
  return withTx(async (tx) => {
    await tx.delete(courierCommissionRules).where(eq(courierCommissionRules.id, id));
    return { deleted: true };
  });
}

/**
 * حَسِب عمولة إرساليةٍ افتراضيّة (معاينة) — للعرض في تسوية المندوب قبل ربطها بالقيد المحاسبيّ.
 * `deliveryFee` = ما دفعه العميل للمندوب أجرةً، `orderTotal` = قيمة الطلب (COD).
 * الاختيار من بين كلّ القواعد الفعّالة يُترَك للحاسب المشترك (`computeCourierCommission`).
 */
export async function previewCommission(
  tx: Pick<Tx, "select">,
  partyId: number,
  deliveryFee: number,
  orderTotal: number,
  options?: { branchId?: number | null; deliveryDate?: Date | string | null },
): Promise<CommissionQuote | null> {
  const quote = await createCommissionPreviewer(tx, partyId, options?.branchId);
  return quote(deliveryFee, orderTotal, options);
}

/** Load active rule inputs once for a settlement/list, then quote in memory. */
export async function createCommissionPreviewer(
  tx: Pick<Tx, "select">,
  partyId: number,
  branchId?: number | null,
) {
  return commissionPreviewerFromRows(await listCommissionRulesForParty(tx, partyId, branchId));
}

/** Build the same quote from a previously loaded, possibly locked rule set. */
export function commissionPreviewerFromRows(rows: Awaited<ReturnType<typeof listCommissionRulesForParty>>) {
  const asInput: CourierCommissionRuleInput[] = rows.map((r) => ({
    id: Number(r.id),
    partyId: r.partyId != null ? Number(r.partyId) : null,
    branchId: r.branchId != null ? Number(r.branchId) : null,
    ruleType: r.ruleType,
    flatAmount: r.flatAmount ?? null,
    percentValue: r.percentValue ?? null,
    minGuarantee: r.minGuarantee ?? null,
    maxCap: r.maxCap ?? null,
    isActive: !!r.isActive,
    effectiveFrom: r.effectiveFrom ?? null,
    effectiveTo: r.effectiveTo ?? null,
  }));
  return (
    deliveryFee: number,
    orderTotal: number,
    ctx?: { branchId?: number | null; deliveryDate?: Date | string | null },
  ) =>
    computeCourierCommission(asInput, {
      deliveryFee,
      orderTotal,
      branchId: ctx?.branchId ?? null,
      deliveryDate: ctx?.deliveryDate ?? null,
    });
}
