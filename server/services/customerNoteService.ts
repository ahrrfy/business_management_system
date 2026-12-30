/**
 * customerNoteService.ts — ملاحظات متابعة العملاء (مكالمة/وعد بالدفع/متابعة تسليم).
 *
 * سجلّ عملٍ يومي حرّ لا علاقة له بالدفتر المالي (لا قيد محاسبي، لا مبلغ). كل ملاحظة تنتمي
 * لعميل واحد، تحمل نصاً + تاريخ متابعة اختياري + حالة إنجاز، وتُنسب لفرع/مستخدم المُنشئ.
 * `dueToday` تحترم نطاق المستخدم: المدير يرى فرعه، والمالك/الأدمن يريان الشركة كاملة.
 */
import { TRPCError } from "@trpc/server";
import { and, asc, count, desc, eq, gte, like, lt, lte, or, sql } from "drizzle-orm";
import { arReminders, branches, customerNotes, customers, invoices, users } from "../../drizzle/schema";
import type { CustomerFollowUpKind, CustomerFollowUpOutcome } from "@shared/customerFollowUp";
import { normalizeSearchText } from "@shared/searchNormalize";
import { extractInsertId } from "../lib/insertId";
import { escLike } from "../lib/sqlLike";
import { phoneSuffix10 } from "../lib/phone";
import { baghdadDayRangeUtc, baghdadToday } from "./businessDay";
import { companyBranchScope, type CompanyBranchScope } from "./companyBranchScope";
import { money } from "./money";
import { requireDb, withTx, type Actor } from "./tx";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NOTE_MAX = 2000;

function normNote(note: string): string {
  const trimmed = note?.trim() ?? "";
  if (!trimmed) throw new TRPCError({ code: "BAD_REQUEST", message: "نص الملاحظة مطلوب" });
  if (trimmed.length > NOTE_MAX)
    throw new TRPCError({ code: "BAD_REQUEST", message: `نص الملاحظة طويل جداً (${NOTE_MAX} حرفاً كحد أقصى)` });
  return trimmed;
}

function normFollowUpDate(d: string | null | undefined): string | null {
  if (d == null || d === "") return null;
  if (!DATE_RE.test(d)) throw new TRPCError({ code: "BAD_REQUEST", message: "تاريخ المتابعة غير صالح (الصيغة: YYYY-MM-DD)" });
  return d;
}

export interface CreateCustomerNoteInput {
  customerId: number;
  note: string;
  followUpDate?: string | null;
  kind?: CustomerFollowUpKind;
  outcome?: CustomerFollowUpOutcome;
}

/** إنشاء ملاحظة متابعة جديدة — يتحقّق من وجود العميل أولاً. */
export async function createCustomerNote(input: CreateCustomerNoteInput, actor: Actor) {
  const authorityScope = companyBranchScope(actor);
  const targetBranchId = Number(actor.branchId);
  if (!Number.isInteger(targetBranchId) || targetBranchId <= 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "حدّد الفرع" });
  }
  if (authorityScope.branchId != null && authorityScope.branchId !== targetBranchId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكن الوصول إلى فرع آخر" });
  }
  return withTx(async (tx) => {
    const [branch] = await tx
      .select({ id: branches.id })
      .from(branches)
      .where(eq(branches.id, targetBranchId))
      .for("update")
      .limit(1);
    if (!branch) throw new TRPCError({ code: "BAD_REQUEST", message: "الفرع غير موجود" });
    const [creator] = await tx
      .select({ id: users.id, branchId: users.branchId })
      .from(users)
      .where(eq(users.id, actor.userId))
      .for("update")
      .limit(1);
    if (!creator) throw new TRPCError({ code: "FORBIDDEN", message: "المستخدم غير موجود" });
    if (authorityScope.branchId != null && Number(creator.branchId) !== targetBranchId) {
      throw new TRPCError({ code: "FORBIDDEN", message: "المستخدم غير مرتبط بهذا الفرع" });
    }
    const [customer] = await tx
      .select({ id: customers.id, currentBalance: customers.currentBalance })
      .from(customers)
      .where(eq(customers.id, input.customerId))
      .for("update")
      .limit(1);
    if (!customer) throw new TRPCError({ code: "NOT_FOUND", message: "العميل غير موجود" });

    const note = normNote(input.note);
    const followUpDate = normFollowUpDate(input.followUpDate);

    const res = await tx.insert(customerNotes).values({
      customerId: input.customerId,
      note,
      followUpDate,
      isResolved: false,
      createdBy: actor.userId,
      branchId: targetBranchId,
    });
    const id = extractInsertId(res);

    const isPromiseFollowUp =
      Boolean(followUpDate) &&
      (input.outcome === "PROMISED" ||
        input.kind === "PROMISE" ||
        note.includes("وعد بالدفع") ||
        note.includes("وعد دفع"));
    if (isPromiseFollowUp && followUpDate) {
      const todayYmd = baghdadToday();
      const [oldestInv] = await tx
        .select({
          oldestDate: sql<string | null>`DATE_FORMAT(MIN(DATE(${invoices.invoiceDate})), '%Y-%m-%d')`,
        })
        .from(invoices)
        .where(
          and(
            eq(invoices.customerId, input.customerId),
            sql`${invoices.status} IN ('PENDING', 'PARTIALLY_PAID', 'CONFIRMED')`,
          ),
        );
      const oldestInvoiceDate = oldestInv?.oldestDate || todayYmd;
      const daysOverdue = Math.max(
        0,
        Math.floor(
          (new Date(`${todayYmd}T00:00:00Z`).getTime() -
            new Date(`${oldestInvoiceDate}T00:00:00Z`).getTime()) /
            86_400_000,
        ),
      );
      const unpaidBalance = money(customer.currentBalance ?? 0);
      await tx.insert(arReminders).values({
        customerId: input.customerId,
        branchId: targetBranchId,
        totalUnpaidSnapshot: unpaidBalance.gt(0) ? unpaidBalance.toFixed(2) : "0.00",
        oldestInvoiceDate,
        daysOverdue,
        messageBody: "",
        status: "SKIPPED",
        skipReason: (authorityScope.branchId == null ? `[ALL_BRANCHES] ${note}` : note).slice(0, 255),
        promisedDate: followUpDate,
        createdBy: actor.userId,
      });
    }

    return { id, customerId: input.customerId };
  });
}

