/**
 * خدمة التغذية العكسية ورضا الزبائن وإدارة الشكاوى والأثر الذكي (CRM Feedback & Quality Hub).
 *
 * تربط تقييمات الزبائن بمحطات العمل وأوامر الشغل والفواتير، وتُحلل المشاعر،
 * وتُصدر كوبونات ترضية وإهداء فورية مع تسجيل سجل التدقيق الإلزامي.
 */

import { randomBytes, createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import Decimal from "decimal.js";
import { appErrorMessage } from "@shared/errors";
import {
  FEEDBACK_CATEGORIES,
  type FeedbackCategory,
  ROOT_CAUSE_STATIONS,
  type RootCauseStation,
  ISSUE_STATUSES,
  type IssueStatus,
  SENTIMENTS,
  type Sentiment,
} from "@shared/customerFeedback";
import {
  branches,
  couponPrograms,
  coupons,
  customerFeedback,
  customers,
  invoices,
  promotions,
  users,
  workOrders,
} from "../../drizzle/schema";
import { getDb } from "../db";
import { canCrossBranches } from "../lib/branchAuthority";
import { logAuditTx } from "./auditService";
import { loadCurrentOperationalAuthorityTx } from "./authorization/currentOperationalAuthority";
import { getAiStudioRuntime } from "./imageStudioSettingsService";
import { requireDb, withTx, type Actor, type MaybeScopedActor } from "./tx";
import { extractInsertId } from "../lib/insertId";
import { baghdadToday, parseBusinessYmd } from "./businessDay";

export {
  FEEDBACK_CATEGORIES,
  type FeedbackCategory,
  ROOT_CAUSE_STATIONS,
  type RootCauseStation,
  ISSUE_STATUSES,
  type IssueStatus,
  SENTIMENTS,
  type Sentiment,
};

export interface CreateCustomerFeedbackInput {
  customerId: number;
  branchId?: number | null;
  workOrderId?: number | null;
  invoiceId?: number | null;
  rating: number; // 1 to 5
  category: FeedbackCategory | string;
  comment?: string | null;
  rootCauseStation?: RootCauseStation | string | null;
  resolutionAction?: string | null;
  issueStatus?: IssueStatus;
}

export interface UpdateFeedbackStatusInput {
  feedbackId: number;
  customerId: number;
  issueStatus: IssueStatus;
  resolutionAction?: string | null;
  rootCauseStation?: RootCauseStation | string | null;
}

export interface IssueInstantGiftInput {
  customerId: number;
  amount: string;
  reason?: "COMPENSATION" | "VIP_GIFT" | "WELCOME" | string;
  feedbackId?: number | null;
  notes?: string | null;
  daysValid?: number;
}

function normalizeCode(value: string): string {
  return value.trim().toUpperCase().replace(/\s+/g, "");
}

export function hashCouponCode(code: string): string {
  return createHash("sha256").update(normalizeCode(code), "utf8").digest("hex");
}

export function generateGiftCode(prefix = "GIFT"): string {
  const safePrefix =
    prefix
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 8) || "GIFT";
  const token = randomBytes(4).toString("hex").toUpperCase();
  return `${safePrefix}-${token.slice(0, 4)}-${token.slice(4)}`;
}

/**
 * تحليل المشاعر وصياغة الإرشاد الذكي عبر خوارزمية تشغيلية محكمة
 * مع استدعاء اختياري لنموذج Gemini حين يتوفر المفتاح.
 */
