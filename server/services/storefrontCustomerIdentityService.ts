import { TRPCError } from "@trpc/server";
import { withTxNamedLock } from "../lib/mysqlNamedLock";
import { appErrorMessage } from "@shared/errors";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { createRemoteJWKSet, jwtVerify, SignJWT } from "jose";
import {
  deriveDomainJwtKey,
  jwtDomainKid,
  verifyDomainJwtWithSecret,
} from "../auth/jwtKeys";

import {
  couponPrograms,
  coupons,
  customers,
  loyaltyAccounts,
  loyaltyLedgerEntries,
  loyaltyPrograms,
} from "../../drizzle/schema";
import { getDb } from "../db";
import { extractInsertId } from "../lib/insertId";
import { canonicalIraqiMobile } from "../lib/phone";
import { baghdadToday } from "./businessDay";
import { withTx } from "./tx";

const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "store-alarabiya";
const FIREBASE_ISSUER = `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`;
const FIREBASE_KEYS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"),
);
const SESSION_ISSUER = "alarabiya-storefront";
const SESSION_AUDIENCE = "customer-mobile";
const CUSTOMER_SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
const MIN_STOREFRONT_JWT_SECRET_LENGTH = 32;

export type FirebaseClaims = {
  uid: string;
  phone: string;
};

let firebasePhoneTokenVerifierOverrideForTest:
  | ((idToken: string) => Promise<FirebaseClaims>)
  | null = null;

/** خطاف اختبار محروس: يسمح لاختبارات التكامل بالتحقق من دورة Firebase دون اتصال خارجي بـJWKS. */
export function __setFirebasePhoneTokenVerifierForTest(
  verifier: ((idToken: string) => Promise<FirebaseClaims>) | null,
): void {
  if (process.env.NODE_ENV !== "test" && !process.env.VITEST) {
    throw new Error("__setFirebasePhoneTokenVerifierForTest is restricted to test environments");
  }
  firebasePhoneTokenVerifierOverrideForTest = verifier;
}

export type StorefrontCustomerSession = {
  token: string;
  expiresInSeconds: number;
  customer: { id: number; name: string; phone: string };
};

function signingMaterial(): { key: Uint8Array; kid: string } {
  const storefrontSecret = process.env.STOREFRONT_JWT_SECRET?.trim() ?? "";
  if (storefrontSecret.length > 0) {
    if (storefrontSecret.length < MIN_STOREFRONT_JWT_SECRET_LENGTH) {
      throw new Error("STOREFRONT_JWT_SECRET must be at least 32 characters when configured");
    }
    return {
      key: deriveDomainJwtKey(storefrontSecret, "storefront_customer"),
      kid: jwtDomainKid("storefront_customer"),
    };
  }
  const value = process.env.JWT_SECRET;
  if (!value) throw new Error("JWT_SECRET is required for storefront customer sessions");
  return {
    key: deriveDomainJwtKey(value, "storefront_customer"),
    kid: jwtDomainKid("storefront_customer"),
  };
}

function verificationRawSecrets(): string[] {
  const storefrontSecret = process.env.STOREFRONT_JWT_SECRET?.trim() ?? "";
  const staffSecret = process.env.JWT_SECRET ?? "";
  const rawSecrets: string[] = [];
  if (storefrontSecret.length > 0) {
    if (storefrontSecret.length < MIN_STOREFRONT_JWT_SECRET_LENGTH) {
      throw new Error("STOREFRONT_JWT_SECRET must be at least 32 characters when configured");
    }
    rawSecrets.push(storefrontSecret);
  }
  if (staffSecret.length > 0 && staffSecret !== storefrontSecret) {
    rawSecrets.push(staffSecret);
  }
  if (rawSecrets.length === 0) {
    throw new Error("JWT_SECRET is required for storefront customer sessions");
  }
  return rawSecrets;
}

function cleanName(value: string): string {
  const name = value.trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 120) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "اكتب اسم العميل بحرفين إلى 120 حرفاً" });
  }
  return name;
}

