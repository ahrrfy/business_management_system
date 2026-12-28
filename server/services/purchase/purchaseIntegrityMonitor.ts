import { runtimeWorkDrain } from "../../lib/workDrain";
import { asc, eq } from "drizzle-orm";
import cron, { type ScheduledTask } from "node-cron";
import { branches } from "../../../drizzle/schema";
import { logger } from "../../logger";
import { getDb } from "../../db";
import {
  getPurchaseIntegrityReport,
  type PurchaseIntegrityCode,
  type PurchaseIntegritySeverity,
} from "../purchaseIntegrityService";
import {
  openSystemPurchaseIntegrityCase,
  recordClearedSystemIntegrityEvidenceForBranch,
} from "./integrityCases";

const MONITOR_CODE_LABELS: Partial<Record<PurchaseIntegrityCode, string>> = {
  CASH_RECEIVED_PAYMENT_COVERAGE_GAP: "نقص تغطية شراء نقدي مستلم",
  PAID_AMOUNT_GL_DRIFT: "انحراف المدفوع المسجل عن الدفتر",
  NEGATIVE_PO_LEDGER_BALANCE: "رصيد دفتري سالب لأمر الشراء",
  PO_PAYMENT_OVER_ALLOCATION: "تخصيص دفع يتجاوز الاعتراف الدفتري",
  HISTORICAL_CREDIT_REVIEW_CANDIDATE: "أمر آجل قديم مرشح للمراجعة",
  STALE_PENDING_PO_PAYMENT: "طلب دفع معلق تجاوز المهلة",
  STALE_REJECTED_PO_PAYMENT: "طلب دفع مرفوض قديم بلا إغلاق",
  INVALID_PENDING_PO_PAYMENT: "طلب دفع معلق أخفق في أدلة المصدر",
  UNAPPROVED_PAYMENT_OUT_LEDGER_ENTRY: "قيد صرف بلا سند معتمد مطابق",
  LEDGER_BRANCH_OR_SUPPLIER_MISMATCH: "قيد بفرع أو مورد لا يطابق المستند",
  IDEMPOTENCY_CONFLICTING_PO_PAY_REFERENCE: "مرجع دفع متعارض بين محاولتين",
  DUPLICATE_PAYMENT_LEDGER_MATERIALIZATION: "سند صرف واحد بقيدين",
  IDEMPOTENCY_RECEIPT_REF_REUSED: "سند مرتبط بأكثر من مفتاح تنفيذ",
};

const DEFAULT_CRON = "40 1 * * *";
const PAGE_SIZE = 200;
const DEFAULT_MAX_ORDERS_PER_BRANCH = 50_000;

export interface PurchaseIntegrityMonitorSummary {
  generatedAt: string;
  branchCount: number;
  scannedOrderCount: number;
  findingCount: number;
  severityCounts: Record<PurchaseIntegritySeverity, number>;
  codeCounts: Partial<Record<PurchaseIntegrityCode, number>>;
  truncatedBranchIds: number[];
}

let task: ScheduledTask | null = null;
let running = false;

function maxOrdersPerBranch(): number {
  const raw = Number(process.env.PURCHASE_INTEGRITY_MONITOR_MAX_ORDERS);
  return Number.isSafeInteger(raw) && raw >= PAGE_SIZE
    ? raw
    : DEFAULT_MAX_ORDERS_PER_BRANCH;
}

/**
 * دورة مراقبة واحدة، قراءة فقط. تُصدّر للاختبار والتشغيل التشخيصي، ولا تخزن نتيجةً
 * في جداول الأعمال ولا تنشئ سنداً أو قيداً.
 */