export async function analyzeFeedbackSentimentAndGuidance(params: {
  rating: number;
  category: string;
  comment?: string | null;
  customerName?: string;
  ltv?: string;
}): Promise<{ sentiment: Sentiment; smartGuidance: string }> {
  const comment = params.comment?.trim() || "";
  const rating = Math.max(1, Math.min(5, Math.round(params.rating)));

  // فحص استدعاء Gemini الذكي إن كان المفتاح متوفراً
  try {
    const aiRuntime = await getAiStudioRuntime();
    const apiKey = aiRuntime?.apiKey || process.env.GEMINI_API_KEY;

    if (apiKey && comment.length >= 4) {
      const prompt = `أنت مساعد تشغيلي ذكي لمطبعة تجارية في العراق (المكتبة العربية للطباعة).
حلل تقييم العميل التالي وأعد JSON حصراً:
اسم العميل: "${params.customerName || "عميل"}"
التقييم: ${rating} من 5 نجوم
التصنيف: ${params.category}
ملاحظة العميل: "${comment}"
المطلوب إعادته كائن JSON بالشكل التالي حصراً:
{
  "sentiment": "POSITIVE" | "NEUTRAL" | "NEGATIVE",
  "smartGuidance": "إرشاد عملي موجز للموظف أو الكاشير للتعامل مع هذا العميل"
}`;

      const res = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json" },
          }),
          signal: AbortSignal.timeout(3500),
        },
      );

      if (res.ok) {
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) {
          const parsed = JSON.parse(text);
          if (
            parsed &&
            typeof parsed.smartGuidance === "string" &&
            ["POSITIVE", "NEUTRAL", "NEGATIVE"].includes(parsed.sentiment)
          ) {
            return {
              sentiment: parsed.sentiment as Sentiment,
              smartGuidance: parsed.smartGuidance.slice(0, 400),
            };
          }
        }
      }
    }
  } catch {
    // التراجع التلقائي للذكاء التشغيلي المدمج عند تعذر الاتصال
  }

  // محرك الذكاء التشغيلي والقواعد الخبيرة
  let sentiment: Sentiment = "NEUTRAL";
  let smartGuidance = "";

  if (rating >= 4) {
    sentiment = "POSITIVE";
    smartGuidance =
      "الزبون راضٍ جداً عن جودة الطباعة والتعامل. يُنصح بدعوته لتقييم المطبعة على Google Maps وتقديم عروض الطباعة الدورية لتعزيز ولائه.";
  } else if (rating === 3) {
    sentiment = "NEUTRAL";
    smartGuidance =
      "تقييم متوسط ومحايد. يرجى الاستفسار من الزبون بلطف عن تفاصيل تجربته مع سرعة التسليم وجودة الألوان لتحسين مستوى الرضا.";
  } else {
    sentiment = "NEGATIVE";
    switch (params.category) {
      case "PRINT_DELAY":
        smartGuidance =
          "تنبيه تأخير سابق: عانى الزبون من بطء في استلام المطبوعات. يرجى تأكيد الموعد النهائي بدقة وإعطاء أمره أولوية على خط الإنتاج وإهدائه كوبون ترضية.";
        break;
      case "COLOR_QUALITY":
        smartGuidance =
          "تنبيه تطابق ألوان: واجه الزبون ملاحظة على ألوان الطباعة. يُلزم الفني بطباعة عينة بروفة ومطابقتها مع شاشة المعايرة قبل سحب الكمية كاملة.";
        break;
      case "CUTTING":
        smartGuidance =
          "تنبيه دقة القص: سجل الزبون عتباً على دقة الأبعاد أو هوامش القص. وجّه محطة التشطيب لمراجعة علامات القص وهوامش الأمان بتركيز 100%.";
        break;
      case "LAMINATION":
        smartGuidance =
          "تنبيه سلفنة وحراري: لوحظت مشاكل في تغليف السلفنة. تأكد من تماسك الحرارة والضغط قبل تسليم المنتج النهائي للزبون.";
        break;
      case "DELIVERY":
        smartGuidance =
          "تنبيه شحن وتوصيل: واجه الزبون إشكالاً في التوصيل. يُنصح بمتابعة سائق التوصيل والتأكيد على التغليف الحامي وعنوان التسليم بدقة.";
        break;
      default:
        smartGuidance =
          "الزبون لديه شكوى غير مغلقة وعتب سابق. تعامل معه باهتمام استثنائي، واعرض عليه فوراً فحص مطبوعاته أو تعويضه بقسيمة هدية ترضية.";
        break;
    }
  }

  return { sentiment, smartGuidance };
}

