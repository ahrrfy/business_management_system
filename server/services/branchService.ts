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
import { and, asc, eq, ne } from "drizzle-orm";
import { branches, branchStock, storeSettings } from "../../drizzle/schema";
import { getDb } from "../db";
import { extractInsertId } from "../lib/insertId";
import { createTtlCache } from "../lib/ttlCache";
import { ensureBranchStockRowsForBranch } from "./inventory/stockLock";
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
    }

    await tx.update(branches).set({ isActive }).where(eq(branches.id, id));
    invalidateActiveBranchesCache();
    return { id, isActive };
  });
}
