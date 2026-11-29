import { TRPCError } from "@trpc/server";
import { withTxNamedLock } from "../lib/mysqlNamedLock";
import { appErrorMessage } from "@shared/errors";
import { createHash, randomBytes } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  coupons,
  customers,
  loyaltyAccounts,
  loyaltyLedgerEntries,
  onlineOrders,
  storefrontAccountDeletionRequests,
  storefrontPushDevices,
  users,
} from "../../drizzle/schema";
import { getDb, type Tx } from "../db";
import { canonicalIraqiMobile } from "../lib/phone";
import { retryOnDup } from "../lib/retryDup";
import { createAppNotification } from "./appNotificationService";
import { money, round2, toDbMoney } from "./money";
import { currentOnlineOrderStatus } from "./storeAdmin/onlineOrderTracking";
import { verifyFirebasePhoneToken } from "./storefrontCustomerIdentityService";
import { withTx } from "./tx";

export const ACCOUNT_DELETION_RETENTION_DAYS = 365 as const;
const RETENTION_MS = ACCOUNT_DELETION_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const ANONYMIZED_CUSTOMER_NAME = "عميل محذوف";

function addRetentionPeriod(from: Date): Date {
  return new Date(from.getTime() + RETENTION_MS);
}

function hashValueSha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function buildPhoneMatchCondition(canonicalPhone: string) {
  const phoneVariants = Array.from(
    new Set(
      [
        canonicalPhone,
        ...(canonicalPhone.startsWith("+964")
          ? [
              `0${canonicalPhone.slice(4)}`,
              `964${canonicalPhone.slice(4)}`,
              `00964${canonicalPhone.slice(4)}`,
              canonicalPhone.slice(4),
            ]
          : []),
      ].filter(Boolean),
    ),
  );
  const normDigits = canonicalPhone.replace(/\D/g, "");
  const digitVariants = Array.from(
    new Set(
      [
        normDigits,
        normDigits ? `00${normDigits}` : "",
        ...(canonicalPhone.startsWith("+964")
          ? [`0${canonicalPhone.slice(4)}`, canonicalPhone.slice(4)]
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

  return or(
    inArray(customers.phone, phoneVariants),
    inArray(customers.phone2, phoneVariants),
    inArray(customers.phone3, phoneVariants),
    inArray(customers.whatsapp, phoneVariants),
    ...digitPredicates,
  )!;
}

function rowMatchesCanonicalPhone(
  row: {
    phone: string | null;
    phone2: string | null;
    phone3: string | null;
    whatsapp: string | null;
  },
  canonicalPhone: string,
): boolean {
  return [row.phone, row.phone2, row.phone3, row.whatsapp].some(
    (p) => Boolean(p && p.trim()) && canonicalIraqiMobile(p!.trim()) === canonicalPhone,
  );
}

async function findMatchingActiveCustomers(tx: Tx, canonicalPhone: string) {
  const candidates = await tx
    .select({
      id: customers.id,
      phone: customers.phone,
      phone2: customers.phone2,
      phone3: customers.phone3,
      whatsapp: customers.whatsapp,
      deletedAt: customers.deletedAt,
    })
    .from(customers)
    .where(and(isNull(customers.deletedAt), buildPhoneMatchCondition(canonicalPhone)))
    .orderBy(asc(customers.id));

  return candidates.filter(
    (c) => c.deletedAt == null && rowMatchesCanonicalPhone(c, canonicalPhone),
  );
}

/**
 * حذف حساب العميل من التطبيق الأصيل (`storefront.deleteMe`) بعد تحقق Firebase OTP حيّ:
 * - يبمّم البيانات الشخصية فوراً ضمن حدود الأعمدة (`varchar(20)` للهاتف ⇒ NULL) ويُصفّر `clientRequestId`
 * - يرفع `sessionVersion` لإبطال كل توكنات الجلسات ذات الـ7 أيام فوراً
 * - يلغي ربط أجهزة الإشعارات، ويبطل القسائم الشخصية غير المستعملة، ويُنهي رصيد نقاط الولاء مع بقاء سجل الدفتر
 * - يحتفظ بالفواتير وإجماليات الطلبات وسجلات التدقيق لمدة سنة كاملة (365 يوماً) للامتثال المحاسبي.
 */
export async function deleteMyStorefrontAccount(input: {
  firebaseIdToken: string;
  reason?: string;
}): Promise<{ ok: true; deletedAt: string; retentionUntil: string }> {
  const firebase = await verifyFirebasePhoneToken(input.firebaseIdToken);
  const now = new Date();
  const retentionUntil = addRetentionPeriod(now);

  return withTx(async (tx) => {
    const lockedCustomers = await withTxNamedLock(
      tx,
      `online-customer:${firebase.phone}`,
      5,
      () => {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر إتمام حذف الحساب الآن",
            why: "تزامن إجراء آخر على نفس رقم الهاتف في هذه اللحظة",
            doThis: "انتظر لحظات ثم أعد المحاولة",
          }),
        });
      },
      async () => {
        const initialMatches = await findMatchingActiveCustomers(tx, firebase.phone);
        const currentPhoneRows = await tx
          .select({ id: customers.id })
          .from(customers)
          .where(and(eq(customers.phone, firebase.phone), isNull(customers.deletedAt)))
          .orderBy(asc(customers.id))
          .for("update");

        const candidateIds = Array.from(
          new Set([
            ...initialMatches.map((c) => Number(c.id)),
            ...currentPhoneRows.map((c) => Number(c.id)),
          ]),
        ).sort((a, b) => a - b);

        if (candidateIds.length === 0) return [];
        return tx
          .select({
            id: customers.id,
            currentBalance: customers.currentBalance,
            deletedAt: customers.deletedAt,
            phone: customers.phone,
            phone2: customers.phone2,
            phone3: customers.phone3,
            whatsapp: customers.whatsapp,
          })
          .from(customers)
          .where(inArray(customers.id, candidateIds))
          .orderBy(asc(customers.id))
          .for("update");
      },
    );

    const activeMatches = lockedCustomers.filter(
      (c) => c.deletedAt == null && rowMatchesCanonicalPhone(c, firebase.phone),
    );
    if (activeMatches.length === 0) {
      return {
        ok: true as const,
        deletedAt: now.toISOString(),
        retentionUntil: retentionUntil.toISOString(),
      };
    }

    const targetIds = activeMatches.map((c) => Number(c.id));

    await anonymizeCustomersForAccountDeletionTx(tx, activeMatches, now, retentionUntil);

    await tx.insert(storefrontAccountDeletionRequests).values({
      requestNumber: buildDeletionRequestNumber(now),
      phoneHash: hashValueSha256(firebase.phone),
      customerId: targetIds[0] ?? null,
      reason: input.reason?.trim() ? input.reason.trim().slice(0, 500) : null,
      status: "COMPLETED",
      retentionUntil,
      processedAt: now,
    });

    return {
      ok: true as const,
      deletedAt: now.toISOString(),
      retentionUntil: retentionUntil.toISOString(),
    };
  });
}

