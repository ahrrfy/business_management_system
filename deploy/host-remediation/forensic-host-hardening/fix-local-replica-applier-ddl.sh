#!/usr/bin/env bash
# fix-local-replica-applier-ddl.sh — معالجة صلاحية DDL المقصورة على erp.* لحساب النسخ المتماثل المحلي
# ('alroya_applier'@'localhost') واستئناف خيط SQL دون المساس بإحداثيات binlog (GTID=OFF) أو super_read_only.
#
# الاستخدام:
#   sudo bash fix-local-replica-applier-ddl.sh --apply
#   sudo bash fix-local-replica-applier-ddl.sh --rollback /var/backups/alroya-replica-applier-<TIMESTAMP>
set -Eeuo pipefail
IFS=$'\n\t'

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf -- "${TMP_DIR}"
}
trap cleanup EXIT

if [[ "${EUID}" -ne 0 ]]; then
  echo "ERROR: Must be executed with sudo / root privileges." >&2
  exit 1
fi

LUKS_MOUNT="/srv/alroya/data"
DOCKER_LOCAL="/usr/local/libexec/alroya-local-server/docker-local.py"
MYSQL_CONTAINER="alroya-local-erp-secure-mysql"
APPLIER_USER="alroya_applier"
APPLIER_HOST="localhost"
TARGET_DB="erp"

if ! findmnt --mountpoint "${LUKS_MOUNT}" >/dev/null 2>&1; then
  echo "ERROR: ${LUKS_MOUNT} is not an active mountpoint; refusing to touch MySQL replica." >&2
  exit 1
fi

if [[ ! -f "${DOCKER_LOCAL}" ]]; then
  echo "ERROR: Missing guarded docker helper: ${DOCKER_LOCAL}" >&2
  exit 1
fi

MODE="--apply"
ROLLBACK_DIR=""
if [[ "${1:-}" == "--rollback" ]]; then
  if [[ -z "${2:-}" ]]; then
    echo "Usage: sudo $0 --rollback /var/backups/alroya-replica-applier-<timestamp>" >&2
    exit 1
  fi
  MODE="--rollback"
  ROLLBACK_DIR="$2"
elif [[ -n "${1:-}" && "${1:-}" != "--apply" ]]; then
  echo "Usage: sudo $0 [--apply | --rollback /var/backups/alroya-replica-applier-<timestamp>]" >&2
  exit 1
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="/var/backups/alroya-replica-applier-${STAMP}"
if [[ "${MODE}" == "--apply" ]]; then
  install -d -o root -g root -m 0700 "${BACKUP_DIR}"
  echo "[INFO] Backup directory initialized at ${BACKUP_DIR}"
fi

READY_FLAG="${TMP_DIR}/replica-ready.flag"

python3 -I -B - "${MODE}" "${BACKUP_DIR}" "${ROLLBACK_DIR}" "${DOCKER_LOCAL}" "${MYSQL_CONTAINER}" "${APPLIER_USER}" "${APPLIER_HOST}" "${TARGET_DB}" "${READY_FLAG}" <<'PY'
import configparser
import json
import os
import pathlib
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

mode, backup_dir_s, rollback_dir_s, docker_local, container, applier_user, applier_host, target_db, ready_flag_s = sys.argv[1:10]
backup_dir = pathlib.Path(backup_dir_s)
rollback_dir = pathlib.Path(rollback_dir_s) if rollback_dir_s else None
ready_flag = pathlib.Path(ready_flag_s)


def docker_cmd(args: list[str], stdin_text: str | None = None, timeout: int = 30) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["/usr/bin/python3", docker_local, *args],
        input=stdin_text,
        stdin=subprocess.DEVNULL if stdin_text is None else None,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


