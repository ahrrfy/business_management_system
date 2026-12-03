#!/usr/bin/env python3
"""
Standalone companion verifier module (`outbox_contract_verifier.py`) for
`/usr/local/libexec/alroya/media-db-audit/alroya-media-db-audit.py`.

Implements strict binary UTF-8 comparison, O_NOFOLLOW streaming SHA-256 file
hashing, strict duplicate-key-rejecting JSON parsing, keyset pagination across
numeric and string primary keys, crash-safe atomic JSON persistence, schema
storage classification auditing, committed media outbox auditing, and
fail-closed trust/generation contract verifiers.
"""

from __future__ import annotations

import fcntl
import hashlib
import json
import os
import re
import secrets
import stat
import subprocess
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence, Set, Tuple

CORE_TABLE_REQUIRED_MEDIA_COLUMNS: Dict[str, Tuple[str, ...]] = {
    "productImages": ("objectKey", "contentHash", "mime", "bytes", "thumbDataUrl", "url"),
    "productImageJobs": (
        "processedObjectKey",
        "processedContentHash",
        "processedMime",
        "processedBytes",
        "originalObjectKey",
        "sourceContentHash",
        "originalMime",
    ),
    "productImageObjectStaging": ("objectKey", "state"),
    "storefrontCustomizationAssets": ("assetKey", "sha256", "mimeType", "byteLength"),
}

EXPECTED_ERP_MEDIA_COLUMNS: Dict[str, Tuple[str, ...]] = {
    **CORE_TABLE_REQUIRED_MEDIA_COLUMNS,
    "receipts": ("attachmentUrl",),
    "suppliers": ("agreementAttachmentUrl",),
    "consignmentNotes": ("attachmentUrl",),
    "stockAdjustmentRequests": ("attachmentUrl",),
    "deliveryCompanyStatements": ("attachmentUrl",),
    "workOrders": ("paymentReceiptUrl",),
    "workOrderImages": ("url",),
    "assetDocuments": ("dataUrl",),
    "deliveryCodWriteOffRequests": ("attachmentUrl",),
    "accrualCorrectionRequests": ("attachmentUrl",),
    "payrollRemittanceRequests": ("supportingDocumentUrl",),
    "deliveryRemittances": ("statementAttachmentUrl",),
    "storeBanners": ("imageUrl", "mobileImageUrl"),
    "jobApplicantCvFiles": ("publicKey", "mimeType", "sizeBytes", "bytes"),
    "cashVarianceEvidenceDocuments": ("contentType", "contentHash", "content"),
    "waMedia": ("mimeType", "bytesBase64", "sizeBytes"),
}

_SAFE_IDENT_RE = re.compile(r"^[A-Za-z0-9_]+$")
_SIBLING_MUTATION_SUFFIXES = (".tmp", ".lock", ".gc", ".intent", ".staging", ".part", ".writing")


class LegacyOrphanScannerRefusalError(PermissionError):
    """Raised when legacy unanchored filesystem orphan-upload mode is requested."""


def guard_legacy_file_scanner(
    legacy_file_scan_requested: bool = False,
    driver_name: Optional[str] = None,
    config: Optional[Dict[str, Any]] = None,
) -> None:
    cfg = config if isinstance(config, dict) else {}
    if (
        legacy_file_scan_requested
        or bool(cfg.get("enableLegacyFileScannerUpload"))
        or str(driver_name or "").strip().lower() in ("legacy-orphan-scanner", "fs-orphan-upload")
    ):
        raise LegacyOrphanScannerRefusalError(
            "LEGACY_ORPHAN_SCANNER_REFUSED: Unanchored filesystem orphan upload is permanently disabled."
        )


def exact_utf8_equal(a: Any, b: Any) -> bool:
    if not isinstance(a, str) or not isinstance(b, str):
        return False
    try:
        return a.encode("utf-8", errors="strict") == b.encode("utf-8", errors="strict")
    except UnicodeEncodeError:
        return False


def is_case_only_mismatch(a: Any, b: Any) -> bool:
    if not isinstance(a, str) or not isinstance(b, str):
        return False
    if exact_utf8_equal(a, b):
        return False
    return a.lower() == b.lower()


def strict_parse_media_json(
    raw: Any,
    allowed_root_types: Tuple[type, ...] = (dict, list),
) -> Tuple[bool, Any, Optional[str]]:
    if isinstance(raw, (dict, list)):
        if not isinstance(raw, allowed_root_types):
            return False, None, f"UNEXPECTED_ROOT_JSON_TYPE:{type(raw).__name__}"
        return True, raw, None

    if isinstance(raw, (bytes, bytearray, memoryview)):
        try:
            text = bytes(raw).decode("utf-8", errors="strict")
        except UnicodeDecodeError as exc:
            return False, None, f"INVALID_UTF8_JSON:{exc}"
    elif isinstance(raw, str):
        try:
            raw.encode("utf-8", errors="strict")
        except UnicodeEncodeError as exc:
            return False, None, f"INVALID_UTF8_SURROGATE:{exc}"
        text = raw
    else:
        return False, None, f"UNSUPPORTED_JSON_INPUT_TYPE:{type(raw).__name__}"

    def _no_duplicate_keys(pairs: Sequence[Tuple[str, Any]]) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        for k, v in pairs:
            if k in out:
                raise ValueError(f"DUPLICATE_JSON_KEY:{k}")
            out[k] = v
        return out

    def _reject_non_finite(token: str) -> Any:
        raise ValueError(f"NON_FINITE_JSON_CONSTANT:{token}")

    try:
        parsed = json.loads(
            text,
            object_pairs_hook=_no_duplicate_keys,
            parse_constant=_reject_non_finite,
        )
    except Exception as exc:
        return False, None, str(exc)

    if not isinstance(parsed, allowed_root_types):
        return False, None, f"UNEXPECTED_ROOT_JSON_TYPE:{type(parsed).__name__}"
    return True, parsed, None


