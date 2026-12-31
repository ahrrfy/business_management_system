import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  like,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { isDupEntry } from "@shared/errorMap.ar";
import { VOIDED_INVOICE_STATUSES } from "@shared/invoiceStatus";
import { invoiceBadDebtWrittenOffSql } from "./commissions/badDebtWriteOff";
import Decimal from "decimal.js";
import {
  accountingEntries,
  arReminders,
  contactPersons,
  conversations,
  couponRedemptions,
  couponReservations,
  couponPrograms,
  coupons,
  creditApprovals,
  customerContractPrices,
  customerFeedback,
  customerNotes,
  customerReceiptSettlements,
  customers,
  deliveryConsignments,
  digitalSaleDetails,
  digitalSaleIntentItems,
  digitalSaleIntents,
  giftVouchers,
  installmentPlans,
  invoices,
  journalLines,
  loyaltyAccounts,
  loyaltyLedgerEntries,
  onlineOrders,
  orderPayments,
  promotions,
  quotations,
  receipts,
  receptionDrafts,
  reservations,
  salesLeads,
  salesOpportunities,
  storefrontAccountDeletionRequests,
  storefrontQuoteRequests,
  studentProfiles,
  waBroadcastRecipients,
  workOrders,
} from "../../drizzle/schema";
import { getDb } from "../db";
import { escLike } from "../lib/sqlLike";
import { normalizeSearchText } from "../../shared/searchNormalize";
import { money, round2, toDbMoney } from "./money";
import { withTx, type Actor } from "./tx";
import { extractInsertId } from "../lib/insertId";
import { isElevated } from "../lib/redact";
import {
  canonicalIraqiMobile,
  expandIraqPhoneLookupForms,
  normalizeIraqPhoneE164,
  phoneSuffix10,
} from "../lib/phone";
import { getCustomerInTransitCodExposure } from "./delivery/inTransitCodExposure";
import {
  assertLegacyOpeningMutable,
  signedOpeningBalance,
  postOpeningEntry,
  upsertOpeningEntry,
  type OpeningDirection,
} from "./openingBalance";
import { assertPeriodOpen } from "./periodLockService";
import { loadCurrentOperationalAuthorityTx } from "./authorization/currentOperationalAuthority";
import {
  majorityTokenHitJs,
  majorityTokenMatch,
  phoneMatchSuffix,
} from "../lib/similarMatch";
import { snapshotBeforeUpdate } from "./versioning/recordVersion";
import { computeCustomerSmartGuidance } from "./customerFeedbackService";

export type PriceTier = "RETAIL" | "WHOLESALE" | "GOVERNMENT";
export type CustomerType = "فرد" | "تاجر" | "مؤسسة" | "شركة" | "حكومي";

export interface CreateCustomerInput {
  name: string;
  phone?: string | null;
  // v3-add-screens: هاتفان إضافيّان بصيغة E.164.
  phone2?: string | null;
  phone3?: string | null;
  whatsapp?: string | null;
  address?: string | null;
  city?: string | null;
  district?: string | null;
  customerType?: CustomerType;
  defaultPriceTier?: PriceTier;
  creditLimit?: string | null;
  notes?: string | null;
  // رصيد افتتاحي اختياري (مبلغ غير سالب) + اتجاه الدين. يُنشئ قيد OPENING مرجعياً.
  openingBalance?: string | null;
  openingBalanceDirection?: OpeningDirection;
  // dup-detect (٦/٧): مفتاح idempotency — UUID يولّده نموذج الإضافة مرّة لكل فتح. إعادة الإرسال
  // بنفس المفتاح (نقر مزدوج/إعادة محاولة شبكة) تعيد العميل نفسه بدل إنشاء صفٍّ مكرّر.
  clientRequestId?: string | null;
}

export interface UpdateCustomerInput extends Partial<CreateCustomerInput> {
  customerId: number;
  /**
   * سببُ التعديل — يُلحق بلقطة `recordVersions` (م٦ ق٨). اختياريّ اليوم بسبب أنّ الشاشة
   * لم تُوصل حقلَ سببٍ بعد؛ في غيابه يُستعمل النصُّ الافتراضيّ «تعديل بيانات العميل».
   */
  updateReason?: string | null;
}

export interface ListCustomersInput {
  q?: string;
  city?: string;
  customerType?: CustomerType;
  priceTier?: PriceTier;
  includeInactive?: boolean;
  limit?: number;
  offset?: number;
  skipTotal?: boolean;
}

/**
 * تطبيع E.164 خادمي (T3.1، بنك جهات الاتصال) — أيّ هاتف مُدخَل (phone/phone2/phone3/whatsapp)
 * يُوحَّد على صيغة +964… واحدة قبل التخزين، فتتلاقى «07701234567» و«+9647701234567» على سجلّ
 * واحد بدل عميلين متكرّرين (نفس مبدأ normalizeStorePhone في مسار المتجر). فارغ يبقى null.
 */
function normPhone(s: string | null | undefined): string | null {
  if (!s) return null;
  const t = s.trim();
  if (!t) return null;
  return normalizeIraqPhoneE164(t);
}

/**
 * تطبيع سقف الائتمان مع الحفاظ على دلالة credit.ts الثلاثية (إصلاح H4):
 *  - `null` صريح ⇒ يُخزَّن `null` = **بلا حدّ** (سماح كامل بالآجل). لا يُقسَر إلى "0".
 *  - `undefined` أو نصّ فارغ ⇒ الافتراض التحفّظي "0" = **حظر آجل** (نقدي فقط).
 *  - نصّ رقمي موجب ⇒ يُتحقَّق منه ويُخزَّن كما هو.
 *
 * ⚠️ قبل هذا الإصلاح كان `creditLimit || "0"` يطمس فرق «بلا حدّ» عن «حظر»، فيستحيل
 * التعبير عن عميل بلا سقف من الواجهة. مسار الكاشير يمرّر "0" صراحةً (لا null) لضمان
 * ألّا يصير عميلٌ ينشئه الكاشير «بلا حدّ» بغير قصد.
 */
export function normalizeCreditLimit(
  input: string | null | undefined,
  options?: { allowUnlimitedNull?: boolean },
): string | null {
  if (input === null) {
    return options?.allowUnlimitedNull === false ? "0.00" : null;
  }
  const c = input?.trim();
  if (!c) return "0.00";
  if (!/^\d+(\.\d{1,2})?$/.test(c)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سقف الائتمان غير صالح",
        why: "القيمة المدخلة لسقف الائتمان ليست مبلغا رقميا صالحا",
        doThis: "ادخل مبلغا رقميا موجبا او صفرا لحظر البيع الاجل",
      }),
    });
  }
  return money(c).toFixed(2);
}

async function assertActorCreditLimitCapTx(
  tx: any,
  actor: Actor,
  normalizedCreditLimit: string | null,
): Promise<void> {
  if (normalizedCreditLimit !== null && money(normalizedCreditLimit).lte(0)) {
    return;
  }
  const authority = await loadCurrentOperationalAuthorityTx(tx, actor.userId);
  if (authority.isOwner) return;
  const capStr = authority.caps.maxCreditSaleLimitIqd;
  if (capStr === null) return;
  if (normalizedCreditLimit === null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "غير مصرح بفتح ائتمان غير محدود للعميل",
        why: "منح سقف ائتمان مفتوح بلا حد محصور بالمالك ومدير النظام المخول",
        doThis: "حدد سقفا رقميا ضمن صلاحيتك او اطلب اعتماد المالك",
      }),
    });
  }
  const cap = money(capStr);
  if (money(normalizedCreditLimit).gt(cap)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "سقف الائتمان يتجاوز صلاحية حسابك",
        why: `السقف المطلوب (${money(normalizedCreditLimit).toFixed(2)} د.ع) يتجاوز الحد الاقصى المسموح لحسابك (${cap.toFixed(2)} د.ع)`,
        doThis: "اخفض سقف الائتمان ضمن حدود صلاحيتك او اطلب من المدير الاعلى تعديله",
      }),
    });
  }
}

async function assertUniqueCustomerPhones(
  db: any,
  phonesInput: ReadonlyArray<string | null | undefined>,
  excludeId?: number,
) {
  const uniquePhones = Array.from(
    new Set(phonesInput.filter((p): p is string => Boolean(p && p.trim()))),
  );
  if (!uniquePhones.length) return;
  const lookupPhones = Array.from(
    new Set(uniquePhones.flatMap((p) => expandIraqPhoneLookupForms(p))),
  );
  const slotMatch = or(
    inArray(customers.phone, lookupPhones),
    inArray(customers.phone2, lookupPhones),
    inArray(customers.phone3, lookupPhones),
    inArray(customers.whatsapp, lookupPhones),
  )!;
  const conds = [slotMatch];
  if (excludeId) conds.push(ne(customers.id, excludeId));
  const existing = (
    await db
      .select({
        id: customers.id,
        name: customers.name,
        isActive: customers.isActive,
        phone: customers.phone,
        phone2: customers.phone2,
        phone3: customers.phone3,
        whatsapp: customers.whatsapp,
      })
      .from(customers)
      .where(and(...conds))
      .limit(1)
  )[0];
  if (!existing) return;
  const matchedPhone =
    uniquePhones.find((p) => {
      const forms = new Set(expandIraqPhoneLookupForms(p));
      return (
        (existing.phone != null && forms.has(existing.phone)) ||
        (existing.phone2 != null && forms.has(existing.phone2)) ||
        (existing.phone3 != null && forms.has(existing.phone3)) ||
        (existing.whatsapp != null && forms.has(existing.whatsapp))
      );
    }) ?? uniquePhones[0];
  const inactiveSuffix =
    existing.isActive === false
      ? ` («${existing.name}» — سجل معطّل؛ أعد تفعيله بدل إنشاء ذمة مكرّرة)`
      : ` («${existing.name}»)`;
  throw new TRPCError({
    code: "CONFLICT",
    message: `رقم الهاتف ${matchedPhone} مسجّل لعميل آخر${inactiveSuffix}`,
  });
}

