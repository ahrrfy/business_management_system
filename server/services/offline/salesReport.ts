// تقرير «المبيعات الأوفلاين» للإدارة — الشريحة ٥ من خطة الأوفلاين.
// عين المالك على التجربة المُقاسة: كل فاتورة التُقطت دون اتصال، بربط الرقم المؤقّت بالرسمي،
// وزمن الترحيل (replay-lag = createdAt − capturedAt)، ووسم «مُزامنة لاحقاً» (رُحِّلت بعد إغلاق
// ورديتها) — وهي معايير نجاح التجربة المقرَّرة (نسبة نجاح المزامنة/الزمن/صفر ازدواج).

import Decimal from "decimal.js";
import { and, desc, eq, gte, lte, notInArray, sql } from "drizzle-orm";
import { VOIDED_INVOICE_STATUSES } from "@shared/predicates";
import { invoices, shifts } from "../../../drizzle/schema";
import { TRPCError } from "@trpc/server";
import { getDb } from "../../db";
import { money, toDbMoney } from "../money";

export interface OfflineSalesReportRow {
  invoiceId: number;
  invoiceNumber: string;
  offlineReceiptNumber: string | null;
  branchId: number;
  shiftId: number | null;
  total: string;
  capturedAt: string | null;
  syncedAt: string;
  /** دقائق بين الالتقاط على الجهاز والترحيل للخادم. */
  replayLagMinutes: number | null;
  /** رُحِّلت بعد إغلاق ورديتها (قسم «مُزامنة لاحقاً» في Z). */
  lateSynced: boolean;
  status: string;
}

export interface OfflineSalesReport {
  rows: OfflineSalesReportRow[];
  truncated: boolean;
  totalCount: number;
  totals: {
    count: number;
    total: string;
    avgLagMinutes: number | null;
    maxLagMinutes: number | null;
    lateSyncedCount: number;
  };
}

export async function buildOfflineSalesReport(filter: {
  from?: string;
  to?: string;
  branchId?: number;
}): Promise<OfflineSalesReport> {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });

  const conds = [
    eq(invoices.originatedOffline, true),
    notInArray(invoices.status, [...VOIDED_INVOICE_STATUSES]),
  ];
  // نطاق التاريخ على لحظة الترحيل (createdAt) — يوم UTC كامل الحدود (إطار businessDay).
  if (filter.from) conds.push(gte(invoices.createdAt, new Date(`${filter.from}T00:00:00Z`)));
  if (filter.to) conds.push(lte(invoices.createdAt, new Date(`${filter.to}T23:59:59.999Z`)));
  if (filter.branchId) conds.push(eq(invoices.branchId, filter.branchId));

  const raw = await db
    .select({
      invoiceId: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      offlineReceiptNumber: invoices.offlineReceiptNumber,
      branchId: invoices.branchId,
      shiftId: invoices.shiftId,
      total: invoices.total,
      returnedTotal: invoices.returnedTotal,
      capturedAt: invoices.capturedAt,
      createdAt: invoices.createdAt,
      status: invoices.status,
      shiftClosedAt: shifts.closedAt,
    })
    .from(invoices)
    .leftJoin(shifts, eq(invoices.shiftId, shifts.id))
    .where(and(...conds))
    .orderBy(desc(invoices.id))
    .limit(500);

  const rows: OfflineSalesReportRow[] = raw.map((r) => {
    const captured = r.capturedAt ? new Date(r.capturedAt) : null;
    const synced = new Date(r.createdAt);
    const lagMinutes = captured
      ? Math.max(0, Math.round((synced.getTime() - captured.getTime()) / 60_000))
      : null;
    const lateSynced = !!(r.shiftClosedAt && synced.getTime() > new Date(r.shiftClosedAt).getTime());
    const netTotal =
      r.status === "RETURNED"
        ? money(0)
        : Decimal.max(0, money(r.total).minus(money(r.returnedTotal ?? 0)));
    return {
      invoiceId: Number(r.invoiceId),
      invoiceNumber: r.invoiceNumber,
      offlineReceiptNumber: r.offlineReceiptNumber,
      branchId: Number(r.branchId),
      shiftId: r.shiftId == null ? null : Number(r.shiftId),
      total: toDbMoney(netTotal),
      capturedAt: captured ? captured.toISOString() : null,
      syncedAt: synced.toISOString(),
      replayLagMinutes: lagMinutes,
      lateSynced,
      status: String(r.status),
    };
  });

  const [agg] = await db
    .select({
      count: sql<number>`count(*)`,
      total: sql<string>`coalesce(sum(case when ${invoices.status} = 'RETURNED' then 0 else greatest(0, ${invoices.total} - coalesce(${invoices.returnedTotal}, 0)) end), 0)`,
      avgLagMinutes: sql<number | null>`ROUND(AVG(CASE WHEN ${invoices.capturedAt} IS NOT NULL THEN GREATEST(0, TIMESTAMPDIFF(SECOND, ${invoices.capturedAt}, ${invoices.createdAt}) / 60.0) END))`,
      maxLagMinutes: sql<number | null>`ROUND(MAX(CASE WHEN ${invoices.capturedAt} IS NOT NULL THEN GREATEST(0, TIMESTAMPDIFF(SECOND, ${invoices.capturedAt}, ${invoices.createdAt}) / 60.0) END))`,
      lateSyncedCount: sql<number>`SUM(CASE WHEN ${shifts.closedAt} IS NOT NULL AND ${invoices.createdAt} > ${shifts.closedAt} THEN 1 ELSE 0 END)`,
    })
    .from(invoices)
    .leftJoin(shifts, eq(invoices.shiftId, shifts.id))
    .where(and(...conds));

  const totalCount = Number(agg?.count ?? 0);
  const lags = rows.map((r) => r.replayLagMinutes).filter((v): v is number => v != null);
  const avgLagMinutes =
    agg?.avgLagMinutes != null
      ? Number(agg.avgLagMinutes)
      : lags.length
        ? Math.round(lags.reduce((s, v) => s + v, 0) / lags.length)
        : null;
  const maxLagMinutes =
    agg?.maxLagMinutes != null
      ? Number(agg.maxLagMinutes)
      : lags.length
        ? Math.max(...lags)
        : null;
  const lateSyncedCount =
    agg?.lateSyncedCount != null
      ? Number(agg.lateSyncedCount)
      : rows.filter((r) => r.lateSynced).length;

  return {
    rows,
    truncated: totalCount > rows.length,
    totalCount,
    totals: {
      count: totalCount,
      total: String(agg?.total ?? "0"),
      avgLagMinutes,
      maxLagMinutes,
      lateSyncedCount,
    },
  };
}