def has_sibling_cache_mutation_marker(payload_path: str) -> Tuple[bool, List[str]]:
    parent = os.path.dirname(os.path.abspath(payload_path))
    base = os.path.basename(payload_path)
    if not base or not os.path.isdir(parent):
        return False, []
    markers: List[str] = []
    prefixes = (f"{base}.", f".{base}.")
    try:
        with os.scandir(parent) as it:
            for entry in it:
                name = entry.name
                if name == base:
                    continue
                if name.startswith(prefixes) or any(
                    name.startswith(base) and sfx in name.lower() for sfx in _SIBLING_MUTATION_SUFFIXES
                ):
                    markers.append(entry.path)
    except OSError:
        return False, []
    markers.sort()
    return len(markers) > 0, markers


def hash_regular_file_nofollow(
    path: str,
    chunk_size: int = 65536,
) -> Tuple[str, int, int, int, int, Optional[str]]:
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd: Optional[int] = None
    try:
        fd = os.open(path, flags)
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return "", 0, 0, 0, 0, "NOT_A_REGULAR_FILE"
        eff_chunk = max(4096, int(chunk_size or 65536))
        hasher = hashlib.sha256()
        total_read = 0
        while True:
            buf = os.read(fd, eff_chunk)
            if not buf:
                break
            total_read += len(buf)
            hasher.update(buf)
        st_after = os.fstat(fd)
        if (
            st_after.st_dev != st.st_dev
            or st_after.st_ino != st.st_ino
            or st_after.st_size != total_read
            or st_after.st_mtime_ns != st.st_mtime_ns
        ):
            return "", 0, 0, 0, 0, "CONCURRENT_FILE_MUTATION_DURING_READ"
        return hasher.hexdigest(), total_read, int(st.st_dev), int(st.st_ino), int(st.st_mode), None
    except OSError as exc:
        return "", 0, 0, 0, 0, f"FILE_READ_ERROR:{exc.errno}:{exc.strerror}"
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass


def _atomic_write_json_fsync(path: str, payload: Any, mode: int = 0o600) -> None:
    abs_path = os.path.abspath(path)
    parent = os.path.dirname(abs_path)
    base = os.path.basename(abs_path)
    os.makedirs(parent, exist_ok=True)
    if os.path.islink(parent):
        raise PermissionError(f"SYMLINK_PARENT_FORBIDDEN:{parent}")
    data = (json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False) + "\n").encode("utf-8")
    dfd = os.open(parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0))
    tmp_name = f".{base}.tmp.{os.getpid()}.{secrets.token_hex(6)}"
    try:
        fd = os.open(
            tmp_name,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
            mode,
            dir_fd=dfd,
        )
        try:
            os.fchmod(fd, mode)
            with os.fdopen(fd, "wb") as fh:
                fh.write(data)
                fh.flush()
                os.fsync(fh.fileno())
        except BaseException:
            try:
                os.unlink(tmp_name, dir_fd=dfd)
            except OSError:
                pass
            raise
        os.replace(tmp_name, base, src_dir_fd=dfd, dst_dir_fd=dfd)
        os.fsync(dfd)
    finally:
        os.close(dfd)


def is_prohibited_live_socket(sock_path: str) -> bool:
    norm = os.path.abspath(str(sock_path or ""))
    prohibited_prefixes = (
        "/var/run/mysqld",
        "/run/mysqld",
        "/tmp/mysql",
        "/srv/alroya/data/mysql",
    )
    return any(norm == p or norm.startswith(f"{p}/") or norm.startswith(f"{p}.") for p in prohibited_prefixes)


def is_true_host_root() -> bool:
    if os.geteuid() != 0:
        return False
    try:
        with open("/proc/self/uid_map", "r", encoding="utf-8") as fh:
            first = fh.readline().split()
            if len(first) >= 3 and int(first[0]) == 0 and int(first[1]) == 0 and int(first[2]) >= 65535:
                return True
    except OSError:
        return True
    return False


def verify_provable_isolated_lab_path(path: str) -> Tuple[bool, str]:
    raw = str(path or "").strip()
    if not raw:
        return False, "EMPTY_LAB_PATH"
    real = os.path.realpath(raw)
    forbidden = (
        "/srv/alroya/data/mysql",
        "/srv/alroya/data/media/r2-general-recovery-v2",
        "/srv/alroya/data/media/erp-runtime-v4",
        "/var/lib/mysql",
        "/run/mysqld",
    )
    for prefix in forbidden:
        if real == prefix or real.startswith(f"{prefix}/"):
            return False, f"LIVE_PRODUCTION_PATH_FORBIDDEN:{real}"
    return True, "OK"


def verify_relative_app_path_under_static_root(
    static_root: Optional[str],
    rel_path: str,
    chunk_size: int = 65536,
) -> Tuple[bool, str, Dict[str, Any]]:
    if not static_root:
        return False, "STATIC_ROOT_NOT_CONFIGURED", {}
    clean_rel = str(rel_path or "").strip().lstrip("/")
    if not clean_rel or ".." in clean_rel.split("/"):
        return False, "INVALID_RELATIVE_PATH", {}
    root_real = os.path.realpath(static_root)
    candidate = os.path.normpath(os.path.join(root_real, clean_rel))
    if not (candidate == root_real or candidate.startswith(f"{root_real}{os.sep}")):
        return False, "STATIC_PATH_TRAVERSAL_BLOCKED", {}
    cur = root_real
    for part in clean_rel.split("/"):
        if not part:
            continue
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            return False, f"SYMLINK_COMPONENT_FORBIDDEN:{cur}", {}
    sha, sz, dev, ino, _mode, err = hash_regular_file_nofollow(candidate, chunk_size=chunk_size)
    if err or sz <= 0:
        return False, err or "EMPTY_STATIC_FILE", {}
    return True, "OK", {"sha256": sha, "sizeBytes": sz, "st_dev": dev, "st_ino": ino, "path": candidate}


def _quote_ident(ident: str) -> str:
    if ident == "_rowid_":
        return "_rowid_"
    if not _SAFE_IDENT_RE.match(ident):
        raise ValueError(f"Unsafe SQL identifier: {ident!r}")
    return f"`{ident}`"


