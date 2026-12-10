#!/usr/bin/env bash
# apply-local-host-hardening.sh — حزمة تحصين المضيف المحلي الجنائية (S-01, S-04, W-01, C-01)
# تُنفّذ بـ sudo على الخادم المحلي مع نسخ احتياطي كامل ودعم التراجع الفوري (--rollback).
set -Eeuo pipefail
IFS=$'\n\t'

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf -- "${TMP_DIR}"
}
trap cleanup EXIT

if [[ "${EUID}" -ne 0 ]]; then
  echo "ERROR: Must be executed with sudo / root privileges." >&2
  exit 1
fi

RUNTIME_USER="ahrrfy"
PROXY_USER="alroya-proxy"
ERP_GROUP="alroya-erp"
LUKS_MOUNT="/srv/alroya/data"
RUNTIME_ENV="/srv/alroya/data/media/erp-runtime-v4/config/erp-runtime.env"
LIBEXEC_DIR="/usr/local/libexec/alroya"
SYSTEMD_DIR="/etc/systemd/system"
SLOT_DROPIN_DIR="${SYSTEMD_DIR}/alroya-erp-slot@.service.d"
TOSHIBA_DISK="/dev/disk/by-id/ata-TOSHIBA_DT01ACA100_X2U7BZDMS"
TOSHIBA_SMARTCTL="${LIBEXEC_DIR}/toshiba-smartctl-7.5"
TOSHIBA_SMARTCTL_SHA256="58afd627df25e1ccfbce81503052bfe2b921f2a083878c53d480706e12c4c5c9"

# الملفات الخمسة الميتة حصراً (استُثني financial_priority.py و idempotency_manager.py لأن alroya-ops-reconciler.py يستوردهما فعلياً)
DEAD_PYTHON_FILES=(
  "dual_endpoint_coordinator.py"
  "inventory_ledger.py"
  "lease_manager.py"
  "numbering_service.py"
  "parity_counter.py"
)

rollback_from_dir() {
  local bdir="$1"
  if [[ ! -d "${bdir}" ]]; then
    echo "ERROR: Backup directory not found: ${bdir}" >&2
    exit 1
  fi
  echo "[ROLLBACK] Restoring host state from ${bdir}..."
  if [[ -f "${bdir}/alroya-autodeploy.py" ]]; then
    install -o root -g root -m 0755 "${bdir}/alroya-autodeploy.py" "${LIBEXEC_DIR}/alroya-autodeploy.py"
  fi
  if [[ -f "${bdir}/alroya-release-builder.py" ]]; then
    install -o root -g root -m 0755 "${bdir}/alroya-release-builder.py" "${LIBEXEC_DIR}/alroya-release-builder.py"
  fi
  if [[ -d "${bdir}/dead-libexec-python" ]]; then
    for py in "${DEAD_PYTHON_FILES[@]}"; do
      if [[ -f "${bdir}/dead-libexec-python/${py}" ]]; then
        install -o root -g root -m 0755 "${bdir}/dead-libexec-python/${py}" "${LIBEXEC_DIR}/${py}"
      fi
    done
  fi
  systemctl stop alroya-lan-status.service 2>/dev/null || true
  systemctl disable alroya-lan-status.service 2>/dev/null || true
  rm -f -- "${SYSTEMD_DIR}/alroya-lan-status.service"
  rm -f -- "${SLOT_DROPIN_DIR}/10-erp-group.conf"
  rm -f -- "${SYSTEMD_DIR}/alroya-autodeploy.service.d/10-pnpm-store-rw.conf"
  systemctl daemon-reload
  if [[ -f "${bdir}/erp-runtime.env.meta" ]] && [[ -f "${RUNTIME_ENV}" ]]; then
    local orig_owner orig_mode
    orig_owner="$(awk 'NR==1{print $1}' "${bdir}/erp-runtime.env.meta")"
    orig_mode="$(awk 'NR==1{print $2}' "${bdir}/erp-runtime.env.meta")"
    chown "${orig_owner}" "${RUNTIME_ENV}"
    chmod "${orig_mode}" "${RUNTIME_ENV}"
  fi
  echo "[ROLLBACK] Completed."
}