export interface CustomerSmartGuidanceInput {
  hasOpenComplaint: boolean;
  isOverCreditLimit: boolean;
  isNearCreditLimit: boolean;
  isVip: boolean;
  frequentCustomer: boolean;
  canSeeBalance: boolean;
  creditLimit?: string | null;
  creditUsagePercent?: number;
  ltvFormatted?: string;
  latestFeedback?: {
    rating: number;
    issueStatus?: string | null;
    smartGuidance?: string | null;
  } | null;
}

/**
 * صياغة الإرشاد الذكي المركب للزبون وفق هرم أولويات تشغيلي ومالي صارم
 */
export function computeCustomerSmartGuidance(
  p: CustomerSmartGuidanceInput,
): string {
  // 1. أولوية قصوى: شكوى قيد المتابعة غير محلولة
  if (p.hasOpenComplaint) {
    if (
      p.latestFeedback &&
      (p.latestFeedback.issueStatus === "NEW" ||
        p.latestFeedback.issueStatus === "IN_PROGRESS") &&
      p.latestFeedback.smartGuidance
    ) {
      return p.latestFeedback.smartGuidance;
    }
    return "تنبيه تشغيلي عاجل: الزبون لديه شكوى قيد المتابعة لم تحل بعد. تعامل معه بأولوية وعناية فائقة واعرض عليه حلولاً سريعة.";
  }

  // 2. أولوية مالية: تجاوز سقف الائتمان المحدد
  if (p.isOverCreditLimit) {
    return p.canSeeBalance && p.creditLimit
      ? `تنبيه سقف الدين: الزبون تجاوز سقف الائتمان المحدد (${p.creditLimit} د.ع). يرجى تحصيل دفعة قبل بدء عمل جديد.`
      : "تنبيه سقف الدين: الزبون تجاوز سقف الائتمان المحدد. يرجى تحصيل دفعة قبل بدء عمل جديد.";
  }

  // 3. أولوية مالية: مشارفة سقف الائتمان
  if (p.isNearCreditLimit) {
    return p.canSeeBalance && p.creditLimit
      ? `تنبيه ائتماني: الزبون استنفد ${p.creditUsagePercent ?? 0}% من سقف الائتمان (${p.creditLimit} د.ع).`
      : "تنبيه ائتماني: الزبون قارب سقف الائتمان.";
  }

  // 4. ملاحظة جودة أو تقييم سلبي/متوسط سابق للزبون
  if (
    p.latestFeedback &&
    p.latestFeedback.rating <= 3 &&
    p.latestFeedback.smartGuidance
  ) {
    return p.latestFeedback.smartGuidance;
  }

  // 5. تقدير كبار العملاء VIP
  if (p.isVip) {
    return p.canSeeBalance && p.ltvFormatted
      ? `زبون ذهبي VIP — إجمالي إنفاقه ${p.ltvFormatted} د.ع. يرجى تقديم أولوية قصوى ومراعاة خاصة في التسليم وجودة الطباعة.`
      : "زبون ذهبي VIP — يرجى تقديم أولوية قصوى ومراعاة خاصة في التسليم وجودة الطباعة.";
  }

  // 6. تقدير الزبائن الدائمين المتكررين
  if (p.frequentCustomer) {
    return "زبون متكرر ودائم. احرص على سرعة الخدمة وعرض العروض الترويجية الحالية.";
  }

  // 7. إرشاد التقييم الإيجابي الأخير إن وجد
  if (p.latestFeedback?.smartGuidance) {
    return p.latestFeedback.smartGuidance;
  }

  // 8. الترحيب الافتراضي
  return "زبون مرحب به. احرص على تقديم أفضل تجربة طباعة وسؤاله عن رضا الخدمة.";
}

/**
 * تسجيل تقييم أو شكوى جديدة للعميل
 */