export interface ListCustomerNotesInput {
  customerId: number;
  includeResolved?: boolean;
  limit?: number;
}

export interface ListCustomerNotesPageInput extends ListCustomerNotesInput {
  offset?: number;
  q?: string;
  from?: string;
  to?: string;
}

function listCustomerNoteConditions(input: ListCustomerNotesPageInput, scope: CompanyBranchScope) {
  const conds = [eq(customerNotes.customerId, input.customerId)];
  if (scope.branchId != null) conds.push(eq(customerNotes.branchId, scope.branchId));
  if (!input.includeResolved) conds.push(eq(customerNotes.isResolved, false));
  const q = input.q?.trim();
  if (q) conds.push(sql<boolean>`LOCATE(${q}, ${customerNotes.note}) > 0`);
  if (input.from) conds.push(gte(customerNotes.createdAt, baghdadDayRangeUtc(input.from, input.from).start));
  if (input.to) conds.push(lt(customerNotes.createdAt, baghdadDayRangeUtc(input.to, input.to).endExclusive));
  return conds;
}

/** SQL-backed page; filters and total are evaluated before LIMIT/OFFSET. */
export async function listCustomerNotesPage(input: ListCustomerNotesPageInput, scope: CompanyBranchScope) {
  const db = requireDb();
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
  const offset = Math.max(input.offset ?? 0, 0);
  const where = and(...listCustomerNoteConditions(input, scope));
  const [rows, totals] = await Promise.all([
    db
      .select({
        id: customerNotes.id,
        customerId: customerNotes.customerId,
        note: customerNotes.note,
        followUpDate: customerNotes.followUpDate,
        isResolved: customerNotes.isResolved,
        createdBy: customerNotes.createdBy,
        createdByName: users.name,
        branchId: customerNotes.branchId,
        createdAt: customerNotes.createdAt,
        updatedAt: customerNotes.updatedAt,
      })
      .from(customerNotes)
      .leftJoin(users, eq(customerNotes.createdBy, users.id))
      .where(where)
      .orderBy(desc(customerNotes.id))
      .limit(limit)
      .offset(offset),
    db
      .select({ total: count() })
      .from(customerNotes)
      .innerJoin(customers, eq(customerNotes.customerId, customers.id))
      .where(where),
  ]);
  return { rows, total: Number(totals[0]?.total ?? 0) };
}

/** قائمة ملاحظات عميل واحد — أحدث أولاً. */
export async function listCustomerNotes(input: ListCustomerNotesInput, scope: CompanyBranchScope) {
  return (await listCustomerNotesPage(input, scope)).rows;
}

export interface DueTodayCustomerNotesPageInput {
  limit?: number;
  offset?: number;
  q?: string;
}

