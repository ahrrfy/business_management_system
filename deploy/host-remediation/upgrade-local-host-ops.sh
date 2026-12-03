#!/usr/bin/env bash
# Idempotent root remediation script for Alroya local host infrastructure:
# 1. Upgrades /usr/local/libexec/alroya/alroya-lan-https-proxy.mjs to HTTP/2 + HTTP/1.1
#    (http2.createSecureServer({ allowHTTP1: true })) with hop-by-hop header translation.
# 2. Optimizes /usr/local/libexec/alroya/alroya-ops-reconciler.py with a single CTE for
#    inventoryMovements drift checks and binlog-coordinate skip when idle.
# 3. Applies MySQL 8.0 NVMe/observability tuning (innodb_flush_method=O_DIRECT persisted,
#    innodb_io_capacity=2000, innodb_io_capacity_max=4000, innodb_lock_wait_timeout=10,
#    slow_query_log=ON, long_query_time=0.5, and performance_schema SELECT grant).
# 4. Fixes alroya-mdns-alias.service crash loop and raises alroya-binlog-archiver MemoryHigh.
# 5. Installs standalone root-owned /usr/local/libexec/alroya/media-db-audit/outbox_contract_verifier.py
#    and verifies alroya-r2-reconcile.service.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

DRY_RUN=0
if [[ "${1:-}" == "--dry-run" ]]; then
  DRY_RUN=1
fi

if [[ "${DRY_RUN}" -eq 0 && "${EUID}" -ne 0 ]]; then
  echo "ERROR: Run as root (sudo bash deploy/host-remediation/upgrade-local-host-ops.sh) or pass --dry-run." >&2
  exit 1
fi

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="/var/backups/alroya-host-remediation/${TIMESTAMP}"
NODE_BIN="/usr/local/lib/alroya-node/bin/node"
if [[ ! -x "${NODE_BIN}" ]]; then
  NODE_BIN="$(command -v node || true)"
fi

log() {
  printf '[alroya-host-ops] %s\n' "$*"
}

backup_file() {
  local src="$1"
  if [[ -f "${src}" && "${DRY_RUN}" -eq 0 ]]; then
    mkdir -p "${BACKUP_DIR}"
    chmod 0700 "${BACKUP_DIR}"
    local safe_name
    safe_name="$(echo "${src}" | tr '/' '_')"
    cp -a "${src}" "${BACKUP_DIR}/${safe_name}"
  fi
}

