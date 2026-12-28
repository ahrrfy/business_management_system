import Decimal from "decimal.js";
import { changeCreditCollection } from "./creditCollection";
// CRUD جهات التوصيل.
import { effectiveDeliveryLedgerEntrySql } from "./legacyLedger";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import { isOpenConsignmentStatus } from "@shared/deliveryOpenParcel";
import { courierCommissionRules, deliveryConsignments, deliveryLedgerEntries, deliveryParties, deliveryPartyMembers,
  deliveryShipmentMembers, onlineOrders, users } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { getDb } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { money, round2, toDbMoney } from "../money";
import { checkIdempotency, idempotencyHash, recordIdempotencyKey } from "../idempotency";
import { withTx } from "../tx";
import { computePartyExposure } from "@shared/partyExposure";
import { deliveryCashSource, partyCashInHandTx } from "./cashSource";
import { loadScopedPartyExposureInputsTx } from "./scopedExposure";
import { deliverySearchSql } from "./readSearch";
import { appendDeliveryEvent, appendDeliveryLedgerEntry } from "./lifecycle";
import { staleOpenParcelCondition } from "./openParcelPredicates";
import { reverseAutoOffsetShopDeliveryFeeTx } from "./shopFeeAutoOffset";
import { captureShipmentAssignmentDocumentsTx, listDeliveryDocumentSnapshotsTx } from "./documentSnapshots";
import {
  assertExternalTrackingRefAvailable,
  normalizeExternalTrackingRef,
  requireExternalTrackingRef,
  rethrowExternalTrackingRefDuplicate,
} from "./trackingRefPolicy";
import { stripTrackingLeadingZeros } from "@shared/barcodeScanner";
import type { DeliveryActor, DeliveryPartyKind } from "./types";
import { assertStandaloneConsignmentTx } from "./shipments";

/** يمنع تعطيل/فكّ ربط جهة عليها طلبات متجر «مع المندوب» (SHIPPED) — وإلا تُيتَّم من مسار التحصيل
 *  الوحيد (توصيلاتي) بلا إعادة إسناد (مراجعة عدائية ١٢/٧). العهدة=0 لطلبٍ لم يُحصَّل بعد فلا يحرسها فحص الرصيد. */
async function assertNoOpenCourierOrders(tx: Tx, partyId: number): Promise<void> {
  const openStore = (await tx
    .select({ n: sql<number>`COUNT(*)` })
    .from(onlineOrders)
    .where(and(eq(onlineOrders.deliveryPartyId, partyId), eq(onlineOrders.status, "SHIPPED"))))[0];
  const openConsignments = (await tx
    .select({ n: sql<number>`COUNT(*)` })
    .from(deliveryConsignments)
    .where(and(eq(deliveryConsignments.partyId, partyId), sql`(${deliveryConsignments.parcelStatus} NOT IN ('DELIVERED','RETURNED','CANCELLED') OR ${deliveryConsignments.moneyStatus} IN ('UNSETTLED','PARTIAL'))`)))[0];
  if (Number(openStore?.n ?? 0) > 0 || Number(openConsignments?.n ?? 0) > 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تعطيل جهة التوصيل أو فكّ ربطها",
        why: `للجهة طلبات/إرساليات قيد التوصيل (${Number(openStore?.n ?? 0)} طلب متجر، ${Number(openConsignments?.n ?? 0)} إرسالية)؛ تعطيلها يُيتّم هذه الطلبات من مسار التحصيل`,
        doThis: "سلِّم الإرساليات المفتوحة أو أعِد إسنادها لجهةٍ أخرى من شاشة «مناديب التوصيل»، ثمّ أعد المحاولة",
      }),
    });
  }
}

/**
 * حارس سقف التعرّض داخل المعاملة. currentBalance في المرحلة الثانية يمثّل
 * النقد المحصّل فقط، لذلك يُشتق خطر الإسناد من الدفتر التشغيلي ويُقارن أيضاً
 * بالرصيد المرحّل حتى لا تتجاوز الشحنات غير المسلّمة السقف بصمت.
 */
export async function assertFloatLimitTx(
  tx: Tx,
  party: {
    id: number | string;
    name: string;
    floatLimit?: string | null;
    currentBalance?: string | null;
    maxOpenParcelAgeDays?: number | null;
  },
  codAmount: ReturnType<typeof money>,
): Promise<void> {
  // BS-09: الطرود ذات COD = 0 لا تزيد عهدة النقد، فلا تحجب بسقف النقد متى خلت الجهة من طرود متأخرة.
  if (codAmount.lte(0)) {
    const maxAgeDays = Number(party.maxOpenParcelAgeDays ?? 0);
    if (maxAgeDays <= 0) return;
    const staleRow = (
      await tx
        .select({ n: sql<number>`COUNT(*)` })
        .from(deliveryConsignments)
        .where(
          and(
            eq(deliveryConsignments.partyId, Number(party.id)),
            staleOpenParcelCondition(maxAgeDays),
          ),
        )
    )[0];
    if (Number(staleRow?.n ?? 0) === 0) return;
  }
  const limit = money(party.floatLimit ?? "0");
  if (!limit.gt(0)) return;
  const row = (await tx.select({
    exposure: sql<string>`COALESCE(SUM(CASE
      WHEN ${deliveryLedgerEntries.entryType} = 'COD_ASSIGNED' THEN ${deliveryLedgerEntries.amount}
      WHEN ${deliveryLedgerEntries.entryType} IN ('COD_REMITTED','COD_RETURNED','COD_RELEASED','COD_WRITTEN_OFF','SHORTFALL_SETTLED') THEN -${deliveryLedgerEntries.amount}
      ELSE 0 END),0)`,
  }).from(deliveryLedgerEntries).where(and(eq(deliveryLedgerEntries.partyId, Number(party.id)), effectiveDeliveryLedgerEntrySql())))[0];
  const committed = money(row?.exposure ?? "0");
  // م١ (PR-3): «النقد بيد الجهة» من المصدر الذي يقرّره العلَم (`cashSource.ts`) لا العمود مباشرةً.
  const legacyCash = (await partyCashInHandTx(tx, { id: party.id, currentBalance: party.currentBalance })).effective;
  const after = DecimalMax(committed, legacyCash).plus(codAmount).toDecimalPlaces(2);
  if (after.gt(limit)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: `تعذّر إسناد الطرد لجهة «${party.name}»`,
        // Dispatch authority does not grant visibility of the company's financial exposure.
        why: "التعرّض التشغيليّ للجهة يتجاوز السقف المضبوط لها",
        doThis: "ورِّد نقد الجهة من «تسوية المناديب»، أو أعد توزيع طرودها المفتوحة على جهةٍ أخرى قبل الإسناد الجديد",
      }),
    });
  }
}

export async function assertNoStaleOpenParcelsTx(
  _tx: Tx,
  _party: { id: number | string; name: string; maxOpenParcelAgeDays?: number | null },
): Promise<void> {
  // تم ازالة حظر الطرود المتاخرة نهائيا بقرار المالك لكونه يسبب توقف تشغيلي تام لعمليات الاسناد.
  return;
}

