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
  rm -rf -- "${LIBEXEC_DIR}/lan-status"
  rm -f -- "${LIBEXEC_DIR}/alroya-lan-status.py" "${LIBEXEC_DIR}/__pycache__"/alroya-lan-status.*.pyc
  rm -f -- "${SLOT_DROPIN_DIR}/10-erp-group.conf"
  rm -f -- "${SYSTEMD_DIR}/alroya-autodeploy.service.d/10-pnpm-store-rw.conf"
  systemctl daemon-reload
  local r_uid
  r_uid="$(id -u "${RUNTIME_USER}" 2>/dev/null || true)"
  if [[ -n "${r_uid}" && -d "/run/user/${r_uid}" && -f "/home/${RUNTIME_USER}/.config/systemd/user/alroya-lan-status.service" ]]; then
    runuser -u "${RUNTIME_USER}" -- env XDG_RUNTIME_DIR="/run/user/${r_uid}" \
      systemctl --user enable --now alroya-lan-status.service 2>/dev/null || true
  fi
  if [[ -f "${bdir}/erp-runtime.env.meta" ]] && [[ -f "${RUNTIME_ENV}" ]]; then
    local orig_owner orig_mode
    orig_owner="$(awk 'NR==1{print $1}' "${bdir}/erp-runtime.env.meta")"
    orig_mode="$(awk 'NR==1{print $2}' "${bdir}/erp-runtime.env.meta")"
    setfacl -b "${RUNTIME_ENV}" 2>/dev/null || true
    chown "${orig_owner}" "${RUNTIME_ENV}"
    chmod "${orig_mode}" "${RUNTIME_ENV}"
    if [[ -f "${bdir}/erp-runtime.env.acl" ]]; then
      setfacl --restore="${bdir}/erp-runtime.env.acl" 2>/dev/null || true
    fi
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
elif [[ -n "${1:-}" && "${1:-}" != "--apply" ]]; then
  echo "Usage: sudo $0 [--apply | --rollback /var/backups/alroya-host-hardening-<timestamp>]" >&2
  exit 1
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
  cur_meta="$(stat -c '%U:%G %a' "${RUNTIME_ENV}")"
  preserved_meta=""
  if [[ "${cur_meta%% *}" == "root:${ERP_GROUP}" ]]; then
    shopt -s nullglob
    for prev_meta in /var/backups/alroya-host-hardening-*/erp-runtime.env.meta; do
      [[ "${prev_meta}" == "${BACKUP_DIR}/erp-runtime.env.meta" ]] && continue
      cand="$(head -n 1 "${prev_meta}" 2>/dev/null || true)"
      if [[ -n "${cand}" && "${cand%% *}" != "root:${ERP_GROUP}" ]]; then
        preserved_meta="${cand}"
        break
      fi
    done
    shopt -u nullglob
  fi
  printf '%s\n' "${preserved_meta:-${cur_meta}}" > "${BACKUP_DIR}/erp-runtime.env.meta"
  if [[ -z "${preserved_meta}" ]] && command -v getfacl >/dev/null 2>&1; then
    getfacl -p "${RUNTIME_ENV}" > "${BACKUP_DIR}/erp-runtime.env.acl" 2>/dev/null || true
  fi
  # إزالة قوائم ACL المتقادمة قبل chmod 0640، ثم منح قراءة صريحة للمستخدم التشغيلي (ahrrfy) بعد chmod
  # حتى تعمل جلسات systemd --user الحيّة (مثل alroya-r2-delta-sync.service) دون اشتراط تسجيل خروج،
  # وبلا اعتماد على sudo-rs في تهيئة المجموعات التكميلية، مع إبقاء المالك root وحجب alroya-proxy و other::---.
  setfacl -b "${RUNTIME_ENV}" 2>/dev/null || true
  chown "root:${ERP_GROUP}" "${RUNTIME_ENV}"
  chmod 0640 "${RUNTIME_ENV}"
  has_runtime_acl="0"
  if command -v setfacl >/dev/null 2>&1; then
    setfacl -m "u:${RUNTIME_USER}:r--,g::r--,m::r--,o::---" "${RUNTIME_ENV}"
    has_runtime_acl="1"
  fi
  python3 -I -B - "${RUNTIME_ENV}" "${RUNTIME_USER}" "${ERP_GROUP}" "${PROXY_USER}" "${has_runtime_acl}" <<'PY'