# ---------------------------------------------------------------------------
# 1. Upgrade LAN HTTPS proxy to HTTP/2 + HTTP/1.1 multiplexing
# ---------------------------------------------------------------------------
upgrade_lan_https_proxy() {
  local target="/usr/local/libexec/alroya/alroya-lan-https-proxy.mjs"
  if [[ ! -f "${target}" ]]; then
    log "SKIP: ${target} not present on this host."
    return 0
  fi

  if grep -q "createSecureServer" "${target}"; then
    log "OK: ${target} already uses http2.createSecureServer."
    return 0
  fi

  log "Patching ${target} for HTTP/2 + HTTP/1.1 (allowHTTP1: true)..."
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    return 0
  fi

  backup_file "${target}"
  local tmp="${target}.candidate.$$.mjs"
  python3 - "${target}" "${tmp}" <<'PY'
import pathlib
import sys

src = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")

if 'import http2 from "node:http2";' not in src:
    src = src.replace(
        'import https from "node:https";\n',
        'import https from "node:https";\nimport http2 from "node:http2";\n',
        1,
    )

old_sanitize = """  for (const [key, val] of Object.entries(reqHeaders || {})) {
    const lower = key.toLowerCase();
    if (STRIPPED_CLIENT_HEADERS.has(lower) || val === undefined) {
      continue;
    }
    if (isSse && lower === "connection") {
      continue;
    }
    sanitized[key] = val;
  }"""

new_sanitize = """  const hopByHop = new Set([
    "connection",
    "keep-alive",
    "transfer-encoding",
    "upgrade",
    "proxy-connection",
    "http2-settings",
  ]);
  for (const [key, val] of Object.entries(reqHeaders || {})) {
    const lower = key.toLowerCase();
    if (
      lower.startsWith(":") ||
      hopByHop.has(lower) ||
      STRIPPED_CLIENT_HEADERS.has(lower) ||
      val === undefined
    ) {
      continue;
    }
    sanitized[key] = val;
  }
  sanitized["host"] = safeHost;"""

if old_sanitize not in src:
    raise SystemExit("Expected buildSanitizedUpstreamHeaders block not found in proxy")
src = src.replace(old_sanitize, new_sanitize, 1)

old_server = """const opts = {
  key: fs.readFileSync(KEY_PATH),
  cert: fs.readFileSync(CERT_PATH),
  minVersion: "TLSv1.2",
};

const server = https.createServer(opts, (req, res) => {
  const safeHost = resolveSafeHost(req.headers.host);"""

new_server = """const opts = {
  key: fs.readFileSync(KEY_PATH),
  cert: fs.readFileSync(CERT_PATH),
  minVersion: "TLSv1.2",
  allowHTTP1: true,
};

const server = http2.createSecureServer(opts, (req, res) => {
  const safeHost = resolveSafeHost(req.headers[":authority"] || req.headers.host);"""

if old_server not in src:
    raise SystemExit("Expected https.createServer block not found in proxy")
src = src.replace(old_server, new_server, 1)

src = src.replace(
    "const remoteIp = normalizeClientIp(req.socket.remoteAddress);",
    "const remoteIp = normalizeClientIp(req.socket?.remoteAddress || req.stream?.session?.socket?.remoteAddress);",
    1,
)

old_resp = """      const respHeaders = { ...proxyRes.headers };
      delete respHeaders["x-powered-by"];"""

new_resp = """      const respHeaders = { ...proxyRes.headers };
      delete respHeaders["x-powered-by"];
      if (req.httpVersionMajor >= 2) {
        delete respHeaders["connection"];
        delete respHeaders["keep-alive"];
        delete respHeaders["transfer-encoding"];
        delete respHeaders["upgrade"];
        delete respHeaders["proxy-connection"];
      }"""

if old_resp not in src:
    raise SystemExit("Expected respHeaders block not found in proxy")
src = src.replace(old_resp, new_resp, 1)

pathlib.Path(sys.argv[2]).write_text(src, encoding="utf-8")
PY

  chown root:root "${tmp}"
  chmod 0644 "${tmp}"
  if [[ -n "${NODE_BIN}" ]]; then
    "${NODE_BIN}" --check "${tmp}"
  fi
  mv -f "${tmp}" "${target}"
  systemctl reload-or-restart alroya-lan-https.service
  log "OK: Reloaded alroya-lan-https.service with HTTP/2 ALPN enabled."
}

