/**
 * branchService.ts — إدارة الفروع (CRUD).
 *
 * الفرع وحدة تنظيمية مرجعية لكل حركة مخزون/بيع/شراء (branchId بلا ON DELETE في عشرات الجداول)،
 * لذا لا حذف صلب — فقط تعطيل منطقي (isActive=false) يُخفيه من منتقيات العمليات الجديدة بينما
 * يبقى مرجعاً تاريخياً صالحاً للفواتير والحركات القديمة (يطابق نمط customers/suppliers/categories).
 *
 * التعطيل محروس بشرطين: (١) لا يجوز تصفير الفروع النشطة إلى صفر — النظام يحتاج فرعاً نشطاً واحداً
 * على الأقل ليعمل، (٢) لا يجوز تعطيل فرع لا يزال يحمل مخزوناً فعلياً — سيصبح غير قابل للاختيار في
 * أي عملية جديدة رغم أنّ بضاعته حقيقية وقائمة.
 */
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, asc, eq, gt, inArray, ne, or, sql } from "drizzle-orm";
import {
  branches,
  branchStock,
  cashTransfers,
  deliveryConsignments,
  deliveryParties,
  receipts,
  shifts,
  storeSettings,
  users,
} from "../../drizzle/schema";
import { getDb, type Tx } from "../db";
import { extractInsertId } from "../lib/insertId";
import { createTtlCache } from "../lib/ttlCache";
import { computeDrawerCashBalance } from "./cash/cashAvailability";
import { ensureBranchStockRowsForBranch } from "./inventory/stockLock";
import { money, round2, toDbMoney } from "./money";
import { withTx, type Actor } from "./tx";

export type BranchType = "MAIN" | "SALES";
const CODE_RE = /^[A-Z0-9_-]{2,30}$/;

function resolveBranchCacheCompanyScope(companyId?: number | string | null): string {
  if (companyId != null && String(companyId).trim() !== "") {
    return `company:${String(companyId).trim()}`;
  }
  const envCompany = process.env.COMPANY_ID?.trim() || process.env.ACTIVE_COMPANY_ID?.trim();
  if (envCompany) return `company:${envCompany}`;
  const dbMatch = String(process.env.DATABASE_URL ?? "").match(/\/([^/?]+)(\?.*)?$/);
  const dbName = dbMatch ? decodeURIComponent(dbMatch[1]) : "default";
  return `db:${dbName}`;
}

const activeBranchesCache = createTtlCache<string, (typeof branches.$inferSelect)[]>({
  ttlMs: 60_000,
  maxEntries: 64,
});

export function invalidateActiveBranchesCache(companyId?: number | string | null): void {
  if (companyId !== undefined) {
    activeBranchesCache.invalidate(`${resolveBranchCacheCompanyScope(companyId)}:active`);
    return;
  }
  activeBranchesCache.clear();
}

export async function listActiveBranches(
  companyId?: number | string | null,
): Promise<(typeof branches.$inferSelect)[]> {
  if (process.env.NODE_ENV === "test") {
    const db = getDb();
    if (!db) return [];
    return db.select().from(branches).where(eq(branches.isActive, true)).orderBy(asc(branches.id));
  }
  const cacheKey = `${resolveBranchCacheCompanyScope(companyId)}:active`;
  return activeBranchesCache.get(cacheKey, async () => {
    const db = getDb();
    if (!db) return [];
    return db.select().from(branches).where(eq(branches.isActive, true)).orderBy(asc(branches.id));
  });
}

export interface BranchAdminRow {
  id: number;
  name: string;
  code: string;
  type: BranchType;
  address: string | null;
  phone: string | null;
  isActive: boolean;
  createdAt: Date;
}

/** قائمة كاملة (نشطة+معطّلة) لشاشة الإدارة — بخلاف branchRouter.list (نشطة فقط، لمنتقيات العمليات). */
export async function listBranchesAdmin(): Promise<BranchAdminRow[]> {
  const db = getDb();
  if (!db) return [];
  const rows = await db.select().from(branches).orderBy(asc(branches.id));
  return rows.map((b) => ({
    id: Number(b.id),
    name: b.name,
    code: b.code,
    type: b.type as BranchType,
    address: b.address ?? null,
    phone: b.phone ?? null,
    isActive: b.isActive == null ? true : !!b.isActive,
    createdAt: b.createdAt,
  }));
}

