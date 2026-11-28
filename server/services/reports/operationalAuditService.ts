import { desc, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import {
  branches,
  importBatches,
  invoices,
  salesExchangeCommands,
} from "../../../drizzle/schema";
import { getDb } from "../../db";

export interface ImportBatchAuditRow {
  id: number;
  batchName: string;
  importType: string;
  fileName: string | null;
  totalRows: number;
  successfulRows: number;
  failedRows: number;
  status: string;
  createdAt: Date;
}

export interface SalesExchangeCommandAuditRow {
  id: number;
  commandKey: string;
  branchId: number;
  branchName: string | null;
  originalInvoiceId: number;
  originalInvoiceNumber: string | null;
  replacementInvoiceId: number;
  replacementInvoiceNumber: string | null;
  originalTotal: string;
  replacementTotal: string;
  deltaAmount: string;
  settlementKind: string;
  executedAt: Date;
}

export async function getOperationalAuditLogs(branchId?: number | null): Promise<{
  importBatches: ImportBatchAuditRow[];
  exchangeCommands: SalesExchangeCommandAuditRow[];
}> {
  const db = getDb();
  if (!db) {
    return { importBatches: [], exchangeCommands: [] };
  }

  const origInv = alias(invoices, "origInvAudit");
  const replInv = alias(invoices, "replInvAudit");

  const [batchRows, exchangeRows] = await Promise.all([
    db
      .select({
        id: importBatches.id,
        batchName: importBatches.batchName,
        importType: importBatches.importType,
        fileName: importBatches.fileName,
        totalRows: importBatches.totalRows,
        successfulRows: importBatches.successfulRows,
        failedRows: importBatches.failedRows,
        status: importBatches.status,
        createdAt: importBatches.createdAt,
      })
      .from(importBatches)
      .orderBy(desc(importBatches.id))
      .limit(20),
    db
      .select({
        id: salesExchangeCommands.id,
        commandKey: salesExchangeCommands.commandKey,
        branchId: salesExchangeCommands.branchId,
        branchName: branches.name,
        originalInvoiceId: salesExchangeCommands.originalInvoiceId,
        originalInvoiceNumber: origInv.invoiceNumber,
        replacementInvoiceId: salesExchangeCommands.replacementInvoiceId,
        replacementInvoiceNumber: replInv.invoiceNumber,
        originalTotal: salesExchangeCommands.originalTotal,
        replacementTotal: salesExchangeCommands.replacementTotal,
        deltaAmount: salesExchangeCommands.deltaAmount,
        settlementKind: salesExchangeCommands.settlementKind,
        executedAt: salesExchangeCommands.executedAt,
      })
      .from(salesExchangeCommands)
      .leftJoin(branches, eq(salesExchangeCommands.branchId, branches.id))
      .leftJoin(origInv, eq(salesExchangeCommands.originalInvoiceId, origInv.id))
      .leftJoin(replInv, eq(salesExchangeCommands.replacementInvoiceId, replInv.id))
      .where(branchId != null ? eq(salesExchangeCommands.branchId, branchId) : undefined)
      .orderBy(desc(salesExchangeCommands.id))
      .limit(20),
  ]);

  return {
    importBatches: batchRows.map((r) => ({
      id: Number(r.id),
      batchName: r.batchName,
      importType: String(r.importType),
      fileName: r.fileName ?? null,
      totalRows: Number(r.totalRows ?? 0),
      successfulRows: Number(r.successfulRows ?? 0),
      failedRows: Number(r.failedRows ?? 0),
      status: String(r.status),
      createdAt: r.createdAt,
    })),
    exchangeCommands: exchangeRows.map((r) => ({
      id: Number(r.id),
      commandKey: r.commandKey,
      branchId: Number(r.branchId),
      branchName: r.branchName ?? null,
      originalInvoiceId: Number(r.originalInvoiceId),
      originalInvoiceNumber: r.originalInvoiceNumber ?? null,
      replacementInvoiceId: Number(r.replacementInvoiceId),
      replacementInvoiceNumber: r.replacementInvoiceNumber ?? null,
      originalTotal: String(r.originalTotal),
      replacementTotal: String(r.replacementTotal),
      deltaAmount: String(r.deltaAmount),
      settlementKind: String(r.settlementKind),
      executedAt: r.executedAt,
    })),
  };
}