/**
 * إنشاء عميل جديد (ذرّي + تحقق من تكرار الهاتف + idempotency).
 *
 * dup-detect (٦/٧): حين يصل `clientRequestId` (UUID من نموذج الإضافة) يكون الإنشاء idempotent:
 *  - فحص مسبق داخل المعاملة يعيد العميل القائم بنفس المفتاح (إعادة إرسال بعد نجاح سابق).
 *  - سباقان متزامنان بنفس المفتاح: القيد الفريد `uq_customer_client_request` يحسم — الخاسر
 *    يتلقّى ER_DUP_ENTRY فنعيد قراءة الفائز ونعيده (نمط conversationService/sale idempotency).
 *  - إعادة التشغيل لا تكرّر قيد OPENING (الفائز سجّله داخل معاملته الذرّية).
 */
export async function createCustomer(
  input: CreateCustomerInput,
  actor: Actor,
) {
  const clientRequestId = input.clientRequestId?.trim() || null;
  try {
    return await withTx(async (tx) => {
      const name = input.name?.trim();
      if (!name)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "اسم العميل مطلوب",
        });
      if (name.length > 255)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "اسم العميل طويل جداً (٢٥٥ حرفاً كحد أقصى)",
        });

      // idempotency: إعادة إرسال بنفس المفتاح ⇒ أعد العميل القائم، لا صفاً جديداً ولا قيداً جديداً.
      if (clientRequestId) {
        const prior = (
          await tx
            .select({ id: customers.id })
            .from(customers)
            .where(eq(customers.clientRequestId, clientRequestId))
            .limit(1)
        )[0];
        if (prior) return { customerId: prior.id, idempotentReplay: true };
      }

      const phone = normPhone(input.phone);
      const phone2 = normPhone(input.phone2);
      const phone3 = normPhone(input.phone3);
      const whatsapp = normPhone(input.whatsapp);
      await assertUniqueCustomerPhones(tx, [phone, phone2, phone3, whatsapp]);

      const creditLimit = normalizeCreditLimit(input.creditLimit);
      await assertActorCreditLimitCapTx(tx, actor, creditLimit);
      // رصيد افتتاحي موقَّع (العميل: موجب = «لنا عليه»). "0.00" حين لا رصيد.
      const openingBalance = signedOpeningBalance(
        "CUSTOMER",
        input.openingBalance,
        input.openingBalanceDirection ?? "OWED_TO_US",
      );

      const res = await tx.insert(customers).values({
        name,
        phone,
        phone2,
        phone3,
        whatsapp,
        address: input.address?.trim() || null,
        city: input.city?.trim() || null,
        district: input.district?.trim() || null,
        customerType: input.customerType ?? "فرد",
        defaultPriceTier: input.defaultPriceTier ?? "RETAIL",
        creditLimit,
        currentBalance: openingBalance,
        notes: input.notes?.trim() || null,
        clientRequestId,
        isActive: true,
      });
      const customerId = extractInsertId(res);
      // قيد OPENING المرجعي داخل نفس المعاملة (ذرّي مع إنشاء العميل).
      if (!money(openingBalance).isZero()) {
        await postOpeningEntry(tx, "CUSTOMER", customerId, openingBalance);
      }
      return { customerId, idempotentReplay: false };
    });
  } catch (e) {
    // سباق متزامن على نفس المفتاح: الفائز ملتزم (خطأ التكرار لا يُرمى إلا بعد التزامه) ⇒ اقرأه.
    // الفحص بمحاولة القراءة لا بتحليل نصّ الخطأ: إن لم نجد صفاً فمصدر التكرار قيدٌ آخر ⇒ نعيد الرمي.
    if (clientRequestId && isDupEntry(e)) {
      const db = getDb();
      const prior = db
        ? (
            await db
              .select({ id: customers.id })
              .from(customers)
              .where(eq(customers.clientRequestId, clientRequestId))
              .limit(1)
          )[0]
        : undefined;
      if (prior) return { customerId: prior.id, idempotentReplay: true };
    }
    throw e;
  }
}

export type ReceptionCustomerResolution = {
  status: "NEEDS_NAME" | "RESOLVED";
  customerId: number | null;
  name: string | null;
  phone: string;
  defaultPriceTier: PriceTier;
  created: boolean;
  /**
   * حدّ ائتمان العميل كما هو: `null` = بلا حدّ · `"0"` = نقديٌّ فقط · موجب = سقفٌ يُفحَص.
   * تعرضه الشاشة كي لا تَعِد بما يرفضه `assertCreditLimit`.
   */
  creditLimit: string | null;
  creditHeadroom?: string | null;
  /**
   * أهليّة **البيع الآجل** فعلياً: هويةٌ مكتملة (موبايل عراقي صارم وعميل فعّال) **و**
   * حدُّ ائتمانٍ يسمح (ليس صفراً). كانت تُعلَن `true` ثابتةً لكل عميلٍ مرتبط — فتَعِد
   * الشاشة بالآجل ويرفضه الخادم (بلاغ المالك الحيّ ١٩/٨).
   */
  deferredEligible: boolean;
};

/**
 * نقطة هوية العميل الضيّقة لمحطة الاستقبال.
 *
 * لا تكشف قائمة CRM ولا الأرصدة: تبحث بالهاتف القانوني فقط، تعيد عميلًا واحدًا، أو تطلب الاسم ثم
 * تنشئه. مفتاح الإنشاء مشتق من الهاتف نفسه؛ لذلك طلبان متزامنان على الرقم ذاته يصطدمان بالقيد
 * الفريد لـclientRequestId ويعودان بالسجل نفسه بدل إنشاء عميلين.
 */