const DecimalMax = (
  a: ReturnType<typeof money>,
  b: ReturnType<typeof money>,
) => (a.gte(b) ? a : b);

/** يتحقّق أن userId حسابُ مندوب (courier) غير مرتبط بجهة أخرى — قبل الربط. (excludePartyId للتعديل.) */
async function assertLinkableCourier(tx: Tx, userId: number, actor: DeliveryActor, excludePartyId?: number): Promise<void> {
  const u = (await tx.select({ role: users.role, isActive: users.isActive, branchId: users.branchId }).from(users).where(eq(users.id, userId)).limit(1))[0];
  if (!u) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر ربط حساب المندوب بجهة التوصيل",
        why: `الحساب رقم ${userId} غير موجود`,
        doThis: "اختر حساباً موجوداً من قائمة الموظفين، أو أنشئ الحساب أوّلاً من شاشة «الموظفين»",
      }),
    });
  }
  if (!u.isActive) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر ربط حساب المندوب بجهة التوصيل",
        why: "الحساب المختار معطَّل، ولا يقبل النظام ربطَ حسابٍ معطَّل بجهةٍ نشطة",
        doThis: "فعِّل الحساب أوّلاً من «الموظفين»، أو اختر حساباً نشطاً",
      }),
    });
  }
  if (u.role !== "courier") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر ربط حساب المندوب بجهة التوصيل",
        why: `دور الحساب المُختار «${u.role}» لا «مندوب توصيل» (courier)`,
        doThis: "افتح تعديل الحساب من «الموظفين» وغيِّر دوره إلى «مندوب توصيل»، أو اختر حساباً دورُه مندوب",
      }),
    });
  }
  if (actor.role !== "admin" && actor.branchId != null && u.branchId != null && Number(u.branchId) !== Number(actor.branchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر ربط حساب المندوب بجهة التوصيل",
        why: `حساب المندوب يخص فرعاً آخر (${u.branchId}) لا فرعك (${actor.branchId})، ومدير الفرع محظور من العبور بين الفروع`,
        doThis: "اطلب من المالك أو الأدمن ربط الحساب من فرعه الأصليّ، أو اختر مندوباً في فرعك",
      }),
    });
  }
  const conds = [eq(deliveryParties.userId, userId)];
  if (excludePartyId != null) conds.push(ne(deliveryParties.id, excludePartyId));
  const linked = (await tx.select({ id: deliveryParties.id }).from(deliveryParties).where(and(...conds)).limit(1))[0];
  if (linked) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر ربط الحساب بجهة التوصيل",
        why: `الحساب مرتبطٌ سلفاً بجهة توصيل أخرى (#${linked.id})؛ ربطُه بجهتين معاً يفسد إسناد الإرساليات`,
        doThis: `افكّ ربط الحساب من الجهة #${linked.id} أوّلاً من شاشة «مناديب التوصيل»، ثمّ أعد ربطه هنا`,
      }),
    });
  }
  const memberConds = [eq(deliveryPartyMembers.userId, userId)];
  if (excludePartyId != null) memberConds.push(ne(deliveryPartyMembers.partyId, excludePartyId));
  const membership = (await tx.select({ partyId: deliveryPartyMembers.partyId })
    .from(deliveryPartyMembers)
    .where(and(...memberConds))
    .limit(1))[0];
  if (membership) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر ربط الحساب بجهة التوصيل",
        why: `الحساب عضوٌ سلفاً في جهة توصيل أخرى (#${membership.partyId})؛ عضويّته في جهتين معاً تفسد إسناد الإرساليات`,
        doThis: `أزل عضوية الحساب من الجهة #${membership.partyId} أوّلاً من تبويب «الأعضاء» في تلك الجهة، ثمّ أعد ربطه هنا`,
      }),
    });
  }
}

export interface CreateDeliveryPartyInput {
  partyType: DeliveryPartyKind;
  name: string;
  phone?: string | null;
  phone2?: string | null;
  userId?: number | null;
  branchId?: number | null;
  nationalId?: string | null;
  vehicleInfo?: string | null;
  defaultFee?: string | null;
  floatLimit?: string | null;
  notes?: string | null;
}

export async function createDeliveryParty(input: CreateDeliveryPartyInput, actor: DeliveryActor): Promise<{ id: number }> {
  return withTx(async (tx) => {
    if (input.userId != null) await assertLinkableCourier(tx, input.userId, actor);
    const res = await tx.insert(deliveryParties).values({
      partyType: input.partyType,
      name: input.name.trim(),
      phone: input.phone ?? null,
      phone2: input.phone2 ?? null,
      userId: input.userId ?? null,
      branchId: input.branchId ?? actor.branchId ?? null,
      nationalId: input.nationalId ?? null,
      vehicleInfo: input.vehicleInfo ?? null,
      defaultFee: toDbMoney(input.defaultFee ?? "0"),
      floatLimit: input.floatLimit != null && input.floatLimit !== "" ? toDbMoney(input.floatLimit) : null,
      notes: input.notes ?? null,
      isActive: true,
    });
    const id = extractInsertId(res);
    if (input.userId != null) {
      await tx.insert(deliveryPartyMembers).values({
        partyId: id,
        userId: input.userId,
        memberRole: input.partyType === "COMPANY" ? "MANAGER" : "DRIVER",
        createdBy: actor.userId,
      });
    }
    return { id };
  });
}

export interface UpdateDeliveryPartyInput {
  id: number;
  partyType?: DeliveryPartyKind;
  name?: string;
  phone?: string | null;
  phone2?: string | null;
  userId?: number | null;
  branchId?: number | null;
  nationalId?: string | null;
  vehicleInfo?: string | null;
  defaultFee?: string | null;
  floatLimit?: string | null;
  notes?: string | null;
  /** سقف عمر الطرود المفتوحة بالأيام (0 = بلا حظر). */
  maxOpenParcelAgeDays?: number | null;
  /** H2 (٢٩/٨/٢٦): opt-in لاستبدال الأجرة بالعمولة عند التسوية — يتطلّب قاعدة عمولةٍ فعّالة. */
  useCommissionForSettlement?: boolean;
}