import grp
import os
import pwd
import stat
import subprocess
import sys

env_path, runtime_user, erp_group, proxy_user, has_acl = sys.argv[1:6]
rt_pw = pwd.getpwnam(runtime_user)
erp_gr = grp.getgrnam(erp_group)
proxy_pw = pwd.getpwnam(proxy_user)

st = os.stat(env_path)
if st.st_uid != 0 or st.st_gid != erp_gr.gr_gid or stat.S_IMODE(st.st_mode) != 0o640:
    raise SystemExit(
        f"ERROR: Unexpected mode/owner on {env_path}: uid={st.st_uid} gid={st.st_gid} mode={oct(stat.S_IMODE(st.st_mode))}"
    )

env_dir = os.path.dirname(env_path)
env_name = os.path.basename(env_path)
dfd = os.open(env_dir, os.O_RDONLY | os.O_DIRECTORY)


def probe_access(uid: int, gid: int, groups: list[int], expect_allow: bool, use_dfd: bool, label: str) -> None:
    pid = os.fork()
    if pid == 0:
        try:
            os.setgroups(groups)
            os.setgid(gid)
            os.setuid(uid)
            if use_dfd:
                fd = os.open(env_name, os.O_RDONLY, dir_fd=dfd)
                try:
                    os.read(fd, 16)
                finally:
                    os.close(fd)
            else:
                with open(env_path, "rb") as fh:
                    fh.read(16)
            os._exit(0 if expect_allow else 2)
        except PermissionError:
            os._exit(3 if expect_allow else 0)
        except BaseException:
            os._exit(4)
    _, status = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(status)
    if code != 0:
        raise SystemExit(f"ERROR: Permission verification failed for {label} on {env_path} (code={code}).")