function buildDeletionRequestNumber(now: Date): string {
  const ymd = now.toISOString().slice(0, 10).replace(/-/g, "");
  return `ADR-${ymd}-${randomBytes(4).toString("hex").toUpperCase()}`;
}

/**
 * طلب حذف الحساب عبر الويب (`/legal/delete-account`) لغير الحاملين لجلسة Firebase OTP:
 * يخزّن بصمة الرقم القانونية (SHA-256) للمراجعة والتحقق دون حذف فوري بلا OTP،
 * ويعيد استجابة موحّدة تمنع تعداد أو استكشاف أرقام العملاء المسجلين.
 */
export async function requestStorefrontAccountDeletion(input: {
  phone: string;
  reason?: string;
  requestedIp?: string | null;
}): Promise<{ ok: true; requestNumber: string; retentionDays: 365 }> {
  const canonicalPhone = canonicalIraqiMobile(input.phone);
  if (!canonicalPhone) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "رقم الهاتف غير صالح",
        why: "الرقم المُدخل لا يطابق صيغة رقم هاتف نقال عراقي معتمد",
        doThis: "أدخل رقم الهاتف بصيغة 07XXXXXXXXX ثم أعد إرسال الطلب",
      }),
    });
  }

  const now = new Date();
  const retentionUntil = addRetentionPeriod(now);
  const phoneHash = hashValueSha256(canonicalPhone);
  const requestedIpHash =
    input.requestedIp && input.requestedIp.trim()
      ? hashValueSha256(input.requestedIp.trim())
      : null;
  const trimmedReason = input.reason?.trim() ? input.reason.trim().slice(0, 500) : null;

  const requestNumber = await retryOnDup(() =>
    withTx(async (tx) => {
      const matches = await findMatchingActiveCustomers(tx, canonicalPhone);
      const matchedCustomerId = matches.length > 0 ? Number(matches[0]!.id) : null;
      const reqNum = buildDeletionRequestNumber(now);
      await tx.insert(storefrontAccountDeletionRequests).values({
        requestNumber: reqNum,
        phoneHash,
        customerId: matchedCustomerId,
        reason: trimmedReason,
        status: "PENDING_REVIEW",
        retentionUntil,
        requestedIpHash,
      });
      return reqNum;
    }),
  );

  void notifyAdminsAboutDeletionRequest(requestNumber);

  return {
    ok: true as const,
    requestNumber,
    retentionDays: ACCOUNT_DELETION_RETENTION_DAYS,
  };
}