export async function updateDeliveryParty(input: UpdateDeliveryPartyInput, _actor: DeliveryActor): Promise<{ id: number }> {
  return withTx(async (tx) => {
    const currentParty = (
      await tx
        .select({
          id: deliveryParties.id,
          userId: deliveryParties.userId,
          partyType: deliveryParties.partyType,
          branchId: deliveryParties.branchId,
        })
        .from(deliveryParties)
        .where(eq(deliveryParties.id, input.id))
        .for("update")
        .limit(1)
    )[0];
    if (!currentParty) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تعديل جهة التوصيل",
          why: `جهة التوصيل رقم ${input.id} غير موجودة أو أُزيلت`,
          doThis: "افتح شاشة «مناديب التوصيل» واختر جهةً موجودة من القائمة الحاليّة",
        }),
      });
    }
    if (input.partyType === "COMPANY" && currentParty.partyType !== "COMPANY") {
      const legacyConsignments = await tx
        .select({
          id: deliveryConsignments.id,
          consignmentNumber: deliveryConsignments.consignmentNumber,
          externalTrackingRef: deliveryConsignments.externalTrackingRef,
        })
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.partyId, input.id))
        .for("update");
      const canonicalizedRefs = legacyConsignments.map((consignment) => ({
        ...consignment,
        canonicalRef: normalizeExternalTrackingRef(consignment.externalTrackingRef),
      }));
      const missingRefs = canonicalizedRefs.filter((consignment) => consignment.canonicalRef == null);
      if (missingRefs.length > 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تحويل المندوب إلى شركة توصيل",
            why: `للجهة ${missingRefs.length} إرسالية قديمة بلا رقم بوليصة؛ تحويل النوع الآن سيكسر المطابقة بالباركود`,
            doThis: "أدخل رقم البوليصة لكل إرسالية من تفاصيلها أولاً، ثم أعد تحويل نوع الجهة إلى شركة",
          }),
        });
      }
      const consignmentByCanonicalRef = new Map<string, (typeof canonicalizedRefs)[number]>();
      const consignmentByStrippedRef = new Map<string, (typeof canonicalizedRefs)[number]>();
      for (const consignment of canonicalizedRefs) {
        // The missing-ref guard above narrows this invariant for the conversion batch.
        const canonicalRef = consignment.canonicalRef as string;
        const previous = consignmentByCanonicalRef.get(canonicalRef);
        if (previous) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر تحويل المندوب إلى شركة توصيل",
              why: `رقم البوليصة ${canonicalRef} يتطابق بعد التطبيع بين الإرساليتين ${previous.consignmentNumber} و${consignment.consignmentNumber}؛ الشركة تحتاج رقماً فريداً لكل طرد كي تكون المطابقة بالباركود قطعية`,
              doThis: "صحّح أرقام البوالص المكررة من تفاصيل الإرساليات، ثم أعد تحويل نوع الجهة إلى شركة",
            }),
          });
        }
        const stripped = stripTrackingLeadingZeros(canonicalRef);
        const previousStripped = consignmentByStrippedRef.get(stripped);
        if (previousStripped) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر تحويل المندوب إلى شركة توصيل",
              why: `رقم البوليصة ${canonicalRef} يتطابق مع ${previousStripped.externalTrackingRef} في الإرسالية ${previousStripped.consignmentNumber} عند مقارنة الأرقام دون الأصفار البادئة؛ الشركة تحتاج رقماً فريداً لكل طرد لمنع اللبس عند مسح الباركود`,
              doThis: "صحّح أرقام البوالص المتطابقة من تفاصيل الإرساليات، ثم أعد تحويل نوع الجهة إلى شركة",
            }),
          });
        }
        consignmentByCanonicalRef.set(canonicalRef, consignment);
        consignmentByStrippedRef.set(stripped, consignment);
      }
      for (const consignment of canonicalizedRefs) {
        const canonicalRef = consignment.canonicalRef as string;
        if (consignment.externalTrackingRef === canonicalRef) continue;
        try {
          await tx
            .update(deliveryConsignments)
            .set({ externalTrackingRef: canonicalRef })
            .where(and(
              eq(deliveryConsignments.id, Number(consignment.id)),
              eq(deliveryConsignments.partyId, input.id),
            ));
        } catch (error) {
          rethrowExternalTrackingRefDuplicate(error, canonicalRef);
        }
      }
    }
    const patch: Record<string, unknown> = {};
    if (input.partyType !== undefined) patch.partyType = input.partyType;
    if (input.name !== undefined) patch.name = input.name.trim();
    if (input.phone !== undefined) patch.phone = input.phone;
    if (input.phone2 !== undefined) patch.phone2 = input.phone2;
    if (input.userId !== undefined) {
      const before = currentParty.userId == null ? null : Number(currentParty.userId);
      const after = input.userId == null ? null : Number(input.userId);
      // السماح بربط جهة يتيمة (null→حساب) يعيد إرسالياتها إلى البوابة. أما فك الربط أو نقلها
      // من حساب قائم فيُمنع ما دامت عليه أعمال مفتوحة كي لا تختفي من المستخدم الحالي.
      if (before !== after && before != null) await assertNoOpenCourierOrders(tx, input.id);
      if (after != null) await assertLinkableCourier(tx, after, _actor, input.id);
      if (before !== after && before != null) {
        await tx.delete(deliveryPartyMembers).where(and(
          eq(deliveryPartyMembers.partyId, input.id),
          eq(deliveryPartyMembers.userId, before),
        ));
      }
      if (after != null) {
        const member = (await tx.select({ id: deliveryPartyMembers.id }).from(deliveryPartyMembers).where(and(
          eq(deliveryPartyMembers.partyId, input.id),
          eq(deliveryPartyMembers.userId, after),
        )).limit(1))[0];
        if (member) {
          await tx.update(deliveryPartyMembers).set({ isActive: true }).where(eq(deliveryPartyMembers.id, Number(member.id)));
        } else {
          await tx.insert(deliveryPartyMembers).values({
            partyId: input.id,
            userId: after,
            memberRole: (input.partyType ?? currentParty.partyType) === "COMPANY" ? "MANAGER" : "DRIVER",
            createdBy: _actor.userId,
          });
        }
      }
      patch.userId = input.userId;
    }
    if (input.branchId !== undefined) {
      // مراجعة عدائية ٩/٨ — نقل الجهة لفرعٍ آخر وعليها إرساليات مفتوحة يقفل توريدها للأبد:
      // فرعُها الجديد يرفض («الإرسالية تخصّ فرعاً آخر») وفرعُ الإرسالية يرفض («الجهة لا تخصّ
      // فرع التوريد») ⇒ المخرج الوحيد تسويةٌ حرّة تترك الفواتير غير مسدَّدة.
      const branchBefore = currentParty.branchId == null ? null : Number(currentParty.branchId);
      const branchAfter = input.branchId == null ? null : Number(input.branchId);
      if (branchBefore !== branchAfter) {
        const open = (await tx
          .select({ n: sql<number>`COUNT(*)` })
          .from(deliveryConsignments)
          .where(and(eq(deliveryConsignments.partyId, input.id), sql`(${deliveryConsignments.parcelStatus} NOT IN ('DELIVERED','RETURNED','CANCELLED') OR ${deliveryConsignments.moneyStatus} IN ('UNSETTLED','PARTIAL'))`)))[0];
        if (Number(open?.n ?? 0) > 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر تغيير فرع جهة التوصيل",
              why: `للجهة ${Number(open?.n ?? 0)} إرسالية مفتوحة على فرعها الحاليّ (${branchBefore ?? "غير محدَّد"})؛ نقلُها لفرعٍ آخر يُيتّم توريدها (كلا الفرعين يرفض)`,
              doThis: "سوِّ الإرساليات المفتوحة (توريدٌ أو ارجاعٌ أو شطبٌ موجَّه) من «تسوية المناديب»، ثمّ أعد تغيير الفرع",
            }),
          });
        }
      }
      patch.branchId = input.branchId;
    }
    if (input.nationalId !== undefined) patch.nationalId = input.nationalId;
    if (input.vehicleInfo !== undefined) patch.vehicleInfo = input.vehicleInfo;
    if (input.defaultFee !== undefined) patch.defaultFee = toDbMoney(input.defaultFee ?? "0");
    if (input.floatLimit !== undefined) patch.floatLimit = input.floatLimit != null && input.floatLimit !== "" ? toDbMoney(input.floatLimit) : null;
    if (input.notes !== undefined) patch.notes = input.notes;
    if (input.maxOpenParcelAgeDays !== undefined) {
      patch.maxOpenParcelAgeDays = input.maxOpenParcelAgeDays != null ? Math.max(0, Math.min(365, Number(input.maxOpenParcelAgeDays))) : 7;
    }
    if (input.useCommissionForSettlement !== undefined) {
      // H2: قبل التفعيل يجب وجود قاعدة عمولةٍ فعّالة (وإلّا العلَم لا يُحدث أثراً وسيُحيّر المدير).
      if (input.useCommissionForSettlement === true) {
        const active = (await tx
          .select({ n: sql<number>`COUNT(*)` })
          .from(courierCommissionRules)
          .where(and(
            or(eq(courierCommissionRules.partyId, input.id), isNull(courierCommissionRules.partyId)),
            eq(courierCommissionRules.isActive, true),
          )))[0];
        if (!active || Number(active.n) === 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر تفعيل «استخدام العمولة في التسوية»",
              why: "لا قاعدة عمولةٍ فعّالة لهذه الجهة (خاصّة بها أو عامّة)، والعلَم بلا قاعدةٍ لا يُحدث أثراً وسيُحيّر المدير",
              doThis: "أَضِف قاعدةً فعّالة أوّلاً من تبويب «قاعدة العمولة» في صفحة الجهة، ثمّ فعِّل العلَم",
            }),
          });
        }
      }
      patch.useCommissionForSettlement = input.useCommissionForSettlement;
    }
    if (Object.keys(patch).length === 0) return { id: input.id };
    await tx.update(deliveryParties).set(patch).where(eq(deliveryParties.id, input.id));
    return { id: input.id };
  });
}

