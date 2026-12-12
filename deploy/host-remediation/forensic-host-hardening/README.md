# حزمة تحصين المضيف المحلي والحافة السحابية (`S-01`, `S-04`, `W-01`, `C-01`)

تحتوي هذه الحزمة على وحدات وسكربتات التحصين للمضيف المحلي، بينما دُمج عقد `mTLS` وحماية `SNI/Host` للمستأجرين المشتركين وإغلاق الأبواب الجانبية رسمياً في قوالب `deploy/nginx-erp.conf` و`deploy/nginx-public.conf` المُدارة حصرياً عبر المثبت الجذري `/usr/local/libexec/erp/nginx/install-nginx-contract.mjs`.

## محتويات الحزمة
- `alroya-lan-status.service`: وحدة `systemd` نظامية معزولة للمنفذ `:18992` (`User=alroya-proxy`, `ProtectSystem=strict`, `ProtectHome=yes`, `NoNewPrivileges=yes`).
- `rolling_financial_checksum.py`: وحدة مطابقة البصمات المالية والمخزنية (`COUNT(*)`, `COALESCE(MAX(id),0)`, `SUM(...)`) للجداول الحقيقية (`invoices`, `receipts`, `accountingEntries`, `fulfillmentCharges`, `branchStock`, `inventoryMovements`).
- `apply-local-host-hardening.sh`: سكربت التحصين المحلي المحروس مع لقطة تراجع تلقائية.
- `fix-local-replica-applier-ddl.sh`: سكربت معالجة صلاحيات DDL المقصورة على `` `erp`.* `` لحساب `'alroya_applier'@'localhost'` واستئناف خيط `Replica_SQL` وترقية الإصدار المحلي المنتظر دون المساس بـ `RESET REPLICA` أو `super_read_only`.

---

## ١. التفعيل على المضيف المحلي (`Local Host`)

```bash
cd /home/ahrrfy/.gemini/antigravity/scratch/alroya-backup-remediation/deploy/host-remediation/forensic-host-hardening
chmod +x apply-local-host-hardening.sh
sudo ./apply-local-host-hardening.sh --apply
```

---

## ٢. التفعيل على الخادم السحابي (`Cloud VPS Edge Contract & Custom AOP mTLS`)

> **العقد الرسمي الموحد:** أُلغيت السكربتات والمقتطفات اليدوية المنفصلة؛ يُطبَّق التحقق المتبادل `ssl_verify_client on;` بشهادة `/etc/nginx/certs/alarabiya-zone-origin-pull-ca.pem` وحارسا `$ssl_server_name != $host -> 421` و`$ssl_client_verify != SUCCESS -> 403` على كلٍّ من `erp.alarabiya.online` و`alarabiya.online` عبر عقد `Nginx` الذري:

```bash
sudo install -o root -g root -m 0555 scripts/install-nginx-contract.mjs /usr/local/libexec/erp/nginx/install-nginx-contract.mjs
sudo install -o root -g root -m 0444 scripts/nginx-contract.mjs /usr/local/libexec/erp/nginx/nginx-contract.mjs
sudo install -o root -g root -m 0444 scripts/verify-nginx-abuse-controls.mjs /usr/local/libexec/erp/nginx/verify-nginx-abuse-controls.mjs
sudo install -o root -g root -m 0444 deploy/nginx-release-manifest.json /usr/local/libexec/erp/nginx/nginx-release-manifest.json
sudo /usr/bin/node /usr/local/libexec/erp/nginx/install-nginx-contract.mjs install
```

### التحقق السحابي
```bash
sudo nginx -t
# الاتصال المباشر إلى IP الأصل دون شهادة عميل Cloudflare صالحة يُرفض بـ 400/403، ومحاولة التلاعب بـ SNI تعيد 421/403:
curl -sk -o /dev/null -w '%{http_code}\n' --resolve erp.alarabiya.online:443:127.0.0.1 https://erp.alarabiya.online/healthz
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