async function notifyAdminsAboutDeletionRequest(requestNumber: string): Promise<void> {
  try {
    const db = getDb();
    if (!db) return;
    const admins = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.isActive, true), eq(users.role, "admin")));
    await Promise.all(
      admins.map((admin) =>
        createAppNotification({
          userId: Number(admin.id),
          kind: "APPROVAL_REQUIRED",
          title: "طلب جديد لحذف حساب متجر",
          body: `وصل طلب حذف حساب جديد برقم ${requestNumber} بانتظار المراجعة القانونية.`,
          route: "/store-admin?tab=account-deletions",
          eventKey: `sf-acct-del:${requestNumber}:user:${admin.id}`,
          entityType: "storefrontAccountDeletionRequest",
          requiresAction: true,
          push: true,
        }).catch(() => undefined),
      ),
    );
  } catch {
    // اشعار بافضل جهد لا يعطل تسجيل الطلب
  }
}

async function anonymizeCustomersForAccountDeletionTx(
  tx: Tx,
  activeMatches: Array<{ id: number; currentBalance: string | null }>,
  now: Date,
  retentionUntil: Date,
): Promise<void> {
  const targetIds = activeMatches.map((c) => Number(c.id));
  if (targetIds.length === 0) return;

  for (const customer of activeMatches) {
    if (!money(customer.currentBalance ?? 0).eq(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "يتعذر حذف الحساب لوجود رصيد مالي غير مسوى",
          why: "يوجد رصيد ذمة مدين او دائن مسجل على هذا الحساب يجب تصفيته محاسبيا قبل الحذف",
          doThis: "تواصل مع قسم المحاسبة في المكتبة لتسوية الرصيد ثم اعد طلب حذف الحساب",
        }),
      });
    }
  }

  const [inFlightOrder] = await tx
    .select({
      id: onlineOrders.id,
      orderNumber: onlineOrders.orderNumber,
      effectiveStatus: currentOnlineOrderStatus,
    })
    .from(onlineOrders)
    .where(
      and(
        inArray(onlineOrders.customerId, targetIds),
        inArray(currentOnlineOrderStatus, [
          "PENDING",
          "CONFIRMED",
          "PROCESSING",
          "SHIPPED",
        ]),
      ),
    )
    .limit(1)
    .for("share");

  if (inFlightOrder) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "يتعذر حذف الحساب لوجود طلب نشط قيد التنفيذ",
        why: `الطلب رقم ${inFlightOrder.orderNumber} لا يزال قيد التجهيز او التوصيل ولم يغلق بعد`,
        doThis:
          inFlightOrder.effectiveStatus === "PENDING"
            ? "الغ الطلب المعلق من شاشة طلباتي اولا او انتظر اتمام تسليمه ثم اعد المحاولة"
            : "انتظر اتمام تسليم الطلب الحالي وتسويته ثم اعد طلب حذف الحساب",
      }),
    });
  }

  await tx
    .update(customers)
    .set({
      name: ANONYMIZED_CUSTOMER_NAME,
      phone: null,
      phone2: null,
      phone3: null,
      whatsapp: null,
      address: null,
      city: null,
      district: null,
      notes: null,
      clientRequestId: null,
      waConsent: "OPTED_OUT",
      waConsentAt: now,
      waConsentSource: null,
      isActive: false,
      deletedAt: now,
      retentionUntil,
      sessionVersion: sql`${customers.sessionVersion} + 1`,
    })
    .where(inArray(customers.id, targetIds));

  await tx
    .update(storefrontPushDevices)
    .set({
      customerId: null,
      marketingOptIn: false,
      transactionalOptIn: false,
      revokedAt: now,
    })
    .where(inArray(storefrontPushDevices.customerId, targetIds));

  await tx
    .update(coupons)
    .set({
      status: "VOID",
      voidedAt: now,
    })
    .where(
      and(
        inArray(coupons.customerId, targetIds),
        eq(coupons.status, "ACTIVE"),
        eq(coupons.redemptionCount, 0),
      ),
    );

  const accounts = await tx
    .select({
      id: loyaltyAccounts.id,
      customerId: loyaltyAccounts.customerId,
      pointsBalance: loyaltyAccounts.pointsBalance,
    })
    .from(loyaltyAccounts)
    .where(inArray(loyaltyAccounts.customerId, targetIds))
    .orderBy(asc(loyaltyAccounts.id))
    .for("update");

  for (const account of accounts) {
    const balance = round2(money(account.pointsBalance ?? 0));
    if (balance.gt(0)) {
      await tx
        .update(loyaltyAccounts)
        .set({ pointsBalance: "0.00" })
        .where(eq(loyaltyAccounts.id, account.id));
      await tx.insert(loyaltyLedgerEntries).values({
        accountId: Number(account.id),
        customerId: Number(account.customerId),
        entryType: "EXPIRE",
        pointsDelta: toDbMoney(balance.negated()),
        balanceAfter: "0.00",
        note: "انتهاء صلاحية الرصيد عند حذف حساب العميل بناء على طلبه",
      });
    }
  }
}