/** تعطيل/تفعيل جهة. الحظر عند وجود عهدة قائمة (currentBalance != 0) لمنع إخفاء ذمّة مفتوحة. */
export async function setDeliveryPartyActive(id: number, isActive: boolean, _actor: DeliveryActor): Promise<{ id: number }> {
  return withTx(async (tx) => {
    if (!isActive) {
      // .for("update"): يقفل صفّ الجهة قبل فحص العهدة ⇒ لا يسبق قرارَ التعطيل تحصيلٌ متزامن يرفع
      // العهدة بعد قراءةٍ غير مقفلة (سباق check-then-act — مراجعة عدائية ١٢/٧). التحصيل يقفل نفس الصفّ.
      const p = (await tx.select({ balance: deliveryParties.currentBalance }).from(deliveryParties).where(eq(deliveryParties.id, id)).for("update").limit(1))[0];
      if (p && money(p.balance ?? "0").abs().gt("0.01")) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تعطيل جهة التوصيل",
            why: `للجهة عهدة قائمة (${money(p.balance ?? "0").toFixed(2)}) — تعطيلها يُخفي ذمّةً مفتوحة عن كل مسارات المتابعة`,
            doThis: "سوِّ الرصيد أوّلاً من «تسوية المناديب» (توريدٌ أو شطبٌ باعتماد المدير)، ثمّ عطِّل الجهة",
          }),
        });
      }
      await assertNoOpenCourierOrders(tx, id); // + طلبات متجر قيد التوصيل (العهدة=0 لا تحرسها)
      // مراجعة عدائية ٩/٨: فحص الرصيد وحده لا يكفي — بياناتٌ تاريخية (تسوية حرّة قبل حارس
      // العهدة السائبة) قد تُصفّر الرصيد وتُبقي إرساليات مفتوحة؛ تعطيلُ الجهة حينها يُخفيها
      // عن كل مسارات التسوية وتبقى فواتيرها «غير مسدَّدة» في أعمار الذمم للأبد.
      const openCn = (await tx
        .select({ n: sql<number>`COUNT(*)` })
        .from(deliveryConsignments)
        .where(and(eq(deliveryConsignments.partyId, id), sql`(${deliveryConsignments.parcelStatus} NOT IN ('DELIVERED','RETURNED','CANCELLED') OR ${deliveryConsignments.moneyStatus} IN ('UNSETTLED','PARTIAL'))`)))[0];
      if (Number(openCn?.n ?? 0) > 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تعطيل جهة التوصيل",
            why: `للجهة ${Number(openCn?.n ?? 0)} إرسالية مفتوحة (فحص الرصيد وحده لا يكفي — تسويةٌ حرّة سابقة قد تُصفّر الرصيد وتُبقي الإرساليات مفتوحة)؛ تعطيلها يُبقي فواتيرها «غير مسدَّدة» في أعمار الذمم للأبد`,
            doThis: "ورِّد كلّ إرسالية أو أرجِعها أو اشطبها موجَّهةً من «تسوية المناديب»، ثمّ عطِّل الجهة",
          }),
        });
      }
    }
    await tx.update(deliveryParties).set({ isActive }).where(eq(deliveryParties.id, id));
    return { id };
  });
}

export interface ListPartiesOpts {
  branchId?: number | null; // عزل الفرع لغير المرتفعين
  activeOnly?: boolean;
  search?: string | null;
}

