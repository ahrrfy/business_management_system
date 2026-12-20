/**
 * **الخدمةُ الموحَّدة لروافد الردّ** — بوّابةٌ واحدة أمام تمهيدات الردّ المتخصّصة.
 *
 * الشاشةُ لا تعرف تفاصيلَ كل تمهيد (اسم الجدول، طريقةَ حساب النقد، أعمدةَ الإرسالية…) — تعرف
 * فقط أنّ عملية «رفض» جرت على مستندٍ بمعرّفٍ ونوع، فتسأل هذه الخدمة. الخدمةُ تُوزّع الاستفتاء
 * إلى التمهيد المتخصّص المعروف بذلك النوع، وتفرض قواعدَ العزل الأربعة:
 *
 *  ① **وجود المستند** ⇒ `NOT_FOUND` مقروء (بدل «فارغ» صامت).
 *  ② **عزلُ الفرع** ⇒ لا يُكشَف تمهيدُ فرعٍ آخر لمن لا يعبُر الفروع.
 *  ③ **حجبُ رصيد الخزينة/الأدراج** ⇒ عن مَن لا يملك `treasury:READ`.
 *  ④ **تجاوزُ إجابةٍ ادّعائية** ⇒ نوعُ مستندٍ مسجَّل في العقد بلا تمهيدٍ فعليّ ⇒ خطأٌ ترجميّ
 *     (`satisfies`) لا رجوعُ `null` صامتٍ يُقفل الحوار.
 *
 * ⭐ **وخامسةٌ (م٢ ذيل):** خريطةُ الروافد `rails` — ما يقبله فعلُ التنفيذ فعلاً لكلّ نوع، ولِمَ
 * لا — من الدالّة النقيّة المشتركة `refundRailAvailability` في `shared/refundRails.ts`؛ كان
 * التمهيدُ يُبطل الخزينةَ **صامتاً** لعكس التسليم وإرجاع الإرسالية (`treasuryCash = null`) فيبقى
 * الرافدُ رقاقةً معروضةً بلا فعلٍ يقبلها.
 *
 * ⚠️ **الخدمةُ لا تقرأ `ctx`.** تستقبل `Actor` صريحاً (§٥). الراوترُ وحده يترجم بصمةَ
 * المستخدم إلى `Actor`، فتبقى الخدمةُ قابلةً للاستعمال من أيّ قناة (أوفلاين، أندرويد،
 * استيراد جماعيّ) بلا تغيير.
 */
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, eq } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  customers,
  deliveryConsignments,
  deliveryParties,
  invoices,
  shifts,
  users,
} from "../../drizzle/schema";
import type { Tx } from "../db";
import type { Actor } from "./tx";
import { canCrossBranches } from "../lib/branchAuthority";
import { maySeeDrawerCash } from "@shared/workOrderControlAuthority";
import type { RefundDrawerCandidate, RefundPreflight } from "@shared/refundPreflight";
import { deriveInvoiceChannel } from "@shared/invoiceChannel";
import { resolvePermissions, type AccessLevel, type PermissionMap, type RoleKey } from "@shared/permissions";
import {
  REFUND_SOURCE_DOC_LABEL,
  refundRailAvailability,
  type RefundRailContext,
  type RefundRailPreflightResult,
  type RefundSourceDocType,
} from "@shared/refundRails";
import { computeDrawerCashBalance, computeTreasuryCashBalance } from "./cash/cashAvailability";
import { money, round2, toDbMoney } from "./money";
import { loadInvoiceReturnableExtraCharges } from "./returns/invoiceExtraChargesReversal";
import { loadRefundCaps } from "./returns/refundCaps";
import {
  consignmentReturnPreflight,
  workOrderRefundPreflight,
} from "./workOrder/refundPreflight";

/**
 * صيغةُ `Actor` الموسَّعة التي تحتاجها البوّابة — تُبقي علامة `PermissionMap` صريحةً كي لا
 * ينزلق أحدُ الاستدعاءات إلى تجاهلها فيتلقّى مستخدمٌ بلا `treasury:READ` سطحَ الخزينة.
 */
export type RefundRailActor = Actor & {
  permissionsOverride?: PermissionMap | null;
  customRoleKey?: string | null;
  saleReturnInvoiceScope?: "sales" | "reception" | "print" | null;
};