export async function listStorefrontAccountDeletionRequests(input?: {
  status?: "PENDING_REVIEW" | "COMPLETED" | "REJECTED";
  limit?: number;
}) {
  const db = getDb();
  if (!db) return [];
  const safeLimit = Math.min(Math.max(input?.limit ?? 100, 1), 300);
  const rows = await db
    .select({
      id: storefrontAccountDeletionRequests.id,
      requestNumber: storefrontAccountDeletionRequests.requestNumber,
      customerId: storefrontAccountDeletionRequests.customerId,
      customerName: customers.name,
      customerPhone: customers.phone,
      customerBalance: customers.currentBalance,
      customerDeletedAt: customers.deletedAt,
      reason: storefrontAccountDeletionRequests.reason,
      status: storefrontAccountDeletionRequests.status,
      retentionUntil: storefrontAccountDeletionRequests.retentionUntil,
      createdAt: storefrontAccountDeletionRequests.createdAt,
      processedAt: storefrontAccountDeletionRequests.processedAt,
    })
    .from(storefrontAccountDeletionRequests)
    .leftJoin(customers, eq(storefrontAccountDeletionRequests.customerId, customers.id))
    .where(
      input?.status
        ? eq(storefrontAccountDeletionRequests.status, input.status)
        : undefined,
    )
    .orderBy(desc(storefrontAccountDeletionRequests.createdAt), desc(storefrontAccountDeletionRequests.id))
    .limit(safeLimit);

  return rows.map((row) => ({
    id: Number(row.id),
    requestNumber: row.requestNumber,
    customerId: row.customerId == null ? null : Number(row.customerId),
    customerName: row.customerName ?? null,
    customerPhone: row.customerPhone ?? null,
    customerBalance: row.customerBalance != null ? String(row.customerBalance) : null,
    customerDeletedAt: row.customerDeletedAt ?? null,
    reason: row.reason ?? null,
    status: row.status,
    retentionUntil: row.retentionUntil,
    createdAt: row.createdAt,
    processedAt: row.processedAt ?? null,
  }));
}

export async function getStorefrontAccountDeletionRequest(requestId: number) {
  const db = getDb();
  if (!db) {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  }
  const row = (
    await db
      .select({
        id: storefrontAccountDeletionRequests.id,
        requestNumber: storefrontAccountDeletionRequests.requestNumber,
        customerId: storefrontAccountDeletionRequests.customerId,
        customerName: customers.name,
        customerPhone: customers.phone,
        customerBalance: customers.currentBalance,
        customerDeletedAt: customers.deletedAt,
        reason: storefrontAccountDeletionRequests.reason,
        status: storefrontAccountDeletionRequests.status,
        retentionUntil: storefrontAccountDeletionRequests.retentionUntil,
        createdAt: storefrontAccountDeletionRequests.createdAt,
        processedAt: storefrontAccountDeletionRequests.processedAt,
      })
      .from(storefrontAccountDeletionRequests)
      .leftJoin(customers, eq(storefrontAccountDeletionRequests.customerId, customers.id))
      .where(eq(storefrontAccountDeletionRequests.id, requestId))
      .limit(1)
  )[0];

  if (!row) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "طلب حذف الحساب غير موجود",
        why: "لم يعثر على سجل طلب حذف بالمعرف المحدد",
        doThis: "حدث قائمة الطلبات واختر طلبا صالحا",
      }),
    });
  }

  let activeOrdersCount = 0;
  if (row.customerId != null) {
    const countRow = (
      await db
        .select({ count: sql<number>`COUNT(*)` })
        .from(onlineOrders)
        .where(
          and(
            eq(onlineOrders.customerId, Number(row.customerId)),
            inArray(currentOnlineOrderStatus, ["PENDING", "CONFIRMED", "PROCESSING", "SHIPPED"]),
          ),
        )
    )[0];
    activeOrdersCount = Number(countRow?.count ?? 0);
  }

  return {
    id: Number(row.id),
    requestNumber: row.requestNumber,
    customerId: row.customerId == null ? null : Number(row.customerId),
    customerName: row.customerName ?? null,
    customerPhone: row.customerPhone ?? null,
    customerBalance: row.customerBalance != null ? String(row.customerBalance) : "0.00",
    customerDeletedAt: row.customerDeletedAt ?? null,
    activeOrdersCount,
    reason: row.reason ?? null,
    status: row.status,
    retentionUntil: row.retentionUntil,
    createdAt: row.createdAt,
    processedAt: row.processedAt ?? null,
  };
}

