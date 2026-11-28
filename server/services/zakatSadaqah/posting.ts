import type Decimal from "decimal.js";
import type { Tx } from "../../db";
import {
  createPostingIntent,
  signedPostingLines,
  type AccountRole,
  type PostingIntent,
  type PostingSourceComponents,
} from "../accounting/postingEngine";
import { postEntry } from "../ledgerService";
import { money, round2 } from "../money";
import { paymentAssetRole, type PostingCashBucket } from "../sale/paymentPosting";
import type { ZakatEquitySourceRole } from "../../../shared/zakatSadaqahTerms";

function positiveComponents(
  debitRole: AccountRole,
  creditRole: AccountRole,
  amount: Decimal,
): PostingSourceComponents {
  const abs = round2(amount.abs());
  return {
    roleDebits: { [debitRole]: abs },
    roleCredits: { [creditRole]: abs },
  };
}

export function sadaqahAccrualSourceComponents(amount: Decimal): PostingSourceComponents {
  return positiveComponents("SADAQAH_EXPENSE", "SADAQAH_PAYABLE", amount);
}

export function sadaqahAccrualIntent(amount: Decimal): PostingIntent {
  const positive = round2(amount.abs());
  const sourceComponents = sadaqahAccrualSourceComponents(positive);
  return createPostingIntent(
    "ADJUST_SADAQAH_ACCRUAL",
    "ADJUST",
    signedPostingLines("SADAQAH_EXPENSE", "SADAQAH_PAYABLE", positive),
    sourceComponents,
  );
}

export function sadaqahReversalSourceComponents(absAmount: Decimal): PostingSourceComponents {
  return positiveComponents("SADAQAH_PAYABLE", "SADAQAH_EXPENSE", absAmount);
}

export function sadaqahReversalIntent(absAmount: Decimal): PostingIntent {
  const positive = round2(absAmount.abs());
  const sourceComponents = sadaqahReversalSourceComponents(positive);
  return createPostingIntent(
    "ADJUST_SADAQAH_ACCRUAL_REVERSAL",
    "ADJUST",
    signedPostingLines("SADAQAH_EXPENSE", "SADAQAH_PAYABLE", positive.neg()),
    sourceComponents,
  );
}

export function sadaqahSettlementSourceComponents(
  paymentMethod: string,
  cashBucket: PostingCashBucket,
  amount: Decimal,
): PostingSourceComponents {
  const assetRole = paymentAssetRole(paymentMethod, cashBucket, "OUT");
  return positiveComponents("SADAQAH_PAYABLE", assetRole, amount);
}

export function sadaqahSettlementIntent(
  paymentMethod: string,
  cashBucket: PostingCashBucket,
  amount: Decimal,
): PostingIntent {
  const positive = round2(amount.abs());
  const assetRole = paymentAssetRole(paymentMethod, cashBucket, "OUT");
  const sourceComponents = sadaqahSettlementSourceComponents(
    paymentMethod,
    cashBucket,
    positive,
  );
  return createPostingIntent(
    "PAYMENT_OUT_SADAQAH_SETTLEMENT",
    "PAYMENT_OUT",
    signedPostingLines("SADAQAH_PAYABLE", assetRole, positive),
    sourceComponents,
  );
}

export function zakatEquityAccrualSourceComponents(
  equitySourceRole: ZakatEquitySourceRole,
  amount: Decimal,
): PostingSourceComponents {
  return positiveComponents(equitySourceRole, "ZAKAT_PAYABLE", amount);
}

export function zakatEquityAccrualIntent(
  equitySourceRole: ZakatEquitySourceRole,
  amount: Decimal,
): PostingIntent {
  const positive = round2(amount.abs());
  const sourceComponents = zakatEquityAccrualSourceComponents(
    equitySourceRole,
    positive,
  );
  return createPostingIntent(
    "ADJUST_ZAKAT_EQUITY_ACCRUAL",
    "ADJUST",
    signedPostingLines(equitySourceRole, "ZAKAT_PAYABLE", positive),
    sourceComponents,
  );
}