/**
 * Codex #960 P1: بوّابةُ الوحدة **لكلّ نوعِ مستند** — `treasury:READ` على الراوتر باعثةٌ
 * أدنى، لا تُغني عن سلطةِ الفعل نفسه. الاستفتاءُ يكشفُ رقمَ الردّ ورصيدَ الأدراج، فيتمكّن
 * موظّفٌ بلا `workorders:READ` من عدّ أوامر الشغل وقيمِ ردودها بمجرّد استعراضٍ للمعرّفات.
 * نمنعُ ذلك بحارسٍ سطحٍ ثانٍ يطابق البوّابة التي يستعملها الفعلُ الماديّ في راوتره.
 */
const REQUIRED_MODULE_PER_TYPE: Record<
  RefundSourceDocType,
  { module: string; level: AccessLevel }
> = {
  WORKORDER_CANCEL: { module: "workorders", level: "READ" },
  WORKORDER_REVERSE_DELIVERY: { module: "workorders", level: "READ" },
  CONSIGNMENT_RETURN: { module: "consignments", level: "READ" },
  // مرتجعُ البيع وإلغاء الفاتورة يعيشان تحت وحدة المبيعات (مع سماح محطات الاستقبال ونقاط البيع).
  SALE_RETURN: { module: "sales", level: "READ" },
  SALE_CANCEL: { module: "sales", level: "READ" },
};

/** رتبةٌ رقميّة للمستوى تُقارَن بها البوّابات — نُبقيها هنا مغلقةً حتى لا يُغَيّرها مسارٌ آخر. */
const LEVEL_RANK: Record<AccessLevel, number> = { NONE: 0, READ: 1, FULL: 2 };

function assertActorHasModuleAccess(
  actor: RefundRailActor,
  moduleKey: string,
  minLevel: AccessLevel,
  sourceDocType: RefundSourceDocType,
): void {
  // مالكٌ/أدمن يعبُر — نفس نمطُ `requireModule` في `server/trpc.ts`.
  if (actor.isOwner || actor.role === "admin") return;
  const override = (actor.permissionsOverride ?? null) as PermissionMap | null;
  const map = resolvePermissions(
    (actor.role as RoleKey) ?? "user",
    override,
  );
  const isSaleLifecycle =
    sourceDocType === "SALE_RETURN" || sourceDocType === "SALE_CANCEL";
  const grantedLevel: AccessLevel =
    isSaleLifecycle && actor.role === "user"
      ? (override?.sales ?? "NONE")
      : ((map as unknown as Record<string, AccessLevel>)[moduleKey] ?? "NONE");
  const hasCashierOrReceptionReturnAccess =
    isSaleLifecycle &&
    (map.workorders === "FULL" || map.pos === "FULL");
  if (!hasCashierOrReceptionReturnAccess && LEVEL_RANK[grantedLevel] < LEVEL_RANK[minLevel]) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: `الاستفتاءُ عن ردّ ${REFUND_SOURCE_DOC_LABEL[sourceDocType]} يتطلّب سلطةً على وحدةٍ لا تملكها`,
        why: `مطلوبٌ صراحةً: ${moduleKey}:${minLevel} — وسلطتُك على هذه الوحدة اليوم: ${grantedLevel}`,
        doThis: "راجع المدير لمنحك السلطةَ اللازمة، أو افتح المستندَ من الحساب الذي يعتمده عادةً",
      }),
    });
  }
}

/** الصرفُ من الخزينة بلا وردية مفتوحة — سلطةُ الإداريّ وحده (مرآةُ `shiftIdForCashTx`). */
function actorMayDrawFromTreasury(actor: RefundRailActor): boolean {
  return actor.role === "admin" || actor.role === "manager" || actor.isOwner === true;
}

function saleReturnInvoiceScopeForActor(
  actor: RefundRailActor,
): "sales" | "reception" | "print" {
  if (actor.isOwner || actor.role === "admin" || actor.role === "manager") {
    return "sales";
  }
  if (actor.saleReturnInvoiceScope) {
    return actor.saleReturnInvoiceScope;
  }
  const override = (actor.permissionsOverride ?? null) as PermissionMap | null;
  const map = resolvePermissions(
    (actor.role as RoleKey) ?? "user",
    override,
  );
  const salesLevel: AccessLevel =
    actor.role === "user" ? (override?.sales ?? "NONE") : (map.sales ?? "NONE");
  if (salesLevel === "FULL") {
    return "sales";
  }
  if (
    actor.customRoleKey === "reception_clerk" ||
    (map.workorders === "FULL" && map.pos === "NONE")
  ) {
    return "reception";
  }
  if (
    actor.customRoleKey === "print_cashier" ||
    (map.pos === "FULL" && map.workorders === "NONE" && salesLevel === "NONE")
  ) {
    return "print";
  }
  if (salesLevel === "READ") {
    return "sales";
  }
  if (map.workorders === "FULL") {
    return "reception";
  }
  if (map.pos === "FULL") {
    return "print";
  }
  return "sales";
}