try:
    if has_acl == "1":
        probe_access(rt_pw.pw_uid, rt_pw.pw_gid, [rt_pw.pw_gid], True, False, f"{runtime_user} (live session)")
    else:
        rt_groups = os.getgrouplist(runtime_user, rt_pw.pw_gid)
        probe_access(rt_pw.pw_uid, rt_pw.pw_gid, rt_groups, True, False, f"{runtime_user} (initgroups)")
    # Verify group::r-- (alroya-erp) grants inode read independent of owner/ahrrfy UID
    probe_access(proxy_pw.pw_uid, erp_gr.gr_gid, [erp_gr.gr_gid], True, True, f"{erp_group} (inode group::r--)")
    try:
        erp_pw = pwd.getpwnam(erp_group)
        slot_user = subprocess.run(
            ["systemctl", "show", "-p", "User", "--value", "alroya-erp-slot@3000.service"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            check=False,
        ).stdout.strip()
        if slot_user == erp_group:
            probe_access(erp_pw.pw_uid, erp_gr.gr_gid, [erp_gr.gr_gid], True, False, f"{erp_group} (service user path)")
    except KeyError:
        pass
    # Verify alroya-proxy is denied both via full path and directly on the inode
    probe_access(proxy_pw.pw_uid, proxy_pw.pw_gid, [proxy_pw.pw_gid], False, False, f"{proxy_user} (path deny)")
    probe_access(proxy_pw.pw_uid, proxy_pw.pw_gid, [proxy_pw.pw_gid], False, True, f"{proxy_user} (inode deny)")
finally:
    os.close(dfd)
PY
  install -d -o root -g root -m 0755 "${SLOT_DROPIN_DIR}"
  cat > "${TMP_DIR}/10-erp-group.conf" <<EOF
[Service]
SupplementaryGroups=${ERP_GROUP}
EOF
  install -o root -g root -m 0644 "${TMP_DIR}/10-erp-group.conf" "${SLOT_DROPIN_DIR}/10-erp-group.conf"
  echo "[OK] Locked ${RUNTIME_ENV} to root:${ERP_GROUP} 0640"
fi

# 3. نقل حزمة alroya-lan-status (:18992) بالكامل مع أصولها (preview.py, landing.html, assets/*) إلى وحدة systemd نظامية معزولة
RUNTIME_UID="$(id -u "${RUNTIME_USER}")"
USER_UNIT_DIR="/home/${RUNTIME_USER}/.config/systemd/user"
USER_LAN_UNIT="${USER_UNIT_DIR}/alroya-lan-status.service"

rm -f -- "${LIBEXEC_DIR}/alroya-lan-status.py" "${LIBEXEC_DIR}/__pycache__"/alroya-lan-status.*.pyc

if [[ -f "${USER_LAN_UNIT}" ]]; then
  cp -a "${USER_LAN_UNIT}" "${BACKUP_DIR}/user-alroya-lan-status.service"
  SRC_LAN_PY="$(awk -F'ExecStart=' '/^ExecStart=/{print $2}' "${USER_LAN_UNIT}" | awk '{print $NF}')"
  if [[ -n "${SRC_LAN_PY}" && -f "${SRC_LAN_PY}" ]]; then
    SRC_LAN_DIR="$(dirname -- "${SRC_LAN_PY}")"
    for req_file in "lan-status.py" "preview.py" "landing.html"; do
      if [[ ! -f "${SRC_LAN_DIR}/${req_file}" ]]; then
        echo "ERROR: Missing required lan-status bundle file: ${SRC_LAN_DIR}/${req_file}" >&2
        exit 1
      fi
    done
    if [[ ! -d "${SRC_LAN_DIR}/assets" ]]; then
      echo "ERROR: Missing required lan-status assets directory: ${SRC_LAN_DIR}/assets" >&2
      exit 1
    fi
    install -d -o root -g "${PROXY_USER}" -m 0750 "${LIBEXEC_DIR}/lan-status" "${LIBEXEC_DIR}/lan-status/assets"
    install -o root -g "${PROXY_USER}" -m 0750 "${SRC_LAN_DIR}/lan-status.py" "${LIBEXEC_DIR}/lan-status/lan-status.py"
    install -o root -g "${PROXY_USER}" -m 0640 "${SRC_LAN_DIR}/preview.py" "${LIBEXEC_DIR}/lan-status/preview.py"
    install -o root -g "${PROXY_USER}" -m 0640 "${SRC_LAN_DIR}/landing.html" "${LIBEXEC_DIR}/lan-status/landing.html"
    shopt -s nullglob
    for asset_f in "${SRC_LAN_DIR}/assets/"*; do
      [[ -f "${asset_f}" ]] || continue
      install -o root -g "${PROXY_USER}" -m 0640 "${asset_f}" "${LIBEXEC_DIR}/lan-status/assets/$(basename -- "${asset_f}")"
    done
    shopt -u nullglob
    python3 -I -B - "${TMP_DIR}/lan-check.pyc" "${LIBEXEC_DIR}/lan-status/lan-status.py" "${LIBEXEC_DIR}/lan-status/preview.py" <<'PY'
import py_compile
import sys

for target in sys.argv[2:]:
    py_compile.compile(target, cfile=sys.argv[1], doraise=True)
PY
  fi
fi

if [[ -d "/run/user/${RUNTIME_UID}" ]]; then
  runuser -u "${RUNTIME_USER}" -- env XDG_RUNTIME_DIR="/run/user/${RUNTIME_UID}" \
    systemctl --user disable --now alroya-lan-status.service alroya-mdns-alias-user.service 2>/dev/null || true
  runuser -u "${RUNTIME_USER}" -- env XDG_RUNTIME_DIR="/run/user/${RUNTIME_UID}" \
    systemctl --user mask alroya-mdns-alias-user.service 2>/dev/null || true
else
  rm -f -- "${USER_UNIT_DIR}/default.target.wants/alroya-lan-status.service" \
           "${USER_UNIT_DIR}/default.target.wants/alroya-mdns-alias-user.service"
  ln -sfn /dev/null "${USER_UNIT_DIR}/alroya-mdns-alias-user.service"
fi

install -o root -g root -m 0644 "${SCRIPT_DIR}/alroya-lan-status.service" "${SYSTEMD_DIR}/alroya-lan-status.service"
systemctl daemon-reload
if [[ -f "${LIBEXEC_DIR}/lan-status/lan-status.py" ]]; then
  systemctl enable alroya-lan-status.service
  systemctl restart alroya-lan-status.service
  sleep 1
  if ! systemctl is-active --quiet alroya-lan-status.service; then
    systemctl status alroya-lan-status.service --no-pager >&2 || true
    echo "ERROR: alroya-lan-status.service failed to stay active." >&2
    exit 1
  fi
  echo "[OK] Enabled and verified isolated system alroya-lan-status.service"
fi

# 4. تثبيت وحدة rolling_financial_checksum.py وتحديث activeCommit في alroya-autodeploy.py و alroya-release-builder.py ذرياً داخل نفس نظام الملفات
install -o root -g root -m 0755 "${SCRIPT_DIR}/rolling_financial_checksum.py" "${LIBEXEC_DIR}/rolling_financial_checksum.py"
python3 -I -B - "${TMP_DIR}/rolling_financial_checksum.pyc" "${LIBEXEC_DIR}/rolling_financial_checksum.py" <<'PY'
import py_compile
import sys

py_compile.compile(sys.argv[2], cfile=sys.argv[1], doraise=True)
PY

if [[ -f "${LIBEXEC_DIR}/alroya-autodeploy.py" ]]; then
  cp -a "${LIBEXEC_DIR}/alroya-autodeploy.py" "${BACKUP_DIR}/alroya-autodeploy.py"
fi
if [[ -f "${LIBEXEC_DIR}/alroya-release-builder.py" ]]; then
  cp -a "${LIBEXEC_DIR}/alroya-release-builder.py" "${BACKUP_DIR}/alroya-release-builder.py"
fi

python3 -I -B - "${LIBEXEC_DIR}/alroya-autodeploy.py" "${LIBEXEC_DIR}/alroya-release-builder.py" "${TMP_DIR}" <<'PY'
import os
import pathlib
import py_compile
import stat
import sys
import tempfile

autodeploy_path = pathlib.Path(sys.argv[1])
builder_path = pathlib.Path(sys.argv[2])
tmp_dir = pathlib.Path(sys.argv[3])


def apply_patch_pair(src: str, old: str, new: str, label: str) -> str:
    if new in src:
        return src
    if old not in src:
        raise SystemExit(f"Expected patch anchor [{label}] not found")
    return src.replace(old, new, 1)


def atomic_write_python(dest: pathlib.Path, content: str, check_dir: pathlib.Path) -> None:
    check_src = check_dir / dest.name
    check_pyc = check_dir / f"{dest.name}.pyc"
    check_src.write_text(content, encoding="utf-8")
    py_compile.compile(str(check_src), cfile=str(check_pyc), doraise=True)

    st = dest.stat()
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
        os.chown(tmp_path, st.st_uid, st.st_gid)
        os.chmod(tmp_path, stat.S_IMODE(st.st_mode))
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
    patched = apply_patch_pair(src, old_rollback, new_rollback, "autodeploy:ROLLED_BACK_MANUAL")
    patched = apply_patch_pair(patched, old_deployed, new_deployed, "autodeploy:DEPLOYED_ACTIVE")
    if patched != src:
        atomic_write_python(autodeploy_path, patched, tmp_dir)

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
    patched = apply_patch_pair(src, old_fn, new_fn, "builder:staging-release-manifest")
    patched = apply_patch_pair(patched, old_disk, new_disk, "builder:WAITING_DISK_SPACE")
    patched = apply_patch_pair(patched, old_copy, new_copy, "builder:optional-patches")
    if patched != src:
        atomic_write_python(builder_path, patched, tmp_dir)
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
    if grep -rn --exclude="${py}" --exclude="numbering_service.py" --exclude-dir="__pycache__" "${py%.py}" "${LIBEXEC_DIR}/" "${SYSTEMD_DIR}/" >/dev/null 2>&1; then
      echo "WARN: Skipping ${py} because an unexpected active reference was found." >&2
      continue
    fi
    mv -- "${target}" "${BACKUP_DIR}/dead-libexec-python/${py}"
    rm -f -- "${LIBEXEC_DIR}/__pycache__/${py%.py}".*.pyc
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