function normalizeCode(raw: string): string {
  const code = raw.trim().toUpperCase();
  if (!CODE_RE.test(code)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "رمز الفرع يجب أن يتكوّن من أحرف/أرقام إنجليزية أو (-/_) فقط، بلا مسافات (٢-٣٠ محرفاً).",
    });
  }
  return code;
}

async function assertCodeFree(code: string, excludeId?: number) {
  const db = getDb();
  if (!db) return;
  const clash = (
    await db
      .select({ id: branches.id })
      .from(branches)
      .where(excludeId != null ? and(eq(branches.code, code), ne(branches.id, excludeId)) : eq(branches.code, code))
      .limit(1)
  )[0];
  if (clash) throw new TRPCError({ code: "CONFLICT", message: `رمز الفرع «${code}» مستخدَم مسبقاً.` });
}

export async function createBranch(
  input: { name: string; code: string; type: BranchType; address?: string | null; phone?: string | null },
  _actor: Actor,
) {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  const name = input.name.trim();
  if (!name) throw new TRPCError({ code: "BAD_REQUEST", message: "اسم الفرع مطلوب." });
  const code = normalizeCode(input.code);
  await assertCodeFree(code);
  const newBranchId = await withTx(async (tx) => {
    const res = await tx.insert(branches).values({
      name,
      code,
      type: input.type,
      address: input.address?.trim() || null,
      phone: input.phone?.trim() || null,
    });
    const insertedId = extractInsertId(res);
    await ensureBranchStockRowsForBranch(tx, insertedId);
    return insertedId;
  });
  invalidateActiveBranchesCache();
  return { id: newBranchId, name, code };
}

export async function updateBranch(
  input: {
    id: number;
    name?: string;
    code?: string;
    type?: BranchType;
    address?: string | null;
    phone?: string | null;
  },
  _actor: Actor,
) {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  const cur = (await db.select().from(branches).where(eq(branches.id, input.id)).limit(1))[0];
  if (!cur) throw new TRPCError({ code: "NOT_FOUND", message: "الفرع غير موجود." });

  const patch: Partial<typeof branches.$inferInsert> = {};
  if (input.name != null) {
    const name = input.name.trim();
    if (!name) throw new TRPCError({ code: "BAD_REQUEST", message: "اسم الفرع مطلوب." });
    patch.name = name;
  }
  if (input.code != null) {
    const code = normalizeCode(input.code);
    if (code !== cur.code) {
      await assertCodeFree(code, input.id);
      patch.code = code;
    }
  }
  if (input.type != null) patch.type = input.type;
  if (input.address !== undefined) patch.address = input.address?.trim() || null;
  if (input.phone !== undefined) patch.phone = input.phone?.trim() || null;

  if (Object.keys(patch).length) {
    await db.update(branches).set(patch).where(eq(branches.id, input.id));
    invalidateActiveBranchesCache();
  }
  return { id: input.id };
}

/**
 * تعطيل/تفعيل فرع. راجع تعليق الملف للشرطين الحارسين عند التعطيل. القفل (`for("update")`) يمنع
 * سباقاً بين تعطيلين متزامنين لآخر فرعين نشطين معاً.
 */
