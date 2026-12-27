import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { RowActions } from "@/components/list/RowActions";
import { PageHeader } from "@/components/PageHeader";
import { LoadingState, ErrorState } from "@/components/PageState";
import { DangerConfirmDialog } from "@/components/DangerConfirmDialog";
import { InfoField, InfoGrid } from "@/components/data-display/InfoGrid";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { confirmDelete } from "@/lib/confirm";
import { errMsg, notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { screenAttributionHeaders } from "@/lib/screenAttribution";
import { getServerBridgeStatus, serverPrintTest } from "@/lib/printing/print";
import { saveBackupToDevice, type BackupDownloadFile, type BackupDownloadProgress } from "@/lib/backupDownload";
import { fmtDateTime } from "@/lib/date";
import { ACTION_LABELS } from "@shared/actionLabels";
import { OWNER_RESTORE_STATUS_PATH, ownerRestoreConfirmation, ownerRestoreStatus, ownerRestoreTicket } from "@shared/ownerRestore";
import { useQuery } from "@tanstack/react-query";
import { Download, FlaskConical, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";

function fmtKb(kb: number): string {
  return kb >= 1024 ? `${(kb / 1024).toFixed(1)} م.ب` : `${kb} ك.ب`;
}
const MAX_RESTORE_UPLOAD_BYTES = 200 * 1024 * 1024;
const isEncryptedBackup = (name: string) => /\.sql\.gpg$/i.test(name);

type DangerAction =
  | { kind: "restore-server"; name: string }
  | { kind: "restore-production"; name: string }
  | { kind: "restore-upload"; file: File }
  | { kind: "retire-archive"; name: string }
  | { kind: "reset" };

/** فهرس مراسٍ الصفحة — بترتيب ظهور الأقسام فعلياً. */
const SETTINGS_SECTIONS = [
  { id: "sec-info", label: "معلومات النظام" },
  { id: "sec-backup", label: "النسخ الاحتياطي" },
  { id: "sec-restore", label: "الاستعادة والطباعة" },
  { id: "sec-tax", label: "الضريبة" },
  { id: "sec-opening", label: "وضع الافتتاح" },
  { id: "sec-danger", label: "منطقة الخطر" },
] as const;

/** حدّ افتراضي لعدد النسخ الاحتياطية المعروضة — السجلّ الكامل قد يكبر كثيراً مع النسخ اليومي التلقائي. */
const BACKUPS_VISIBLE_STEP = 15;
const BACKUP_ATTEMPT_LABEL = {
  STARTED: "بدأت بلا إيصال إكمال",
  COMPLETED: "اكتملت المحاولة",
  FAILED: "فشلت المحاولة",
} as const;
const BACKUP_ENCRYPTION_LABEL = {
  MISSING: "التشفير غير مسجّل",
  UNVERIFIED: "التشفير غير متحقق",
  RECORDED: "التشفير موثّق",
} as const;
const BACKUP_RESTORE_FAILURE_LABEL = {
  KEY_REQUIRED: "مفتاح فك التشفير مطلوب",
  DECRYPTION_FAILED: "تعذّر فك التشفير",
  FAILED: "تعذّر تمرين الاستعادة",
} as const;
const DRILL_STATUS_LABEL = {
  RUNNING: "تمرين الاستعادة قيد التنفيذ",
  INTERRUPTED: "انقطع تسجيل التمرين",
  VERIFIED: "تمرين الاستعادة موثّق",
  PARTIAL: "تحقّق SQL والرجوع، والمرفقات تحتاج متابعة",
} as const;
const DRILL_FAILURE_LABEL = {
  KEY_REQUIRED: "مفتاح فك التشفير مطلوب",
  ENGINE_REQUIRED: "محرك Docker المحلي غير متاح",
  IMAGE_REQUIRED: "صورة MySQL المخصّصة للتمرين غير متاحة",
  ARCHIVE_INVALID: "تعذّر مطابقة النسخة مع بيانها",
  DECRYPTION_FAILED: "تعذّر فك التشفير",
  IMPORT_FAILED: "تعذّر الاستيراد في المختبر",
  ROLLBACK_FAILED: "تعذّر إثبات الرجوع في المختبر",
  CLEANUP_FAILED: "يحتاج تنظيف المختبر إلى مراجعة",
  FAILED: "تعذّر توثيق نتيجة التمرين",
} as const;
const OWNER_RESTORE_PHASE_LABEL = {
  PREPARING: "جارٍ التحقق من النسخة المشفّرة",
  MAINTENANCE: "جارٍ إيقاف الكتابة في قاعدة البيانات",
  BACKING_UP: "جارٍ إنشاء نسخة الأمان المشفّرة",
  RESTORING: "جارٍ استعادة قاعدة البيانات والتحقق منها",
  ROLLING_BACK: "جارٍ الرجوع إلى نسخة الأمان",
  RESTORED: "اكتملت الاستعادة والتحقق من قاعدة البيانات",
  ROLLED_BACK: "تعذّرت الاستعادة وعاد النظام إلى نسخة الأمان",
  FAILED: "توقّف الطلب قبل استبدال القاعدة",
  RECOVERY_REQUIRED: "وضع الصيانة مستمر. راجع مسؤول الخادم لاستكمال التعافي",
} as const;
const OWNER_RESTORE_TERMINAL = new Set(["RESTORED", "ROLLED_BACK", "FAILED", "RECOVERY_REQUIRED"]);
const OWNER_RESTORE_TICKET_KEY = "erp-owner-restore-ticket";
const OWNER_RESTORE_RELOADED_KEY = "erp-owner-restore-reloaded";
const OWNER_RESTORE_DEFINER_MESSAGES: Readonly<Record<string, string>> = {
  RESTORE_DEFINER_NOT_ALLOWED: "تحتوي النسخة على كائن MySQL معرّف بحساب خارج نطاق المستورد.",
  RESTORE_LIVE_DEFINER_NOT_ALLOWED: "تحتوي القاعدة الحالية على كائن MySQL معرّف بحساب خارج نطاق المستورد.",
};
const BACKUP_OFFSITE_LABEL = {
  MISSING: "الخارجي غير مسجّل",
  UNVERIFIED: "الخارجي غير متحقق",
  RECORDED: "الخارجي موثّق عند النسخ",
} as const;

export default function Settings() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const isAdmin = me.data?.role === "admin";
  const isOwner = me.data?.isOwner === true;
  // #31B (تدقيق التثبيت): systemInfo/listBackups إجراءان adminProcedure — كانا يُطلَقان للمدير
  // (يفتح تبويب الإعدادات) فيرجعان 403 يظهر كخطأ اتصال كاذب. نُعطّلهما لغير الأدمن (مرآة الخادم).
  const info = trpc.system.systemInfo.useQuery(undefined, { enabled: isAdmin });
  const backups = trpc.system.listBackups.useQuery(undefined, {
    enabled: isAdmin,
    refetchInterval: query => query.state.data?.backups.some(row => row.drill?.status === "RUNNING") ? 2000 : false,
  });
  const fileRef = useRef<HTMLInputElement>(null);
  const [danger, setDanger] = useState<DangerAction | null>(null);
  const bridgeQuery = useQuery({
    queryKey: ["system", "print-bridge-status"],
    queryFn: getServerBridgeStatus,
    enabled: Boolean(me.data && (isAdmin || me.data.role === "manager")),
    retry: false,
  });
  const bridge = bridgeQuery.data ?? { enabled: false, description: "" };
  // حدّ عرض جدول النسخ الاحتياطية — السجلّ يكبر تلقائياً مع النسخ اليومي (٠٢:٠٠)؛ "عرض المزيد" يوسّعه تدريجياً.
  const [backupsVisible, setBackupsVisible] = useState(BACKUPS_VISIBLE_STEP);
  const [backupDownload, setBackupDownload] = useState<BackupDownloadProgress | null>(null);
  const backupDownloadAbort = useRef<AbortController | null>(null);
  useEffect(() => () => backupDownloadAbort.current?.abort(), []);

  /* ─── إعدادات الضريبة ──────────────────────────────────────────── */
  const taxSettings = trpc.system.getTaxSettings.useQuery();
  const [taxEnabled, setTaxEnabled] = useState(false);
  const [taxRate, setTaxRate] = useState("0");
  const [taxRegNo, setTaxRegNo] = useState("");
  const taxLoadedRef = useRef(false);
  useEffect(() => {
    if (!taxLoadedRef.current && taxSettings.data) {
      setTaxEnabled(taxSettings.data.enabledByDefault);
      setTaxRate(taxSettings.data.defaultTaxRatePercent);
      setTaxRegNo(taxSettings.data.taxRegistrationNumber ?? "");
      taxLoadedRef.current = true;
    }
  }, [taxSettings.data]);
  const updateTax = trpc.system.updateTaxSettings.useMutation({
    onSuccess: async (r) => {
      notify.ok("حُفظت إعدادات الضريبة");
      setTaxEnabled(r.settings.enabledByDefault);
      setTaxRate(r.settings.defaultTaxRatePercent);
      setTaxRegNo(r.settings.taxRegistrationNumber ?? "");
      await utils.system.getTaxSettings.invalidate();
    },
    onError: (e) => notify.err(e.message || "تعذّر حفظ إعدادات الضريبة"),
  });
  function saveTaxSettings() {
    const rateNum = Number(taxRate);
    if (!Number.isFinite(rateNum) || rateNum < 0 || rateNum > 100) {
      notify.err("نسبة الضريبة يجب أن تكون رقماً بين 0 و100");
      return;
    }
    updateTax.mutate({
      enabledByDefault: taxEnabled,
      defaultTaxRatePercent: taxRate || "0",
      taxRegistrationNumber: taxRegNo.trim() || null,
    });
  }

  /* ─── وضع الافتتاح (الافتتاح التدريجي ١٨/٧) ─────────────────────── */
  const openingMode = trpc.system.getOpeningMode.useQuery();
  const openingProgress = trpc.system.getOpeningProgress.useQuery();
  const [omEnabled, setOmEnabled] = useState(false);
  const [omEndsYmd, setOmEndsYmd] = useState("");
  const [omMaxQty, setOmMaxQty] = useState("100");
  const omLoadedRef = useRef(false);
  useEffect(() => {
    if (!omLoadedRef.current && openingMode.data) {
      setOmEnabled(openingMode.data.enabled);
      setOmEndsYmd(openingMode.data.endsAtYmd ?? "");
      setOmMaxQty(String(openingMode.data.maxNegativeQtyPerLine));
      omLoadedRef.current = true;
    }
  }, [openingMode.data]);
  const updateOpeningMode = trpc.system.updateOpeningMode.useMutation({
    onSuccess: async (r) => {
      notify.ok(r.settings.enabled ? "فُعِّل وضع الافتتاح" : "أُطفئ وضع الافتتاح");
      setOmEnabled(r.settings.enabled);
      setOmEndsYmd(r.settings.endsAtYmd ?? "");
      setOmMaxQty(String(r.settings.maxNegativeQtyPerLine));
      await Promise.all([utils.system.getOpeningMode.invalidate(), utils.system.getOpeningProgress.invalidate()]);
    },
    onError: (e) => notify.err(e.message || "تعذّر حفظ وضع الافتتاح"),
  });
  function saveOpeningMode() {
    if (omEnabled && !omEndsYmd) {
      notify.err("تفعيل وضع الافتتاح يتطلّب تاريخ انتهاء صريحاً");
      return;
    }
    const maxQty = Number(omMaxQty);
    if (!Number.isInteger(maxQty) || maxQty < 1 || maxQty > 10000) {
      notify.err("سقف كمية السطر السالب يجب أن يكون عدداً صحيحاً بين 1 و10000");
      return;
    }
    updateOpeningMode.mutate({ enabled: omEnabled, endsAtYmd: omEndsYmd || null, maxNegativeQtyPerLine: maxQty });
  }

  const refresh = async () => {
    await Promise.all([utils.system.systemInfo.invalidate(), utils.system.listBackups.invalidate()]);
  };

  const backupNow = trpc.system.backupNow.useMutation({
    onSuccess: (r) => {
      if (r.created) notify.ok(`أُنشئت نسخة: ${r.created.name}`);
      else notify.err("تعذّر إثبات ملف النسخة التي طلبتها.");
    },
    onError: (e) => notify.err(e.message || "فشلت النسخة"),
    onSettled: refresh,
  });
  const deleteBackup = trpc.system.deleteBackup.useMutation({
    onSuccess: async (_res, vars) => {
      setDanger((cur) => (cur?.kind === "retire-archive" ? null : cur));
      notify.ok(
        vars.scope === "entry"
          ? vars.password
            ? "نُقلت النسخة إلى سلة التقاعد المحمية (72 ساعة) وأُخفيت من السجل"
            : "أُزيل السجل من قائمة النسخ الاحتياطية"
          : "أُخلي ملف SQL النصي المحلي مع بقاء الأرشيف المشفر",
      );
      await refresh();
    },
    onError: (e) => notify.err(e.message || "تعذر تنفيذ الحذف"),
  });

  const afterDestructive = (msg: string) => {
    setDanger(null);
    notify.ok(`${msg} — سيُعاد تحميل النظام`);
    setTimeout(() => window.location.reload(), 1600);
  };
  const restoreBackup = trpc.system.restoreBackup.useMutation({
    onSuccess: () => afterDestructive("تمّت الاستعادة بنجاح"),
    onError: (e) => notify.err(e.message || "فشلت الاستعادة"),
  });
  const restoreUpload = trpc.system.restoreUpload.useMutation();
  const [ownerTicket, setOwnerTicket] = useState(() => {
    try { return ownerRestoreTicket.safeParse(sessionStorage.getItem(OWNER_RESTORE_TICKET_KEY)).data ?? ""; }
    catch { return ""; }
  });
  const [reloadedOwnerRestoreId] = useState(() => {
    try { return sessionStorage.getItem(OWNER_RESTORE_RELOADED_KEY); }
    catch { return null; }
  });
  const ownerRestore = useQuery({
    queryKey: ["system", "owner-restore-status", ownerTicket],
    enabled: !!ownerTicket,
    queryFn: async ({ signal }) => {
      const result = await fetch(OWNER_RESTORE_STATUS_PATH, {
        cache: "no-store", headers: { Authorization: `Bearer ${ownerTicket}` }, signal,
      });
      if (result.status === 404) return null;
      if (!result.ok) throw Error("تعذّر قراءة حالة الاستعادة.");
      return ownerRestoreStatus.parse(await result.json());
    },
    refetchInterval: query => query.state.data === null ||
      (query.state.data && OWNER_RESTORE_TERMINAL.has(query.state.data.phase)) ? false : 2000,
    retry: false,
  });
  const ownerRestoreActive = !!ownerTicket && (ownerRestore.data === undefined ||
    !!ownerRestore.data && !OWNER_RESTORE_TERMINAL.has(ownerRestore.data.phase));
  const restoredId = ownerRestore.data?.phase === "RESTORED" ? ownerRestore.data.id : null;
  const reloadAfterRestore = restoredId !== null && restoredId !== reloadedOwnerRestoreId;
  const ownerRestoreBlocked = ownerRestoreActive || reloadAfterRestore || ownerRestore.data?.phase === "RECOVERY_REQUIRED";
  useEffect(() => {
    if (!restoredId || !reloadAfterRestore) return;
    try { sessionStorage.setItem(OWNER_RESTORE_RELOADED_KEY, restoredId); }
    catch {
      // Discard the stored ticket if the reload marker cannot be written.
      try { sessionStorage.removeItem(OWNER_RESTORE_TICKET_KEY); } catch { /* Storage is unavailable. */ }
    }
    window.location.reload();
  }, [restoredId, reloadAfterRestore]);
  const startProductionRestore = trpc.system.startOwnerProductionRestore.useMutation({
    onSuccess: ({ ticket }) => {
      setOwnerTicket(ticket);
      try { sessionStorage.setItem(OWNER_RESTORE_TICKET_KEY, ticket); } catch { /* The current page can still follow progress. */ }
      setDanger(null);
    },
    onError: error => notify.err(error.message || "تعذّر بدء الاستعادة."),
  });
  const startRestoreDrill = trpc.system.startRestoreDrill.useMutation({
    onSuccess: async () => {
      notify.ok("بدأ تمرين الاستعادة المعزول");
      await backups.refetch();
    },
    onError: (e) => notify.err(e.message || "تعذّر بدء تمرين الاستعادة"),
  });
  const [restoreUploadStreaming, setRestoreUploadStreaming] = useState(false);
  const resetSystem = trpc.system.resetSystem.useMutation({
    onSuccess: () => afterDestructive("تمّ تصفير النظام"),
    onError: (e) => notify.err(e.message || "فشل التصفير"),
  });
  const dangerPending = restoreBackup.isPending || restoreUpload.isPending || restoreUploadStreaming || resetSystem.isPending || startProductionRestore.isPending || deleteBackup.isPending;

  const confirmToken = info.data?.confirmToken ?? info.data?.db.name ?? "";
  const onlineMaintenanceEnabled = info.data?.onlineMaintenanceEnabled === true;
  const onlineMaintenanceBlockReason = info.data?.onlineMaintenanceBlockReason;
  const encryptedRestoreBlockReason = backups.data?.encryptedRestoreBlockReason;
  const productionRestoreAvailable = backups.data?.ownerProductionRestoreAvailable === true;
  const restoreDrillBlockReason = backups.data?.restoreDrillBlockReason;
  const restoreDrillRunning = backups.data?.backups.some(row => row.drill?.status === "RUNNING") === true;

  async function startBackupDownload(
    source: () => Promise<BackupDownloadFile | null>,
    suggestedName: string,
  ) {
    if (backupDownloadAbort.current) return;
    const controller = new AbortController();
    backupDownloadAbort.current = controller;
    setBackupDownload({ phase: "preparing", receivedBytes: 0, totalBytes: 0 });
    try {
      const result = await saveBackupToDevice(source, {
        suggestedName,
        signal: controller.signal,
        onProgress: setBackupDownload,
      });
      if (result === "saved") notify.ok("حُفظت النسخة كاملة على جهازك");
      else if (result === "started")
        notify.ok("بدأ التنزيل؛ تابع اكتماله من قائمة تنزيلات المتصفح");
    } catch (error) {
      if (!controller.signal.aborted)
        notify.err(error, "لم يكتمل الحفظ؛ أعد محاولة التنزيل.");
    } finally {
      backupDownloadAbort.current = null;
      setBackupDownload(null);
    }
  }
  function backupAndDownload() {
    const suggested = `erp-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.sql`;
    void startBackupDownload(async () => {
      const r = await backupNow.mutateAsync().catch(() => null); // toast من onError
      return r?.created ?? null;
    }, suggested);
  }
  async function onPickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!/\.sql(?:\.gpg)?$/i.test(file.name)) { notify.err("اختر ملف .sql أو .sql.gpg"); return; }
    const encrypted = isEncryptedBackup(file.name);
    if (encrypted && encryptedRestoreBlockReason) {
      notify.err(encryptedRestoreBlockReason);
      return;
    }
    if (file.size < (encrypted ? 1 : 512)) { notify.err("الملف صغير أو تالف"); return; }
    if (file.size > MAX_RESTORE_UPLOAD_BYTES) { notify.err("الملف أكبر من الحدّ المسموح (200 م.ب)"); return; }
    setDanger({ kind: "restore-upload", file });
  }
  async function handleDangerConfirm({ password, seed, confirm }: { password: string; seed: boolean; confirm: string }) {
    if (!danger) return;
    if (danger.kind === "restore-server") restoreBackup.mutate({ name: danger.name, confirm, password });
    else if (danger.kind === "restore-production") startProductionRestore.mutate({ name: danger.name, confirm, password });
    else if (danger.kind === "restore-upload") {
      setRestoreUploadStreaming(true);
      try {
        const authorization = await restoreUpload.mutateAsync({
          fileName: danger.file.name,
          fileSize: danger.file.size,
          confirm,
          password,
        });
        const response = await fetch(authorization.uploadUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${authorization.ticket}`,
            "Content-Type": isEncryptedBackup(danger.file.name) ? "application/octet-stream" : "application/sql",
            "X-ERP-CSRF": "1",
            ...screenAttributionHeaders(),
          },
          body: danger.file,
        });
        if (!response.ok) {
          const payload = await response.json().catch(() => null) as { error?: string } | null;
          throw new Error(payload?.error || `فشلت الاستعادة (${response.status})`);
        }
        afterDestructive("تمّت الاستعادة من الملف");
      } catch (error) {
        notify.err(error instanceof Error ? error.message : "فشلت الاستعادة من الملف");
      } finally {
        setRestoreUploadStreaming(false);
      }
    }
    else if (danger.kind === "retire-archive") {
      if (confirm.trim() !== confirmToken) {
        notify.err(`رمز التأكيد يجب أن يطابق اسم القاعدة «${confirmToken}»`);
        return;
      }
      deleteBackup.mutate({ name: danger.name, scope: "entry", password, confirm });
    }
    else resetSystem.mutate({ confirm, password, seed });
  }

  const c = info.data?.counts;
  const list = backups.data?.backups ?? [];
  const latestAttempt = backups.data?.latestAttempt;
  const latestOffsite = backups.data?.latestOffsite;
  const latestRestore = backups.data?.latestRestore;

  return (
    <div className="space-y-4">
      <PageHeader title="الإعدادات والنسخ الاحتياطي" description="معلومات النظام والنسخ الاحتياطي والاستعادة وإعدادات الطباعة." />

      {/* فهرس مراسٍ سريع — الصفحة طويلة بعدّة أقسام مستقلّة بنمط شريط كبسولة macOS Sequoia أحادي السطر */}
      <nav
        aria-label="أقسام الإعدادات"
        className="flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 text-xs shadow-[var(--macos-trough-shadow)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {SETTINGS_SECTIONS.map((s) => (
          <a
            key={s.id}
            href={`#${s.id}`}
            className="shrink-0 whitespace-nowrap rounded-lg border border-transparent px-3 py-1.5 font-semibold text-muted-foreground transition-all duration-150 outline-none hover:bg-[var(--macos-pill-bg,var(--card))] hover:text-foreground hover:shadow-[var(--macos-pill-shadow)] focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
          >
            {s.label}
          </a>
        ))}
      </nav>

      {(info.isError || backups.isError) && (
        <ErrorState
          message="تعذّر تحميل بيانات النظام/النسخ. تحقّق من الاتصال بالخادم."
          onRetry={() => { info.refetch(); backups.refetch(); }}
        />
      )}

      {/* معلومات النظام */}
      <Card id="sec-info" className="scroll-mt-4">
        <CardHeader><CardTitle className="text-base">معلومات النظام</CardTitle></CardHeader>
        <CardContent>
          <InfoGrid density="compact">
            <InfoField label="القاعدة" value={info.data?.db.name ?? "…"} kind="code" />
            <InfoField
              label="حالة الاتصال"
              value={info.data ? (info.data.db.connected ? "متصل" : "غير متصل") : "…"}
              kind="status"
              tone={info.data?.db.connected ? "positive" : "default"}
            />
            <InfoField label="الفروع" value={c ? String(c.branches) : "…"} kind="number" />
            <InfoField label="المستخدمون" value={c ? String(c.users) : "…"} kind="number" />
            <InfoField label="المنتجات" value={c ? String(c.products) : "…"} kind="number" />
            <InfoField label="العملاء" value={c ? String(c.customers) : "…"} kind="number" />
            <InfoField label="الفواتير" value={c ? String(c.invoices) : "…"} kind="number" />
            <InfoField label="ملفات SQL المحلية" value={info.data ? `${info.data.backups.count} (${fmtKb(info.data.backups.totalKb)})` : "…"} />
            <InfoField label="الأرشيفات المشفرة الموثقة" value={backups.data ? String(backups.data.encryptedCount) : "…"} kind="number" />
            <InfoField label="الطباعة الصامتة" value={bridge.enabled ? "مفعّلة" : "غير مفعّلة"} kind="status" tone={bridge.enabled ? "positive" : "default"} />
          </InfoGrid>
        </CardContent>
      </Card>

      {/* النسخ الاحتياطي */}
      <Card id="sec-backup" className="scroll-mt-4">
        <CardHeader className="flex flex-row items-center justify-between gap-2 flex-wrap">
          <CardTitle className="text-base">النسخ الاحتياطي</CardTitle>
          {isAdmin && (
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => backupNow.mutate()} disabled={backupNow.isPending || backupDownload !== null}>
                {backupNow.isPending ? "جارٍ…" : "نسخة الآن"}
              </Button>
              <Button onClick={backupAndDownload} disabled={backupNow.isPending || backupDownload !== null}>
                نسخة + تنزيل للجهاز
              </Button>
            </div>
          )}
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-xs text-muted-foreground">
            يعرض السجل حالة ملف SQL والتشفير والنقل الخارجي، ونتيجة تمرين الاستعادة وفحص مراجع المرفقات والوسائط عند توفرها.
          </p>
          {isOwner && (ownerRestore.data || ownerRestoreActive) && (
            <div role="status" className="space-y-1 rounded border p-3 text-sm">
              <p>{ownerRestore.data ? OWNER_RESTORE_PHASE_LABEL[ownerRestore.data.phase] :
                ownerRestore.isError ? "تعذّر قراءة حالة الاستعادة. جارٍ إعادة المحاولة." : "جارٍ قراءة حالة الاستعادة"}</p>
              {ownerRestore.data && <p className="text-muted-foreground">النسخة المختارة <bdi className="break-all font-mono">{ownerRestore.data.name}.gpg</bdi></p>}
              {ownerRestore.data?.safetyArchive && <p className="text-muted-foreground">نسخة الأمان <bdi className="break-all font-mono">{ownerRestore.data.safetyArchive}</bdi></p>}
              {ownerRestore.data?.error && <p className="text-xs">{OWNER_RESTORE_DEFINER_MESSAGES[ownerRestore.data.error] ?? errMsg(ownerRestore.data.error)}</p>}
            </div>
          )}
          {backups.data && (
            <InfoGrid>
              <InfoField
                label="آخر محاولة نسخ"
                value={latestAttempt ? `${BACKUP_ATTEMPT_LABEL[latestAttempt.status]} · ${fmtDateTime(latestAttempt.finishedAt ?? latestAttempt.startedAt)}` : "لا يوجد إيصال محاولة"}
              />
              <InfoField label="آخر نسخ خارجي موثّق" value={latestOffsite ? fmtDateTime(latestOffsite.at) : "لا يوجد دليل نقل"} />
              <InfoField label="آخر استعادة SQL مجرّبة" value={latestRestore ? fmtDateTime(latestRestore.at) : "لا يوجد تقرير مطابق"} />
            </InfoGrid>
          )}
          {backupDownload && (
            <div
              role="status"
              aria-live="polite"
              className="space-y-2 rounded border p-3 text-sm"
            >
              <div className="flex items-center justify-between gap-3">
                <span>
                  {backupDownload.phase === "preparing"
                    ? "تحضير النسخة للتنزيل"
                    : backupDownload.phase === "saving"
                      ? "إتمام حفظ النسخة"
                      : backupDownload.phase === "retrying"
                        ? `انقطع الاتصال؛ جارٍ استئناف تنزيل النسخة من ${Math.floor((backupDownload.receivedBytes / (backupDownload.totalBytes || 1)) * 100)}%…`
                      : `تنزيل النسخة: ${Math.floor((backupDownload.receivedBytes / backupDownload.totalBytes) * 100)}% — ${fmtKb(Math.round(backupDownload.receivedBytes / 1024))} من ${fmtKb(Math.round(backupDownload.totalBytes / 1024))}`}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={backupDownload.phase === "saving"}
                  onClick={() => backupDownloadAbort.current?.abort()}
                >
                  إلغاء التنزيل
                </Button>
              </div>
              {backupDownload.totalBytes > 0 && (
                <progress
                  className="h-2 w-full"
                  max={backupDownload.totalBytes}
                  value={backupDownload.receivedBytes}
                  aria-label="تقدم تنزيل النسخة"
                />
              )}
              <p className="text-xs text-muted-foreground">قد يظهر حجم الملف صفراً أثناء التنزيل؛ يُحفظ نهائياً عند اكتماله.</p>
            </div>
          )}
          {!isAdmin ? (
            <p className="text-sm text-muted-foreground">سجل النسخ وإدارته متاحان لمسؤول النظام.</p>
          ) : backups.isLoading ? (
            <LoadingState />
          ) : backups.isError ? null : list.length === 0 ? (
            <p className="text-sm text-muted-foreground">لا ملفات أو إيصالات نسخ في السجل.</p>
          ) : (
            <ScrollTableShell bordered={false}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-right">الملف</TableHead>
                    <TableHead className="text-left">الحجم</TableHead>
                    <TableHead className="px-3 text-right">التاريخ</TableHead>
                    <TableHead className="px-3 text-start">حالة النسخة</TableHead>
                    <TableHead className="text-center">إجراءات</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.slice(0, backupsVisible).map((b) => {
                    const hasSql = b.sqlAvailable !== false;
                    const hasRecordedArchive = b.encryption?.status === "RECORDED" || b.offsite?.status === "RECORDED";
                    const hasUnverifiedArchive = !hasRecordedArchive && (b.encryption?.status === "UNVERIFIED" || b.offsite?.status === "UNVERIFIED");
                    const hasOwnerArchive = isOwner && hasRecordedArchive;
                    const isRecentStarted = b.attempt?.status === "STARTED" && !hasSql && !hasRecordedArchive && !hasUnverifiedArchive &&
                      (Date.now() - Date.parse(b.attempt.startedAt) <= 6 * 3600 * 1000);
                    const canEvictPlainSql = hasSql && hasRecordedArchive;
                    const canPurgePlainOrOrphan = !hasRecordedArchive && !hasUnverifiedArchive && !isRecentStarted;
                    const canOwnerRetireArchive = isOwner && (hasRecordedArchive || hasUnverifiedArchive);
                    const hasAnyRowAction = hasSql || hasOwnerArchive || canPurgePlainOrOrphan || canOwnerRetireArchive;
                    const drill = b.drill;
                    return <TableRow key={b.name}>
                      <TableCell className="font-mono text-xs whitespace-normal break-all" dir="ltr">{b.name}</TableCell>
                      <TableCell className="text-left tabular-nums">{b.sizeKb > 0 ? fmtKb(b.sizeKb) : "—"}</TableCell>
                      <TableCell className="px-3 text-right tabular-nums" dir="ltr">{fmtDateTime(b.createdAt)}</TableCell>
                      <TableCell className="px-3 text-start">
                        <div className="flex min-w-52 flex-wrap gap-1">
                          {b.attempt && (
                            <Badge variant={b.attempt.status === "FAILED" ? "destructive" : "outline"}>
                              {BACKUP_ATTEMPT_LABEL[b.attempt.status]}
                            </Badge>
                          )}
                          <Badge variant={hasSql || hasRecordedArchive ? "outline" : "secondary"}>
                            {hasSql ? "ملف SQL متوفر" : hasRecordedArchive ? "مؤرشف ومشفر (أخلي SQL النصي)" : "ملف SQL غير متوفر محلياً"}
                          </Badge>
                          <Badge variant={b.encryption?.at ? "outline" : "secondary"} title={b.encryption?.at ? fmtDateTime(b.encryption.at) : undefined}>
                            {BACKUP_ENCRYPTION_LABEL[b.encryption?.status ?? "MISSING"]}
                          </Badge>
                          <Badge variant={b.offsite?.at ? "outline" : "secondary"} title={b.offsite?.at ? fmtDateTime(b.offsite.at) : undefined}>
                            {BACKUP_OFFSITE_LABEL[b.offsite?.status ?? "MISSING"]}
                          </Badge>
                          <Badge
                            variant={b.restoredAt ? "outline" : "secondary"}
                            title={b.restoredAt || b.restoreFailure ? fmtDateTime(b.restoredAt ?? b.restoreFailure?.at) : undefined}
                          >
                            {b.restoredAt ? "استعادة SQL مجرّبة" : b.restoreFailure
                              ? BACKUP_RESTORE_FAILURE_LABEL[b.restoreFailure.code]
                              : "الاستعادة غير مثبتة"}
                          </Badge>
                          {b.attachmentCheck && (
                            <Badge
                              variant={b.attachmentCheck.inlineVerified + b.attachmentCheck.mirroredVerified === b.attachmentCheck.references
                                ? "outline" : "secondary"}
                              title={`داخل قاعدة البيانات ${b.attachmentCheck.inlineVerified}، المرآة المحلية ${b.attachmentCheck.mirroredVerified}`}
                            >
                              {b.attachmentCheck.references === 0
                                ? "لا مراجع مرفقات في الحقول المفحوصة"
                                : `مراجع موثّقة للمرفقات والوسائط ${b.attachmentCheck.inlineVerified + b.attachmentCheck.mirroredVerified} من ${b.attachmentCheck.references}`}
                            </Badge>
                          )}
                        </div>
                        {drill && (
                          <div className="mt-1 space-y-0.5 text-xs" role="status">
                            <p title={fmtDateTime(drill.at)}>
                              {"code" in drill ? DRILL_FAILURE_LABEL[drill.code] : DRILL_STATUS_LABEL[drill.status]}
                            </p>
                            {"tableCount" in drill && (
                              <p className="text-muted-foreground">
                                نجح الرجوع في المختبر · {drill.tableCount} جدول · {drill.rowCounts.invoices} فاتورة
                              </p>
                            )}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-center whitespace-nowrap">
                        {hasAnyRowAction ? <RowActions
                          mode="menu"
                          actions={[
                            ...(hasSql ? [{
                              key: "download", kind: "export" as const, label: "تنزيل", icon: Download, gate: { adminOnly: true }, disabled: backupDownload !== null,
                              onSelect: () => { void startBackupDownload(async () => b, b.name); },
                            }] : []),
                            ...(isOwner && hasSql
                              ? [
                                  {
                                    key: "restore",
                                    kind: "reverse" as const,
                                    label: "استعادة SQL",
                                    icon: RotateCcw,
                                    gate: { adminOnly: true },
                                    disabled: !onlineMaintenanceEnabled,
                                    disabledReason: onlineMaintenanceBlockReason ?? "تعذّر التحقق من حالة الصيانة.",
                                    onSelect: () => setDanger({ kind: "restore-server", name: b.name }),
                                  },
                                ]
                              : []),
                            ...(hasOwnerArchive ? [{
                              key: "restore-drill",
                              kind: "view" as const,
                              label: "تمرين استعادة معزول",
                              icon: FlaskConical,
                              gate: { adminOnly: true },
                              disabled: restoreDrillBlockReason !== null || restoreDrillRunning || startRestoreDrill.isPending,
                              disabledReason: restoreDrillBlockReason ?? (restoreDrillRunning ? "يوجد تمرين قيد التنفيذ." : undefined),
                              onSelect: () => startRestoreDrill.mutate({ name: b.name }),
                            }, {
                              key: "restore-encrypted",
                              kind: "reverse" as const,
                              label: "استعادة النسخة المشفّرة",
                              icon: RotateCcw,
                              gate: { adminOnly: true },
                              disabled: ownerRestoreBlocked || (!productionRestoreAvailable && (!onlineMaintenanceEnabled || !!encryptedRestoreBlockReason)),
                              disabledReason: ownerRestoreBlocked ? "وضع الصيانة قيد المعالجة." : productionRestoreAvailable ? undefined :
                                onlineMaintenanceBlockReason ?? encryptedRestoreBlockReason ?? "تعذّر التحقق من حالة الصيانة.",
                              onSelect: () => setDanger(productionRestoreAvailable
                                ? { kind: "restore-production", name: b.name }
                                : { kind: "restore-server", name: `${b.name}.gpg` }),
                            }] : []),
                            ...(canEvictPlainSql ? [{
                              key: "evict-sql",
                              kind: "delete" as const,
                              label: "إخلاء ملف SQL النصي",
                              icon: Trash2,
                              gate: { adminOnly: true },
                              disabled: deleteBackup.isPending,
                              disabledReason: "جارٍ إخلاء الملف النصي",
                              onSelect: async () => {
                                if (!(await confirmDelete({ description: `إخلاء ملف SQL النصي «${b.name}» لتوفير المساحة مع الإبقاء على الأرشيف المشفر الموثق؟` }))) return;
                                deleteBackup.mutate({ name: b.name, scope: "sql" });
                              },
                            }] : []),
                            ...(canPurgePlainOrOrphan ? [{
                              key: "purge-entry",
                              kind: "delete" as const,
                              label: hasSql ? "حذف النسخة وسجلها" : "حذف السجل النهائي",
                              icon: Trash2,
                              variant: "destructive" as const,
                              gate: { adminOnly: true },
                              disabled: deleteBackup.isPending,
                              disabledReason: "جارٍ حذف السجل",
                              onSelect: async () => {
                                const desc = hasSql
                                  ? `حذف النسخة غير المشفرة «${b.name}» وسجلها نهائياً؟`
                                  : `إزالة سجل المحاولة غير المكتملة «${b.name}» من الجدول؟`;
                                if (!(await confirmDelete({ description: desc }))) return;
                                deleteBackup.mutate({ name: b.name, scope: "entry" });
                              },
                            }] : []),
                            ...(canOwnerRetireArchive ? [{
                              key: "retire-archive",
                              kind: "delete" as const,
                              label: "تقاعد وحذف السجل (72 ساعة)",
                              icon: Trash2,
                              variant: "destructive" as const,
                              gate: { adminOnly: true },
                              disabled: deleteBackup.isPending || b.protectedRecent === true,
                              disabledReason: b.protectedRecent === true
                                ? "محمية ضمن أحدث 3 نسخ مشفرة لضمان سلامة الاسترداد"
                                : "جار معالجة الحذف",
                              onSelect: () => {
                                setDanger({ kind: "retire-archive", name: b.name });
                              },
                            }] : []),
                          ]}
                        /> : "—"}
                      </TableCell>
                    </TableRow>;
                  })}
                </TableBody>
              </Table>
            </ScrollTableShell>
          )}
          {list.length > backupsVisible && (
            <div className="flex justify-center">
              <Button variant="ghost" size="sm" onClick={() => setBackupsVisible((n) => n + BACKUPS_VISIBLE_STEP)}>
                عرض المزيد ({list.length - backupsVisible} متبقّية)
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {/* الاستعادة من ملف + الطباعة */}
      <div id="sec-restore" className="scroll-mt-4 grid gap-4 lg:grid-cols-2 items-start">
        {/* الاستعادة من ملف */}
        <Card>
          <CardHeader><CardTitle className="text-base">الاستعادة من ملف</CardTitle></CardHeader>
          <CardContent className="space-y-2">
            <p className="text-xs text-muted-foreground">
              {productionRestoreAvailable
                ? "لاستعادة نسخة مشفّرة، اخترها من سجل النسخ الاحتياطية."
                : "اختر ملف SQL أو نسخة مشفّرة (.sql.gpg). يستخدم الخادم عبارة GPG المحفوظة محلياً، ويأخذ نسخة أمان قبل الاستعادة."}
            </p>
            {onlineMaintenanceBlockReason && (
              <div role="status" className="space-y-1 text-xs text-warning">
                <p>{productionRestoreAvailable ? "رفع ملفات الاستعادة معطّل في الإنتاج." : onlineMaintenanceBlockReason}</p>
                {!productionRestoreAvailable && (
                  <p className="text-muted-foreground">
                    إيقاف الاستعادة الحية عبر المتصفح يحمي المعاملات الجارية والتزامن المزدوج النشط بين الخادمين من التعارض؛ تُختبر سلامة النسخ دورياً في بيئة معزولة، وتُنفذ استعادة الطوارئ عبر مسار الصيانة المنسق بعد عزل التزامن وعمال الويب.
                  </p>
                )}
              </div>
            )}
            {isOwner && onlineMaintenanceEnabled && encryptedRestoreBlockReason && (
              <p role="status" className="text-xs text-warning">{encryptedRestoreBlockReason}</p>
            )}
            <input ref={fileRef} type="file" accept=".sql,.sql.gpg" aria-label="اختيار ملف نسخة احتياطية للاستعادة" onChange={onPickFile} className="hidden" disabled={!isOwner || !onlineMaintenanceEnabled} />
            <Button variant="outline" disabled={!isOwner || !onlineMaintenanceEnabled} onClick={() => fileRef.current?.click()}>اختر ملف نسخة للاستعادة…</Button>
          </CardContent>
        </Card>

        {/* الطباعة */}
        <Card>
          <CardHeader><CardTitle className="text-base">الطباعة</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex items-center gap-2">
              <span aria-hidden className={`inline-block size-2 rounded-full ${bridge.enabled ? "bg-[var(--status-active)]" : "bg-muted-foreground/40"}`} />
              <span>
                جسر الطباعة الصامتة: <b>{bridge.enabled ? "مفعّل" : "غير مفعّل"}</b>
                {isAdmin && bridge.enabled && bridge.description ? (
                  <span className="ms-1.5 text-xs text-muted-foreground">({bridge.description})</span>
                ) : null}
              </span>
              {bridge.enabled && (
                <Button size="sm" variant="outline" className="ms-auto"
                  onClick={async () => { const r = await serverPrintTest(); r.ok ? notify.ok("أُرسلت تذكرة اختبار") : notify.err(r.error ?? "فشل الاختبار"); }}>
                  اختبار طباعة
                </Button>
              )}
            </div>
            {!bridge.enabled && (
              <p className="text-xs text-muted-foreground">
                الطباعة المباشرة عبر المتصفح جاهزة دائماً؛ تفعيل جسر الطباعة الصامتة يتم من إعدادات الخادم لدى مسؤول النظام.
              </p>
            )}
            <div className="pt-1">
              <Button asChild variant="outline" size="sm" className="text-xs font-bold">
                <Link href="/print-studio">فتح استوديو ومعاينة قوالب الطباعة</Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* إعدادات الضريبة */}
      <Card id="sec-tax" className="scroll-mt-4">
        <CardHeader>
          <CardTitle className="text-base">إعدادات الضريبة</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-xs text-muted-foreground">
            القيم هنا تُهيّئ فاتورة البيع/الشراء الجديدة افتراضياً فقط (يبقى بإمكان المستخدم تعديل الضريبة يدوياً
            على كل فاتورة). السوق العراقي بلا ضريبة قيمة مضافة افتراضياً (معدّل 0%).
          </p>
          {taxSettings.isLoading ? (
            <LoadingState />
          ) : taxSettings.isError ? (
            <ErrorState message="تعذّر تحميل إعدادات الضريبة." onRetry={() => taxSettings.refetch()} />
          ) : (
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="flex items-center justify-between gap-3 rounded-lg border p-3 sm:col-span-1">
                <div>
                  <Label htmlFor="tax-enabled" className="text-sm font-bold">تفعيل الضريبة افتراضياً</Label>
                  <p className="mt-0.5 text-xs text-muted-foreground">للفواتير الجديدة فقط</p>
                </div>
                <Switch
                  id="tax-enabled"
                  checked={taxEnabled}
                  disabled={!isAdmin}
                  onCheckedChange={setTaxEnabled}
                  aria-label="تفعيل الضريبة افتراضياً"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="tax-rate" className="text-sm">نسبة الضريبة الافتراضية %</Label>
                <Input
                  id="tax-rate"
                  dir="ltr"
                  inputMode="decimal"
                  value={taxRate}
                  disabled={!isAdmin}
                  onChange={(e) => setTaxRate(e.target.value)}
                  placeholder="0"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="tax-reg-no" className="text-sm">الرقم الضريبي للشركة</Label>
                <Input
                  id="tax-reg-no"
                  dir="ltr"
                  value={taxRegNo}
                  disabled={!isAdmin}
                  onChange={(e) => setTaxRegNo(e.target.value)}
                  placeholder="اختياري — يُطبع على الفاتورة"
                  maxLength={50}
                />
              </div>
            </div>
          )}
          {isAdmin ? (
            <Button onClick={saveTaxSettings} disabled={ownerRestoreBlocked || updateTax.isPending || taxSettings.isLoading}>
              {updateTax.isPending ? ACTION_LABELS.saving : "حفظ إعدادات الضريبة"}
            </Button>
          ) : (
            <p className="text-xs text-muted-foreground">هذه الإعدادات للمدير فقط — للاطّلاع لديك صلاحية عرض فقط.</p>
          )}
        </CardContent>
      </Card>

      {/* وضع الافتتاح — الافتتاح التدريجي (١٨/٧) */}
      <Card id="sec-opening" className="scroll-mt-4">
        <CardHeader>
          <CardTitle className="text-base">وضع الافتتاح (الافتتاح التدريجي)</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-xs text-muted-foreground">
            نافذة مؤقّتة لإطلاق النظام: يُسمح خلالها ببيع المنتج <b>غير المجرود افتتاحياً</b> نقداً بالكامل حتى لو
            كان رصيده صفراً (ينزل بالسالب)، إلى أن يُجرد جرداً افتتاحياً يثبّت رصيده الحقيقي فيُقفل عليه السالب
            تلقائياً. البيع الآجل يبقى صارماً دائماً، والتفعيل يتطلّب تاريخ انتهاء (بحدّ أقصى 60 يوماً).
          </p>
          {openingMode.isLoading ? (
            <LoadingState />
          ) : openingMode.isError ? (
            <ErrorState message="تعذّر تحميل وضع الافتتاح." onRetry={() => openingMode.refetch()} />
          ) : (
            <>
              <div
                className={`rounded-lg border p-3 text-sm font-bold ${
                  openingMode.data?.active
                    ? "border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]"
                    : "border-border text-muted-foreground"
                }`}
              >
                {openingMode.data?.active
                  ? `الوضع فعّال الآن — البيع بالسالب مسموح للمنتجات غير المجرودة حتى نهاية يوم ${openingMode.data.endsAtYmd}`
                  : openingMode.data?.enabled
                    ? "الوضع مفعَّل لكن نافذته منقضية — البيع بالسالب متوقّف"
                    : "الوضع مطفأ — كل البيع يخضع لفحص المخزون الصارم"}
              </div>
              <div className="grid gap-4 sm:grid-cols-3">
                <div className="flex items-center justify-between gap-3 rounded-lg border p-3 sm:col-span-1">
                  <div>
                    <Label htmlFor="om-enabled" className="text-sm font-bold">تفعيل وضع الافتتاح</Label>
                    <p className="mt-0.5 text-xs text-muted-foreground">بيع نقدي بالسالب لغير المجرود</p>
                  </div>
                  <Switch
                    id="om-enabled"
                    checked={omEnabled}
                    disabled={!isAdmin}
                    onCheckedChange={setOmEnabled}
                    aria-label="تفعيل وضع الافتتاح"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="om-ends" className="text-sm">آخر يوم مشمول بالنافذة</Label>
                  <Input
                    id="om-ends"
                    type="date"
                    dir="ltr"
                    value={omEndsYmd}
                    disabled={!isAdmin}
                    onChange={(e) => setOmEndsYmd(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="om-maxqty" className="text-sm">سقف كمية السطر السالب (وحدة أساس)</Label>
                  <Input
                    id="om-maxqty"
                    dir="ltr"
                    inputMode="numeric"
                    value={omMaxQty}
                    disabled={!isAdmin}
                    onChange={(e) => setOmMaxQty(e.target.value)}
                    placeholder="100"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <p className="text-sm font-bold">تقدّم الافتتاح لكل فرع</p>
                {openingProgress.isLoading ? (
                  <LoadingState />
                ) : openingProgress.isError ? (
                  <ErrorState message="تعذّر تحميل مؤشر التقدّم." onRetry={() => openingProgress.refetch()} />
                ) : (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {(openingProgress.data ?? []).map((b) => {
                      const pct = b.totalVariants > 0 ? Math.round((b.openedVariants / b.totalVariants) * 100) : 0;
                      return (
                        <div key={b.branchId} className="rounded-lg border p-3">
                          <div className="flex items-center justify-between text-sm">
                            <span className="font-bold">{b.branchName}</span>
                            <span className="tabular-nums text-muted-foreground">
                              {b.openedVariants.toLocaleString("en-US")} / {b.totalVariants.toLocaleString("en-US")} مُفتتَح ({pct}%)
                            </span>
                          </div>
                          <div className="mt-2 h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                            <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                <p className="text-xs text-muted-foreground">
                  عند بلوغ الافتتاح 100% في كل الفروع أطفئ الوضع — وسيُطفأ حكماً بانقضاء التاريخ حتى لو نُسي.
                </p>
              </div>
            </>
          )}
          {isAdmin ? (
            <Button onClick={saveOpeningMode} disabled={ownerRestoreBlocked || updateOpeningMode.isPending || openingMode.isLoading}>
              {updateOpeningMode.isPending ? ACTION_LABELS.saving : "حفظ وضع الافتتاح"}
            </Button>
          ) : (
            <p className="text-xs text-muted-foreground">هذه الإعدادات للمدير فقط — للاطّلاع لديك صلاحية عرض فقط.</p>
          )}
        </CardContent>
      </Card>

      {/* منطقة الخطر — التصفير (محصور بالمالك فقط — يطابق ownerProcedure في الخادم) */}
      <div id="sec-danger" className="scroll-mt-4">
        <Card className="border-destructive/40">
          <CardHeader><CardTitle className="text-base text-destructive">منطقة الخطر — تصفير النظام</CardTitle></CardHeader>
          <CardContent className="space-y-2">
            <p className="text-xs text-muted-foreground">
              يمسح كل البيانات المُدخلة (فواتير، مخزون، عملاء، منتجات…) ويُبقي المستخدمين والفروع فقط — للبدء من جديد بنظام فارغ.
              عملية لا رجعة فيها؛ تتطلّب اسم القاعدة + كلمة المرور، وتُؤخذ نسخة أمان أولاً.
            </p>
            {isOwner ? (
              <Button variant="destructive" disabled={!onlineMaintenanceEnabled} onClick={() => setDanger({ kind: "reset" })}>تصفير النظام…</Button>
            ) : (
              <p className="text-xs font-medium text-muted-foreground">هذه العملية محصورة بمالك النظام فقط.</p>
            )}
          </CardContent>
        </Card>
      </div>

      {/* حوار التأكيد الموحّد للعمليات المدمّرة */}
      <DangerConfirmDialog
        open={danger != null}
        onOpenChange={(o) => { if (!o) setDanger(null); }}
        title={
          danger?.kind === "reset"
            ? "تصفير النظام"
            : danger?.kind === "retire-archive"
              ? "تقاعد أرشيف النسخة الاحتياطية"
              : "استعادة قاعدة البيانات"
        }
        description={
          danger?.kind === "restore-server" ? `سيُستبدَل النظام الحالي بالكامل بمحتوى النسخة «${danger.name}».`
            : danger?.kind === "restore-production" ? `ستتوقف الكتابة أثناء استبدال قاعدة البيانات بالنسخة «${danger.name}.gpg».`
            : danger?.kind === "restore-upload" ? `سيُستبدَل النظام الحالي بالكامل بمحتوى الملف «${danger.file.name}».`
            : danger?.kind === "retire-archive" ? `سيُنقل الأرشيف المشفر «${danger.name}» إلى سلة التقاعد المحمية لمدة 72 ساعة ويُخفى فوراً من السجل.`
            : "سيُمسح كل ما أُدخل ويُبقى المستخدمون والفروع فقط."
        }
        warnings={
          danger?.kind === "reset"
            ? ["كل الفواتير والمخزون والعملاء والمنتجات ستُمسح.", "لا يمكن التراجع إلا باستعادة نسخة."]
            : danger?.kind === "restore-production"
              ? ["العمليات التي أُدخلت بعد تاريخ النسخة ستزول من القاعدة المستعادة.", "إذا فشل التطبيق، يحاول الخادم الرجوع إلى نسخة الأمان قبل فتح الكتابة."]
            : danger?.kind === "retire-archive"
              ? ["تظل أحدث 3 نسخ مشفرة محمية ولا يقبل الخادم حذفها.", "تعزل الملفات المنقولة في مجلد .retiring خارج مسار الاستعادة وتزال بعد 72 ساعة عند تشغيل تدوير النسخ الاحتياطية."]
              : ["كل البيانات الحالية ستستبدل بمحتوى النسخة.", "نفذها والمتجر مغلق (لا مستخدمين متصلين)."]
        }
        confirmToken={danger?.kind === "restore-production" ? ownerRestoreConfirmation(danger.name) : confirmToken}
        confirmationLabel={danger?.kind === "restore-production" ? "اكتب عبارة التأكيد" : undefined}
        passwordLabel={danger?.kind === "restore-production" || danger?.kind === "retire-archive" || danger?.kind === "restore-server" || danger?.kind === "restore-upload" ? "كلمة مرور المالك" : undefined}
        actionLabel={danger?.kind === "reset" ? "تصفير الآن" : danger?.kind === "retire-archive" ? "تقاعد وإخفاء السجل" : "استعادة الآن"}
        showSeedToggle={danger?.kind === "reset"}
        pending={dangerPending}
        onConfirm={handleDangerConfirm}
      />
    </div>
  );
}