export async function refundRailPreflight(
  tx: Tx,
  context: RefundRailContext,
  actor: RefundRailActor,
): Promise<RefundRailPreflightResult> {
  // Codex #960 P1: تحقّق سلطةٍ لكلّ نوعِ مستند قبل أيّ قراءةٍ للقاعدة.
  const req = REQUIRED_MODULE_PER_TYPE[context.sourceDocType];
  assertActorHasModuleAccess(actor, req.module, req.level, context.sourceDocType);
  const exposeCash = maySeeDrawerCash(actor.role ?? "", (actor.permissionsOverride ?? null) as PermissionMap | null);
  const raw = await dispatch(tx, context, exposeCash, actor);
  if (!raw) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: `${REFUND_SOURCE_DOC_LABEL[context.sourceDocType]}: المستند رقم ${context.sourceDocId} غير موجود`,
        why: "لعلّه حُذف أو أُلغي منذ فتحك الشاشة، أو المعرّف مكتوبٌ خطأً",
        doThis: "ارجع إلى قائمة المستندات وافتح المستند الصحيح ثمّ أعد المحاولة",
      }),
    });
  }
  if (!canCrossBranches(actor) && raw.branchId !== Number(actor.branchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: `${REFUND_SOURCE_DOC_LABEL[context.sourceDocType]} لا يخصّ فرعك`,
        why: "التحويلُ بين الفروع يتطلّب سلطةَ عبورٍ (admin/isOwner) — لا يجوز للكاشير كشفُ أدراج فرعٍ آخر",
        doThis: "راجع المدير لنقل المستند إلى فرعك، أو استعمل حساباً بسلطةٍ عابرة",
      }),
    });
  }
  const rails = refundRailAvailability(context.sourceDocType, raw, actorMayDrawFromTreasury(actor));
  // رافدٌ لا يقبله فعلُ التنفيذ لا يُعرَض له رصيد: كان الإبطالُ الصامت لخزينة عكس التسليم
  // وإرجاع الإرسالية (Codex #960 P1) يترك الرقاقةَ معروضةً؛ الآن السببُ معلَنٌ في `rails`.
  const treasuryVisible = rails.TREASURY.available;
  return {
    ...raw,
    treasuryCash: treasuryVisible ? raw.treasuryCash : null,
    treasurySufficient: treasuryVisible ? raw.treasurySufficient : false,
    rails,
  };
}

/**
 * التوزيعُ إلى التمهيد المتخصّص — الجدولُ الوحيد الذي يوسَّع عند إضافة نوعٍ لاحقاً.
 *
 * ⚠️ **الحارسُ التحريريّ:** `satisfies Record<…>` يجبر TypeScript على التذكير إن أُضيف نوعٌ
 * إلى `REFUND_SOURCE_DOC_TYPES` بلا تنفيذٍ هنا — فلا يمرّ نوعٌ ادّعائيّ إلى الإنتاج.
 */
async function dispatch(
  tx: Tx,
  ctx: RefundRailContext,
  exposeCash: boolean,
  actor: RefundRailActor,
): Promise<RefundPreflight | null> {
  const handler = DISPATCHERS[ctx.sourceDocType];
  return handler(tx, ctx, exposeCash, actor);
}

type Dispatcher = (
  tx: Tx,
  ctx: RefundRailContext,
  exposeCash: boolean,
  actor: RefundRailActor,
) => Promise<RefundPreflight | null>;

const DISPATCHERS = {
  WORKORDER_CANCEL: (tx, ctx, exposeCash) =>
    workOrderRefundPreflight(tx, ctx.sourceDocId, "CANCEL", { exposeCash }),
  WORKORDER_REVERSE_DELIVERY: (tx, ctx, exposeCash) =>
    workOrderRefundPreflight(tx, ctx.sourceDocId, "REVERSE_DELIVERY", {
      exposeCash,
      workOrderDisposition: ctx.workOrderDisposition,
    }),
  CONSIGNMENT_RETURN: (tx, ctx, exposeCash) =>
    consignmentReturnPreflight(tx, ctx.sourceDocId, {
      exposeCash,
      workOrderDisposition: ctx.workOrderDisposition,
      onlineOrderDisposition: ctx.onlineOrderDisposition,
    }),
  SALE_RETURN: (tx, ctx, exposeCash, actor) =>
    saleInvoicePreflight(tx, ctx, exposeCash, actor, "RETURN"),
  SALE_CANCEL: (tx, ctx, exposeCash, actor) =>
    saleInvoicePreflight(tx, ctx, exposeCash, actor, "CANCEL"),
} as const satisfies Record<RefundSourceDocType, Dispatcher>;