export async function resolveReceptionCustomerByPhone(
  input: {
    phone: string;
    name?: string | null;
    /**
     * ٣٠/٨/٢٦ (بلاغ المالك): «حدّ ائتمانه 0 ويمنع البيع». المدير/الأدمن يستطيع تحديد
     * حدٍّ مختلف عند الإنشاء من الاستقبال: `"0"` (السلوك السابق) · موجب (سقف) · `null`
     * (بلا حدّ). كاشير الاستقبال يُترك على الافتراض `"0"` (قرار المالك السابق).
     */
    creditLimit?: string | null;
  },
  actor: Actor,
): Promise<ReceptionCustomerResolution> {
  const phone = canonicalIraqiMobile(input.phone);
  if (!phone) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "رقم الهاتف العراقي مطلوب بصيغة 07 متبوعاً بتسعة أرقام",
    });
  }

  const findExisting = async () => {
    const db = getDb();
    if (!db)
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "قاعدة البيانات غير متاحة",
      });
    return (
      await db
        .select({
          id: customers.id,
          name: customers.name,
          phone: customers.phone,
          defaultPriceTier: customers.defaultPriceTier,
          isActive: customers.isActive,
          currentBalance: customers.currentBalance,
          // ١٩/٨ (بلاغ حيّ): الشاشة كانت تَعِد بـ«البيع بدون عربون متاح» لكل عميلٍ مرتبط
          // نصّاً ثابتاً، ثم يرفض الخادم لأنّ حدّه صفر (وهو **افتراضي كل عميلٍ جديد** بقرار
          // المالك). لتقول الشاشة الحقيقة لزمها الحدّ نفسه — لا استنتاجٌ من كون العميل مرتبطاً.
          creditLimit: customers.creditLimit,
        })
        .from(customers)
        .where(
          or(
            eq(customers.phone, phone),
            eq(customers.phone2, phone),
            eq(customers.phone3, phone),
            eq(customers.whatsapp, phone),
          ),
        )
        .orderBy(desc(customers.isActive), desc(customers.id))
        .limit(1)
    )[0];
  };

  const existing = await findExisting();
  if (existing) {
    if (existing.isActive === false) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "هذا الرقم مرتبط بعميل معطّل — اطلب من المدير إعادة تفعيله قبل البيع",
      });
    }
    let creditHeadroom: string | null = null;
    if (existing.creditLimit != null && money(existing.creditLimit).gt(0)) {
      const db = getDb();
      const codMap = db ? await getCustomerInTransitCodExposure(db, [Number(existing.id)]) : new Map();
      const freshCod = money(codMap.get(Number(existing.id))?.freshInTransitCod ?? "0");
      const effectiveDebt = round2(
        money(existing.currentBalance ?? "0").minus(freshCod),
      );
      const positiveDebt = effectiveDebt.gt(0) ? effectiveDebt : money(0);
      const headroom = round2(money(existing.creditLimit).minus(positiveDebt));
      creditHeadroom = (headroom.gt(0) ? headroom : money(0)).toFixed(2);
    }
    return {
      status: "RESOLVED",
      customerId: Number(existing.id),
      name: existing.name,
      phone,
      defaultPriceTier: existing.defaultPriceTier as PriceTier,
      created: false,
      // `null` = بلا حدّ (سماحٌ كامل) · `"0"` = نقديٌّ فقط · موجب = سقفٌ يُفحَص عند البيع.
      creditLimit: existing.creditLimit,
      creditHeadroom,
      // أهليّةُ الآجل الحقيقية = مرتبطٌ **و** حدُّه ليس صفراً (مرآةُ `assertCreditLimit`).
      deferredEligible:
        existing.creditLimit == null || Number(existing.creditLimit) !== 0,
    };
  }

  const name = input.name?.trim() || "";
  if (!name) {
    return {
      status: "NEEDS_NAME",
      customerId: null,
      name: null,
      phone,
      defaultPriceTier: "RETAIL",
      created: false,
      creditLimit: null,
      creditHeadroom: null,
      deferredEligible: false,
    };
  }
  if (name.length < 2) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "اكتب اسم العميل بحرفين على الأقل",
    });
  }

  try {
    // ٣٠/٨/٢٦ (بلاغ المالك المصحِّح): «أنا لا أعمل في الاستقبال — لماذا الصلاحيات لي وحدي؟»
    // كاشير الاستقبال هو الذي يستقبل الاتصالات ويعرف العميل، فيلزمه ضبطُ الحدّ عند الإنشاء
    // كي يبيع بلا الحاجة للحيلة (Slice O أعطاه COD، وهذا يُكمِله لبيعٍ آجل حقيقيّ لو أراد).
    // القيد أُلغي — كلّ من يملك بوابة إنشاء عميل الاستقبال يستطيع تمرير الحدّ الآن.
    // undefined = الافتراض null (بلا حدّ — يقبل الفواتير بدون ائتمان) · قيمة = يُخزَّن كما هو.
    const hasExplicitLimit = input.creditLimit !== undefined && input.creditLimit !== null && input.creditLimit.trim() !== "";
    if (hasExplicitLimit && money(input.creditLimit!).gt(0)) {
      const canSetCredit = actor.isOwner === true || actor.role === "admin" || actor.role === "manager";
      if (!canSetCredit) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "غير مصرح بتعيين سقف ائتمان للعميل",
            why: "انشاء عميل استقبال بسقف ائتمان موجب محصور بالمدير او مدير النظام",
            doThis: "اترك حد الائتمان صفرا للبيع النقدي او اطلب من المدير ضبط حد الائتمان",
          }),
        });
      }
    }
    const creditLimit = hasExplicitLimit ? input.creditLimit!.trim() : "0.00";
    const created = await createCustomer(
      {
        name,
        phone,
        customerType: "فرد",
        defaultPriceTier: "RETAIL",
        creditLimit,
        clientRequestId: `reception-phone:${phone.slice(1)}`,
      },
      actor,
    );
    const row = await getCustomer(created.customerId);
    if (!row)
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "تعذّر قراءة العميل بعد إنشائه",
      });
    return {
      status: "RESOLVED",
      customerId: Number(row.id),
      name: row.name,
      phone,
      defaultPriceTier: row.defaultPriceTier as PriceTier,
      created: !created.idempotentReplay,
      creditLimit: row.creditLimit ?? null,
      creditHeadroom:
        row.creditLimit != null && money(row.creditLimit).gt(0)
          ? round2(money(row.creditLimit)).toFixed(2)
          : null,
      // ⚠️ جذر التناقض الذي رآه المالك: العميل يُنشأ هنا بـ`creditLimit: "0"` (نقديّ فقط —
      // قرار المالك الافتراضيّ) ثمّ يُعلَن `deferredEligible: true` ثابتاً ⇒ الشاشة تَعِد
      // بالآجل والخادم يرفضه. الأهليّة تُشتقّ الآن من الحدّ نفسه فيتطابق الوعد والتنفيذ.
      deferredEligible:
        row.creditLimit == null || Number(row.creditLimit) !== 0,
    };
  } catch (error) {
    // سباق رقم مع عملية قديمة لا تحمل مفتاحنا: أعد قراءة الهاتف بعد التزام الفائز.
    if (error instanceof TRPCError && error.code === "CONFLICT") {
      const won = await findExisting();
      if (won && won.isActive !== false) {
        return {
          status: "RESOLVED",
          customerId: Number(won.id),
          name: won.name,
          phone,
          defaultPriceTier: won.defaultPriceTier as PriceTier,
          created: false,
          creditLimit: won.creditLimit,
          creditHeadroom:
            won.creditLimit != null && money(won.creditLimit).gt(0)
              ? round2(
                  money(won.creditLimit).minus(
                    money(won.currentBalance ?? "0").gt(0)
                      ? money(won.currentBalance ?? "0")
                      : money(0),
                  ),
                ).toFixed(2)
              : null,
          deferredEligible:
            won.creditLimit == null || Number(won.creditLimit) !== 0,
        };
      }
    }
    throw error;
  }
}

export interface FindSimilarCustomersInput {
  name?: string | null;
  phones?: (string | null | undefined)[] | null;
  limit?: number;
}

/**
 * dup-detect (٦/٧، ترقية ٢٠/٧): مرشّحو تكرار محتمَل لشاشة إضافة العميل — تحذير حيّ قبل الحفظ لا حجب.
 * المطابقة: الاسم بقاعدة **أغلبية الكلمات** على `searchNorm` (نواة similarMatch المشتركة مع
 * كاشفَي المنتجات والمورّدين — تمسك ترتيب كلمات مختلفاً واسماً مكتوباً أطول من المخزَّن،
 * وكانت المطابقة القديمة سلسلةً متصلةً تفوّتهما)، والهواتف الأربعة بمطابقة لاحقة أرقام
 * (صيغة محلية تجد المخزَّن دولياً). يشمل المعطَّلين عمداً — «موجود لكنه معطَّل» أهم تحذيرات
 * التكرار (الحجب البنيوي للهاتف الأساسي المطابق يبقى في assertUniquePhone).
 */
export async function findSimilarCustomers(input: FindSimilarCustomersInput) {
  const db = getDb();
  if (!db) return [];
  const limit = Math.min(Math.max(input.limit ?? 5, 1), 10);

  const nameRaw = input.name?.trim() ?? "";
  // حارس طول على الفضاء المُطبَّع (سلوك سابق مصون): حرف واحد مثل «ا» يطابق كل شيء LIKE.
  const match =
    normalizeSearchText(nameRaw).length >= 2
      ? majorityTokenMatch(sql`${customers.searchNorm}`, nameRaw)
      : null;
  const suffixes = Array.from(
    new Set(
      (input.phones ?? [])
        .map(phoneMatchSuffix)
        .filter((s): s is string => !!s),
    ),
  ).slice(0, 4);

  const conds: ReturnType<typeof sql>[] = [];
  if (match) conds.push(match.where);
  for (const suf of suffixes) {
    const p = `%${escLike(suf)}`;
    conds.push(sql`${customers.phone} LIKE ${p} ESCAPE '!'`);
    conds.push(sql`${customers.phone2} LIKE ${p} ESCAPE '!'`);
    conds.push(sql`${customers.phone3} LIKE ${p} ESCAPE '!'`);
    conds.push(sql`${customers.whatsapp} LIKE ${p} ESCAPE '!'`);
  }
  if (conds.length === 0) return [];

  const rows = await db
    .select({
      id: customers.id,
      name: customers.name,
      phone: customers.phone,
      phone2: customers.phone2,
      phone3: customers.phone3,
      whatsapp: customers.whatsapp,
      city: customers.city,
      customerType: customers.customerType,
      currentBalance: customers.currentBalance,
      isActive: customers.isActive,
    })
    .from(customers)
    .where(or(...conds))
    // ملاءمة الاسم أولاً (تام ثم عدد الكلمات) ثم النشِط ثم أبجدياً — مطابقات الهاتف الصرفة تلي الاسمية.
    .orderBy(
      ...(match ? match.orderBy : []),
      desc(customers.isActive),
      asc(customers.name),
    )
    .limit(limit);

  return rows.map((r) => {
    const rowDigits = [r.phone, r.phone2, r.phone3, r.whatsapp].map((x) =>
      (x ?? "").replace(/\D/g, ""),
    );
    const phoneHit = suffixes.some((suf) =>
      rowDigits.some((d) => d.length > 0 && d.endsWith(suf)),
    );
    // مرآة JS لقاعدة الأغلبية نفسها — تصنيف matchedOn متّسق مع شرط SQL.
    const nameHit = !!match && majorityTokenHitJs(r.name, nameRaw);
    const { phone2: _p2, phone3: _p3, whatsapp: _wa, ...pub } = r;
    return {
      ...pub,
      matchedOn: (phoneHit && nameHit
        ? "both"
        : phoneHit
          ? "phone"
          : "name") as "both" | "phone" | "name",
    };
  });
}