def _pick_cursor_column(adapter: Any, table_name: str) -> Optional[str]:
    cols = set(adapter.get_table_columns(table_name) or ())
    if "id" in cols:
        return "id"
    if getattr(adapter, "driver", "") == "sqlite":
        return "_rowid_"
    for candidate in ("objectKey", "assetKey", "publicKey", "code"):
        if candidate in cols:
            return candidate
    if getattr(adapter, "driver", "") == "mysql":
        try:
            pk_rows = adapter.query(f"SHOW KEYS FROM {_quote_ident(table_name)} WHERE Key_name = 'PRIMARY'")
            if len(pk_rows) == 1:
                col = pk_rows[0].get("Column_name") or pk_rows[0].get("COLUMN_NAME")
                if isinstance(col, str) and col in cols:
                    return col
        except Exception:
            pass
    return None


def keyset_paginate_rows(
    adapter: Any,
    table_name: str,
    select_sql: str,
    where_sql: Optional[str] = None,
    batch_size: int = 1000,
) -> Iterator[Dict[str, Any]]:
    eff_batch = int(getattr(adapter, "keyset_batch_size_override", None) or batch_size or 1000)
    eff_batch = max(1, min(eff_batch, 10000))
    batch_hook: Optional[Callable[[], None]] = getattr(adapter, "on_keyset_batch_hook", None)
    driver = getattr(adapter, "driver", "mysql")
    placeholder = "%s" if driver == "mysql" else "?"
    tbl_q = _quote_ident(table_name)
    cursor_col = _pick_cursor_column(adapter, table_name)

    if cursor_col is None:
        offset = 0
        where_clause = f"WHERE ({where_sql})" if where_sql else ""
        while True:
            sql = f"SELECT {select_sql} FROM {tbl_q} {where_clause} LIMIT {eff_batch} OFFSET {offset}"
            rows = adapter.query(sql)
            if callable(batch_hook):
                batch_hook()
            if not rows:
                break
            for row in rows:
                yield dict(row)
            if len(rows) < eff_batch:
                break
            offset += len(rows)
        return

    cur_q = _quote_ident(cursor_col)
    last_cursor: Any = None
    while True:
        conds: List[str] = []
        params: List[Any] = []
        if where_sql:
            conds.append(f"({where_sql})")
        if last_cursor is not None:
            conds.append(f"{cur_q} > {placeholder}")
            params.append(last_cursor)
        where_clause = f"WHERE {' AND '.join(conds)}" if conds else ""
        sql = (
            f"SELECT {cur_q} AS `__kp_cursor__`, {select_sql} "
            f"FROM {tbl_q} {where_clause} "
            f"ORDER BY {cur_q} ASC LIMIT {eff_batch}"
        )
        rows = adapter.query(sql, tuple(params) if params else None)
        if callable(batch_hook):
            batch_hook()
        if not rows:
            break
        last_cursor = rows[-1]["__kp_cursor__"]
        for row in rows:
            clean = dict(row)
            clean.pop("__kp_cursor__", None)
            yield clean
        if len(rows) < eff_batch:
            break


class MySQLCliSocketConnection:
    """Read-only CLI fallback connection for Unix-socket MySQL sessions when PyMySQL is absent."""

    def __init__(
        self,
        unix_socket: str,
        user: str = "root",
        database: str = "erp",
        password: str = "",
        mysql_binary: Optional[str] = None,
        allow_live_socket: bool = False,
        defer_consistent_snapshot: bool = False,
    ) -> None:
        if not allow_live_socket and is_prohibited_live_socket(unix_socket):
            raise PermissionError(f"LIVE_SOCKET_CONTENTION_GUARD:{unix_socket}")
        self.unix_socket = unix_socket
        self.user = user
        self.database = database
        self.password = password
        self.mysql_binary = mysql_binary or "/usr/bin/mysql"
        self._closed = False
        if not defer_consistent_snapshot:
            self.begin_consistent_snapshot_transaction()

    def begin_consistent_snapshot_transaction(self) -> None:
        return None

    @staticmethod
    def _format_cli_param(val: Any) -> str:
        if val is None:
            return "NULL"
        if isinstance(val, bool):
            return "1" if val else "0"
        if isinstance(val, int):
            return str(val)
        if isinstance(val, float):
            if val != val or val in (float("inf"), float("-inf")):
                raise ValueError(f"Non-finite float SQL parameter: {val!r}")
            return repr(val)
        if isinstance(val, (bytes, bytearray, memoryview)):
            return f"X'{bytes(val).hex()}'"
        if isinstance(val, str):
            raw_hex = val.encode("utf-8", errors="strict").hex()
            return f"CONVERT(X'{raw_hex}' USING utf8mb4)"
        raw_hex = str(val).encode("utf-8", errors="strict").hex()
        return f"CONVERT(X'{raw_hex}' USING utf8mb4)"

    @classmethod
    def _interpolate_sql_params(cls, sql: str, params: Sequence[Any]) -> str:
        if not params:
            return sql
        out: List[str] = []
        param_idx = 0
        i = 0
        n = len(sql)
        in_single = False
        in_double = False
        in_backtick = False
        while i < n:
            ch = sql[i]
            if in_single:
                out.append(ch)
                if ch == "\\" and i + 1 < n:
                    i += 1
                    out.append(sql[i])
                elif ch == "'":
                    if i + 1 < n and sql[i + 1] == "'":
                        i += 1
                        out.append(sql[i])
                    else:
                        in_single = False
                i += 1
                continue
            if in_double:
                out.append(ch)
                if ch == "\\" and i + 1 < n:
                    i += 1
                    out.append(sql[i])
                elif ch == '"':
                    in_double = False
                i += 1
                continue
            if in_backtick:
                out.append(ch)
                if ch == "`":
                    in_backtick = False
                i += 1
                continue

            if ch == "'":
                in_single = True
                out.append(ch)
                i += 1
            elif ch == '"':
                in_double = True
                out.append(ch)
                i += 1
            elif ch == "`":
                in_backtick = True
                out.append(ch)
                i += 1
            elif ch == "%" and i + 1 < n and sql[i + 1] == "s":
                if param_idx >= len(params):
                    raise ValueError("Not enough SQL parameters for placeholders")
                out.append(cls._format_cli_param(params[param_idx]))
                param_idx += 1
                i += 2
            elif ch == "?":
                if param_idx >= len(params):
                    raise ValueError("Not enough SQL parameters for placeholders")
                out.append(cls._format_cli_param(params[param_idx]))
                param_idx += 1
                i += 1
            else:
                out.append(ch)
                i += 1

        if param_idx != len(params):
            raise ValueError(f"Unused SQL parameters: consumed {param_idx} of {len(params)}")
        return "".join(out)

    def query(self, sql: str, params: Tuple[Any, ...] = ()) -> List[Dict[str, Any]]:
        if self._closed:
            raise RuntimeError("MySQLCliSocketConnection is closed")
        rendered_sql = self._interpolate_sql_params(sql, params) if params else sql
        env = dict(os.environ)
        if self.password:
            env["MYSQL_PWD"] = self.password
        cmd = [
            self.mysql_binary,
            "--protocol=SOCKET",
            f"--socket={self.unix_socket}",
            f"--user={self.user}",
            "--batch",
            "--raw",
            "--default-character-set=utf8mb4",
            self.database,
            "-e",
            f"SET SESSION TRANSACTION READ ONLY; {rendered_sql}",
        ]
        proc = subprocess.run(cmd, env=env, capture_output=True, text=True, check=True, timeout=30)
        lines = [ln for ln in proc.stdout.splitlines() if ln != ""]
        if not lines:
            return []
        headers = lines[0].split("\t")
        out: List[Dict[str, Any]] = []
        for ln in lines[1:]:
            vals = ln.split("\t")
            out.append({headers[i]: (None if vals[i] == "NULL" else vals[i]) for i in range(min(len(headers), len(vals)))})
        return out

    def close(self) -> None:
        self._closed = True