# ---------------------------------------------------------------------------
# 2. Optimize alroya-ops-reconciler.py (single CTE + binlog-position skip)
# ---------------------------------------------------------------------------
upgrade_ops_reconciler() {
  local target="/usr/local/libexec/alroya/alroya-ops-reconciler.py"
  if [[ ! -f "${target}" ]]; then
    log "SKIP: ${target} not present on this host."
    return 0
  fi

  if grep -q "WITH im AS (" "${target}" && grep -q "_last_binlog_coords" "${target}"; then
    log "OK: ${target} already has CTE + binlog-position skip."
    return 0
  fi

  log "Patching ${target} with single CTE and binlog-position skip..."
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    return 0
  fi

  backup_file "${target}"
  local tmp="${target}.candidate.$$.py"
  python3 - "${target}" "${tmp}" <<'PY'
import pathlib
import sys

src = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")

old_sql = '''                cur.execute(
                    """
                    SELECT
                      COALESCE(bs.branchId, im.branchId) AS branchId,
                      COALESCE(bs.variantId, im.variantId) AS variantId,
                      CAST(COALESCE(bs.quantity, 0) AS CHAR) AS branchStockQty,
                      CAST(COALESCE(im.ledgerQty, 0) AS CHAR) AS ledgerQty
                    FROM branchStock bs
                    LEFT JOIN (
                      SELECT branchId, variantId, SUM(signedDelta) AS ledgerQty
                      FROM inventoryMovements
                      GROUP BY branchId, variantId
                    ) im ON bs.branchId = im.branchId AND bs.variantId = im.variantId
                    WHERE COALESCE(bs.quantity, 0) <> COALESCE(im.ledgerQty, 0)
                    UNION
                    SELECT
                      im.branchId AS branchId,
                      im.variantId AS variantId,
                      '0' AS branchStockQty,
                      CAST(im.ledgerQty AS CHAR) AS ledgerQty
                    FROM (
                      SELECT branchId, variantId, SUM(signedDelta) AS ledgerQty
                      FROM inventoryMovements
                      GROUP BY branchId, variantId
                    ) im
                    LEFT JOIN branchStock bs ON bs.branchId = im.branchId AND bs.variantId = im.variantId
                    WHERE bs.branchId IS NULL AND im.ledgerQty <> 0
                    LIMIT 200
                    """
                )'''

new_sql = '''                cur.execute(
                    """
                    WITH im AS (
                      SELECT branchId, variantId, SUM(signedDelta) AS ledgerQty
                      FROM inventoryMovements
                      GROUP BY branchId, variantId
                    )
                    SELECT
                      bs.branchId AS branchId,
                      bs.variantId AS variantId,
                      CAST(COALESCE(bs.quantity, 0) AS CHAR) AS branchStockQty,
                      CAST(COALESCE(im.ledgerQty, 0) AS CHAR) AS ledgerQty
                    FROM branchStock bs
                    LEFT JOIN im ON bs.branchId = im.branchId AND bs.variantId = im.variantId
                    WHERE COALESCE(bs.quantity, 0) <> COALESCE(im.ledgerQty, 0)
                    UNION ALL
                    SELECT
                      im.branchId AS branchId,
                      im.variantId AS variantId,
                      '0' AS branchStockQty,
                      CAST(im.ledgerQty AS CHAR) AS ledgerQty
                    FROM im
                    LEFT JOIN branchStock bs ON bs.branchId = im.branchId AND bs.variantId = im.variantId
                    WHERE bs.branchId IS NULL AND im.ledgerQty <> 0
                    LIMIT 200
                    """
                )'''

if "WITH im AS (" not in src:
    if old_sql not in src:
        raise SystemExit("Expected stock drift SQL block not found in reconciler")
    src = src.replace(old_sql, new_sql, 1)

helper_method = '''    def _read_local_binlog_coords(self, local_cfg: Dict[str, Any]) -> Optional[str]:
        try:
            conn = _connect_mysql(local_cfg)
            try:
                with conn.cursor() as cur:
                    cur.execute("SHOW MASTER STATUS")
                    m = cur.fetchone() or {}
                    cur.execute("SHOW REPLICA STATUS")
                    r = cur.fetchone() or {}
                    return f"{m.get('File')}:{m.get('Position')}|{r.get('Source_Log_File')}:{r.get('Exec_Source_Log_Pos')}"
            finally:
                conn.close()
        except Exception:
            return None

    def _query_schema_stats('''

if "_read_local_binlog_coords" not in src:
    src = src.replace("    def _query_schema_stats(", helper_method, 1)

old_gate = """        if not local_cfg or pymysql is None:
            return

        local_stats = self._query_table_stats(local_cfg)"""

new_gate = """        if not local_cfg or pymysql is None:
            return

        now_ts = time.time()
        coords = self._read_local_binlog_coords(local_cfg)
        last_coords = getattr(self, "_last_binlog_coords", None)
        last_full_at = getattr(self, "_last_full_scan_at", 0.0)
        if (
            coords is not None
            and coords == last_coords
            and rep_state == "IN_SYNC"
            and len(self._stock_drift) == 0
            and self._cloud_reachable is True
            and (now_ts - last_full_at) < 900.0
        ):
            self._last_parity_at = now_ts
            return

        local_stats = self._query_table_stats(local_cfg)
        self._last_binlog_coords = coords
        self._last_full_scan_at = now_ts"""

if "_last_binlog_coords" not in src:
    if old_gate not in src:
        raise SystemExit("Expected _run_mysql_parity_pass entry block not found in reconciler")
    src = src.replace(old_gate, new_gate, 1)

pathlib.Path(sys.argv[2]).write_text(src, encoding="utf-8")
PY

  chown root:root "${tmp}"
  chmod 0755 "${tmp}"
  python3 -m py_compile "${tmp}"
  mv -f "${tmp}" "${target}"
  systemctl restart alroya-ops-reconciler.service
  log "OK: Restarted alroya-ops-reconciler.service with CTE + binlog-coordinate skip."
}