/** يتحقق من ID token عبر مفاتيح Firebase العامة ولا يحتاج إرسال مفتاح خدمة إلى التطبيق. */
export async function verifyFirebasePhoneToken(idToken: string): Promise<FirebaseClaims> {
  if (
    firebasePhoneTokenVerifierOverrideForTest &&
    (process.env.NODE_ENV === "test" || Boolean(process.env.VITEST))
  ) {
    return firebasePhoneTokenVerifierOverrideForTest(idToken);
  }
  try {
    const { payload } = await jwtVerify(idToken, FIREBASE_KEYS, {
      audience: FIREBASE_PROJECT_ID,
      issuer: FIREBASE_ISSUER,
    });
    const firebase = payload.firebase as { sign_in_provider?: unknown } | undefined;
    const uid = typeof payload.sub === "string" ? payload.sub : "";
    const phone = typeof payload.phone_number === "string" ? canonicalIraqiMobile(payload.phone_number) : null;
    if (!uid || firebase?.sign_in_provider !== "phone" || !phone) {
      throw new TRPCError({ code: "UNAUTHORIZED", message: "رمز التحقق لا يثبت رقم هاتف عراقي صالحاً" });
    }
    return { uid, phone };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw new TRPCError({ code: "UNAUTHORIZED", message: "انتهت صلاحية تحقق الهاتف أو لا يمكن التحقق منه" });
  }
}

export async function resolveStorefrontCustomer(phone: string, name: string, firebaseUid: string) {
  return withTx(async (tx) => {
    const phoneVariants = Array.from(
      new Set(
        [
          phone,
          ...(phone.startsWith("+964")
            ? [
                `0${phone.slice(4)}`,
                `964${phone.slice(4)}`,
                `00964${phone.slice(4)}`,
                phone.slice(4),
              ]
            : []),
        ].filter(Boolean),
      ),
    );
    const normDigits = phone.replace(/\D/g, "");
    const digitVariants = Array.from(
      new Set(
        [
          normDigits,
          normDigits ? `00${normDigits}` : "",
          ...(phone.startsWith("+964")
            ? [`0${phone.slice(4)}`, phone.slice(4)]
            : []),
        ].filter(Boolean),
      ),
    );
    const digitPredicates =
      digitVariants.length > 0
        ? (() => {
            const digitSqlList = sql.join(
              digitVariants.map((d) => sql`${d}`),
              sql`, `,
            );
            return [
              sql`REGEXP_REPLACE(COALESCE(${customers.phone}, ''), '[^0-9]', '') IN (${digitSqlList})`,
              sql`REGEXP_REPLACE(COALESCE(${customers.phone2}, ''), '[^0-9]', '') IN (${digitSqlList})`,
              sql`REGEXP_REPLACE(COALESCE(${customers.phone3}, ''), '[^0-9]', '') IN (${digitSqlList})`,
              sql`REGEXP_REPLACE(COALESCE(${customers.whatsapp}, ''), '[^0-9]', '') IN (${digitSqlList})`,
            ];
          })()
        : [];

    // ١) مسار القراءة السريع بلا FOR UPDATE لتفادي قفل الجدول الكامل وأقفال الفجوات المتصادمة عبر REGEXP_REPLACE
    const candidates = await tx
      .select({
        id: customers.id,
        name: customers.name,
        isActive: customers.isActive,
        deletedAt: customers.deletedAt,
        sessionVersion: customers.sessionVersion,
        phone: customers.phone,
        phone2: customers.phone2,
        phone3: customers.phone3,
        whatsapp: customers.whatsapp,
      })
      .from(customers)
      .where(
        and(
          isNull(customers.deletedAt),
          or(
            inArray(customers.phone, phoneVariants),
            inArray(customers.phone2, phoneVariants),
            inArray(customers.phone3, phoneVariants),
            inArray(customers.whatsapp, phoneVariants),
            ...digitPredicates,
          )!,
        ),
      )
      .orderBy(desc(customers.isActive), desc(customers.id));

    const existing = candidates.find((c) =>
      c.deletedAt == null &&
      [c.phone, c.phone2, c.phone3, c.whatsapp].some(
        (p) => Boolean(p && p.trim()) && canonicalIraqiMobile(p!.trim()) === phone,
      ),
    );
    const assertActiveCustomer = (isActive: boolean | null | undefined) => {
      if (isActive === false) {
        throw new TRPCError({ code: "FORBIDDEN", message: "هذا الرقم مرتبط بعميل معطّل؛ تواصل مع المكتبة" });
      }
    };

    if (existing) {
      const [lockedExisting] = await tx
        .select({
          id: customers.id,
          name: customers.name,
          isActive: customers.isActive,
          deletedAt: customers.deletedAt,
          sessionVersion: customers.sessionVersion,
          phone: customers.phone,
          phone2: customers.phone2,
          phone3: customers.phone3,
          whatsapp: customers.whatsapp,
        })
        .from(customers)
        .where(eq(customers.id, existing.id))
        .limit(1)
        .for("update");
      const stillMatches =
        lockedExisting &&
        lockedExisting.deletedAt == null &&
        [
          lockedExisting.phone,
          lockedExisting.phone2,
          lockedExisting.phone3,
          lockedExisting.whatsapp,
        ].some((p) => Boolean(p && p.trim()) && canonicalIraqiMobile(p!.trim()) === phone);
      if (stillMatches && lockedExisting) {
        assertActiveCustomer(lockedExisting.isActive);
        return {
          id: Number(lockedExisting.id),
          name: lockedExisting.name,
          phone,
          sessionVersion: Number(lockedExisting.sessionVersion ?? 0),
        };
      }
    }

    // ٢) مسار الإدراج المتسلسل: يُنسّق حصراً عبر قفل استشاري موحّد يمنع تعارض أقفال الفجوات العليا في InnoDB
    return withTxNamedLock(
      tx,
      "online-customer:upsert",
      10,
      () => {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "تعذر تأمين ملف العميل، أعد المحاولة" });
      },
      async () => {
        const [currentByPhone] = await tx
          .select({
            id: customers.id,
            name: customers.name,
            isActive: customers.isActive,
            deletedAt: customers.deletedAt,
            sessionVersion: customers.sessionVersion,
          })
          .from(customers)
          .where(and(eq(customers.phone, phone), isNull(customers.deletedAt)))
          .orderBy(desc(customers.isActive), desc(customers.id))
          .limit(1)
          .for("update");

        if (currentByPhone) {
          assertActiveCustomer(currentByPhone.isActive);
          return {
            id: Number(currentByPhone.id),
            name: currentByPhone.name,
            phone,
            sessionVersion: Number(currentByPhone.sessionVersion ?? 0),
          };
        }

        const inserted = await tx.insert(customers).values({
          name,
          phone,
          customerType: "فرد",
          defaultPriceTier: "RETAIL",
          creditLimit: "0",
          currentBalance: "0",
          isActive: true,
          sessionVersion: 0,
          clientRequestId: `firebase-phone:${firebaseUid}`,
        });
        return { id: extractInsertId(inserted), name, phone, sessionVersion: 0 };
      },
    );
  });
}