/** قائمة جهات التوصيل + عهدتها + عدد شحناتها المفتوحة (لشاشة /delivery/parties). */
export async function listDeliveryParties(opts: ListPartiesOpts) {
  const db = getDb();
  if (!db) return [];
  const conds = [];
  if (opts.branchId != null) {
    conds.push(or(eq(deliveryParties.branchId, opts.branchId), isNull(deliveryParties.branchId))!);
  }
  if (opts.activeOnly) conds.push(eq(deliveryParties.isActive, true));
  const search = deliverySearchSql(opts.search ?? "", {
    names: [deliveryParties.name],
    phones: [deliveryParties.phone],
    references: [deliveryParties.id],
  });
  if (search.where) conds.push(search.where);
  const where = conds.length ? and(...conds) : undefined;
  const parties = await db
    .select({
      id: deliveryParties.id,
      partyType: deliveryParties.partyType,
      name: deliveryParties.name,
      phone: deliveryParties.phone,
      userId: deliveryParties.userId,
      branchId: deliveryParties.branchId,
      defaultFee: deliveryParties.defaultFee,
      currentBalance: deliveryParties.currentBalance,
      floatLimit: deliveryParties.floatLimit,
      isActive: deliveryParties.isActive,
    })
    .from(deliveryParties)
    .where(where)
    .orderBy(desc(deliveryParties.isActive), deliveryParties.name);

  /**
   * عدد الشحنات المفتوحة + أقدم إرسالية لكل جهة (عهدة قائمة).
   *
   * Slice DFP2 (٣١/٨/٢٦): **مصدر التعريف الوحيد** = `shared/deliveryOpenParcel.OPEN_CONSIGNMENT_STATUSES`
   * (DISPATCHED, PARTIAL). قبل ذلك كان هذا الاستعلام يستعمل تعريفاً موسَّعاً
   * (`parcelStatus NOT IN DELIVERED/RETURNED/CANCELLED OR moneyStatus IN UNSETTLED/PARTIAL`)
   * فيُنتج ٦٩ طرداً حيث تُنتج `listPartyObligations` (نفس البيانات، تعريفٌ ماليّ صارم) ٧ فقط.
   * المدير كان يقفز بين الشاشتَين فيرى رقمَين مختلفَين ⇒ ظنُّ عطبٍ نظاميّ. الآن التعريف موحَّد.
   */
  const openAgg = await db
    .select({
      partyId: deliveryConsignments.partyId,
      openCount: sql<number>`COUNT(*)`,
      oldest: sql<string | null>`MIN(${deliveryConsignments.dispatchedAt})`,
    })
    .from(deliveryConsignments)
    // OPEN_CONSIGNMENT_STATUSES = ['DISPATCHED', 'PARTIAL'] من `shared/deliveryOpenParcel.ts`.
    .where(
      and(
        sql`${deliveryConsignments.status} IN ('DISPATCHED', 'PARTIAL')`,
        opts.branchId == null
          ? undefined
          : eq(deliveryConsignments.branchId, opts.branchId),
      ),
    )
    .groupBy(deliveryConsignments.partyId);
  const openMap = new Map(openAgg.map((r) => [Number(r.partyId), { openCount: Number(r.openCount), oldest: r.oldest }]));

  /**
   * Slice DFP1 (٣٠/٨/٢٦) — الأعمدة الأربعة لقائمة المناديب؛ م١ (PR-3): عبر **الدالّة النقيّة**
   * `computePartyExposure` (كانت صيغةً SQL موازية هنا وفي `queries.ts` — نسختان لمفهومٍ واحد
   * انحرفتا فعلاً في معالجة `returnDeclaredAt`). المدخلات من `loadPartyExposureInputsTx` على
   * **مستوى الجهة كلّها** (كما كانت الحسبة هنا بلا فرع)، و«النقد بيده» يُعاد بمصدرَيه (الدفتر/
   * المخزَّن) وفرقهما للطرح الظلّيّ (§١٠).
   */
  const exposureInputs = await loadScopedPartyExposureInputsTx(
    db as unknown as Tx,
    parties.map((p) => Number(p.id)),
    opts.branchId ?? null,
  );
  const cashSource = deliveryCashSource();

  const driverRows = await db.select({
    partyId: deliveryPartyMembers.partyId, userId: deliveryPartyMembers.userId,
    memberRole: deliveryPartyMembers.memberRole, memberActive: deliveryPartyMembers.isActive,
    name: users.name, username: users.username, userActive: users.isActive,
    branchId: users.branchId, expiresAt: users.accessExpiresAt,
  }).from(deliveryPartyMembers).innerJoin(users,eq(users.id,deliveryPartyMembers.userId)).where(inArray(deliveryPartyMembers.partyId,parties.map(party=>party.id)));
  const linkedIds = parties.flatMap(party=>party.userId==null?[]:[party.userId]);
  const linkedUsers = linkedIds.length ? await db.select({id:users.id,name:users.name,username:users.username,active:users.isActive,branchId:users.branchId,expiresAt:users.accessExpiresAt}).from(users).where(inArray(users.id,linkedIds)) : [];
  const driversByParty = new Map<number, Array<{ userId: number; name: string; branchId: number | null }>>();
  const portalPartyIds = new Set<number>();
  for (const driver of driverRows) {
    if (!driver.memberActive || !driver.userActive || (driver.expiresAt != null && driver.expiresAt.getTime() <= Date.now())) continue;
    const partyId = Number(driver.partyId);
    portalPartyIds.add(partyId);
    if (driver.memberRole !== "DRIVER") continue;
    const list = driversByParty.get(partyId) ?? [];
    list.push({userId:Number(driver.userId),name:driver.name??driver.username??`#${driver.userId}`,branchId:driver.branchId});
    driversByParty.set(partyId,list);
  }

  return parties.map((p) => {
    const inputs = exposureInputs.get(Number(p.id));
    // العهدةُ الكلّية (نقد + عجز) بمصدرَيها — تُمرَّر للدالّة النقيّة التي تفصل الماديّ عن العجز.
    const custodyStored =
      opts.branchId == null
        ? round2(money(p.currentBalance ?? "0")).toFixed(2)
        : (inputs?.cashInHandLedger ?? "0.00");
    const custodyLedger = inputs?.cashInHandLedger ?? "0.00";
    const exposure = computePartyExposure({
      cashInHand: cashSource === "ledger" ? custodyLedger : custodyStored,
      parcels: inputs?.parcels ?? [],
      ledger: inputs?.ledger ?? [],
    });
    // Codex #1012 P2 — «نقد بيده» ماديٌّ وحده: العجزُ (ذمّةٌ غير نقديّة) يُطرح ويُعرَض مستقلّاً.
    const shortfallOwed = exposure.shortfallOwed;
    const cashInHandLedger = round2(money(custodyLedger).minus(money(shortfallOwed))).toFixed(2);
    const cashInHandStored = round2(money(custodyStored).minus(money(shortfallOwed))).toFixed(2);
    const linked = linkedUsers.find(user=>user.id===p.userId);
    const linkedMember = driverRows.find(member=>member.partyId===p.id && member.userId===p.userId);
    const linkedActive = linked?.active === true && (linked.expiresAt == null || linked.expiresAt.getTime() > Date.now());
    const partyDrivers = driversByParty.get(Number(p.id)) ?? [];
    const linkedDriverUserId = p.userId ?? partyDrivers[0]?.userId ?? null;
    const hasLinkedDriverUser = linkedDriverUserId != null;
    return {
      ...p,
      hasActiveDriverMembership: driverRows.some(member=>member.partyId===p.id && member.memberActive && member.memberRole==="DRIVER"),
      linkedUserActive: linkedActive,
      linkedUserBranchId: linked?.branchId ?? null,
      linkedUserName: linked?.name ?? linked?.username ?? null,
      linkedUserDriverEligible: linkedActive && (!linkedMember || (linkedMember.memberActive && linkedMember.memberRole === "DRIVER")),
      linkedDriverUserId,
      hasLinkedDriverUser,
      currentBalance: custodyStored,
      drivers: partyDrivers,
      hasPortalAccess: p.userId != null || portalPartyIds.has(Number(p.id)),
      openConsignments: openMap.get(Number(p.id))?.openCount ?? 0,
      oldestOutstanding: openMap.get(Number(p.id))?.oldest ?? null,
      // Slice DFP1 (٣٠/٨/٢٦) — الأعمدة الأربعة (partyExposure) — م١: من الدالّة النقيّة نفسها.
      parcelsInTransitAmount: exposure.parcelsInTransit,
      deliveredUncollectedAmount: exposure.deliveredUncollected,
      feesOwedAmount: exposure.feesOwedToThem,
      // Codex #1012 P2 — العجزُ المحمَّل على الجهة عمودٌ مستقلّ (ذمّةٌ غير نقديّة).
      shortfallOwedAmount: shortfallOwed,
      // م١ (PR-3) — الطرح الظلّيّ: المصدران الماديّان معاً وفرقهما (شارة الانحراف في الواجهة).
      cashInHandLedger,
      cashInHandStored,
      cashInHandDrift: round2(money(cashInHandLedger).minus(money(cashInHandStored))).toFixed(2),
    };
  });
}