export async function recordCustomerFeedback(
  input: CreateCustomerFeedbackInput,
  actor: Actor | MaybeScopedActor,
) {
  const rating = Math.max(1, Math.min(5, Math.round(input.rating)));
  const defaultStatus: IssueStatus =
    input.issueStatus ??
    (rating <= 2 ? "NEW" : rating === 3 ? "IN_PROGRESS" : "RESOLVED");

  // قراءة تمهيدية سريعة خارج المعاملة حتى لا يحتجز نداء Gemini الخارجي (حتى 3.5 ثانية) اتصالاً أو أقفالاً في MySQL
  const preDb = getDb();
  let preCustomerName: string | undefined;
  if (preDb) {
    const [preCustomer] = await preDb
      .select({ id: customers.id, name: customers.name })
      .from(customers)
      .where(eq(customers.id, input.customerId))
      .limit(1);
    if (!preCustomer) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذر تسجيل التقييم",
          why: "الزبون غير موجود في النظام",
          doThis: "تحقق من اختيار الزبون الصحيح أولاً",
        }),
      });
    }
    preCustomerName = preCustomer.name;
  }

  const { sentiment, smartGuidance } =
    await analyzeFeedbackSentimentAndGuidance({
      rating,
      category: input.category,
      comment: input.comment,
      customerName: preCustomerName,
    });

  return withTx(async (tx) => {
    // التحقق الذري من وجود العميل والروابط داخل المعاملة لحظة الإدراج
    const [customer] = await tx
      .select({ id: customers.id, name: customers.name })
      .from(customers)
      .where(eq(customers.id, input.customerId))
      .limit(1);

    if (!customer) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذر تسجيل التقييم",
          why: "الزبون غير موجود في النظام",
          doThis: "تحقق من اختيار الزبون الصحيح أولاً",
        }),
      });
    }

    // التحقق من صحة ربط الفاتورة بالعميل لمنع ثغرات IDOR
    if (input.invoiceId != null) {
      const [inv] = await tx
        .select({ id: invoices.id, customerId: invoices.customerId })
        .from(invoices)
        .where(eq(invoices.id, input.invoiceId))
        .limit(1);

      if (!inv || inv.customerId !== input.customerId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر ربط الفاتورة بالتقييم",
            why: "الفاتورة المحددة غير موجودة أو لا تخص هذا الزبون",
            doThis: "تأكد من اختيار فاتورة صحيحة صادرة لنفس الزبون",
          }),
        });
      }
    }

    // التحقق من صحة ربط أمر الشغل بالعميل لمنع ثغرات IDOR
    if (input.workOrderId != null) {
      const [wo] = await tx
        .select({ id: workOrders.id, customerId: workOrders.customerId })
        .from(workOrders)
        .where(eq(workOrders.id, input.workOrderId))
        .limit(1);

      if (!wo || wo.customerId !== input.customerId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر ربط أمر الشغل بالتقييم",
            why: "أمر الشغل المحدد غير موجود أو لا يخص هذا الزبون",
            doThis: "تأكد من اختيار أمر شغل صحيح صادر لنفس الزبون",
          }),
        });
      }
    }

    const now = new Date();

    const [insertResult] = await tx.insert(customerFeedback).values({
      customerId: input.customerId,
      branchId: input.branchId ?? actor.branchId ?? null,
      workOrderId: input.workOrderId ?? null,
      invoiceId: input.invoiceId ?? null,
      rating,
      category: input.category,
      sentiment,
      comment: input.comment?.trim() || null,
      issueStatus: defaultStatus,
      rootCauseStation: input.rootCauseStation || null,
      resolutionAction: input.resolutionAction || null,
      resolvedBy:
        defaultStatus === "RESOLVED" || defaultStatus === "CLOSED"
          ? actor.userId
          : null,
      resolvedAt:
        defaultStatus === "RESOLVED" || defaultStatus === "CLOSED" ? now : null,
      smartGuidance,
      createdBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    });

    const feedbackId = extractInsertId(insertResult);

    await logAuditTx(tx, actor, {
      action: "crm.feedback.create",
      entityType: "customerFeedback",
      entityId: feedbackId,
      newValue: {
        customerId: input.customerId,
        rating,
        category: input.category,
        sentiment,
        issueStatus: defaultStatus,
      },
    });

    return {
      feedbackId,
      rating,
      sentiment,
      issueStatus: defaultStatus,
      smartGuidance,
    };
  });
}