/** تعديل عميل قائم. */
export async function updateCustomer(input: UpdateCustomerInput, actor: Actor) {
  return withTx(async (tx) => {
    const existing = (
      await tx
        .select()
        .from(customers)
        .where(eq(customers.id, input.customerId))
        .for("update")
        .limit(1)
    )[0];
    if (!existing)
      throw new TRPCError({ code: "NOT_FOUND", message: "العميل غير موجود" });

    const patch: Record<string, unknown> = {};
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "اسم العميل مطلوب",
        });
      if (name.length > 255)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "اسم العميل طويل جداً",
        });
      patch.name = name;
    }
    const nextPhonesToCheck: Array<string | null> = [];
    if (input.phone !== undefined) {
      const phone = normPhone(input.phone);
      nextPhonesToCheck.push(phone);
      patch.phone = phone;
    }
    if (input.phone2 !== undefined) {
      const phone2 = normPhone(input.phone2);
      nextPhonesToCheck.push(phone2);
      patch.phone2 = phone2;
    }
    if (input.phone3 !== undefined) {
      const phone3 = normPhone(input.phone3);
      nextPhonesToCheck.push(phone3);
      patch.phone3 = phone3;
    }
    if (input.whatsapp !== undefined) {
      const whatsapp = normPhone(input.whatsapp);
      nextPhonesToCheck.push(whatsapp);
      patch.whatsapp = whatsapp;
    }
    if (nextPhonesToCheck.length > 0) {
      await assertUniqueCustomerPhones(tx, nextPhonesToCheck, input.customerId);
    }
    if (input.address !== undefined)
      patch.address = input.address?.trim() || null;
    if (input.city !== undefined) patch.city = input.city?.trim() || null;
    if (input.district !== undefined)
      patch.district = input.district?.trim() || null;
    if (input.customerType !== undefined)
      patch.customerType = input.customerType;
    if (input.defaultPriceTier !== undefined)
      patch.defaultPriceTier = input.defaultPriceTier;
    if (input.notes !== undefined) patch.notes = input.notes?.trim() || null;
    if (input.creditLimit !== undefined) {
      const normalizedLimit = normalizeCreditLimit(input.creditLimit);
      await assertActorCreditLimitCapTx(tx, actor, normalizedLimit);
      patch.creditLimit = normalizedLimit;
    }

    // تصحيح الرصيد الافتتاحي (إدخال أوّليّ خاطئ) — يُحدَّث قيد OPENING ويُطبَّق الفارق على الرصيد الجاري
    // بزيادةٍ نسبيةٍ ذرّية تصون أثر أيّ نشاطٍ لاحق. حصريّ للمرتفعين — يُفرَض على مستوى الراوتر.
    let openingChanged = false;
    if (input.openingBalance !== undefined) {
      const newSigned = signedOpeningBalance(
        "CUSTOMER",
        input.openingBalance,
        input.openingBalanceDirection ?? "OWED_TO_US",
      );
      const { delta } = await upsertOpeningEntry(
        tx,
        "CUSTOMER",
        input.customerId,
        newSigned,
      );
      if (!money(delta).isZero()) {
        await tx
          .update(customers)
          .set({ currentBalance: sql`${customers.currentBalance} + ${delta}` })
          .where(eq(customers.id, input.customerId));
        openingChanged = true;
      }
    }

    // Codex #963 P2: اللقطةُ **بعد** بناء الـpatch لا قبله — نمرّر نداءَ حفظٍ بلا تغييرات
    // بلا تلويثِ التاريخ. حالتان مشروعتان للتخطّي: (١) لا حقول في الـpatch ولم يتغيّر الرصيد
    // الافتتاحيّ. (٢) الرصيدُ الافتتاحيّ صُحِّح لكنّ الحقولَ لا تغيّرت — نُبقي اللقطةَ لأنّ
    // مسار الرصيد أثرٌ ماديّ. حين نصل هنا بلا شيءٍ يتغيّر، نعود فوراً.
    if (Object.keys(patch).length === 0 && !openingChanged) {
      return { customerId: input.customerId, changed: false };
    }
    if (Object.keys(patch).length === 0) {
      return { customerId: input.customerId, changed: openingChanged };
    }

    // م٦ ق٨: لقطة قبل التعديل — «لا لقطة ⇒ لا تعديل». الكتابةُ داخل نفس المعاملة، فإن
    // فشلت اللقطةُ (أو التعديلُ لاحقاً) ⇒ ROLLBACK كامل.
    await snapshotBeforeUpdate(
      tx,
      {
        entityType: "customer",
        entityId: input.customerId,
        payloadJson: existing,
        reason: input.updateReason?.trim() || "تعديل بيانات العميل",
      },
      actor,
    );

    await tx
      .update(customers)
      .set(patch)
      .where(eq(customers.id, input.customerId));
    return { customerId: input.customerId, changed: true };
  });
}

/**
 * حذف عميل نهائياً — للتنظيف بعد أخطاء الإدخال الأوّليّ فقط. يُرفض إن كان للعميل **أيّ نشاط**
 * (فواتير/عروض/أوامر شغل/طلبات/أقساط/موافقات ائتمان/أسعار عقدية/كوبونات/إرساليات/محادثات/مهامّ/
 * قوائم بثّ) أو قيود دفتر غير القيد الافتتاحيّ. الوحيد الذي يُزال معه: قيده الافتتاحيّ + ملاحظاته
 * + جهاته + تذكيراته (بيانات تابعة بلا معنى ماليّ). ذرّي — يفشل بأكمله عند أيّ FK غير متوقَّع.
 */
