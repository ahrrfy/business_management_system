import { INVOICE_CHANNELS } from "@shared/invoiceChannel"; import { consignmentCreditCollectionSql } from "../services/delivery/creditCollectionTerms";
import { recipeSelectionsSchema } from "@shared/recipeVariantSelection";
import { loadLineRecipeSelections } from "../services/serviceRecipeConsumption";
import { partialReturnReceivedSql } from "../services/delivery/workflow/returnReceipt";
import {
  checkoutChargesFields,
  chargeOnlyCheckoutSchema,
  createChargeOnlyCheckout,
  checkoutChargeOptionsSchema,
  listCheckoutChargeOptions,
} from "../services/checkoutCharges";
import { failOpaque } from "../lib/opaqueFailure";
import { retryOnDeadlock } from "../lib/retryDeadlock";
import {
  hashBadgeBarcode,
  isPlaintextManagerBadgeFormat,
  matchesStoredBadgeBarcode,
} from "../lib/badgeBarcodeCrypto";
import { canonicalOperationAllowed } from "../operationAuthorization";
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { paginateKeyset, countIfOffset } from "../lib/paginateKeyset";
import { escLike } from "../lib/sqlLike";
import { digitsArabicToLatin } from "@shared/numberNormalize";
import { normalizeSearchText, tokenizeSearchQuery } from "@shared/searchNormalize";
import { stripDocPrefix } from "@shared/documentNumber";
import {
  DEAD_INVOICE_STATUSES,
  isDeadInvoiceStatus,
} from "@shared/invoiceStatus";
import { isDeadInvoice } from "@shared/predicates";
import { openBalanceExpr } from "@shared/predicates/openBalance";
import { invoiceBadDebtWrittenOffSql } from "../services/commissions/badDebtWriteOff";
import { isOpenConsignmentStatus } from "@shared/deliveryOpenParcel";
import { nextActionTerminalReason } from "@shared/nextAction";
import { moduleAccessAllowed, type PermissionMap } from "@shared/permissions";
import { appErrorMessage } from "@shared/errors";
import { canUserWaiveDeliveryFee } from "@shared/deliveryFeeCollection";
import { deriveInvoiceNextAction } from "../services/nextActionDerivation";
import { canCrossBranches } from "../lib/branchAuthority";
import { z } from "zod";
import {
  customers,
  accountingEntries,
  auditLogs,
  deliveryConsignments,
  deliveryParties,
  inventoryMovements,
  invoiceItemServiceMaterials,
  invoiceItems,
  invoices,
  onlineOrders,
  productUnits,
  productVariants,
  products,
  promotions,
  receipts,
  sadaqahInvoiceAllocations,
  salesControlRequests,
  shifts,
  workOrderMaterials,
  workOrders,
} from "../../drizzle/schema";
import { getDb } from "../db";
import { logger } from "../logger";
import { users } from "../../drizzle/schema";
import { localDayStart, localNextDayStart } from "../services/dateRange";
import { DUMMY_STORED, verifyPassword } from "../auth/password";
import {
  isAccountAuthenticationLocked,
  recordAccountAuthenticationFailure,
  clearAccountAuthenticationFailures,
} from "../services/accountAuthenticationLockout";
import { evaluateManagerApprovalAuthority } from "../services/userService";
import { noteIdempotentAuditReplay } from "../services/ambientAuditContext";
import { logAudit, logAuditTx } from "../services/auditService";
import { processPayment } from "../services/saleService";
import { loadInvoiceExchangeAudit } from "../services/sale/controlRequests";
import { applyCustomerHistoricalCreditTx, applyCustomerReceiptCreditTx,
  computeCustomerBranchScopeTx, findCustomerCreditAuditByRequestIdTx } from "../services/customerReceiptSettlement";
import { activeDeliveryInvoiceIdsTx } from "../services/delivery/guards";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../services/idempotency";
import {
  replaySalesControlRequest,
  requestSalesControl,
} from "../services/sale/controlRequests";
import { cancelSale, isUnpaidCodCancellationSource } from "../services/sale/cancel";
import { money, round2, toDbMoney } from "../services/money";
import {
  deriveWorkOrderHistoricalCostStatus,
  type WorkOrderInvoiceSpecSnapshot,
} from "@shared/workOrderInvoiceContract";
import { loadRefundCaps } from "../services/returns/refundCaps";
import { loadInvoiceExtraCharges } from "../services/invoiceExtraChargesRead";
import {
  loadInvoiceIdsWithRemainingExtraCharges,
  loadInvoiceReturnableExtraCharges,
} from "../services/returns/invoiceExtraChargesReversal";
import { loadCustomerReceiptInvoicePayments } from "../services/customerReceiptProjection";
import { OperationalApprovalRequiredError } from "@shared/operationalDecision";
import { RETURN_EXECUTED_AUDIT_ACTION } from "../services/returns/auditActions";
import { combineReturnAudits, matchReturnAudit, returnNumberFromText, returnReceiptId, SALES_RETURN_CART_RESULT_ACTION } from "../services/returns/cartAuditIdentity";
import { randomUUID } from "node:crypto";
import {
  canSeeCostForUser,
  invoiceListProcedure,
  invoiceViewProcedure,
  invoiceViewScopeForUser,
  ownerProcedure,
  returnsProcedure,
  router,
  salesCashierProcedure,
  salesCorrectionProcedure,
  salesExternalPaymentProcedure,
  salesManagerProcedure,
  salesReadProcedure,
  sellingStationProcedure,
  type InvoiceScope,
} from "../trpc";
import { switchInvoiceDeliveryMethod } from "../services/sale/deliverySwitch";
import { getInvoiceFeeHeldPreflight } from "../services/delivery/queries";
import { writeOffInvoiceBadDebt } from "../services/commissions/badDebtWriteOff";
import { invoiceBarcodeSet } from "../services/barcodeService";
import {
  nonNegMoneyString,
  percentString,
  positiveMoneyString,
} from "../lib/schemas";
import { pauseIfRetryableDbError } from "../lib/retryDup";
import { withTx } from "../services/tx";
import {
  confirmExternalPaymentAttempt,
  createConfirmedPosSale,
  initiateExternalPaymentAttempt,
  type PosExternalPaymentMethod,
} from "../services/posExternalPayment";
import {
  INBOUND_PAYMENT_DISABLED_MESSAGE,
  isInboundPaymentMethodEnabled,
} from "@shared/inboundPaymentPolicy";
import {
  managerApprovalSchema,
  type ManagerApprovalInput,
} from "@shared/managerApproval";
import { lookupInvoiceForCorrection } from "../services/sale/correctionLookup";
import { getSaleLineInsights } from "../services/pricing/lineInsights";
import { phoneSuffix10 } from "../lib/phone";
import { publishRealtimeEvent } from "../realtime";
import { REALTIME_EVENT_TYPES, type ApprovalResolvedPayload } from "@shared/realtimeEvents";

// فاتورة أمر الشغل تُنشأ عند التسليم/الإرسال، وقد ينفّذها كاشير آخر عن الذي استقبل
// الطلب. نصل الفاتورة بأمرها عبر invoiceId (علاقة 1:1) كي تبقى مرئية لصاحب الطلب
// الأصلي أيضاً، من دون توسيع كشف فواتير الموظفين الآخرين.
const workOrderInvoiceCustomer = alias(customers, "workOrderInvoiceCustomer");
const onlineOrderCustomer = alias(customers, "onlineOrderCustomer");
// ١٠/٨ — توصيل قناة المتجر: طلب المتجر بلا إرسالية (عهدته عند تأكيد المندوب) — بدونه كانت
// فاتورة متجرٍ بيد مندوب تظهر «بلا توصيل» في القائمة والفلتر. جهة الطلب لها alias مستقل.
const onlineDeliveryParty = alias(deliveryParties, "onlineDeliveryParty");
const correctionRequester = alias(users, "invoiceCorrectionRequester");
const correctionReviewer = alias(users, "invoiceCorrectionReviewer");
const correctionOriginalInvoice = alias(invoices, "invoiceCorrectionOriginal");
// حالة توصيل موحَّدة للعرض/الفلتر: الإرسالية أولاً، وإلا اشتقاق من حالة طلب المتجر المُسنَد.
const unifiedConsignmentStatus = sql<
  string | null
>`COALESCE(${deliveryConsignments.status},
  CASE WHEN ${onlineOrders.deliveryPartyId} IS NOT NULL THEN
    CASE ${onlineOrders.status}
      WHEN 'SHIPPED' THEN 'DISPATCHED'
      WHEN 'DELIVERED' THEN 'DELIVERED'
      WHEN 'CANCELLED' THEN CASE WHEN ${onlineOrders.cancelReason} IS NOT NULL THEN 'RETURNED' END
    END
  END)`;

/**
 * مسند «الرصيد المفتوح» على `invoices` بوضع `COLLECTIBLE` (المقصوص) — مصدرٌ واحدٌ لفروع
 * `balanceState` الأربعة بدل إعادة كتابة `total − paidAmount − returnedTotal` في كلٍّ منها.
 * كانت مكتوبةً بيدٍ أربع مرّاتٍ في دالّةٍ واحدة، ثلاثٌ متطابقةٌ والرابع ناقصُ طرفٍ — وهو
 * بالضبط نوعُ الاختلاف الذي لا يراه أحدٌ حتى ينحرف.
 * (كائنُ `SQL` غيرُ قابلٍ للتغيير فيصحّ تشاركُه بين الاستعلامات — نظير `unifiedConsignmentStatus`.)
 */
const INVOICE_GOODS_OPEN_BALANCE = sql<string>`GREATEST(${openBalanceExpr(
  {
    total: invoices.total,
    paidAmount: invoices.paidAmount,
    returnedTotal: invoices.returnedTotal,
  },
  "COLLECTIBLE",
)} - ${invoiceBadDebtWrittenOffSql(invoices.id)}, 0)`;
const INVOICE_OPEN_BALANCE = sql`(${INVOICE_GOODS_OPEN_BALANCE} + COALESCE((SELECT SUM(GREATEST(0, fc.amount - fc.paidAmount)) FROM fulfillmentCharges fc WHERE fc.invoiceId = ${invoices.id} AND fc.status IN ('APPROVED', 'COMPLETED')), 0))`;

// تحصين verifyManagerApproval ضدّ تخمين كلمة المرور:
// (١) حدّ معدّل بالبريد المُحاوَل: ≤ ٥ محاولات / ٦٠ ثانية.
// (٢) توقيت ثابت: نُجبر الاستجابة على ≥٣٠٠ms (ولو فشلت سريعاً) لتفادي timing attacks
//     التي تكشف هل البريد موجود (verifyPassword لا يُستدعى لو غاب الحساب).
// (٣) كل محاولة فاشلة تُسجَّل في auditLogs (auth.creditOverride.fail).
// (٤) الـlogger يَلتقطها لاحقاً للتنبيه.
const MGR_APPROVAL_MAX = 5;
const MGR_APPROVAL_WINDOW_MS = 60_000;
const MGR_APPROVAL_MIN_RESPONSE_MS = 300;
const mgrApprovalAttempts = new Map<string, number[]>();

// مكنسة دورية تُجلي المفاتيح التي صارت كل محاولاتها أقدم من النافذة (تمنع تسرّب الذاكرة
// عند تدفّق إيميلات مختلفة). .unref?.() كي لا يَمنع المؤقّت إغلاق العملية.
setInterval(() => {
  const now = Date.now();
  mgrApprovalAttempts.forEach((times, key) => {
    const fresh = times.filter((t) => now - t < MGR_APPROVAL_WINDOW_MS);
    if (fresh.length === 0) mgrApprovalAttempts.delete(key);
    else if (fresh.length !== times.length) mgrApprovalAttempts.set(key, fresh);
  });
}, MGR_APPROVAL_WINDOW_MS).unref?.();

function _trackMgrAttempt(key: string): boolean {
  const now = Date.now();
  const normalizedKey = key.trim().toLowerCase();
  const arr = (mgrApprovalAttempts.get(normalizedKey) ?? []).filter(
    (t) => now - t < MGR_APPROVAL_WINDOW_MS,
  );
  arr.push(now);
  mgrApprovalAttempts.set(normalizedKey, arr);
  return arr.length <= MGR_APPROVAL_MAX;
}

export function _clearMgrAttempt(key: string): void {
  const normalizedKey = key.trim().toLowerCase();
  mgrApprovalAttempts.delete(normalizedKey);
}

export function _clearAllMgrAttempts(): void {
  mgrApprovalAttempts.clear();
}

/** يتحقّق من هوية مدير (باركود الشارة أو PIN أو بريد + كلمة مرور) لاعتماد العمليات الحساسة. يعيد معرّف المدير.
 *  مُحصَّن: rate limit لكل معرّف/باركود، توقيت ثابت ≥٣٠٠ms، وكل فشل يُسجَّل في auditLogs.
 *  عزل الفرع: admin يَعبر دائماً؛ manager يَجب أن يكون مدير نفس الفرع المُمرَّر (branchId).
 *  فصل المهام: يمنع الاعتماد الذاتي (SOD-03). */
export async function verifyManagerApproval(
  approval: ManagerApprovalInput,
  ctx: { user: { id: number; branchId?: number | null } },
  branchId?: number,
): Promise<number> {
  const start = Date.now();
  const db = getDb();
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "قاعدة البيانات غير متاحة",
    });
  }

  let attemptKey = "";
  let targetMgrKey: string | null = null;
  const actorKey = ctx.user?.id ? `actor:${ctx.user.id}` : "";
  let method: "BARCODE" | "PIN" | "PASSWORD" = "PASSWORD";
  let u: typeof users.$inferSelect | undefined;
  let ok = false;
  let failureReason = "invalid_credentials";

  const appRec = approval as Record<string, string | undefined>;
  const explicitMethod = appRec.method as
    | "BARCODE"
    | "PIN"
    | "PASSWORD"
    | undefined;
  const hasBarcode = Boolean(appRec.barcode?.trim());
  const hasPin = Boolean(appRec.pin?.trim());
  const hasPassword = Boolean(appRec.password);

  // المسار الأول: مسح باركود الشارة المخصص
  if (explicitMethod === "BARCODE" || (!explicitMethod && hasBarcode)) {
    method = "BARCODE";
    const rawBarcode = (appRec.barcode ?? "").trim();
    // استخلاص رمز الباركود القياسي في حال وجود بادئات أو لواحق من قارئات الباركود
    const cleanMatch = rawBarcode.match(/MGR-\d+-\d+/i);
    const barcode = cleanMatch ? cleanMatch[0].toUpperCase() : rawBarcode;

    if (!barcode) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "رمز الباركود مطلوب",
          why: "لم يتم تقديم رمز باركود صالح للاعتماد",
          doThis: "امسح شارة مدير صالحة وأعد المحاولة",
        }),
      });
    }

    attemptKey = `barcode:${barcode.toLowerCase()}`;
    const mgrMatch = barcode.match(/^MGR-(\d+)-/i);
    if (mgrMatch) {
      targetMgrKey = `barcode:mgr:${mgrMatch[1]}`;
    }

    // فحص حد المعدل عبر جميع النواقل (الرمز المحدد، والمدير المستهدف، والمستخدم الطالب)
    const keysToTrack = [attemptKey];
    if (targetMgrKey) keysToTrack.push(targetMgrKey);
    if (actorKey) keysToTrack.push(actorKey);

    let isRateLimited = false;
    for (const k of keysToTrack) {
      if (!_trackMgrAttempt(k)) isRateLimited = true;
    }

    if (isRateLimited) {
      await logAudit(ctx as any, {
        action: "sale.creditOverride.rateLimited",
        entityType: "user",
        outcome: "FAILURE",
        newValue: {
          method,
          targetMgrKey: targetMgrKey ?? null,
          attempts: mgrApprovalAttempts.get(attemptKey)?.length ?? 0,
        },
      });
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: appErrorMessage({
          what: "محاولات كثيرة جداً لاعتماد المدير",
          why: "تجاوزت الحد المسموح للمحاولات المتتالية",
          doThis: "انتظر دقيقة كاملة قبل إعادة المحاولة",
        }),
      });
    }

    if (isPlaintextManagerBadgeFormat(barcode)) {
      const badgeHash = hashBadgeBarcode(barcode);
      const candidates = await db
        .select()
        .from(users)
        .where(inArray(users.badgeBarcode, [badgeHash, barcode]))
        .limit(2);
      u = candidates.find((row) => matchesStoredBadgeBarcode(row.badgeBarcode, barcode));
    }
    if (u && isAccountAuthenticationLocked(u)) {
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: appErrorMessage({
          what: "محاولات كثيرة جداً لاعتماد المدير",
          why: "تم قفل حساب المدير مؤقتاً بسبب تكرار المحاولات الخاطئة عبر خوادم النظام",
          doThis: "انتظر ١٥ دقيقة أو راجع مسؤول النظام لإلغاء القفل",
        }),
      });
    }
    const eligibility = u ? await evaluateManagerApprovalAuthority(u) : { eligible: false };
    const isManagerOrOwner = eligibility.eligible;
    ok = Boolean(u && u.isActive !== false && isManagerOrOwner);
    if (!u) {
      failureReason = "invalid_or_expired_barcode";
    } else if (u.isActive === false) {
      failureReason = "inactive";
    } else if (!isManagerOrOwner) {
      failureReason = eligibility.reason ?? "not_manager";
    }
  }
  // المسار الثاني: اسم المستخدم / البريد + رمز PIN المخصص
  else if (explicitMethod === "PIN" || (!explicitMethod && hasPin)) {
    method = "PIN";
    const ident = (
      appRec.identifier ||
      appRec.username ||
      appRec.email ||
      ""
    ).trim();
    const pinVal = (appRec.pin ?? "").trim();

    if (!ident || !pinVal) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "بيانات اعتماد PIN غير مكتملة",
          why: "يلزم إدخال اسم المستخدم أو البريد ورمز PIN المخصص",
          doThis: "أدخل اسم المستخدم ورمز PIN المخصص وأعد المحاولة",
        }),
      });
    }

    attemptKey = `pin:${ident.toLowerCase()}`;

    const keysToTrack = [attemptKey];
    if (actorKey) keysToTrack.push(actorKey);

    let isRateLimited = false;
    for (const k of keysToTrack) {
      if (!_trackMgrAttempt(k)) isRateLimited = true;
    }

    if (isRateLimited) {
      await logAudit(ctx as any, {
        action: "sale.creditOverride.rateLimited",
        entityType: "user",
        outcome: "FAILURE",
        newValue: {
          method,
          identifier: ident,
          attempts: mgrApprovalAttempts.get(attemptKey)?.length ?? 0,
        },
      });
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: appErrorMessage({
          what: "محاولات كثيرة جداً لاعتماد المدير",
          why: "تجاوزت الحد المسموح للمحاولات المتتالية",
          doThis: "انتظر دقيقة كاملة قبل إعادة المحاولة",
        }),
      });
    }

    if (ident) {
      const lookup = ident.toLowerCase();
      const isEmail = ident.includes("@");
      u = (
        await db
          .select()
          .from(users)
          .where(
            isEmail
              ? eq(users.email, lookup)
              : or(eq(users.username, lookup), eq(users.username, ident)),
          )
          .limit(1)
      )[0];
    }

    if (u && isAccountAuthenticationLocked(u)) {
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: appErrorMessage({
          what: "محاولات كثيرة جداً لاعتماد المدير",
          why: "تم قفل حساب المدير مؤقتاً بسبب تكرار المحاولات الخاطئة عبر خوادم النظام",
          doThis: "انتظر ١٥ دقيقة أو راجع مسؤول النظام لإلغاء القفل",
        }),
      });
    }

    const hasPinHash = Boolean(u?.pinHash);
    const verifiedPin = await verifyPassword(pinVal, u?.pinHash ?? DUMMY_STORED);
    const pinMatch = Boolean(u && hasPinHash && verifiedPin);
    const eligibility = u ? await evaluateManagerApprovalAuthority(u) : { eligible: false };
    const isManagerOrOwner = eligibility.eligible;
    ok = Boolean(
      u &&
      u.isActive !== false &&
      pinMatch &&
      isManagerOrOwner,
    );
    if (!u) {
      failureReason = "no_user";
    } else if (u.isActive === false) {
      failureReason = "inactive";
    } else if (!isManagerOrOwner) {
      failureReason = eligibility.reason ?? "not_manager";
    } else if (!u.pinHash) {
      failureReason = "no_pin_configured";
    } else if (!pinMatch) {
      failureReason = "wrong_pin";
    }
  }
  // المسار الثالث: اسم المستخدم (أو البريد) وكلمة المرور
  else if (explicitMethod === "PASSWORD" || (!explicitMethod && hasPassword)) {
    method = "PASSWORD";
    const rawIdent = (
      appRec.identifier ||
      appRec.username ||
      appRec.email ||
      ""
    ).trim();
    const lookup = rawIdent.toLowerCase();
    const pwd = appRec.password ?? "";

    if (!rawIdent || !pwd) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "بيانات اعتماد كلمة المرور غير مكتملة",
          why: "يلزم إدخال اسم المستخدم (أو البريد الإلكتروني) وكلمة المرور",
          doThis: "أدخل اسم مستخدم المدير وكلمة المرور وأعد المحاولة",
        }),
      });
    }

    attemptKey = `pwd:${lookup}`;

    const keysToTrack = [attemptKey];
    if (actorKey) keysToTrack.push(actorKey);

    let isRateLimited = false;
    for (const k of keysToTrack) {
      if (!_trackMgrAttempt(k)) isRateLimited = true;
    }

    if (isRateLimited) {
      await logAudit(ctx as any, {
        action: "sale.creditOverride.rateLimited",
        entityType: "user",
        outcome: "FAILURE",
        newValue: {
          method,
          identifier: lookup,
          attempts: mgrApprovalAttempts.get(attemptKey)?.length ?? 0,
        },
      });
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: appErrorMessage({
          what: "محاولات كثيرة جداً لاعتماد المدير",
          why: "تجاوزت الحد المسموح للمحاولات المتتالية",
          doThis: "انتظر دقيقة كاملة قبل إعادة المحاولة",
        }),
      });
    }

    const isEmail = rawIdent.includes("@");
    u = (
      await db
        .select()
        .from(users)
        .where(
          isEmail
            ? eq(users.email, lookup)
            : or(eq(users.username, lookup), eq(users.username, rawIdent)),
        )
        .limit(1)
    )[0];

    if (u && isAccountAuthenticationLocked(u)) {
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: appErrorMessage({
          what: "محاولات كثيرة جداً لاعتماد المدير",
          why: "تم قفل حساب المدير مؤقتاً بسبب تكرار المحاولات الخاطئة عبر خوادم النظام",
          doThis: "انتظر ١٥ دقيقة أو راجع مسؤول النظام لإلغاء القفل",
        }),
      });
    }

    const hasPasswordHash = Boolean(u?.passwordHash);
    const verifiedPwd = await verifyPassword(pwd, u?.passwordHash ?? DUMMY_STORED);
    const pwdMatch = Boolean(u && hasPasswordHash && verifiedPwd);
    const eligibility = u ? await evaluateManagerApprovalAuthority(u) : { eligible: false };
    const isManagerOrOwner = eligibility.eligible;
    ok = Boolean(
      u &&
      u.isActive !== false &&
      pwdMatch &&
      isManagerOrOwner,
    );
    if (!u) {
      failureReason = "no_user";
    } else if (u.isActive === false) {
      failureReason = "inactive";
    } else if (!pwdMatch) {
      failureReason = "wrong_password_or_role";
    } else if (!isManagerOrOwner) {
      failureReason = eligibility.reason ?? "wrong_password_or_role";
    }
  } else {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "بيانات اعتماد المدير غير مكتملة",
        why: "يلزم مسح باركود الشارة أو إدخال الـ PIN أو كلمة المرور",
        doThis: "امسح شارة مدير أو أدخل بيانات اعتماده",
      }),
    });
  }

  // ثبّت الحدّ الأدنى للوقت قبل الإرجاع (يَمنع timing attack).
  const elapsed = Date.now() - start;
  if (elapsed < MGR_APPROVAL_MIN_RESPONSE_MS) {
    await new Promise((r) =>
      setTimeout(r, MGR_APPROVAL_MIN_RESPONSE_MS - elapsed),
    );
  }

  if (!ok || !u) {
    if (u) {
      await recordAccountAuthenticationFailure(u.id);
    }
    await logAudit(ctx as any, {
      action: "sale.creditOverride.fail",
      entityType: "user",
      entityId: u?.id ?? null,
      outcome: "FAILURE",
      newValue: {
        method,
        identifier: attemptKey,
        reason: failureReason,
      },
    });

    let msg =
      "موافقة المدير غير صالحة (تأكّد من اسم المستخدم أو البريد وكلمة المرور وأنّ الحساب مدير مفعّل).";
    if (method === "BARCODE") {
      msg =
        "رمز باركود المدير غير صالح (تأكّد من مسح شارة مدير صالحة لهذا الفرع ومفعّلة).";
    } else if (method === "PIN") {
      // رسالة موحّدة دائماً لإغلاق oracle كشف وجود PIN مُعيَّن من عدمه.
      msg = "رمز PIN للمدير غير صحيح (تأكّد من اسم المستخدم والرمز المخصص).";
    }
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "موافقة المدير غير مقبولة",
        why: msg,
        doThis: "تأكد من شارة أو بيانات مدير معتمد للفرع وأعد المحاولة",
      }),
    });
  }

  // SOD-03 (فصل المهام): لا يجوز للمستخدم اعتماد عمليته بنفسه (كاشير بدور مدير يُدخل بيانات نفسه).
  if (Number(u.id) === Number(ctx.user.id) && u.isOwner !== true) {
    await logAudit(ctx as any, {
      action: "sale.creditOverride.fail",
      entityType: "user",
      entityId: u.id,
      outcome: "FAILURE",
      newValue: { method, identifier: attemptKey, reason: "self_approval" },
    });
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "لا يجوز اعتماد عمليتك بنفسك",
        why: "سياسة فصل المهام (SOD-03) تمنع الاعتماد الذاتي للعمليات المالية",
        doThis: "اطلب من مدير آخر اعتماد هذه العملية",
      }),
    });
  }

  // عزل الفرع: admin/owner يَعبران؛ أي معتمد غير عابر للفروع يَجب أن يَخدم فرع الفاتورة نفسه.
  if (
    u.isOwner !== true &&
    u.role !== "admin" &&
    branchId != null &&
    (u.branchId == null || Number(u.branchId) !== branchId)
  ) {
    await logAudit(ctx as any, {
      action: "sale.creditOverride.fail",
      entityType: "user",
      entityId: u.id,
      outcome: "FAILURE",
      newValue: {
        method,
        identifier: attemptKey,
        reason: "cross_branch",
        approverBranchId: u.branchId,
        saleBranchId: branchId,
      },
    });
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "المعتمد ليس مدير هذا الفرع",
        why: "حساب المدير مرتبط بفرع آخر ولا يملك صلاحية الاعتماد في هذا الفرع",
        doThis: "اطلب الاعتماد من مدير هذا الفرع أو من مسؤول عام",
      }),
    });
  }

  // M (تَدقيق ٢٣/٦/٢٦): admin عابر-الفرع يَجتاز بلا تَوثيق صريح ⇒ نَسجّل سطر تَدقيق مُكثَّف
  if (
    u.role === "admin" &&
    branchId != null &&
    u.branchId != null &&
    Number(u.branchId) !== branchId
  ) {
    await logAudit(ctx as any, {
      action: "sale.creditOverride.adminCrossBranch",
      entityType: "user",
      entityId: u.id,
      newValue: {
        method,
        identifier: attemptKey,
        approverBranchId: u.branchId,
        saleBranchId: branchId,
        saleActorId: ctx.user.id,
      },
    });
  }

  // توثيق نجاح الاعتماد في سجل التدقيق
  await logAudit(ctx as any, {
    action: "sale.creditOverride.success",
    entityType: "user",
    entityId: u.id,
    outcome: "SUCCESS",
    newValue: {
      method,
      approverId: u.id,
      approverName: u.name,
      approverRole: u.role,
      branchId: branchId ?? u.branchId,
    },
  });

  _clearMgrAttempt(attemptKey);
  if (targetMgrKey) _clearMgrAttempt(targetMgrKey);
  if (actorKey) _clearMgrAttempt(actorKey);
  await clearAccountAuthenticationFailures(u.id);

  return Number(u.id);
}

