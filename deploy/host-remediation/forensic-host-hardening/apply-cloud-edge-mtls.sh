#!/usr/bin/env bash
# apply-cloud-edge-mtls.sh — تفعيل mTLS الصارم للأصل الإداري srv1548487.hstgr.cloud
# وشهادة Custom Origin Pull CA الخاصة بالنطاق لـ nginx-public.conf على VPS السحابي.
set -Eeuo pipefail
IFS=$'\n\t'

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf -- "${TMP_DIR}"
}
trap cleanup EXIT

if [[ "${EUID}" -ne 0 ]]; then
  echo "ERROR: Must be executed as root on the cloud VPS." >&2
  exit 1
fi

NGINX_CERTS_DIR="/etc/nginx/certs"
NGINX_SNIPPETS_DIR="/etc/nginx/snippets"
ADMIN_SITE_CONF="${NGINX_ADMIN_CONF:-/etc/nginx/sites-available/alroya-erp.conf}"
PUBLIC_SITE_CONF="${NGINX_PUBLIC_CONF:-/etc/nginx/sites-available/alroya-public.conf}"
ADMIN_CA_DEST="${NGINX_CERTS_DIR}/alroya-admin-origin-pull-ca.pem"
PUBLIC_CUSTOM_CA_DEST="${NGINX_CERTS_DIR}/alarabiya-custom-origin-pull-ca.pem"
MTLS_SNIPPET_DEST="${NGINX_SNIPPETS_DIR}/alroya-erp-mtls.conf"

rollback_mtls() {
  local bdir="$1"
  if [[ ! -d "${bdir}" ]]; then
    echo "ERROR: Backup directory not found: ${bdir}" >&2
    exit 1
  fi
  echo "[ROLLBACK] Restoring cloud Nginx mTLS configuration from ${bdir}..."
  [[ -f "${bdir}/admin.conf" ]] && install -o root -g root -m 0644 "${bdir}/admin.conf" "${ADMIN_SITE_CONF}"
  [[ -f "${bdir}/public.conf" ]] && install -o root -g root -m 0644 "${bdir}/public.conf" "${PUBLIC_SITE_CONF}"
  [[ -f "${bdir}/alroya-erp-mtls.conf" ]] && install -o root -g root -m 0644 "${bdir}/alroya-erp-mtls.conf" "${MTLS_SNIPPET_DEST}"
  nginx -t
  systemctl reload nginx
  echo "[ROLLBACK] Cloud Nginx restored and reloaded."
}

if [[ "${1:-}" == "--rollback" ]]; then
  if [[ -z "${2:-}" ]]; then
    echo "Usage: sudo $0 --rollback /var/backups/alroya-cloud-mtls-<timestamp>" >&2
    exit 1
  fi
  rollback_mtls "$2"
  exit 0
fi

ADMIN_CA_SRC="${1:-${ADMIN_ORIGIN_PULL_CA_PEM:-}}"
PUBLIC_CA_SRC="${2:-${PUBLIC_CUSTOM_ORIGIN_PULL_CA_PEM:-}}"

if [[ -z "${ADMIN_CA_SRC}" || ! -f "${ADMIN_CA_SRC}" ]]; then
  echo "Usage: sudo $0 </path/to/admin-origin-pull-ca.pem> </path/to/public-custom-origin-pull-ca.pem>" >&2
  exit 1
fi
if [[ -z "${PUBLIC_CA_SRC}" || ! -f "${PUBLIC_CA_SRC}" ]]; then
  echo "Usage: sudo $0 </path/to/admin-origin-pull-ca.pem> </path/to/public-custom-origin-pull-ca.pem>" >&2
  exit 1
fi

# التحقق المسبق من صلاحية شهادات CA بصيغة X.509 PEM
openssl x509 -in "${ADMIN_CA_SRC}" -noout >/dev/null
openssl x509 -in "${PUBLIC_CA_SRC}" -noout >/dev/null

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="/var/backups/alroya-cloud-mtls-${STAMP}"
install -d -o root -g root -m 0700 "${BACKUP_DIR}"
install -d -o root -g root -m 0755 "${NGINX_CERTS_DIR}" "${NGINX_SNIPPETS_DIR}"