export async function getDeliveryParty(id: number, scopedBranchId?: number | null) {
  const db = getDb();
  if (!db) return null;
  const rows = await db.select().from(deliveryParties).where(eq(deliveryParties.id, id)).limit(1);
  const party = rows[0];
  if (!party) return null;
  if (scopedBranchId == null) return party;
  const inputs = await loadScopedPartyExposureInputsTx(db as unknown as Tx, [id], scopedBranchId);
  return { ...party, currentBalance: inputs.get(id)?.cashInHandLedger ?? "0.00" };
}

/** حسابات المناديب (دور courier) لربطها بجهة توصيل — مع الجهة المرتبطة حالياً (لمنتقي الربط). */
export async function listCourierAccounts(branchId?: number | null) {
  const db = getDb();
  if (!db) return [];
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      username: users.username,
      linkedPartyId: sql<number | null>`COALESCE(${deliveryPartyMembers.partyId}, ${deliveryParties.id})`,
      linkedPartyName: deliveryParties.name,
    })
    .from(users)
    .leftJoin(deliveryPartyMembers, and(eq(deliveryPartyMembers.userId, users.id), eq(deliveryPartyMembers.isActive, true)))
    .leftJoin(deliveryParties, or(eq(deliveryParties.id, deliveryPartyMembers.partyId), eq(deliveryParties.userId, users.id)))
    .where(and(
      eq(users.role, "courier"),
      eq(users.isActive, true),
      branchId == null ? undefined : or(eq(users.branchId, branchId), isNull(users.branchId)),
    ))
    .orderBy(users.name);
  return rows.map((r) => ({
    id: Number(r.id),
    name: r.name ?? r.username ?? `#${r.id}`,
    username: r.username ?? null,
    linkedPartyId: r.linkedPartyId != null ? Number(r.linkedPartyId) : null,
    linkedPartyName: r.linkedPartyName ?? null,
  }));
}

export async function listDeliveryPartyMembers(partyId: number) {
  const db = getDb();
  if (!db) return [];
  return db.select({
    id: deliveryPartyMembers.id,
    partyId: deliveryPartyMembers.partyId,
    userId: deliveryPartyMembers.userId,
    memberRole: deliveryPartyMembers.memberRole,
    isActive: deliveryPartyMembers.isActive,
    name: users.name,
    username: users.username,
  }).from(deliveryPartyMembers)
    .innerJoin(users, eq(users.id, deliveryPartyMembers.userId))
    .where(eq(deliveryPartyMembers.partyId, partyId))
    .orderBy(desc(deliveryPartyMembers.isActive), users.name);
}

export async function addDeliveryPartyMember(
  input: { partyId: number; userId: number; memberRole: "DRIVER" | "MANAGER" | "ACCOUNTANT" },
  actor: DeliveryActor,
) {
  return withTx(async (tx) => {
    const party = (await tx.select().from(deliveryParties).where(eq(deliveryParties.id, input.partyId)).for("update").limit(1))[0];
    if (!party) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إضافة العضو لجهة التوصيل",
          why: `جهة التوصيل رقم ${input.partyId} غير موجودة أو أُزيلت`,
          doThis: "افتح شاشة «مناديب التوصيل» واختر جهةً موجودة من القائمة",
        }),
      });
    }
    const otherMembership = (await tx.select({ partyId: deliveryPartyMembers.partyId }).from(deliveryPartyMembers).where(and(
      eq(deliveryPartyMembers.userId, input.userId),
      eq(deliveryPartyMembers.isActive, true),
      ne(deliveryPartyMembers.partyId, input.partyId),
    )).limit(1))[0];
    if (otherMembership) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر إضافة العضو لجهة التوصيل",
          why: `الحساب عضوٌ نشطٌ سلفاً في جهة توصيل أخرى (#${otherMembership.partyId})؛ عضويّته في جهتين معاً تفسد إسناد الإرساليات`,
          doThis: `أزل عضوية الحساب من الجهة #${otherMembership.partyId} أوّلاً من تبويب «الأعضاء» فيها، ثمّ أضفه هنا`,
        }),
      });
    }
    await assertLinkableCourier(tx, input.userId, actor, input.partyId);
    const existing = (await tx.select().from(deliveryPartyMembers).where(and(
      eq(deliveryPartyMembers.partyId, input.partyId),
      eq(deliveryPartyMembers.userId, input.userId),
    )).limit(1))[0];
    if (existing) {
      await tx.update(deliveryPartyMembers).set({ memberRole: input.memberRole, isActive: true }).where(eq(deliveryPartyMembers.id, Number(existing.id)));
      return { id: Number(existing.id) };
    }
    const res = await tx.insert(deliveryPartyMembers).values({
      partyId: input.partyId,
      userId: input.userId,
      memberRole: input.memberRole,
      createdBy: actor.userId,
    });
    return { id: extractInsertId(res) };
  });
}

export async function removeDeliveryPartyMember(
  input: { partyId: number; userId: number },
) {
  return withTx(async (tx) => {
    const member = (await tx.select().from(deliveryPartyMembers).where(and(
      eq(deliveryPartyMembers.partyId, input.partyId),
      eq(deliveryPartyMembers.userId, input.userId),
      eq(deliveryPartyMembers.isActive, true),
    )).for("update").limit(1))[0];
    if (!member) return { removed: false };
    const assigned = (await tx.select({ n: sql<number>`COUNT(*)` }).from(deliveryConsignments).where(and(
      eq(deliveryConsignments.partyId, input.partyId),
      eq(deliveryConsignments.assignedUserId, input.userId),
      sql`${deliveryConsignments.parcelStatus} NOT IN ('DELIVERED','RETURNED','CANCELLED')`,
    )))[0];
    if (Number(assigned?.n ?? 0) > 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر إزالة السائق من جهة التوصيل",
          why: `للسائق ${Number(assigned?.n ?? 0)} طرداً مفتوحاً مُسنَداً إليه؛ إزالته الآن تُيتّم هذه الطرود من مسار التسليم`,
          doThis:
            "افتح تبويب «الأعضاء»، أعد إسناد طرود السائق لسائقٍ آخر من زرّ «إعادة إسناد»، ثمّ أزله",
        }),
      });
    }
    const party = (
      await tx
        .select({ userId: deliveryParties.userId })
        .from(deliveryParties)
        .where(eq(deliveryParties.id, input.partyId))
        .for("update")
        .limit(1)
    )[0];
    if (party?.userId != null && Number(party.userId) === input.userId) {
      await assertNoOpenCourierOrders(tx, input.partyId);
      await tx
        .update(deliveryParties)
        .set({ userId: null })
        .where(eq(deliveryParties.id, input.partyId));
    }
    // The table has a unique key on userId. Deleting a safely-detached member
    // keeps that identity reusable by another delivery party; the audit log is
    // the immutable record of the removal.
    await tx
      .delete(deliveryPartyMembers)
      .where(eq(deliveryPartyMembers.id, Number(member.id)));
    return { removed: true };
  });
}