const method = z.enum(["CASH", "CARD", "CHECK", "TRANSFER", "WALLET"]);
const posPaymentMethod = z.enum([
  "CASH",
  "CARD",
  "CHECK",
  "TRANSFER",
  "WALLET",
  "TELECOM",
]);
const externalMethod = z.enum([
  "CARD",
  "CHECK",
  "TRANSFER",
  "WALLET",
  "TELECOM",
]);
const posCashPaymentMethod = posPaymentMethod
  .refine(isInboundPaymentMethodEnabled, {
    message: INBOUND_PAYMENT_DISABLED_MESSAGE,
  })
  .transform((value) => value as "CASH" | "CARD");
const tier = z.enum(["RETAIL", "WHOLESALE", "GOVERNMENT"]);
// تاريخ فلترة YYYY-MM-DD (فلاتر الفترات الخادمية — لا فلترة محلية تُخفي صفحات الخادم).
const ymd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح (YYYY-MM-DD)");
// قيمة override/خصم: مالية غير سالبة (٢ منزلتان) — nonNegMoneyString المركزية (سدّ تكرار schemas).
const lineSchema = z.object({
  variantId: z.number().int().positive(),
  productUnitId: z.number().int().positive(),
  // تدقيق ٣/٨: سقف علويّ (١ مليون) — بلا حدّ، كمية بـ٢٠ خانة تفيض MAX_SAFE_INTEGER/BIGINT بعد
  // ×conversionFactor في convertToBaseQuantity (اتساقٌ مع سقف openingStock). أطول من ٧ خانات صحيحة مرفوض.
  quantity: z
    .string()
    .regex(/^\d+(\.\d{1,3})?$/, "كمية غير صالحة (موجبة، ثلاث منازل)")
    .refine(
      (s) => Number(s) > 0 && Number(s) <= 1_000_000,
      "الكمية خارج المدى المسموح",
    ),
  unitPriceOverride: nonNegMoneyString.optional(),
  discountPercent: z
    .string()
    .regex(/^\d+(\.\d{1,2})?$/, "نسبة خصم غير صالحة")
    .optional(),
  discountAmount: nonNegMoneyString.optional(),
  // promotions v2 (٨/٧/٢٦): معرّف العرض الذي عرضه POS للعميل — الخادم يتحقّق (idempotent)
  // ويُخزّن promotionId + promotionDiscount على invoiceItem. إن اختلف عن حلّ الخادم ⇒ يعامل كيدوي.
  promotionId: z.number().int().positive().optional(),
  promotionDiscount: nonNegMoneyString.optional(),
  cashierDiscountAmount: nonNegMoneyString.optional(),
  // هدايا الفاتورة (0149): وسمُ سطرٍ مُهدىً. الخادم يُصفّر سعره وخصمه بنفسه ويُرحّل تكلفته قيدَ
  // GIFT_OUT — فالشاشة تُعلن النيّة فقط، ولا تُملي مبلغاً.
  isGift: z.boolean().optional(),
  recipeSelections: recipeSelectionsSchema.optional(),
});

// مخطط فلترة قائمة المبيعات — مشترك بين list و listSummary (نفس الفلاتر حتماً).
// S3 (٣٠/٦): cursor اختياري للترقيم keyset — عمق O(log n) بدل OFFSET الأُسّي.
// إن مُرّر cursor، يُقيَّد `id < cursor` ويُتجاهل offset؛ وإلّا يبقى OFFSET للتوافق.
const salesListInput = z
  .object({
    // تدقيق ٣/٨: سقف صريح — كانت `z.number()` عارية تصل `.limit()` بلا قصّ (paginateKeyset لا يقصّها)
    // ⇒ `limit: 1e8` يحاول جلب ملايين الصفوف للذاكرة (DoS)، وقيمة سالبة/عشرية ⇒ خطأ MySQL/500.
    limit: z.number().int().positive().max(500).default(50),
    offset: z.number().int().min(0).max(1_000_000).default(0),
    cursor: z.number().int().positive().optional(),
    // فلترة خادمية بالفترة (invoiceDate) والحالة والعميل.
    from: ymd.optional(),
    to: ymd.optional(),
    status: z
      .enum([
        "PENDING",
        "CONFIRMED",
        "PAID",
        "PARTIALLY_PAID",
        "CANCELLED",
        "RETURNED",
        "SUPERSEDED",
      ])
      .optional(),
    sourceType: z.enum(["POS", "ONLINE", "ORDER", "WORKORDER"]).optional(),
    /** قناة الإصدار — مرآة `INVOICE_CHANNELS` المشتركة (المحطّة لا المصدر الخام). */
    channel: z.enum(INVOICE_CHANNELS).optional(),
    balanceState: z
      .enum(["DEPOSIT_DUE", "OUTSTANDING", "UNPAID", "SETTLED"])
      .optional(),
    customerId: z.number().int().positive().optional(),
    salespersonId: z.number().int().positive().optional(),
    // فلترة بطريقة الدفع (invoices.paymentMethod — نفس مصدر عمود «طريقة الدفع» في الشاشة).
    // الحاجة التشغيلية: مطابقة يوم البطاقات مع كشف جهاز الدفع تتطلّب حصر فواتير CARD.
    // ش٥ (V19): TELECOM في **فلتر القراءة** فقط — الكتابة (create/pay) تبقى بلا رصيد زين
    // (مقصورٌ على محطة الاستقبال خلف ضوابطها)، لكن فواتيرها تُفلتَر وتُقرأ من هنا.
    // "NONE" = آجل (`paymentMethod IS NULL`) — الفاتورة الآجلة تُخزَّن بلا طريقة أصلاً، فكانت
    // خارج كل تركيبات هذا الفلتر: تفلتر الطرق الأربع واحدةً واحدة فلا يبلغ مجموعها الإجمالي،
    // والفارق (كلّ الذمم + كلّ COD المحصَّل) غير قابل للعرض إطلاقاً. النمط مأخوذٌ حرفياً من
    // `reports.salesReport` الذي يملكه منذ البداية ولم يُنقَل إلى الشاشة الأكثر استعمالاً.
    paymentMethod: z
      .enum([
        "CASH",
        "CARD",
        "CHECK",
        "TRANSFER",
        "WALLET",
        "TELECOM",
        "MIXED",
        "NONE",
      ])
      .optional(),
    // فرع صريح للمرتفعين (admin/manager عابرَي الفروع) — يُفعَّل فقط حين scopedBranchId فارغ؛
    // غير المرتفع يبقى محصوراً بفرعه مهما أرسل (انظر buildSalesListConds).
    branchId: z.number().int().positive().optional(),
    // فلترة بفواتير وردية بعينها — لتحقيق فروقات الوردية النقدية من سجلّ الورديات (Shifts.tsx).
    shiftId: z.number().int().positive().optional(),
    // بحث نصّي خادميّ: رقم الفاتورة أو اسم العميل. كان البحث محلّياً على الصفحة المُحمَّلة وحدها
    // (سقف ٢٠٠) ⇒ فاتورة أقدم تُعطي «لا نتائج» وهي موجودة. خادميّ ⇒ يطال كل المطابق للفلتر.
    q: z.string().trim().min(1).optional(),
    // فلتر التوصيل (٩/٨): فاتورة COD بيد مندوب كانت تظهر «معلّقة/عميل نقدي» كأي بيع، ولا سبيل
    // لمحاسبٍ لحصر «فواتير بيد المناديب غير المحصَّلة» من أي شاشة. OPEN=بالطريق، SETTLED=سُلِّمت
    // أو أُغلقت بشطب موجَّه، RETURNED=أُرجعت، ANY=لها إرسالية، NONE=بلا توصيل.
    delivery: z.enum(["ANY", "OPEN", "SETTLED", "RETURNED", "NONE"]).optional(),
    deliveryPartyId: z.number().int().positive().optional(),
    variantId: z.number().int().positive().optional(),
    productId: z.number().int().positive().optional(),
  })
  .optional();

type SalesListInput = z.infer<typeof salesListInput>;

/** يبني شروط WHERE لقائمة المبيعات — مستخدم في list و listSummary معاً
 *  ⇒ يضمن تطابق الفلترة بينهما للأبد (نفس عزل الفرع ونفس الحدّ نصف المفتوح [from, to+يوم)). */
export function buildSalesListConds(
  input: SalesListInput,
  scopedBranchId: number | null,
  scopedOwnerId: number | null = null,
  /**
   * نطاق القناة (١٨/٨) — مرآةُ `sales.get` على القائمة: نطاقُ الاستقبال/الطباعة يرى فواتير
   * محطّته وحدها. يتطلّب `leftJoin(shifts)` في كل مستهلك (كما يتطلّب عزلُ الموظف join أوامر
   * الشغل). `sales` (وغيابُ القيمة) = بلا حصر قناة — سلوك ما قبل التغيير حرفياً.
   */
  invoiceListScope: InvoiceScope | null = null,
) {
  const conds = [];
  if (scopedBranchId) conds.push(eq(invoices.branchId, scopedBranchId));
  if (invoiceListScope === "reception") {
    conds.push(
      or(
        eq(shifts.shiftType, "RECEPTION"),
        // فاتورة تسليم/إرسال أُنشئت بلا وردية استقبال مفتوحة (deliver.ts/dispatch.ts يختمان
        // NULL عندئذٍ) — كانت تسقط من نطاق الاستقبال كلّياً رغم أنّها فاتورةُ طلبه.
        and(isNull(invoices.shiftId), eq(invoices.sourceType, "WORKORDER")),
      )!,
    );
  } else if (invoiceListScope === "print") {
    conds.push(eq(shifts.shiftType, "PRINT_SERVICES"));
  }
  // فلتر الفرع الصريح — else حتماً: العزل الحاكم (scopedBranchId) مقدَّم دائماً، فلا يستطيع
  // غير المرتفع توسيع نطاقه بإرسال branchId مغاير (يُتجاهَل مدخله بصمت ويبقى محصوراً بفرعه).
  else if (input?.branchId) conds.push(eq(invoices.branchId, input.branchId));
  // عزل الموظف: يرى الموظف فواتيره التي أنشأها، وفواتير أوامر الشغل التي استقبلها
  // ولو أصدرها/أرسلها لاحقاً كاشير آخر. علاقة workOrders.invoiceId فريدة 1:1، لذلك
  // لا توسّع هذا الاستثناء إلى أي فاتورة لا تخص طلبه ولا تكرّر صفوف القائمة.
  // كل مستهلك لهذا الشرط يضم leftJoin(workOrders, workOrders.invoiceId = invoices.id).
  if (scopedOwnerId != null) {
    const ownerOrReceptionOrder = or(
      eq(invoices.createdBy, scopedOwnerId),
      eq(workOrders.createdBy, scopedOwnerId),
    );
    // مدخلا or ثابتان هنا، لكن تعريف Drizzle العام يسمح بقائمة فارغة.
    conds.push(ownerOrReceptionOrder!);
  }
  // نصف مفتوح [from, to+يوم) بمنتصف ليلٍ محلي (Date("YYYY-MM-DD") = UTC ⇒ انزياح +03:00).
  if (input?.from)
    conds.push(gte(invoices.invoiceDate, localDayStart(input.from)));
  if (input?.to)
    conds.push(lt(invoices.invoiceDate, localNextDayStart(input.to)));
  if (input?.status) conds.push(eq(invoices.status, input.status));
  else conds.push(ne(invoices.status, "SUPERSEDED"));
  if (input?.sourceType) conds.push(eq(invoices.sourceType, input.sourceType));
  // فلتر القناة (١٩/٨) — مرآة `deriveInvoiceChannel` المشتركة حرفيّاً. يُطبّق خادميّاً
  // لا في الصفحة وحدها، وإلّا كذب العدّاد والمجاميع (يرشّح ما في الصفحة لا ما في المدى).
  if (input?.channel) {
    const workOrderSourced = inArray(invoices.sourceType, [
      "WORKORDER",
      "ORDER",
    ]);
    switch (input.channel) {
      case "RECEPTION":
        conds.push(or(workOrderSourced, eq(shifts.shiftType, "RECEPTION"))!);
        break;
      case "PRINT":
        // أمر الشغل استقبالٌ مهما كانت وردية مُسلّمه — مطابقةً للاشتقاق المشترك.
        conds.push(
          and(not(workOrderSourced), eq(shifts.shiftType, "PRINT_SERVICES"))!,
        );
        break;
      case "STORE":
        conds.push(eq(invoices.sourceType, "ONLINE"));
        break;
      case "RETAIL":
        conds.push(
          and(
            eq(invoices.sourceType, "POS"),
            or(isNull(shifts.shiftType), eq(shifts.shiftType, "RETAIL"))!,
          )!,
        );
        break;
      default:
        // OTHER: ليس POS ولا أمر شغل ولا متجراً.
        conds.push(
          not(
            inArray(invoices.sourceType, [
              "POS",
              "ONLINE",
              "WORKORDER",
              "ORDER",
            ]),
          ),
        );
    }
  }
  if (input?.variantId) {
    conds.push(
      sql`EXISTS (SELECT 1 FROM \`invoiceItems\` ii WHERE ii.\`invoiceId\` = ${invoices.id} AND ii.\`variantId\` = ${input.variantId})`,
    );
  } else if (input?.productId) {
    conds.push(
      sql`EXISTS (SELECT 1 FROM \`invoiceItems\` ii INNER JOIN \`productVariants\` pv ON pv.\`id\` = ii.\`variantId\` WHERE ii.\`invoiceId\` = ${invoices.id} AND pv.\`productId\` = ${input.productId})`,
    );
  }
  if (input?.paymentMethod) {
    const pm = input.paymentMethod;
    if (pm === "NONE") {
      conds.push(
        and(
          isNull(invoices.paymentMethod),
          or(
            sql`CAST(${invoices.paidAmount} AS DECIMAL(15,2)) = 0`,
            sql`${INVOICE_OPEN_BALANCE} > 0`,
          )!,
        )!,
      );
    } else if (pm === "MIXED") {
      conds.push(eq(invoices.paymentMethod, "MIXED"));
    } else {
      conds.push(
        sql`(
          ${invoices.paymentMethod} = ${pm}
          OR EXISTS (
            SELECT 1 FROM \`receipts\` r_pm
            WHERE r_pm.\`invoiceId\` = ${invoices.id}
              AND r_pm.\`direction\` = 'IN'
              AND r_pm.\`receiptStatus\` = 'COMPLETED'
              AND r_pm.\`receiptApprovalStatus\` = 'APPROVED'
              AND r_pm.\`paymentMethod\` = ${pm}
              AND (r_pm.\`referenceNumber\` IS NULL OR r_pm.\`referenceNumber\` NOT LIKE 'DLV-FEE-%')
          )
          OR EXISTS (
            SELECT 1 FROM \`orderPayments\` op_pm
            WHERE op_pm.\`orderPayKind\` = 'APPLICATION'
              AND op_pm.\`orderPayMethod\` = ${pm}
              AND (
                (op_pm.\`orderPayAppliedKind\` = 'INVOICE' AND op_pm.\`appliedId\` = ${invoices.id})
                OR (op_pm.\`orderPayAppliedKind\` = 'WORKORDER' AND ${workOrders.id} IS NOT NULL AND op_pm.\`appliedId\` = ${workOrders.id})
              )
          )
        )`,
      );
    }
  }
  // أربعةُ فروعٍ كانت تكتب المسند بيدها؛ صارت تستهلك `INVOICE_OPEN_BALANCE` (وضع `COLLECTIBLE`)
  // لأنّ سؤال الفروع الأربعة واحد: «كم يصحّ أن نطالب به الآن؟».
  // ⚠️ القصُّ لا يغيّر أيّ صفٍّ هنا لأنّ المقارنة تليه مباشرةً: `GREATEST(x,0) > 0 ≡ x > 0`
  // و`GREATEST(x,0) <= 0 ≡ x <= 0` — التوحيد شكليٌّ لا سلوكيّ، مقصودٌ أن يبقى كذلك.
  if (input?.balanceState === "DEPOSIT_DUE") {
    conds.push(inArray(invoices.sourceType, ["ORDER", "WORKORDER"]));
    conds.push(sql`CAST(${invoices.paidAmount} AS DECIMAL(15,2)) > 0`);
    // ⚠️ هذا الفرعُ وحدَه **بلا** `notInArray(status, DEAD_INVOICE_STATUSES)` بينما إخوته
    // الثلاثة يحملونه. لم يُضَف هنا عمداً: إضافتُه تغييرُ سلوكٍ (صفوفٌ تختفي من فلتر «عربونٌ
    // مستحقّ تكملته») يقرّره المالك لا توحيدُ مسند.
    // والفجوةُ **أضيقُ ممّا تبدو**: الشرطان أعلاه (`paidAmount > 0` و«المسند > 0») يُسقطان
    // `SUPERSEDED` حتماً (`sale/correct.ts` يُصفّر `paidAmount` و`returnedTotal` معاً)
    // ويُسقطان `RETURNED` (المسند يصير سالبَ المقبوض). و`sale/cancel.ts` يرفع `returnedTotal`
    // إلى ما تبقّى من قيمة البيع فيصير المسند سالباً أيضاً — فما يعبر فعلاً حالاتٌ حافّة
    // لا مسارٌ شائع. راجع جرد الانحراف (ب) في `openBalance.ts`.
    conds.push(sql`${INVOICE_OPEN_BALANCE} > 0`);
  } else if (input?.balanceState === "OUTSTANDING") {
    conds.push(sql`${INVOICE_OPEN_BALANCE} > 0`);
    conds.push(notInArray(invoices.status, [...DEAD_INVOICE_STATUSES]));
  } else if (input?.balanceState === "UNPAID") {
    // كان المسند هنا ناقصَ طرفٍ (`total − returnedTotal` بلا `− paidAmount`) ومكافئاً حسابياً
    // **فقط** لاقترانه بشرط `paidAmount = 0` في السطر الذي قبله. المكافأةُ هشّة: من يحذف الشرط
    // أو يعيد ترتيب السطرين يكسر المعنى بلا أن يلمس المسند. المسندُ الكامل يُغني عن الاقتران —
    // وبما أنّ `CAST(paidAmount) = 0` مضمونٌ في نفس الـ`AND`، الرقمُ الناتج لم يتغيّر.
    conds.push(sql`CAST(${invoices.paidAmount} AS DECIMAL(15,2)) = 0`);
    conds.push(sql`${INVOICE_OPEN_BALANCE} > 0`);
    conds.push(notInArray(invoices.status, [...DEAD_INVOICE_STATUSES]));
  } else if (input?.balanceState === "SETTLED") {
    conds.push(sql`${INVOICE_OPEN_BALANCE} <= 0`);
    conds.push(notInArray(invoices.status, [...DEAD_INVOICE_STATUSES]));
  }
  if (input?.customerId) {
    conds.push(
      sql`(${invoices.customerId} = ${input.customerId} OR (${invoices.customerId} IS NULL AND ${workOrders.customerId} = ${input.customerId}))`,
    );
  }
  if (input?.shiftId) conds.push(eq(invoices.shiftId, input.shiftId));
  // ⚠️ فلترا التوصيل يتطلّبان join على deliveryConsignments **وonlineOrders** في كل مستهلك
  // لهذه الشروط (list وlistPage وlistSummary) — uq_consignment_invoice + طلبٌ واحد لكل فاتورة
  // (online-dispatch:{orderId} idempotent) ⇒ leftJoin لا يضاعف الصفوف والمجاميع تبقى صحيحة.
  // ١٠/٨: قناة المتجر بلا إرسالية — تُشتقّ حالتها من الطلب المُسنَد (unifiedConsignmentStatus).
  if (input?.delivery === "ANY")
    conds.push(
      sql`(${deliveryConsignments.id} IS NOT NULL OR ${onlineOrders.deliveryPartyId} IS NOT NULL)`,
    );
  else if (input?.delivery === "NONE")
    conds.push(
      sql`(${deliveryConsignments.id} IS NULL AND ${onlineOrders.deliveryPartyId} IS NULL)`,
    );
  else if (input?.delivery === "OPEN")
    conds.push(sql`${unifiedConsignmentStatus} IN ('DISPATCHED','PARTIAL')`);
  else if (input?.delivery === "SETTLED")
    conds.push(sql`${unifiedConsignmentStatus} IN ('DELIVERED','WRITTEN_OFF')`);
  else if (input?.delivery === "RETURNED")
    conds.push(sql`${unifiedConsignmentStatus} = 'RETURNED'`);
  if (input?.deliveryPartyId)
    conds.push(
      sql`COALESCE(${deliveryConsignments.partyId}, ${onlineOrders.deliveryPartyId}) = ${input.deliveryPartyId}`,
    );
  // المدير/الأدمن يستطيعان اختيار موظف؛ الموظف العادي يبقى مُجبَراً على نفسه.
  if (scopedOwnerId == null && input?.salespersonId)
    conds.push(eq(invoices.createdBy, input.salespersonId));
  if (input?.q) {
    const asciiInput = digitsArabicToLatin(input.q).trim();
    const pipeUnwrapped = /^(?:INV|WO|CN|ORD)\|/i.test(asciiInput)
      ? (asciiInput.split("|")[1]?.trim() || asciiInput)
      : asciiInput;
    const term = stripDocPrefix(pipeUnwrapped);
    const raw = `%${escLike(term)}%`;
    const folded = `%${escLike(normalizeSearchText(term))}%`;
    const nameTokens = tokenizeSearchQuery(term);
    const multiTokenNameMatch =
      nameTokens.length > 1
        ? and(
            ...nameTokens.map((tok) => {
              const tokPat = `%${escLike(tok)}%`;
              return or(
                sql`coalesce(${customers.searchNorm}, '') LIKE ${tokPat} ESCAPE '!'`,
                sql`coalesce(${workOrderInvoiceCustomer.searchNorm}, '') LIKE ${tokPat} ESCAPE '!'`,
                sql`coalesce(${invoices.contactName}, '') LIKE ${tokPat} ESCAPE '!'`,
                sql`coalesce(${deliveryConsignments.recipientName}, '') LIKE ${tokPat} ESCAPE '!'`,
              )!;
            }),
          )
        : undefined;
    const phoneSuffix = phoneSuffix10(term);
    const phoneConds = [
      sql`coalesce(${customers.phone}, '') LIKE ${raw} ESCAPE '!'`,
      sql`coalesce(${customers.phone2}, '') LIKE ${raw} ESCAPE '!'`,
      sql`coalesce(${customers.phone3}, '') LIKE ${raw} ESCAPE '!'`,
      sql`coalesce(${customers.whatsapp}, '') LIKE ${raw} ESCAPE '!'`,
      sql`coalesce(${invoices.contactPhone}, '') LIKE ${raw} ESCAPE '!'`,
      sql`coalesce(${deliveryConsignments.recipientPhone}, '') LIKE ${raw} ESCAPE '!'`,
    ];
    if (phoneSuffix) {
      const suffixRaw = `%${escLike(phoneSuffix)}%`;
      phoneConds.push(
        sql`coalesce(${customers.phone}, '') LIKE ${suffixRaw} ESCAPE '!'`,
        sql`coalesce(${customers.phone2}, '') LIKE ${suffixRaw} ESCAPE '!'`,
        sql`coalesce(${customers.whatsapp}, '') LIKE ${suffixRaw} ESCAPE '!'`,
        sql`coalesce(${invoices.contactPhone}, '') LIKE ${suffixRaw} ESCAPE '!'`,
        sql`coalesce(${deliveryConsignments.recipientPhone}, '') LIKE ${suffixRaw} ESCAPE '!'`,
      );
    }
    const numId = /^\d+$/.test(term) && term.length <= 9 ? Number(term) : null;
    const numConds =
      numId != null && numId > 0 ? [eq(onlineOrders.id, numId)] : [];
    conds.push(
      or(
        sql`${invoices.invoiceNumber} LIKE ${raw} ESCAPE '!'`,
        sql`coalesce(${invoices.offlineReceiptNumber}, '') LIKE ${raw} ESCAPE '!'`,
        sql`coalesce(${customers.searchNorm}, '') LIKE ${folded} ESCAPE '!'`,
        sql`coalesce(${workOrderInvoiceCustomer.searchNorm}, '') LIKE ${folded} ESCAPE '!'`,
        sql`coalesce(${invoices.contactName}, '') LIKE ${raw} ESCAPE '!'`,
        sql`coalesce(${deliveryConsignments.recipientName}, '') LIKE ${raw} ESCAPE '!'`,
        multiTokenNameMatch,
        sql`coalesce(${workOrders.orderNumber}, '') LIKE ${raw} ESCAPE '!'`,
        sql`coalesce(${onlineOrders.orderNumber}, '') LIKE ${raw} ESCAPE '!'`,
        sql`coalesce(${deliveryConsignments.consignmentNumber}, '') LIKE ${raw} ESCAPE '!'`,
        sql`EXISTS (SELECT 1 FROM \`receipts\` r_q WHERE r_q.\`invoiceId\` = ${invoices.id} AND r_q.\`referenceNumber\` LIKE ${raw} ESCAPE '!')`,
        sql`EXISTS (SELECT 1 FROM \`externalPaymentAttempts\` epa_q WHERE epa_q.\`invoiceId\` = ${invoices.id} AND epa_q.\`externalReference\` LIKE ${raw} ESCAPE '!')`,
        eq(invoices.sourceId, term),
        ...numConds,
        ...phoneConds,
      )!,
    );
  }
  return conds;
}