[[ -f "${ADMIN_SITE_CONF}" ]] && cp -a "${ADMIN_SITE_CONF}" "${BACKUP_DIR}/admin.conf"
[[ -f "${PUBLIC_SITE_CONF}" ]] && cp -a "${PUBLIC_SITE_CONF}" "${BACKUP_DIR}/public.conf"
[[ -f "${MTLS_SNIPPET_DEST}" ]] && cp -a "${MTLS_SNIPPET_DEST}" "${BACKUP_DIR}/alroya-erp-mtls.conf"

install -o root -g root -m 0644 "${ADMIN_CA_SRC}" "${ADMIN_CA_DEST}"
install -o root -g root -m 0644 "${PUBLIC_CA_SRC}" "${PUBLIC_CUSTOM_CA_DEST}"
install -o root -g root -m 0644 "${SCRIPT_DIR}/nginx-erp-mtls.snippet.conf" "${MTLS_SNIPPET_DEST}"

python3 - "${ADMIN_SITE_CONF}" "${PUBLIC_SITE_CONF}" <<'PY'
import os
import pathlib
import stat
import sys
import tempfile

admin_conf = pathlib.Path(sys.argv[1])
public_conf = pathlib.Path(sys.argv[2])

SNIPPET_INC = "    include snippets/alroya-erp-mtls.conf;"
CUSTOM_PUBLIC_CA = "    ssl_client_certificate /etc/nginx/certs/alarabiya-custom-origin-pull-ca.pem;"


def atomic_write_same_dir(dest: pathlib.Path, content: str, default_mode: int = 0o644) -> None:
    uid, gid, mode = 0, 0, default_mode
    if dest.exists():
        st = dest.stat()
        uid, gid, mode = st.st_uid, st.st_gid, stat.S_IMODE(st.st_mode)
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=dest.parent,
            prefix=f".{dest.name}.",
            suffix=".tmp",
            delete=False,
        ) as fh:
            tmp_path = pathlib.Path(fh.name)
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.chown(tmp_path, uid, gid)
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, dest)
        dir_fd = os.open(dest.parent, os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    except BaseException:
        if tmp_path is not None and tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


if admin_conf.is_file():
    orig = admin_conf.read_text(encoding="utf-8")
    txt = orig
    if "alroya-erp-mtls.conf" not in txt and "ssl_verify_client on;" not in txt:
        anchor = "    include snippets/alroya-proxy-secret.conf;"
        if anchor not in txt:
            raise SystemExit(f"Expected anchor not found in {admin_conf}")
        txt = txt.replace(anchor, f"{SNIPPET_INC}\n\n{anchor}", 1)
    if txt != orig:
        atomic_write_same_dir(admin_conf, txt)

if public_conf.is_file():
    orig = public_conf.read_text(encoding="utf-8")
    txt = orig
    old_ca = "    ssl_client_certificate /etc/nginx/certs/cloudflare-origin-pull-ca.pem;"
    if old_ca in txt:
        txt = txt.replace(old_ca, CUSTOM_PUBLIC_CA, 1)
    elif "alarabiya-custom-origin-pull-ca.pem" not in txt:
        raise SystemExit(f"Expected ssl_client_certificate directive not found in {public_conf}")
    if "ssl_verify_client on;" not in txt:
        txt = txt.replace(CUSTOM_PUBLIC_CA, f"{CUSTOM_PUBLIC_CA}\n    ssl_verify_client on;", 1)
    if txt != orig:
        atomic_write_same_dir(public_conf, txt)
PY

if ! nginx -t; then
  echo "[ERROR] nginx -t failed; rolling back automatically..." >&2
  rollback_mtls "${BACKUP_DIR}"
  exit 1
fi

systemctl reload nginx
echo "[DONE] Cloud Edge mTLS active on admin & public origins. Backup: ${BACKUP_DIR}"