export async function signStorefrontCustomerSession(input: {
  customerId: number;
  firebaseUid: string;
  phone: string;
  sessionVersion?: number;
}): Promise<string> {
  const expiresAt = Math.floor(Date.now() / 1000) + CUSTOMER_SESSION_TTL_SECONDS;
  const sessionVersion =
    input.sessionVersion === undefined ? 0 : Math.max(0, Math.trunc(Number(input.sessionVersion)));
  const { key, kid } = signingMaterial();
  return new SignJWT({
    scope: "storefront-customer",
    cid: input.customerId,
    fuid: input.firebaseUid,
    phone: input.phone,
    sv: sessionVersion,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT", kid })
    .setIssuer(SESSION_ISSUER)
    .setAudience(SESSION_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(key);
}

export async function claimFirebaseStorefrontCustomer(input: { firebaseIdToken: string; displayName: string }): Promise<StorefrontCustomerSession> {
  const firebase = await verifyFirebasePhoneToken(input.firebaseIdToken);
  const resolved = await resolveStorefrontCustomer(firebase.phone, cleanName(input.displayName), firebase.uid);
  const customer = { id: resolved.id, name: resolved.name, phone: resolved.phone };
  const token = await signStorefrontCustomerSession({
    customerId: resolved.id,
    firebaseUid: firebase.uid,
    phone: firebase.phone,
    sessionVersion: resolved.sessionVersion,
  });
  return { token, expiresInSeconds: CUSTOMER_SESSION_TTL_SECONDS, customer };
}

export async function verifyStorefrontCustomerSession(token: string): Promise<{ customerId: number; firebaseUid: string; phone: string }> {
  const rawSecrets = verificationRawSecrets();
  let decodedClaims: {
    customerId: number;
    firebaseUid: string;
    phone: string;
    tokenSv: number;
  } | null = null;

  for (const rawSecret of rawSecrets) {
    try {
      const { payload } = await verifyDomainJwtWithSecret(
        token,
        rawSecret,
        "storefront_customer",
        {
          algorithms: ["HS256"],
          issuer: SESSION_ISSUER,
          audience: SESSION_AUDIENCE,
        },
      );
      const customerId = Number(payload.cid);
      const firebaseUid = typeof payload.fuid === "string" ? payload.fuid : "";
      const phone = typeof payload.phone === "string" ? canonicalIraqiMobile(payload.phone) : null;
      const tokenSv = payload.sv === undefined ? 0 : Number(payload.sv);
      if (
        payload.scope !== "storefront-customer" ||
        !Number.isInteger(customerId) ||
        customerId <= 0 ||
        !firebaseUid ||
        !phone ||
        !Number.isInteger(tokenSv) ||
        tokenSv < 0
      ) {
        throw new Error("Invalid customer session claims");
      }
      decodedClaims = { customerId, firebaseUid, phone, tokenSv };
      break;
    } catch {
      // جرّب السر البديل (مسار التدوير السلس من JWT_SECRET إلى STOREFRONT_JWT_SECRET)
    }
  }
  if (!decodedClaims) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "جلسة العميل غير صالحة أو منتهية؛ أعد تحقق الهاتف" });
  }

  const db = getDb();
  if (db) {
    const [customer] = await db
      .select({
        isActive: customers.isActive,
        deletedAt: customers.deletedAt,
        sessionVersion: customers.sessionVersion,
      })
      .from(customers)
      .where(eq(customers.id, decodedClaims.customerId))
      .limit(1);
    if (
      customer &&
      (customer.isActive === false ||
        customer.deletedAt != null ||
        Number(customer.sessionVersion ?? 0) !== decodedClaims.tokenSv)
    ) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: appErrorMessage({
          what: "انتهت صلاحية جلسة العميل",
          why: "تم إيقاف الحساب أو حذفه أو إبطال الجلسات السابقة",
          doThis: "أعد تسجيل الدخول وتحقق من رقم هاتفك للمتابعة",
        }),
      });
    }
  }

  return {
    customerId: decodedClaims.customerId,
    firebaseUid: decodedClaims.firebaseUid,
    phone: decodedClaims.phone,
  };
}