function dueTodayConditions(scope: CompanyBranchScope, today: string, q?: string) {
  const conds = [eq(customerNotes.isResolved, false), lte(customerNotes.followUpDate, today)];
  if (scope.branchId != null) conds.push(eq(customerNotes.branchId, scope.branchId));
  const query = q?.trim();
  if (query) {
    const pat = `%${escLike(query)}%`;
    const norm = normalizeSearchText(query);
    const suffix = phoneSuffix10(query);
    const qConds = [
      sql<boolean>`LOCATE(${query}, ${customerNotes.note}) > 0`,
      like(customers.name, pat),
      like(customers.phone, pat),
      like(customers.phone2, pat),
      like(customers.phone3, pat),
      like(customers.whatsapp, pat),
      ...(norm ? [like(customers.searchNorm, `%${escLike(norm)}%`)] : []),
      ...(suffix
        ? [
            sql<boolean>`RIGHT(REGEXP_REPLACE(COALESCE(${customers.phone}, ''), '[^0-9]', ''), 10) = ${suffix}`,
            sql<boolean>`RIGHT(REGEXP_REPLACE(COALESCE(${customers.phone2}, ''), '[^0-9]', ''), 10) = ${suffix}`,
            sql<boolean>`RIGHT(REGEXP_REPLACE(COALESCE(${customers.phone3}, ''), '[^0-9]', ''), 10) = ${suffix}`,
            sql<boolean>`RIGHT(REGEXP_REPLACE(COALESCE(${customers.whatsapp}, ''), '[^0-9]', ''), 10) = ${suffix}`,
          ]
        : []),
    ];
    conds.push(or(...qConds)!);
  }
  return conds;
}

function dueTodayRowsSelect() {
  return {
    id: customerNotes.id,
    customerId: customerNotes.customerId,
    customerName: customers.name,
    customerPhone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
    note: customerNotes.note,
    followUpDate: customerNotes.followUpDate,
    branchId: customerNotes.branchId,
    createdBy: customerNotes.createdBy,
  };
}

function normalizeDueTodayRows<T extends { customerName: string | null }>(rows: T[]) {
  return rows.map((row) => ({ ...row, customerName: row.customerName ?? "—" }));
}

/** Paginated CRM reminders contract. Baghdad civil date is the due-date boundary. */
export async function dueTodayCustomerNotesPage(
  input: DueTodayCustomerNotesPageInput,
  scope: CompanyBranchScope,
  now: Date = new Date(),
) {
  const db = requireDb();
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 200);
  const offset = Math.max(input.offset ?? 0, 0);
  const where = and(...dueTodayConditions(scope, baghdadToday(now), input.q));
  const [rows, totals] = await Promise.all([
    db
      .select(dueTodayRowsSelect())
      .from(customerNotes)
      .innerJoin(customers, eq(customerNotes.customerId, customers.id))
      .where(where)
      .orderBy(asc(customerNotes.followUpDate), asc(customerNotes.id))
      .limit(limit)
      .offset(offset),
    db
      .select({ total: count() })
      .from(customerNotes)
      .innerJoin(customers, eq(customerNotes.customerId, customers.id))
      .where(where),
  ]);
  return { rows: normalizeDueTodayRows(rows), total: Number(totals[0]?.total ?? 0) };
}

/**
 * تذكيرات اليوم والمتأخرة — عبر العملاء ضمن نطاق الفرع، أو الشركة كاملة للأدمن/المالك.
 * تُعيد الملاحظات غير المُنجَزة بتاريخ متابعة ≤ اليوم، الأقدم أولاً (الأكثر تأخّراً أولاً).
 */
export async function dueTodayCustomerNotes(scope: CompanyBranchScope, now: Date = new Date()) {
  const db = requireDb();
  const today = baghdadToday(now);

  const rows = await db
    .select(dueTodayRowsSelect())
    .from(customerNotes)
    .innerJoin(customers, eq(customerNotes.customerId, customers.id))
    .where(and(...dueTodayConditions(scope, today)))
    .orderBy(asc(customerNotes.followUpDate), asc(customerNotes.id))
    .limit(200);

  return rows.map((r) => ({ ...r, customerName: r.customerName ?? "—" }));
}

export interface UpdateCustomerNoteInput {
  noteId: number;
  note?: string;
  followUpDate?: string | null;
}

