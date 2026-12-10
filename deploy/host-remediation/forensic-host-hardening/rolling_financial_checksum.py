#!/usr/bin/env python3
"""Rolling financial & inventory parity checksum verifier for alroya-ops-reconciler.

Replaces the legacy row-count-only check (which queried the empty `journalEntries`
table) with deterministic SHA-256 parity fingerprints combining:
  - `COUNT(*)`
  - `COALESCE(MAX(id), 0)`
  - Canonical financial/quantity `SUM(...)` aggregates (`CAST(... AS CHAR)`)
across the real production ledger and stock tables:
  `invoices`, `receipts`, `accountingEntries`, `fulfillmentCharges`,
  `branchStock`, `inventoryMovements`.
"""
from __future__ import annotations

import hashlib
import json
import time
from decimal import Decimal, InvalidOperation
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

CRITICAL_FINANCIAL_TABLES: Tuple[str, ...] = (
    "invoices",
    "receipts",
    "accountingEntries",
    "fulfillmentCharges",
    "branchStock",
    "inventoryMovements",
)

# Deterministic parameterized-free static SQL templates (identifier whitelist enforced).
TABLE_FINGERPRINT_QUERIES: Mapping[str, str] = {
    "invoices": """
        SELECT
          COUNT(*) AS row_count,
          COALESCE(MAX(id), 0) AS max_id,
          CAST(COALESCE(SUM(subtotal), 0) AS CHAR) AS sum_subtotal,
          CAST(COALESCE(SUM(discountAmount), 0) AS CHAR) AS sum_discount,
          CAST(COALESCE(SUM(taxAmount), 0) AS CHAR) AS sum_tax,
          CAST(COALESCE(SUM(total), 0) AS CHAR) AS sum_total,
          CAST(COALESCE(SUM(costTotal), 0) AS CHAR) AS sum_cost_total
        FROM `invoices`
    """,
    "receipts": """
        SELECT
          COUNT(*) AS row_count,
          COALESCE(MAX(id), 0) AS max_id,
          CAST(COALESCE(SUM(CASE WHEN direction = 'IN' THEN amount ELSE 0 END), 0) AS CHAR) AS sum_in_amount,
          CAST(COALESCE(SUM(CASE WHEN direction = 'OUT' THEN amount ELSE 0 END), 0) AS CHAR) AS sum_out_amount,
          CAST(COALESCE(SUM(amount), 0) AS CHAR) AS sum_total_amount
        FROM `receipts`
    """,
    "accountingEntries": """
        SELECT
          COUNT(*) AS row_count,
          COALESCE(MAX(id), 0) AS max_id,
          CAST(COALESCE(SUM(revenue), 0) AS CHAR) AS sum_revenue,
          CAST(COALESCE(SUM(cost), 0) AS CHAR) AS sum_cost,
          CAST(COALESCE(SUM(profit), 0) AS CHAR) AS sum_profit,
          CAST(COALESCE(SUM(taxAmount), 0) AS CHAR) AS sum_tax,
          CAST(COALESCE(SUM(amount), 0) AS CHAR) AS sum_amount
        FROM `accountingEntries`
    """,
    "fulfillmentCharges": """
        SELECT
          COUNT(*) AS row_count,
          COALESCE(MAX(id), 0) AS max_id,
          CAST(COALESCE(SUM(amount), 0) AS CHAR) AS sum_amount,
          CAST(COALESCE(SUM(paidAmount), 0) AS CHAR) AS sum_paid_amount,
          CAST(COALESCE(SUM(externalCost), 0) AS CHAR) AS sum_external_cost
        FROM `fulfillmentCharges`
    """,
    "branchStock": """
        SELECT
          COUNT(*) AS row_count,
          COALESCE(MAX(id), 0) AS max_id,
          CAST(COALESCE(SUM(quantity), 0) AS CHAR) AS sum_quantity
        FROM `branchStock`
    """,
    "inventoryMovements": """
        SELECT
          COUNT(*) AS row_count,
          COALESCE(MAX(id), 0) AS max_id,
          CAST(COALESCE(SUM(quantity), 0) AS CHAR) AS sum_quantity,
          CAST(COALESCE(SUM(COALESCE(signedDelta, 0)), 0) AS CHAR) AS sum_signed_delta
        FROM `inventoryMovements`
    """,
}


def canonical_decimal_str(raw: Any, scale: int = 4) -> str:
    """Normalizes numeric/Decimal/string SQL SUM outputs into fixed canonical string representation."""
    if raw is None:
        val = Decimal(0)
    else:
        text = str(raw).strip()
        if not text:
            val = Decimal(0)
        else:
            try:
                val = Decimal(text)
            except InvalidOperation as exc:
                raise ValueError(f"Non-numeric financial aggregate value: {raw!r}") from exc
    quant = Decimal(1).scaleb(-scale)
    normalized = val.quantize(quant)
    if normalized == Decimal(0):
        normalized = Decimal(0).quantize(quant)
    return format(normalized, "f")