/**
 * تحديث حالة الشكوى (جديدة -> قيد المعالجة -> تم الحل والتعويض)
 */
export async function updateCustomerFeedbackStatus(
  input: UpdateFeedbackStatusInput,
  actor: Actor | MaybeScopedActor,
) {
  return withTx(async (tx) => {
    const whereClause = and(
      eq(customerFeedback.id, input.feedbackId),
      eq(customerFeedback.customerId, input.customerId),
    );

    const [existing] = await tx
      .select()
      .from(customerFeedback)
      .where(whereClause)
      .for("update")
      .limit(1);

    if (!existing) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "سجل الشكوى غير موجود",
          why: "لم يتم العثور على سجل التقييم أو الشكوى في النظام برقم المعرف المحدد أو أنه لا يخص هذا الزبون",
          doThis: "تحقق من اختيار سجل الشكوى الصحيح وأعد المحاولة",
        }),
      });
    }

    if (!canCrossBranches(actor)) {
      if (actor.branchId == null || Number(actor.branchId) <= 0) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر تحديث حالة الشكوى",
            why: "حسابك غير مرتبط بفرع تشغيلي مسند",
            doThis: "اطلب من مدير النظام إسناد فرع لحسابك ثم أعد المحاولة",
          }),
        });
      }
      let effectiveBranchId = existing.branchId;
      if (effectiveBranchId == null && existing.workOrderId != null) {
        const [linkedWo] = await tx
          .select({ branchId: workOrders.branchId })
          .from(workOrders)
          .where(eq(workOrders.id, existing.workOrderId))
          .limit(1);
        effectiveBranchId = linkedWo?.branchId ?? null;
      }
      if (
        effectiveBranchId == null ||
        Number(effectiveBranchId) !== Number(actor.branchId)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا تملك صلاحية تحديث شكوى لفرع آخر",
            why: "تحديث حالة الشكاوى لغير الإدارة العامة محصور بفرعك المسند فقط",
            doThis: "عالج الشكاوى التابعة لفرعك أو اطلب من مدير النظام المتابعة",
          }),
        });
      }
    }

    const isResolved =
      input.issueStatus === "RESOLVED" || input.issueStatus === "CLOSED";
    const now = new Date();

    await tx
      .update(customerFeedback)
      .set({
        issueStatus: input.issueStatus,
        resolutionAction: input.resolutionAction ?? existing.resolutionAction,
        rootCauseStation: input.rootCauseStation ?? existing.rootCauseStation,
        resolvedBy: isResolved ? (existing.resolvedBy ?? actor.userId) : null,
        resolvedAt: isResolved ? (existing.resolvedAt ?? now) : null,
        updatedAt: now,
      })
      .where(whereClause);

    await logAuditTx(tx, actor, {
      action: "crm.feedback.statusUpdate",
      entityType: "customerFeedback",
      entityId: input.feedbackId,
      oldValue: { status: existing.issueStatus },
      newValue: {
        status: input.issueStatus,
        resolutionAction: input.resolutionAction,
      },
    });

    return { ok: true, status: input.issueStatus };
  });
}

/**
 * إصدار قسيمة هدية فورية لزبون (Instant Gift Coupon)
 * تستخدم لترضية الزبائن وتكريم كبار العملاء مع إنشاء البرنامج والعرض أصولياً إن لم يوجد.
 */