/**
 * **تمهيدُ مرتجع البيع وإلغاء الفاتورة** — يشمل الأجور الإضافية (`includeExtraCharges: true`)
 * ويُظهر الورديات المفتوحة (مع تمييز وردية قبض الفاتورة `isSourceShift`)، وخزينة الفرع،
 * وعهدة التوصيل غير المورّدة، وذمة العميل التي ستُسقَط.
 */
async function saleInvoicePreflight(
  tx: Tx,
  ctx: RefundRailContext,
  exposeCash: boolean,
  actor: RefundRailActor,
  mode: "RETURN" | "CANCEL",
): Promise<RefundPreflight | null> {
  const inv = (
    await tx
      .select({
        id: invoices.id,
        branchId: invoices.branchId,
        customerId: invoices.customerId,
        customerName: customers.name,
        contactName: invoices.contactName,
        shiftId: invoices.shiftId,
        sourceType: invoices.sourceType,
        total: invoices.total,
        returnedTotal: invoices.returnedTotal,
        paymentMethod: invoices.paymentMethod,
        shiftType: shifts.shiftType,
      })
      .from(invoices)
      .leftJoin(shifts, eq(invoices.shiftId, shifts.id))
      .leftJoin(customers, eq(invoices.customerId, customers.id))
      .where(eq(invoices.id, ctx.sourceDocId))
      .limit(1)
  )[0];
  if (!inv) return null;
  const branchId = Number(inv.branchId);
  if (canCrossBranches(actor) || branchId === Number(actor.branchId)) {
    const invoiceScope = saleReturnInvoiceScopeForActor(actor);
    const channel = deriveInvoiceChannel(inv);
    if (invoiceScope === "reception") {
      if (channel !== "RECEPTION") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر الاستفتاء عن ردّ فاتورة المبيعات",
            why: "صلاحيتك مقتصرة على فواتير محطة الاستقبال وأوامر الشغل ولا تشمل فواتير القنوات الأخرى",
            doThis: "استخدم حساباً يملك صلاحية قراءة المبيعات أو راجع مدير الفرع",
          }),
        });
      }
    } else if (invoiceScope === "print") {
      if (channel !== "PRINT") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر الاستفتاء عن ردّ فاتورة المبيعات",
            why: "صلاحيتك مقتصرة على فواتير محطة خدمات الطباعة ولا تشمل فواتير القنوات الأخرى",
            doThis: "استخدم حساباً يملك صلاحية قراءة المبيعات أو راجع مدير الفرع",
          }),
        });
      }
    }
  }
  const includeExtra = mode === "CANCEL" ? true : ctx.includeExtraCharges !== false;
  const [caps, extraSummary, consignmentRow] = await Promise.all([
    loadRefundCaps(tx, ctx.sourceDocId, { includeExtraCharges: includeExtra }),
    includeExtra ? loadInvoiceReturnableExtraCharges(tx, ctx.sourceDocId) : Promise.resolve(null),
    tx
      .select({
        id: deliveryConsignments.id,
        partyName: deliveryParties.name,
      })
      .from(deliveryConsignments)
      .leftJoin(deliveryParties, eq(deliveryParties.id, deliveryConsignments.partyId))
      .where(eq(deliveryConsignments.invoiceId, ctx.sourceDocId))
      .limit(1),
  ]);
  const requested = ctx.amount != null ? money(ctx.amount) : caps.pool;
  const cashOut = round2(Decimal.min(requested, caps.pool));
  const needsCashDrawer = cashOut.gt(0);
  const rawCardCap = caps.capByMethod.get("CARD") ?? money(0);
  const cardCap =
    mode === "RETURN" && inv.paymentMethod === "MIXED"
      ? Decimal.min(rawCardCap, caps.netByMethod.get("CARD") ?? money(0))
      : rawCardCap;
  const sourceShiftIds = Array.from(
    new Set([
      ...caps.cashReceiptShiftIds,
      ...(inv.shiftId != null && Number(inv.shiftId) > 0 ? [Number(inv.shiftId)] : []),
    ]),
  );
  const sourceShiftSet = new Set(sourceShiftIds);
  const drawers = needsCashDrawer
    ? await openDrawers(
        tx,
        branchId,
        cashOut,
        exposeCash,
        actorMayDrawFromTreasury(actor) ? null : actor.userId,
        sourceShiftSet,
      )
    : [];
  const treasury = needsCashDrawer
    ? await computeTreasuryCashBalance(tx, branchId)
    : money(0);
  const goodsRemaining = Decimal.max(
    0,
    money(inv.total).minus(money(inv.returnedTotal ?? "0")),
  );
  const extraRemaining = money(extraSummary?.remainingTotal ?? "0");
  const totalRemainingExposure = round2(goodsRemaining.plus(extraRemaining));
  const unremittedCustody = round2(caps.unremittedDeliveryCustody);
  const customerDebtRelief =
    inv.customerId != null
      ? round2(
          Decimal.max(
            0,
            totalRemainingExposure.minus(caps.pool).minus(unremittedCustody),
          ),
        )
      : money(0);
  const mixedRails: Array<{ method: string; amount: string }> = [];
  caps.netByMethod.forEach((amt, method) => {
    if (amt.gt(0)) {
      mixedRails.push({ method, amount: toDbMoney(round2(amt)) });
    }
  });
  const cashNet = caps.netByMethod.get("CASH") ?? money(0);
  const cardNet = caps.netByMethod.get("CARD") ?? money(0);
  const cardRefundAllowed =
    cardCap.gt(0) && (mode === "CANCEL" || cashOut.lte(cardCap));
  const preferredRail: "DRAWER" | "CARD" | undefined =
    cardRefundAllowed && cardNet.gt(0) && !cashNet.gt(0) ? "CARD" : undefined;
  return {
    needsCashDrawer,
    estimatedCashOut: toDbMoney(cashOut),
    branchId,
    drawers,
    treasuryCash: needsCashDrawer && exposeCash ? toDbMoney(round2(treasury)) : null,
    treasurySufficient: needsCashDrawer ? treasury.gte(cashOut) : false,
    cardRefundAllowed,
    ...(preferredRail ? { preferredRail } : {}),
    sourceShiftIds,
    ...(unremittedCustody.gt(0)
      ? {
          unremittedDeliveryCustody: toDbMoney(unremittedCustody),
          deliveryPartyName: consignmentRow[0]?.partyName ?? null,
        }
      : {}),
    ...(customerDebtRelief.gt(0)
      ? {
          customerDebtRelief: toDbMoney(customerDebtRelief),
          customerName: inv.customerName ?? inv.contactName ?? null,
        }
      : {}),
    ...(mixedRails.length > 0 ? { mixedRails } : {}),
  };
}