# ---------------------------------------------------------------------------
# 3. Fix alroya-mdns-alias.service and alroya-binlog-archiver MemoryHigh
# ---------------------------------------------------------------------------
fix_systemd_aux_units() {
  local mdns_helper="/usr/local/libexec/alroya/alroya-mdns-publish.sh"
  local mdns_dropin_dir="/etc/systemd/system/alroya-mdns-alias.service.d"
  local mdns_dropin="${mdns_dropin_dir}/99-fix-exec.conf"
  local archiver_limits="/etc/systemd/system/alroya-binlog-archiver.service.d/99-limits.conf"

  log "Configuring alroya-mdns-alias and alroya-binlog-archiver systemd drop-ins..."
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    return 0
  fi

  if [[ -f "/etc/systemd/system/alroya-mdns-alias.service" ]]; then
    install -d -o root -g root -m 0755 /usr/local/libexec/alroya
    cat > "${mdns_helper}.tmp.$$" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
IP=""
while read -r _idx _ifname _fam cidr _rest; do
  if [[ -n "${cidr:-}" ]]; then
    IP="${cidr%%/*}"
    break
  fi
done < <(ip -4 -o addr show scope global 2>/dev/null || true)
exec /usr/bin/avahi-publish -a -R alarabiya-server.local "${IP:-192.168.100.135}"
SH
    chown root:root "${mdns_helper}.tmp.$$"
    chmod 0755 "${mdns_helper}.tmp.$$"
    bash -n "${mdns_helper}.tmp.$$"
    mv -f "${mdns_helper}.tmp.$$" "${mdns_helper}"

    install -d -o root -g root -m 0755 "${mdns_dropin_dir}"
    backup_file "${mdns_dropin}"
    cat > "${mdns_dropin}.tmp.$$" <<'EOF'
[Service]
DynamicUser=no
User=nobody
Group=nogroup
ExecStart=
ExecStart=/usr/local/libexec/alroya/alroya-mdns-publish.sh
RestartSec=15s
EOF
    chown root:root "${mdns_dropin}.tmp.$$"
    chmod 0644 "${mdns_dropin}.tmp.$$"
    mv -f "${mdns_dropin}.tmp.$$" "${mdns_dropin}"
  fi

  if [[ -d "/etc/systemd/system/alroya-binlog-archiver.service.d" ]]; then
    backup_file "${archiver_limits}"
    cat > "${archiver_limits}.tmp.$$" <<'EOF'
[Service]
MemoryHigh=1536M
MemoryMax=2G
IOSchedulingClass=best-effort
IOSchedulingPriority=5
EOF
    chown root:root "${archiver_limits}.tmp.$$"
    chmod 0644 "${archiver_limits}.tmp.$$"
    mv -f "${archiver_limits}.tmp.$$" "${archiver_limits}"
  fi

  systemctl daemon-reload
  if systemctl is-enabled --quiet alroya-mdns-alias.service 2>/dev/null; then
    systemctl restart alroya-mdns-alias.service || true
  fi
  log "OK: Reloaded systemd drop-ins for mDNS alias and binlog archiver."
}