export async function issueCustomerInstantGift(
  input: IssueInstantGiftInput,
  actor: Actor | MaybeScopedActor,
) {
  return withTx(async (tx) => {
    // التحقق من صحة المبلغ المالي وسقف الخصم التشغيلي للموظف
    const amountDec = new Decimal(input.amount.trim() || "0");
    if (!amountDec.isPositive() || amountDec.isZero()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مبلغ قسيمة الهدية غير صالح",
          why: `المبلغ المدخل (${input.amount}) يجب ان يكون رقما موجبا اكبر من الصفر`,
          doThis: "ادخل مبلغا صحيحا وموجبا بالدينار العراقي للمتابعة",
        }),
      });
    }

    const authority = await loadCurrentOperationalAuthorityTx(tx, actor.userId);
    if (!authority.isOwner && authority.caps.maxDiscountAmountIqd !== null) {
      const maxCap = new Decimal(authority.caps.maxDiscountAmountIqd);
      if (amountDec.gt(maxCap)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تجاوز السقف المالي المسموح لقسائم الترضية",
            why: `قيمة القسيمة المطلوبة (${amountDec.toFixed(2)} د.ع) تتجاوز سقف الخصم المعتمد لحسابك (${maxCap.toFixed(2)} د.ع)`,
            doThis: "قلل مبلغ القسيمة ضمن سقف صلاحيتك او اطلب من المدير الاعلى اصدارها",
          }),
        });
      }
    }

    const [customer] = await tx
      .select({
        id: customers.id,
        name: customers.name,
        phone: customers.phone,
        whatsapp: customers.whatsapp,
      })
      .from(customers)
      .where(eq(customers.id, input.customerId))
      .limit(1);

    if (!customer) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "الزبون غير موجود",
          why: "لم يتم العثور على بيانات الزبون المحدد في قاعدة البيانات",
          doThis: "اختر زبوناً مسجلاً في النظام قبل إصدار قسيمة الهدية",
        }),
      });
    }

    const now = new Date();
    const daysValid = Math.max(1, input.daysValid ?? 30);
    const todayBaghdad = baghdadToday(now);
    const { y, m, d } = parseBusinessYmd(todayBaghdad);
    const validUntilDate = new Date(Date.UTC(y, m - 1, d + daysValid));
    const validToYmd = validUntilDate.toISOString().slice(0, 10);

    // عزل برنامج القسائم حسب المبلغ وتاريخ الانتهاء الدقيق حتى لا يفسد اصدار قسيمة قصيرة صلاحية القسائم السابقة
    const existingProgramRow = (
      await tx
        .select({
          id: couponPrograms.id,
          promotionId: couponPrograms.promotionId,
          codePrefix: couponPrograms.codePrefix,
          branchId: couponPrograms.branchId,
          validTo: couponPrograms.validTo,
        })
        .from(couponPrograms)
        .innerJoin(promotions, eq(promotions.id, couponPrograms.promotionId))
        .where(
          and(
            eq(couponPrograms.codePrefix, "GIFT"),
            eq(couponPrograms.status, "ACTIVE"),
            eq(promotions.type, "AMOUNT"),
            eq(promotions.discountAmount, amountDec.toFixed(2)),
            isNull(couponPrograms.branchId),
            eq(couponPrograms.validTo, validUntilDate),
          ),
        )
        .limit(1)
    )[0];

    let program = existingProgramRow;
    if (!program) {
      const [promoInsert] = await tx.insert(promotions).values({
        name: `قسائم اهداء وترضية (${amountDec.toFixed(0)} د.ع)`,
        type: "AMOUNT",
        discountAmount: amountDec.toFixed(2),
        discountPercent: "0.00",
        scope: "ALL",
        effectiveFrom: now,
        effectiveTo: null,
        branchId: null,
        minOrderSpend: "0.00",
        minLineAmount: "0.00",
        priority: 10,
        isActive: true,
        applicationMode: "COUPON",
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
      });
      const promoId = extractInsertId(promoInsert);

      const [progInsert] = await tx.insert(couponPrograms).values({
        promotionId: promoId,
        name: `برنامج اهداء وترضية الزبائن (${amountDec.toFixed(0)} د.ع - ${validToYmd})`,
        branchId: null,
        validFrom: now,
        validTo: validUntilDate,
        perCouponLimit: 1,
        perCustomerLimit: 100,
        codePrefix: "GIFT",
        status: "ACTIVE",
        designJson: {
          title: "قسيمة اهداء خاصة",
          subtitle: "المكتبة العربية للطباعة والقرطاسية",
          terms: "تستخدم لمرة واحدة على فواتير المبيعات داخل فروعنا او المتجر الالكتروني",
          color: "#059669",
        },
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
      });

      const programId = extractInsertId(progInsert);
      program = {
        id: programId,
        promotionId: promoId,
        codePrefix: "GIFT",
        branchId: null,
        validTo: validUntilDate,
      };
    }

    // توليد رمز كوبون فريد
    const code = generateGiftCode(program.codePrefix);
    const codeH = hashCouponCode(code);

    const [couponInsert] = await tx.insert(coupons).values({
      programId: program.id,
      code,
      codeHash: codeH,
      customerId: input.customerId,
      status: "ACTIVE",
      redemptionCount: 0,
      issuedAt: now,
    });

    const couponId = extractInsertId(couponInsert);

    // إذا كانت القسيمة مرتبطة بشكوى، نتحقق من ملكيتها للزبون أولاً (سد ثغرة IDOR) ثم نغلقها كمعوضة
    if (input.feedbackId) {
      const [fb] = await tx
        .select({
          id: customerFeedback.id,
          customerId: customerFeedback.customerId,
        })
        .from(customerFeedback)
        .where(
          and(
            eq(customerFeedback.id, input.feedbackId),
            eq(customerFeedback.customerId, input.customerId),
          ),
        )
        .limit(1);

      if (!fb) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر ربط القسيمة بالشكوى",
            why: "سجل الشكوى المحدد غير موجود أو لا يخص هذا الزبون",
            doThis: "تأكد من تحديد شكوى تابعة لنفس الزبون",
          }),
        });
      }

      await tx
        .update(customerFeedback)
        .set({
          giftCouponId: couponId,
          issueStatus: "RESOLVED",
          resolutionAction: `تم اهداء الزبون قسيمة هدية وترضية فورية بقيمة ${amountDec.toFixed(0)} د.ع (رمز: ${code})${input.notes?.trim() ? ` - ملاحظة: ${input.notes.trim()}` : ""}`,
          resolvedBy: actor.userId,
          resolvedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(customerFeedback.id, input.feedbackId),
            eq(customerFeedback.customerId, input.customerId),
          ),
        );
    }

    // تسجيل سجل التدقيق
    await logAuditTx(tx, actor, {
      action: "crm.instantGift.issue",
      entityType: "coupon",
      entityId: couponId,
      newValue: {
        code,
        customerId: input.customerId,
        amount: amountDec.toFixed(2),
        daysValid,
        validTo: validToYmd,
        reason: input.reason || "ترضية واهداء الزبون",
        notes: input.notes?.trim() || null,
        feedbackId: input.feedbackId ?? null,
      },
    });

    return {
      couponId,
      code,
      amount: amountDec.toFixed(0),
      reason: input.reason || "ترضية وإهداء الزبون",
      validFrom: todayBaghdad,
      validTo: validToYmd,
      customerName: customer.name,
      customerPhone: customer.phone || customer.whatsapp || null,
    };
  });
}

