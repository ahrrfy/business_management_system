// بنك جهات الاتصال (S3، T3.2) — كشف ازدواج للقراءة فقط (لا دمج في v1 — قرار موثَّق أدناه).
// يُعيد استخدام findSimilarCustomers/findSimilarSuppliers القائمتين بالضبط (نواة similarMatch
// المشتركة: majorityTokenMatch + phoneMatchSuffix) — لا تكرار منطق مطابقة.
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, asc, desc, eq, or, sql } from "drizzle-orm";
import { deliveryParties } from "../../../drizzle/schema";
import { escLike } from "../../lib/sqlLike";
import { majorityTokenHitJs, majorityTokenMatch, phoneMatchSuffix } from "../../lib/similarMatch";
import { normalizeSearchText } from "../../../shared/searchNormalize";
import { requireDb } from "../tx";
import { findSimilarCustomers, getCustomer } from "../customerService";
import { findSimilarSuppliers, getSupplier } from "../supplierService";

export interface FindContactDuplicatesInput {
  kind: "customer" | "supplier" | "delivery";
  id?: number;
  name?: string;
  phone?: string;
}

export interface FindContactDuplicatesCtx {
  scopedBranchId?: number | null;
}

export async function findContactDuplicates(
  input: FindContactDuplicatesInput,
  ctx: FindContactDuplicatesCtx = {},
) {
  if (!input.id && !input.name?.trim() && !input.phone?.trim()) return [];

  if (input.kind === "customer") {
    let name = input.name;
    const phones: (string | null | undefined)[] = input.phone ? [input.phone] : [];
    if (input.id != null) {
      const c = await getCustomer(input.id);
      if (!c) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "العميل غير موجود",
            why: "لم يعثر على سجل العميل المطلوب فحصه",
            doThis: "تحديث الصفحة واعادة المحاولة",
          }),
        });
      }
      name = name ?? c.name;
      phones.push(c.phone, c.phone2, c.phone3, c.whatsapp);
    }
    const rows = await findSimilarCustomers({ name, phones, limit: 10 });
    return rows.filter((r) => input.id == null || Number(r.id) !== input.id);
  }

  if (input.kind === "delivery") {
    const db = requireDb();
    const scopedBranchId = ctx.scopedBranchId ?? null;
    let name = input.name;
    const phones: (string | null | undefined)[] = input.phone ? [input.phone] : [];
    if (input.id != null) {
      const idConds = [eq(deliveryParties.id, input.id)];
      if (scopedBranchId != null) idConds.push(eq(deliveryParties.branchId, scopedBranchId));
      const [dp] = await db.select().from(deliveryParties).where(and(...idConds)).limit(1);
      if (!dp) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "جهة التوصيل غير موجودة",
            why: "لم يعثر على جهة التوصيل ضمن نطاق فرعك",
            doThis: "تحقق من اختيار الفرع الصحيح واعد المحاولة",
          }),
        });
      }
      name = name ?? dp.name;
      phones.push(dp.phone, dp.phone2);
    }
    const nameRaw = name?.trim() ?? "";
    const match = normalizeSearchText(nameRaw).length >= 2 ? majorityTokenMatch(sql`${deliveryParties.name}`, nameRaw) : null;
    const suffixes = Array.from(new Set(phones.map(phoneMatchSuffix).filter((s): s is string => !!s))).slice(0, 4);
    const orConds = [];
    if (match) orConds.push(match.where);
    for (const suf of suffixes) {
      const pat = `%${escLike(suf)}`;
      orConds.push(sql`${deliveryParties.phone} LIKE ${pat} ESCAPE '!'`);
      orConds.push(sql`${deliveryParties.phone2} LIKE ${pat} ESCAPE '!'`);
    }
    if (orConds.length === 0) return [];
    const whereConds = [or(...orConds)];
    if (scopedBranchId != null) whereConds.push(eq(deliveryParties.branchId, scopedBranchId));
    const candidates = await db
      .select({
        id: deliveryParties.id,
        name: deliveryParties.name,
        phone: deliveryParties.phone,
        phone2: deliveryParties.phone2,
        isActive: deliveryParties.isActive,
      })
      .from(deliveryParties)
      .where(and(...whereConds))
      .orderBy(desc(deliveryParties.isActive), asc(deliveryParties.name))
      .limit(10);
    return candidates
      .filter((r) => input.id == null || Number(r.id) !== input.id)
      .map((r) => {
        const phoneHit = suffixes.some(
          (suf) => (r.phone && r.phone.endsWith(suf)) || (r.phone2 && r.phone2.endsWith(suf)),
        );
        const nameHit = nameRaw ? majorityTokenHitJs(r.name, nameRaw) : false;
        const matchedOn: "phone" | "name" | "both" = phoneHit && nameHit ? "both" : phoneHit ? "phone" : "name";
        return {
          id: Number(r.id),
          name: r.name,
          phone: r.phone,
          isActive: Boolean(r.isActive),
          matchedOn,
        };
      });
  }

  let name = input.name;
  const phones: (string | null | undefined)[] = input.phone ? [input.phone] : [];
  if (input.id != null) {
    const s = await getSupplier(input.id);
    if (!s) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "المورد غير موجود",
          why: "لم يعثر على سجل المورد المطلوب فحصه",
          doThis: "تحديث الصفحة واعادة المحاولة",
        }),
      });
    }
    name = name ?? s.name;
    phones.push(s.phone, s.phone2, s.phone3, s.whatsapp);
  }
  const rows = await findSimilarSuppliers({ name, phones, limit: 10 });
  return rows.filter((r) => input.id == null || Number(r.id) !== input.id);
}