export async function executeStorefrontAccountDeletionRequest(input: {
  requestId: number;
  actorUserId: number;
}) {
  const now = new Date();
  const retentionUntil = addRetentionPeriod(now);

  return withTx(async (tx) => {
    const reqRow = (
      await tx
        .select()
        .from(storefrontAccountDeletionRequests)
        .where(eq(storefrontAccountDeletionRequests.id, input.requestId))
        .for("update")
        .limit(1)
    )[0];

    if (!reqRow) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "طلب حذف الحساب غير موجود",
          why: "لم يعثر على الطلب المطلوب في قاعدة البيانات",
          doThis: "حدث قائمة الطلبات ثم اعد المحاولة",
        }),
      });
    }

    if (reqRow.status !== "PENDING_REVIEW") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لا يمكن تنفيذ الطلب مرتين",
          why: `حالة الطلب الحالية هي ${reqRow.status} وقد عولج مسبقا`,
          doThis: "راجع تفاصيل الطلب في قائمة الطلبات المعالجة",
        }),
      });
    }

    let anonymizedCustomerId: number | null = null;
    if (reqRow.customerId != null) {
      const custRow = (
        await tx
          .select({
            id: customers.id,
            currentBalance: customers.currentBalance,
            deletedAt: customers.deletedAt,
          })
          .from(customers)
          .where(eq(customers.id, Number(reqRow.customerId)))
          .for("update")
          .limit(1)
      )[0];

      if (custRow && custRow.deletedAt == null) {
        await anonymizeCustomersForAccountDeletionTx(
          tx,
          [{ id: Number(custRow.id), currentBalance: custRow.currentBalance }],
          now,
          retentionUntil,
        );
        anonymizedCustomerId = Number(custRow.id);
      }
    }

    await tx
      .update(storefrontAccountDeletionRequests)
      .set({
        status: "COMPLETED",
        retentionUntil,
        processedAt: now,
      })
      .where(eq(storefrontAccountDeletionRequests.id, reqRow.id));

    return {
      ok: true as const,
      requestNumber: reqRow.requestNumber,
      anonymizedCustomerId,
      processedAt: now.toISOString(),
      retentionUntil: retentionUntil.toISOString(),
    };
  });
}

export async function rejectStorefrontAccountDeletionRequest(input: {
  requestId: number;
  rejectionNote?: string | null;
  actorUserId: number;
}) {
  const now = new Date();
  return withTx(async (tx) => {
    const reqRow = (
      await tx
        .select()
        .from(storefrontAccountDeletionRequests)
        .where(eq(storefrontAccountDeletionRequests.id, input.requestId))
        .for("update")
        .limit(1)
    )[0];

    if (!reqRow) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "طلب حذف الحساب غير موجود",
          why: "لم يعثر على الطلب المطلوب في قاعدة البيانات",
          doThis: "حدث قائمة الطلبات ثم اعد المحاولة",
        }),
      });
    }

    if (reqRow.status !== "PENDING_REVIEW") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لا يمكن رفض طلب معالج",
          why: `حالة الطلب الحالية هي ${reqRow.status} وقد حسم القرار مسبقا`,
          doThis: "راجع سجل الطلبات المكتملة او المرفوضة",
        }),
      });
    }

    const cleanNote = input.rejectionNote?.trim() ?? "";
    const nextReason = cleanNote
      ? [reqRow.reason, `[قرار الادارة: ${cleanNote}]`].filter(Boolean).join(" — ").slice(0, 500)
      : reqRow.reason;

    await tx
      .update(storefrontAccountDeletionRequests)
      .set({
        status: "REJECTED",
        reason: nextReason,
        processedAt: now,
      })
      .where(eq(storefrontAccountDeletionRequests.id, reqRow.id));

    return {
      ok: true as const,
      requestNumber: reqRow.requestNumber,
      processedAt: now.toISOString(),
    };
  });
}