CONTAINER_SQL_RUNNER = r'''
umask 077
CNF="$(mktemp /tmp/.alroya-mysql-admin.XXXXXX)"
chmod 0600 "$CNF"
cleanup_cnf() { rm -f "$CNF"; }
trap cleanup_cnf EXIT INT TERM
IFS= read -r PW_SPEC
SOCK="/var/run/mysqld/mysqld.sock"
[ -S "$SOCK" ] || SOCK="/run/mysqld/mysqld.sock"
{
  printf '[client]\nuser="root"\nsocket="%s"\ndefault-character-set=utf8mb4\n' "$SOCK"
  if [ -n "$PW_SPEC" ]; then
    printf '%s\n' "$PW_SPEC"
  fi
} > "$CNF"
set +e
mysql --defaults-extra-file="$CNF" "$@"
rc=$?
rm -f "$CNF"
exit "$rc"
'''


def format_pw_spec(pw: str | None) -> str:
    if pw is None:
        return ""
    escaped = pw.replace("\\", "\\\\").replace('"', '\\"')
    return f'password="{escaped}"'


def collect_root_password_candidates() -> list[str | None]:
    insp = docker_cmd(["inspect", container])
    if insp.returncode != 0:
        raise SystemExit(f"ERROR: Could not inspect container {container}: {insp.stderr.strip()}")
    info = json.loads(insp.stdout)[0]
    if not info.get("State", {}).get("Running"):
        raise SystemExit(f"ERROR: Container {container} is not running.")

    candidates: list[str | None] = []

    def add_pw(raw: str) -> None:
        for variant in (raw.strip(), raw.rstrip("\r\n")):
            if variant and "\n" not in variant and "\r" not in variant and variant not in candidates:
                candidates.append(variant)

    def parse_secret_or_env_file(path: pathlib.Path) -> None:
        if not path.is_file():
            return
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except OSError:
            return
        for line in lines:
            s = line.strip()
            if not s or s.startswith("#"):
                continue
            if s.startswith("MYSQL_ROOT_PASSWORD="):
                val = s.split("=", 1)[1].strip().strip("\"'")
                add_pw(val)
        if lines and "=" not in lines[0] and not lines[0].lstrip().startswith("["):
            add_pw(lines[0])

    # 1. إعدادات الحاوية المحروسة (MYSQL_ROOT_PASSWORD_FILE أو MYSQL_ROOT_PASSWORD)
    env_map: dict[str, str] = {}
    for item in info.get("Config", {}).get("Env") or []:
        if "=" in item:
            k, v = item.split("=", 1)
            env_map[k] = v

    pw_file_in_container = env_map.get("MYSQL_ROOT_PASSWORD_FILE", "").strip()
    if pw_file_in_container:
        mounts = sorted(
            info.get("Mounts") or [],
            key=lambda m: len(str(m.get("Destination") or "")),
            reverse=True,
        )
        for m in mounts:
            dest = str(m.get("Destination") or "").rstrip("/")
            src = str(m.get("Source") or "")
            if not dest or not src:
                continue
            if pw_file_in_container == dest and pathlib.Path(src).is_file():
                parse_secret_or_env_file(pathlib.Path(src))
            elif pw_file_in_container.startswith(dest + "/"):
                cand_host = pathlib.Path(src) / pw_file_in_container[len(dest) + 1 :]
                parse_secret_or_env_file(cand_host)

        read_in_c = docker_cmd(
            ["exec", container, "/bin/sh", "-eu", "-c", 'head -n 1 "$1"', "_", pw_file_in_container]
        )
        if read_in_c.returncode == 0 and read_in_c.stdout:
            add_pw(read_in_c.stdout.splitlines()[0])

    if env_map.get("MYSQL_ROOT_PASSWORD"):
        add_pw(env_map["MYSQL_ROOT_PASSWORD"])

    # 2. ملف compose المحلي ومسارات الأسرار المرتبطة به
    compose_dir = pathlib.Path("/etc/alroya-local-server")
    compose_file = compose_dir / "mysql-secure.compose.yml"
    if compose_file.is_file():
        try:
            text = compose_file.read_text(encoding="utf-8")
        except OSError:
            text = ""
        for m in re.finditer(r"(/srv/alroya/data/[^\s\"':]+|/etc/alroya[^\s\"':]*)", text):
            p = pathlib.Path(m.group(1))
            if p.is_file() and any(tok in p.name.lower() for tok in ("root", "mysql", "env", "secret", "pass")):
                parse_secret_or_env_file(p)

    # 3. ملفات .cnf المحلية التي تحتوي على user=root
    cnf_paths: list[pathlib.Path] = []
    for base in (pathlib.Path("/etc/alroya"), compose_dir, pathlib.Path("/srv/alroya/data/private")):
        if base.is_dir():
            cnf_paths.extend(sorted(base.glob("*.cnf")))
    for cand in cnf_paths:
        if not cand.is_file():
            continue
        cp = configparser.ConfigParser(interpolation=None)
        try:
            cp.read(cand, encoding="utf-8")
        except Exception:
            continue
        for sec in cp.sections():
            if cp.get(sec, "user", fallback="").strip().strip("\"'") == "root":
                pw = cp.get(sec, "password", fallback="").strip().strip("\"'")
                if pw:
                    add_pw(pw)

    # 4. ملفات سر الجذر الصريحة تحت /srv/alroya/data/private أو /etc/alroya-local-server
    for sec_dir in (pathlib.Path("/srv/alroya/data/private"), compose_dir):
        if not sec_dir.is_dir():
            continue
        for entry in sorted(sec_dir.iterdir()):
            name_l = entry.name.lower()
            if entry.is_file() and "root" in name_l and not name_l.endswith((".yml", ".yaml", ".crt", ".pem", ".pub")):
                parse_secret_or_env_file(entry)

    # 5. تجربة مصادقة المقبس المحلي المباشرة داخل الحاوية كخيار أخير
    candidates.append(None)
    return candidates