/**
 * تعليم إرسال دعوة تقييم خرائط كوكل
 */
export async function markGoogleReviewInviteSent(
  input: { feedbackId?: number; customerId: number },
  actor: Actor | MaybeScopedActor,
) {
  return withTx(async (tx) => {
    let targetFeedbackId = input.feedbackId;

    if (targetFeedbackId) {
      const [fb] = await tx
        .select({ id: customerFeedback.id })
        .from(customerFeedback)
        .where(
          and(
            eq(customerFeedback.id, targetFeedbackId),
            eq(customerFeedback.customerId, input.customerId),
          ),
        )
        .limit(1);

      if (!fb) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذر تسجيل إرسال الدعوة",
            why: "سجل التقييم المحدد غير موجود أو لا يخص هذا الزبون",
            doThis: "تحقق من اختيار التقييم الصحيح قبل الإرسال",
          }),
        });
      }
    } else {
      const [latest5Star] = await tx
        .select({ id: customerFeedback.id })
        .from(customerFeedback)
        .where(
          and(
            eq(customerFeedback.customerId, input.customerId),
            eq(customerFeedback.rating, 5),
            eq(customerFeedback.googleReviewInviteSent, false),
          ),
        )
        .orderBy(desc(customerFeedback.id))
        .limit(1);

      if (latest5Star) {
        targetFeedbackId = latest5Star.id;
      }
    }

    if (targetFeedbackId) {
      await tx
        .update(customerFeedback)
        .set({ googleReviewInviteSent: true, updatedAt: new Date() })
        .where(
          and(
            eq(customerFeedback.id, targetFeedbackId),
            eq(customerFeedback.customerId, input.customerId),
          ),
        );
    }

    await logAuditTx(tx, actor, {
      action: "crm.googleReview.inviteSent",
      entityType: "customer",
      entityId: input.customerId,
      newValue: { feedbackId: targetFeedbackId ?? input.feedbackId ?? null },
    });

    return { ok: true };
  });
}