def build_table_fingerprint(table_name: str, raw_row: Mapping[str, Any]) -> Dict[str, Any]:
    if table_name not in TABLE_FINGERPRINT_QUERIES:
        raise ValueError(f"Unsupported critical table: {table_name}")

    count_val = int(raw_row.get("row_count") or 0)
    max_id_val = int(raw_row.get("max_id") or 0)
    sums: Dict[str, str] = {}
    for key in sorted(raw_row.keys()):
        if key.startswith("sum_"):
            sums[key] = canonical_decimal_str(raw_row.get(key))

    canonical_payload = {
        "table": table_name,
        "count": count_val,
        "maxId": max_id_val,
        "sums": sums,
    }
    serialized = json.dumps(canonical_payload, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(serialized.encode("utf-8")).hexdigest()
    return {
        **canonical_payload,
        "sha256": digest,
    }


def query_financial_table_fingerprints(
    conn: Any,
    tables: Sequence[str] = CRITICAL_FINANCIAL_TABLES,
) -> Dict[str, Dict[str, Any]]:
    """Executes aggregate fingerprint queries on an open PyMySQL DictCursor connection."""
    results: Dict[str, Dict[str, Any]] = {}
    with conn.cursor() as cur:
        for tbl in tables:
            sql_query = TABLE_FINGERPRINT_QUERIES.get(tbl)
            if not sql_query:
                raise ValueError(f"Table {tbl!r} is not in CRITICAL_FINANCIAL_TABLES allowlist")
            cur.execute(sql_query)
            row = cur.fetchone() or {}
            results[tbl] = build_table_fingerprint(tbl, row)
    return results


def compare_local_and_cloud_fingerprints(
    local_fingerprints: Mapping[str, Mapping[str, Any]],
    cloud_fingerprints: Mapping[str, Mapping[str, Any]],
    tables: Sequence[str] = CRITICAL_FINANCIAL_TABLES,
) -> Dict[str, Any]:
    """Compares local vs. cloud table fingerprints and reports exact drift details."""
    mismatches: List[Dict[str, Any]] = []
    per_table: Dict[str, Dict[str, Any]] = {}

    for tbl in tables:
        loc = local_fingerprints.get(tbl)
        cld = cloud_fingerprints.get(tbl)
        if loc is None or cld is None:
            mismatches.append(
                {
                    "table": tbl,
                    "reason": "missing_table_snapshot",
                    "localPresent": loc is not None,
                    "cloudPresent": cld is not None,
                }
            )
            per_table[tbl] = {"inParity": False, "local": loc, "cloud": cld}
            continue

        matched = (
            loc.get("sha256") == cld.get("sha256")
            and loc.get("count") == cld.get("count")
            and loc.get("maxId") == cld.get("maxId")
            and loc.get("sums") == cld.get("sums")
        )
        per_table[tbl] = {
            "inParity": matched,
            "localSha256": loc.get("sha256"),
            "cloudSha256": cld.get("sha256"),
            "localCount": loc.get("count"),
            "cloudCount": cld.get("count"),
            "localMaxId": loc.get("maxId"),
            "cloudMaxId": cld.get("maxId"),
            "localSums": loc.get("sums"),
            "cloudSums": cld.get("sums"),
        }
        if not matched:
            mismatches.append(
                {
                    "table": tbl,
                    "reason": "aggregate_mismatch",
                    "local": loc,
                    "cloud": cld,
                }
            )

    return {
        "inParity": len(mismatches) == 0,
        "checkedTables": list(tables),
        "mismatchCount": len(mismatches),
        "mismatches": mismatches,
        "tables": per_table,
    }


class RollingFinancialChecksumVerifier:
    """Drop-in replacement for alroya-ops-reconciler.py's RollingChecksumVerifier."""

    def __init__(self) -> None:
        self.last_verified_at: Optional[float] = None
        self.checksums: Dict[str, str] = {}
        self.last_comparison: Optional[Dict[str, Any]] = None
        self.tables_verified: List[str] = list(CRITICAL_FINANCIAL_TABLES)

    def compute_table_checksum(self, table_name: str, rows: List[Dict[str, Any]]) -> str:
        serialized = json.dumps(rows, sort_keys=True, default=str, separators=(",", ":"))
        digest = hashlib.sha256(serialized.encode("utf-8")).hexdigest()
        self.checksums[table_name] = digest
        self.last_verified_at = time.time()
        return digest

    def verify_connections(self, local_conn: Any, cloud_conn: Any) -> Dict[str, Any]:
        local_fp = query_financial_table_fingerprints(local_conn)
        cloud_fp = query_financial_table_fingerprints(cloud_conn)
        report = compare_local_and_cloud_fingerprints(local_fp, cloud_fp)
        for tbl, snapshot in local_fp.items():
            self.checksums[tbl] = str(snapshot["sha256"])
        self.last_verified_at = time.time()
        self.last_comparison = report
        return report

    def get_parity_status(self) -> Dict[str, Any]:
        comp = self.last_comparison or {}
        per_table = comp.get("tables") or {}
        return {
            "inParity": bool(comp.get("inParity", False)),
            "invoicesVerified": bool(per_table.get("invoices", {}).get("inParity", False)),
            "receiptsVerified": bool(per_table.get("receipts", {}).get("inParity", False)),
            "accountingEntriesVerified": bool(per_table.get("accountingEntries", {}).get("inParity", False)),
            "fulfillmentChargesVerified": bool(per_table.get("fulfillmentCharges", {}).get("inParity", False)),
            "stockVerified": bool(
                per_table.get("branchStock", {}).get("inParity", False)
                and per_table.get("inventoryMovements", {}).get("inParity", False)
            ),
            "mismatchCount": int(comp.get("mismatchCount", 0)),
            "lastChecksumTimestamp": self.last_verified_at,
            "checksums": dict(self.checksums),
        }