export async function setBranchActive(id: number, isActive: boolean, _actor: Actor) {
  return withTx(async (tx) => {
    // ترتيب القفل موحّد مع تحديث إعدادات المتجر/إنشاء الطلب: settings ثم branches.
    // قفل كل الفروع النشطة/المعطلة يَسلسل تعطيل فرعين متزامنين، لا صف الهدف وحده.
    const storefront = (
      await tx
        .select({ fulfillmentBranchId: storeSettings.fulfillmentBranchId })
        .from(storeSettings)
        .where(eq(storeSettings.id, 1))
        .for("update")
        .limit(1)
    )[0];
    const lockedBranches = await tx.select().from(branches).orderBy(asc(branches.id)).for("update");
    const b = lockedBranches.find((branch) => Number(branch.id) === id);
    if (!b) throw new TRPCError({ code: "NOT_FOUND", message: "الفرع غير موجود." });
    const currentlyActive = b.isActive == null ? true : !!b.isActive;
    if (currentlyActive === isActive) return { id, isActive };

    if (!isActive) {
      if (Number(storefront?.fulfillmentBranchId ?? 0) === id) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "لا يمكن تعطيل فرع تسليم المتجر — أغلق المتجر وعيّن فرع تسليم آخر أولاً.",
        });
      }
      const others = lockedBranches.filter(
        (branch) => Number(branch.id) !== id && branch.isActive === true,
      ).length;
      if (others === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "لا يمكن تعطيل آخر فرع نشط — يجب أن يبقى فرع واحد نشط على الأقل.",
        });
      }

      // Quantities of different SKUs cannot offset ownership or backorder obligations.
      const [nonzeroStock] = await tx
        .select({ variantId: branchStock.variantId })
        .from(branchStock)
        .where(and(eq(branchStock.branchId, id), ne(branchStock.quantity, 0)))
        .limit(1)
        .for("update");
      if (nonzeroStock) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تعطيل الفرع",
            why: "لا يزال يحمل مخزوناً أو التزامات توريد لصنف واحد على الأقل",
            doThis: "عالج رصيد كل صنف بمستنداته أو انقل المخزون لفرع آخر ثم أعد المحاولة",
          }),
        });
      }

      await assertBranchDeactivationCustodyClearTx(tx, id, b.name);
    }

    await tx.update(branches).set({ isActive }).where(eq(branches.id, id));
    invalidateActiveBranchesCache();
    return { id, isActive };
  });
}