export async function deleteCustomer(customerId: number, _actor: Actor) {
  return withTx(async (tx) => {
    const c = (
      await tx
        .select()
        .from(customers)
        .where(eq(customers.id, customerId))
        .for("update")
        .limit(1)
    )[0];
    if (!c)
      throw new TRPCError({ code: "NOT_FOUND", message: "العميل غير موجود" });

    // لقطة السلة تحمل customerId داخل JSON (لا FK)، وعميل الطالب قد يظهر على بند النيّة.
    // prepareCheckoutSnapshot يقفل صف العميل نفسه؛ لذا يمنع هذا الفحص سباق "قرأ العميل ثم
    // حُذف قبل إدراج النيّة" في الاتجاهين، لا يكتفي بمعالجة الصفوف الموجودة سلفاً.
    const [activeDigitalIntent] = await tx
      .select({ id: digitalSaleIntents.id })
      .from(digitalSaleIntents)
      .leftJoin(
        digitalSaleIntentItems,
        eq(digitalSaleIntentItems.intentId, digitalSaleIntents.id),
      )
      .where(
        and(
          notInArray(digitalSaleIntents.status, [
            "FINALIZED",
            "CANCELLED",
            "EXPIRED",
            "WRITTEN_OFF",
          ]),
          or(
            sql`CAST(JSON_UNQUOTE(JSON_EXTRACT(${digitalSaleIntents.checkoutSnapshot}, '$.customerId')) AS UNSIGNED) = ${customerId}`,
            eq(digitalSaleIntentItems.studentCustomerId, customerId),
          ),
        ),
      )
      .limit(1);
    if (activeDigitalIntent) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر حذف العميل",
          why: `نيّة بيع رقمية رقم ${Number(activeDigitalIntent.id)} ما زالت مرتبطة به ونشطة`,
          doThis:
            "أكمل النيّة الرقمية أو ألغها/عالجها أولاً، ثم أعد حذف العميل",
        }),
      });
    }

    const [customerReceipt] = await tx
      .select({ id: receipts.id })
      .from(receipts)
      .where(and(eq(receipts.partyType, "CUSTOMER"), eq(receipts.partyId, customerId)))
      .limit(1);
    if (customerReceipt) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر حذف العميل",
          why: "يوجد سند قبض او صرف مرتبط بهذا العميل",
          doThis: "عطل حساب العميل بدلا من حذفه للحفاظ على سلامة السندات المالية",
        }),
      });
    }

    const checks: [any, any, string][] = [
      [invoices, invoices.customerId, "فواتير"],
      [quotations, quotations.customerId, "عروض اسعار"],
      [workOrders, workOrders.customerId, "اوامر شغل"],
      [receptionDrafts, receptionDrafts.customerId, "مسودات استقبال"],
      [orderPayments, orderPayments.customerId, "دفعات طلبات"],
      [customerReceiptSettlements, customerReceiptSettlements.customerId, "تسويات سندات"],
      [onlineOrders, onlineOrders.customerId, "طلبات متجر"],
      [storefrontQuoteRequests, storefrontQuoteRequests.customerId, "طلبات تسعير متجر"],
      [storefrontAccountDeletionRequests, storefrontAccountDeletionRequests.customerId, "طلبات حذف حساب متجر"],
      [creditApprovals, creditApprovals.customerId, "موافقات ائتمان"],
      [installmentPlans, installmentPlans.customerId, "خطط اقساط"],
      [customerContractPrices, customerContractPrices.customerId, "اسعار عقدية"],
      [loyaltyAccounts, loyaltyAccounts.customerId, "حسابات ولاء"],
      [loyaltyLedgerEntries, loyaltyLedgerEntries.customerId, "حركات نقاط ولاء"],
      [couponRedemptions, couponRedemptions.customerId, "استخدام كوبونات"],
      [couponReservations, couponReservations.customerId, "حجوزات كوبونات"],
      [coupons, coupons.customerId, "كوبونات مخصصة"],
      [reservations, reservations.customerId, "حجوزات مخزون"],
      [giftVouchers, giftVouchers.customerId, "قسائم هدايا"],
      [studentProfiles, studentProfiles.customerId, "ملفات طلاب"],
      [digitalSaleIntentItems, digitalSaleIntentItems.studentCustomerId, "بنود مبيعات رقمية"],
      [digitalSaleDetails, digitalSaleDetails.studentCustomerId, "مبيعات بطاقات رقمية"],
      [journalLines, journalLines.customerId, "اسطر قيود يومية"],
      [salesLeads, salesLeads.customerId, "عملاء محتملين"],
      [salesOpportunities, salesOpportunities.customerId, "فرص بيعية"],
      [deliveryConsignments, deliveryConsignments.endCustomerId, "ارساليات توصيل"],
      [conversations, conversations.customerId, "محادثات"],
      [waBroadcastRecipients, waBroadcastRecipients.customerId, "قوائم بث تسويقي"],
      [customerFeedback, customerFeedback.customerId, "تقييمات او شكاوى"],
    ];
    for (const [table, col, label] of checks) {
      const [row] = await tx
        .select({ x: sql<number>`1` })
        .from(table)
        .where(eq(col, customerId))
        .limit(1);
      if (row) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر حذف العميل",
            why: `يوجد سجل مرتبط بهذا العميل ضمن ${label}`,
            doThis: "عطل حساب العميل بدلا من حذفه للحفاظ على المراجع التاريخية",
          }),
        });
      }
    }
    // قيود دفتر غير القيد الافتتاحيّ = حركة مالية حقيقية.
    const [ae] = await tx
      .select({ id: accountingEntries.id })
      .from(accountingEntries)
      .where(
        and(
          eq(accountingEntries.customerId, customerId),
          ne(accountingEntries.entryType, "OPENING"),
        ),
      )
      .limit(1);
    if (ae)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يمكن حذف عميل له حركات مالية — عطِّله بدلاً من الحذف",
      });

    // قفل الفترة (اتساقاً مع مسار التصحيح upsertOpeningEntry): لا يُحذَف قيد OPENING مؤرَّخ داخل فترة
    // مُقفَلة (يُغيّر أرقامها بأثر رجعيّ) — يُرفض حتى تُفتح الفترة (admin). لا قيد ⇒ لا شيء يُحذَف.
    // ب-١ (١٦/٨): الطرف قد يملك عدّة قيود OPENING (أصلٌ + فروق تصحيح مؤرَّخة) تمتدّ عبر فترات.
    // كان الفحص يأخذ **صفّاً واحداً بلا ترتيب** ثمّ يحذف الكلّ ⇒ صفٌّ في فترة مُقفَلة يُمحى
    // بغطاء صفٍّ مفتوح. نفحص **أقدم** تاريخ: إن كان مقفلاً فلا حذف أصلاً.
    const [openingAgg] = await tx
      .select({
        earliest: sql<string | null>`MIN(${accountingEntries.entryDate})`,
        count: sql<number>`COUNT(*)`,
      })
      .from(accountingEntries)
      .where(
        and(
          eq(accountingEntries.customerId, customerId),
          eq(accountingEntries.entryType, "OPENING"),
        ),
      );
    const openingEntry =
      Number(openingAgg?.count ?? 0) > 0 && openingAgg?.earliest
        ? { entryDate: openingAgg.earliest }
        : null;
    if (openingEntry) {
      await assertLegacyOpeningMutable(tx);
      await assertPeriodOpen(
        tx,
        new Date(openingEntry.entryDate as unknown as string),
      );
      await tx
        .delete(accountingEntries)
        .where(
          and(
            eq(accountingEntries.customerId, customerId),
            eq(accountingEntries.entryType, "OPENING"),
          ),
        );
    }

    // إزالة البيانات التابعة الآمنة الوحيدة: القيد الافتتاحيّ + الملاحظات + جهات الاتصال + التذكيرات.
    await tx
      .delete(customerNotes)
      .where(eq(customerNotes.customerId, customerId));
    await tx
      .delete(contactPersons)
      .where(eq(contactPersons.customerId, customerId));
    await tx.delete(arReminders).where(eq(arReminders.customerId, customerId));
    try {
      await tx.delete(customers).where(eq(customers.id, customerId));
    } catch (err: unknown) {
      const e = err as { errno?: number; code?: string; cause?: { errno?: number; code?: string } };
      const errno = e?.errno ?? e?.cause?.errno;
      const code = e?.code ?? e?.cause?.code;
      if (errno === 1451 || code === "ER_ROW_IS_REFERENCED_2" || code === "ER_ROW_IS_REFERENCED") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر حذف العميل",
            why: "توجد سجلات مرجعية مرتبطة بهذا العميل في قاعدة البيانات",
            doThis: "عطل حساب العميل بدلا من حذفه للحفاظ على سلامة السجلات",
          }),
          cause: err,
        });
      }
      throw err;
    }
    return { customerId, deleted: true, name: c.name };
  });
}

/** تعطيل عميل (soft delete) — يُرفض إن كان عليه رصيد مفتوح. */
export async function deactivateCustomer(customerId: number, actor: Actor) {
  return withTx(async (tx) => {
    const c = (
      await tx
        .select()
        .from(customers)
        .where(eq(customers.id, customerId))
        .for("update")
        .limit(1)
    )[0];
    if (!c)
      throw new TRPCError({ code: "NOT_FOUND", message: "العميل غير موجود" });
    if (!c.isActive)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "العميل معطّل بالفعل",
      });

    // الأموال عبر decimal.js (§٥) — أي رصيد غير صفري (مدين أو دائن) يمنع التعطيل.
    const balance = money(c.currentBalance ?? "0");
    if (!balance.isZero())
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `لا يمكن تعطيل عميل عليه رصيد مفتوح (${balance.toFixed(2)}) — سدّد الذمم أولاً`,
      });

    // الفواتير غير المسوّاة (لا PAID/CANCELLED/RETURNED) = التزام قائم ⇒ تمنع التعطيل.
    const open = (
      await tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(
          and(
            eq(invoices.customerId, customerId),
            inArray(invoices.status, [
              "PENDING",
              "CONFIRMED",
              "PARTIALLY_PAID",
            ]),
          ),
        )
        .limit(1)
    )[0];
    if (open)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "لا يمكن تعطيل عميل له فواتير غير مسوّاة (معلّقة/مؤكّدة/مدفوعة جزئياً)",
      });

    // Codex #963 P2: التعطيلُ تغييرٌ حقيقيّ في حالة العميل — يستحقّ لقطةً كأيّ تعديل.
    // بلا هذه اللقطة، دورةُ deactivate/activate تُسقَط من التاريخ فيصير سجلُّ الاستعادة كاذباً.
    await snapshotBeforeUpdate(
      tx,
      {
        entityType: "customer",
        entityId: customerId,
        payloadJson: c,
        reason: "تعطيل العميل (soft delete)",
      },
      actor,
    );
    await tx
      .update(customers)
      .set({ isActive: false })
      .where(eq(customers.id, customerId));
    return { customerId, isActive: false };
  });
}

/** إعادة تفعيل عميل معطّل. */
export async function activateCustomer(customerId: number, actor: Actor) {
  return withTx(async (tx) => {
    const c = (
      await tx
        .select()
        .from(customers)
        .where(eq(customers.id, customerId))
        .for("update")
        .limit(1)
    )[0];
    if (!c)
      throw new TRPCError({ code: "NOT_FOUND", message: "العميل غير موجود" });
    if (c.isActive)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "العميل مفعّل بالفعل",
      });
    // Codex #963 P2: نفس المنطق — إعادةُ التفعيل تغييرُ حالة، لقطةٌ إلزامية.
    await snapshotBeforeUpdate(
      tx,
      {
        entityType: "customer",
        entityId: customerId,
        payloadJson: c,
        reason: "إعادة تفعيل العميل",
      },
      actor,
    );
    await tx
      .update(customers)
      .set({ isActive: true })
      .where(eq(customers.id, customerId));
    return { customerId, isActive: true };
  });
}

/** قراءة بطاقة عميل + رصيده الافتتاحيّ الحاليّ (مبلغ قيد OPENING الموقَّع) لشاشة التعديل. */
export async function getCustomer(customerId: number) {
  const db = getDb();
  if (!db) return null;
  const row =
    (
      await db
        .select()
        .from(customers)
        .where(eq(customers.id, customerId))
        .limit(1)
    )[0] ?? null;
  if (!row) return null;
  const op = (
    await db
      .select({
        v: sql<string>`COALESCE(SUM(CAST(${accountingEntries.amount} AS DECIMAL(15,2))), 0)`,
      })
      .from(accountingEntries)
      .where(
        and(
          eq(accountingEntries.entryType, "OPENING"),
          eq(accountingEntries.customerId, customerId),
        ),
      )
  )[0];
  return { ...row, openingBalance: toDbMoney(money(op?.v ?? "0")) };
}

/** قائمة عملاء مع بحث وفلاتر وتقسيم صفحات.
 * الفجوة ١٦: الحد الأعلى ٢٠٠٠ صف لكل طلب (افتراضي ١٠٠) — حماية pool الاتصالات
 * من طلبٍ مفرد يطلب الجدول كاملاً ويستنفد ذاكرة العملية.
 */