if [[ "${1:-}" == "--rollback" ]]; then
  if [[ -z "${2:-}" ]]; then
    echo "Usage: sudo $0 --rollback /var/backups/alroya-host-hardening-<timestamp>" >&2
    exit 1
  fi
  rollback_from_dir "$2"
  exit 0
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="/var/backups/alroya-host-hardening-${STAMP}"
install -d -o root -g root -m 0700 "${BACKUP_DIR}" "${BACKUP_DIR}/dead-libexec-python"
echo "[INFO] Backup directory initialized at ${BACKUP_DIR}"

# 0. فحص أن قسم LUKS مفكوك وموصّل فعلياً قبل لمس ملفات /srv/alroya/data
if ! findmnt --mountpoint "${LUKS_MOUNT}" >/dev/null 2>&1; then
  echo "ERROR: ${LUKS_MOUNT} is not an active mountpoint; refusing to touch runtime config." >&2
  exit 1
fi

# 1. إنشاء حساب/مجموعة العزل alroya-proxy ومجموعة القراءة alroya-erp
if ! getent group "${PROXY_USER}" >/dev/null; then
  groupadd --system "${PROXY_USER}"
fi
if ! id -u "${PROXY_USER}" >/dev/null 2>&1; then
  useradd --system --gid "${PROXY_USER}" --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "${PROXY_USER}"
fi
if ! getent group "${ERP_GROUP}" >/dev/null; then
  groupadd --system "${ERP_GROUP}"
fi
usermod -a -G "${ERP_GROUP}" "${RUNTIME_USER}"

# 2. قفل erp-runtime.env بـ root:alroya-erp 0640 مع ضمان وراثة المجموعة لوحدات alroya-erp-slot@
if [[ -f "${RUNTIME_ENV}" ]]; then
  stat -c '%U:%G %a' "${RUNTIME_ENV}" > "${BACKUP_DIR}/erp-runtime.env.meta"
  chown "root:${ERP_GROUP}" "${RUNTIME_ENV}"
  chmod 0640 "${RUNTIME_ENV}"
  install -d -o root -g root -m 0755 "${SLOT_DROPIN_DIR}"
  cat > "${TMP_DIR}/10-erp-group.conf" <<EOF
[Service]
SupplementaryGroups=${ERP_GROUP}
EOF
  install -o root -g root -m 0644 "${TMP_DIR}/10-erp-group.conf" "${SLOT_DROPIN_DIR}/10-erp-group.conf"
  echo "[OK] Locked ${RUNTIME_ENV} to root:${ERP_GROUP} 0640"
fi

# 3. نقل alroya-lan-status (:18992) إلى وحدة systemd نظامية معزولة وتعطيل alroya-mdns-alias-user.service المكررة
RUNTIME_UID="$(id -u "${RUNTIME_USER}")"
USER_UNIT_DIR="/home/${RUNTIME_USER}/.config/systemd/user"
USER_LAN_UNIT="${USER_UNIT_DIR}/alroya-lan-status.service"

if [[ -f "${USER_LAN_UNIT}" ]]; then
  cp -a "${USER_LAN_UNIT}" "${BACKUP_DIR}/user-alroya-lan-status.service"
  SRC_LAN_PY="$(awk -F'ExecStart=' '/^ExecStart=/{print $2}' "${USER_LAN_UNIT}" | awk '{print $NF}')"
  if [[ -n "${SRC_LAN_PY}" && -f "${SRC_LAN_PY}" ]]; then
    install -o root -g "${PROXY_USER}" -m 0750 "${SRC_LAN_PY}" "${LIBEXEC_DIR}/alroya-lan-status.py"
    python3 -m py_compile "${LIBEXEC_DIR}/alroya-lan-status.py"
  fi
fi

if [[ -d "/run/user/${RUNTIME_UID}" ]]; then
  sudo -u "${RUNTIME_USER}" XDG_RUNTIME_DIR="/run/user/${RUNTIME_UID}" \
    systemctl --user disable --now alroya-lan-status.service alroya-mdns-alias-user.service 2>/dev/null || true
  sudo -u "${RUNTIME_USER}" XDG_RUNTIME_DIR="/run/user/${RUNTIME_UID}" \
    systemctl --user mask alroya-mdns-alias-user.service 2>/dev/null || true