# ---------------------------------------------------------------------------
# 4. Apply MySQL 8.0 NVMe & observability tuning
# ---------------------------------------------------------------------------
tune_local_mysql() {
  local container="${DB_CONTAINER:-}"
  log "Applying MySQL 8.0 persisted parameters (O_DIRECT, io_capacity=2000, slow_query_log=ON)..."
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    return 0
  fi

  local sql_cmds
  sql_cmds="$(cat <<'SQL'
SET PERSIST innodb_io_capacity = 2000;
SET PERSIST innodb_io_capacity_max = 4000;
SET PERSIST innodb_lock_wait_timeout = 10;
SET PERSIST long_query_time = 0.5;
SET PERSIST slow_query_log = ON;
SET PERSIST_ONLY innodb_flush_method = 'O_DIRECT';
SET SESSION sql_log_bin = 0;
GRANT SELECT ON `performance_schema`.* TO 'erp_app'@'%';
FLUSH PRIVILEGES;
SQL
)"

  for cnf in /etc/alroya/mysql-local.cnf /etc/alroya/mysql-client.cnf /root/.my.cnf; do
    if [[ -f "${cnf}" ]] && command -v mysql >/dev/null 2>&1; then
      if mysql --defaults-extra-file="${cnf}" <<< "${sql_cmds}" 2>/dev/null; then
        log "OK: Applied MySQL 8.0 tuning via ${cnf}."
        return 0
      fi
    fi
  done

  if [[ -z "${container}" ]] && command -v docker >/dev/null 2>&1; then
    container="$(docker ps --format '{{.Names}}' | grep -E 'mysql' | head -n 1 || true)"
  fi

  if [[ -n "${container}" ]]; then
    if docker exec -i "${container}" mysql --defaults-file=/root/.my.cnf -uroot <<< "${sql_cmds}" 2>/dev/null \
      || docker exec -i "${container}" mysql -uroot <<< "${sql_cmds}" 2>/dev/null; then
      log "OK: Applied MySQL 8.0 tuning on container ${container}."
      return 0
    fi
  fi

  log "WARN: Could not connect to MySQL root non-interactively; run SQL tuning manually when credentials are mounted."
}

# ---------------------------------------------------------------------------
# 5. Install standalone outbox_contract_verifier.py for alroya-r2-reconcile
# ---------------------------------------------------------------------------
install_r2_reconcile_verifier() {
  local audit_dir="/usr/local/libexec/alroya/media-db-audit"
  local audit_script="${audit_dir}/alroya-media-db-audit.py"
  local target="${audit_dir}/outbox_contract_verifier.py"
  local src="${SCRIPT_DIR}/outbox_contract_verifier.py"

  if [[ ! -d "${audit_dir}" || ! -f "${audit_script}" ]]; then
    log "SKIP: ${audit_script} not present on this host."
    return 0
  fi

  if [[ ! -f "${src}" ]]; then
    log "WARN: Companion source ${src} not found."
    return 0
  fi

  if [[ -f "${target}" && ! -L "${target}" ]] && cmp -s "${src}" "${target}"; then
    log "OK: ${target} is already installed and up to date."
  else
    log "Installing standalone ${target} (root:root, 0644)..."
    if [[ "${DRY_RUN}" -eq 1 ]]; then
      return 0
    fi
    backup_file "${target}"
    local tmp_target="${target}.tmp.$$"
    install -o root -g root -m 0644 "${src}" "${tmp_target}"
    python3 -I -B -m py_compile "${tmp_target}"
    rm -rf "${audit_dir}/__pycache__"
    mv -f "${tmp_target}" "${target}"
    chown root:root "${target}"
    chmod 0644 "${target}"
    log "OK: Installed ${target}."
  fi

  if [[ "${DRY_RUN}" -eq 0 ]] && systemctl list-unit-files alroya-r2-reconcile.service >/dev/null 2>&1; then
    systemctl reset-failed alroya-r2-reconcile.service 2>/dev/null || true
    if systemctl start alroya-r2-reconcile.service; then
      log "OK: alroya-r2-reconcile.service completed cleanly."
    else
      log "WARN: alroya-r2-reconcile.service exited non-zero; inspect journalctl -u alroya-r2-reconcile.service."
    fi
  fi
}

upgrade_lan_https_proxy
upgrade_ops_reconciler
fix_systemd_aux_units
tune_local_mysql
install_r2_reconcile_verifier
log "Completed local host remediation successfully."
