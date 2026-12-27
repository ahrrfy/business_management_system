import { and, desc, eq, isNotNull, lt, lte, ne, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { employeeDocuments, employees } from "../../drizzle/schema";
import { getDb, type DB, type Tx } from "../db";
import { withTx, type Actor, type MaybeScopedActor } from "./tx";
import { baghdadToday } from "./businessDay";
import { lockHrEmployeeTx, resolveHrActorTx } from "./hr/resourceScope";

function requireDb() {
  const db = getDb();
  if (!db) throw new Error("DATABASE_URL not set");
  return db;
}

export type DocumentType =
  | "PASSPORT"
  | "RESIDENCY_VISA"
  | "WORK_PERMIT"
  | "NATIONAL_ID"
  | "HEALTH_CERTIFICATE"
  | "EDUCATION_CERTIFICATE"
  | "CONTRACT_SCAN"
  | "OTHER";

export type DocumentStatus = "ACTIVE" | "EXPIRED" | "EXPIRING_SOON";

export interface AddDocumentInput {
  employeeId: number;
  documentType: DocumentType;
  title: string;
  documentNumber?: string | null;
  issueDate?: string | null;
  expiryDate?: string | null;
  fileUrl?: string | null;
  fileSize?: number | null;
  mimeType?: string | null;
  notes?: string | null;
  alertDaysBefore?: number;
}

export interface UpdateDocumentInput {
  id: number;
  documentType?: DocumentType;
  title?: string;
  documentNumber?: string | null;
  issueDate?: string | null;
  expiryDate?: string | null;
  fileUrl?: string | null;
  fileSize?: number | null;
  mimeType?: string | null;
  notes?: string | null;
  alertDaysBefore?: number;
}

/** احتساب حالة المستند تلقائياً من تاريخ انتهائه وتاريخ اليوم في بغداد. */
export function computeDocumentStatus(
  expiryDate: string | null | undefined,
  alertDaysBefore: number = 30,
  todayStr: string = baghdadToday(),
): DocumentStatus {
  if (!expiryDate) return "ACTIVE";
  if (expiryDate < todayStr) return "EXPIRED";

  const today = new Date(todayStr);
  const exp = new Date(expiryDate);
  const diffDays = Math.ceil((exp.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));

  if (diffDays <= alertDaysBefore) return "EXPIRING_SOON";
  return "ACTIVE";
}

/** مزامنة انتهاء صلاحية المستندات التي تجاوزت تاريخ اليوم بتحديث حالتها إلى EXPIRED. */
export async function syncDocumentExpiry(
  tx?: Tx,
  todayStr: string = baghdadToday(),
): Promise<{ updatedCount: number }> {
  const execute = async (runner: Tx | DB) => {
    const res = await runner
      .update(employeeDocuments)
      .set({ status: "EXPIRED" })
      .where(
        and(
          isNotNull(employeeDocuments.expiryDate),
          lt(employeeDocuments.expiryDate, todayStr),
          ne(employeeDocuments.status, "EXPIRED"),
        ),
      );
    const affected = Number(
      (res as unknown as [{ affectedRows?: number }])[0]?.affectedRows ??
        (res as unknown as { affectedRows?: number })?.affectedRows ??
        0,
    );
    return { updatedCount: affected };
  };

  if (tx) {
    return execute(tx);
  }
  return withTx(async (t) => execute(t));
}

/** استعلام مستندات موظف محدد مع دعم عزل الفروع. */
export async function listEmployeeDocuments(
  employeeId: number,
  scopedBranchId?: number | null,
) {
  const db = requireDb();
  const conds = [eq(employeeDocuments.employeeId, employeeId)];
  if (scopedBranchId != null) {
    conds.push(eq(employees.branchId, scopedBranchId));
  }

  const rows = await db
    .select({
      id: employeeDocuments.id,
      employeeId: employeeDocuments.employeeId,
      documentType: employeeDocuments.documentType,
      title: employeeDocuments.title,
      documentNumber: employeeDocuments.documentNumber,
      issueDate: employeeDocuments.issueDate,
      expiryDate: employeeDocuments.expiryDate,
      fileUrl: employeeDocuments.fileUrl,
      fileSize: employeeDocuments.fileSize,
      mimeType: employeeDocuments.mimeType,
      notes: employeeDocuments.notes,
      status: employeeDocuments.status,
      alertDaysBefore: employeeDocuments.alertDaysBefore,
      createdById: employeeDocuments.createdById,
      createdAt: employeeDocuments.createdAt,
      updatedAt: employeeDocuments.updatedAt,
    })
    .from(employeeDocuments)
    .innerJoin(employees, eq(employeeDocuments.employeeId, employees.id))
    .where(and(...conds))
    .orderBy(desc(employeeDocuments.createdAt));

  const today = baghdadToday();
  return rows.map((r) => {
    const calculatedStatus = computeDocumentStatus(r.expiryDate, r.alertDaysBefore, today);
    return {
      ...r,
      status: calculatedStatus === "EXPIRED" ? ("EXPIRED" as const) : r.status,
      calculatedStatus,
    };
  });
}

/** استعلام مستند بالمعرّف مع دعم عزل الفروع. */
export async function getDocumentById(
  id: number,
  scopedBranchId?: number | null,
) {
  const db = requireDb();
  const conds = [eq(employeeDocuments.id, id)];
  if (scopedBranchId != null) {
    conds.push(eq(employees.branchId, scopedBranchId));
  }

  const [row] = await db
    .select({
      id: employeeDocuments.id,
      employeeId: employeeDocuments.employeeId,
      documentType: employeeDocuments.documentType,
      title: employeeDocuments.title,
      documentNumber: employeeDocuments.documentNumber,
      issueDate: employeeDocuments.issueDate,
      expiryDate: employeeDocuments.expiryDate,
      fileUrl: employeeDocuments.fileUrl,
      fileSize: employeeDocuments.fileSize,
      mimeType: employeeDocuments.mimeType,
      notes: employeeDocuments.notes,
      status: employeeDocuments.status,
      alertDaysBefore: employeeDocuments.alertDaysBefore,
      createdById: employeeDocuments.createdById,
      createdAt: employeeDocuments.createdAt,
      updatedAt: employeeDocuments.updatedAt,
    })
    .from(employeeDocuments)
    .innerJoin(employees, eq(employeeDocuments.employeeId, employees.id))
    .where(and(...conds))
    .limit(1);

  if (!row) return null;
  const today = baghdadToday();
  const calculatedStatus = computeDocumentStatus(row.expiryDate, row.alertDaysBefore, today);
  return {
    ...row,
    status: calculatedStatus === "EXPIRED" ? ("EXPIRED" as const) : row.status,
    calculatedStatus,
  };
}

/** إضافة مستند جديد لموظف. */
export async function addEmployeeDocument(actor: MaybeScopedActor, input: AddDocumentInput) {
  return withTx(async (tx) => {
    const currentActor = await resolveHrActorTx(tx, actor, "hrEnterprise.documents.add");
    await lockHrEmployeeTx(tx, currentActor, input.employeeId);

    const today = baghdadToday();
    await syncDocumentExpiry(tx, today);
    const alertDays = input.alertDaysBefore ?? 30;
    const status = computeDocumentStatus(input.expiryDate, alertDays, today);

    const [res] = await tx.insert(employeeDocuments).values({
      employeeId: input.employeeId,
      documentType: input.documentType,
      title: input.title.trim(),
      documentNumber: input.documentNumber?.trim() || null,
      issueDate: input.issueDate || null,
      expiryDate: input.expiryDate || null,
      fileUrl: input.fileUrl || null,
      fileSize: input.fileSize || null,
      mimeType: input.mimeType || null,
      notes: input.notes?.trim() || null,
      status,
      alertDaysBefore: alertDays,
      createdById: actor.userId,
    });

    return { id: res.insertId, status };
  });
}

/** تعديل مستند موظف. */
export async function updateEmployeeDocument(actor: MaybeScopedActor, input: UpdateDocumentInput) {
  return withTx(async (tx) => {
    const currentActor = await resolveHrActorTx(tx, actor, "hrEnterprise.documents.update");
    const [doc] = await tx
      .select()
      .from(employeeDocuments)
      .where(eq(employeeDocuments.id, input.id))
      .for("update")
      .limit(1);

    if (!doc) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تعديل المستند",
          why: "المستند المطلوب غير موجود في سجلات الموظف",
          doThis: "تحقّق من رقم المستند وأعد المحاولة من القائمة",
        }),
      });
    }

    await lockHrEmployeeTx(tx, currentActor, doc.employeeId);
    const today = baghdadToday();
    await syncDocumentExpiry(tx, today);
    const expiry = input.expiryDate !== undefined ? input.expiryDate : doc.expiryDate;
    const alertDays = input.alertDaysBefore !== undefined ? input.alertDaysBefore : doc.alertDaysBefore;
    const status = computeDocumentStatus(expiry, alertDays, today);

    await tx
      .update(employeeDocuments)
      .set({
        ...(input.documentType ? { documentType: input.documentType } : {}),
        ...(input.title ? { title: input.title.trim() } : {}),
        ...(input.documentNumber !== undefined ? { documentNumber: input.documentNumber?.trim() || null } : {}),
        ...(input.issueDate !== undefined ? { issueDate: input.issueDate || null } : {}),
        ...(input.expiryDate !== undefined ? { expiryDate: input.expiryDate || null } : {}),
        ...(input.fileUrl !== undefined ? { fileUrl: input.fileUrl } : {}),
        ...(input.fileSize !== undefined ? { fileSize: input.fileSize } : {}),
        ...(input.mimeType !== undefined ? { mimeType: input.mimeType } : {}),
        ...(input.notes !== undefined ? { notes: input.notes?.trim() || null } : {}),
        ...(input.alertDaysBefore !== undefined ? { alertDaysBefore: input.alertDaysBefore } : {}),
        status,
      })
      .where(eq(employeeDocuments.id, input.id));

    return { id: input.id, status };
  });
}