export const saleRouter = router({
  checkoutChargeOptions: salesCashierProcedure
    .input(checkoutChargeOptionsSchema)
    .query(({ input, ctx }) =>
      listCheckoutChargeOptions(
        input,
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? input.branchId,
          role: ctx.user.role,
          isOwner: ctx.user.isOwner,
        },
        "sales.create",
      ),
    ),
  checkoutCharges: salesCashierProcedure
    .input(chargeOnlyCheckoutSchema)
    .mutation(({ input, ctx }) => {
      const branchId =
        ctx.user.role === "admin" ? input.branchId : ctx.user.branchId;
      if (branchId == null)
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر قبض الأجور",
            why: "لا فرع مسند للحساب",
            doThis: "اطلب إسناد الفرع من الإدارة",
          }),
        });
      return createChargeOnlyCheckout(
        { ...input, branchId },
        {
          userId: ctx.user.id,
          branchId,
          role: ctx.user.role,
          isOwner: ctx.user.isOwner,
        },
        "POS",
      );
    }),
  /** مسحٌ تشغيليّ سريع لبدء التعديل من الاستقبال؛ التنفيذ النهائي يعيد الحراس تحت الأقفال. */
  lookupForCorrection: salesCorrectionProcedure
    .input(z.object({ invoiceNumber: z.string().trim().min(1).max(80) }))
    .query(({ input, ctx }) =>
      lookupInvoiceForCorrection(input.invoiceNumber, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : 0,
        role: ctx.user.role,
        scopedOwnerId: ctx.scopedOwnerId,
        invoiceScope: ctx.invoiceCorrectionScope,
      }),
    ),

  /**
   * رؤى أسعار سطور البيع: آخر المبيعات الفعليّة لهذا العميل لكل (صنف × وحدة) — حقائق فقط؛ التقييم
   * (أقل/أعلى/نفس السعر) محلّيّ في الواجهة عبر `@shared/priceAlerts`. قراءةٌ بحتة، ونفس بوّابة
   * محرّر البيع/التصحيح (`salesCorrectionProcedure`). المنطق في الخدمة، ولا فحص صلاحية جديداً هنا.
   */
  lineInsights: salesCorrectionProcedure
    .input(
      z.object({
        customerId: z.number().int().positive(),
        excludeInvoiceId: z.number().int().positive().optional(),
        items: z
          .array(
            z.object({
              variantId: z.number().int().positive(),
              productUnitId: z.number().int().positive(),
            }),
          )
          .min(1)
          .max(200),
      }),
    )
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return {};
      return getSaleLineInsights(db, {
        ...input,
        scope: { branchId: ctx.scopedBranchId, ownerId: ctx.scopedOwnerId },
      });
    }),

  /** محاولة دفع خارجية مستقلة: INITIATED أولاً، بلا أثر على الفاتورة/الذمّة. */
  initiateExternalPayment: salesExternalPaymentProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        method: externalMethod,
        amount: positiveMoneyString,
        reference: z.string().trim().min(1).max(100),
        requestId: z.string().trim().min(1).max(80),
        deviceId: z.string().trim().min(1).max(64),
        channel: z.enum(["POS", "SALES_COLLECTION"]).default("POS"),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (
        ctx.externalPaymentScope === "collection_only" &&
        input.channel !== "SALES_COLLECTION"
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر بدء عملية الدفع",
            why: "صلاحيتك مخوّلة بالتحصيل ومحاولة فرق الدفع فقط (SALES_COLLECTION)",
            doThis:
              "ابدأ التحصيل من شاشة الاستقبال أو عروض الأسعار أو التوصيل، أو استخدم نقطة البيع للعملية المستقلة",
          }),
        });
      }
      const elevated = ctx.user.role === "admin";
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "لا فرع مُسنَد لهذا المستخدم",
        });
      }
      const branchId = elevated ? input.branchId : Number(ctx.user.branchId);
      return initiateExternalPaymentAttempt(
        {
          ...input,
          method: input.method as PosExternalPaymentMethod,
          branchId,
        },
        { userId: ctx.user.id, branchId, role: ctx.user.role },
      );
    }),

  /** تأكيد خادمي مسجّل؛ البيع اللاحق يستهلك المحاولة مرةً واحدة داخل معاملته. */
  confirmExternalPayment: salesExternalPaymentProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        attemptId: z.number().int().positive(),
        deviceId: z.string().trim().min(1).max(64),
        channel: z.enum(["POS", "SALES_COLLECTION"]).default("POS"),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (
        ctx.externalPaymentScope === "collection_only" &&
        input.channel !== "SALES_COLLECTION"
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تأكيد عملية الدفع",
            why: "صلاحيتك مخوّلة بالتحصيل وتأكيد فرق الدفع فقط (SALES_COLLECTION)",
            doThis:
              "أكّد التحصيل من شاشة الاستقبال أو عروض الأسعار أو التوصيل، أو استخدم نقطة البيع للعملية المستقلة",
          }),
        });
      }
      const elevated = ctx.user.role === "admin";
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "لا فرع مُسنَد لهذا المستخدم",
        });
      }
      const branchId = elevated ? input.branchId : Number(ctx.user.branchId);
      return confirmExternalPaymentAttempt(
        {
          attemptId: input.attemptId,
          branchId,
          channel: input.channel,
          deviceId: input.deviceId,
        },
        { userId: ctx.user.id, branchId, role: ctx.user.role },
      );
    }),

  invoiceFeeHeldPreflight: salesCorrectionProcedure
    .input(z.object({ invoiceId: z.number().int().positive() }))
    .query(({ input, ctx }) =>
      getInvoiceFeeHeldPreflight(input.invoiceId, ctx.scopedBranchId, {
        scope: ctx.invoiceCorrectionScope,
      }),
    ),

  switchDeliveryMethod: salesCorrectionProcedure
    .input(
      z.object({
        invoiceId: z.number().int().positive(),
        hasDelivery: z.boolean(),
        deliveryAddress: z.string().max(1000).nullish(),
        deliveryPhone: z.string().max(32).nullish(),
        governorate: z.string().max(60).nullish(),
        deliveryFee: nonNegMoneyString.nullish(),
        deliveryFeeCollection: z.enum(["COURIER", "COUNTER", "SHOP"]).nullish(),
        deliveryFeeTender: z
          .object({
            method: z.enum(["CASH", "CARD"]),
            shiftId: z.number().int().positive().nullish(),
            reference: z.string().trim().max(100).nullish(),
            externalPaymentAttemptId: z.number().int().positive().nullish(),
            externalPaymentDeviceId: z.string().trim().max(64).nullish(),
            channel: z.enum(["PRINT_POS", "SALES_COLLECTION"]).nullish(),
          })
          .nullish(),
        confirmFeeRefund: z.boolean().optional(),
        refundShiftId: z.number().int().positive().nullish(),
        reason: z.string().trim().max(300).nullish(),
        clientRequestId: z.string().trim().min(1).max(120).optional(),
        managerApproval: managerApprovalSchema.optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { managerApproval, ...rest } = input;
      const scopedBranch = canCrossBranches(ctx.user)
        ? undefined
        : ctx.user.branchId != null
          ? Number(ctx.user.branchId)
          : undefined;
      let approvedByManagerId: number | null = null;
      if (managerApproval) {
        approvedByManagerId = await verifyManagerApproval(
          managerApproval,
          ctx,
          scopedBranch,
        );
      }
      const res = await switchInvoiceDeliveryMethod(
        {
          ...rest,
          approvedByManagerId,
        },
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : 0,
          role: ctx.user.role,
          isOwner: Boolean(ctx.user.isOwner),
          permissionsOverride: (ctx.user.permissionsOverride ?? null) as never,
        },
      );
      await logAudit(ctx, {
        action: "sale.switchDeliveryMethod",
        entityType: "invoice",
        entityId: input.invoiceId,
        newValue: {
          hasDelivery: res.hasDelivery,
          deliveryFeeCollection: res.deliveryFeeCollection,
          plannedDeliveryFee: res.plannedDeliveryFee,
          collectedFee: res.collectedFee,
          refundedFee: res.refundedFee,
          replayed: res.replayed,
        },
      });
      return res;
    }),

  /** التحقق من اعتماد المدير (مسح باركود شارة أو PIN أو بريد وكلمة مرور) */
  verifyManager: sellingStationProcedure
    .input(
      z.object({
        approval: managerApprovalSchema,
        branchId: z.number().int().positive().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const effectiveBranchId =
        input.branchId ??
        (ctx.user.branchId ? Number(ctx.user.branchId) : undefined);
      const managerId = await verifyManagerApproval(
        input.approval,
        ctx,
        effectiveBranchId,
      );
      const db = getDb();
      const mgr = db
        ? (
            await db
              .select({ id: users.id, name: users.name, role: users.role })
              .from(users)
              .where(eq(users.id, managerId))
              .limit(1)
          )[0]
        : null;
      try {
        publishRealtimeEvent<ApprovalResolvedPayload>(
          REALTIME_EVENT_TYPES.APPROVAL_RESOLVED,
          {
            entityType: "pos_manager_verification",
            decision: "APPROVED",
            outcome: "APPROVED",
            action: "APPROVE",
            managerId,
            managerName: mgr?.name ?? "المدير",
            branchId: effectiveBranchId ?? null,
            actorUserId: ctx.user.id,
          },
          {
            branchId: effectiveBranchId ?? null,
          },
        );
      } catch {
        // fail-safe
      }
      return {
        success: true,
        managerId,
        name: mgr?.name ?? "المدير",
        role: mgr?.role ?? "manager",
      };
    }),

  create: salesCashierProcedure
    .input(
      z
        .object({
          ...checkoutChargesFields,
          branchId: z.number().int().positive(),
          shiftId: z.number().int().positive().optional(),
          customerId: z.number().int().positive().optional(),
          priceTier: tier.optional(),
          // المصدر سلطة خادمية؛ يبقى POS في عقد العميل للتوافق فقط، ولا تُقبل قنوات داخلية هنا.
          sourceType: z.literal("POS").default("POS"),
          lines: z.array(lineSchema).min(1),
          invoiceDiscount: nonNegMoneyString.optional(),
          taxRatePercent: percentString.optional(),
          // أجرة التوصيل: إيرادُ شحنٍ بلا تكلفةٍ ولا مخزون، يدخل إجمالي الفاتورة ويُعكَس كاملاً عند
          // الإرجاع الكامل (`returnService`). كان المحرّك يدعمه (`createSale`) بينما الراوتر لا يقبله،
          // فبقيت خانة الشحن مخفيّةً في شاشة الفاتورة المتقدّمة. «توصيل مجاني» = صفر (أو تركُه فارغاً).
          deliveryFee: nonNegMoneyString.optional(),
          // إفصاح التوصيل المجّاني (0152): يميّز «أُهديت أجرته» عن «بلا توصيل». بلا أثر ماليّ.
          deliveryFree: z.boolean().optional(),
          deliveryWaivedAmount: nonNegMoneyString.optional(),
          // م١ (PR-1): إسنادُ البيع لجهة توصيل داخل معاملة البيع نفسها — نفس عقد
          // `receptionCheckout.delivery` (workOrderRouter) + `governorate` للإسناد التلقائيّ بالمنطقة.
          // وجودُه يجعل الفاتورة COD خادمياً: المتبقّي عهدةٌ على الجهة (`COD_ASSIGNED`) وسقفُ ائتمان
          // العميل لا يُفحَص (المال يأتي مع المندوب — `server/lib/credit.ts`). مرفوضٌ من طابور الأوفلاين.
          delivery: z
            .object({
              partyId: z.number().int().positive(),
              assignedUserId: z.number().int().positive().nullish(),
              fee: nonNegMoneyString.nullish(),
              feeCollection: z.enum(["COURIER", "COUNTER", "SHOP"]).nullish(),
              recipientName: z.string().trim().max(255).nullish(),
              recipientPhone: z.string().trim().max(32).nullish(),
              address: z.string().trim().max(500).nullish(),
              governorate: z.string().trim().max(40).nullish(),
              externalTrackingRef: z.string().trim().max(100).nullish(),
            })
            .nullish(),
          // أجرة التوصيل المقبوضة الآن أمانةً للمندوب (COUNTER) — نقداً في الدرج حتماً، وتساوي `delivery.fee`.
          deliveryFeeHeld: positiveMoneyString.nullish(),
  deliveryFeeTender: z.object({
  method: z.enum(["CASH", "CARD", "TRANSFER", "WALLET"]),
  reference: z.string().trim().max(100).nullish(),
  externalPaymentAttemptId: z.number().int().positive().nullish(),
  externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
  combinedWithPaymentIndex: z.number().int().min(0).nullish(),
}).nullish(),
          payment: z
            .object({
              amount: nonNegMoneyString,
              method: posPaymentMethod,
              externalPaymentAttemptId: z.number().int().positive().optional(),
            })
            .optional(),
          payments: z
            .array(
              z.object({
                amount: nonNegMoneyString,
                method: posPaymentMethod,
                externalPaymentAttemptId: z
                  .number()
                  .int()
                  .positive()
                  .optional(),
              }),
            )
            .min(1)
            .max(10)
            .optional(),
          // dueDate للبيع الآجل (YYYY-MM-DD) — يُحفظ على invoices.dueDate ليظهر في AR aging
          // ولينبّه على الفواتير المتأخرة. اختياري؛ إن غاب فلا تاريخ استحقاق محدّد.
          dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح (YYYY-MM-DD)").optional(),
          // تقريب نقدي IQD للبيع النقدي الكامل (يُحسب على الخادم، يُسجَّل ADJUST لفرق التقريب).
          cashRoundIQD: z.boolean().optional(),
          paymentMode: z.enum(["COD", "CREDIT", "PREPAID"]).optional(),
          clientRequestId: z.string().optional(),
          deviceId: z.string().trim().min(1).max(64).optional(),
          couponCode: z.string().trim().min(3).max(64).optional(),
          notes: z.string().optional(),
          // إسناد المبيعات وصالة العرض (R2 / F5)
          salesRepId: z.number().int().positive().nullish(),
          attribution: z
            .object({
              repId: z.number().int().positive().nullish(),
              assistedById: z.number().int().positive().nullish(),
              role: z
                .enum(["FLOOR_REP", "RECEPTIONIST", "CASHIER", "FULFILLER"])
                .nullish(),
              mode: z.enum(["DIRECT", "SPLIT", "POOL"]).nullish(),
              splitRatio: z.string().nullish(),
              teamPoolId: z.number().int().positive().nullish(),
            })
            .nullish(),
          // موافقة ائتمان مسبقة (Decision A4) أو موافقة مدير لحظية (شارة باركود / PIN / كلمة مرور).
          creditApprovalId: z.number().int().positive().optional(),
          managerApproval: managerApprovalSchema.optional(),
        })
        .superRefine((input, ctx) => {
          if (
            input.payment &&
            input.payment.method !== "CASH" &&
            !input.payment.externalPaymentAttemptId
          ) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["payment", "externalPaymentAttemptId"], message: "أكّد الدفع الخارجي قبل إتمام البيع" });
          }
          if (input.payment?.method === "CASH" && input.payment.externalPaymentAttemptId != null) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["payment", "externalPaymentAttemptId"], message: "الدفع النقدي لا يحمل محاولة دفع خارجية" });
          }
          const legs = input.payments ?? [];
          for (let idx = 0; idx < legs.length; idx++) {
            const leg = legs[idx]!;
            if (leg.method !== "CASH" && !leg.externalPaymentAttemptId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["payments", idx, "externalPaymentAttemptId"], message: "أكّد الدفع الخارجي قبل إتمام البيع" });
            if (leg.method === "CASH" && leg.externalPaymentAttemptId != null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["payments", idx, "externalPaymentAttemptId"], message: "الدفع النقدي لا يحمل محاولة دفع خارجية" });
          }
          if (input.paymentMode === "COD" && input.delivery == null) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["paymentMode"],
              message: "الدفع عند الاستلام (COD) في البيع المباشر يتطلب إسناد توصيل في نفس الطلب",
            });
          }
        }),
    )
    .mutation(async ({ input, ctx }) => {
      // عزل الفرع: غير المدير يُجبَر على فرعه (لا يُصدَّق branchId القادم من العميل — منع IDOR).
      const elevated = ctx.user.role === "admin";
      let effectiveBranchId = input.branchId;
      if (!elevated) {
        if (ctx.user.branchId == null) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "لا فرع مُسنَد لهذا المستخدم",
          });
        }
        effectiveBranchId = Number(ctx.user.branchId);
      }
      // role إلزامي: خدمة البيع تفحص ملكية الوردية (SHIFT-OWN) وتُعفي admin/manager — بدونه يُحجب الجميع.
      const actor = {
        userId: ctx.user.id,
        branchId: effectiveBranchId,
        role: ctx.user.role,
      };
      // ⚠️ Codex #1006 P1 — حمولةُ `delivery` تُنشئ إرساليّةً وقيودَ عهدةٍ عبر `dispatchInvoiceInTx`،
      // متجاوزةً بوّابةَ كاشير الاستقبال (`deliveryCashierProcedure`) التي يمرّ بها `deliveryRouter.dispatchInvoice`.
      // نفرض نفسَ القدرة خادمياً حين تكون `delivery` حاضرة: مَن مُنِع store:FULL لا يُنشئ إرساليّاتٍ من هذا الباب.
      if (input.delivery != null) {
        const override =
          (ctx.user as { permissionsOverride?: PermissionMap | null })
            .permissionsOverride ?? null;
        if (
          !canonicalOperationAllowed(ctx.user, "delivery.dispatchInvoice") &&
          !moduleAccessAllowed(ctx.user.role, override, "store", "FULL", [
            "manager",
            "cashier",
          ])
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "لا صلاحية لإسناد البيع لجهة توصيل",
              why: "إسنادُ الفاتورة للتوصيل يُنشئ إرساليّةً وقيودَ عهدةٍ على المندوب، ويلزمه صلاحيّةُ وحدة «المتجر الإلكتروني» (كاملة) التي لا يملكها حسابك",
              doThis:
                "أتمم البيع بلا توصيل، أو اطلب من المدير منحك صلاحيّة «المتجر الإلكتروني» (كاملة) من شاشة المستخدمين",
            }),
          });
        }
      }
      let approvedBy: number | null = null;
      const { managerApproval, creditApprovalId, ...saleInput } = input;
      if (managerApproval)
        approvedBy = await verifyManagerApproval(
          managerApproval,
          ctx,
          effectiveBranchId,
        );
      // SALES-01/02: سلطة البيع تحت التكلفة. المدير/الأدمن لهما السلطة ذاتياً؛
      // الكاشير يحتاج managerApproval مُتحقَّقاً (approvedBy). الخدمة تَكشف البيع تحت COGS وتَرفضه بلا سلطة.
      const isAuthorizedBranchManager =
        ctx.user.role === "manager" &&
        ctx.user.branchId != null &&
        Number(ctx.user.branchId) === Number(effectiveBranchId);
      const priceOverrideApprovedBy: number | null =
        approvedBy ?? (elevated || isAuthorizedBranchManager ? ctx.user.id : null);
      // B5 + A4: يمرّر الراوتر إما creditApprovalId مسبقاً أو managerOverrideByUserId ليتم التحقق والاستهلاك ذرّياً داخل sale/create.
      const effectiveInput = {
        ...saleInput,
        branchId: effectiveBranchId,
        paymentMode:
          input.delivery != null
            ? ("COD" as const)
            : input.paymentMode === "PREPAID"
              ? ("PREPAID" as const)
              : input.customerId != null
                ? ("CREDIT" as const)
                : undefined,
        enforceRouterCodContext: true,
        // دفاعٌ ثانٍ بعد الـspread: لا يصبح مصدر الفاتورة قابلاً للحقن إن اتّسع المخطط لاحقاً.
        sourceType: "POS" as const,
        creditApproved: approvedBy != null || creditApprovalId != null,
        creditApprovalId: creditApprovalId ?? undefined,
        managerOverrideByUserId: approvedBy ?? undefined,
        priceApprovedBy: priceOverrideApprovedBy,
        priceOverrideApproved: priceOverrideApprovedBy != null,
        requireExternalPaymentAttempt: true,
      };
      const effectiveActor = {
        ...actor,
        canWaiveShipping: canUserWaiveDeliveryFee(ctx.user) || approvedBy != null,
      };
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          const res = await createConfirmedPosSale(effectiveInput, effectiveActor);
          // AUDIT-REPLAY (تدقيق ٢/٧): إعادة التشغيل الـidempotent لا تُنشئ بيعاً جديداً ⇒ لا نكتب سطر
          // تدقيق مكرَّراً في كل مرة (كان يضخّم السجلّ بأحداث «بيع» وهميّة لعملية واحدة).
          if (!res.idempotentReplay) {
            await logAudit(ctx, {
              action: "sale.create",
              entityType: "invoice",
              entityId: (res as { invoiceId?: number })?.invoiceId,
              newValue: {
                lines: input.lines.length,
                creditApprovedBy: approvedBy,
                ...(creditApprovalId != null ? { creditApprovalId } : {}),
                // م١ (PR-1): الإسناد وقع في معاملة البيع — أثرُه يُقرأ من سطر البيع نفسه.
                ...(res.consignmentId != null
                  ? {
                      consignmentId: res.consignmentId,
                      consignmentNumber: res.consignmentNumber ?? null,
                    }
                  : {}),
              },
            });
            if (approvedBy != null || creditApprovalId != null)
              await logAudit(ctx, {
                action: "sale.creditOverride",
                entityType: "invoice",
                entityId: (res as { invoiceId?: number })?.invoiceId,
                newValue: {
                  approvedByManagerId: approvedBy,
                  ...(creditApprovalId != null ? { creditApprovalId } : {}),
                },
              });
            // SALES-01/02: أثر تدقيقي صريح للبيع تحت التكلفة (لا يُكتفى بعدّ الأسطر).
            if (res.priceOverride)
              await logAudit(ctx, {
                action: "sale.priceOverride",
                entityType: "invoice",
                entityId: res.invoiceId,
                newValue: {
                  approvedByUserId: priceOverrideApprovedBy,
                  byRole: ctx.user.role,
                },
              });
            // هدايا الفاتورة (0149): أثرٌ تدقيقيّ صريح — مَن أهدى وبأيّ فاتورة وبكم **تكلفة** (لا سعر،
            // فالسعر صفر). نظير `gifts.outbound` في سند الهدية المستقلّ ⇒ الإهداء من الشاشتين مُتعقَّب.
            if (res.giftCost)
              await logAudit(ctx, {
                action: "sale.gift",
                entityType: "invoice",
                entityId: res.invoiceId,
                newValue: {
                  giftCost: res.giftCost,
                  byRole: ctx.user.role,
                  approvedByUserId: priceOverrideApprovedBy,
                },
              });
            // «وضع الافتتاح» (ش٢): أثر تدقيقي لكل بيعٍ أنزل صنفاً تحت الصفر — يقع مرّة واحدة على
            // المحاولة الفائزة (replay لا يعيد negativeDips). مصدر الحقيقة الدائم = حركة المخزون بملاحظتها.
            if (res.negativeDips?.length)
              await logAudit(ctx, {
                action: "sale.openingNegative",
                entityType: "invoice",
                entityId: res.invoiceId,
                newValue: { dips: res.negativeDips },
              });
          } else {
            noteIdempotentAuditReplay();
          }
          return res;
        } catch (e: any) {
          if (attempt < 7 && (await pauseIfRetryableDbError(e, attempt)))
            continue;
          if (e instanceof TRPCError) throw e;
          // لا نبتلع السبب الجذري: نُسجّله كاملاً (رسالة + كود SQL + الاستعلام) قبل
          // إرجاع رسالة عامة للواجهة — وإلا صار تشخيص أعطال الإنتاج تخميناً (درس ١٢/٦:
          // عمود مخطط ناقص ظهر للمستخدم كـ«تعذّر إتمام البيع» بلا أثرٍ يكشف العمود).
          // كان هذا هو الموضعَ الوحيد الذي يفعلها بين عشرة نظائر ⇒ استُخرج إلى `failOpaque`.
          failOpaque(e, {
            op: "sales.create",
            userMessage: "تعذّر إتمام البيع",
            context: {
              userId: actor.userId,
              branchId: actor.branchId,
              lines: input.lines.length,
            },
          });
        }
      }
      throw new TRPCError({
        code: "CONFLICT",
        message: "تعذّر توليد رقم فاتورة فريد",
      });
    }),

  pay: salesCashierProcedure
    .input(
      z
        .object({
          // SALES-04: المبلغ مُقيّد موجباً بـ٢ منازل (كان z.string() ⇒ يَقبل أُسّاً/أكثر من منزلتين).
          invoiceId: z.number().int().positive(),
          amount: nonNegMoneyString.optional(),
          method: posPaymentMethod.optional(),
          reference: z.string().trim().max(100).nullish(),
          shiftId: z.number().int().positive().optional(),
          externalPaymentAttemptId: z.number().int().positive().nullish(),
          externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
          allowInTransitCounter: z.boolean().optional(),
          includeDeliveryFeeAmount: positiveMoneyString.optional(),
          confirmDeliveryNow: z.boolean().optional(),
          payments: z
            .array(
              z.object({
                amount: nonNegMoneyString,
                method: posPaymentMethod,
                reference: z.string().trim().max(100).nullish(),
                externalPaymentAttemptId: z.number().int().positive().nullish(),
                externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
              }),
            )
            .min(1)
            .max(10)
            .optional(),
          // idempotency: نفس المفتاح ⇒ دفعة واحدة (لا إيصال/قيد PAYMENT_IN/خصم AR مزدوج عند النقر المزدوج).
          clientRequestId: z.string().min(1).max(80).optional(),
          useCustomerCredit: z.boolean().optional(),
        })
        .superRefine((input, ctx) => {
          const hasFeeIncluded = money(input.includeDeliveryFeeAmount ?? "0").gt(0);
          if (input.useCustomerCredit) {
            if (
              (input.payments && input.payments.length > 0) ||
              input.externalPaymentAttemptId != null ||
              input.externalPaymentDeviceId != null ||
              hasFeeIncluded
            ) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["useCustomerCredit"],
                message: "التسوية من الرصيد الدائن لا تقبل دفعات نقدية أو إلكترونية مصاحبة",
              });
            }
            return;
          }
          if (input.payments && input.payments.length > 0) {
            for (let idx = 0; idx < input.payments.length; idx++) {
              const leg = input.payments[idx]!;
              const allowZeroFeeOnly =
                input.payments.length === 1 && hasFeeIncluded && money(leg.amount).isZero();
              if (!allowZeroFeeOnly && money(leg.amount).lte(0)) {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: ["payments", idx, "amount"],
                  message: "المبلغ يجب أن يكون أكبر من صفر",
                });
              }
              if (leg.method !== "CASH" && !leg.externalPaymentAttemptId) {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: ["payments", idx, "externalPaymentAttemptId"],
                  message: "أكّد الدفع الخارجي قبل تسجيل الدفعة",
                });
              }
              if (
                leg.method !== "CASH" &&
                !leg.externalPaymentDeviceId &&
                !input.externalPaymentDeviceId
              ) {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: ["payments", idx, "externalPaymentDeviceId"],
                  message: "جهاز محاولة الدفع مطلوب",
                });
              }
              if (
                leg.method === "CASH" &&
                (leg.externalPaymentAttemptId != null ||
                  leg.externalPaymentDeviceId != null)
              ) {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: ["payments", idx, "externalPaymentAttemptId"],
                  message: "الدفع النقدي لا يحمل محاولة دفع خارجية",
                });
              }
            }
            return;
          }
          if (!input.amount && !hasFeeIncluded) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["amount"],
              message: "المبلغ مطلوب",
            });
          } else if (input.amount != null && money(input.amount).lte(0) && !hasFeeIncluded) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["amount"],
              message: "المبلغ يجب أن يكون أكبر من صفر",
            });
          }
          if (!input.method) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["method"],
              message: "طريقة الدفع مطلوبة",
            });
            return;
          }
          if (input.method !== "CASH" && !input.externalPaymentAttemptId) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["externalPaymentAttemptId"],
              message: "أكّد الدفع الخارجي قبل تسجيل الدفعة",
            });
          }
          if (input.method !== "CASH" && !input.externalPaymentDeviceId) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["externalPaymentDeviceId"],
              message: "جهاز محاولة الدفع مطلوب",
            });
          }
          if (
            input.method === "CASH" &&
            (input.externalPaymentAttemptId != null ||
              input.externalPaymentDeviceId != null)
          ) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["externalPaymentAttemptId"],
              message: "الدفع النقدي لا يحمل محاولة دفع خارجية",
            });
          }
        }),
    )
    .mutation(async ({ input, ctx }) => {
      // عزل الفرع: غير المدير يُرفض دفعه على فاتورة فرع آخر (منع IDOR).
      // G1 (تدقيق ١٤/٦/٢٦): استبدل `?? -1` برميٍ صريح. كان -1 يجعل enforceBranchId يطابق
      // عدم وجود فاتورة (silent failure)؛ الآن: FORBIDDEN مباشر لكاشير بلا فرع.
      // عزل مدير الفرع (قرار المالك ١٢/٨): enforceBranchId يُفرَض على المدير أيضاً (المالك/الأدمن فقط
      // بلا قيد، owner مُطبَّع ⇒ admin) — كان `|| manager` يجعله null فيُسدَّد على فاتورة فرعٍ آخر
      // (بطاقة/تحويل؛ النقد محميّ بالوردية). نظير reception.collect.
      const elevated = ctx.user.role === "admin";
      let enforceBranchId: number | null = null;
      if (!elevated) {
        if (ctx.user.branchId == null) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "لا فرع مُسنَد لهذا المستخدم",
          });
        }
        enforceBranchId = Number(ctx.user.branchId);
      }
      // G3 (١٩/٦/٢٦): إزالة fallback `|| 1` الصامت. للأدمن بلا فرع نطلب branchId صريحاً
      // (إن غاب نرفع FORBIDDEN — لا نسقط بصمت على فرع ١).
      let actorBranchId: number;
      if (elevated) {
        if (ctx.user.branchId == null) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "لا فرع مُسنَد للمستخدم — حدّد فرعك قبل تسجيل دفعات",
          });
        }
        actorBranchId = Number(ctx.user.branchId);
      } else {
        actorBranchId = enforceBranchId!;
      }

      if (input.useCustomerCredit) {
        const actor = {
          userId: ctx.user.id,
          branchId: actorBranchId,
          role: ctx.user.role,
          isOwner: !!(ctx.user as { isOwner?: boolean }).isOwner,
        };
        return retryOnDeadlock(() => withTx(async (tx) => {
          const [inv] = await tx
            .select()
            .from(invoices)
            .where(eq(invoices.id, input.invoiceId))
            .for("update")
            .limit(1);
          if (!inv) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: appErrorMessage({
                what: "تعذر تسديد الفاتورة",
                why: `الفاتورة رقم ${input.invoiceId} غير موجودة`,
                doThis: "أعد تحميل سجل الفواتير وتحقق من رقم الفاتورة",
              }),
            });
          }
          if (enforceBranchId != null && Number(inv.branchId) !== enforceBranchId) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: appErrorMessage({
                what: "لا تملك صلاحية على فاتورة فرع آخر",
                why: `الفاتورة تخص الفرع رقم ${Number(inv.branchId)} وأنت مقيد بالفرع رقم ${enforceBranchId}`,
                doThis: "حصل الفاتورة من فرعها أو عبر المدير العام",
              }),
            });
          }
          if (!inv.customerId) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "تعذر التسديد من الرصيد الدائن",
                why: "الفاتورة لا ترتبط بعميل مسجل",
                doThis: "استخدم التحصيل النقدي أو البطاقة لهذه الفاتورة",
              }),
            });
          }
          if (isDeadInvoice(inv)) {
            throw new TRPCError({
              code: "CONFLICT",
              message: appErrorMessage({
                what: "تعذر التسديد من الرصيد الدائن",
                why: "الفاتورة ملغاة أو مستبدلة أو مرتجعة بالكامل",
                doThis: "تحقق من الفاتورة الصحيحة قبل المتابعة",
              }),
            });
          }
          if ((await activeDeliveryInvoiceIdsTx(tx, [inv.id])).has(inv.id)) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: "تعذر تسديد فاتورة توصيل نشطة بالرصيد الدائن",
                why: "للفاتورة إرسالية توصيل قائمة بعهدة تحصيل",
                doThis: "أتمم تسوية الإرسالية أو ألغ إسنادها أولاً",
              }),
            });
          }

          const creditReqHash = input.clientRequestId
            ? idempotencyHash({
                invoiceId: input.invoiceId,
                amount: input.amount ?? null,
                useCustomerCredit: true,
              })
            : null;
          if (input.clientRequestId) {
            const existing = await checkIdempotency(
              tx,
              "sale.payCredit",
              input.clientRequestId,
              creditReqHash,
              { forUpdate: true },
            );
            if (existing != null) {
              const [custSnap] = await tx
                .select({ currentBalance: customers.currentBalance })
                .from(customers)
                .where(eq(customers.id, inv.customerId))
                .limit(1);
              const curBal = toDbMoney(custSnap?.currentBalance ?? "0");
              const rem = Decimal.max(
                0,
                money(inv.total).minus(inv.returnedTotal ?? 0).minus(inv.paidAmount),
              );
              const snapVal = await findCustomerCreditAuditByRequestIdTx(
                tx,
                inv.id,
                input.clientRequestId,
              );
              noteIdempotentAuditReplay();
              return {
                invoiceId: inv.id,
                paidAmount: inv.paidAmount,
                status: inv.status,
                newStatus: inv.status,
                creditApplied: snapVal?.creditApplied ?? "0.00",
                invoiceRemaining: toDbMoney(rem),
                balanceBefore: snapVal?.balanceBefore ?? curBal,
                balanceAfter: snapVal?.balanceAfter ?? curBal,
                idempotentReplay: true as const,
              };
            }
          }

          const remainingBefore = Decimal.max(
            0,
            money(inv.total).minus(inv.returnedTotal ?? 0).minus(inv.paidAmount),
          );
          if (!remainingBefore.gt(0)) {
            throw new TRPCError({
              code: "CONFLICT",
              message: appErrorMessage({
                what: "الفاتورة مسددة بالكامل",
                why: "لا يوجد متبق مفتوح على الفاتورة لتسديده",
                doThis: "حدّث الشاشة لمراجعة حالة الفاتورة",
              }),
            });
          }

          const [cust] = await tx
            .select()
            .from(customers)
            .where(eq(customers.id, inv.customerId))
            .for("update")
            .limit(1);
          const balanceBefore = toDbMoney(cust?.currentBalance ?? "0");
          const requestedCap = input.amount
            ? Decimal.min(money(input.amount), remainingBefore)
            : remainingBefore;

          // الترتيب الإلزامي للتحصيل من الرصيد الدائن للعميل داخل نفس الفرع:
          // ١) استنفاد السندات المتتبعة (customerReceiptSettlements) أولاً بصون المعادلة
          // ٢) التراجع عند الحاجة إلى الرصيد التاريخي/اليومية اليدوية بالفرع (مع استبعاد عرابين الحجز)
          // ٣) قيد التسوية يوازن inv.paidAmount وreconcileCustomerBalances دون مساس بالنقد أو الخزينة
          // ٤) عند وجود رصيد في فرع آخر يُوجّه للمقاصة الموثقة
          const trackedApplied = await applyCustomerReceiptCreditTx(
            tx,
            inv.id,
            requestedCap,
            actor,
          );
          const remainingAfterTracked = requestedCap.minus(trackedApplied);
          const histApplied = remainingAfterTracked.gt(0)
            ? await applyCustomerHistoricalCreditTx(
                tx,
                inv.id,
                remainingAfterTracked,
                actor,
                input.clientRequestId,
              )
            : money(0);
          const applied = trackedApplied.plus(histApplied);
          if (!applied.gt(0)) {
            const scopeMap = await computeCustomerBranchScopeTx(tx, {
              customerIds: [inv.customerId],
            });
            const hasOtherBranchCredit = Array.from(scopeMap.values()).some(
              (scope) =>
                scope.branchId !== Number(inv.branchId) &&
                scope.totalCrossBranchCredit.gt(0),
            );
            if (hasOtherBranchCredit) {
              throw new TRPCError({
                code: "CONFLICT",
                message: appErrorMessage({
                  what: "رصيد العميل الدائن في فرع آخر",
                  why: `يمتلك العميل رصيداً دائناً غير مخصص في فرع مغاير لفرع هذه الفاتورة (${inv.branchId})`,
                  doThis: "نفّذ مقاصة بين الفروع من ملف العميل أولاً ثم أعد تسديد الفاتورة",
                }),
              });
            }
            throw new TRPCError({
              code: "CONFLICT",
              message: appErrorMessage({
                what: "لا يوجد رصيد دائن متاح للعميل في هذا الفرع",
                why: "رصيد العميل الدائن مستهلك بالكامل أو لا يغطي الفاتورة الحالية",
                doThis: "سجل دفعة جديدة أو استخدم تحصيل السندات",
              }),
            });
          }

          const [updatedInv] = await tx
            .select()
            .from(invoices)
            .where(eq(invoices.id, inv.id))
            .limit(1);
          const [custAfter] = await tx
            .select({ currentBalance: customers.currentBalance })
            .from(customers)
            .where(eq(customers.id, inv.customerId))
            .limit(1);

          const balanceAfter = toDbMoney(custAfter?.currentBalance ?? balanceBefore);
          const invoiceRemaining = toDbMoney(
            Decimal.max(
              0,
              money(updatedInv.total)
                .minus(updatedInv.returnedTotal ?? 0)
                .minus(updatedInv.paidAmount),
            ),
          );
          const creditAppliedStr = toDbMoney(applied);

          await logAuditTx(tx, actor, {
            action: "sale.pay.customerCredit",
            entityType: "invoice",
            entityId: inv.id,
            branchId: Number(inv.branchId),
            newValue: {
              creditApplied: creditAppliedStr,
              newStatus: updatedInv.status,
              invoiceRemaining,
              balanceBefore,
              balanceAfter,
              clientRequestId: input.clientRequestId ?? null,
            },
          });

          if (input.clientRequestId) {
            await recordIdempotencyKey(
              tx,
              "sale.payCredit",
              input.clientRequestId,
              inv.id,
              creditReqHash,
            );
          }

          return {
            invoiceId: inv.id,
            paidAmount: updatedInv.paidAmount,
            status: updatedInv.status,
            newStatus: updatedInv.status,
            creditApplied: creditAppliedStr,
            invoiceRemaining,
            balanceBefore,
            balanceAfter,
          };
        }, { isolationLevel: "read committed" }));
      }

      const totalPaymentAmount =
        input.payments && input.payments.length > 0
          ? input.payments
              .reduce((acc, l) => acc.plus(money(l.amount)), money(0))
              .toFixed(2)
          : (input.amount ?? "0.00");
      const effectiveMethod =
        input.method ?? input.payments?.[0]?.method ?? "CASH";
      const allLegsAreCard =
        input.payments && input.payments.length > 0
          ? input.payments.every((l) => l.method === "CARD")
          : effectiveMethod === "CARD";
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          // The shared writer owns invoice guards, real receipt posting and atomic courier-claim reduction.
          const res = await processPayment(
            {
              ...input,
              amount: totalPaymentAmount,
              method: effectiveMethod,
              allowInTransitCounter:
                input.allowInTransitCounter ?? allLegsAreCard,
              payments: input.payments?.map((l) => ({
                ...l,
                externalPaymentDeviceId:
                  l.externalPaymentDeviceId ?? input.externalPaymentDeviceId,
              })),
              enforceBranchId,
            },
            {
              userId: ctx.user.id,
              branchId: actorBranchId,
              role: ctx.user.role,
            },
          );
          await logAudit(ctx, {
            action: "sale.pay",
            entityType: "invoice",
            entityId: input.invoiceId,
            newValue: {
              amount: totalPaymentAmount,
              method:
                input.payments && input.payments.length > 1
                  ? "MIXED"
                  : effectiveMethod,
            },
          });
          return res;
        } catch (e: any) {
          if (attempt < 2 && (await pauseIfRetryableDbError(e, attempt)))
            continue;
          if (e instanceof TRPCError) throw e;
          failOpaque(e, {
            op: "sales.pay",
            userMessage: "تعذّر إتمام الدفعة",
            context: { userId: ctx.user.id, invoiceId: input.invoiceId },
          });
        }
      }
      throw new TRPCError({
        code: "CONFLICT",
        message: "تعذّر إتمام الدفعة (تكرار)",
      });
    }),

  // عزل الفرع: غير المدير يرى فواتير فرعه فقط (منع IDOR).
  // /simplify ٣٠/٦: list = listPage().rows ⇒ كاتب واحد للاستعلام، صفر تَكرار.
  correct: salesManagerProcedure
    .input(
      z
        .object({
          invoiceId: z.number().int().positive(),
          notes: z.string().max(5_000).optional(),
          reason: z.string().trim().min(3, "اكتب سبب التعديل").max(500),
        })
        .strict(),
    )
    .mutation(async ({ input, ctx }) => {
      return withTx(async (tx) => {
        const inv = (
          await tx
            .select()
            .from(invoices)
            .where(eq(invoices.id, input.invoiceId))
            .for("update")
            .limit(1)
        )[0];
        if (!inv)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "الفاتورة غير موجودة",
          });
        // عزل الفرع (مرآة `correctSale` في services/sale/correct.ts): الوسيط `requireOwnBranch`
        // يكتفي بـ«فرعٌ مُسنَد» ويصرّح أنّ فرضَ الفرع في الكتابة يقع **داخل الـhandler** — وهذا
        // المسار وحده كان يُحمِّل بـ`eq(invoices.id, …)` ويكتب بلا أيّ فحصٍ للفرع.
        if (
          !canCrossBranches(ctx.user!) &&
          Number(inv.branchId) !== Number(ctx.user!.branchId)
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "الفاتورة لا تخصّ فرعك",
          });
        }
        // حارس الحالة (مرآة `correctSale`): المستند المُبطَل/المُرتجَع لا تُعدَّل بياناته.
        if (isDeadInvoiceStatus(inv.status)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "لا تُعدَّل بيانات فاتورة ملغاة أو مرتجعة أو مستبدَلة بمصحّحة",
          });
        }

        // ⛔ لا إيصالات هنا (تجريد ١٩/٨): كان هذا المسار يقفل **كل إيصالات الفاتورة**
        // بـ`FOR UPDATE` ثمّ يكتب طريقتَها في طرفَي التدقيق **متطابقتَين** — فلا يتغيّر
        // شيءٌ ولا تُقرأ المقارنة أبداً، ومع ذلك يمنع القفلُ قبضاً متزامناً على الفاتورة طوال
        // تعديل مديرٍ لملاحظة. وإعادةُ تصنيف طريقة القبض فعلاً (نقدٌ ↔ بطاقة) تمسّ
        // الدرج والـZ والدفتر ⤇ مسارها مستندٌ مستقلٌّ يُبنى بقرار مالك، لا أثرٌ جانبيٌّ هنا.
        // هذا الإجراء غير مالي: الملاحظات فقط. تاريخ الاستحقاق صار طلب
        // SALES_DUE_DATE_CHANGE صفري الأثر عبر salesControl.
        const oldFields = {
          notes: inv.notes ?? null,
        };

        const nextNotes =
          input.notes === undefined
            ? (inv.notes ?? null)
            : input.notes.trim() || null;
        if (nextNotes === (inv.notes ?? null)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "لم تتغير ملاحظات الفاتورة",
          });
        }
        await tx
          .update(invoices)
          .set({
            notes: nextNotes,
          })
          .where(eq(invoices.id, input.invoiceId));

        const newFields = {
          notes: nextNotes,
        };
        await logAuditTx(tx, ctx, {
          action: "sale.invoiceCorrect",
          entityType: "invoice",
          entityId: input.invoiceId,
          oldValue: oldFields,
          newValue: { reason: input.reason, fields: newFields },
        });

        return { invoiceId: input.invoiceId };
      });
    }),

  /**
   * تصحيح الفاتورة الكامل (0168) — «عكسٌ كامل + إعادة إصدار» بفاتورةٍ جديدة مربوطة (SUPERSEDED).
   * يختلف عن `correct` أعلاه (تصحيحٌ بيانيّ محدود للملاحظات بلا مسّ البنود/الإيصال/الدفتر).
   * هذا يعكس قيود SALE/COGS/المخزون/الذمم ثم يُعيد إصدارها بالبنود/الأسعار/الكميات المصحّحة.
   * مديريّ فقط (قرار المالك §١٠، مرآة المرتجع). موافقة المدير تُغطّي تجاوز الائتمان/البيع تحت التكلفة.
   * التفصيل: docs/invoice-correction-design-2026-08-10.md. الخدمة correctSale (مُتحقَّقةٌ باختبارات).
   */
  reissue: salesCorrectionProcedure
    .input(
      z.object({
        originalInvoiceId: z.number().int().positive(),
        customerId: z.number().int().positive().nullish(),
        salesRepId: z.number().int().positive().nullish(),
        contactName: z.string().trim().max(255).nullish(),
        contactPhone: z.string().trim().max(32).nullish(),
        priceTier: tier.nullish(),
        lines: z.array(lineSchema).min(1),
        invoiceDiscount: nonNegMoneyString.nullish(),
        deliveryFee: nonNegMoneyString.nullish(),
        deliveryFree: z.boolean().optional(),
        deliveryWaivedAmount: nonNegMoneyString.nullish(),
        taxRatePercent: percentString.nullish(),
        dueDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح (YYYY-MM-DD)")
          .nullish(),
        notes: z.string().max(5000).nullish(),
        // اقتراح قبض فرقٍ عند الاعتماد أو قبض مؤكد (نقدي/بطاقة/مقسّم).
        additionalPayment: z
          .object({
            amount: positiveMoneyString,
            method: posCashPaymentMethod,
            reference: z.string().trim().max(100).nullish(),
            externalPaymentAttemptId: z.number().int().positive().nullish(),
            externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
          })
          .nullish(),
        additionalPayments: z
          .array(
            z.object({
              amount: positiveMoneyString,
              method: posCashPaymentMethod,
              reference: z.string().trim().max(100).nullish(),
              externalPaymentAttemptId: z.number().int().positive().nullish(),
              externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
            }),
          )
          .min(1)
          .max(10)
          .nullish(),
        extraCharges: z
          .array(
            z.object({
              description: z.string().trim().min(1).max(255),
              amount: positiveMoneyString,
            }),
          )
          .max(20)
          .nullish(),
        // الفرق الزائد (المصحّح < المقبوض): رصيد دائن للعميل أو استرداد نقديّ (قرار المالك الهجين).
        overpayHandling: z.enum(["CREDIT", "CASH_REFUND"]).optional(),
        // كم استُلم فعلاً من المقبوض المسجَّل (غيابه = كله). الأقل يُعكَس من وردية الأصل.
        priorPaymentReceivedAmount: nonNegMoneyString.nullish(),
        requestReview: z.boolean().optional(),
        reason: z.string().trim().min(3, "اكتب سبب التصحيح").max(500),
        clientRequestId: z.string().min(1).max(80).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const actor = {
        userId: ctx.user.id,
        branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : 0,
        role: ctx.user.role,
        scopedOwnerId: ctx.scopedOwnerId,
        invoiceScope: ctx.invoiceCorrectionScope,
      };
      // كلمة مرور الاعتماد القديمة لا تُخزَّن إطلاقاً. الاعتماد الآن قرار مستخدمٍ ثانٍ
      // على طلب صفر الأثر، وهو نفسه سلطة تجاوز الائتمان/السعر عند التنفيذ.
      const {
        reason,
        clientRequestId,
        originalInvoiceId,
        requestReview,
        ...payload
      } = input;
      const res = await requestSalesControl(
        {
          requestKey: clientRequestId ?? randomUUID(),
          invoiceId: originalInvoiceId,
          requestType: "SALES_REISSUE",
          reason,
          payload,
          requestReview: requestReview ?? false,
        },
        actor,
      );
      await logAudit(ctx, {
        action: "sale.reissue.request",
        entityType: "invoice",
        entityId: originalInvoiceId,
        newValue: {
          requestId: res.id,
          payloadHash: res.payloadHash,
          reason,
          status: res.status,
        },
      });
      // المالك ينفّذ فوراً (requestSalesControl يتحقّق من هويته من القاعدة) ⇒ تعود الفاتورة البديلة.
      const resultInvoiceId =
        "resultInvoiceId" in res && res.resultInvoiceId != null
          ? Number(res.resultInvoiceId)
          : null;
      return {
        requestId: res.id,
        status: res.status,
        replayed: res.replayed,
        resultInvoiceId,
      };
    }),

  /** سجل تصحيحات الفاتورة للمدير/المالك فقط. */
  correctionHistory: salesManagerProcedure
    .input(z.object({ invoiceId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return [];
      const invoice = (
        await db
          .select({ branchId: invoices.branchId })
          .from(invoices)
          .where(eq(invoices.id, input.invoiceId))
          .limit(1)
      )[0];
      if (!invoice) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "الفاتورة غير موجودة",
        });
      }
      // entityId وحده لا يحمل نطاقاً فرعياً؛ ثبّت ملكية المستند قبل كشف اسم الفاعل أو تفاصيل
      // التصحيح في auditLogs. المالك/الأدمن فقط يعبران الفروع وفق المصدر الموحّد.
      if (
        !canCrossBranches(ctx.user) &&
        Number(invoice.branchId) !== Number(ctx.user.branchId)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "الفاتورة لا تخصّ فرعك",
        });
      }
      return db
        .select({
          id: auditLogs.id,
          action: auditLogs.action,
          oldValue: auditLogs.oldValue,
          newValue: auditLogs.newValue,
          createdAt: auditLogs.createdAt,
          userName: users.name,
        })
        .from(auditLogs)
        .leftJoin(users, eq(auditLogs.userId, users.id))
        .where(
          and(
            eq(auditLogs.entityType, "invoice"),
            eq(auditLogs.entityId, String(input.invoiceId)),
            // التصحيح البيانيّ الخفيف (sale.invoiceCorrect) + التصحيح الكامل عكس/إعادة إصدار
            // (sale.reissue) — كلاهما يظهر في سجلّ الفاتورة كي لا يختفي أخطرُهما أثراً.
            inArray(auditLogs.action, ["sale.invoiceCorrect", "sale.reissue"]),
          ),
        )
        .orderBy(desc(auditLogs.id));
    }),

  // عزل الفرع: غير المدير يرى فواتير فرعه فقط (منع IDOR).
  // /simplify ٣٠/٦: list = listPage().rows ⇒ كاتب واحد للاستعلام، صفر تَكرار.
  list: invoiceListProcedure
    .input(salesListInput)
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return [];
      const baseConds = buildSalesListConds(
        input,
        ctx.scopedBranchId,
        ctx.scopedOwnerId,
        ctx.invoiceListScope,
      );
      const page = await paginateKeyset({
        cursor: input?.cursor,
        limit: input?.limit,
        offset: input?.offset,
        defaultLimit: 50,
        idCol: invoices.id,
        baseConds,
        runQuery: (where, lim, off) =>
          db
            .select({
              id: invoices.id,
              invoiceNumber: invoices.invoiceNumber,
              sourceType: invoices.sourceType,
              // branchId يُعرَض في عمود «الفرع» لدى المرتفعين حين الفلتر «كل الفروع» (التسمية من branches.list واجهياً).
              branchId: invoices.branchId,
              invoiceDate: invoices.invoiceDate,
              createdAt: invoices.createdAt,
              total: invoices.total,
              paidAmount: invoices.paidAmount,
              returnedTotal: invoices.returnedTotal,
              status: invoices.status,
              paymentMethod: invoices.paymentMethod,
              paymentMode: invoices.paymentMode,
              // فاتورة COD لا تحمل العميل كطرف مدين، لكن نعرض عميل أمر الخدمة الأصلي
              // كي لا تختفي طلبات واتساب تحت «عميل نقدي». ١٠/٨ (بلاغ المالك «كلها تظهر نقدي»):
              // + الزبون العابر (contactName) ومستلم الإرسالية — فاتورة توصيلٍ هاتفية كانت
              // تسقط على «عميل نقدي» رغم أن اسمه وهاتفه محفوظان.
              customerId: sql<
                number | null
              >`COALESCE(${invoices.customerId}, ${workOrders.customerId})`,
              customerName: sql<
                string | null
              >`COALESCE(${customers.name}, ${workOrderInvoiceCustomer.name}, NULLIF(${invoices.contactName}, ''), NULLIF(${deliveryConsignments.recipientName}, ''))`,
              customerPhone: sql<
                string | null
              >`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${workOrderInvoiceCustomer.whatsapp}, ''), NULLIF(${workOrderInvoiceCustomer.phone}, ''), NULLIF(${invoices.contactPhone}, ''), NULLIF(${deliveryConsignments.recipientPhone}, ''))`,
              customerAddress: sql<
                string | null
              >`COALESCE(NULLIF(${deliveryConsignments.deliveryAddress}, ''), NULLIF(${workOrders.deliveryAddress}, ''), NULLIF(${customers.address}, ''), NULLIF(${workOrderInvoiceCustomer.address}, ''))`,
              createdBy: invoices.createdBy,
              salespersonName: sql<
                string | null
              >`COALESCE(${invoices.salespersonNameSnapshot}, ${users.name})`,
              shiftId: invoices.shiftId,
              // قناة الفاتورة (١٩/٨): `sourceType` وحده لا يميّز الكاشيرات الثلاثة (كلّها POS).
              // والـ`leftJoin(shifts)` قائمٌ أصلاً لعزل النطاق ⤇ القناة مجّانية بلا عمود.
              shiftType: shifts.shiftType,
              // رقم أمر الشغل: الـjoin قائمٌ والبحث يطابقه (سطر ٣٤٧)، لكنّه **لم يُسقَط قطّ**
              // ⤇ الموظّف يبحث بالرقم فيجد الفاتورة ولا يرى في الصفّ ما يربطها بأمره.
              workOrderId: workOrders.id,
              workOrderNumber: workOrders.orderNumber,
              onlineOrderId: onlineOrders.id,
              onlineOrderNumber: onlineOrders.orderNumber,
              // شارة التصحيح في القائمة (طلب المالك ١٧/٨): كانت تُعاد في `get` وحدها
              // ⤇ فاتورةٌ مُستبدَلة تبدو في القائمة كأيّ غيرها.
              correctionOfInvoiceId: invoices.correctionOfInvoiceId,
              correctedByInvoiceId: invoices.correctedByInvoiceId,
              deviceId: invoices.posDeviceId,
              // التوصيل (٩/٨): شارة «توصيل — بيد فلان» وفلترها في شاشة الفواتير. صفّ واحد كحدّ
              // أقصى لكل فاتورة (uq_consignment_invoice) ⇒ لا مضاعفة صفوف.
              consignmentCodAmount: deliveryConsignments.codAmount, collectCreditOnDelivery: consignmentCreditCollectionSql,
              extraUnpaidAmount: sql<string>`COALESCE((SELECT SUM(GREATEST(0, fc.amount - fc.paidAmount)) FROM fulfillmentCharges fc WHERE fc.invoiceId = ${invoices.id} AND fc.status IN ('APPROVED', 'COMPLETED')), 0)`,
              consignmentId: deliveryConsignments.id,
              consignmentParcelStatus: deliveryConsignments.parcelStatus,
              consignmentPartialReturnReceived: partialReturnReceivedSql(),
              // ١٠/٨ — قناة المتجر بلا إرسالية: المرجع = رقم الطلب، والحالة تُشتقّ من الطلب المُسنَد.
              consignmentNumber: sql<
                string | null
              >`COALESCE(${deliveryConsignments.consignmentNumber}, CASE WHEN ${onlineOrders.deliveryPartyId} IS NOT NULL THEN ${onlineOrders.orderNumber} END)`,
              consignmentStatus: unifiedConsignmentStatus,
              deliveryPartyId: sql<
                number | null
              >`COALESCE(${deliveryConsignments.partyId}, ${onlineOrders.deliveryPartyId})`,
              deliveryPartyName: sql<
                string | null
              >`COALESCE(${deliveryParties.name}, ${onlineDeliveryParty.name})`,
              hasDelivery: invoices.hasDelivery,
              deliveryAddress: invoices.deliveryAddress,
              deliveryPhone: invoices.deliveryPhone,
              deliveryGovernorate: invoices.deliveryGovernorate,
              plannedDeliveryFee: invoices.plannedDeliveryFee,
              deliveryFeeCollection: invoices.deliveryFeeCollection,
              deliveryFee: invoices.deliveryFee,
              deliveryFree: invoices.deliveryFree,
              deliveryWaivedAmount: invoices.deliveryWaivedAmount,
              heldDeliveryFee: sql<string>`COALESCE((
                SELECT SUM(CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END)
                FROM receipts r
                WHERE (
                  (r.invoiceId = ${invoices.id} AND (r.referenceNumber LIKE 'DLV-FEE-INV-%' OR r.referenceNumber LIKE 'DLV-FEE-WO-%'))
                  OR (
                    r.workOrderId IS NOT NULL
                    AND r.referenceNumber = CONCAT('DLV-FEE-WO-', r.workOrderId)
                    AND EXISTS (SELECT 1 FROM workOrders wo_h WHERE wo_h.id = r.workOrderId AND wo_h.invoiceId = ${invoices.id})
                  )
                )
                  AND r.receiptStatus = 'COMPLETED'
                  AND r.receiptApprovalStatus = 'APPROVED'
              ), 0.00)`,
            })
            .from(invoices)
            .leftJoin(customers, eq(invoices.customerId, customers.id))
            .leftJoin(shifts, eq(shifts.id, invoices.shiftId))
            .leftJoin(workOrders, eq(workOrders.invoiceId, invoices.id))
            .leftJoin(
              workOrderInvoiceCustomer,
              eq(workOrders.customerId, workOrderInvoiceCustomer.id),
            )
            .leftJoin(users, eq(invoices.createdBy, users.id))
            .leftJoin(
              deliveryConsignments,
              and(
                eq(deliveryConsignments.invoiceId, invoices.id),
                ne(deliveryConsignments.status, "CANCELLED"),
              ),
            )
            .leftJoin(
              deliveryParties,
              eq(deliveryParties.id, deliveryConsignments.partyId),
            )
            .leftJoin(onlineOrders, eq(onlineOrders.invoiceId, invoices.id))
            .leftJoin(
              onlineDeliveryParty,
              eq(onlineDeliveryParty.id, onlineOrders.deliveryPartyId),
            )
            .where(where)
            .orderBy(desc(invoices.id))
            .limit(lim)
            .offset(off),
      });
      const returnedListIds = page.rows
        .filter((r) => r.status === "RETURNED")
        .map((r) => Number(r.id));
      const listExtraRemSet = returnedListIds.length
        ? await loadInvoiceIdsWithRemainingExtraCharges(db, returnedListIds)
        : new Set<number>();
      return page.rows.map((r) => ({
        ...r,
        hasRemainingExtraCharges: listExtraRemSet.has(Number(r.id)),
      }));
    }),

  // S3+S4 (٣٠/٦): listPage — صياغة keyset رسمية تُعيد `{rows, nextCursor, hasMore}`.
  // للواجهات الجَديدة (useInfiniteQuery({getNextPageParam})).
  listPage: invoiceListProcedure
    .input(salesListInput)
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db)
        return { rows: [], nextCursor: null as number | null, hasMore: false };
      const baseConds = buildSalesListConds(
        input,
        ctx.scopedBranchId,
        ctx.scopedOwnerId,
        ctx.invoiceListScope,
      );
      const { rows, hasMore, nextCursor } = await paginateKeyset({
        cursor: input?.cursor,
        limit: input?.limit,
        offset: input?.offset,
        defaultLimit: 50,
        idCol: invoices.id,
        baseConds,
        runQuery: (where, lim, off) =>
          db
            .select({
              id: invoices.id,
              invoiceNumber: invoices.invoiceNumber,
              sourceType: invoices.sourceType,
              // branchId يُعرَض في عمود «الفرع» لدى المرتفعين حين الفلتر «كل الفروع» (التسمية من branches.list واجهياً).
              branchId: invoices.branchId,
              invoiceDate: invoices.invoiceDate,
              createdAt: invoices.createdAt,
              total: invoices.total,
              paidAmount: invoices.paidAmount,
              returnedTotal: invoices.returnedTotal,
              status: invoices.status,
              paymentMethod: invoices.paymentMethod,
              paymentMode: invoices.paymentMode,
              customerId: sql<
                number | null
              >`COALESCE(${invoices.customerId}, ${workOrders.customerId})`,
              customerName: sql<
                string | null
              >`COALESCE(${customers.name}, ${workOrderInvoiceCustomer.name}, NULLIF(${invoices.contactName}, ''), NULLIF(${deliveryConsignments.recipientName}, ''))`,
              customerPhone: sql<
                string | null
              >`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${workOrderInvoiceCustomer.whatsapp}, ''), NULLIF(${workOrderInvoiceCustomer.phone}, ''), NULLIF(${invoices.contactPhone}, ''), NULLIF(${deliveryConsignments.recipientPhone}, ''))`,
              customerAddress: sql<
                string | null
              >`COALESCE(NULLIF(${deliveryConsignments.deliveryAddress}, ''), NULLIF(${workOrders.deliveryAddress}, ''), NULLIF(${customers.address}, ''), NULLIF(${workOrderInvoiceCustomer.address}, ''))`,
              createdBy: invoices.createdBy,
              salespersonName: sql<
                string | null
              >`COALESCE(${invoices.salespersonNameSnapshot}, ${users.name})`,
              shiftId: invoices.shiftId,
              // قناة الفاتورة (١٩/٨): `sourceType` وحده لا يميّز الكاشيرات الثلاثة (كلّها POS).
              // والـ`leftJoin(shifts)` قائمٌ أصلاً لعزل النطاق ⤇ القناة مجّانية بلا عمود.
              shiftType: shifts.shiftType,
              // رقم أمر الشغل: الـjoin قائمٌ والبحث يطابقه (سطر ٣٤٧)، لكنّه **لم يُسقَط قطّ**
              // ⤇ الموظّف يبحث بالرقم فيجد الفاتورة ولا يرى في الصفّ ما يربطها بأمره.
              workOrderId: workOrders.id,
              workOrderNumber: workOrders.orderNumber,
              onlineOrderId: onlineOrders.id,
              onlineOrderNumber: onlineOrders.orderNumber,
              // شارة التصحيح في القائمة (طلب المالك ١٧/٨): كانت تُعاد في `get` وحدها
              // ⤇ فاتورةٌ مُستبدَلة تبدو في القائمة كأيّ غيرها.
              correctionOfInvoiceId: invoices.correctionOfInvoiceId,
              correctedByInvoiceId: invoices.correctedByInvoiceId,
              deviceId: invoices.posDeviceId,
              // التوصيل (٩/٨) — مرآة list حرفياً (نفس الشروط تتطلّب نفس الـjoin).
              consignmentCodAmount: deliveryConsignments.codAmount, collectCreditOnDelivery: consignmentCreditCollectionSql,
              extraUnpaidAmount: sql<string>`COALESCE((SELECT SUM(GREATEST(0, fc.amount - fc.paidAmount)) FROM fulfillmentCharges fc WHERE fc.invoiceId = ${invoices.id} AND fc.status IN ('APPROVED', 'COMPLETED')), 0)`,
              consignmentId: deliveryConsignments.id,
              consignmentParcelStatus: deliveryConsignments.parcelStatus,
              consignmentPartialReturnReceived: partialReturnReceivedSql(),
              // ١٠/٨ — قناة المتجر بلا إرسالية: المرجع = رقم الطلب، والحالة تُشتقّ من الطلب المُسنَد.
              consignmentNumber: sql<
                string | null
              >`COALESCE(${deliveryConsignments.consignmentNumber}, CASE WHEN ${onlineOrders.deliveryPartyId} IS NOT NULL THEN ${onlineOrders.orderNumber} END)`,
              consignmentStatus: unifiedConsignmentStatus,
              deliveryPartyId: sql<
                number | null
              >`COALESCE(${deliveryConsignments.partyId}, ${onlineOrders.deliveryPartyId})`,
              deliveryPartyName: sql<
                string | null
              >`COALESCE(${deliveryParties.name}, ${onlineDeliveryParty.name})`,
              hasDelivery: invoices.hasDelivery,
              deliveryAddress: invoices.deliveryAddress,
              deliveryPhone: invoices.deliveryPhone,
              deliveryGovernorate: invoices.deliveryGovernorate,
              plannedDeliveryFee: invoices.plannedDeliveryFee,
              deliveryFeeCollection: invoices.deliveryFeeCollection,
              deliveryFee: invoices.deliveryFee,
              deliveryFree: invoices.deliveryFree,
              deliveryWaivedAmount: invoices.deliveryWaivedAmount,
              heldDeliveryFee: sql<string>`COALESCE((
                SELECT SUM(CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END)
                FROM receipts r
                WHERE (
                  (r.invoiceId = ${invoices.id} AND (r.referenceNumber LIKE 'DLV-FEE-INV-%' OR r.referenceNumber LIKE 'DLV-FEE-WO-%'))
                  OR (
                    r.workOrderId IS NOT NULL
                    AND r.referenceNumber = CONCAT('DLV-FEE-WO-', r.workOrderId)
                    AND EXISTS (SELECT 1 FROM workOrders wo_h WHERE wo_h.id = r.workOrderId AND wo_h.invoiceId = ${invoices.id})
                  )
                )
                  AND r.receiptStatus = 'COMPLETED'
                  AND r.receiptApprovalStatus = 'APPROVED'
              ), 0.00)`,
            })
            .from(invoices)
            .leftJoin(customers, eq(invoices.customerId, customers.id))
            .leftJoin(shifts, eq(shifts.id, invoices.shiftId))
            .leftJoin(workOrders, eq(workOrders.invoiceId, invoices.id))
            .leftJoin(
              workOrderInvoiceCustomer,
              eq(workOrders.customerId, workOrderInvoiceCustomer.id),
            )
            .leftJoin(users, eq(invoices.createdBy, users.id))
            .leftJoin(
              deliveryConsignments,
              and(
                eq(deliveryConsignments.invoiceId, invoices.id),
                ne(deliveryConsignments.status, "CANCELLED"),
              ),
            )
            .leftJoin(
              deliveryParties,
              eq(deliveryParties.id, deliveryConsignments.partyId),
            )
            .leftJoin(onlineOrders, eq(onlineOrders.invoiceId, invoices.id))
            .leftJoin(
              onlineDeliveryParty,
              eq(onlineDeliveryParty.id, onlineOrders.deliveryPartyId),
            )
            .where(where)
            .orderBy(desc(invoices.id))
            .limit(lim)
            .offset(off),
      });
      const returnedPageIds = rows
        .filter((r) => r.status === "RETURNED")
        .map((r) => Number(r.id));
      const pageExtraRemSet = returnedPageIds.length
        ? await loadInvoiceIdsWithRemainingExtraCharges(db, returnedPageIds)
        : new Set<number>();
      const enrichedRows = rows.map((r) => ({
        ...r,
        hasRemainingExtraCharges: pageExtraRemSet.has(Number(r.id)),
      }));
      return { rows: enrichedRows, nextCursor, hasMore };
    }),

  /** موظفو المبيعات الذين لديهم فواتير ضمن نطاق صلاحية المستدعي — لتغذية الفلتر بلا كشف دليل المستخدمين. */
  salespeople: invoiceListProcedure.query(async ({ ctx }) => {
    const db = getDb();
    if (!db) return [];
    const conds = [isNotNull(invoices.createdBy)];
    if (ctx.scopedBranchId != null)
      conds.push(eq(invoices.branchId, ctx.scopedBranchId));
    // ١٨/٨: مرآةُ عزل القائمة حرفياً (`buildSalesListConds`) — كان القصّ على `createdBy` وحده
    // بلا فرع أوامر الشغل، فتخلو قائمةُ فلتر «موظف المبيعات» ممّن ظهرت فواتيرهم في الجدول.
    if (ctx.scopedOwnerId != null) {
      conds.push(
        or(
          eq(invoices.createdBy, ctx.scopedOwnerId),
          eq(workOrders.createdBy, ctx.scopedOwnerId),
        )!,
      );
    }
    return db
      .select({
        id: invoices.createdBy,
        name: sql<string>`COALESCE(MAX(${invoices.salespersonNameSnapshot}), MAX(${users.name}), '—')`,
      })
      .from(invoices)
      .leftJoin(users, eq(invoices.createdBy, users.id))
      .leftJoin(workOrders, eq(workOrders.invoiceId, invoices.id))
      .where(and(...conds))
      .groupBy(invoices.createdBy)
      .orderBy(sql`name ASC`);
  }),

  // مجاميع كل النتائج المطابقة للفلتر (لا الصفحة المعروضة فقط) — نفس شروط list حتماً
  // عبر buildSalesListConds. الأموال نصّية كما تعيدها mysql2 (SUM على decimal) — لا parseFloat.
  listSummary: invoiceListProcedure
    .input(salesListInput)
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db)
        return { count: 0, totalAmount: "0", paidAmount: "0", dueAmount: "0" };
      const conds = buildSalesListConds(
        input,
        ctx.scopedBranchId,
        ctx.scopedOwnerId,
        ctx.invoiceListScope,
      );
      const hasSearch = Boolean(input?.q);
      const needsShifts =
        ctx.invoiceListScope === "reception" ||
        ctx.invoiceListScope === "print" ||
        input?.channel === "RECEPTION" ||
        input?.channel === "PRINT" ||
        input?.channel === "RETAIL";
      const needsWorkOrders =
        ctx.scopedOwnerId != null ||
        Boolean(input?.customerId) ||
        hasSearch ||
        Boolean(
          input?.paymentMethod &&
            input.paymentMethod !== "NONE" &&
            input.paymentMethod !== "MIXED",
        );
      const needsDelivery =
        Boolean(input?.delivery) || Boolean(input?.deliveryPartyId) || hasSearch;
      let summaryQuery = db
        .select({
          count: sql<number>`COUNT(*)`,
          totalAmount: sql<string>`COALESCE(SUM(CASE WHEN ${invoices.status} != 'SUPERSEDED' THEN ${invoices.total} ELSE 0 END), 0)`,
          paidAmount: sql<string>`COALESCE(SUM(CASE WHEN ${invoices.status} != 'SUPERSEDED' THEN ${invoices.paidAmount} ELSE 0 END), 0)`,
          dueAmount: sql<string>`COALESCE(SUM(CASE WHEN ${invoices.status} NOT IN ('CANCELLED', 'RETURNED', 'SUPERSEDED')
            THEN ${INVOICE_GOODS_OPEN_BALANCE} ELSE 0 END), 0)`,
        })
        .from(invoices)
        .$dynamic();
      if (hasSearch) summaryQuery = summaryQuery.leftJoin(customers, eq(invoices.customerId, customers.id));
      if (needsShifts) summaryQuery = summaryQuery.leftJoin(shifts, eq(shifts.id, invoices.shiftId));
      if (needsWorkOrders) summaryQuery = summaryQuery.leftJoin(workOrders, eq(workOrders.invoiceId, invoices.id));
      if (hasSearch) {
        summaryQuery = summaryQuery.leftJoin(workOrderInvoiceCustomer, eq(workOrders.customerId, workOrderInvoiceCustomer.id));
      }
      if (needsDelivery) {
        summaryQuery = summaryQuery
          .leftJoin(
            deliveryConsignments,
            and(eq(deliveryConsignments.invoiceId, invoices.id), ne(deliveryConsignments.status, "CANCELLED")),
          )
          .leftJoin(onlineOrders, eq(onlineOrders.invoiceId, invoices.id));
      }
      // Keep zero unused LEFT JOINs when unfiltered while preserving exact line alignment.
      const row = (await summaryQuery.where(conds.length ? and(...conds) : undefined))[0];
      return {
        count: Number(row?.count ?? 0),
        totalAmount: String(row?.totalAmount ?? "0"),
        paidAmount: String(row?.paidAmount ?? "0"),
        dueAmount: String(row?.dueAmount ?? "0"),
      };
    }),

  // عرض/طباعة فاتورة: بوّابة invoiceViewProcedure (sales≥READ أو صلاحية الاستقبال workorders:FULL) —
  // تُتيح لمشغّل الاستقبال إعادة طباعة فواتيره من طابور المحطة بلا فتح وحدة المبيعات كاملةً. محميّة بالفرع أدناه.
  get: invoiceViewProcedure
    .input(z.object({ invoiceId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return null;
      const inv = (
        await db
          .select({
            id: invoices.id,
            invoiceNumber: invoices.invoiceNumber,
            sourceType: invoices.sourceType,
            // ١٩/٨: الرابط البنيويّ بأمر الشغل (`WO-{id}`) — تشتقّ منه الشاشة مُعرّف الأمر
            // لتفتح مسار عكس فاتورة الخدمة الصفريّة (لا عمود `workOrderId` على الفاتورة).
            sourceId: invoices.sourceId,
            branchId: invoices.branchId,
            // العميل هنا مرجع عرضٍ وتشغيل لفاتورة COD فقط؛ الطرف المالي يبقى جهة التوصيل.
            // ١٠/٨: + الزبون العابر ومستلم الإرسالية (مرآة list — «عميل نقدي» للمجهول حقاً فقط).
            customerId: sql<
              number | null
            >`COALESCE(${invoices.customerId}, ${workOrders.customerId})`,
            contactName: invoices.contactName,
            contactPhone: invoices.contactPhone,
            customerName: sql<
              string | null
            >`COALESCE(${customers.name}, ${workOrderInvoiceCustomer.name}, NULLIF(${invoices.contactName}, ''), NULLIF(${deliveryConsignments.recipientName}, ''))`,
            customerPhone: sql<
              string | null
            >`COALESCE(${customers.phone}, ${workOrderInvoiceCustomer.phone}, NULLIF(${invoices.contactPhone}, ''), NULLIF(${deliveryConsignments.recipientPhone}, ''))`,
            customerAddress: sql<
              string | null
            >`COALESCE(${deliveryConsignments.deliveryAddress}, NULLIF(${onlineOrders.shippingAddress}, ''), ${customers.address}, ${workOrderInvoiceCustomer.address})`,
            recipientName: sql<
              string | null
            >`COALESCE(NULLIF(${deliveryConsignments.recipientName}, ''), ${onlineOrderCustomer.name}, NULLIF(${invoices.contactName}, ''), ${customers.name}, ${workOrderInvoiceCustomer.name})`,
            recipientPhone: sql<
              string | null
            >`COALESCE(NULLIF(${deliveryConsignments.recipientPhone}, ''), NULLIF(${onlineOrderCustomer.whatsapp}, ''), NULLIF(${onlineOrderCustomer.phone}, ''), NULLIF(${invoices.contactPhone}, ''), NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${workOrderInvoiceCustomer.whatsapp}, ''), NULLIF(${workOrderInvoiceCustomer.phone}, ''))`,
            customerBalance: sql<
              string | null
            >`COALESCE(${customers.currentBalance}, ${workOrderInvoiceCustomer.currentBalance})`,
            priceTier: invoices.priceTier,
            invoiceDate: invoices.invoiceDate,
            updatedAt: invoices.updatedAt,
            dueDate: invoices.dueDate,
            subtotal: invoices.subtotal,
            taxAmount: invoices.taxAmount,
            taxRatePercent: invoices.taxRatePercent,
            discountAmount: invoices.discountAmount,
            total: invoices.total,
            costTotal: invoices.costTotal,
            paidAmount: invoices.paidAmount,
            // #1 (تدقيق التثبيت): المتبقّي الحقيقي = total − returnedTotal − paidAmount (كـlistSummary).
            returnedTotal: invoices.returnedTotal,
            status: invoices.status,
            paymentMethod: invoices.paymentMethod,
            paymentMode: invoices.paymentMode,
            notes: invoices.notes,
            createdBy: invoices.createdBy,
            salespersonName: sql<
              string | null
            >`COALESCE(${invoices.salespersonNameSnapshot}, ${users.name})`,
            shiftId: invoices.shiftId,
            shiftType: shifts.shiftType,
            shiftOpenedAt: shifts.openedAt,
            deviceId: invoices.posDeviceId,
            cancelledByName: invoices.cancelledByNameSnapshot,
            cancelledAt: invoices.cancelledAt,
            // نسب التصحيح (0168) — كانت تُكتَب ولا يقرؤها أحد، فلا تعرف الشاشة أنّ الفاتورة
            // نتيجةُ تعديل. يغذّيان وسم «مُعدَّلة» ورابط الأصل (طلب المالك ١٧/٨: تمييزٌ بصريّ).
            correctionOfInvoiceId: invoices.correctionOfInvoiceId,
            correctedByInvoiceId: invoices.correctedByInvoiceId,
            // إفصاح التوصيل (0152): الأجرة المقبوضة، وهل أُهديت، وقيمة ما تُنوزِل عنه — تُعرَض
            // في الشاشة وتُطبَع، فيميّز الزبون «توصيل مجّاني» عن «بلا توصيل».
            deliveryFee: invoices.deliveryFee,
            deliveryFree: invoices.deliveryFree,
            deliveryWaivedAmount: invoices.deliveryWaivedAmount,
            hasDelivery: invoices.hasDelivery,
            deliveryPhone: invoices.deliveryPhone,
            plannedDeliveryFee: invoices.plannedDeliveryFee,
            deliveryFeeCollection: invoices.deliveryFeeCollection,
            // إفصاح توصيل الاستقبال (COURIER/COD): الأجرة على الإرسالية لا على الفاتورة (تمريرٌ
            // لا إيراد) — نُرجعها للعرض/الطباعة فقط كي تُظهر الفاتورة «يدفع الزبون شاملاً التوصيل».
            // ١٠/٨ — قناة المتجر (تمرير كامل): الأجرة = shippingCost على الطلب، للفواتير الجديدة
            // فقط (invoices.deliveryFee=0)؛ القديمة شحنُها داخل total فعرضُها «شاملاً» يضاعفه.
            courierName: sql<
              string | null
            >`COALESCE(${deliveryParties.name}, ${onlineDeliveryParty.name})`,
            courierFee: sql<
              string | null
            >`COALESCE(${deliveryConsignments.deliveryFee}, CASE WHEN CAST(${invoices.deliveryFee} AS DECIMAL(15,2)) > 0 THEN NULL ELSE ${onlineOrders.shippingCost} END)`,
            courierFeeCollection: sql<
              "COURIER" | "COUNTER" | "SHOP" | null
            >`COALESCE(${deliveryConsignments.feeCollection}, CASE WHEN ${onlineOrders.deliveryPartyId} IS NOT NULL THEN 'COURIER' END)`,
            consignmentCodAmount: deliveryConsignments.codAmount, collectCreditOnDelivery: consignmentCreditCollectionSql,
            consignmentId: deliveryConsignments.id,
            consignmentNumber: deliveryConsignments.consignmentNumber,
            consignmentParcelStatus: deliveryConsignments.parcelStatus,
              consignmentPartialReturnReceived: partialReturnReceivedSql(),
            // ٩/٨: حالة الإرسالية وتوقيتاها — «وين طلبي؟» كان ينقطع خيطه هنا (الرقم بلا حالة).
            consignmentStatus: unifiedConsignmentStatus,
            consignmentDispatchedAt: deliveryConsignments.dispatchedAt,
            consignmentSettledAt: deliveryConsignments.settledAt,
            onlineOrderStatus: onlineOrders.status,
            workOrderId: workOrders.id,
            workOrderNumber: workOrders.orderNumber,
            workOrderTitle: workOrders.title,
            workOrderCustomizationText: workOrders.customizationText,
            workOrderQuantity: workOrders.quantity,
            workOrderSalePrice: workOrders.salePrice,
            workOrderStatus: workOrders.status,
            workOrderPriority: workOrders.priority,
            workOrderReceptionChannel: workOrders.receptionChannel,
            workOrderDeposit: workOrders.deposit,
            workOrderMaterialsCost: workOrders.materialsCost,
            workOrderLaborCost: workOrders.laborCost,
            onlineOrderId: onlineOrders.id,
            onlineOrderNumber: onlineOrders.orderNumber,
            deliveryAddress: sql<
              string | null
            >`COALESCE(NULLIF(${deliveryConsignments.deliveryAddress}, ''), NULLIF(${invoices.deliveryAddress}, ''), NULLIF(${onlineOrders.shippingAddress}, ''))`,
            deliveryGovernorate: sql<
              string | null
            >`COALESCE(NULLIF(${deliveryConsignments.governorate}, ''), NULLIF(${invoices.deliveryGovernorate}, ''), NULLIF(${onlineOrders.governorate}, ''))`,
            externalTrackingRef: sql<
              string | null
            >`COALESCE(NULLIF(${deliveryConsignments.externalTrackingRef}, ''), NULLIF(${onlineOrders.trackingNumber}, ''))`,
            deliveryPartyId: sql<
              number | null
            >`COALESCE(${deliveryConsignments.partyId}, ${onlineOrders.deliveryPartyId})`,
            workOrderCreatedBy: workOrders.createdBy,
          })
          .from(invoices)
          .leftJoin(customers, eq(invoices.customerId, customers.id))
          .leftJoin(workOrders, eq(workOrders.invoiceId, invoices.id))
          .leftJoin(
            workOrderInvoiceCustomer,
            eq(workOrders.customerId, workOrderInvoiceCustomer.id),
          )
          .leftJoin(users, eq(invoices.createdBy, users.id))
          .leftJoin(shifts, eq(invoices.shiftId, shifts.id))
          .leftJoin(
            deliveryConsignments,
            and(
              eq(deliveryConsignments.invoiceId, invoices.id),
              ne(deliveryConsignments.status, "CANCELLED"),
            ),
          )
          .leftJoin(
            deliveryParties,
            eq(deliveryParties.id, deliveryConsignments.partyId),
          )
          .leftJoin(onlineOrders, eq(onlineOrders.invoiceId, invoices.id))
          .leftJoin(onlineOrderCustomer, eq(onlineOrderCustomer.id, onlineOrders.customerId))
          .leftJoin(
            onlineDeliveryParty,
            eq(onlineDeliveryParty.id, onlineOrders.deliveryPartyId),
          )
          .where(eq(invoices.id, input.invoiceId))
          .limit(1)
      )[0];
      if (!inv) return null;
      // عزل الفرع: لا تكشف وجود فاتورة فرع آخر لغير المدير.
      if (ctx.scopedBranchId && inv.branchId !== ctx.scopedBranchId)
        return null;
      // لا يفتح الكاشير فاتورة زميل عبر رابط مباشر، لكنه يفتح الفاتورة الناتجة من
      // أمر خدمة العملاء الذي أنشأه حتى إن قام موظف آخر بالإرسال أو التسليم.
      const invoiceViewScope = invoiceViewScopeForUser(ctx.user);
      if (invoiceViewScope === "reception") {
        // Reception operators may reprint the branch reception queue, but the fallback must never
        // become a read path into retail invoices or the wider sales module.
        // ١٨/٨: فاتورة تسليم/إرسال أُنشئت بلا وردية استقبال مفتوحة تُختَم `shiftId = NULL` — كانت
        // تسقط هنا فلا يفتحها ولا يعيد طباعتها مَن استقبل طلبها. تُقبَل بحصرٍ ضيّق على WORKORDER.
        if (
          inv.shiftType !== "RECEPTION" &&
          !(inv.shiftId == null && inv.sourceType === "WORKORDER")
        )
          return null;
      } else if (invoiceViewScope === "print") {
        // كاشير الطباعة: فواتير محطّته وحدها (لا تجزئة ولا استقبال).
        if (inv.shiftType !== "PRINT_SERVICES") return null;
      } else if (
        invoiceViewScope === "sales" &&
        ctx.scopedOwnerId != null &&
        Number(inv.createdBy) !== ctx.scopedOwnerId &&
        Number(inv.workOrderCreatedBy) !== ctx.scopedOwnerId
      ) {
        return null;
      } else if (!invoiceViewScope) {
        return null;
      }
      const printBaseUnit = alias(productUnits, "invoice_print_base_unit");
      const rawItems = await db
        .select({
          id: invoiceItems.id,
          variantId: invoiceItems.variantId,
          productUnitId: invoiceItems.productUnitId,
          workOrderId: invoiceItems.workOrderId,
          quantity: invoiceItems.quantity,
          baseQuantity: invoiceItems.baseQuantity,
          returnedBaseQuantity: invoiceItems.returnedBaseQuantity,
          unitPrice: invoiceItems.unitPrice,
          unitCost: invoiceItems.unitCost,
          lineCost: invoiceItems.lineCost,
          discountAmount: invoiceItems.discountAmount,
          total: invoiceItems.total,
          promotionId: invoiceItems.promotionId,
          promotionDiscount: invoiceItems.promotionDiscount,
          promotionName: promotions.name,
          // هدايا الفاتورة (0149): تُوسَم في شاشة الفاتورة وطباعتها — «مجاناً» لا «صفر» (الصفر
          // يُقرأ خطأَ إدخالٍ، والوسم يُثبت أنّ المجّانيّة قرارٌ مسجَّلٌ بتكلفةٍ مُرحَّلة في الدفتر).
          isGift: invoiceItems.isGift,
          itemNameSnapshot: invoiceItems.itemNameSnapshot,
          specSnapshotJson: invoiceItems.specSnapshotJson,
          serviceMaterialsSnapshotted: invoiceItems.serviceMaterialsSnapshotted,
          recipeSelections: invoiceItems.recipeSelections,
          productId: products.id,

          productName: sql<string>`COALESCE(NULLIF(${invoiceItems.itemNameSnapshot}, ''), ${products.name}, 'أمر شغل مخصص')`,
          sku: productVariants.sku,
          barcode: sql<
            string | null
          >`COALESCE(NULLIF(${productUnits.barcode}, ''), NULLIF(${productVariants.sku}, ''))`,
          variantName: productVariants.variantName,
          color: productVariants.color,
          size: productVariants.size,
          colorHex: productVariants.colorHex,
          variantKind: productVariants.variantKind,
          unitName: productUnits.unitName,
          baseUnitName: sql<string | null>`(
            SELECT CASE WHEN COUNT(*) = 1 THEN MAX(${printBaseUnit.unitName}) ELSE NULL END
            FROM ${productUnits} AS invoice_print_base_unit
            WHERE ${printBaseUnit.variantId} = ${invoiceItems.variantId}
              AND ${printBaseUnit.isBaseUnit} = TRUE
          )`,
        })
        .from(invoiceItems)
        .leftJoin(
          productVariants,
          eq(invoiceItems.variantId, productVariants.id),
        )
        .leftJoin(products, eq(productVariants.productId, products.id))
        .leftJoin(productUnits, eq(invoiceItems.productUnitId, productUnits.id))
        .leftJoin(promotions, eq(invoiceItems.promotionId, promotions.id))
        .where(eq(invoiceItems.invoiceId, input.invoiceId));
      const rawItemsWithVariant = rawItems.filter(
        (item): item is (typeof rawItems)[number] & { variantId: number } =>
          item.variantId != null,
      );
      const selectionsByItem = await loadLineRecipeSelections(db, rawItemsWithVariant);
      const items = rawItems.map(({ recipeSelections: _rawSelections, ...baseItem }) => {
        const selections = selectionsByItem.get(Number(baseItem.id));
        return selections?.length ? { ...baseItem, recipeSelections: selections } : baseItem;
      });
      const receiptShift = alias(shifts, "receiptShift");
      const receiptShiftUser = alias(users, "receiptShiftUser");
      const directPayments = await db
        .select({
          id: receipts.id,
          direction: receipts.direction,
          amount: receipts.amount,
          paymentMethod: receipts.paymentMethod,
          cashBucket: receipts.cashBucket,
          shiftId: receipts.shiftId,
          shiftUserName: receiptShiftUser.name,
          status: receipts.status,
          createdAt: receipts.createdAt,
          referenceNumber: receipts.referenceNumber,
          // attachment-upload (٥/٧): سند مربوط بهذه الفاتورة (اختياري) — رقمه + مرفقه إن وُجدا.
          voucherNumber: receipts.voucherNumber,
          attachmentUrl: receipts.attachmentUrl,
          isExtraCharge: sql<number>`EXISTS (SELECT 1 FROM fulfillmentChargePayments fcp WHERE fcp.receiptId = ${receipts.id})`,
        })
        .from(receipts)
        .leftJoin(receiptShift, eq(receiptShift.id, receipts.shiftId))
        .leftJoin(receiptShiftUser, eq(receiptShiftUser.id, receiptShift.userId))
        .where(eq(receipts.invoiceId, input.invoiceId))
        .orderBy(asc(receipts.id));
      const allocatedPayments = await loadCustomerReceiptInvoicePayments(db, input.invoiceId);
      const directPaymentIds = new Set(directPayments.map((payment) => Number(payment.id)));
      const payments = [
        ...directPayments.map((payment) => ({
          ...payment,
          isExtraCharge: Boolean(Number(payment.isExtraCharge)),
        })),
        ...allocatedPayments
          .filter((payment) => !directPaymentIds.has(payment.id))
          .map((payment) => ({
            ...payment,
            cashBucket: null as "DRAWER" | "TREASURY" | null,
            shiftId: null as number | null,
            shiftUserName: null as string | null,
            isExtraCharge: false,
          })),
      ].sort((left, right) => Number(left.id) - Number(right.id));
      const returnEntries = await db
        .select({
          id: accountingEntries.id,
          amount: accountingEntries.amount,
          receiptId: accountingEntries.receiptId,
          notes: accountingEntries.notes,
          performedBy: accountingEntries.createdBy,
          performedByName: accountingEntries.createdByNameSnapshot,
          createdAt: accountingEntries.createdAt,
          receiptPaymentMethod: receipts.paymentMethod,
          receiptReference: receipts.referenceNumber,
          receiptDescription: receipts.description,
        })
        .from(accountingEntries)
        .leftJoin(receipts, and(eq(accountingEntries.receiptId, receipts.id), eq(receipts.invoiceId, accountingEntries.invoiceId)))
        .where(
          and(
            eq(accountingEntries.invoiceId, input.invoiceId),
            eq(accountingEntries.entryType, "RETURN"),
            isNull(accountingEntries.supplierId),
          ),
        )
        .orderBy(asc(accountingEntries.id));

      const returnAuditLogs = await db
        .select({
          action: auditLogs.action,
          newValue: auditLogs.newValue,
        })
        .from(auditLogs)
        .where(
          and(
            or(
              and(
                eq(auditLogs.action, "sale.return_cart"),
                eq(auditLogs.entityType, "sale"),
              ),
              and(
                eq(auditLogs.action, RETURN_EXECUTED_AUDIT_ACTION),
                eq(auditLogs.entityType, "invoice"),
              ),
            ),
            eq(auditLogs.entityId, String(input.invoiceId)),
          ),
        );

      const rawResultAudits = returnEntries.length
        ? await db
            .select({
              action: auditLogs.action,
              entityId: auditLogs.entityId,
              newValue: auditLogs.newValue,
            })
            .from(auditLogs)
            .where(
              and(
                inArray(auditLogs.action, [
                  SALES_RETURN_CART_RESULT_ACTION,
                  "sale.return_combined_doc",
                ]),
                eq(auditLogs.entityType, "accountingEntry"),
                inArray(
                  auditLogs.entityId,
                  returnEntries.map((row) => String(row.id)),
                ),
              ),
            )
        : [];
      const resultAuditByEntity = new Map<string, (typeof rawResultAudits)[number]>();
      for (const row of rawResultAudits) {
        const keyId = String(row.entityId ?? "");
        const existing = resultAuditByEntity.get(keyId);
        if (!existing || row.action === SALES_RETURN_CART_RESULT_ACTION) {
          resultAuditByEntity.set(keyId, row);
        }
      }
      const resultAudits = Array.from(resultAuditByEntity.values());

      const historyContexts = returnEntries.map((entry) => {
        const audit = combineReturnAudits(matchReturnAudit(entry, returnEntries, returnAuditLogs),
          matchReturnAudit(entry, returnEntries, resultAudits));
        return { entry, audit, receiptId: returnReceiptId(entry, audit) };
      });
      const extraOnlyAudits = await db
        .select({
          id: auditLogs.id,
          userId: auditLogs.userId,
          userName: users.name,
          newValue: auditLogs.newValue,
          createdAt: auditLogs.createdAt,
        })
        .from(auditLogs)
        .leftJoin(users, eq(auditLogs.userId, users.id))
        .where(
          and(
            eq(auditLogs.action, "sale.return_extra_charges"),
            eq(auditLogs.entityType, "invoice"),
            eq(auditLogs.entityId, String(input.invoiceId)),
          ),
        )
        .orderBy(asc(auditLogs.id));
      const extraOnlyReceiptIds = extraOnlyAudits.flatMap((row) => {
        const nv = row.newValue as { receiptId?: unknown } | null;
        const rid = Number(nv?.receiptId);
        return Number.isSafeInteger(rid) && rid > 0 ? [rid] : [];
      });
      const historyShift = alias(shifts, "historyShift");
      const historyShiftUser = alias(users, "historyShiftUser");
      const historyReceiptIds = Array.from(
        new Set([
          ...historyContexts.flatMap((row) =>
            row.receiptId == null ? [] : [row.receiptId],
          ),
          ...extraOnlyReceiptIds,
        ]),
      );
      const historyReceipts = historyReceiptIds.length
        ? await db
            .select({
              id: receipts.id,
              amount: receipts.amount,
              paymentMethod: receipts.paymentMethod,
              cashBucket: receipts.cashBucket,
              shiftId: receipts.shiftId,
              shiftUserName: historyShiftUser.name,
              referenceNumber: receipts.referenceNumber,
            })
            .from(receipts)
            .leftJoin(historyShift, eq(historyShift.id, receipts.shiftId))
            .leftJoin(historyShiftUser, eq(historyShiftUser.id, historyShift.userId))
            .where(
              and(
                inArray(receipts.id, historyReceiptIds),
                or(eq(receipts.invoiceId, input.invoiceId), isNull(receipts.invoiceId)),
                eq(receipts.direction, "OUT"),
              ),
            )
        : [];
      const receiptById = new Map(historyReceipts.map((row) => [Number(row.id), row]));

      const returns = historyContexts.map(({ entry, audit, receiptId }) => {
        const receipt = receiptId == null ? undefined : receiptById.get(receiptId);
        const auditValue = audit?.newValue as { totalAmount?: string; payoutAmount?: string; debtOffsetAmount?: string } | undefined;
        const hasDocumentTotal = typeof auditValue?.totalAmount === "string" && auditValue.totalAmount.length > 0;
        const returnNumber =
          (audit?.newValue as any)?.returnNumber ||
          returnNumberFromText(entry.notes) ||
          returnNumberFromText(entry.receiptDescription) ||
          `SR-${entry.id}`;

        let method =
          receipt?.paymentMethod || (audit?.newValue as any)?.method;
        if (!method) {
          if (entry.notes?.includes("رصيد متجر")) method = "STORE_CREDIT";
          else if (entry.notes?.includes("معادلة ذمة")) method = "CREDIT_OFFSET";
          else if (entry.notes?.includes("بطاقة")) method = "CARD";
          else if (entry.notes?.includes("نقدي")) method = "CASH";
        }

        let disposition: "RESTOCK" | "DAMAGED" | null = null;
        const auditDisposition = (audit?.newValue as any)?.disposition;
        if (auditDisposition === "DAMAGED" || auditDisposition === "RESTOCK") disposition = auditDisposition;
        else if (entry.notes?.includes("تالف")) disposition = "DAMAGED";
        else if (entry.notes?.includes("إعادة للرف")) disposition = "RESTOCK";

        const auditItems = (audit?.newValue as any)?.items;
        let returnedLineItems: Array<{
          name: string;
          quantity: number;
          unitPrice: string;
        }> = [];
        if (Array.isArray(auditItems) && auditItems.length > 0) {
          returnedLineItems = auditItems.map((ai: any) => ({
            name: String(ai.name || ai.productName || "صنف"),
            quantity: Number(ai.quantity || 1),
            unitPrice: String(ai.unitPrice || "0"),
          }));
        }

        return {
          id: entry.id,
          returnNumber,
          amount: money(hasDocumentTotal ? auditValue!.totalAmount : entry.amount).abs().toFixed(2),
          amountSource: hasDocumentTotal ? "RETURN_TOTAL" as const : "LEDGER_ONLY" as const,
          payoutAmount: auditValue?.payoutAmount != null ? money(auditValue.payoutAmount).toFixed(2) :
            receipt ? money(receipt.amount).toFixed(2) : null,
          debtOffsetAmount: auditValue?.debtOffsetAmount != null ? money(auditValue.debtOffsetAmount).toFixed(2) : null,
          method: method ? String(method) : null,
          disposition,
          performedBy: entry.performedBy,
          performedByName: entry.performedByName,
          createdAt: entry.createdAt,
          receiptId: receipt ? Number(receipt.id) : null,
          cashBucket: receipt?.cashBucket ?? null,
          shiftId: receipt?.shiftId != null ? Number(receipt.shiftId) : null,
          shiftUserName: receipt?.shiftUserName ?? null,
          referenceNumber: receipt?.referenceNumber ?? null,
          notes: entry.notes,
          items: returnedLineItems,
        };
      });
      for (const exRow of extraOnlyAudits) {
        const nv = (exRow.newValue ?? {}) as {
          entryId?: number | null;
          returnNumber?: string | null;
          totalAmount?: string;
          payoutAmount?: string;
          debtOffsetAmount?: string;
          method?: string | null;
          disposition?: "RESTOCK" | "DAMAGED" | null;
          receiptId?: number | null;
          reason?: string | null;
          performedByName?: string | null;
          items?: Array<{ name?: string; quantity?: number; unitPrice?: string }>;
        };
        const rid =
          nv.receiptId != null && Number(nv.receiptId) > 0
            ? Number(nv.receiptId)
            : null;
        const receipt = rid != null ? receiptById.get(rid) : undefined;
        const entryId =
          nv.entryId != null && Number(nv.entryId) > 0
            ? Number(nv.entryId)
            : Number(exRow.id);
        returns.push({
          id: entryId,
          returnNumber:
            nv.returnNumber ||
            returnNumberFromText(nv.reason ?? null) ||
            `SR-${entryId}`,
          amount: money(nv.totalAmount ?? "0").abs().toFixed(2),
          amountSource: "RETURN_TOTAL" as const,
          payoutAmount:
            nv.payoutAmount != null
              ? money(nv.payoutAmount).toFixed(2)
              : receipt
                ? money(receipt.amount).toFixed(2)
                : null,
          debtOffsetAmount:
            nv.debtOffsetAmount != null
              ? money(nv.debtOffsetAmount).toFixed(2)
              : null,
          method: receipt?.paymentMethod || (nv.method ? String(nv.method) : null),
          disposition:
            nv.disposition === "RESTOCK" || nv.disposition === "DAMAGED"
              ? nv.disposition
              : null,
          performedBy: exRow.userId != null ? Number(exRow.userId) : null,
          performedByName: nv.performedByName || exRow.userName || null,
          createdAt: exRow.createdAt,
          receiptId: receipt ? Number(receipt.id) : null,
          cashBucket: receipt?.cashBucket ?? null,
          shiftId: receipt?.shiftId != null ? Number(receipt.shiftId) : null,
          shiftUserName: receipt?.shiftUserName ?? null,
          referenceNumber: receipt?.referenceNumber ?? null,
          notes: nv.reason ?? null,
          items: Array.isArray(nv.items)
            ? nv.items.map((ai) => ({
                name: String(ai.name || "أجر إضافي"),
                quantity: Number(ai.quantity || 1),
                unitPrice: String(ai.unitPrice || "0"),
              }))
            : [],
        });
      }
      returns.sort(
        (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
      );

      // أثر التعديل المنشور: المعرّفات ثابتة للتدقيق، والأسماء الحالية للعرض، مع الزمن ورقم الأصل.
      const correctionAudit =
        inv.correctionOfInvoiceId == null
          ? null
          : ((
              await db
                .select({
                  originalInvoiceId: salesControlRequests.invoiceId,
                  originalInvoiceNumber:
                    correctionOriginalInvoice.invoiceNumber,
                  requestedBy: salesControlRequests.requestedBy,
                  requestedByName: correctionRequester.name,
                  requestedAt: salesControlRequests.createdAt,
                  reviewedBy: salesControlRequests.reviewedBy,
                  reviewedByName: correctionReviewer.name,
                  reviewedAt: salesControlRequests.reviewedAt,
                })
                .from(salesControlRequests)
                .innerJoin(
                  correctionOriginalInvoice,
                  eq(
                    correctionOriginalInvoice.id,
                    salesControlRequests.invoiceId,
                  ),
                )
                .leftJoin(
                  correctionRequester,
                  eq(correctionRequester.id, salesControlRequests.requestedBy),
                )
                .leftJoin(
                  correctionReviewer,
                  eq(correctionReviewer.id, salesControlRequests.reviewedBy),
                )
                .where(
                  and(
                    eq(
                      salesControlRequests.invoiceId,
                      Number(inv.correctionOfInvoiceId),
                    ),
                    eq(salesControlRequests.resultInvoiceId, input.invoiceId),
                    eq(salesControlRequests.status, "APPROVED"),
                  ),
                )
                .orderBy(desc(salesControlRequests.id))
                .limit(1)
            )[0] ?? null);

      // توليد qrPayload موقَّعة بـ HMAC من الخادم — الواجهة تعرضها فقط
      const qrPayload = invoiceBarcodeSet({
        invoiceNumber: inv.invoiceNumber,
        invoiceDate: String(inv.invoiceDate),
        total: inv.total,
        branchId: inv.branchId,
      }).qrPayload;

      const showCost = canSeeCostForUser(ctx.user);
      const matVariants = alias(productVariants, "inv_mat_pv");
      const matProducts = alias(products, "inv_mat_p");
      const matUnits = alias(productUnits, "inv_mat_pu");

      const itemIds = items.map((it) => Number(it.id));
      const snapMatRows = itemIds.length > 0
        ? await db
            .select({
              id: invoiceItemServiceMaterials.id,
              invoiceItemId: invoiceItemServiceMaterials.invoiceItemId,
              variantId: invoiceItemServiceMaterials.materialVariantId,
              productName: matProducts.name,
              variantName: matVariants.variantName,
              sku: matVariants.sku,
              unitName: matUnits.unitName,
              baseQuantity: invoiceItemServiceMaterials.baseQuantity,
              unitCost: invoiceItemServiceMaterials.unitCost,
              lineCost: invoiceItemServiceMaterials.lineCost,
            })
            .from(invoiceItemServiceMaterials)
            .leftJoin(matVariants, eq(invoiceItemServiceMaterials.materialVariantId, matVariants.id))
            .leftJoin(matProducts, eq(matVariants.productId, matProducts.id))
            .leftJoin(
              matUnits,
              and(eq(matUnits.variantId, matVariants.id), eq(matUnits.isBaseUnit, true)),
            )
            .where(inArray(invoiceItemServiceMaterials.invoiceItemId, itemIds))
            .orderBy(asc(invoiceItemServiceMaterials.id))
        : [];

      let serviceMaterialsFull: Array<{
        id: number;
        invoiceItemId: number | null;
        variantId: number;
        productName: string;
        variantName: string | null;
        sku: string | null;
        unitName: string | null;
        baseQuantity: string;
        unitCost: string;
        lineCost: string;
        source: "INVOICE_SNAPSHOT" | "WORK_ORDER_MATERIALS";
      }> = snapMatRows.map((m) => ({
        id: Number(m.id),
        invoiceItemId: Number(m.invoiceItemId),
        variantId: Number(m.variantId),
        productName: m.productName ?? `مادة #${m.variantId}`,
        variantName: m.variantName ?? null,
        sku: m.sku ?? null,
        unitName: m.unitName ?? null,
        baseQuantity: String(m.baseQuantity),
        unitCost: String(m.unitCost ?? "0.00"),
        lineCost: String(m.lineCost ?? "0.00"),
        source: "INVOICE_SNAPSHOT",
      }));

      if (serviceMaterialsFull.length === 0 && inv.workOrderId != null) {
        const woMatRows = await db
          .select({
            id: workOrderMaterials.id,
            variantId: workOrderMaterials.variantId,
            productName: matProducts.name,
            variantName: matVariants.variantName,
            sku: matVariants.sku,
            unitName: matUnits.unitName,
            baseQuantity: workOrderMaterials.baseQuantity,
            unitCost: workOrderMaterials.unitCost,
            lineCost: workOrderMaterials.lineCost,
          })
          .from(workOrderMaterials)
          .leftJoin(matVariants, eq(workOrderMaterials.variantId, matVariants.id))
          .leftJoin(matProducts, eq(matVariants.productId, matProducts.id))
          .leftJoin(
            matUnits,
            and(eq(matUnits.variantId, matVariants.id), eq(matUnits.isBaseUnit, true)),
          )
          .where(eq(workOrderMaterials.workOrderId, Number(inv.workOrderId)))
          .orderBy(asc(workOrderMaterials.id));

        const groupedWoMats = new Map<
          number,
          {
            id: number;
            variantId: number;
            productName: string;
            variantName: string | null;
            sku: string | null;
            unitName: string | null;
            qtyD: Decimal;
            costD: Decimal;
          }
        >();
        for (const wm of woMatRows) {
          const vid = Number(wm.variantId);
          const qtyD = new Decimal(wm.baseQuantity ?? 0);
          if (qtyD.lte(0)) continue;
          const lineCostD =
            wm.lineCost != null
              ? money(wm.lineCost)
              : round2(qtyD.mul(money(wm.unitCost ?? 0)));
          const prev = groupedWoMats.get(vid);
          if (prev) {
            prev.qtyD = prev.qtyD.plus(qtyD);
            prev.costD = round2(prev.costD.plus(lineCostD));
          } else {
            groupedWoMats.set(vid, {
              id: Number(wm.id),
              variantId: vid,
              productName: wm.productName ?? `مادة #${vid}`,
              variantName: wm.variantName ?? null,
              sku: wm.sku ?? null,
              unitName: wm.unitName ?? null,
              qtyD,
              costD: lineCostD,
            });
          }
        }
        serviceMaterialsFull = Array.from(groupedWoMats.values()).map((g) => ({
          id: g.id,
          invoiceItemId: items[0] ? Number(items[0].id) : null,
          variantId: g.variantId,
          productName: g.productName,
          variantName: g.variantName,
          sku: g.sku,
          unitName: g.unitName,
          baseQuantity: g.qtyD.toFixed(4),
          unitCost: g.qtyD.gt(0) ? round2(g.costD.div(g.qtyD)).toFixed(2) : "0.00",
          lineCost: g.costD.toFixed(2),
          source: "WORK_ORDER_MATERIALS",
        }));
      }

      const [invoiceAccountingRows, movementCountRow, sadaqahRow] = await Promise.all([
        db
          .select({
            id: accountingEntries.id,
            entryType: accountingEntries.entryType,
            amount: accountingEntries.amount,
            revenue: accountingEntries.revenue,
            cost: accountingEntries.cost,
            profit: accountingEntries.profit,
            taxAmount: accountingEntries.taxAmount,
            entryDate: accountingEntries.entryDate,
            dedupeKey: accountingEntries.dedupeKey,
            notes: accountingEntries.notes,
          })
          .from(accountingEntries)
          .where(eq(accountingEntries.invoiceId, Number(inv.id)))
          .orderBy(asc(accountingEntries.id)),
        db
          .select({
            cnt: sql<number>`COUNT(*)`,
          })
          .from(inventoryMovements)
          .where(
            inv.workOrderId != null
              ? or(
                  and(
                    inArray(inventoryMovements.referenceType, ["INVOICE", "PRINT_SALE", "RETURN"]),
                    eq(inventoryMovements.referenceId, Number(inv.id)),
                  ),
                  and(
                    eq(inventoryMovements.referenceType, "WORK_ORDER"),
                    eq(inventoryMovements.referenceId, Number(inv.workOrderId)),
                  ),
                )
              : and(
                  inArray(inventoryMovements.referenceType, ["INVOICE", "PRINT_SALE", "RETURN"]),
                  eq(inventoryMovements.referenceId, Number(inv.id)),
                ),
          ),
        showCost
          ? db
              .select({
                id: sadaqahInvoiceAllocations.id,
                accrualMonth: sadaqahInvoiceAllocations.accrualMonth,
                netSaleAmount: sadaqahInvoiceAllocations.netSaleAmount,
                realizedProfit: sadaqahInvoiceAllocations.realizedProfit,
                allocatedAmount: sadaqahInvoiceAllocations.allocatedAmount,
                status: sadaqahInvoiceAllocations.status,
                settledInRunId: sadaqahInvoiceAllocations.settledInRunId,
                reasonSnapshot: sadaqahInvoiceAllocations.reasonSnapshot,
              })
              .from(sadaqahInvoiceAllocations)
              .where(eq(sadaqahInvoiceAllocations.invoiceId, Number(inv.id)))
              .limit(1)
          : Promise.resolve([]),
      ]);

      const inventoryMovementCount = Number(movementCountRow[0]?.cnt ?? 0);

      // حقل تفويض داخلي وحقول انضمام أمر الشغل الداخلية لا تخرج مسطّحة؛ تُبنى ضمن `workOrder` المهيكل.
      const {
        workOrderCreatedBy: _workOrderCreatedBy,
        workOrderTitle,
        workOrderCustomizationText,
        workOrderQuantity,
        workOrderSalePrice,
        workOrderStatus,
        workOrderPriority,
        workOrderReceptionChannel,
        workOrderDeposit,
        workOrderMaterialsCost,
        workOrderLaborCost,
        ...invoiceForView
      } = inv;

      const workOrderFull =
        inv.workOrderId != null
          ? {
              id: Number(inv.workOrderId),
              orderNumber: String(inv.workOrderNumber ?? ""),
              title: workOrderTitle ?? null,
              customizationText: workOrderCustomizationText ?? null,
              quantity: Number(workOrderQuantity ?? 1),
              salePrice: String(workOrderSalePrice ?? "0.00"),
              status: workOrderStatus ?? null,
              priority: workOrderPriority ?? null,
              receptionChannel: workOrderReceptionChannel ?? null,
              deposit: String(workOrderDeposit ?? "0.00"),
              materialsCost: String(workOrderMaterialsCost ?? "0.00"),
              laborCost: String(workOrderLaborCost ?? "0.00"),
            }
          : null;

      const itemsLineCostSumD = items.reduce(
        (acc, it) => acc.plus(money(it.lineCost ?? 0)),
        money(0),
      );
      const firstSpec = items
        .map((it) => it.specSnapshotJson)
        .find((s): s is WorkOrderInvoiceSpecSnapshot => s != null);
      const historicalCostStatus = deriveWorkOrderHistoricalCostStatus({
        sourceType: inv.sourceType,
        invoiceStatus: inv.status,
        workOrderId: inv.workOrderId,
        workOrderStatus,
        materialsCost: workOrderMaterialsCost,
        lineCost: itemsLineCostSumD.toFixed(2),
        costTotal: inv.costTotal,
        materialsCount: serviceMaterialsFull.length,
        serviceMaterialsSnapshotted: items.some((it) => it.serviceMaterialsSnapshotted === true),
        allowZeroMaterials: firstSpec?.allowZeroMaterials ?? false,
        zeroMaterialsConfirmed: firstSpec?.zeroMaterialsConfirmed ?? false,
      });

      const materialsCostSumD = round2(
        serviceMaterialsFull.reduce((acc, m) => acc.plus(money(m.lineCost)), money(0)),
      );
      const effectiveMaterialsCostD =
        materialsCostSumD.gt(0)
          ? materialsCostSumD
          : inv.sourceType === "WORKORDER"
            ? money(workOrderMaterialsCost ?? 0)
            : money(0);
      const ledgerCogsRows = invoiceAccountingRows.filter(
        (ae) =>
          ae.entryType === "SALE" ||
          ae.entryType === "RETURN" ||
          (ae.entryType === "ADJUST" &&
            typeof ae.dedupeKey === "string" &&
            (ae.dedupeKey.startsWith("WO-RETRO-COGS:") ||
              ae.dedupeKey.startsWith("WO-REVERSE-WASTE:") ||
              ae.dedupeKey.startsWith("WO-WIP-WASTE:"))),
      );
      const ledgerCogsD =
        ledgerCogsRows.length > 0
          ? round2(ledgerCogsRows.reduce((acc, ae) => acc.plus(money(ae.cost ?? 0)), money(0)))
          : itemsLineCostSumD.gt(0)
            ? round2(itemsLineCostSumD)
            : money(inv.costTotal ?? 0);
      const goodsCostD = Decimal.max(0, round2(ledgerCogsD.minus(effectiveMaterialsCostD)));
      // الضريبة المحتفَظ بها بعد المرتجعات الجزئية — نفس إسقاط reportInvoiceGoodsRevenueSql:
      // returnedTotal يشمل الضريبة المستردة، فنطرح ضريبة الصافي المتبقي لا الضريبة الأصلية كاملة.
      const originalTaxD = money(inv.taxAmount ?? 0);
      const remainingGrossD = Decimal.max(
        0,
        round2(money(inv.total).minus(money(inv.returnedTotal ?? 0))),
      );
      const returnTaxRows = invoiceAccountingRows.filter(
        (ae) => ae.entryType === "RETURN",
      );
      let remainingTaxD: Decimal;
      if (
        originalTaxD.isZero() ||
        remainingGrossD.isZero() ||
        inv.status === "RETURNED"
      ) {
        remainingTaxD = money(0);
      } else if (returnTaxRows.length > 0) {
        remainingTaxD = Decimal.max(
          0,
          round2(
            returnTaxRows.reduce(
              (acc, ae) => acc.plus(money(ae.taxAmount ?? 0)),
              originalTaxD,
            ),
          ),
        );
      } else {
        const grossBaseD = money(inv.total);
        remainingTaxD = grossBaseD.gt(0)
          ? round2(remainingGrossD.mul(originalTaxD).div(grossBaseD))
          : money(0);
      }
      const netSaleD = Decimal.max(
        0,
        round2(remainingGrossD.minus(remainingTaxD)),
      );
      const grossProfitD = round2(netSaleD.minus(ledgerCogsD));
      const marginPctD = netSaleD.gt(0)
        ? round2(grossProfitD.div(netSaleD).mul(100))
        : money(0);

      const costSummaryFull = {
        netSale: netSaleD.toFixed(2),
        goodsCost: goodsCostD.toFixed(2),
        materialsCost: effectiveMaterialsCostD.toFixed(2),
        costTotal: ledgerCogsD.toFixed(2),
        invoiceHeaderCostTotal: money(inv.costTotal ?? 0).toFixed(2),
        grossProfit: grossProfitD.toFixed(2),
        marginPercent: marginPctD.toFixed(2),
      };

      const sadaqahAllocationFull = sadaqahRow[0]
        ? {
            id: Number(sadaqahRow[0].id),
            accrualMonth: String(sadaqahRow[0].accrualMonth),
            netSaleAmount: String(sadaqahRow[0].netSaleAmount),
            realizedProfit: String(sadaqahRow[0].realizedProfit),
            allocatedAmount: String(sadaqahRow[0].allocatedAmount),
            status: String(sadaqahRow[0].status),
            settledInRunId:
              sadaqahRow[0].settledInRunId != null
                ? Number(sadaqahRow[0].settledInRunId)
                : null,
            reasonSnapshot: sadaqahRow[0].reasonSnapshot ?? null,
          }
        : null;

      const [refundCaps, exchangeAudit, returnableExtraCharges, heldFeeReceiptRows] = await Promise.all([
        loadRefundCaps(db, Number(inv.id), { includeExtraCharges: true }),
        loadInvoiceExchangeAudit(Number(inv.id)),
        loadInvoiceReturnableExtraCharges(db, Number(inv.id)),
        db
          .select({
            direction: receipts.direction,
            amount: receipts.amount,
          })
          .from(receipts)
          .where(
            and(
              eq(receipts.status, "COMPLETED"),
              or(
                and(
                  eq(receipts.invoiceId, Number(inv.id)),
                  eq(receipts.referenceNumber, `DLV-FEE-INV-${Number(inv.id)}`),
                ),
                ...(inv.workOrderId != null
                  ? [
                      and(
                        eq(receipts.workOrderId, Number(inv.workOrderId)),
                        eq(
                          receipts.referenceNumber,
                          `DLV-FEE-WO-${Number(inv.workOrderId)}`,
                        ),
                      ),
                    ]
                  : []),
              ),
            ),
          ),
      ]);
      const heldDeliveryFee = round2(
        Decimal.max(
          0,
          heldFeeReceiptRows.reduce(
            (sum, row) =>
              row.direction === "IN"
                ? sum.plus(money(row.amount))
                : sum.minus(money(row.amount)),
            money(0),
          ),
        ),
      ).toFixed(2);
      const extraCharges = await loadInvoiceExtraCharges(db, inv);
      const extraPaidForCancel =
        extraCharges?.paidAmount != null
          ? money(extraCharges.paidAmount)
          : (extraCharges?.payments?.reduce(
              (s, p) => s.plus(money(p.amount)),
              money(0),
            ) ?? money(0));
      const extraChargesRemainingD = extraCharges
        ? Decimal.max(
            0,
            money(extraCharges.total).minus(money(extraCharges.refundedTotal ?? "0")),
          )
        : money(0);
      const refundPreview = {
        refundablePaidAmount: refundCaps.pool.toFixed(2),
        refundableByMethod: Object.fromEntries(
          Array.from(refundCaps.netByMethod.entries())
            .filter(([, amt]) => amt.gt(0))
            .map(([m, amt]) => [m, amt.toFixed(2)]),
        ),
        hasRemainingExtraCharges: extraChargesRemainingD.gt(0),
        extraChargesRemaining: extraChargesRemainingD.toFixed(2),
        returnableExtraCharges,
        unpaidCodCancellationEligible: Number(inv.branchId) === Number(ctx.user.branchId) &&
          !extraPaidForCancel.gt(0) &&
          isUnpaidCodCancellationSource(inv, refundCaps.grossIn, refundCaps.grossOut,
            refundCaps.unremittedDeliveryCustody, payments),
      };

      /**
       * م٢ ق١١ — «الخطوة التالية»: حقلٌ اختياريٌّ يُلحَق بالردّ فتعرضه رقاقةُ الرأس بدل أن
       * تُخمّنه كلُّ شاشةٍ لنفسها. `hasLiveConsignment` مشتقٌّ من الحالة الموحَّدة للإرسالية
       * لا من أعمدةٍ متفرّقة. المستدعي القديم لا ينكسر — الحقلُ اضافةٌ لا تغيير.
       */
      const nextAction = deriveInvoiceNextAction({
        invoiceId: inv.id,
        status: inv.status,
        hasLiveConsignment: isOpenConsignmentStatus(inv.consignmentStatus),
        deliveryPartyLabel: inv.courierName,
        replacementInvoiceId: inv.correctedByInvoiceId,
        dueDate: inv.dueDate,
        hasUnpaidExtraCharges: extraChargesRemainingD.gt(0),
      });
      const nextActionReason =
        nextAction == null
          ? nextActionTerminalReason("SALE_INVOICE", inv.status)
          : null;

      // RBAC-10: حجب كامل ومُحكم للتكلفة والربح والهامش والصدقة المشتقة عن غير المخوّلين.
      if (!showCost) {
        const { costTotal: _c, ...invNoCost } = invoiceForView;
        invNoCost.customerBalance = null;
        const itemsNoCost = items.map(({ unitCost: _u, lineCost: _lc, ...rest }) => rest);
        const materialsNoCost = serviceMaterialsFull.map(
          ({ unitCost: _mu, lineCost: _mlc, ...rest }) => rest,
        );
        const workOrderNoCost = workOrderFull
          ? (({ materialsCost: _wmc, laborCost: _wlc, ...rest }) => rest)(workOrderFull)
          : null;
        // قيود ADJUST (تسويات التكلفة التاريخية/الهدر/الصدقة) مبالغها مشتقة من التكلفة أو الربح،
        // وملاحظات قيد SALE لأمر الشغل تحمل تفصيل المواد والأجور ⇒ نُسقط الأولى ونمسح الملاحظات.
        const accountingNoCost = invoiceAccountingRows
          .filter((ae) => ae.entryType !== "ADJUST")
          .map(({ cost: _ac, profit: _ap, notes: _an, ...rest }) => ({
            ...rest,
            notes: null,
          }));
        return {
          ...invNoCost,
          ...refundPreview,
          heldDeliveryFee,
          items: itemsNoCost,
          serviceMaterials: materialsNoCost,
          workOrder: workOrderNoCost,
          accountingEntries: accountingNoCost,
          inventoryMovementCount,
          historicalCostStatus: null,
          costSummary: null,
          sadaqahAllocation: null,
          payments,
          returns,
          correctionAudit,
          exchangeAudit,
          extraCharges,
          qrPayload,
          nextAction,
          nextActionReason,
        };
      }
      return {
        ...invoiceForView,
        ...refundPreview,
        heldDeliveryFee,
        items,
        serviceMaterials: serviceMaterialsFull,
        workOrder: workOrderFull,
        accountingEntries: invoiceAccountingRows,
        inventoryMovementCount,
        historicalCostStatus,
        costSummary: costSummaryFull,
        sadaqahAllocation: sadaqahAllocationFull,
        payments,
        returns,
        correctionAudit,
        exchangeAudit,
        extraCharges,
        qrPayload,
        nextAction,
        nextActionReason,
      };
    }),

  /** صلاحية مستقلة لا تتيح أي رافد استرداد أو إحالة إلى اعتماد نقدي. */
  cancelUnpaidCod: returnsProcedure
    .input(z.object({
      invoiceId: z.number().int().positive(),
      reason: z.string().trim().min(3).max(500),
      clientRequestId: z.string().trim().min(1).max(80),
    }).strict())
    .mutation(async ({ input, ctx }) => {
      const executed = await cancelSale({ ...input, refundPaymentMethod: "CASH",
        enforceOperationalDecision: true, unpaidCodOnly: true }, {
        userId: ctx.user.id, branchId: Number(ctx.user.branchId ?? 0), role: ctx.user.role,
      });
      return { ...executed, mode: "EXECUTED" as const };
    }),

  // إلغاء فاتورة بيع كاملاً (قرار مالك ١٢/٨) — عكسٌ كامل + إرجاع مخزون + استرداد بجهة صرفٍ مُصرَّحة.
  // returnsProcedure ⇒ كاشير تجزئة أو استقبال أو طباعة بفرع مُسنَد. الحراس البقية (الفترة/الحالة/
  // ملكية الفرع/الكروت الرقمية/أمر الشغل) داخل cancelSale، بمعاملة ذرّية واحدة.
  cancel: returnsProcedure
    .input(
      z.object({
        invoiceId: z.number().int().positive(),
        // «لا دينار بلا مسار/سند/قيد» — طريقة الاسترداد إلزاميّة، لا افتراضية.
        refundPaymentMethod: z.enum(["CASH", "CARD", "CHECK", "TRANSFER", "WALLET", "MIXED"]),
        refunds: z
          .array(
            z.object({
              method: method,
              amount: positiveMoneyString,
              reference: z.string().trim().min(1).max(100).nullish(),
            }),
          )
          .min(1)
          .max(10)
          .optional(),
        // مرجع عملية جهاز الدفع — إلزاميّ للردّ بالبطاقة (تفرضه الخدمة، لا مجرّد تزيين واجهة).
        reference: z.string().trim().min(1).max(100).optional(),
        /** مصدر الصرف النقدي المحدَّد من منتقي روافد الردّ (درج وردية محددة أو خزينة الفرع). */
        refundCashBucket: z.enum(["DRAWER", "TREASURY"]).optional(),
        refundShiftId: z.number().int().positive().optional(),
        reason: z.string().trim().min(3).max(500),
        // idempotency: نفس المفتاح ⇒ إلغاءٌ واحد (لا استرداد/عكس مزدوج عند النقر المزدوج/إعادة الشبكة).
        clientRequestId: z.string().min(1).max(80).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      // ملكية الفرع تُفحص داخل الخدمة (admin يعبُر) — لكن نُلزم أدوار غير-admin بفرعٍ مُسنَد.
      if (ctx.user.role !== "admin" && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر طلب إلغاء الفاتورة",
            why: "لا فرع مُسنَد لهذا المستخدم — لا يمكن إلغاء فاتورة",
            doThis: "سجّل الدخول بحسابٍ مُسنَد لفرعٍ تشغيلي لإلغاء الفاتورة",
          }),
        });
      }
      const actor = {
        userId: ctx.user.id,
        branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
        operationalCaps: ctx.user.resolvedOperationalCaps,
      };
      const db = getDb();
      let mixedHasCardRail = false;
      if (input.refundPaymentMethod === "MIXED" && db) {
        const caps = await loadRefundCaps(db, input.invoiceId, {
          includeExtraCharges: true,
        });
        mixedHasCardRail = (caps.netByMethod.get("CARD") ?? money(0)).gt(0);
      }
      const involvesCardRail =
        input.refundPaymentMethod === "CARD" ||
        mixedHasCardRail ||
        Boolean(input.refunds?.some((r) => r.method === "CARD"));
      const controlRequestInput = {
        requestKey: input.clientRequestId ?? randomUUID(),
        invoiceId: input.invoiceId,
        requestType: "SALES_CANCEL" as const,
        reason: input.reason,
        payload: {
          refundPaymentMethod: input.refundPaymentMethod,
          ...(input.refundCashBucket ? { refundCashBucket: input.refundCashBucket } : {}),
          ...(input.refundShiftId != null ? { refundShiftId: input.refundShiftId } : {}),
          ...(input.refunds
            ? {
                refunds: input.refunds.map((r) => ({
                  ...r,
                  reference: r.method === "CARD" ? null : (r.reference ?? null),
                })),
              }
            : {}),
          // مرجع البطاقة يثبته المراجع بعد قبول الطلب، لا منشئ الطلب قبل معرفة القرار.
          reference: involvesCardRail ? null : (input.reference ?? null),
        },
      };
      const controlReplay = input.clientRequestId
        ? await replaySalesControlRequest(controlRequestInput, actor)
        : null;
      if (controlReplay) {
        noteIdempotentAuditReplay();
        if (controlReplay.status === "APPROVED" && controlReplay.cancellation) {
          return {
            mode: "EXECUTED" as const,
            status: "EXECUTED" as const,
            requestId: controlReplay.id,
            replayed: true,
            ...controlReplay.cancellation,
          };
        }
        return {
          mode: "APPROVAL_REQUIRED" as const,
          requestId: controlReplay.id,
          status: controlReplay.status,
          replayed: true,
        };
      }
      try {
        const hasPrematureCardReference =
          (input.refundPaymentMethod === "CARD" && input.reference?.trim()) ||
          (involvesCardRail &&
            (Boolean(input.reference?.trim()) ||
              Boolean(input.refunds?.some((r) => r.method === "CARD" && r.reference?.trim()))));
        if (hasPrematureCardReference) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذر قبول مرجع رد البطاقة من طالب الإلغاء",
              why: "يجب تحديد الحاجة إلى الاعتماد قبل تنفيذ الرد على جهاز البطاقة",
              doThis: "أعد إرسال طلب الإلغاء بلا مرجع؛ ينفذ المراجع المستقل رد البطاقة ويثبت مرجعه عند الاعتماد",
            }),
          });
        }
        if (involvesCardRail) {
          throw new OperationalApprovalRequiredError({
            result: "APPROVAL_REQUIRED",
            reason: "رد البطاقة ينفذه المراجع المستقل بعد قبول طلب الإلغاء",
            approvalOperation: "salesControl.requestCancel",
          });
        }
        const executed = await cancelSale(
          { ...input, enforceOperationalDecision: true },
          actor,
        );
        await logAudit(ctx, {
          action: "sale.cancel.direct",
          entityType: "invoice",
          entityId: input.invoiceId,
          newValue: {
            refundAmount: executed.refundAmount,
            reason: input.reason,
            decision: executed.operationalDecision,
          },
        });
        return {
          mode: "EXECUTED" as const,
          status: "EXECUTED" as const,
          requestId: null,
          replayed: executed.idempotentReplay === true,
          invoiceId: executed.invoiceId,
          refundAmount: executed.refundAmount,
          refundVoucherNumber: executed.refundVoucherNumber,
          pendingRefundAmount: executed.pendingRefundAmount,
          refundCashBucket: executed.refundCashBucket ?? null,
          refundShiftId: executed.refundShiftId ?? null,
          refundShiftUserName: executed.refundShiftUserName ?? null,
          decision: executed.operationalDecision,
        };
      } catch (error) {
        if (!(error instanceof OperationalApprovalRequiredError)) throw error;
        const res = await requestSalesControl(controlRequestInput, actor);
        await logAudit(ctx, {
          action: "sale.cancel.request",
          entityType: "invoice",
          entityId: input.invoiceId,
          newValue: {
            requestId: res.id,
            payloadHash: res.payloadHash,
            reason: input.reason,
            decision: error.decision,
          },
        });
        return {
          mode: "APPROVAL_REQUIRED" as const,
          requestId: res.id,
          status: res.status,
          replayed: res.replayed,
          decision: error.decision,
        };
      }
    }),

  /** شطب دين معدوم محكوم لفاتورة آجلة (المالك فقط) — يقيد Dr LOSSES / Cr AR ويرتبط باسترداد عمولات NET_SALES/PROFIT. */
  writeOffBadDebt: ownerProcedure
    .input(
      z.object({
        invoiceId: z.number().int().positive(),
        amount: positiveMoneyString.optional(),
        reason: z.string().trim().min(5, "السبب مطلوب (٥ أحرف على الأقل)").max(240),
        clientRequestId: z.string().trim().min(8).max(120).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await writeOffInvoiceBadDebt(
        {
          invoiceId: input.invoiceId,
          amount: input.amount,
          reason: input.reason,
          clientRequestId: input.clientRequestId ?? randomUUID(),
        },
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? 0,
          role: ctx.user.role,
          isOwner: Boolean(ctx.user.isOwner),
        },
      );
      await logAudit(ctx, {
        action: "sale.writeOffBadDebt",
        entityType: "invoice",
        entityId: input.invoiceId,
        newValue: {
          amount: res.writtenOffAmount,
          reason: input.reason,
          replayed: res.replayed,
        },
      });
      return res;
    }),
});
