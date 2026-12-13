# حزمة تحصين المضيف المحلي والحافة السحابية (`S-01`, `S-04`, `W-01`, `C-01`)

تحتوي هذه الحزمة على وحدات وسكربتات التنفيذ الجاهزة للتشغيل بصلاحية `sudo` لإغلاق ثغرات عزل الخدمات المحلية، قفل أسرار البيئة، ترقية البصمة المالية للمطابقة، وتفعيل `mTLS` الصارم على الخادم السحابي.

## محتويات الحزمة
- `alroya-lan-status.service`: وحدة `systemd` نظامية معزولة للمنفذ `:18992` (`User=alroya-proxy`, `ProtectSystem=strict`, `ProtectHome=yes`, `NoNewPrivileges=yes`).
- `rolling_financial_checksum.py`: وحدة مطابقة البصمات المالية والمخزنية (`COUNT(*)`, `COALESCE(MAX(id),0)`, `SUM(...)`) للجداول الحقيقية (`invoices`, `receipts`, `accountingEntries`, `fulfillmentCharges`, `branchStock`, `inventoryMovements`).
- `apply-local-host-hardening.sh`: سكربت التحصين المحلي المحروس مع لقطة تراجع تلقائية.
- `fix-local-replica-applier-ddl.sh`: سكربت معالجة صلاحيات DDL المقصورة على `` `erp`.* `` لحساب `'alroya_applier'@'localhost'` واستئناف خيط `Replica_SQL` وترقية الإصدار المحلي المنتظر دون المساس بـ `RESET REPLICA` أو `super_read_only`.
- `nginx-erp-mtls.snippet.conf` + `apply-cloud-edge-mtls.sh`: تفعيل `ssl_verify_client on` للأصل الإداري `srv1548487.hstgr.cloud` وشهادة `Custom Origin Pull CA` الخاصة بالنطاق لـ`nginx-public.conf`.

---

## ١. التفعيل على المضيف المحلي (`Local Host`)

```bash
cd /home/ahrrfy/.gemini/antigravity/scratch/alroya-backup-remediation/deploy/host-remediation/forensic-host-hardening
chmod +x apply-local-host-hardening.sh
sudo ./apply-local-host-hardening.sh --apply
```

### التحقق المحلي
```bash
systemctl status alroya-lan-status.service --no-pager
stat -c '%U:%G %a %n' /srv/alroya/data/media/erp-runtime-v4/config/erp-runtime.env
python3 -c "import sys; sys.path.insert(0, '/usr/local/libexec/alroya'); import rolling_financial_checksum as r; print(r.CRITICAL_FINANCIAL_TABLES)"
sudo /usr/local/libexec/alroya/toshiba-smartctl-7.5 -l selftest /dev/disk/by-id/ata-TOSHIBA_DT01ACA100_X2U7BZDMS
```

### التراجع المحلي (`Rollback`)
```bash
sudo ./apply-local-host-hardening.sh --rollback /var/backups/alroya-host-hardening-<TIMESTAMP>
```

---

## ٢. التفعيل على الخادم السحابي (`Cloud VPS Edge mTLS`)

> **تنبيه تشغيلي:** ارفع شهادة `Custom Origin Pull` إلى منطقة النطاق في Cloudflare وفعّل `Authenticated Origin Pulls` قبل تشغيل السكربت لضمان عدم انقطاع الزيارات المشروعة عبر الحافة.

```bash
chmod +x apply-cloud-edge-mtls.sh
sudo ./apply-cloud-edge-mtls.sh \
  /etc/ssl/private/alroya-admin-origin-pull-ca.pem \
  /etc/ssl/private/alarabiya-custom-origin-pull-ca.pem
```

### التحقق السحابي
```bash
sudo nginx -t
# الاتصال المباشر إلى IP الأصل دون شهادة عميل صالحة يجب أن يُرفض بـ HTTP 400 / SSL alert:
curl -sk -o /dev/null -w '%{http_code}\n' --resolve srv1548487.hstgr.cloud:443:127.0.0.1 https://srv1548487.hstgr.cloud/healthz
```

### التراجع السحابي (`Rollback`)
```bash
sudo ./apply-cloud-edge-mtls.sh --rollback /var/backups/alroya-cloud-mtls-<TIMESTAMP>
```

---

## ٣. معالجة صلاحيات DDL لحساب النسخ المتماثل المحلي (`alroya_applier`)

يعالج السكربت توقف خيط `Replica_SQL` (`MY-001142`) على مرحلتين محروستين مع `SET SESSION sql_log_bin = 0` واسترجاع `read_only`/`super_read_only` ذرياً في كتلة `finally`:
1. **المرحلة أ:** إيقاف القناة مؤقتاً (`STOP REPLICA`)، وتحديث صلاحيات `DDL` على `` `erp`.* `` مع `FLUSH NO_WRITE_TO_BINLOG PRIVILEGES`.
2. **المرحلة ب (عند رفض `MySQL 8.0.46` المتوازي `MTA Query_log_event` بسبب فحص `sctx->master_access()` عند تطابق `Default database`):** منح بتات `DDL` للكائنات فقط (بلا أي `SELECT`/`INSERT`/`UPDATE`/`DELETE` عامة وبلا أي صلاحية إدارية) مع تفعيل `partial_revokes = ON` وحجب تلك البتات صراحةً عن مخطط النظام `` `mysql`.* ``، ثم استئناف `START REPLICA` حتى يصل التأخير إلى `0s` وتشغيل `alroya-autodeploy.service`.

```bash
sudo bash /home/ahrrfy/.gemini/antigravity/scratch/alroya-backup-remediation/deploy/host-remediation/forensic-host-hardening/fix-local-replica-applier-ddl.sh --apply
```

### التراجع عن صلاحيات `alroya_applier` (`Rollback`)
```bash
sudo bash /home/ahrrfy/.gemini/antigravity/scratch/alroya-backup-remediation/deploy/host-remediation/forensic-host-hardening/fix-local-replica-applier-ddl.sh --rollback /var/backups/alroya-replica-applier-<TIMESTAMP>
```