export function zakatEquityReversalSourceComponents(
  equitySourceRole: ZakatEquitySourceRole,
  absAmount: Decimal,
): PostingSourceComponents {
  return positiveComponents("ZAKAT_PAYABLE", equitySourceRole, absAmount);
}

export function zakatEquityReversalIntent(
  equitySourceRole: ZakatEquitySourceRole,
  absAmount: Decimal,
): PostingIntent {
  const positive = round2(absAmount.abs());
  const sourceComponents = zakatEquityReversalSourceComponents(
    equitySourceRole,
    positive,
  );
  return createPostingIntent(
    "ADJUST_ZAKAT_EQUITY_REVERSAL",
    "ADJUST",
    signedPostingLines(equitySourceRole, "ZAKAT_PAYABLE", positive.neg()),
    sourceComponents,
  );
}

export function zakatSettlementSourceComponents(
  paymentMethod: string,
  cashBucket: PostingCashBucket,
  amount: Decimal,
): PostingSourceComponents {
  const assetRole = paymentAssetRole(paymentMethod, cashBucket, "OUT");
  return positiveComponents("ZAKAT_PAYABLE", assetRole, amount);
}

export function zakatSettlementIntent(
  paymentMethod: string,
  cashBucket: PostingCashBucket,
  amount: Decimal,
): PostingIntent {
  const positive = round2(amount.abs());
  const assetRole = paymentAssetRole(paymentMethod, cashBucket, "OUT");
  const sourceComponents = zakatSettlementSourceComponents(
    paymentMethod,
    cashBucket,
    positive,
  );
  return createPostingIntent(
    "PAYMENT_OUT_ZAKAT_SETTLEMENT",
    "PAYMENT_OUT",
    signedPostingLines("ZAKAT_PAYABLE", assetRole, positive),
    sourceComponents,
  );
}

export async function postSadaqahAccrualEntryTx(
  tx: Tx,
  input: {
    branchId: number;
    invoiceId: number;
    revision: number;
    amount: Decimal;
    createdBy: number | null;
    entryDate?: Date;
    notes: string;
  },
): Promise<number> {
  const positive = round2(input.amount.abs());
  const sourceComponents = sadaqahAccrualSourceComponents(positive);
  return postEntry(tx, {
    entryType: "ADJUST",
    postingIntent: sadaqahAccrualIntent(positive),
    postingSourceComponents: sourceComponents,
    branchId: input.branchId,
    invoiceId: input.invoiceId,
    revenue: money(0),
    cost: positive,
    profit: positive.neg(),
    amount: positive,
    dedupeKey: `SADAQAH_ACCRUAL:INV:${input.invoiceId}:R${input.revision}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: input.notes,
  });
}

export async function postSadaqahReversalEntryTx(
  tx: Tx,
  input: {
    branchId: number;
    invoiceId: number;
    revision: number;
    absAmount: Decimal;
    createdBy: number | null;
    entryDate?: Date;
    notes: string;
  },
): Promise<number> {
  const positive = round2(input.absAmount.abs());
  const signed = positive.neg();
  const sourceComponents = sadaqahReversalSourceComponents(positive);
  return postEntry(tx, {
    entryType: "ADJUST",
    postingIntent: sadaqahReversalIntent(positive),
    postingSourceComponents: sourceComponents,
    branchId: input.branchId,
    invoiceId: input.invoiceId,
    revenue: money(0),
    cost: signed,
    profit: positive,
    amount: signed,
    dedupeKey: `SADAQAH_REVERSAL:INV:${input.invoiceId}:R${input.revision}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: input.notes,
  });
}

