import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import {
  consignmentCustomerCreditDedupeFilter,
  courierDeliveredNetConsignmentsSubquerySql,
  dedupeKeySecondSegmentIdSql,
  settledConsignmentsByDedupeKeySubquerySql,
  settledOnlineCodInvoicesSubquerySql,
} from "../../delivery/consignmentCreditKeys";

const dialect = new MySqlDialect();
const ROOT = path.resolve(import.meta.dirname, "../../../..");
const readRepo = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

function mysqlSubstringIndex(str: string, delim: string, count: number): string {
  const parts = str.split(delim);
  if (count >= 0) return parts.slice(0, count).join(delim);
  return parts.slice(count).join(delim);
}

function mysqlLikeCi(value: string, pattern: string, escapeChar?: string): boolean {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (escapeChar && ch === escapeChar && i + 1 < pattern.length) {
      i++;
      re += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } else if (ch === "%") {
      re += ".*";
    } else if (ch === "_") {
      re += ".";
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re, "i").test(value);
}

const CANONICAL_UINT = /^(0|[1-9][0-9]{0,17})$/;

/** Reference implementation of the original dfDupRow 8-branch NOT EXISTS predicate. */
function legacyDfDupMatches(
  dedupeKey: string,
  cnId: number,
  invoiceId: number | null,
): boolean {
  const k = dedupeKey;
  return (
    k.toLowerCase() === `payment_in:courier_delivery:${cnId}` ||
    mysqlLikeCi(k, `PAYMENT_IN:COURIER_DELIVERY:${cnId}:R%`) ||
    mysqlLikeCi(k, `PAYMENT_IN:COURIER_DELIVERY_SUPP:${cnId}:%`) ||
    mysqlLikeCi(k, `PAYMENT_IN:REMIT:${cnId}:%`) ||
    k.toLowerCase() === `payment_in:writeoff:cn:${cnId}` ||
    k.toLowerCase() === `payment_in:delivery_reconcile:${cnId}` ||
    mysqlLikeCi(k, `PAYMENT_IN:DELIVERY_RECONCILE:${cnId}:%`) ||
    (invoiceId !== null && k.toLowerCase() === `online_cod_pay:${invoiceId}`)
  );
}

/** Exact mirror of the indexed derived-table SQL extraction logic in consignmentCreditKeys.ts. */
function indexedDfDupMatches(
  dedupeKey: string,
  cnId: number,
  invoiceId: number | null,
): boolean {
  const matchedCnKeys: string[] = [];

  if (mysqlLikeCi(dedupeKey, "PAYMENT!_IN:COURIER!_DELIVERY:%", "!")) {
    const s3 = mysqlSubstringIndex(dedupeKey, ":", 3);
    const seg4 = mysqlSubstringIndex(mysqlSubstringIndex(dedupeKey, ":", 4), ":", -1);
    if (dedupeKey === s3 || (dedupeKey !== s3 && mysqlLikeCi(seg4, "R%"))) {
      matchedCnKeys.push(mysqlSubstringIndex(s3, ":", -1));
    }
  }
  if (mysqlLikeCi(dedupeKey, "PAYMENT!_IN:COURIER!_DELIVERY!_SUPP:%", "!")) {
    const s3 = mysqlSubstringIndex(dedupeKey, ":", 3);
    if (dedupeKey !== s3) {
      matchedCnKeys.push(mysqlSubstringIndex(s3, ":", -1));
    }
  }
  if (mysqlLikeCi(dedupeKey, "PAYMENT!_IN:REMIT:%", "!")) {
    const s3 = mysqlSubstringIndex(dedupeKey, ":", 3);
    if (dedupeKey !== s3) {
      matchedCnKeys.push(mysqlSubstringIndex(s3, ":", -1));
    }
  }
  if (mysqlLikeCi(dedupeKey, "PAYMENT!_IN:WRITEOFF:CN:%", "!")) {
    const s4 = mysqlSubstringIndex(dedupeKey, ":", 4);
    if (dedupeKey === s4) {
      matchedCnKeys.push(mysqlSubstringIndex(s4, ":", -1));
    }
  }
  if (mysqlLikeCi(dedupeKey, "PAYMENT!_IN:DELIVERY!_RECONCILE:%", "!")) {
    const s3 = mysqlSubstringIndex(dedupeKey, ":", 3);
    matchedCnKeys.push(mysqlSubstringIndex(s3, ":", -1));
  }

  const cnMatched = matchedCnKeys.some(
    (key) => CANONICAL_UINT.test(key) && Number(key) === cnId,
  );
  if (cnMatched) return true;

  if (
    invoiceId !== null &&
    mysqlLikeCi(dedupeKey, "ONLINE!_COD!_PAY:%", "!") &&
    dedupeKey === mysqlSubstringIndex(dedupeKey, ":", 2)
  ) {
    const invKey = mysqlSubstringIndex(dedupeKey, ":", -1);
    if (CANONICAL_UINT.test(invKey) && Number(invKey) === invoiceId) {
      return true;
    }
  }
  return false;
}