export async function listCustomers(input: ListCustomersInput = {}) {
  const db = getDb();
  if (!db) return { rows: [], total: 0 };
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 2000);
  const offset = Math.max(input.offset ?? 0, 0);

  const conds: any[] = [];
  if (!input.includeInactive) conds.push(eq(customers.isActive, true));
  if (input.customerType)
    conds.push(eq(customers.customerType, input.customerType));
  if (input.priceTier)
    conds.push(eq(customers.defaultPriceTier, input.priceTier));
  if (input.city?.trim()) {
    const cityPat = `%${escLike(input.city.trim().toLowerCase())}%`;
    conds.push(sql`LOWER(COALESCE(${customers.city}, '')) LIKE ${cityPat} ESCAPE '!'`);
  }
  if (input.q?.trim()) {
    const raw = input.q.trim();
    const q = `%${escLike(raw)}%`;
    // D2 (١/٧): الاسم يُطابَق عبر searchNorm المُطبَّع عربياً (نفس نمط المنتجات) — «ازرق» يجد
    // «أزرق». الهواتف/الرقم القديم تبقى مطابقة خام (لا معنى للتطبيع العربي على أرقام).
    const qFolded = `%${escLike(normalizeSearchText(raw))}%`;
    const orConds = [
      sql`coalesce(${customers.searchNorm}, '') LIKE ${qFolded} ESCAPE '!'`,
      // v3-add-screens: البحث يطال هواتف العميل الثلاثة + الواتساب.
      sql`${customers.phone} LIKE ${q} ESCAPE '!'`,
      sql`${customers.phone2} LIKE ${q} ESCAPE '!'`,
      sql`${customers.phone3} LIKE ${q} ESCAPE '!'`,
      sql`${customers.whatsapp} LIKE ${q} ESCAPE '!'`,
      // import-integration: + «الرقم القديم» (legacyCode) — معرّف النظام القديم بعد الاستيراد.
      sql`${customers.legacyCode} LIKE ${q} ESCAPE '!'`,
    ];
    // T3.2 (إصلاح إلزامي — انحدار بحث الهاتف): T3.1 طبّع الهواتف الجديدة إلى E.164 (+964…) لكن
    // LIKE الخام أعلاه لا يطابق «0770…» المحلي ضدّ «+964770…» المخزَّن. لاحقة آخر ١٠ أرقام تطابق
    // كلا الصيغتين (نفس نواة phoneMatchSuffix المُستعملة في findSimilarCustomers) — تُضاف OR
    // لا تحذف الشروط الخامة القائمة (البحث الجزئي/الرقم القديم يبقيان كما هما).
    const suf = phoneSuffix10(raw);
    if (suf) {
      const sufPat = `%${escLike(suf)}`;
      orConds.push(
        sql`${customers.phone} LIKE ${sufPat} ESCAPE '!'`,
        sql`${customers.phone2} LIKE ${sufPat} ESCAPE '!'`,
        sql`${customers.phone3} LIKE ${sufPat} ESCAPE '!'`,
        sql`${customers.whatsapp} LIKE ${sufPat} ESCAPE '!'`,
      );
    }
    conds.push(or(...orConds));
  }
  const where = conds.length ? and(...conds) : undefined;

  const rows = await db
    .select({
      id: customers.id,
      name: customers.name,
      phone: customers.phone,
      whatsapp: customers.whatsapp,
      city: customers.city,
      district: customers.district,
      customerType: customers.customerType,
      defaultPriceTier: customers.defaultPriceTier,
      creditLimit: customers.creditLimit,
      currentBalance: customers.currentBalance,
      // import-integration: «الرقم القديم» يظهر عموداً في الشاشة ويُصدَّر في Excel.
      legacyCode: customers.legacyCode,
      isActive: customers.isActive,
      createdAt: customers.createdAt,
    })
    .from(customers)
    .where(where as any)
    .orderBy(asc(customers.name), desc(customers.id))
    .limit(limit)
    .offset(offset);

  const codMap = await getCustomerInTransitCodExposure(
    db,
    rows.map((r) => Number(r.id)),
  );
  const enrichedRows = rows.map((r) => {
    const cod = codMap.get(Number(r.id));
    const totalInTransit = new Decimal(cod?.totalInTransitCod ?? "0");
    const bal = new Decimal(r.currentBalance ?? "0");
    const realCredit = bal.gt(0) ? Decimal.max(0, bal.minus(totalInTransit)) : bal;
    return {
      ...r,
      inTransitCodAmount: totalInTransit.toFixed(2),
      freshInTransitCod: cod?.freshInTransitCod ?? "0.00",
      overdueInTransitCod: cod?.overdueInTransitCod ?? "0.00",
      overdueInTransitCount: cod?.overdueConsignmentCount ?? 0,
      realCreditBalance: realCredit.toFixed(2),
    };
  });

  if (input.skipTotal || (offset === 0 && rows.length < limit)) {
    return { rows: enrichedRows, total: enrichedRows.length };
  }

  const totalRow = (
    await db
      .select({ n: sql<number>`COUNT(*)` })
      .from(customers)
      .where(where as any)
  )[0];

  return { rows: enrichedRows, total: Number(totalRow?.n ?? 0) };
}

/**
 * v3-add-screens: بحث ذكي عن العملاء لإدخال أمر شغل بسرعة.
 *
 * - يعيد المعرّف + الاسم + الهاتف + إحصاءات مختصرة (عدد فواتير + عدد أوامر شغل + آخر طلب + إجمالي إنفاق).
 * - يحدّ النتائج لتجنّب الإغراق (افتراضي ٦).
 * - تصنيف بسيط: VIP = ≥ ١٠ طلبات، متكرّر = ≥ ٣، وإلا عادي.
 *
 * تعليل: حسبنا الإحصاءات بدّفعتين (فواتير + أوامر شغل) ثم دمجنا بمفتاح العميل،
 * لأن إجراء جوينَين في استعلام واحد يضاعف الصفوف ⇒ عدّ غير دقيق.
 */
export async function smartSearchCustomers(input: {
  q: string;
  limit?: number;
}) {
  const db = getDb();
  if (!db) return [];
  const q = input.q?.trim();
  const barcodeIdMatch = q ? /^CUST-0*(\d+)$/i.exec(q) ?? /^#(\d+)$/.exec(q) : null;
  const numericId = q && /^\d+$/.test(q) ? Number(q) : null;
  if (!q || (q.length < 2 && !barcodeIdMatch && numericId == null)) return [];
  const limit = Math.min(Math.max(input.limit ?? 6, 1), 20);

  const like_ = `%${escLike(q)}%`;
  const likeFolded = `%${escLike(normalizeSearchText(q))}%`;
  const smartOrConds = [
    sql`coalesce(${customers.searchNorm}, '') LIKE ${likeFolded} ESCAPE '!'`,
    sql`${customers.phone} LIKE ${like_} ESCAPE '!'`,
    sql`${customers.phone2} LIKE ${like_} ESCAPE '!'`,
    sql`${customers.phone3} LIKE ${like_} ESCAPE '!'`,
    sql`${customers.whatsapp} LIKE ${like_} ESCAPE '!'`,
    sql`${customers.legacyCode} LIKE ${like_} ESCAPE '!'`,
  ];
  if (barcodeIdMatch) {
    const targetId = Number(barcodeIdMatch[1]);
    if (Number.isInteger(targetId) && targetId > 0) smartOrConds.push(eq(customers.id, targetId));
  } else if (numericId != null && Number.isInteger(numericId) && numericId > 0) {
    smartOrConds.push(eq(customers.id, numericId));
  }
  // T3.2 (إصلاح إلزامي — انحدار بحث الهاتف): هذه الدالة تغذّي CustomerPicker في الكاشير مباشرةً —
  // أخطر مستهلكٍ للانحدار (بند ٠ الإلزامي). نفس منطق اللاحقة في listCustomers أعلاه.
  const smartSuf = phoneSuffix10(q);
  if (smartSuf) {
    const sufPat = `%${escLike(smartSuf)}`;
    smartOrConds.push(
      sql`${customers.phone} LIKE ${sufPat} ESCAPE '!'`,
      sql`${customers.phone2} LIKE ${sufPat} ESCAPE '!'`,
      sql`${customers.phone3} LIKE ${sufPat} ESCAPE '!'`,
      sql`${customers.whatsapp} LIKE ${sufPat} ESCAPE '!'`,
    );
  }
  // S5 (٣٠/٦): إضافة defaultPriceTier + currentBalance + creditLimit — حقول
  // يُمكّنان CustomerPicker الكاشير من البحث الخادمي والتحقق من أهلية الآجل.
  const matched = await db
    .select({
      id: customers.id,
      name: customers.name,
      phone: customers.phone,
      customerType: customers.customerType,
      defaultPriceTier: customers.defaultPriceTier,
      currentBalance: customers.currentBalance,
      creditLimit: customers.creditLimit,
    })
    .from(customers)
    .where(and(eq(customers.isActive, true), or(...smartOrConds)))
    .orderBy(asc(customers.name))
    .limit(limit);

  if (matched.length === 0) return [];

  const ids = matched.map((m) => m.id);

  const invStats = await db
    .select({
      customerId: invoices.customerId,
      count: sql<number>`COUNT(*)`,
      lastAt: sql<string>`MAX(${invoices.invoiceDate})`,
      total: sql<string>`COALESCE(SUM(GREATEST(0, CAST(${invoices.total} AS DECIMAL(18,2)) - COALESCE(CAST(${invoices.returnedTotal} AS DECIMAL(18,2)), 0))), 0)`,
    })
    .from(invoices)
    .where(
      and(
        inArray(invoices.customerId, ids),
        notInArray(invoices.status, [...VOIDED_INVOICE_STATUSES]),
      ),
    )
    .groupBy(invoices.customerId);

  const woStats = await db
    .select({
      customerId: workOrders.customerId,
      count: sql<number>`COUNT(*)`,
      lastAt: sql<string>`MAX(${workOrders.createdAt})`,
    })
    .from(workOrders)
    .where(
      and(
        inArray(workOrders.customerId, ids),
        ne(workOrders.status, "CANCELLED"),
        isNull(workOrders.invoiceId),
      ),
    )
    .groupBy(workOrders.customerId);

  const invMap = new Map<
    number,
    { count: number; lastAt: string | null; total: string }
  >();
  for (const r of invStats) {
    if (r.customerId == null) continue;
    invMap.set(Number(r.customerId), {
      count: Number(r.count),
      lastAt: r.lastAt ?? null,
      total: String(r.total ?? "0"),
    });
  }
  const woMap = new Map<number, { count: number; lastAt: string | null }>();
  for (const r of woStats) {
    if (r.customerId == null) continue;
    woMap.set(Number(r.customerId), {
      count: Number(r.count),
      lastAt: r.lastAt ?? null,
    });
  }

  return matched.map((m) => {
    const inv = invMap.get(m.id);
    const wo = woMap.get(m.id);
    const orderCount = (inv?.count ?? 0) + (wo?.count ?? 0);
    // آخر طلب = أحدث الاثنين (نقارن سلاسل ISO/Date كنصوص بأمان إن كانت بنفس الشكل).
    const lastCandidates = [inv?.lastAt, wo?.lastAt].filter(
      Boolean,
    ) as string[];
    const lastOrderAt = lastCandidates.length
      ? lastCandidates.sort().slice(-1)[0]
      : null;
    return {
      id: m.id,
      name: m.name,
      phone: m.phone,
      customerType: m.customerType,
      // S5 (٣٠/٦): فئة السعر + الذمة الجارية وسقف الائتمان لاستهلاك كاشير نقاط البيع.
      defaultPriceTier: m.defaultPriceTier,
      currentBalance: m.currentBalance,
      creditLimit: m.creditLimit,
      orderCount,
      lastOrderAt,
      totalSpent: inv?.total ?? "0",
      isVip: orderCount >= 10,
      isFrequent: orderCount >= 3 && orderCount < 10,
    };
  });
}