export async function postSadaqahSettlementEntryTx(
  tx: Tx,
  input: {
    branchId: number;
    receiptId: number;
    paymentMethod: string;
    cashBucket: PostingCashBucket;
    amount: Decimal;
    dedupeSuffix: string;
    createdBy: number;
    entryDate?: Date;
    notes: string;
  },
): Promise<number> {
  const positive = round2(input.amount.abs());
  const sourceComponents = sadaqahSettlementSourceComponents(
    input.paymentMethod,
    input.cashBucket,
    positive,
  );
  return postEntry(tx, {
    entryType: "PAYMENT_OUT",
    postingIntent: sadaqahSettlementIntent(
      input.paymentMethod,
      input.cashBucket,
      positive,
    ),
    postingSourceComponents: sourceComponents,
    branchId: input.branchId,
    receiptId: input.receiptId,
    paymentMethod: input.paymentMethod,
    revenue: money(0),
    cost: money(0),
    profit: money(0),
    amount: positive,
    dedupeKey: `SADAQAH_SETTLEMENT:${input.dedupeSuffix}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: input.notes,
  });
}

export async function postZakatEquityAccrualEntryTx(
  tx: Tx,
  input: {
    assessmentId: number;
    equitySourceRole: ZakatEquitySourceRole;
    amount: Decimal;
    createdBy: number;
    entryDate?: Date;
    notes: string;
  },
): Promise<number> {
  const positive = round2(input.amount.abs());
  const sourceComponents = zakatEquityAccrualSourceComponents(
    input.equitySourceRole,
    positive,
  );
  return postEntry(tx, {
    entryType: "ADJUST",
    postingIntent: zakatEquityAccrualIntent(input.equitySourceRole, positive),
    postingSourceComponents: sourceComponents,
    branchId: null,
    revenue: money(0),
    cost: money(0),
    profit: money(0),
    amount: positive,
    dedupeKey: `ZAKAT_ACCRUAL:CERT:${input.assessmentId}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: input.notes,
  });
}

export async function postZakatEquityReversalEntryTx(
  tx: Tx,
  input: {
    assessmentId: number;
    revision: number;
    equitySourceRole: ZakatEquitySourceRole;
    absAmount: Decimal;
    createdBy: number;
    entryDate?: Date;
    notes: string;
  },
): Promise<number> {
  const positive = round2(input.absAmount.abs());
  const sourceComponents = zakatEquityReversalSourceComponents(
    input.equitySourceRole,
    positive,
  );
  return postEntry(tx, {
    entryType: "ADJUST",
    postingIntent: zakatEquityReversalIntent(input.equitySourceRole, positive),
    postingSourceComponents: sourceComponents,
    branchId: null,
    revenue: money(0),
    cost: money(0),
    profit: money(0),
    amount: positive.neg(),
    dedupeKey: `ZAKAT_REVERSAL:CERT:${input.assessmentId}:R${input.revision}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: input.notes,
  });
}

export async function postZakatSettlementEntryTx(
  tx: Tx,
  input: {
    branchId: number;
    receiptId: number;
    paymentMethod: string;
    cashBucket: PostingCashBucket;
    amount: Decimal;
    dedupeSuffix: string;
    createdBy: number;
    entryDate?: Date;
    notes: string;
  },
): Promise<number> {
  const positive = round2(input.amount.abs());
  const sourceComponents = zakatSettlementSourceComponents(
    input.paymentMethod,
    input.cashBucket,
    positive,
  );
  return postEntry(tx, {
    entryType: "PAYMENT_OUT",
    postingIntent: zakatSettlementIntent(
      input.paymentMethod,
      input.cashBucket,
      positive,
    ),
    postingSourceComponents: sourceComponents,
    branchId: input.branchId,
    receiptId: input.receiptId,
    paymentMethod: input.paymentMethod,
    revenue: money(0),
    cost: money(0),
    profit: money(0),
    amount: positive,
    dedupeKey: `ZAKAT_SETTLEMENT:${input.dedupeSuffix}`,
    entryDate: input.entryDate,
    createdBy: input.createdBy,
    notes: input.notes,
  });
}