def exec_sql_with_pw(pw: str | None, sql: str, extra_flags: list[str] | None = None) -> subprocess.CompletedProcess[str]:
    flags = extra_flags if extra_flags is not None else ["--batch", "--raw", "--skip-column-names"]
    payload = f"{format_pw_spec(pw)}\n{sql}\n"
    return docker_cmd(
        ["exec", "-i", container, "/bin/sh", "-eu", "-c", CONTAINER_SQL_RUNNER, "_", *flags],
        stdin_text=payload,
        timeout=30,
    )


ACTIVE_ROOT_PW: str | None = None
found_auth = False
for candidate_pw in collect_root_password_candidates():
    probe = exec_sql_with_pw(candidate_pw, "SELECT 1;")
    if probe.returncode == 0 and probe.stdout.strip() == "1":
        ACTIVE_ROOT_PW = candidate_pw
        found_auth = True
        break

if not found_auth:
    raise SystemExit("ERROR: Could not authenticate as MySQL root over container Unix socket.")


def run_root_sql(sql: str, extra_flags: list[str] | None = None) -> str:
    proc = exec_sql_with_pw(ACTIVE_ROOT_PW, sql, extra_flags=extra_flags)
    if proc.returncode != 0:
        raise RuntimeError(f"MySQL root command failed (rc={proc.returncode}): {proc.stderr.strip()[:240]}")
    return proc.stdout