/** تعديل نص/تاريخ متابعة ملاحظة قائمة. */
export async function updateCustomerNote(input: UpdateCustomerNoteInput, actor: Actor) {
  const scope = companyBranchScope(actor);
  return withTx(async (tx) => {
    const conds = [eq(customerNotes.id, input.noteId)];
    if (scope.branchId != null) conds.push(eq(customerNotes.branchId, scope.branchId));
    const existing = (
      await tx.select().from(customerNotes).where(and(...conds)).for("update").limit(1)
    )[0];
    if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "الملاحظة غير موجودة" });

    const patch: Record<string, unknown> = {};
    if (input.note !== undefined) patch.note = normNote(input.note);
    if (input.followUpDate !== undefined) patch.followUpDate = normFollowUpDate(input.followUpDate);

    if (Object.keys(patch).length === 0) return { id: input.noteId, changed: false };

    await tx.update(customerNotes).set(patch).where(and(...conds));
    if (existing.followUpDate) {
      const oldSkipNote = existing.note.slice(0, 255);
      const oldSkipAll = `[ALL_BRANCHES] ${existing.note}`.slice(0, 255);
      const newNote = (patch.note as string | undefined) ?? existing.note;
      const newFollowUp =
        patch.followUpDate !== undefined
          ? (patch.followUpDate as string | null)
          : existing.followUpDate;
      const reminderWhere = and(
        eq(arReminders.customerId, existing.customerId),
        eq(arReminders.branchId, existing.branchId),
        eq(arReminders.status, "SKIPPED"),
        eq(arReminders.promisedDate, existing.followUpDate),
        or(eq(arReminders.skipReason, oldSkipNote), eq(arReminders.skipReason, oldSkipAll)),
      );
      if (newFollowUp == null) {
        await tx.delete(arReminders).where(reminderWhere);
      } else {
        const newNoteTrimmed = newNote.slice(0, 255);
        const newAllTrimmed = `[ALL_BRANCHES] ${newNote}`.slice(0, 255);
        await tx
          .update(arReminders)
          .set({
            promisedDate: newFollowUp,
            skipReason: sql`CASE WHEN ${arReminders.skipReason} LIKE '[ALL_BRANCHES] %' THEN ${newAllTrimmed} ELSE ${newNoteTrimmed} END`,
          })
          .where(reminderWhere);
      }
    }
    return { id: input.noteId, changed: true };
  });
}

/** تبديل حالة الإنجاز (فتح/إغلاق). */
export async function resolveCustomerNote(noteId: number, isResolved: boolean, actor: Actor) {
  const scope = companyBranchScope(actor);
  return withTx(async (tx) => {
    const conds = [eq(customerNotes.id, noteId)];
    if (scope.branchId != null) conds.push(eq(customerNotes.branchId, scope.branchId));
    const existing = (
      await tx.select().from(customerNotes).where(and(...conds)).for("update").limit(1)
    )[0];
    if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "الملاحظة غير موجودة" });

    await tx.update(customerNotes).set({ isResolved }).where(and(...conds));
    if (isResolved && existing.followUpDate) {
      const oldSkipNote = existing.note.slice(0, 255);
      const oldSkipAll = `[ALL_BRANCHES] ${existing.note}`.slice(0, 255);
      await tx
        .update(arReminders)
        .set({ promisedDate: null })
        .where(
          and(
            eq(arReminders.customerId, existing.customerId),
            eq(arReminders.branchId, existing.branchId),
            eq(arReminders.status, "SKIPPED"),
            eq(arReminders.promisedDate, existing.followUpDate),
            or(eq(arReminders.skipReason, oldSkipNote), eq(arReminders.skipReason, oldSkipAll)),
          ),
        );
    }
    return { id: noteId, isResolved };
  });
}

/** حذف نهائي لملاحظة (لا قيمة أرشيفية للاحتفاظ بها — على عكس العملاء/الموردين). */
export async function deleteCustomerNote(noteId: number, actor: Actor) {
  const scope = companyBranchScope(actor);
  return withTx(async (tx) => {
    const conds = [eq(customerNotes.id, noteId)];
    if (scope.branchId != null) conds.push(eq(customerNotes.branchId, scope.branchId));
    const existing = (
      await tx.select().from(customerNotes).where(and(...conds)).for("update").limit(1)
    )[0];
    if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "الملاحظة غير موجودة" });

    if (existing.followUpDate) {
      const oldSkipNote = existing.note.slice(0, 255);
      const oldSkipAll = `[ALL_BRANCHES] ${existing.note}`.slice(0, 255);
      await tx.delete(arReminders).where(
        and(
          eq(arReminders.customerId, existing.customerId),
          eq(arReminders.branchId, existing.branchId),
          eq(arReminders.status, "SKIPPED"),
          eq(arReminders.promisedDate, existing.followUpDate),
          or(eq(arReminders.skipReason, oldSkipNote), eq(arReminders.skipReason, oldSkipAll)),
        ),
      );
    }
    await tx.delete(customerNotes).where(and(...conds));
    return { id: noteId };
  });
}