export async function runPurchaseIntegrityMonitorOnce(
  options: { persistSystemCases?: boolean } = {},
): Promise<PurchaseIntegrityMonitorSummary> {
  const db = getDb();
  if (!db) throw new Error("قاعدة البيانات غير متاحة لمراقب سلامة المشتريات");

  const branchRows = await db
    .select({ id: branches.id })
    .from(branches)
    .where(eq(branches.isActive, true))
    .orderBy(asc(branches.id));
  const severityCounts: Record<PurchaseIntegritySeverity, number> = {
    CRITICAL: 0,
    HIGH: 0,
    MEDIUM: 0,
    INFO: 0,
  };
  const codeCounts: Partial<Record<PurchaseIntegrityCode, number>> = {};
  const truncatedBranchIds: number[] = [];
  let scannedOrderCount = 0;
  let findingCount = 0;
  const branchLimit = maxOrdersPerBranch();

  for (const row of branchRows) {
    const branchId = Number(row.id);
    const branchActiveFindingIds = new Set<string>();
    let offset = 0;
    let branchTruncated = false;
    while (offset < branchLimit) {
      const report = await getPurchaseIntegrityReport({
        branchId,
        limit: PAGE_SIZE,
        offset,
      });
      scannedOrderCount += report.page.scannedOrderCount;
      findingCount += report.summary.findingCount;
      for (const severity of ["CRITICAL", "HIGH", "MEDIUM", "INFO"] as const) {
        severityCounts[severity] += report.summary.severityCounts[severity];
      }
      for (const [code, count] of Object.entries(report.summary.codeCounts)) {
        const typedCode = code as PurchaseIntegrityCode;
        codeCounts[typedCode] = (codeCounts[typedCode] ?? 0) + Number(count);
      }
      for (const finding of report.findings) {
        branchActiveFindingIds.add(finding.id);
      }
      if (options.persistSystemCases) {
        for (const finding of report.findings) {
          if (finding.severity !== "CRITICAL" && finding.severity !== "HIGH") continue;
          const arLabel = MONITOR_CODE_LABELS[finding.code] ?? finding.code;
          try {
            await openSystemPurchaseIntegrityCase({
              caseKey: `SYS:${branchId}:${finding.id}`.slice(0, 180),
              branchId,
              supplierId: finding.supplierId > 0 ? finding.supplierId : null,
              purchaseOrderId: finding.purchaseOrderId > 0 ? finding.purchaseOrderId : null,
              severity: finding.severity,
              title: `${arLabel} — أمر الشراء ${finding.poNumber}`.slice(0, 255),
              description: finding.summaryAr.slice(0, 1000),
              evidence: finding.evidence,
              reason: "اكتشاف آلي من المراقب اليومي لسلامة المشتريات",
            });
          } catch (err) {
            logger.warn({ err, findingId: finding.id }, "[purchase-integrity] failed to persist system case");
          }
        }
      }
      if (!report.page.hasMore) break;
      offset = report.page.nextOffset ?? offset + report.page.scannedOrderCount;
    }
    if (offset >= branchLimit) {
      branchTruncated = true;
      truncatedBranchIds.push(branchId);
    }
    if (options.persistSystemCases && !branchTruncated) {
      try {
        await recordClearedSystemIntegrityEvidenceForBranch(
          branchId,
          branchActiveFindingIds,
        );
      } catch (err) {
        logger.warn({ err, branchId }, "[purchase-integrity] failed to annotate cleared system cases");
      }
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    branchCount: branchRows.length,
    scannedOrderCount,
    findingCount,
    severityCounts,
    codeCounts,
    truncatedBranchIds,
  };
}

export function startPurchaseIntegrityMonitor(): void {
  if (process.env.NODE_ENV === "test") return;
  stopPurchaseIntegrityMonitor();
  const cronExpression =
    process.env.PURCHASE_INTEGRITY_MONITOR_CRON || DEFAULT_CRON;
  if (!cron.validate(cronExpression)) {
    logger.error(
      { cronExpression },
      "[purchase-integrity] cron expression is invalid; monitor disabled",
    );
    return;
  }
  task = cron.schedule(
    cronExpression,
    async () => {
      if (running || !runtimeWorkDrain.isAccepting) return;
      running = true;
      try {
        const summary = await runtimeWorkDrain.run(() => runPurchaseIntegrityMonitorOnce({ persistSystemCases: true }));
        const hasMaterialFinding =
          summary.severityCounts.CRITICAL > 0 ||
          summary.severityCounts.HIGH > 0;
        const write = hasMaterialFinding
          ? logger.warn.bind(logger)
          : logger.info.bind(logger);
        write(summary, "[purchase-integrity] daily read-only scan completed");
      } catch (error) {
        logger.error({ err: error }, "[purchase-integrity] daily scan failed");
      } finally {
        running = false;
      }
    },
    { timezone: "UTC" },
  );
  logger.info(
    { cronExpression },
    "[purchase-integrity] daily read-only monitor started",
  );
}

export function stopPurchaseIntegrityMonitor(): void {
  task?.stop();
  task = null;
}