def parse_vertical_status(output: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in output.splitlines():
        s = line.strip()
        if not s or s.startswith("*"):
            continue
        if ":" in s:
            k, v = s.split(":", 1)
            out[k.strip()] = v.strip()
    return out


def get_ro_and_pr_flags() -> tuple[int, int, int]:
    raw = run_root_sql(
        "SELECT @@global.read_only, @@global.super_read_only, COALESCE(@@global.partial_revokes, 0);"
    ).strip()
    parts = raw.split("\t")
    return int(parts[0]), int(parts[1]), int(parts[2])


def set_partial_revokes(enabled: bool) -> None:
    val = "ON" if enabled else "OFF"
    try:
        run_root_sql(
            f"SET SESSION sql_log_bin = 0;\nSET GLOBAL super_read_only = OFF;\nSET PERSIST partial_revokes = {val};"
        )
    except RuntimeError:
        run_root_sql(
            f"SET SESSION sql_log_bin = 0;\nSET GLOBAL super_read_only = OFF;\nSET GLOBAL partial_revokes = {val};"
        )


def restore_ro_flags(ro: int, sro: int) -> None:
    stmts = ["SET SESSION sql_log_bin = 0;"]
    if sro == 1:
        stmts.append("SET GLOBAL read_only = ON;")
        stmts.append("SET GLOBAL super_read_only = ON;")
    elif ro == 1:
        stmts.append("SET GLOBAL super_read_only = OFF;")
        stmts.append("SET GLOBAL read_only = ON;")
    else:
        stmts.append("SET GLOBAL super_read_only = OFF;")
        stmts.append("SET GLOBAL read_only = OFF;")
    run_root_sql("\n".join(stmts))


def get_applier_grants() -> list[str]:
    raw = run_root_sql(f"SHOW GRANTS FOR '{applier_user}'@'{applier_host}';")
    return [line.strip() for line in raw.splitlines() if line.strip()]


applier_exists = run_root_sql(
    f"SELECT COUNT(*) FROM mysql.user WHERE User = '{applier_user}' AND Host = '{applier_host}';"
).strip()
if applier_exists != "1":
    raise SystemExit(f"ERROR: Replication applier user '{applier_user}'@'{applier_host}' not found in mysql.user.")


if mode == "--rollback":
    assert rollback_dir is not None
    state_path = rollback_dir / "pre-state.json"
    if not state_path.is_file():
        raise SystemExit(f"ERROR: Missing pre-state.json in {rollback_dir}")
    saved = json.loads(state_path.read_text(encoding="utf-8"))
    orig_ro = int(saved.get("read_only", 1))
    orig_sro = int(saved.get("super_read_only", 1))
    orig_pr = saved.get("partial_revokes")
    saved_grants = [g.rstrip(";") + ";" for g in (saved.get("grants") or []) if g.strip()]
    rb_repl = parse_vertical_status(run_root_sql("SHOW REPLICA STATUS\\G", extra_flags=["--raw"]))
    was_sql_running = rb_repl.get("Replica_SQL_Running") == "Yes"
    if was_sql_running:
        run_root_sql("STOP REPLICA SQL_THREAD;")
    try:
        if any(g.upper().startswith("REVOKE ") for g in saved_grants):
            set_partial_revokes(True)
        sql_lines = [
            "SET SESSION sql_log_bin = 0;",
            "SET GLOBAL super_read_only = OFF;",
            f"REVOKE ALL PRIVILEGES, GRANT OPTION FROM '{applier_user}'@'{applier_host}';",
            *saved_grants,
            "FLUSH NO_WRITE_TO_BINLOG PRIVILEGES;",
        ]
        run_root_sql("\n".join(sql_lines))
        if orig_pr is not None and int(orig_pr) == 0:
            rem_restrictions = run_root_sql(
                "SELECT COUNT(*) FROM mysql.user WHERE CAST(User_attributes AS CHAR) LIKE '%\"Restrictions\"%';"
            ).strip()
            if rem_restrictions == "0":
                set_partial_revokes(False)
    finally:
        restore_ro_flags(orig_ro, orig_sro)
        if was_sql_running:
            run_root_sql("START REPLICA SQL_THREAD;")
    ro_now, sro_now, pr_now = get_ro_and_pr_flags()
    print(
        f"[ROLLBACK] Restored grants for '{applier_user}'@'{applier_host}' "
        f"(read_only={ro_now}, super_read_only={sro_now}, partial_revokes={pr_now})."
    )
    sys.exit(0)

# --apply
cloud_quiesce_flag = pathlib.Path("/run/alroya-ops/cloud-deploy-active")
if cloud_quiesce_flag.exists():
    print("[INFO] Waiting up to 120s for active Cloud deploy quiesce window to finish...")
    q_deadline = time.time() + 120.0
    while time.time() < q_deadline and cloud_quiesce_flag.exists():
        time.sleep(1.5)
    if cloud_quiesce_flag.exists():
        raise SystemExit("ERROR: Cloud deploy quiesce flag (/run/alroya-ops/cloud-deploy-active) still active after 120s.")

orig_ro, orig_sro, orig_pr = get_ro_and_pr_flags()
pre_grants = get_applier_grants()
pre_repl = parse_vertical_status(run_root_sql("SHOW REPLICA STATUS\\G", extra_flags=["--raw"]))
applier_cfg = run_root_sql(
    "SELECT COALESCE(PRIVILEGE_CHECKS_USER, 'NULL'), REQUIRE_ROW_FORMAT "
    "FROM performance_schema.replication_applier_configuration;"
).strip()
tables_priv_rows = run_root_sql(
    f"SELECT Db, Table_name, Table_priv FROM mysql.tables_priv WHERE User = '{applier_user}' AND Host = '{applier_host}';"
).strip()
print(
    f"[INFO] Pre-flight replica ACL state: ro={orig_ro} sro={orig_sro} partial_revokes={orig_pr} "
    f"applier_cfg=[{applier_cfg}] tables_priv=[{tables_priv_rows or 'none'}]"
)

state_file = backup_dir / "pre-state.json"
state_file.write_text(
    json.dumps(
        {
            "applier": f"'{applier_user}'@'{applier_host}'",
            "read_only": orig_ro,
            "super_read_only": orig_sro,
            "partial_revokes": orig_pr,
            "grants": pre_grants,
            "replica_status_before": {
                "Replica_IO_Running": pre_repl.get("Replica_IO_Running"),
                "Replica_SQL_Running": pre_repl.get("Replica_SQL_Running"),
                "Last_SQL_Errno": pre_repl.get("Last_SQL_Errno"),
                "Last_SQL_Error": pre_repl.get("Last_SQL_Error"),
                "Relay_Source_Log_File": pre_repl.get("Relay_Source_Log_File") or pre_repl.get("Relay_Master_Log_File"),
                "Exec_Source_Log_Pos": pre_repl.get("Exec_Source_Log_Pos") or pre_repl.get("Exec_Master_Log_Pos"),
            },
        },
        indent=2,
        ensure_ascii=False,
    )
    + "\n",
    encoding="utf-8",
)
os.chmod(state_file, 0o600)

quarantine_dir = pathlib.Path("/srv/alroya/data/quarantine")
has_quarantine = quarantine_dir.is_dir() and any(quarantine_dir.glob("channel-quarantine-*.json"))
if has_quarantine:
    print(
        f"[WARN] Quarantine marker detected in /srv/alroya/data/quarantine; skipping replica changes and release promotion. Rollback snapshot: {backup_dir}",
        file=sys.stderr,
    )
    sys.exit(75)

pre_log_file = pre_repl.get("Relay_Source_Log_File") or pre_repl.get("Relay_Master_Log_File") or ""
pre_exec_pos = int(pre_repl.get("Exec_Source_Log_Pos") or pre_repl.get("Exec_Master_Log_Pos") or "0")

# المرحلة أ: إيقاف القناة مؤقتاً لتحديث Security_context المخزن، ومنح صلاحيات DDL على `erp`.* مع FLUSH NO_WRITE_TO_BINLOG PRIVILEGES
run_root_sql("STOP REPLICA;")
try:
    grant_phase_a = "\n".join(
        [
            "SET SESSION sql_log_bin = 0;",
            "SET GLOBAL super_read_only = OFF;",
            (
                "GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, CREATE TEMPORARY TABLES, ALTER, INDEX, DROP, "
                f"REFERENCES, CREATE VIEW, SHOW VIEW, TRIGGER, CREATE ROUTINE, ALTER ROUTINE, EXECUTE ON `{target_db}`.* "
                f"TO '{applier_user}'@'{applier_host}';"
            ),
            "FLUSH NO_WRITE_TO_BINLOG PRIVILEGES;",
        ]
    )
    run_root_sql(grant_phase_a)
finally:
    restore_ro_flags(orig_ro, orig_sro)

post_ro, post_sro, _ = get_ro_and_pr_flags()
if (post_ro, post_sro) != (orig_ro, orig_sro):
    raise SystemExit(
        f"ERROR: read_only/super_read_only mismatch after Phase A grant: got {(post_ro, post_sro)}, expected {(orig_ro, orig_sro)}"
    )
print(f"[OK] Phase A: refreshed channel & schema-scoped DDL on `{target_db}`.* (super_read_only={post_sro}).")

run_root_sql("START REPLICA;")
time.sleep(0.4)
phase_a_start = time.time()
phase_a_deadline = phase_a_start + 8.0
need_phase_b = False
while time.time() < phase_a_deadline:
    probe_repl = parse_vertical_status(run_root_sql("SHOW REPLICA STATUS\\G", extra_flags=["--raw"]))
    io_ok = probe_repl.get("Replica_IO_Running") == "Yes"
    sql_ok = probe_repl.get("Replica_SQL_Running") == "Yes"
    errno = int(probe_repl.get("Last_SQL_Errno") or "0")
    cur_file = probe_repl.get("Relay_Source_Log_File") or probe_repl.get("Relay_Master_Log_File") or ""
    cur_pos = int(probe_repl.get("Exec_Source_Log_Pos") or probe_repl.get("Exec_Master_Log_Pos") or "0")
    sbs_raw = probe_repl.get("Seconds_Behind_Source", probe_repl.get("Seconds_Behind_Master", ""))
    if not sql_ok and errno == 1142:
        need_phase_b = True
        print(
            "[INFO] Phase A hit MySQL 8.0.46 MTA Query_log_event sctx->db_access() denial (errno=1142); "
            "applying Phase B (non-admin DDL with partial_revokes protecting `mysql`.*)..."
        )
        break
    if not sql_ok and errno != 0:
        raise SystemExit(
            f"ERROR: Replica SQL stopped in Phase A with errno={errno}: {probe_repl.get('Last_SQL_Error', '')[:240]}"
        )
    if sql_ok and ((cur_file and cur_file != pre_log_file) or cur_pos > pre_exec_pos):
        break
    if io_ok and sql_ok and sbs_raw.isdigit() and int(sbs_raw) == 0 and (time.time() - phase_a_start) >= 2.0:
        break
    time.sleep(0.5)

if need_phase_b:
    # المرحلة ب: معالجة سلوك MySQL 8.0.46 MTA Query_log_event حيث يتحقق check_access من sctx->master_access()
    # عند تطابق Default database مع thd->db()؛ نمنح بتات DDL للكائنات فقط (بلا أي SELECT/INSERT/UPDATE/DELETE عامة
    # وبلا أي صلاحية إدارية)، مع تفعيل partial_revokes وحجب تلك البتات صراحةً عن مخطط النظام `mysql`.*.
    run_root_sql("STOP REPLICA;")
    try:
        set_partial_revokes(True)
        has_mysql_db_grant = (
            run_root_sql(
                f"SELECT COUNT(*) FROM mysql.db WHERE User = '{applier_user}' AND Host = '{applier_host}' AND Db = 'mysql';"
            ).strip()
            != "0"
        )
        phase_b_lines = [
            "SET SESSION sql_log_bin = 0;",
            "SET GLOBAL super_read_only = OFF;",
        ]
        if has_mysql_db_grant:
            phase_b_lines.append(f"REVOKE ALL PRIVILEGES ON `mysql`.* FROM '{applier_user}'@'{applier_host}';")
        phase_b_lines.extend(
            [
                (
                    "GRANT CREATE, CREATE TEMPORARY TABLES, ALTER, INDEX, DROP, REFERENCES, CREATE VIEW, SHOW VIEW, TRIGGER "
                    f"ON *.* TO '{applier_user}'@'{applier_host}';"
                ),
                (
                    "REVOKE CREATE, CREATE TEMPORARY TABLES, ALTER, INDEX, DROP, REFERENCES, CREATE VIEW, SHOW VIEW, TRIGGER "
                    f"ON `mysql`.* FROM '{applier_user}'@'{applier_host}';"
                ),
                "FLUSH NO_WRITE_TO_BINLOG PRIVILEGES;",
            ]
        )
        run_root_sql("\n".join(phase_b_lines))
    finally:
        restore_ro_flags(orig_ro, orig_sro)

    post_ro_b, post_sro_b, post_pr_b = get_ro_and_pr_flags()
    if (post_ro_b, post_sro_b) != (orig_ro, orig_sro) or post_pr_b != 1:
        raise SystemExit(
            f"ERROR: Post-Phase-B flag verification failed: ro={(post_ro_b, post_sro_b)} expected={(orig_ro, orig_sro)} partial_revokes={post_pr_b}"
        )
    post_grants_b = get_applier_grants()
    if not any(re.search(r"^REVOKE\b.*\bON\s+`?MYSQL`?\.\*", g, re.I) for g in post_grants_b):
        raise SystemExit("ERROR: Expected partial revoke on `mysql`.* missing from SHOW GRANTS after Phase B.")
    print(
        f"[OK] Phase B: enabled object-DDL with explicit partial revoke on `mysql`.* "
        f"(read_only={post_ro_b}, super_read_only={post_sro_b}, partial_revokes={post_pr_b})."
    )
    run_root_sql("START REPLICA;")

deadline = time.time() + 45.0
last_repl: dict[str, str] = {}
while time.time() < deadline:
    last_repl = parse_vertical_status(run_root_sql("SHOW REPLICA STATUS\\G", extra_flags=["--raw"]))
    io_ok = last_repl.get("Replica_IO_Running") == "Yes"
    sql_ok = last_repl.get("Replica_SQL_Running") == "Yes"
    errno = int(last_repl.get("Last_SQL_Errno") or "0")
    sbs_raw = last_repl.get("Seconds_Behind_Source", last_repl.get("Seconds_Behind_Master", ""))
    if not sql_ok and errno != 0:
        raise SystemExit(
            f"ERROR: Replica SQL stopped with errno={errno}: {last_repl.get('Last_SQL_Error', '')[:240]}"
        )
    if io_ok and sql_ok and sbs_raw.isdigit() and int(sbs_raw) == 0:
        print(
            f"[OK] Replication caught up cleanly: IO=Yes SQL=Yes Seconds_Behind_Source=0 "
            f"Pos={last_repl.get('Relay_Source_Log_File') or last_repl.get('Relay_Master_Log_File')}:"
            f"{last_repl.get('Exec_Source_Log_Pos') or last_repl.get('Exec_Master_Log_Pos')}"
        )
        break
    time.sleep(1.0)
else:
    raise SystemExit(
        f"ERROR: Replica did not reach 0s lag within 45s: IO={last_repl.get('Replica_IO_Running')} "
        f"SQL={last_repl.get('Replica_SQL_Running')} SBS={last_repl.get('Seconds_Behind_Source')} "
        f"Err={last_repl.get('Last_SQL_Error', '')[:200]}"
    )

# انتظار تحديث مُصدِّر حالة النسخ المتماثل (5s) وغرفة العمليات (:28010 / 30s) قبل استدعاء alroya-autodeploy
telemetry_deadline = time.time() + 65.0
repl_json = pathlib.Path("/run/alroya-db/replication-status.json")
last_telemetry_detail = "uninitialized"
while time.time() < telemetry_deadline:
    exporter_present = repl_json.is_file()
    exporter_ready = False
    exporter_state = "absent"
    if exporter_present:
        try:
            rj = json.loads(repl_json.read_text(encoding="utf-8"))
            exporter_ready = rj.get("sql_running") == "Yes" and rj.get("quarantined") is not True
            exporter_state = f"sql_running={rj.get('sql_running')},quarantined={rj.get('quarantined')}"
        except Exception as exc:
            exporter_ready = False
            exporter_state = f"parse_error={type(exc).__name__}"

    reconciler_reachable = False
    reconciler_ready = False
    reconciler_state = "unprobed"
    try:
        with urllib.request.urlopen("http://127.0.0.1:28010/status", timeout=3) as resp:
            ops = json.loads(resp.read().decode("utf-8"))
        reconciler_reachable = True
        rep = ops.get("replication") or {}
        sp = ops.get("schemaParity") or {}
        reconciler_ready = (
            bool(rep.get("sqlRunning"))
            and rep.get("quarantined") is not True
            and ops.get("quarantined") is not True
            and (
                not ops.get("cloudReachable")
                or (sp.get("migrationsInSync") is not False and sp.get("tablesInSync") is not False)
            )
        )
        reconciler_state = (
            f"sqlRunning={rep.get('sqlRunning')},quarantined={ops.get('quarantined')},"
            f"cloudReachable={ops.get('cloudReachable')},schemaParity={sp}"
        )
    except urllib.error.HTTPError as exc:
        reconciler_reachable = True
        reconciler_state = f"http_error({exc.code})"
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        reconciler_state = f"unreachable({type(exc).__name__})"
    except Exception as exc:
        reconciler_reachable = True
        reconciler_state = f"parse_error({type(exc).__name__})"

    telemetry_ok = (
        (reconciler_ready and (exporter_ready or not exporter_present))
        if reconciler_reachable
        else (exporter_present and exporter_ready)
    )
    last_telemetry_detail = f"exporter[{exporter_state}] reconciler[{reconciler_state}]"
    if telemetry_ok:
        print(f"[OK] Local replication & schema parity telemetry refreshed ({last_telemetry_detail}).")
        ready_flag.write_text("ready\n", encoding="utf-8")
        break
    time.sleep(1.5)
else:
    raise SystemExit(
        f"ERROR: Local replication/schema parity telemetry did not become ready within 65s: {last_telemetry_detail}"
    )
PY

if [[ "${MODE}" == "--apply" ]]; then
  if [[ ! -f "${READY_FLAG}" ]]; then
    echo "ERROR: Replica readiness marker missing; refusing to run alroya-autodeploy.service." >&2
    exit 75
  fi
  if systemctl list-unit-files alroya-autodeploy.service >/dev/null 2>&1; then
    echo "[INFO] Triggering alroya-autodeploy.service to promote staged local release..."
    systemctl start alroya-autodeploy.service
    echo "[OK] alroya-autodeploy.service execution finished."
  fi
  if [[ -f /run/alroya-ops/autodeploy-status.json ]]; then
    cat /run/alroya-ops/autodeploy-status.json
    python3 -I -B - /run/alroya-ops/autodeploy-status.json <<'PYCHECK'
import json
import pathlib
import sys

st = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
state = str(st.get("state") or "")
if state == "ACTIVATION_FAILED_ROLLED_BACK" or state.startswith("WAITING_"):
    raise SystemExit(
        f"ERROR: alroya-autodeploy remained in non-promoted state={state!r} reason={st.get('reason') or st.get('error')}"
    )
PYCHECK
  fi
  echo "[DONE] Local replica applier remediation & promotion completed. Rollback snapshot: ${BACKUP_DIR}"
fi