/**
 * جلب سجل التغذية العكسية والشكاوى مع الكوبونات المرتبطة
 */
export async function listCustomerFeedback(
  params?: {
    customerId?: number;
    branchId?: number | null;
    limit?: number;
  },
  actor?: {
    role: string;
    branchId?: number | string | null;
    isOwner?: boolean;
  },
) {
  const db = requireDb();
  const effectiveBranchId =
    actor && !canCrossBranches(actor)
      ? actor.branchId != null
        ? Number(actor.branchId)
        : -1
      : params?.branchId != null
        ? Number(params.branchId)
        : null;
  const conds = [];
  if (params?.customerId != null) {
    conds.push(eq(customerFeedback.customerId, params.customerId));
  }
  if (effectiveBranchId != null) {
    conds.push(
      or(
        eq(customerFeedback.branchId, effectiveBranchId),
        and(
          isNull(customerFeedback.branchId),
          eq(workOrders.branchId, effectiveBranchId),
        ),
      )!,
    );
  }
  const whereCond = conds.length > 0 ? and(...conds) : undefined;
  return db
    .select({
      id: customerFeedback.id,
      customerId: customerFeedback.customerId,
      customerName: customers.name,
      customerPhone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
      branchId: customerFeedback.branchId,
      workOrderId: customerFeedback.workOrderId,
      workOrderNumber: workOrders.orderNumber,
      rating: customerFeedback.rating,
      category: customerFeedback.category,
      sentiment: customerFeedback.sentiment,
      comment: customerFeedback.comment,
      issueStatus: customerFeedback.issueStatus,
      rootCauseStation: customerFeedback.rootCauseStation,
      resolutionAction: customerFeedback.resolutionAction,
      smartGuidance: customerFeedback.smartGuidance,
      googleReviewInviteSent: customerFeedback.googleReviewInviteSent,
      createdAt: customerFeedback.createdAt,
      giftCouponCode: coupons.code,
    })
    .from(customerFeedback)
    .leftJoin(customers, eq(customers.id, customerFeedback.customerId))
    .leftJoin(coupons, eq(coupons.id, customerFeedback.giftCouponId))
    .leftJoin(workOrders, eq(workOrders.id, customerFeedback.workOrderId))
    .where(whereCond)
    .orderBy(desc(customerFeedback.id))
    .limit(params?.limit ?? 20);
}