/**
 * مؤشرات وملف العميل الشامل 360° (Customer 360° Dossier)
 * يجمع التاريخ المالي والتشغيلي ومؤشرات الجودة والتغذية العكسية ورادار الكاشير.
 */
export interface Customer360DossierOptions {
  scopedBranchId?: number | null;
  canReadSales?: boolean;
  canReadCampaigns?: boolean;
}

export async function getCustomer360Dossier(
  customerId: number,
  role?: string | null,
  options?: Customer360DossierOptions,
) {
  const db = getDb();
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "قاعدة البيانات غير متاحة",
    });
  }

  const scopedBranchId =
    options?.scopedBranchId != null &&
    Number.isSafeInteger(options.scopedBranchId) &&
    options.scopedBranchId > 0
      ? options.scopedBranchId
      : null;
  const feedbackBranchFilter =
    scopedBranchId != null
      ? or(
          eq(customerFeedback.branchId, scopedBranchId),
          and(
            isNull(customerFeedback.branchId),
            eq(workOrders.branchId, scopedBranchId),
          ),
        )!
      : undefined;

  const [customer] = await db
    .select()
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);

  if (!customer) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذر فتح ملف الزبون الشامل",
        why: "الزبون غير موجود في النظام",
        doThis: "تأكد من اختيار زبون صالح من القائمة",
      }),
    });
  }

  // تسريع الاستعلامات بالتوازي عبر Promise.all
  const [
    [invAgg],
    [woAgg],
    recentInvoicesRaw,
    recentWorkOrders,
    [feedbackAgg],
    recentFeedbackRaw,
    recentCouponsRaw,
  ] = await Promise.all([
    // 1. إجمالي المشتريات (LTV) الصافي وعدد الفواتير المكتملة (بعد خصم المرتجعات)
    db
      .select({
        totalSpend: sql<string>`COALESCE(SUM(GREATEST(0, CAST(${invoices.total} AS DECIMAL(18,2)) - COALESCE(CAST(${invoices.returnedTotal} AS DECIMAL(18,2)), 0))), '0')`,
        count: sql<number>`COALESCE(SUM(CASE WHEN ${invoices.status} != 'RETURNED' AND (CAST(${invoices.total} AS DECIMAL(18,2)) > COALESCE(CAST(${invoices.returnedTotal} AS DECIMAL(18,2)), 0)) THEN 1 ELSE 0 END), 0)`,
        lastDate: sql<string | null>`MAX(${invoices.invoiceDate})`,
      })
      .from(invoices)
      .where(
        and(
          eq(invoices.customerId, customerId),
          notInArray(invoices.status, [...VOIDED_INVOICE_STATUSES]),
          ...(scopedBranchId != null ? [eq(invoices.branchId, scopedBranchId)] : []),
        ),
      ),

    // 2. عدد أوامر الشغل غير الملغاة
    db
      .select({
        count: sql<number>`COUNT(*)`,
        lastDate: sql<string | null>`MAX(${workOrders.createdAt})`,
      })
      .from(workOrders)
      .where(
        and(
          eq(workOrders.customerId, customerId),
          ne(workOrders.status, "CANCELLED"),
          ...(scopedBranchId != null ? [eq(workOrders.branchId, scopedBranchId)] : []),
        ),
      ),

    // 3. آخر 5 فواتير
    db
      .select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        invoiceDate: invoices.invoiceDate,
        total: invoices.total,
        status: invoices.status,
        paidAmount: invoices.paidAmount,
        remainingAmount: sql<string>`GREATEST(0, CAST(${invoices.total} AS DECIMAL(18,2)) - COALESCE(CAST(${invoices.returnedTotal} AS DECIMAL(18,2)), 0) - CAST(${invoices.paidAmount} AS DECIMAL(18,2)) - ${invoiceBadDebtWrittenOffSql(invoices.id)})`,
      })
      .from(invoices)
      .where(
        and(
          eq(invoices.customerId, customerId),
          notInArray(invoices.status, [...VOIDED_INVOICE_STATUSES]),
          ...(scopedBranchId != null ? [eq(invoices.branchId, scopedBranchId)] : []),
        ),
      )
      .orderBy(desc(invoices.id))
      .limit(5),

    // 4. آخر 5 أوامر شغل
    db
      .select({
        id: workOrders.id,
        orderNumber: workOrders.orderNumber,
        title: workOrders.title,
        status: workOrders.status,
        totalAmount: workOrders.salePrice,
        createdAt: workOrders.createdAt,
      })
      .from(workOrders)
      .where(
        and(
          eq(workOrders.customerId, customerId),
          ne(workOrders.status, "CANCELLED"),
          ...(scopedBranchId != null ? [eq(workOrders.branchId, scopedBranchId)] : []),
        ),
      )
      .orderBy(desc(workOrders.id))
      .limit(5),

    // 5. مؤشرات التغذية العكسية ورضا الزبون
    db
      .select({
        totalCount: sql<number>`COUNT(*)`,
        avgRating: sql<string | null>`AVG(${customerFeedback.rating})`,
        openComplaints: sql<number>`SUM(CASE WHEN ${customerFeedback.issueStatus} IN ('NEW', 'IN_PROGRESS') THEN 1 ELSE 0 END)`,
        resolvedComplaints: sql<number>`SUM(CASE WHEN ${customerFeedback.issueStatus} IN ('RESOLVED', 'CLOSED') THEN 1 ELSE 0 END)`,
        uninvitedFiveStars: sql<number>`SUM(CASE WHEN ${customerFeedback.rating} = 5 AND (${customerFeedback.googleReviewInviteSent} = false OR ${customerFeedback.googleReviewInviteSent} = 0) THEN 1 ELSE 0 END)`,
      })
      .from(customerFeedback)
      .leftJoin(workOrders, eq(workOrders.id, customerFeedback.workOrderId))
      .where(
        and(
          eq(customerFeedback.customerId, customerId),
          ...(feedbackBranchFilter ? [feedbackBranchFilter] : []),
        ),
      ),

    // 6. آخر 5 تقييمات
    db
      .select({
        id: customerFeedback.id,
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
        giftCouponStatus: coupons.status,
      })
      .from(customerFeedback)
      .leftJoin(coupons, eq(coupons.id, customerFeedback.giftCouponId))
      .leftJoin(workOrders, eq(workOrders.id, customerFeedback.workOrderId))
      .where(
        and(
          eq(customerFeedback.customerId, customerId),
          ...(feedbackBranchFilter ? [feedbackBranchFilter] : []),
        ),
      )
      .orderBy(desc(customerFeedback.id))
      .limit(5),

    // 7. الكوبونات الصادرة للعميل
    db
      .select({
        id: coupons.id,
        code: coupons.code,
        status: coupons.status,
        issuedAt: coupons.issuedAt,
        redemptionCount: coupons.redemptionCount,
        programName: couponPrograms.name,
        discountAmount: promotions.discountAmount,
        discountPercent: promotions.discountPercent,
        discountType: promotions.type,
        validTo: couponPrograms.validTo,
      })
      .from(coupons)
      .innerJoin(couponPrograms, eq(couponPrograms.id, coupons.programId))
      .innerJoin(promotions, eq(promotions.id, couponPrograms.promotionId))
      .where(eq(coupons.customerId, customerId))
      .orderBy(desc(coupons.id))
      .limit(5),
  ]);

  const completedInvoicesCount = Number(invAgg?.count ?? 0);
  const workOrdersCount = Number(woAgg?.count ?? 0);
  const ltvDec = new Decimal(invAgg?.totalSpend ?? "0");
  const lifetimeValue = ltvDec.toFixed(2);

  const avgInvoiceValue =
    completedInvoicesCount > 0
      ? ltvDec.dividedBy(completedInvoicesCount).toFixed(2)
      : "0.00";

  // آخر تاريخ تعامل — مقارنة زمنية دقيقة عبر الطوابع الزمنية (epoch ms)
  const candidateTimes = [invAgg?.lastDate, woAgg?.lastDate]
    .filter(Boolean)
    .map((d) => {
      const val = d as unknown;
      return val instanceof Date
        ? val.getTime()
        : new Date(String(val)).getTime();
    })
    .filter((t) => !Number.isNaN(t));

  const lastInteractionDate = candidateTimes.length
    ? new Date(Math.max(...candidateTimes)).toISOString()
    : null;

  const totalReviews = Number(feedbackAgg?.totalCount ?? 0);
  const averageRating = feedbackAgg?.avgRating
    ? Number(Number(feedbackAgg.avgRating).toFixed(1))
    : 5;
  const openComplaintsCount = Number(feedbackAgg?.openComplaints ?? 0);
  const resolvedComplaintsCount = Number(feedbackAgg?.resolvedComplaints ?? 0);

  // حساب نسب الائتمان والشارات مع تصحيح Decimal.js الصارم + فصل COD في الطريق (E3 / R2-10)
  // رصيد العميل (currentBalance) وسقف الائتمان (creditLimit) على مستوى الشركة ككل (مطابقاً لـ assertCreditLimit)
  // لذا يُحسب خصم COD على النطاق نفسه حتى لا يظهر العميل متجاوزاً للسقف بسبب COD في فرع آخر.
  const codExposure = (
    await getCustomerInTransitCodExposure(db, [customer.id])
  ).get(customer.id);
  const totalInTransitDec = new Decimal(codExposure?.totalInTransitCod ?? "0");
  const freshInTransitDec = new Decimal(codExposure?.freshInTransitCod ?? "0");
  const overdueInTransitDec = new Decimal(codExposure?.overdueInTransitCod ?? "0");
  const balanceDec = new Decimal(customer.currentBalance || "0");
  const realCreditBalanceDec = balanceDec.gt(0)
    ? Decimal.max(0, balanceDec.minus(totalInTransitDec))
    : balanceDec;
  const effectiveExposureDec = balanceDec.gt(0)
    ? Decimal.max(0, balanceDec.minus(freshInTransitDec))
    : balanceDec;
  const creditLimitDec = customer.creditLimit
    ? new Decimal(customer.creditLimit)
    : null;

  const hasCreditLimit = !!creditLimitDec && creditLimitDec.greaterThan(0);

  const isOverCreditLimit = hasCreditLimit
    ? effectiveExposureDec.greaterThan(creditLimitDec)
    : false;
  const isNearCreditLimit = hasCreditLimit
    ? effectiveExposureDec.greaterThanOrEqualTo(creditLimitDec.times(0.8))
    : false;

  const creditUsagePercent = hasCreditLimit
    ? Math.max(
        0,
        Math.min(
          100,
          Math.round(
            effectiveExposureDec.dividedBy(creditLimitDec).times(100).toNumber(),
          ),
        ) || 0,
      )
    : 0;

  const isVip =
    completedInvoicesCount >= 10 || ltvDec.greaterThanOrEqualTo(1000000);
  const frequentCustomer =
    completedInvoicesCount >= 3 && completedInvoicesCount < 10;
  const hasOpenComplaint = openComplaintsCount > 0;
  const hasPreviousComplaint =
    resolvedComplaintsCount > 0 || recentFeedbackRaw.some((f) => f.rating <= 2);

  // استحقاق دعوة مراجعات خرائط كوكل: أي تقييم 5 نجوم لم ترسل له دعوة بعد
  const latestFeedback = recentFeedbackRaw[0];
  const uninvitedFiveStar = recentFeedbackRaw.find(
    (f) => f.rating === 5 && !f.googleReviewInviteSent,
  );
  const eligibleForGoogleReview =
    Number(feedbackAgg?.uninvitedFiveStars ?? 0) > 0 || !!uninvitedFiveStar;

  // حجب الأرصدة الحساسة لغير المدراء (لا إفصاح عند غياب الدور أو كاشير)
  const canSeeBalance = isElevated(role);
  const canReadSales = options?.canReadSales ?? canSeeBalance;
  const canReadCampaigns = options?.canReadCampaigns ?? canSeeBalance;
  const showInvoiceAmounts = canSeeBalance && canReadSales;

  const recentInvoices = recentInvoicesRaw.map((inv) => ({
    ...inv,
    total: showInvoiceAmounts ? inv.total : (null as unknown as string),
    paidAmount: showInvoiceAmounts ? inv.paidAmount : (null as unknown as string),
    remainingAmount: showInvoiceAmounts
      ? inv.remainingAmount
      : (null as unknown as string),
  }));

  const recentFeedback = recentFeedbackRaw.map(({ giftCouponStatus, ...fb }) => ({
    ...fb,
    giftCouponCode:
      canReadCampaigns || giftCouponStatus !== "ACTIVE"
        ? fb.giftCouponCode
        : null,
  }));

  const recentCoupons = recentCouponsRaw.map((coupon) => ({
    ...coupon,
    code:
      canReadCampaigns || coupon.status !== "ACTIVE"
        ? coupon.code
        : (null as unknown as string),
  }));
  const creditStatusBadge =
    creditLimitDec && creditLimitDec.lessThanOrEqualTo(0)
      ? "نقدي فقط"
      : "مسموح بالآجل";

  // صياغة الإرشاد الذكي المركب عبر محرك الأولويات المحكم
  const smartGuidance = computeCustomerSmartGuidance({
    hasOpenComplaint,
    isOverCreditLimit,
    isNearCreditLimit,
    isVip,
    frequentCustomer,
    canSeeBalance,
    creditLimit: customer.creditLimit,
    creditUsagePercent,
    ltvFormatted: ltvDec.toFixed(0),
    latestFeedback,
  });

  return {
    customer: {
      id: customer.id,
      name: customer.name,
      phone: customer.phone,
      phone2: customer.phone2,
      phone3: customer.phone3,
      whatsapp: customer.whatsapp,
      address: customer.address,
      city: customer.city,
      district: customer.district,
      customerType: customer.customerType,
      defaultPriceTier: customer.defaultPriceTier,
      currentBalance: canSeeBalance ? customer.currentBalance : null,
      realCreditBalance: canSeeBalance ? realCreditBalanceDec.toFixed(2) : null,
      inTransitCodAmount: canSeeBalance ? totalInTransitDec.toFixed(2) : null,
      freshInTransitCod: canSeeBalance ? freshInTransitDec.toFixed(2) : null,
      overdueInTransitCod: canSeeBalance ? overdueInTransitDec.toFixed(2) : null,
      overdueInTransitCount: canSeeBalance ? (codExposure?.overdueConsignmentCount ?? 0) : 0,
      creditLimit: canSeeBalance ? customer.creditLimit : null,
      creditStatus: creditStatusBadge,
      notes: customer.notes,
      isActive: customer.isActive,
      createdAt: customer.createdAt,
    },
    metrics: {
      lifetimeValue: canSeeBalance ? lifetimeValue : null,
      completedInvoicesCount,
      workOrdersCount,
      avgInvoiceValue: canSeeBalance ? avgInvoiceValue : null,
      lastInteractionDate,
      balance: canSeeBalance ? customer.currentBalance : null,
      realCreditBalance: canSeeBalance ? realCreditBalanceDec.toFixed(2) : null,
      inTransitCodAmount: canSeeBalance ? totalInTransitDec.toFixed(2) : null,
      freshInTransitCod: canSeeBalance ? freshInTransitDec.toFixed(2) : null,
      overdueInTransitCod: canSeeBalance ? overdueInTransitDec.toFixed(2) : null,
      overdueInTransitCount: canSeeBalance ? (codExposure?.overdueConsignmentCount ?? 0) : 0,
      creditLimit: canSeeBalance ? customer.creditLimit : null,
      creditUsagePercent: canSeeBalance ? creditUsagePercent : 0,
      creditStatus: creditStatusBadge,
      feedbackSummary: {
        averageRating,
        totalReviews,
        openComplaintsCount,
        resolvedComplaintsCount,
      },
      badges: {
        isVip,
        frequentCustomer,
        isNearCreditLimit,
        isOverCreditLimit,
        hasOpenComplaint,
        hasPreviousComplaint,
        eligibleForGoogleReview,
      },
    },
    recentInvoices,
    recentWorkOrders,
    recentFeedback,
    recentCoupons,
    smartGuidance,
  };
}