export async function reassignDeliveryConsignment(
  input: {
    partyId: number;
    consignmentId: number;
    assignedUserId?: number | null;
    externalTrackingRef?: string | null;
    clientRequestId: string;
    collectCreditOnDelivery?: boolean;
    expectedClaimVersion?: number;
    collectionReason?: string;
  },
  actor: DeliveryActor,
  existingTx?: Tx,
  options: { shipmentMember?: boolean } = {},
) {
  if (input.collectCreditOnDelivery != null) return changeCreditCollection(input, actor, existingTx);
  const payloadHash = idempotencyHash({
    partyId: Number(input.partyId),
    consignmentId: Number(input.consignmentId),
    assignedUserId:
      input.assignedUserId == null ? null : Number(input.assignedUserId),
    ...(input.externalTrackingRef != null ? { externalTrackingRef: input.externalTrackingRef.trim() } : {}),
  });
  const run = async (tx: Tx) => {
    const previewCn = (
      await tx
        .select({
          id: deliveryConsignments.id,
          partyId: deliveryConsignments.partyId,
        })
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, input.consignmentId))
        .limit(1)
    )[0];
    const partyIdsToLock = Array.from(
      new Set([
        Number(input.partyId),
        ...(previewCn ? [Number(previewCn.partyId)] : []),
      ]),
    ).sort((a, b) => a - b);
    const lockedParties = await tx
      .select()
      .from(deliveryParties)
      .where(inArray(deliveryParties.id, partyIdsToLock))
      .for("update");
    const party = lockedParties.find((p) => Number(p.id) === Number(input.partyId));
    if (!party?.isActive) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّرت إعادة إسناد الطرد",
          why: `جهة التوصيل رقم ${input.partyId} غير موجودة أو معطَّلة`,
          doThis: "افتح شاشة «مناديب التوصيل» واختر جهةً نشطة من القائمة",
        }),
      });
    }
    if (!options.shipmentMember) await assertStandaloneConsignmentTx(tx, input.consignmentId, "إعادة الإسناد", { currentRead: true });
    const cn = (await tx.select().from(deliveryConsignments).where(eq(deliveryConsignments.id, input.consignmentId)).for("update").limit(1))[0];
    if (!cn) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّرت إعادة إسناد الطرد",
          why: `الإرسالية رقم ${input.consignmentId} غير موجودة أو أُزيلت`,
          doThis: "افتح شاشة «التوصيل» واختر إرساليةً موجودة من القائمة الحاليّة",
        }),
      });
    }
    if (
      !partyIdsToLock.includes(Number(cn.partyId))
    ) {
      await tx
        .select()
        .from(deliveryParties)
        .where(eq(deliveryParties.id, Number(cn.partyId)))
        .for("update")
        .limit(1);
    }
    const replay = await checkIdempotency(tx, "delivery.reassignConsignment", input.clientRequestId, payloadHash);
    if (replay != null) return { consignmentId: replay, replay: true as const,
      documentSnapshotIds: (await listDeliveryDocumentSnapshotsTx(tx, { sourceType: "SHIPMENT", sourceId: replay, branchId: Number(cn.branchId) })).filter((row) => row.eventKey === `CN:${cn.id}:REASSIGNED:${input.clientRequestId}`).map((row) => row.id).sort((a, b) => a - b) };
    if (cn.returnDeclaredAt != null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّرت إعادة إسناد الطرد",
          why: `أُعلن رجوع الإرسالية ${cn.consignmentNumber} وحُرّر تعرّضها سلفاً`,
          doThis: "أكمِل استلام المرتجع وفحصه من إجراء «استلام المرتجع»؛ لا تُعد إسناده للتوصيل",
        }),
      });
    }
    if (!isOpenConsignmentStatus(cn.status)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّرت إعادة إسناد الطرد",
          why: `الإرسالية ${cn.consignmentNumber} مغلقة بحالة (${cn.status})`,
          doThis: "افتح تفاصيل الإرسالية لمراجعة سجلّها؛ اختر إرسالية مفتوحة لإعادة الإسناد",
        }),
      });
    }
    const isPartyTransfer = Number(cn.partyId) !== Number(input.partyId);
    if (
      party.branchId != null &&
      Number(party.branchId) !== Number(cn.branchId)
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّرت إعادة إسناد الطرد لجهة في فرع آخر",
          why: `الجهة المختارة تتبع الفرع #${party.branchId} والإرسالية تتبع الفرع #${cn.branchId}`,
          doThis: "اختر مندوباً أو شركة توصيل ضمن فرع الإرسالية نفسه",
        }),
      });
    }
    if (
      isPartyTransfer &&
      (!round2(money(cn.collectedAmount ?? "0")).isZero() ||
        cn.remittanceId != null)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر نقل الطرد لمندوب آخر بعد بدء التحصيل",
          why: `الإرسالية ${cn.consignmentNumber} سُجِّل عليها تحصيل مالي ولا يمكن نقل عهدتها جزئياً`,
          doThis: "سوِّ التحصيل الحالي أولاً قبل أي تغيير على جهة التوصيل",
        }),
      });
    }
    const [shipmentMembership] = options.shipmentMember
      ? await tx
          .select()
          .from(deliveryShipmentMembers)
          .where(eq(deliveryShipmentMembers.consignmentId, Number(cn.id)))
          .limit(1)
      : [];
    const shipmentFollower =
      shipmentMembership != null &&
      Number(shipmentMembership.leaderConsignmentId) !== Number(cn.id);
    const externalTrackingRef = shipmentFollower
      ? null
      : requireExternalTrackingRef(party.partyType, input.externalTrackingRef?.trim() || cn.externalTrackingRef);
    await assertExternalTrackingRefAvailable(
      tx,
      Number(party.id),
      externalTrackingRef,
      Number(cn.id),
    );
    const allowedReassignStatuses = isPartyTransfer
      ? ["ASSIGNED", "ACCEPTED", "PICKED_UP", "OUT_FOR_DELIVERY", "FAILED"]
      : ["ASSIGNED", "OUT_FOR_DELIVERY", "FAILED"];
    if (!allowedReassignStatuses.includes(cn.parcelStatus)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّرت إعادة إسناد الطرد",
          why: `حالة الطرد الحاليّة (${cn.parcelStatus}) لا تسمح بإعادة الإسناد؛ الإعادة مسموحة قبل تسليم الطرد أو بعد تسجيل تعذّر التوصيل (FAILED) فقط`,
          doThis: "إن كان الطرد قيد التوصيل الفعليّ، انتظر تسليمَه أو تسجيل تعذّره أوّلاً؛ وإن كان مُسلَّماً استعمل مسار المرتجع",
        }),
      });
    }
    if (input.assignedUserId != null) {
      const driver = (await tx.select({ id: deliveryPartyMembers.id, userActive: users.isActive }).from(deliveryPartyMembers)
        .innerJoin(users, eq(users.id, deliveryPartyMembers.userId))
        .where(and(
          eq(deliveryPartyMembers.partyId, input.partyId),
          eq(deliveryPartyMembers.userId, input.assignedUserId),
          eq(deliveryPartyMembers.memberRole, "DRIVER"),
          eq(deliveryPartyMembers.isActive, true),
        )).limit(1))[0];
      if (!driver?.userActive) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّرت إعادة إسناد الطرد",
            why: `السائق المُختار (${input.assignedUserId}) ليس عضواً نشطاً بدور سائق في هذه الجهة`,
            doThis: "أضِف السائق إلى الجهة أوّلاً من تبويب «الأعضاء» بدور DRIVER، أو اختر سائقاً موجوداً من قائمة الجهة",
          }),
        });
      }
    }
    const oldPartyId = Number(cn.partyId);
    const newPartyId = Number(party.id);
    const liveCod = round2(
      Decimal.max(
        0,
        money(cn.codAmount ?? "0")
          .minus(money(cn.collectedAmount ?? "0"))
          .minus(money(cn.counterSettledAmount ?? "0")),
      ),
    );
    if (isPartyTransfer) {
      await reverseAutoOffsetShopDeliveryFeeTx(tx, {
        consignmentId: Number(cn.id),
        actor: {
          userId: actor.userId,
          branchId: Number(cn.branchId),
          role: actor.role,
        },
        operationKey: `delivery.reassignConsignment:${input.clientRequestId}`,
        reason: `نقل الإرسالية ${cn.consignmentNumber} إلى جهة التوصيل ${party.name}`,
      });
      if (liveCod.gt(0)) {
        await assertFloatLimitTx(tx, party, liveCod);
        await appendDeliveryLedgerEntry(tx, {
          eventKey: `CN:${cn.id}:COD_RELEASED:REASSIGN:${input.clientRequestId}`,
          partyId: oldPartyId,
          consignmentId: Number(cn.id),
          branchId: Number(cn.branchId),
          entryType: "COD_RELEASED",
          amount: toDbMoney(liveCod),
          notes: `تحرير عهدة التوصيل عند النقل إلى ${party.name}`,
          actorUserId: actor.userId,
        });
        await appendDeliveryLedgerEntry(tx, {
          eventKey: `CN:${cn.id}:COD_ASSIGNED:REASSIGN:${input.clientRequestId}`,
          partyId: newPartyId,
          consignmentId: Number(cn.id),
          branchId: Number(cn.branchId),
          entryType: "COD_ASSIGNED",
          amount: toDbMoney(liveCod),
          notes: `تحميل عهدة التوصيل بعد النقل من الجهة #${oldPartyId}`,
          actorUserId: actor.userId,
        });
      }
    }
    const nextClaimVersion = isPartyTransfer
      ? cn.codClaimVersion + 1
      : cn.codClaimVersion;
    try {
      await tx.update(deliveryConsignments).set({
        ...(isPartyTransfer
          ? {
              partyId: newPartyId,
              codClaimVersion: nextClaimVersion,
            }
          : {}),
        assignedUserId: input.assignedUserId ?? null,
        externalTrackingRef,
        parcelStatus: "OUT_FOR_DELIVERY",
        acceptedAt: null,
        pickedUpAt: null,
        outForDeliveryAt: new Date(),
        failedAt: null,
        failureReason: null,
      }).where(eq(deliveryConsignments.id, input.consignmentId));
    } catch (error) {
      if (externalTrackingRef == null) throw error;
      rethrowExternalTrackingRefDuplicate(error, externalTrackingRef);
    }
    if (isPartyTransfer) {
      if (cn.sourceType === "ONLINE_ORDER" && cn.sourceId != null) {
        await tx
          .update(onlineOrders)
          .set({ deliveryPartyId: newPartyId })
          .where(
            and(
              eq(onlineOrders.id, Number(cn.sourceId)),
              eq(onlineOrders.status, "SHIPPED"),
            ),
          );
      } else if (cn.invoiceId != null) {
        await tx
          .update(onlineOrders)
          .set({ deliveryPartyId: newPartyId })
          .where(
            and(
              eq(onlineOrders.invoiceId, Number(cn.invoiceId)),
              eq(onlineOrders.deliveryPartyId, oldPartyId),
              eq(onlineOrders.status, "SHIPPED"),
            ),
          );
      }
      await appendDeliveryEvent(tx, {
        eventKey: `CN:${cn.id}:CLAIM_CHANGED:REASSIGN:${input.clientRequestId}`,
        consignmentId: Number(cn.id),
        eventType: "COD_CLAIM_CHANGED",
        actorUserId: actor.userId,
        payload: {
          fromPartyId: oldPartyId,
          toPartyId: newPartyId,
          claimVersion: nextClaimVersion,
          liveCod: toDbMoney(liveCod),
          feeCollection: cn.feeCollection,
          deliveryFee: cn.deliveryFee,
          ackRequired: true,
        },
      });
    }
    await appendDeliveryEvent(tx, {
      eventKey: `CN:${cn.id}:REASSIGNED:${input.clientRequestId}`,
      consignmentId: Number(cn.id),
      eventType: "REASSIGNED",
      fromParcelStatus: cn.parcelStatus,
      toParcelStatus: "OUT_FOR_DELIVERY",
      fromMoneyStatus: cn.moneyStatus,
      toMoneyStatus: cn.moneyStatus,
      actorUserId: actor.userId,
      payload: {
        fromPartyId: oldPartyId,
        toPartyId: newPartyId,
        fromUserId: cn.assignedUserId,
        toUserId: input.assignedUserId ?? null,
        partyId: newPartyId, partyName: party.name,
        sourceType: cn.sourceType, sourceId: Number(cn.sourceId),
      },
    });
    const documentSnapshotIds = shipmentFollower ? [] : await captureShipmentAssignmentDocumentsTx(tx, {
      consignmentId: Number(cn.id), branchId: Number(cn.branchId), eventKey: `CN:${cn.id}:REASSIGNED:${input.clientRequestId}`,
    });
    await recordIdempotencyKey(
      tx,
      "delivery.reassignConsignment",
      input.clientRequestId,
      Number(cn.id),
      payloadHash,
    );
    return { consignmentId: Number(cn.id), replay: false as const, documentSnapshotIds };
  };
  return existingTx ? run(existingTx) : withTx(run);
}