describe("Financial Position & Shadow Opening indexed dedupeKey scans (vcZlHCztGL)", () => {
  it("settledConsignmentsByDedupeKeySubquerySql uses constant ESCAPE '!' prefixes for all 5 ranges and binds asOf across every branch", () => {
    const noAsOf = dialect.sqlToQuery(settledConsignmentsByDedupeKeySubquerySql());
    expect(noAsOf.params).toEqual([]);
    for (const prefix of [
      "PAYMENT!_IN:COURIER!_DELIVERY:%",
      "PAYMENT!_IN:COURIER!_DELIVERY!_SUPP:%",
      "PAYMENT!_IN:REMIT:%",
      "PAYMENT!_IN:WRITEOFF:CN:%",
      "PAYMENT!_IN:DELIVERY!_RECONCILE:%",
    ]) {
      expect(noAsOf.sql).toContain(`LIKE '${prefix}' ESCAPE '!'`);
    }
    expect(noAsOf.sql).not.toContain("LIKE CONCAT(");
    expect(noAsOf.sql).toContain("REGEXP '^(0|[1-9][0-9]{0,17})$'");
    expect(noAsOf.sql).toContain("CAST(settledRaw.cnKey AS SIGNED)");

    const withAsOf = dialect.sqlToQuery(
      settledConsignmentsByDedupeKeySubquerySql("2027-01-02"),
    );
    expect(withAsOf.params).toEqual([
      "2027-01-02",
      "2027-01-02",
      "2027-01-02",
      "2027-01-02",
      "2027-01-02",
    ]);
  });

  it("settledOnlineCodInvoicesSubquerySql uses constant ONLINE!_COD!_PAY:% prefix and optional asOf", () => {
    const noAsOf = dialect.sqlToQuery(settledOnlineCodInvoicesSubquerySql());
    expect(noAsOf.params).toEqual([]);
    expect(noAsOf.sql).toContain("LIKE 'ONLINE!_COD!_PAY:%' ESCAPE '!'");
    expect(noAsOf.sql).toContain("ae.dedupeKey = SUBSTRING_INDEX(ae.dedupeKey, ':', 2)");
    expect(noAsOf.sql).toContain("REGEXP '^(0|[1-9][0-9]{0,17})$'");

    const withAsOf = dialect.sqlToQuery(
      settledOnlineCodInvoicesSubquerySql("2027-01-02"),
    );
    expect(withAsOf.params).toEqual(["2027-01-02"]);
  });

  it("courierDeliveredNetConsignmentsSubquerySql scans COURIER_DELIVERY and UNDO via uq_entry_dedupe and nets via GROUP BY / HAVING", () => {
    const compiled = dialect.sqlToQuery(courierDeliveredNetConsignmentsSubquerySql());
    expect(compiled.params).toEqual([]);
    expect(compiled.sql).toContain("LIKE 'PAYMENT!_IN:COURIER!_DELIVERY:%' ESCAPE '!'");
    expect(compiled.sql).toContain("LIKE 'PAYMENT!_IN:COURIER!_DELIVERY!_UNDO:%' ESCAPE '!'");
    expect(compiled.sql).toContain("GROUP BY raw.cnKey");
    expect(compiled.sql).toContain("HAVING SUM(raw.isDelivery) > 0");
    expect(compiled.sql).toContain("COALESCE(SUM(raw.amount), 0) > 0");
    expect(compiled.sql).toContain("CAST(raw.cnKey AS SIGNED)");
    expect(compiled.sql).not.toContain("LIKE CONCAT(");
  });

  it("dedupeKeySecondSegmentIdSql extracts canonical signed BIGINT for PK eq_ref joins", () => {
    const compiled = dialect.sqlToQuery(dedupeKeySecondSegmentIdSql("ae"));
    expect(compiled.params).toEqual([]);
    expect(compiled.sql).toContain("REGEXP '^(0|[1-9][0-9]{0,17})$'");
    expect(compiled.sql).toContain("AS SIGNED");
  });

  it("courierDeliveredNetConsignmentsSubquerySql netting logic matches legacy nested EXISTS+SUM across delivery and undo sequences", () => {
    type Entry = { dedupeKey: string; amount: number };
    const evalLegacy = (entries: Entry[], cnId: number) => {
      const isDelivery = (k: string) =>
        k.toLowerCase() === `payment_in:courier_delivery:${cnId}` ||
        mysqlLikeCi(k, `PAYMENT_IN:COURIER_DELIVERY:${cnId}:R%`);
      const isUndo = (k: string) =>
        mysqlLikeCi(k, `PAYMENT_IN:COURIER_DELIVERY_UNDO:${cnId}:U%`);
      const hasDelivery = entries.some((e) => isDelivery(e.dedupeKey));
      const net = entries
        .filter((e) => isDelivery(e.dedupeKey) || isUndo(e.dedupeKey))
        .reduce((acc, e) => acc + e.amount, 0);
      return hasDelivery && net > 0;
    };
    const evalIndexed = (entries: Entry[], cnId: number) => {
      let deliveries = 0;
      let net = 0;
      for (const e of entries) {
        const k = e.dedupeKey;
        if (mysqlLikeCi(k, "PAYMENT!_IN:COURIER!_DELIVERY:%", "!")) {
          const s3 = mysqlSubstringIndex(k, ":", 3);
          const seg4 = mysqlSubstringIndex(mysqlSubstringIndex(k, ":", 4), ":", -1);
          const cnKey = mysqlSubstringIndex(s3, ":", -1);
          if (
            (k === s3 || (k !== s3 && mysqlLikeCi(seg4, "R%"))) &&
            CANONICAL_UINT.test(cnKey) &&
            Number(cnKey) === cnId
          ) {
            deliveries += 1;
            net += e.amount;
          }
        } else if (mysqlLikeCi(k, "PAYMENT!_IN:COURIER!_DELIVERY!_UNDO:%", "!")) {
          const s3 = mysqlSubstringIndex(k, ":", 3);
          const seg4 = mysqlSubstringIndex(mysqlSubstringIndex(k, ":", 4), ":", -1);
          const cnKey = mysqlSubstringIndex(s3, ":", -1);
          if (
            k !== s3 &&
            mysqlLikeCi(seg4, "U%") &&
            CANONICAL_UINT.test(cnKey) &&
            Number(cnKey) === cnId
          ) {
            net += e.amount;
          }
        }
      }
      return deliveries > 0 && net > 0;
    };

    const scenarios: Array<{ name: string; entries: Entry[]; expected: boolean }> = [
      {
        name: "single delivery",
        entries: [{ dedupeKey: "PAYMENT_IN:COURIER_DELIVERY:42", amount: 10000 }],
        expected: true,
      },
      {
        name: "delivery fully undone",
        entries: [
          { dedupeKey: "PAYMENT_IN:COURIER_DELIVERY:42", amount: 10000 },
          { dedupeKey: "PAYMENT_IN:COURIER_DELIVERY_UNDO:42:U1", amount: -10000 },
        ],
        expected: false,
      },
      {
        name: "delivery undone then redelivered via :R1",
        entries: [
          { dedupeKey: "PAYMENT_IN:COURIER_DELIVERY:42", amount: 10000 },
          { dedupeKey: "PAYMENT_IN:COURIER_DELIVERY_UNDO:42:U1", amount: -10000 },
          { dedupeKey: "PAYMENT_IN:COURIER_DELIVERY:42:R1", amount: 10000 },
        ],
        expected: true,
      },
      {
        name: "non-U undo suffix ignored",
        entries: [
          { dedupeKey: "PAYMENT_IN:COURIER_DELIVERY:42", amount: 10000 },
          { dedupeKey: "PAYMENT_IN:COURIER_DELIVERY_UNDO:42:X1", amount: -10000 },
        ],
        expected: true,
      },
      {
        name: "orphan positive undo without delivery row stays unsettled",
        entries: [{ dedupeKey: "PAYMENT_IN:COURIER_DELIVERY_UNDO:42:U1", amount: 5000 }],
        expected: false,
      },
    ];
    for (const sc of scenarios) {
      expect(evalLegacy(sc.entries, 42), sc.name).toBe(sc.expected);
      expect(evalIndexed(sc.entries, 42), sc.name).toBe(sc.expected);
    }
  });

  it("consignmentCustomerCreditDedupeFilter adds constant REV:PAYMENT!_IN:% prefix guard on ae_rev", () => {
    const compiled = dialect.sqlToQuery(
      consignmentCustomerCreditDedupeFilter(42, { invoiceId: 99 }),
    );
    expect(compiled.sql).toContain("ae_rev.dedupeKey LIKE 'REV:PAYMENT!_IN:%' ESCAPE '!'");
  });

  it("indexed derived-table extraction matches original 8-branch NOT EXISTS predicate across all canonical and adversarial keys", () => {
    const cnId = 42;
    const invoiceId = 99;
    const cases: Array<{ key: string; expected: boolean }> = [
      { key: "PAYMENT_IN:COURIER_DELIVERY:42", expected: true },
      { key: "PAYMENT_IN:COURIER_DELIVERY:42:R1", expected: true },
      { key: "PAYMENT_IN:COURIER_DELIVERY:42:r2", expected: true },
      { key: "PAYMENT_IN:COURIER_DELIVERY:42:R", expected: true },
      { key: "PAYMENT_IN:COURIER_DELIVERY:42:R1:EXTRA", expected: true },
      { key: "PAYMENT_IN:COURIER_DELIVERY:42:X:R1", expected: false },
      { key: "PAYMENT_IN:COURIER_DELIVERY:42:", expected: false },
      { key: "PAYMENT_IN:COURIER_DELIVERY:042", expected: false },
      { key: "PAYMENT_IN:COURIER_DELIVERY:42abc", expected: false },
      { key: "PAYMENT_IN:COURIER_DELIVERY:999999999999999999999", expected: false },
      { key: "PAYMENT_IN:COURIER_DELIVERY:420", expected: false },
      { key: "PAYMENT_IN:COURIER_DELIVERY_SUPP:42:STMT-1", expected: true },
      { key: "PAYMENT_IN:COURIER_DELIVERY_SUPP:42:", expected: true },
      { key: "PAYMENT_IN:COURIER_DELIVERY_SUPP:42", expected: false },
      { key: "PAYMENT_IN:REMIT:42:10", expected: true },
      { key: "PAYMENT_IN:REMIT:42", expected: false },
      { key: "PAYMENT_IN:WRITEOFF:CN:42", expected: true },
      { key: "PAYMENT_IN:WRITEOFF:CN:42:EXTRA", expected: false },
      { key: "PAYMENT_IN:WRITEOFF:CN:042", expected: false },
      { key: "PAYMENT_IN:DELIVERY_RECONCILE:42", expected: true },
      { key: "PAYMENT_IN:DELIVERY_RECONCILE:42:R1", expected: true },
      { key: "PAYMENT_IN:DELIVERY_RECONCILE:42:", expected: true },
      { key: "PAYMENT_IN:DELIVERY_RECONCILE:42X", expected: false },
      { key: "PAYMENT_IN:DELIVERY_RECONCILE:042:R1", expected: false },
      { key: "ONLINE_COD_PAY:99", expected: true },
      { key: "ONLINE_COD_PAY:99:EXTRA", expected: false },
      { key: "ONLINE_COD_PAY:099", expected: false },
      { key: "ONLINE_COD_PAY:990", expected: false },
      { key: "PAYMENT_IN:COURIER_DELIVERY_UNDO:42:U1", expected: false },
      { key: "SALE:99", expected: false },
    ];

    for (const c of cases) {
      const legacy = legacyDfDupMatches(c.key, cnId, invoiceId);
      const indexed = indexedDfDupMatches(c.key, cnId, invoiceId);
      expect(legacy, `legacy mismatch for ${c.key}`).toBe(c.expected);
      expect(indexed, `indexed mismatch for ${c.key}`).toBe(legacy);
    }

    // Also verify null invoiceId never matches ONLINE_COD_PAY
    expect(legacyDfDupMatches("ONLINE_COD_PAY:99", cnId, null)).toBe(false);
    expect(indexedDfDupMatches("ONLINE_COD_PAY:99", cnId, null)).toBe(false);
  });

  it("reportsFinancialService.ts and shadowOpening.ts eliminate correlated NOT EXISTS / unindexed fulfillment LIKE CONCAT joins", () => {
    const finSrc = readRepo("server/services/reportsFinancialService.ts");
    const dfDupSlice = finSrc.slice(
      finSrc.indexOf("const dfDupRow = rowsOf("),
      finSrc.indexOf("const deliveryFloatGross ="),
    );
    expect(dfDupSlice).toContain("settledConsignmentsByDedupeKeySubquerySql(asOf)");
    expect(dfDupSlice).toContain("settledOnlineCodInvoicesSubquerySql(asOf)");
    expect(dfDupSlice).not.toContain("AND NOT EXISTS");

    const shadowSrc = readRepo("server/services/accounting/shadowOpening.ts");
    expect(shadowSrc).toContain("courierDeliveredNetConsignmentsSubquerySql()");
    expect(shadowSrc).not.toContain("FROM accountingEntries ae_net");

    for (const escapedPrefix of [
      "FULFILLMENT!_CHARGE!_PARTIAL!_RETURN:%",
      "FULFILLMENT!_CHARGE!_COURIER!_CANCEL:%",
      "FULFILLMENT!_CHARGE!_SHORTFALL!_CANCEL:%",
      "FULFILLMENT!_CHARGE!_STORE!_CREDIT:%",
    ]) {
      expect(finSrc).toContain(`ae.dedupeKey LIKE '${escapedPrefix}' ESCAPE '!'`);
      expect(shadowSrc).toContain(`ae.dedupeKey LIKE '${escapedPrefix}' ESCAPE '!'`);
    }
  });
});