/**
 * verify + isActive + phone match في نداءٍ واحد. أيّ إجراء يُنشئ سجلاً/ينشر محتوى (submitProductReview
 * وأخواتها) يجب أن يستعمل هذا لا verifyStorefrontCustomerSession وحده — عميلٌ معطَّل أو غيّر هاتفه
 * لا يزال يحمل توكناً ساري التوقيع، والتوقيع بلا فحص حالة يمنحه صلاحيّة الكتابة.
 * `storefrontCustomerBenefits` يفعل الفحص داخلياً بالفعل (اتساقاً)، لكنّ الـwrapper هذا يوحّد النمط.
 * راجع expo/customer-store-mobile/docs/erp-followups.md § ت-١٧.
 *
 * ⚠️ P2 مراجعة Codex: `resolveCustomer` يقبل مطابقةً على أيٍّ من phone/phone2/phone3/whatsapp،
 * فيلزم أن يقارن هذا الحارس أيضاً على الأربعة — وإلّا عميلٌ مُدخَلٌ بواحدٍ من الثانوية يُرفض
 * هنا رغم أنّه صحيحٌ، ومسار مراجعة المنتج يتعطّل له خصوصاً.
 */
export async function requireActiveStorefrontCustomer(token: string): Promise<{ customerId: number; firebaseUid: string; phone: string }> {
  const session = await verifyStorefrontCustomerSession(token);
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة بيانات المتجر غير متاحة" });
  const customer = (await db
    .select({
      id: customers.id,
      phone: customers.phone,
      phone2: customers.phone2,
      phone3: customers.phone3,
      whatsapp: customers.whatsapp,
      isActive: customers.isActive,
      deletedAt: customers.deletedAt,
      sessionVersion: customers.sessionVersion,
    })
    .from(customers)
    .where(eq(customers.id, session.customerId))
    .limit(1))[0];
  if (!customer || customer.isActive === false || customer.deletedAt != null) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "لم تعد جلسة العميل صالحة؛ أعد تحقق الهاتف" });
  }
  const phoneCandidates = [customer.phone, customer.phone2, customer.phone3, customer.whatsapp]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .map(canonicalIraqiMobile);
  if (!phoneCandidates.includes(session.phone)) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "لم تعد جلسة العميل صالحة؛ أعد تحقق الهاتف" });
  }
  return session;
}