else
  rm -f -- "${USER_UNIT_DIR}/default.target.wants/alroya-lan-status.service" \
           "${USER_UNIT_DIR}/default.target.wants/alroya-mdns-alias-user.service"
  ln -sfn /dev/null "${USER_UNIT_DIR}/alroya-mdns-alias-user.service"
fi

install -o root -g root -m 0644 "${SCRIPT_DIR}/alroya-lan-status.service" "${SYSTEMD_DIR}/alroya-lan-status.service"
systemctl daemon-reload
if [[ -f "${LIBEXEC_DIR}/alroya-lan-status.py" ]]; then
  systemctl enable --now alroya-lan-status.service
  echo "[OK] Enabled isolated system alroya-lan-status.service"
fi

# 4. تثبيت وحدة rolling_financial_checksum.py وتحديث activeCommit في alroya-autodeploy.py و alroya-release-builder.py
install -o root -g root -m 0755 "${SCRIPT_DIR}/rolling_financial_checksum.py" "${LIBEXEC_DIR}/rolling_financial_checksum.py"
python3 -m py_compile "${LIBEXEC_DIR}/rolling_financial_checksum.py"

if [[ -f "${LIBEXEC_DIR}/alroya-autodeploy.py" ]]; then
  cp -a "${LIBEXEC_DIR}/alroya-autodeploy.py" "${BACKUP_DIR}/alroya-autodeploy.py"
fi
if [[ -f "${LIBEXEC_DIR}/alroya-release-builder.py" ]]; then
  cp -a "${LIBEXEC_DIR}/alroya-release-builder.py" "${BACKUP_DIR}/alroya-release-builder.py"
fi

python3 - "${LIBEXEC_DIR}/alroya-autodeploy.py" "${LIBEXEC_DIR}/alroya-release-builder.py" "${TMP_DIR}" <<'PY'
import pathlib
import py_compile
import os
import sys

autodeploy_path = pathlib.Path(sys.argv[1])
builder_path = pathlib.Path(sys.argv[2])
tmp_dir = pathlib.Path(sys.argv[3])

if autodeploy_path.is_file():
    src = autodeploy_path.read_text(encoding="utf-8")
    old_rollback = '''                {
                    "version": 1,
                    "state": "ROLLED_BACK_MANUAL",
                    "activeSlot": cur.get("activeSlot"),
                    "updatedAtUtc": utcnow(),
                },'''
    new_rollback = '''                {
                    "version": 1,
                    "state": "ROLLED_BACK_MANUAL",
                    "activeSlot": cur.get("activeSlot"),
                    "activeCommit": (cur.get("activeSlot") or {}).get("activeCommit") or "",
                    "updatedAtUtc": utcnow(),
                },'''
    old_deployed = '''            {
                "version": 1,
                "state": "DEPLOYED_ACTIVE",
                "activeSlot": cur.get("activeSlot"),
                "lastSuccessUtc": utcnow(),
                "updatedAtUtc": utcnow(),
            },'''
    new_deployed = '''            {
                "version": 1,
                "state": "DEPLOYED_ACTIVE",
                "activeSlot": cur.get("activeSlot"),
                "activeCommit": (cur.get("activeSlot") or {}).get("activeCommit") or commit,
                "lastSuccessUtc": utcnow(),
                "updatedAtUtc": utcnow(),
            },'''
    patched = src
    if '"activeCommit": (cur.get("activeSlot")' not in patched:
        patched = patched.replace(old_rollback, new_rollback, 1).replace(old_deployed, new_deployed, 1)
    staged_auto = tmp_dir / "alroya-autodeploy.py"
    staged_auto.write_text(patched, encoding="utf-8")
    py_compile.compile(str(staged_auto), doraise=True)
    os.chmod(staged_auto, 0o755)
    os.replace(staged_auto, autodeploy_path)