/** حذف مستند. */
export async function deleteEmployeeDocument(actor: MaybeScopedActor, id: number) {
  return withTx(async (tx) => {
    const currentActor = await resolveHrActorTx(tx, actor, "hrEnterprise.documents.delete");
    const [doc] = await tx
      .select({ id: employeeDocuments.id, employeeId: employeeDocuments.employeeId })
      .from(employeeDocuments)
      .where(eq(employeeDocuments.id, id))
      .for("update")
      .limit(1);

    if (!doc) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر حذف المستند",
          why: "المستند المطلوب غير موجود أو حُذف مسبقاً",
          doThis: "حدّث قائمة المستندات للتحقق من الحالة الحالية",
        }),
      });
    }

    await lockHrEmployeeTx(tx, currentActor, doc.employeeId);
    await tx.delete(employeeDocuments).where(eq(employeeDocuments.id, id));
    return { success: true };
  });
}

/** تنبيهات انتهاء المستندات والإقامات خلال فترة محددة (للوحة تحكم HR) مع دعم عزل الفروع. */
export async function getExpiringDocumentsAlerts(
  withinDays: number = 30,
  scopedBranchId?: number | null,
) {
  const db = requireDb();
  const todayStr = baghdadToday();
  const targetDate = new Date(`${todayStr}T00:00:00Z`);
  targetDate.setUTCDate(targetDate.getUTCDate() + withinDays);
  const targetDateStr = targetDate.toISOString().slice(0, 10);

  const conds = [
    eq(employees.isActive, true),
    sql`${employeeDocuments.expiryDate} IS NOT NULL`,
    lte(employeeDocuments.expiryDate, targetDateStr),
  ];
  if (scopedBranchId != null) {
    conds.push(eq(employees.branchId, scopedBranchId));
  }

  const docs = await db
    .select({
      id: employeeDocuments.id,
      employeeId: employeeDocuments.employeeId,
      branchId: employees.branchId,
      employeeName: sql<string>`CONCAT(${employees.firstName}, ' ', ${employees.lastName})`,
      documentType: employeeDocuments.documentType,
      title: employeeDocuments.title,
      documentNumber: employeeDocuments.documentNumber,
      expiryDate: employeeDocuments.expiryDate,
      alertDaysBefore: employeeDocuments.alertDaysBefore,
      status: employeeDocuments.status,
    })
    .from(employeeDocuments)
    .innerJoin(employees, eq(employeeDocuments.employeeId, employees.id))
    .where(and(...conds))
    .orderBy(employeeDocuments.expiryDate);

  return docs.map((d) => {
    const isExpired = d.expiryDate! < todayStr;
    const diffDays = Math.ceil(
      (new Date(d.expiryDate!).getTime() - new Date(todayStr).getTime()) / (1000 * 60 * 60 * 24),
    );
    return {
      ...d,
      isExpired,
      daysRemaining: diffDays,
      urgency: isExpired ? "CRITICAL" : diffDays <= 7 ? "HIGH" : diffDays <= 15 ? "MEDIUM" : "LOW",
    };
  });
}