async function assertBranchDeactivationCustodyClearTx(
  tx: Tx,
  branchId: number,
  branchName: string,
): Promise<void> {
  const openItems: string[] = [];

  // 1) الورديات المفتوحة + عهدة النقد الحيّة داخل الأدراج
  const openShifts = await tx
    .select({
      id: shifts.id,
      userId: shifts.userId,
      openingBalance: shifts.openingBalance,
    })
    .from(shifts)
    .where(and(eq(shifts.branchId, branchId), eq(shifts.status, "OPEN")))
    .for("share");

  if (openShifts.length > 0) {
    let totalActiveDrawerCustody = money(0);
    for (const s of openShifts) {
      const bal = await computeDrawerCashBalance(
        tx,
        Number(s.id),
        s.openingBalance,
      );
      if (!bal.isZero()) {
        totalActiveDrawerCustody = round2(totalActiveDrawerCustody.plus(bal));
      }
    }
    const shiftIdsLabel = openShifts
      .slice(0, 3)
      .map((s) => `#${s.id}`)
      .join("، ");
    if (!totalActiveDrawerCustody.isZero()) {
      openItems.push(
        `ورديات مفتوحة (${openShifts.length}: ${shiftIdsLabel}) بعهدة درج نقدية قائمة قدرها ${toDbMoney(totalActiveDrawerCustody)} د.ع`,
      );
    } else {
      openItems.push(`ورديات كاشير مفتوحة (${openShifts.length}: ${shiftIdsLabel})`);
    }
  }

  // 2) تحويلات النقد بين الفروع قيد الطريق (IN_TRANSIT) الصادرة من الفرع أو الواردة إليه
  const inTransitTransfers = await tx
    .select({
      id: cashTransfers.id,
      transferNumber: cashTransfers.transferNumber,
      amount: cashTransfers.amount,
      fromBranchId: cashTransfers.fromBranchId,
      toBranchId: cashTransfers.toBranchId,
    })
    .from(cashTransfers)
    .where(
      and(
        eq(cashTransfers.status, "IN_TRANSIT"),
        or(
          eq(cashTransfers.fromBranchId, branchId),
          eq(cashTransfers.toBranchId, branchId),
        ),
      ),
    )
    .for("share");

  if (inTransitTransfers.length > 0) {
    const totalTransit = round2(
      inTransitTransfers.reduce((sum, t) => sum.plus(money(t.amount)), money(0)),
    );
    const nums = inTransitTransfers
      .slice(0, 3)
      .map((t) => t.transferNumber)
      .join("، ");
    openItems.push(
      `تحويلات نقدية قيد الطريق IN_TRANSIT (${inTransitTransfers.length}: ${nums} بإجمالي ${toDbMoney(totalTransit)} د.ع)`,
    );
  }

  // 3) سحوبات نقدية معلّقة إلى الخزينة (CD-*) لم تُقبل أو تُلغَ بعد
  const pendingDrops = await tx
    .select({
      id: receipts.id,
      referenceNumber: receipts.referenceNumber,
      amount: receipts.amount,
    })
    .from(receipts)
    .where(
      and(
        eq(receipts.branchId, branchId),
        eq(receipts.direction, "IN"),
        eq(receipts.cashBucket, "TREASURY"),
        eq(receipts.status, "PENDING"),
        sql`${receipts.referenceNumber} LIKE 'CD-%'`,
      ),
    )
    .for("share");

  if (pendingDrops.length > 0) {
    const totalDrops = round2(
      pendingDrops.reduce((sum, r) => sum.plus(money(r.amount)), money(0)),
    );
    const refs = pendingDrops
      .slice(0, 3)
      .map((r) => r.referenceNumber ?? `#${r.id}`)
      .join("، ");
    openItems.push(
      `سحوبات درج معلّقة بانتظار استلام الخزينة (${pendingDrops.length}: ${refs} بإجمالي ${toDbMoney(totalDrops)} د.ع)`,
    );
  }

  // 4) عهد مندوبي وشركات التوصيل والطرود المفتوحة في الفرع
  const [branchCourierBalances, openBranchConsignments] = await Promise.all([
    tx
      .select({
        id: deliveryParties.id,
        name: deliveryParties.name,
        currentBalance: deliveryParties.currentBalance,
      })
      .from(deliveryParties)
      .where(
        and(
          eq(deliveryParties.branchId, branchId),
          gt(deliveryParties.currentBalance, "0"),
        ),
      )
      .for("share"),
    tx
      .select({
        id: deliveryConsignments.id,
        consignmentNumber: deliveryConsignments.consignmentNumber,
        codAmount: deliveryConsignments.codAmount,
        collectedAmount: deliveryConsignments.collectedAmount,
        counterSettledAmount: deliveryConsignments.counterSettledAmount,
      })
      .from(deliveryConsignments)
      .where(
        and(
          eq(deliveryConsignments.branchId, branchId),
          or(
            inArray(deliveryConsignments.status, ["DISPATCHED", "PARTIAL"]),
            inArray(deliveryConsignments.moneyStatus, ["UNSETTLED", "PARTIAL"]),
          ),
          sql`${deliveryConsignments.status} NOT IN ('CANCELLED', 'RETURNED', 'WRITTEN_OFF')`,
        ),
      )
      .for("share"),
  ]);

  if (branchCourierBalances.length > 0) {
    const totalCod = round2(
      branchCourierBalances.reduce(
        (sum, p) => sum.plus(money(p.currentBalance)),
        money(0),
      ),
    );
    const names = branchCourierBalances
      .slice(0, 3)
      .map((p) => p.name)
      .join("، ");
    openItems.push(
      `ذمم تحصيل توصيل (COD) غير مورّدة على جهات الفرع (${branchCourierBalances.length}: ${names} بإجمالي ${toDbMoney(totalCod)} د.ع)`,
    );
  }

  if (openBranchConsignments.length > 0) {
    const nums = openBranchConsignments
      .slice(0, 3)
      .map((c) => c.consignmentNumber)
      .join("، ");
    openItems.push(
      `إرساليات وطرود توصيل مفتوحة غير مسوّاة (${openBranchConsignments.length}: ${nums})`,
    );
  }

  // 5) مستخدمون نشطون مسندون إلى هذا الفرع
  const activeBranchUsers = await tx
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(and(eq(users.branchId, branchId), eq(users.isActive, true)))
    .for("share");

  if (activeBranchUsers.length > 0) {
    const names = activeBranchUsers
      .slice(0, 3)
      .map((u) => u.name ?? `#${u.id}`)
      .join("، ");
    openItems.push(
      `مستخدمون نشطون ما زالوا مسندين لهذا الفرع (${activeBranchUsers.length}: ${names})`,
    );
  }

  if (openItems.length > 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: `لا يمكن تعطيل الفرع «${branchName}» لوجود ذمم وعهد مالية مفتوحة`,
        why: `يوجد على الفرع حالياً: ${openItems.join("؛ ")}`,
        doThis:
          "أغلق جميع الورديات المفتوحة، واستلم أو ألغِ التحويلات والسحوبات النقدية المعلقة، وسوِّ عهد التوصيل والطرود قبل تعطيل الفرع",
      }),
    });
  }
}