/** لقطة شخصية محدودة: لا تعيد CRM أو معلومات إدارية، بل ما يلزم لبطاقة الولاء والقسائم فقط. */
export async function storefrontCustomerBenefits(
  session: { customerId: number; phone: string },
  options?: { now?: Date },
) {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة بيانات المتجر غير متاحة" });

  const customer = (await db
    .select({
      id: customers.id,
      name: customers.name,
      phone: customers.phone,
      phone2: customers.phone2,
      phone3: customers.phone3,
      whatsapp: customers.whatsapp,
      isActive: customers.isActive,
      deletedAt: customers.deletedAt,
    })
    .from(customers)
    .where(eq(customers.id, session.customerId))
    .limit(1))[0];
  const phoneCandidates = customer
    ? [customer.phone, customer.phone2, customer.phone3, customer.whatsapp]
        .filter((value): value is string => typeof value === "string" && value.length > 0)
        .map(canonicalIraqiMobile)
    : [];
  if (!customer || customer.isActive === false || customer.deletedAt != null || !phoneCandidates.includes(session.phone)) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "لم تعد جلسة العميل صالحة؛ أعد تحقق الهاتف" });
  }

  const { sweepExpiredLoyaltyPoints } = await import("./storeAdmin/loyaltyService");
  await sweepExpiredLoyaltyPoints({ customerId: Number(customer.id), now: options?.now }).catch(() => undefined);

  const program = (await db
    .select()
    .from(loyaltyPrograms)
    .where(eq(loyaltyPrograms.status, "ACTIVE"))
    .orderBy(desc(loyaltyPrograms.updatedAt))
    .limit(1))[0] ?? null;
  const account = program
    ? (await db
      .select()
      .from(loyaltyAccounts)
      .where(and(eq(loyaltyAccounts.programId, Number(program.id)), eq(loyaltyAccounts.customerId, Number(customer.id))))
      .limit(1))[0] ?? null
    : null;
  const ledger = account
    ? await db
      .select({ entryType: loyaltyLedgerEntries.entryType, pointsDelta: loyaltyLedgerEntries.pointsDelta, balanceAfter: loyaltyLedgerEntries.balanceAfter, note: loyaltyLedgerEntries.note, createdAt: loyaltyLedgerEntries.createdAt })
      .from(loyaltyLedgerEntries)
      .where(eq(loyaltyLedgerEntries.accountId, Number(account.id)))
      .orderBy(desc(loyaltyLedgerEntries.id))
      .limit(20)
    : [];

  const today = baghdadToday(options?.now);
  const assignedCoupons = await db
    .select({ id: coupons.id, code: coupons.code, name: couponPrograms.name, validTo: couponPrograms.validTo })
    .from(coupons)
    .innerJoin(couponPrograms, eq(coupons.programId, couponPrograms.id))
    .where(and(
      eq(coupons.customerId, Number(customer.id)),
      eq(coupons.status, "ACTIVE"),
      eq(couponPrograms.status, "ACTIVE"),
      sql`${couponPrograms.validFrom} <= ${today}`,
      or(isNull(couponPrograms.validTo), sql`${couponPrograms.validTo} >= ${today}`),
    ))
    .orderBy(desc(coupons.issuedAt))
    .limit(20);

  return {
    customer: { id: Number(customer.id), name: customer.name, phone: session.phone },
    loyalty: program ? {
      programName: program.name,
      pointsBalance: String(account?.pointsBalance ?? "0"),
      pointsPerIqd: String(program.pointsPerIqd),
      iqdDiscountPerPoint: String(program.iqdDiscountPerPoint),
      minRedeemPoints: Number(program.minRedeemPoints),
      maxRedeemPercent: Number(program.maxRedeemPercent),
      ledger: ledger.map((entry) => ({
        entryType: entry.entryType,
        pointsDelta: String(entry.pointsDelta),
        balanceAfter: String(entry.balanceAfter),
        note: entry.note ?? null,
        createdAt: entry.createdAt,
      })),
    } : null,
    coupons: assignedCoupons.map((coupon) => ({
      id: Number(coupon.id),
      code: coupon.code,
      name: coupon.name,
      validTo: coupon.validTo ?? null,
    })),
  };
}