/** الأدراجُ المفتوحة بالفرع (أو درج المنفّذ وحده لغير الإداريّ) بنفس صيغة `assertCashOutAvailable` — الرقمُ لمن يملك الخزينة. */
async function openDrawers(
  tx: Tx,
  branchId: number,
  needed: Decimal,
  exposeCash: boolean,
  scopedUserId: number | null = null,
  sourceShiftIds?: ReadonlySet<number>,
): Promise<RefundDrawerCandidate[]> {
  const rows = await tx
    .select({
      shiftId: shifts.id,
      userId: shifts.userId,
      userName: users.name,
      shiftType: shifts.shiftType,
      openingBalance: shifts.openingBalance,
    })
    .from(shifts)
    .leftJoin(users, eq(users.id, shifts.userId))
    .where(
      scopedUserId != null
        ? and(
            eq(shifts.branchId, branchId),
            eq(shifts.status, "OPEN"),
            eq(shifts.userId, scopedUserId),
          )
        : and(eq(shifts.branchId, branchId), eq(shifts.status, "OPEN")),
    );
  const out: RefundDrawerCandidate[] = [];
  for (const r of rows) {
    const sid = Number(r.shiftId);
    const available = await computeDrawerCashBalance(tx, sid, r.openingBalance ?? "0");
    out.push({
      shiftId: sid,
      userId: Number(r.userId),
      userName: String(r.userName ?? ""),
      shiftType: String(r.shiftType ?? ""),
      ...(exposeCash ? { expectedCash: toDbMoney(round2(available)) } : {}),
      sufficient: available.gte(needed),
      ...(sourceShiftIds?.has(sid) ? { isSourceShift: true } : {}),
    });
  }
  return out;
}