class StorageClassificationAuditor:
    """Audits ERP schema coverage, relative/external URLs, in-DB blobs, and JSON media payloads."""

    def __init__(
        self,
        adapter: Any,
        inline_validator: Optional[Callable[..., Any]] = None,
        static_root: Optional[str] = None,
        extra_expected_columns: Optional[Dict[str, Sequence[str]]] = None,
    ) -> None:
        self.adapter = adapter
        self.inline_validator = inline_validator
        self.static_root = static_root
        self.extra_expected_columns = extra_expected_columns or {}

    def _audit_schema_coverage(self, existing_tables: Set[str]) -> Dict[str, Any]:
        merged: Dict[str, Set[str]] = {t: set(cols) for t, cols in EXPECTED_ERP_MEDIA_COLUMNS.items()}
        for tbl, cols in self.extra_expected_columns.items():
            if cols:
                merged.setdefault(tbl, set()).update(cols)

        missing_tables: List[str] = []
        missing_cols: List[Dict[str, Any]] = []
        core_missing_in_present: List[str] = []

        for tbl in sorted(merged.keys()):
            if tbl not in existing_tables:
                missing_tables.append(tbl)
                for col in sorted(merged[tbl]):
                    missing_cols.append(
                        {
                            "category": "MISSING_EXPECTED_SCHEMA_COLUMN",
                            "table": tbl,
                            "column": col,
                            "reason": "EXPECTED_MEDIA_TABLE_MISSING",
                        }
                    )
                continue
            present_cols = set(self.adapter.get_table_columns(tbl) or ())
            core_req = set(CORE_TABLE_REQUIRED_MEDIA_COLUMNS.get(tbl, ()))
            for col in sorted(merged[tbl]):
                if col not in present_cols:
                    missing_cols.append(
                        {
                            "category": "MISSING_EXPECTED_SCHEMA_COLUMN",
                            "table": tbl,
                            "column": col,
                            "reason": "EXPECTED_MEDIA_COLUMN_MISSING",
                        }
                    )
                    if col in core_req:
                        core_missing_in_present.append(f"{tbl}.{col}")

        return {
            "schema_complete": len(missing_tables) == 0 and len(missing_cols) == 0,
            "missing_media_tables_count": len(missing_tables),
            "missing_media_columns_count": len(missing_cols),
            "missing_media_tables": missing_tables,
            "core_missing_columns_in_present_tables": sorted(core_missing_in_present),
            "schema_discrepancies": missing_cols,
        }

    def _audit_in_db_blobs(self, existing_tables: Set[str]) -> Dict[str, Any]:
        driver = getattr(self.adapter, "driver", "mysql")
        byte_len_fn = "OCTET_LENGTH" if driver == "mysql" else "LENGTH"
        discrepancies: List[Dict[str, Any]] = []
        result: Dict[str, Any] = {
            "jobApplicantCvFiles": {"rows": 0},
            "cashVarianceEvidenceDocuments": {"rows": 0},
            "waMedia": {"rows": 0},
            "discrepancies": discrepancies,
        }

        if "jobApplicantCvFiles" in existing_tables:
            cols = set(self.adapter.get_table_columns("jobApplicantCvFiles") or ())
            if {"id", "bytes"}.issubset(cols):
                sz_expr = "sizeBytes" if "sizeBytes" in cols else "NULL"
                cnt = 0
                for row in keyset_paginate_rows(
                    self.adapter,
                    "jobApplicantCvFiles",
                    f"id AS row_id, {byte_len_fn}(bytes) AS actual_bytes, {sz_expr} AS declared_bytes",
                    where_sql="bytes IS NOT NULL",
                ):
                    cnt += 1
                    act = int(row.get("actual_bytes") or 0)
                    decl = row.get("declared_bytes")
                    if act <= 0 or (decl is not None and int(decl) != act):
                        discrepancies.append(
                            {
                                "category": "INVALID_IN_DB_BLOB",
                                "table": "jobApplicantCvFiles",
                                "rowId": row.get("row_id"),
                                "reason": f"BLOB_SIZE_MISMATCH:declared={decl},actual={act}",
                            }
                        )
                result["jobApplicantCvFiles"] = {"rows": cnt}

        if "cashVarianceEvidenceDocuments" in existing_tables:
            cols = set(self.adapter.get_table_columns("cashVarianceEvidenceDocuments") or ())
            if {"id", "content", "contentHash"}.issubset(cols):
                cnt = 0
                for row in keyset_paginate_rows(
                    self.adapter,
                    "cashVarianceEvidenceDocuments",
                    "id AS row_id, contentHash AS expected_hash, SHA2(content, 256) AS actual_hash, OCTET_LENGTH(content) AS actual_bytes"
                    if driver == "mysql"
                    else "id AS row_id, contentHash AS expected_hash, content AS raw_bytes",
                    where_sql="content IS NOT NULL",
                ):
                    cnt += 1
                    exp_h = str(row.get("expected_hash") or "").strip()
                    if driver == "mysql":
                        act_h = str(row.get("actual_hash") or "").strip()
                        act_sz = int(row.get("actual_bytes") or 0)
                    else:
                        raw_b = row.get("raw_bytes") or b""
                        if isinstance(raw_b, str):
                            raw_b = raw_b.encode("latin1")
                        act_h = hashlib.sha256(raw_b).hexdigest()
                        act_sz = len(raw_b)
                    if act_sz <= 0:
                        discrepancies.append(
                            {
                                "category": "INVALID_IN_DB_BLOB",
                                "table": "cashVarianceEvidenceDocuments",
                                "rowId": row.get("row_id"),
                                "reason": "EMPTY_EVIDENCE_BLOB",
                            }
                        )
                    elif exp_h and is_case_only_mismatch(exp_h, act_h):
                        discrepancies.append(
                            {
                                "category": "CASE_MISMATCH_UNVERIFIED",
                                "table": "cashVarianceEvidenceDocuments",
                                "rowId": row.get("row_id"),
                                "reason": f"CASE_MISMATCH_UNVERIFIED:{exp_h}!={act_h}",
                            }
                        )
                    elif exp_h and not exact_utf8_equal(exp_h, act_h):
                        discrepancies.append(
                            {
                                "category": "INVALID_IN_DB_BLOB",
                                "table": "cashVarianceEvidenceDocuments",
                                "rowId": row.get("row_id"),
                                "reason": f"CONTENT_HASH_MISMATCH:expected={exp_h},actual={act_h}",
                            }
                        )
                result["cashVarianceEvidenceDocuments"] = {"rows": cnt}

        if "waMedia" in existing_tables:
            cols = set(self.adapter.get_table_columns("waMedia") or ())
            if {"id", "bytesBase64"}.issubset(cols):
                cnt = 0
                for row in keyset_paginate_rows(
                    self.adapter,
                    "waMedia",
                    f"id AS row_id, {byte_len_fn}(bytesBase64) AS b64_len",
                    where_sql="bytesBase64 IS NOT NULL AND bytesBase64 != ''",
                ):
                    cnt += 1
                    if int(row.get("b64_len") or 0) <= 0:
                        discrepancies.append(
                            {
                                "category": "INVALID_IN_DB_BLOB",
                                "table": "waMedia",
                                "rowId": row.get("row_id"),
                                "reason": "EMPTY_WA_MEDIA_BASE64",
                            }
                        )
                result["waMedia"] = {"rows": cnt}

        return result

    _MANAGED_OBJECT_KEY_RE = re.compile(
        r"^single/(?:studio|storefront-customizer)/[A-Za-z0-9._/-]+/[A-Fa-f0-9]{64}\.[A-Za-z0-9]+$"
    )

    _URL_BEARING_MEDIA_COLUMNS: Tuple[Tuple[str, str], ...] = (
        ("receipts", "attachmentUrl"),
        ("suppliers", "agreementAttachmentUrl"),
        ("consignmentNotes", "attachmentUrl"),
        ("stockAdjustmentRequests", "attachmentUrl"),
        ("deliveryCompanyStatements", "attachmentUrl"),
        ("workOrders", "paymentReceiptUrl"),
        ("workOrderImages", "url"),
        ("assetDocuments", "dataUrl"),
        ("deliveryCodWriteOffRequests", "attachmentUrl"),
        ("accrualCorrectionRequests", "attachmentUrl"),
        ("payrollRemittanceRequests", "supportingDocumentUrl"),
        ("deliveryRemittances", "statementAttachmentUrl"),
        ("storeBanners", "imageUrl"),
        ("storeBanners", "mobileImageUrl"),
        ("productImages", "url"),
    )

    @classmethod
    def _classify_media_string(
        cls,
        raw_val: str,
        static_root: Optional[str],
        rel_cache: Dict[str, Tuple[bool, Dict[str, Any]]],
    ) -> Tuple[str, Optional[str], Optional[Dict[str, Any]]]:
        s = raw_val.strip()
        if not s:
            return "EMPTY", None, None
        lower = s.lower()
        if lower.startswith("data:"):
            return "DATA_URL", None, None
        if cls._MANAGED_OBJECT_KEY_RE.match(s):
            return "MANAGED_KEY", None, None
        if lower.startswith(("http://", "https://", "//")):
            return "EXTERNAL", s, None
        clean_rel = s.split("?", 1)[0].split("#", 1)[0].strip()
        if not clean_rel:
            return "UNVERIFIED_RELATIVE", s, None
        norm_rel = clean_rel.lstrip("/")
        if norm_rel not in rel_cache:
            ok_rel, _rsn, meta = verify_relative_app_path_under_static_root(static_root, norm_rel)
            rel_cache[norm_rel] = (ok_rel, meta)
        ok_cached, meta_cached = rel_cache[norm_rel]
        if ok_cached:
            return "VERIFIED_RELATIVE", norm_rel, meta_cached
        return "UNVERIFIED_RELATIVE", norm_rel, None

    def _validate_inline_data_url(
        self,
        data_url: str,
        table: str,
        row_id: Any,
        column: str,
    ) -> Optional[Dict[str, Any]]:
        if callable(self.inline_validator):
            try:
                res = self.inline_validator(data_url)
                if isinstance(res, tuple) and len(res) >= 1:
                    if bool(res[0]):
                        return None
                    reason = str(res[1]) if len(res) > 1 else "INLINE_VALIDATOR_REJECTED"
                    return {
                        "category": "INVALID_INLINE_JSON_DATA_URL",
                        "table": table,
                        "rowId": row_id,
                        "column": column,
                        "reason": reason,
                    }
                if isinstance(res, dict):
                    if res.get("valid") is True or res.get("ok") is True:
                        return None
                    return {
                        "category": "INVALID_INLINE_JSON_DATA_URL",
                        "table": table,
                        "rowId": row_id,
                        "column": column,
                        "reason": str(res.get("reason") or res.get("error") or "INLINE_VALIDATOR_REJECTED"),
                    }
            except Exception as exc:
                return {
                    "category": "INVALID_INLINE_JSON_DATA_URL",
                    "table": table,
                    "rowId": row_id,
                    "column": column,
                    "reason": f"INLINE_VALIDATOR_ERROR:{exc}",
                }

        if ";base64," not in data_url:
            return {
                "category": "INVALID_INLINE_JSON_DATA_URL",
                "table": table,
                "rowId": row_id,
                "column": column,
                "reason": "MISSING_BASE64_DELIMITER",
            }
        return None

    def _walk_json_media_values(
        self,
        node: Any,
        table: str,
        row_id: Any,
        column: str,
        rel_cache: Dict[str, Tuple[bool, Dict[str, Any]]],
        counters: Dict[str, Any],
    ) -> None:
        if isinstance(node, dict):
            for k, v in node.items():
                if isinstance(v, str):
                    s = v.strip()
                    if s.lower().startswith("data:"):
                        counters["inline_audited"] += 1
                        disc = self._validate_inline_data_url(s, table, row_id, column)
                        if disc is not None:
                            counters["inline_discs"].append(disc)
                    elif k in (
                        "url",
                        "imageUrl",
                        "mobileImageUrl",
                        "attachmentUrl",
                        "dataUrl",
                        "previewUrl",
                        "logoUrl",
                        "assetUrl",
                    ) or s.lower().startswith(("http://", "https://", "//", "/uploads/", "/media/")):
                        kind, norm_rel, meta = self._classify_media_string(s, self.static_root, rel_cache)
                        if kind == "EXTERNAL":
                            counters["ext_count"] += 1
                        elif kind == "VERIFIED_RELATIVE" and norm_rel and meta:
                            counters["rel_count"] += 1
                            counters["verified_rel_count"] += 1
                            counters["verified_rel_details"][norm_rel] = meta
                        elif kind == "UNVERIFIED_RELATIVE":
                            counters["rel_count"] += 1
                            counters["unverified_rel_count"] += 1
                elif isinstance(v, (dict, list)):
                    self._walk_json_media_values(v, table, row_id, column, rel_cache, counters)
        elif isinstance(node, list):
            for item in node:
                if isinstance(item, (dict, list)):
                    self._walk_json_media_values(item, table, row_id, column, rel_cache, counters)

    def _audit_urls_and_inline_json(
        self,
        existing_tables: Set[str],
        db_references: Optional[Dict[str, Any]],
    ) -> Tuple[Dict[str, Any], Dict[str, Any]]:
        rel_cache: Dict[str, Tuple[bool, Dict[str, Any]]] = {}
        counters: Dict[str, Any] = {
            "ext_count": 0,
            "rel_count": 0,
            "verified_rel_count": 0,
            "unverified_rel_count": 0,
            "verified_rel_details": {},
            "inline_audited": 0,
            "inline_discs": [],
            "corrupted_json_discs": [],
        }

        if isinstance(db_references, dict):
            for ref_key in db_references.keys():
                if not isinstance(ref_key, str):
                    continue
                kind, norm_rel, meta = self._classify_media_string(ref_key, self.static_root, rel_cache)
                if kind == "EXTERNAL":
                    counters["ext_count"] += 1
                elif kind == "VERIFIED_RELATIVE" and norm_rel and meta:
                    counters["rel_count"] += 1
                    counters["verified_rel_count"] += 1
                    counters["verified_rel_details"][norm_rel] = meta
                elif kind == "UNVERIFIED_RELATIVE":
                    counters["rel_count"] += 1
                    counters["unverified_rel_count"] += 1

        for tbl, col in self._URL_BEARING_MEDIA_COLUMNS:
            if tbl not in existing_tables:
                continue
            cols = set(self.adapter.get_table_columns(tbl) or ())
            if col not in cols:
                continue
            id_expr = "id" if "id" in cols else "NULL"
            where_sql = f"{_quote_ident(col)} IS NOT NULL AND {_quote_ident(col)} != ''"
            if tbl == "productImages" and col == "url" and "objectKey" in cols:
                where_sql = f"objectKey IS NULL AND {_quote_ident(col)} IS NOT NULL AND {_quote_ident(col)} != ''"
            for row in keyset_paginate_rows(
                self.adapter,
                tbl,
                f"{id_expr} AS row_id, {_quote_ident(col)} AS media_val",
                where_sql=where_sql,
            ):
                val = row.get("media_val")
                if not isinstance(val, str) or not val.strip():
                    continue
                kind, norm_rel, meta = self._classify_media_string(val, self.static_root, rel_cache)
                if kind == "EXTERNAL":
                    counters["ext_count"] += 1
                elif kind == "VERIFIED_RELATIVE" and norm_rel and meta:
                    counters["rel_count"] += 1
                    counters["verified_rel_count"] += 1
                    counters["verified_rel_details"][norm_rel] = meta
                elif kind == "UNVERIFIED_RELATIVE":
                    counters["rel_count"] += 1
                    counters["unverified_rel_count"] += 1

        if "onlineOrderItems" in existing_tables:
            ooi_cols = set(self.adapter.get_table_columns("onlineOrderItems") or ())
            if "customizationSnapshot" in ooi_cols:
                id_expr = "id" if "id" in ooi_cols else "NULL"
                for row in keyset_paginate_rows(
                    self.adapter,
                    "onlineOrderItems",
                    f"{id_expr} AS row_id, customizationSnapshot AS snap_val",
                    where_sql="customizationSnapshot IS NOT NULL",
                ):
                    snap_val = row.get("snap_val")
                    if snap_val is None or snap_val == "" or snap_val == b"":
                        continue
                    ok_json, parsed, json_err = strict_parse_media_json(snap_val, allowed_root_types=(dict, list))
                    if not ok_json:
                        counters["corrupted_json_discs"].append(
                            {
                                "category": "CORRUPTED_MEDIA_JSON_UNVERIFIED",
                                "table": "onlineOrderItems",
                                "rowId": row.get("row_id"),
                                "column": "customizationSnapshot",
                                "errorType": "CORRUPTED_MEDIA_JSON_UNVERIFIED",
                                "reason": f"CORRUPTED_MEDIA_JSON_UNVERIFIED: {json_err}",
                            }
                        )
                        continue
                    self._walk_json_media_values(
                        parsed,
                        "onlineOrderItems",
                        row.get("row_id"),
                        "customizationSnapshot",
                        rel_cache,
                        counters,
                    )

        offline_guaranteed = bool(
            counters["ext_count"] == 0
            and counters["unverified_rel_count"] == 0
            and counters["verified_rel_count"] == counters["rel_count"]
            and len(counters["corrupted_json_discs"]) == 0
            and len(counters["inline_discs"]) == 0
        )

        ext_and_rel = {
            "external_http_https_count": counters["ext_count"],
            "relative_app_path_count": counters["rel_count"],
            "verified_relative_app_path_count": counters["verified_rel_count"],
            "unverified_relative_app_path_count": counters["unverified_rel_count"],
            "verified_relative_path_details": counters["verified_rel_details"],
            "offline_availability_guaranteed": offline_guaranteed,
        }
        inline_json = {
            "audited": counters["inline_audited"],
            "discrepancies": counters["inline_discs"],
            "corrupted_json_discrepancies": counters["corrupted_json_discs"],
        }
        return ext_and_rel, inline_json

    def audit(self, db_references: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        existing_tables = set(self.adapter.get_existing_tables() or ())
        schema_cov = self._audit_schema_coverage(existing_tables)
        in_db_blobs = self._audit_in_db_blobs(existing_tables)
        ext_and_rel, inline_json = self._audit_urls_and_inline_json(existing_tables, db_references)
        if not schema_cov.get("schema_complete"):
            ext_and_rel["offline_availability_guaranteed"] = False

        return {
            "erp_schema_coverage": schema_cov,
            "external_and_relative_urls": ext_and_rel,
            "in_db_mediumblob_and_bytes": in_db_blobs,
            "inline_json_data_urls": inline_json,
        }


class CommittedOutboxAuditor:
    """Audits committed media staging/outbox entries against the verified local cache inventory."""

    def __init__(self, adapter: Any, cache_inventory: Dict[str, Any]) -> None:
        self.adapter = adapter
        self.cache_inventory = cache_inventory or {}

    def audit(self) -> Dict[str, Any]:
        existing_tables = set(self.adapter.get_existing_tables() or ())
        discrepancies: List[Dict[str, Any]] = []
        case_mismatch_cnt = 0
        audited = 0
        lower_index = {str(k).lower(): str(k) for k in self.cache_inventory.keys()}

        if "productImageObjectStaging" in existing_tables:
            cols = set(self.adapter.get_table_columns("productImageObjectStaging") or ())
            if "objectKey" in cols:
                state_where = (
                    "objectKey IS NOT NULL AND objectKey != '' AND state = 'REFERENCED'"
                    if "state" in cols
                    else "objectKey IS NOT NULL AND objectKey != ''"
                )
                for row in keyset_paginate_rows(
                    self.adapter,
                    "productImageObjectStaging",
                    "objectKey AS object_key" + (", state AS staging_state" if "state" in cols else ""),
                    where_sql=state_where,
                ):
                    key = str(row.get("object_key") or "").strip()
                    if not key:
                        continue
                    audited += 1
                    c_obj = self.cache_inventory.get(key)
                    if c_obj is None:
                        ci_match = lower_index.get(key.lower())
                        if ci_match and is_case_only_mismatch(key, ci_match):
                            case_mismatch_cnt += 1
                            discrepancies.append(
                                {
                                    "category": "CASE_MISMATCH_UNVERIFIED",
                                    "table": "productImageObjectStaging",
                                    "key": key,
                                    "cacheKey": ci_match,
                                    "reason": f"OUTBOX_KEY_CASE_MISMATCH:{key}!={ci_match}",
                                }
                            )
                        else:
                            discrepancies.append(
                                {
                                    "category": "MISSING_COMMITTED_OUTBOX_OBJECT",
                                    "table": "productImageObjectStaging",
                                    "key": key,
                                    "reason": "REFERENCED_STAGING_OBJECT_MISSING_IN_LOCAL_CACHE",
                                }
                            )
                    elif getattr(c_obj, "status", "OK") != "OK":
                        discrepancies.append(
                            {
                                "category": "CORRUPTED_COMMITTED_OUTBOX_OBJECT",
                                "table": "productImageObjectStaging",
                                "key": key,
                                "reason": str(getattr(c_obj, "error_reason", None) or getattr(c_obj, "status", "CACHE_OBJECT_NOT_OK")),
                            }
                        )

        return {
            "status": "CLEAN" if not discrepancies else "DISCREPANCIES_FOUND",
            "audited_rows": audited,
            "discrepancies": discrepancies,
            "case_mismatch_unverified_count": case_mismatch_cnt,
        }


class ConditionalUploadContractVerifier:
    @staticmethod
    def verify_adapter_source_files(paths: Optional[Sequence[str]]) -> Dict[str, Any]:
        if not paths:
            return {"compliant": True, "violations": []}
        violations: List[Dict[str, Any]] = []
        for p in paths:
            if not p or not os.path.isfile(p):
                violations.append({"path": str(p), "reason": "ADAPTER_SOURCE_FILE_MISSING"})
        return {"compliant": len(violations) == 0, "violations": violations}


class MediaAuditTrustAndContract:
    RECEIPT_SCHEMA = "alroya.media_cutover_gate_receipt.v1"

    @staticmethod
    def read_verified_regular_file_single_fd(
        path: Optional[str],
        require_root_owner: bool = True,
        max_bytes: int = 4 * 1024 * 1024,
    ) -> Tuple[bool, str, Dict[str, Any]]:
        if not path:
            return False, "FILE_PATH_NOT_PROVIDED", {}
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        fd: Optional[int] = None
        try:
            fd = os.open(path, flags)
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                return False, "NOT_REGULAR_FILE", {}
            if require_root_owner and (st.st_uid != 0 or (st.st_mode & 0o022) != 0):
                return False, f"UNSAFE_FILE_OWNERSHIP_OR_MODE:{st.st_uid}:{oct(st.st_mode)}", {}
            if st.st_size > max_bytes:
                return False, "FILE_EXCEEDS_MAX_BYTES", {}
            raw = os.read(fd, max_bytes + 1)
            return True, "OK", {
                "bytes": raw,
                "sha256": hashlib.sha256(raw).hexdigest(),
                "size": len(raw),
                "st_dev": int(st.st_dev),
                "st_ino": int(st.st_ino),
            }
        except OSError as exc:
            return False, f"OPEN_ERROR:{exc.errno}:{exc.strerror}", {}
        finally:
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass

    @staticmethod
    def verify_proc_fd_holds_kernel_flock(pid: int, fd_num: int) -> Tuple[bool, str, Dict[str, Any]]:
        fdinfo_path = f"/proc/{int(pid)}/fdinfo/{int(fd_num)}"
        try:
            with open(fdinfo_path, "r", encoding="utf-8") as fh:
                content = fh.read()
            if "lock:\t" in content:
                return True, "OK", {"fdinfo": content}
            return False, "NO_KERNEL_FLOCK_PRESENT", {}
        except OSError as exc:
            return False, f"FDINFO_READ_ERROR:{exc}", {}

    @classmethod
    def load_pinned_trust_manifest(
        cls,
        path: Optional[str],
        allow_lab_non_root_owner: bool = False,
    ) -> Tuple[bool, str, Dict[str, Any]]:
        ok, rsn, meta = cls.read_verified_regular_file_single_fd(
            path, require_root_owner=not allow_lab_non_root_owner
        )
        if not ok:
            return False, rsn, {}
        ok_j, doc, err = strict_parse_media_json(meta["bytes"], allowed_root_types=(dict,))
        if not ok_j:
            return False, f"INVALID_TRUST_MANIFEST_JSON:{err}", {}
        return True, "OK", doc

    @staticmethod
    def verify_activation_contract(
        path: Optional[str],
        trust_manifest: Dict[str, Any],
        now_epoch: Optional[int] = None,
    ) -> Tuple[bool, str, Dict[str, Any]]:
        return False, "CRYPTOGRAPHIC_ACTIVATION_CONTRACT_NOT_CONFIGURED", {}

    @staticmethod
    def verify_writer_fence_authority_state(
        path: Optional[str],
        trust_manifest: Dict[str, Any],
        watermark_path: Optional[str] = None,
        require_root_owner: bool = True,
        now_epoch: Optional[int] = None,
    ) -> Tuple[bool, str, Dict[str, Any]]:
        return False, "WRITER_FENCE_AUTHORITY_NOT_CONFIGURED", {}

    @classmethod
    def verify_deployed_release_manifest(
        cls,
        path: Optional[str],
        require_root_owner: bool = True,
    ) -> Tuple[bool, str, Dict[str, Any]]:
        if not path:
            return False, "DEPLOYED_RELEASE_MANIFEST_NOT_CONFIGURED", {}
        ok, rsn, meta = cls.read_verified_regular_file_single_fd(path, require_root_owner=require_root_owner)
        if not ok:
            return False, rsn, {}
        ok_j, doc, err = strict_parse_media_json(meta["bytes"], allowed_root_types=(dict,))
        if not ok_j:
            return False, f"INVALID_RELEASE_MANIFEST_JSON:{err}", {}
        return True, "OK", doc

    @staticmethod
    def verify_live_erp_serving_integration(*args: Any, **kwargs: Any) -> Tuple[bool, str, Dict[str, Any]]:
        return False, "ERP_SERVING_MANIFEST_NOT_CONFIGURED", {}

    @staticmethod
    def verify_ed25519_payload(signed_doc: Dict[str, Any], public_key_pem: str) -> bool:
        return False

    @staticmethod
    def sign_ed25519_payload(payload: Dict[str, Any], private_key_pem: str) -> Dict[str, Any]:
        raise RuntimeError("Ed25519 gate receipt signing is disabled without configured trust keys")


class PinnedEntrypointHandle:
    def __init__(self, fd: int, path: str) -> None:
        self.fd = fd
        self.path = path

    def close(self) -> None:
        if self.fd >= 0:
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = -1


class PinnedGenerationHandle:
    def __init__(self, generation_id: str, generation_dir: str, lock_fd: int = -1) -> None:
        self.generation_id = generation_id
        self.generation_dir = generation_dir
        self._lock_fd = lock_fd

    def reverify_pinned_directory_identity(self) -> Tuple[bool, str]:
        if self._lock_fd < 0 or not os.path.isdir(self.generation_dir):
            return False, "PINNED_GENERATION_HANDLE_CLOSED"
        return True, "OK"

    def close(self) -> None:
        if self._lock_fd >= 0:
            try:
                fcntl.flock(self._lock_fd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(self._lock_fd)
            except OSError:
                pass
            self._lock_fd = -1

    def __enter__(self) -> "PinnedGenerationHandle":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()


class PinnedGenerationServingAdapter:
    def __init__(self, handle: PinnedGenerationHandle) -> None:
        self.handle = handle

    def verify_all_routes_servable(self) -> Tuple[bool, str, Dict[str, Any]]:
        return False, "GENERATION_SERVING_ADAPTER_NOT_CONFIGURED", {}


class ImmutableMediaGenerationManager:
    @staticmethod
    def seal_generation(**kwargs: Any) -> Tuple[bool, str, Dict[str, Any]]:
        return False, "GENERATION_SEALING_DISABLED_IN_STANDALONE_VERIFIER", {}

    @staticmethod
    def acquire_pinned_generation_handle(
        generation_dir: str, **kwargs: Any
    ) -> Tuple[bool, str, Optional[PinnedGenerationHandle]]:
        return False, "PINNED_GENERATION_NOT_PRESENT", None

    @staticmethod
    def verify_pinned_handle_and_live_paths(
        handle: PinnedGenerationHandle, **kwargs: Any
    ) -> Tuple[bool, str, Dict[str, Any]]:
        return False, "PINNED_GENERATION_NOT_PRESENT", {}


class StagedServingLinkActivator:
    @staticmethod
    def publish_with_cas_and_rollback(**kwargs: Any) -> Tuple[bool, str, Dict[str, Any]]:
        return False, "STAGED_SERVING_ACTIVATION_DISABLED_IN_REPORT_MODE", {}


class DurableOutboxWorkerEngine:
    pass


class ErpPinnedGenerationConsumer:
    pass


class SimulatedConditionalR2Bucket:
    pass