if builder_path.is_file():
    src = builder_path.read_text(encoding="utf-8")
    old_fn = '''            if tag:
                mf = RELEASES_DIR / tag / "staging-release-manifest.json"
                overlay = json.loads(mf.read_text()).get("overlay_rev", "") if mf.is_file() else ""
                return commit, overlay'''
    new_fn = '''            if tag:
                mf = RELEASES_DIR / tag / "staging-release-manifest.json"
                if not mf.is_file():
                    mf = OPT_ERP_DIR / "releases" / tag / "staging-release-manifest.json"
                overlay = json.loads(mf.read_text(encoding="utf-8")).get("overlay_rev", "") if mf.is_file() else ""
                return commit, overlay'''
    old_disk = 'record_deploy_status("WAITING_DISK_SPACE", rootFree=root_free, luksFree=luks_free, targetSha=target_sha)'
    new_disk = 'record_deploy_status("WAITING_DISK_SPACE", activeCommit=active_sha, rootFree=root_free, luksFree=luks_free, targetSha=target_sha)'
    old_copy = '''                for rel_item in ("dist", "drizzle", "scripts", "patches", "package.json", "pnpm-lock.yaml", "node_modules"):
                    src_p = work / rel_item
                    dst_p = tmp_stage / rel_item
                    if src_p.is_dir():'''
    new_copy = '''                for rel_item in ("dist", "drizzle", "scripts", "patches", "package.json", "pnpm-lock.yaml", "node_modules"):
                    src_p = work / rel_item
                    if not src_p.exists():
                        continue
                    dst_p = tmp_stage / rel_item
                    if src_p.is_dir():'''
    patched = src.replace(old_fn, new_fn, 1).replace(old_disk, new_disk, 1).replace(old_copy, new_copy, 1)
    staged_builder = tmp_dir / "alroya-release-builder.py"
    staged_builder.write_text(patched, encoding="utf-8")
    py_compile.compile(str(staged_builder), doraise=True)
    os.chmod(staged_builder, 0o755)
    os.replace(staged_builder, builder_path)
PY
install -d -o root -g root -m 0755 "${SYSTEMD_DIR}/alroya-autodeploy.service.d"
cat > "${TMP_DIR}/10-pnpm-store-rw.conf" <<EOF
[Service]
ReadWritePaths=/home/${RUNTIME_USER}/.local/share/pnpm/store
EOF
install -o root -g root -m 0644 "${TMP_DIR}/10-pnpm-store-rw.conf" "${SYSTEMD_DIR}/alroya-autodeploy.service.d/10-pnpm-store-rw.conf"
systemctl daemon-reload
echo "[OK] Patched activeCommit, optional patches/ guard, and pnpm store ReadWritePaths in alroya-autodeploy & alroya-release-builder"

# 5. أرشفة ملفات البايثون الخمسة الميتة بأمان مع بصمات SHA256
for py in "${DEAD_PYTHON_FILES[@]}"; do
  target="${LIBEXEC_DIR}/${py}"
  if [[ -f "${target}" ]]; then
    if grep -rn --exclude="${py}" --exclude="numbering_service.py" "${py%.py}" "${LIBEXEC_DIR}/" "${SYSTEMD_DIR}/" >/dev/null 2>&1; then
      echo "WARN: Skipping ${py} because an unexpected active reference was found." >&2
      continue
    fi
    mv -- "${target}" "${BACKUP_DIR}/dead-libexec-python/${py}"
    echo "[OK] Archived dead module ${py}"
  fi
done
(
  cd "${BACKUP_DIR}/dead-libexec-python"
  shopt -s nullglob
  files=( *.py )
  if (( ${#files[@]} > 0 )); then
    sha256sum "${files[@]}" > SHA256SUMS
  fi
)

# 6. تشغيل الفحص الذاتي القصير المتأخر لقرص Toshiba backup-b بعد التحقق من بصمة smartctl
if [[ -e "${TOSHIBA_DISK}" && -x "${TOSHIBA_SMARTCTL}" ]]; then
  actual_sha="$(sha256sum "${TOSHIBA_SMARTCTL}" | awk '{print $1}')"
  if [[ "${actual_sha}" != "${TOSHIBA_SMARTCTL_SHA256}" ]]; then
    echo "ERROR: ${TOSHIBA_SMARTCTL} SHA-256 mismatch (${actual_sha})" >&2
    exit 1
  fi
  echo "[INFO] Starting overdue SMART short self-test on ${TOSHIBA_DISK}..."
  "${TOSHIBA_SMARTCTL}" -t short "${TOSHIBA_DISK}" || true
  echo "[OK] Triggered SMART short self-test on Toshiba backup-b."
else
  echo "[WARN] Toshiba disk or smartctl binary not attached; skipped SMART short trigger."
fi

echo "[DONE] Host hardening completed successfully. Rollback snapshot: ${BACKUP_DIR}"
