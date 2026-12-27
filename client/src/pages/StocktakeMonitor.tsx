import { STOCKTAKE_SCOPE_LABEL as SCOPE_LABEL } from "@shared/inventoryTerms";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
/**
 * متابعة جلسة الجرد الحية — /stocktakes/:id
 * مرجع التصميم: jrd-sessions.jsx (قسم SessionMonitor) — hi-fi بمكونات النظام.
 * البيانات: trpc.stocktakes.monitor (refetchInterval 5000) + trpc.stocktakes.log (مدير+).
 *
 * ملاحظة للقائد/W1 (عقد الاستهلاك): هذه الشاشة تقرأ من مخرج monitor:
 *   session: { id, code, name, branchName, status, scopeType, scopeLabel?, blind, waNotify, createdAt, createdByName }
 *   assignments: [{ id, name, method, zone, status, total, counted, lastActivityAt }]
 *   recentCounts: [{ variantId, variantLabel, qty, kind, byName, at }]   ← variantId لازم لزرّ «إعادة عدّ»
 *   pendingRecounts: [{ variantId, variantLabel, reason, requestedByName }]
 *   conflicts: [{ variantId, variantLabel, qty1, by1, qty2, by2 }]
 */
import { moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { ACTION_LABELS } from "@shared/actionLabels";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { PageHeader } from "@/components/PageHeader";
import { LoadingState, ErrorState } from "@/components/PageState";
import { trpc } from "@/lib/trpc";
import { fmtDate, fmtDateTime } from "@/lib/date";
import { notify } from "@/lib/notify";
import { internalUrl } from "@/lib/siteHosts";
import { confirm } from "@/lib/confirm";
import { openWhatsApp } from "@/lib/whatsapp";
import { formatQuantity } from "@/lib/money";
import { useEffect, useRef, useState } from "react";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { useRealtimeEvent } from "@/lib/realtime";
import { REALTIME_EVENT_TYPES, type StocktakeProgressPayload } from "@shared/realtimeEvents";
import { Link, useLocation, useParams } from "wouter";
import {
  Lock,
  AlertTriangle,
  RefreshCw,
  Link as LinkIcon,
  User,
  Mail,
  Key,
  Printer,
  ListChecks,
  UserPlus,
  UserMinus,
  ScanBarcode,
  PackagePlus,
  Ban,
} from "lucide-react";

/* ───────── ثوابت العرض ───────── */
const STATUS_META: Record<string, { label: string; cls: string }> = {
  COUNTING: { label: "قيد العدّ", cls: "badge-status-pending" },
  REVIEW: { label: "قيد المراجعة", cls: "badge-stock-low" },
  APPROVED: { label: "معتمدة ومُسوّاة", cls: "badge-status-active" },
  CANCELLED: { label: "ملغاة", cls: "badge-stock-out" },
};

const KIND_META: Record<string, { label: string; cls: string }> = {
  FIRST: { label: "عدّ أول", cls: "bg-muted text-muted-foreground border-border" },
  RECOUNT: { label: "إعادة عدّ", cls: "badge-status-done" },
  VERIFY: { label: "عدّ تحقّقي", cls: "badge-status-pending" },
};
const LOG_LABEL: Record<string, string> = {
  "stocktake.create": "إنشاء الجلسة وتحديد النطاق",
  "stocktake.count": "إدخال عدّ",
  "stocktake.requestRecount": "طلب إعادة عدّ",
  "stocktake.resolveConflict": "الفصل في تعارض عدَّين",
  "stocktake.decide": "قرار فرق (تسوية/إبقاء)",
  "stocktake.approveItems": "اعتماد مرحلي لمنتجات معدودة",
  "stocktake.reopenItemReview": "إلغاء اعتماد مرحلي وإعادة فتح المنتج",
  "stocktake.firstSign": "توقيع أول على الفروقات عالية القيمة",
  "stocktake.approve": "اعتماد الجلسة وتنفيذ التسوية",
  "stocktake.forceReview": "إغلاق العدّ يدوياً والانتقال للمراجعة",
  "stocktake.cancel": "إلغاء الجلسة",
  "stocktake.regeneratePin": "توليد PIN جديد لعامل",
  "stocktake.addWorker": "إضافة عامل جرد",
  "stocktake.removeWorker": "إزالة عامل جرد",
  "stocktake.finish": "تسليم عدّ عامل",
};

/* ───────── أدوات تنسيق (أرقام لاتينية دائماً) ───────── */
const nf = (n: number | null | undefined) => formatQuantity(n ?? 0);
const dt = (v: string | number | Date | null | undefined) =>
  fmtDateTime(v);
/** وقت نسبي مقروء: «قبل ٥ دقائق» — بأرقام لاتينية. */
function rel(v: string | number | Date | null | undefined): string {
  if (!v) return "—";
  const d = new Date(v);
  const mins = Math.floor((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return "قبل لحظات";
  if (mins < 60) return `قبل ${nf(mins)} دقيقة`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `قبل ${nf(hrs)} ساعة`;
  const days = Math.floor(hrs / 24);
  if (days === 1) return "أمس";
  if (days < 30) return `قبل ${nf(days)} يوماً`;
  return fmtDate(d);
}
async function copyText(t: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(t);
    return true;
  } catch {
    return false;
  }
}

function StatusBadge({ status }: { status: string }) {
  const m = STATUS_META[status] ?? { label: status, cls: "bg-muted text-muted-foreground border-border" };
  return (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold ${m.cls}`}>
      {m.label}
    </span>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "blue" | "amber" | "emerald" | "rose" }) {
  const tones: Record<string, string> = {
    blue: "text-[var(--status-pending)]",
    amber: "text-stock-low",
    emerald: "text-money-positive",
    rose: "text-money-negative",
  };
  return (
    <Card className="p-4 gap-1">
      <p className="text-xs font-semibold text-muted-foreground">{label}</p>
      <p className={`text-2xl font-bold tabular-nums ${tone ? tones[tone] : ""}`}>{value}</p>
      {sub && <p className="text-xs text-muted-foreground">{sub}</p>}
    </Card>
  );
}

export default function StocktakeMonitor() {
  const params = useParams();
  const sessionId = Number(params.id);
  const idOk = Number.isFinite(sessionId) && sessionId > 0;
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();

  const me = trpc.auth.me.useQuery();
  const canOperation = (path: string) => canLifecycleOperation(me.data, path, true);
  const role = me.data?.role ?? "";
  const isAdmin = role === "admin";
  const isManager = isAdmin || role === "manager" || me.data?.isOwner === true;
  const canCancel = canLifecycleOperation(me.data, "stocktakes.cancel", isManager);
  const canView = canLifecycleOperation(me.data, "stocktakes.monitor", isManager || role === "warehouse");
  const canReview = canLifecycleOperation(me.data, "stocktakes.review", isManager);
  const canForceReview = canLifecycleOperation(me.data, "stocktakes.forceReview", isManager);
  const canAddWorker = canLifecycleOperation(me.data, "stocktakes.addWorker", isManager);
  const canRemoveWorker = canLifecycleOperation(me.data, "stocktakes.removeWorker", isManager);
  const canReadLog = canLifecycleOperation(me.data, "stocktakes.log", isManager);
  // مراجعة Codex #10: طابور الباركود المجهول يُشتقّ بصلاحية الوحدة (كبوّابتَي الخادم:
  // inventoryReadProcedure للعرض، inventoryManagerProcedure للحسم) لا بالأدوار الخام —
  // كي يراه/يديره مستخدمٌ مُنِح inventory:READ/FULL صراحةً وإن لم يكن manager/warehouse.
  const permOverride = (me.data?.permissionsOverride ?? null) as PermissionMap | null;
  const legacyViewUnknown =
    !!me.data?.role &&
    moduleAccessAllowed(me.data.role as RoleKey, permOverride, "inventory", "READ", ["manager", "warehouse"]);
  const legacyManageUnknown =
    !!me.data?.role &&
    moduleAccessAllowed(me.data.role as RoleKey, permOverride, "inventory", "FULL", ["manager"]);

  const canViewUnknown = canLifecycleOperation(me.data, "stocktakes.unknownScans", legacyViewUnknown);
  const canManageUnknown = canLifecycleOperation(me.data, "stocktakes.resolveUnknownScan", legacyManageUnknown);

  // بحث في العدّات — يمرَّر q للخادم ليجد أي منتج معدود (لا آخر ٢٠ فقط)، مع debounce بسيط.
  const [countSearch, setCountSearch] = useState("");
  const [countQ, setCountQ] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setCountQ(countSearch.trim()), 300);
    return () => clearTimeout(t);
  }, [countSearch]);

  // متابعة حية عبر الأحداث اللحظية المقيّدة بزمن خنق (2s throttle).
  const monitor = trpc.stocktakes.monitor.useQuery(
    { sessionId, q: countQ || undefined },
    { enabled: (idOk && canView) && canOperation("stocktakes.monitor") },
  );
  const monitorData = canOperation("stocktakes.monitor") ? monitor.data : undefined;
  // سجلّ الأحداث (تدقيق) — للمدير+ فقط.
  const log = trpc.stocktakes.log.useQuery(
    { sessionId },
    { enabled: (idOk && canReadLog) && canOperation("stocktakes.log") },
  );
  const logData = canOperation("stocktakes.log") ? log.data : undefined;
  const assignableUsers = trpc.stocktakes.assignableUsers.useQuery(undefined, {
    enabled: idOk && canOperation("stocktakes.assignableUsers"),
  });
  const assignableUsersData = canOperation("stocktakes.assignableUsers") ? assignableUsers.data : undefined;
  // طابور الباركود المجهول (ب-٤) — باركوداتٌ مُسِحت خارج نطاق الجلسة، للعرض لأمين المخزن+.
  const unknownScans = trpc.stocktakes.unknownScans.useQuery(
    { sessionId },
    { enabled: (idOk && canViewUnknown) && canOperation("stocktakes.unknownScans") },
  );
  const unknownScansData = canOperation("stocktakes.unknownScans") ? unknownScans.data : undefined;

  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingInvalidateRef = useRef(false);

  useEffect(() => {
    return () => {
      if (throttleTimerRef.current) {
        clearTimeout(throttleTimerRef.current);
      }
    };
  }, []);

  useRealtimeEvent(
    REALTIME_EVENT_TYPES.STOCKTAKE_PROGRESS,
    (event) => {
      const payload = event.payload as StocktakeProgressPayload;
      if (payload.sessionId !== sessionId) return;

      if (!throttleTimerRef.current) {
        void utils.stocktakes.monitor.invalidate();
        void utils.stocktakes.unknownScans.invalidate();
        void utils.stocktakes.log.invalidate();
        throttleTimerRef.current = setTimeout(() => {
          throttleTimerRef.current = null;
          if (pendingInvalidateRef.current) {
            pendingInvalidateRef.current = false;
            void utils.stocktakes.monitor.invalidate();
            void utils.stocktakes.unknownScans.invalidate();
            void utils.stocktakes.log.invalidate();
          }
        }, 2000);
      } else {
        pendingInvalidateRef.current = true;
      }
    },
  );
  const resolveUnknown = trpc.stocktakes.resolveUnknownScan.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        res.action === "ADD_TO_SCOPE"
          ? res.alreadyInScope
            ? "الصنف مُدرَجٌ في الجلسة سلفاً — أُغلق الباركود"
            : "أُضيف الصنف لنطاق الجرد"
          : "أُغلق الباركود المجهول",
      );
      await Promise.all([
        utils.stocktakes.unknownScans.invalidate(),
        utils.stocktakes.monitor.invalidate(),
        utils.stocktakes.remaining.invalidate(),
        utils.count.mine.invalidate(),
      ]);
    },
    onError: (e) => notify.err(e),
  });

  /* ───── حالة الحوارات ───── */
  const [recountFor, setRecountFor] = useState<{ variantId: number; label: string } | null>(null);
  const [recountReason, setRecountReason] = useState("");
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [newPin, setNewPin] = useState<{ name: string; pin: string } | null>(null);
  const [addWorkerOpen, setAddWorkerOpen] = useState(false);
  const [addMethod, setAddMethod] = useState<"PIN" | "USER">("PIN");
  const [addName, setAddName] = useState("");
  const [addUserId, setAddUserId] = useState("");
  const [addZone, setAddZone] = useState("");
  const [removeFor, setRemoveFor] = useState<{ id: number; name: string; counted: number } | null>(null);
  const [removeReason, setRemoveReason] = useState("");

  /* ───── الطفرات ───── */
  const requestRecount = trpc.stocktakes.requestRecount.useMutation({
    onSuccess: async () => {
      setRecountFor(null);
      setRecountReason("");
      notify.ok("أُرسل طلب إعادة العدّ", "سيظهر كمهمة أعلى شاشة العامل دون كشف الرصيد الدفتري.");
      await utils.stocktakes.monitor.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  const forceReview = trpc.stocktakes.forceReview.useMutation({
    onSuccess: async () => {
      notify.ok("أُغلق العدّ وانتقلت الجلسة للمراجعة");
      await Promise.all([utils.stocktakes.monitor.invalidate(), utils.stocktakes.list.invalidate()]);
      navigate(`/stocktakes/${sessionId}/review`);
    },
    onError: (e) => notify.err(e),
  });
  const cancelSession = trpc.stocktakes.cancel.useMutation({
    onSuccess: async () => {
      setCancelOpen(false);
      notify.ok("أُلغيت الجلسة");
      await utils.stocktakes.list.invalidate();
      navigate("/stocktakes");
    },
    onError: (e) => notify.err(e),
  });
  const regenPin = trpc.stocktakes.regeneratePin.useMutation({
    onSuccess: async (r, vars) => {
      const a = monitorData?.assignments.find((x: { id: number }) => x.id === vars.assignmentId);
      setNewPin({ name: a?.name ?? "العامل", pin: r.pin });
      await utils.stocktakes.monitor.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  const addWorker = trpc.stocktakes.addWorker.useMutation({
    onSuccess: async (r) => {
      setAddWorkerOpen(false);
      setAddName("");
      setAddUserId("");
      setAddZone("");
      if (r.pin) setNewPin({ name: r.name, pin: r.pin });
      notify.ok("أُضيف عامل الجرد", "أُعيد توزيع توجيه المنتجات غير المعدودة بالتساوي دون تغيير أي عدّة مسجّلة.");
      await Promise.all([
        utils.stocktakes.monitor.invalidate(),
        utils.stocktakes.remaining.invalidate(),
        utils.stocktakes.list.invalidate(),
        utils.stocktakes.log.invalidate(),
        utils.count.mine.invalidate(),
      ]);
    },
    onError: (e) => notify.err(e),
  });
  const removeWorker = trpc.stocktakes.removeWorker.useMutation({
    onSuccess: async (r) => {
      setRemoveFor(null);
      setRemoveReason("");
      notify.ok(
        "أُزيل العامل وأُبطل وصوله",
        `حُفظت ${nf(r.preservedCountRows)} عدّة سابقة وأُعيد توجيه المنتجات غير المعدودة للعمال الباقين.`,
      );
      await Promise.all([
        utils.stocktakes.monitor.invalidate(),
        utils.stocktakes.remaining.invalidate(),
        utils.stocktakes.list.invalidate(),
        utils.stocktakes.log.invalidate(),
        utils.count.mine.invalidate(),
      ]);
    },
    onError: (e) => notify.err(e),
  });

  /* ───── حواجز عرض مبكرة (بعد كل الـhooks) ───── */
  if (!idOk) return <div className="p-10 text-center text-muted-foreground">معرّف الجلسة غير صالح.</div>;
  if (me.isLoading || (canView && monitor.isLoading)) return <LoadingState />;
  if (me.data && !canView)
    return (
      <div className="mx-auto max-w-lg space-y-4 p-10 text-center">
        <div className="mx-auto grid size-16 place-items-center rounded-full bg-muted text-muted-foreground">
          <Lock aria-hidden className="size-8" />
        </div>
        <p className="font-bold">يتطلب عرض المتابعة تفويض متابعة الجرد</p>
        <p className="text-sm text-muted-foreground">لم يُمنح الحساب صلاحية متابعة جلسات الجرد.</p>
        <Link href="/"><Button variant="outline">العودة للوحة التحكم</Button></Link>
      </div>
    );
  if (monitor.error)
    return (
      <div className="space-y-4">
        <ErrorState message={monitor.error.message} onRetry={() => void monitor.refetch()} />
        <div className="text-center">
          <Link href="/stocktakes"><Button variant="outline">→ جلسات الجرد</Button></Link>
        </div>
      </div>
    );
  if (!monitorData) return <div className="p-10 text-center text-muted-foreground">الجلسة غير موجودة.</div>;

  const { session: s, assignments, recentCounts, pendingRecounts, conflicts } = monitorData;
  const total = monitorData.progress.total;
  const counted = monitorData.progress.counted;
  const remaining = Math.max(0, total - counted);
  const pct = total > 0 ? Math.round((counted / total) * 100) : 0;
  const currentAssignments = assignments.filter((a: { status: string }) => a.status !== "REMOVED");
  const removedAssignments = assignments.filter((a: { status: string }) => a.status === "REMOVED");
  const activeWorkerCount = currentAssignments.filter((a: { status: string }) => a.status === "ACTIVE").length;
  const submittedCount = currentAssignments.filter((a: { status: string }) => a.status === "SUBMITTED").length;
  const isCounting = s.status === "COUNTING";
  const scopeLabel = (s as unknown as { scopeLabel?: string }).scopeLabel ?? SCOPE_LABEL[s.scopeType] ?? s.scopeType;
  const availableUsers = (assignableUsersData ?? []).filter(
    (u) => !currentAssignments.some((a: { method: string; userId: number | null; status: string }) =>
      a.method === "USER" && a.status === "ACTIVE" && Number(a.userId) === Number(u.id)),
  );

  /* ───── أفعال ───── */
  async function onForceReview() {
    const ok = await confirm({
      variant: "warning",
      title: "إنهاء العدّ والانتقال للمراجعة",
      description: (
        <>
          سيُغلق العدّ الآن وتُعتبر كل التكليفات مُسلَّمة، وتنتقل الجلسة لقيد المراجعة.
          {" "}
          سيقبل النظام الإنهاء فقط بعد اكتمال عدّ كل منتجات النطاق ({nf(counted)} من {nf(total)}).
        </>
      ),
      confirmText: "إنهاء العدّ",
    });
    if (!ok) return;
    (canOperation("stocktakes.forceReview") && forceReview.mutate({ sessionId }));
  }

  async function onRegenPin(a: { id: number; name: string }) {
    const ok = await confirm({
      variant: "warning",
      title: "توليد PIN جديد",
      description: (
        <>
          سيُبطل رمز PIN الحالي للعامل <b>{a.name}</b> فوراً ويُستبدل برمز جديد يظهر <b>مرة واحدة</b> فقط.
        </>
      ),
      confirmText: "توليد",
    });
    if (!ok) return;
    (canOperation("stocktakes.regeneratePin") && regenPin.mutate({ assignmentId: a.id }));
  }

  function notifyRecountWa(label: string) {
    const link = internalUrl(`/count/${s.code}`);
    openWhatsApp(
      null,
      [
        "طلب اعادة عد في الجرد",
        `الجلسة: ${s.name} (${s.code})`,
        `الصنف: ${label}`,
        `رابط شاشة العد: ${link}`,
        "يرجى فتح شاشة العد وتنفيذ مهمة اعادة العد الظاهرة اعلى الشاشة.",
      ].join("\n"),
    );
  }

  function remind(a: { name: string; zone: string | null; counted: number; total: number }) {
    const link = internalUrl(`/count/${s.code}`);
    const targetTotal = a.total > 0 ? a.total : total;
    openWhatsApp(
      null,
      [
        "تذكير بعد الجرد",
        `الجلسة: ${s.name} (${s.code})`,
        a.zone ? `المنطقة: ${a.zone}` : "",
        `تقدمك: ${nf(a.counted)} من ${nf(targetTotal)} منتج`,
        `رابط شاشة العد: ${link}`,
        "يرجى اكمال العد ثم تسليمه. شكرا.",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  async function copyCountLink() {
    const link = internalUrl(`/count/${s.code}`); // بوّابة عدّ داخلية ⇒ دومين الشركة حتماً
    const ok = await copyText(link);
    if (ok) notify.ok("نُسخ رابط بوابة العدّ", link);
    else notify.warn("تعذّر النسخ — انسخه يدوياً", link);
  }

  function submitRecount(notifyViaWa = false) {
    if (!recountFor) return;
    const reason = recountReason.trim();
    if (reason.length < 3) {
      notify.warn("سبب الطلب إلزامي (٣ أحرف على الأقل) — يُسجَّل في سجلّ التدقيق.");
      return;
    }
    const targetLabel = recountFor.label;
    if (canOperation("stocktakes.requestRecount")) {
      requestRecount.mutate(
        { sessionId, variantId: recountFor.variantId, reason },
        { onSuccess: () => { if (notifyViaWa && s.waNotify) notifyRecountWa(targetLabel); } },
      );
    }
  }

  function submitAddWorker() {
    const selectedUser = availableUsers.find((u) => Number(u.id) === Number(addUserId));
    const name = addMethod === "USER" ? selectedUser?.name ?? "" : addName.trim();
    if (!name) {
      notify.warn(addMethod === "USER" ? "اختر حساب الموظف" : "اكتب اسم عامل الجرد");
      return;
    }
    (canOperation("stocktakes.addWorker") && addWorker.mutate({
      sessionId,
      name,
      method: addMethod,
      userId: addMethod === "USER" ? Number(addUserId) : undefined,
      zone: addZone.trim() || undefined,
    }));
  }

  function submitRemoveWorker() {
    if (!removeFor) return;
    const reason = removeReason.trim();
    if (reason.length < 3) {
      notify.warn("سبب الإزالة مطلوب (٣ أحرف على الأقل) لحفظ سجل التدقيق.");
      return;
    }
    (canOperation("stocktakes.removeWorker") && removeWorker.mutate({ sessionId, assignmentId: removeFor.id, reason }));
  }

  return (
    <div className="space-y-4">
      {/* مسار الرجوع */}
      <div className="flex items-center gap-2 text-sm">
        <Link href="/stocktakes" className="font-semibold text-primary hover:underline">
          → جلسات الجرد
        </Link>
        <span className="text-border">/</span>
        <span className="text-muted-foreground">{s.name}</span>
      </div>

      {/* الترويسة */}
      <PageHeader
        title={
          <span className="flex items-center gap-3">
            {s.name}
            <StatusBadge status={s.status} />
          </span>
        }
        description={
          <>
            <span className="font-mono" dir="ltr">{s.code}</span> · {s.branchName} · {scopeLabel}
            {s.blind && (
              <span className="badge-status-done mr-2 inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold">
                جرد أعمى
              </span>
            )}
          </>
        }
        actions={
          <>
            {canCancel && (s.status === "COUNTING" || s.status === "REVIEW") && (
              <Button variant="destructive" size="sm" onClick={() => setCancelOpen(true)} disabled={!canOperation("stocktakes.cancel")}>
                إلغاء الجلسة
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={() => void copyCountLink()}>
              نسخ رابط العدّ
            </Button>
            {canAddWorker && isCounting && (
              <Button variant="outline" size="sm" onClick={() => setAddWorkerOpen(true)} disabled={!canOperation("stocktakes.addWorker")}>
                <UserPlus aria-hidden className="size-4" /> إضافة عامل جرد
              </Button>
            )}
            <Link href={`/stocktakes/${sessionId}/remaining`}>
              <Button variant="outline" size="sm">
                <ListChecks aria-hidden className="size-4" /> عرض المنتجات المتبقية ({nf(remaining)})
              </Button>
            </Link>
            <Link href={`/stocktakes/${sessionId}/sheets`}>
              <Button variant="outline" size="sm">
                <Printer aria-hidden className="size-4" /> قوائم عدّ ورقية
              </Button>
            </Link>
            {s.status === "APPROVED" && (
              <Link href={`/stocktakes/${sessionId}/report`}>
                <Button size="sm">المحضر والتقرير</Button>
              </Link>
            )}
            {canReview && (s.status === "COUNTING" || s.status === "REVIEW" || s.status === "APPROVED") && (
              <Link href={`/stocktakes/${sessionId}/review`}>
                <Button size="sm" variant={s.status === "REVIEW" ? "default" : "outline"}>
                  {s.status === "COUNTING"
                    ? "المراجعة الحية والاعتماد المرحلي"
                    : s.status === "REVIEW"
                      ? "المراجعة والاعتماد النهائي"
                      : "شاشة المراجعة"}
                </Button>
              </Link>
            )}
            {isCounting && (
              <Button
                size="sm"
                variant={submittedCount === currentAssignments.length ? "default" : "outline"}
                disabled={!canOperation("stocktakes.forceReview") || (!canForceReview || counted < total || forceReview.isPending)}
                title={
                  canForceReview
                    ? counted < total
                      ? "العدّ لم يكتمل — يجب عدّ المنتجات المتبقية أولاً"
                      : ""
                    : "يتطلب إنهاء العدّ تفويض إنهاء جلسة الجرد"
                }
                onClick={() => void onForceReview()}
              >
                {forceReview.isPending ? ACTION_LABELS.closing : "إنهاء العدّ والانتقال للمراجعة"}
              </Button>
            )}
          </>
        }
      />

      {s.status === "CANCELLED" && (
        <div className="badge-stock-out rounded-lg border px-4 py-2.5 text-sm">
          أُلغيت هذه الجلسة — لا عدّ ولا تسوية عليها.
        </div>
      )}

      {/* تعارضات وإعادات عدّ معلّقة */}
      {conflicts.length > 0 && (
        <div className="badge-stock-out space-y-1 rounded-lg border px-4 py-2.5 text-sm">
          <p className="inline-flex items-center gap-1.5 font-bold">
            <AlertTriangle aria-hidden className="size-4" /> تعارض عدَّين على {nf(conflicts.length)} منتج — يحجب الاعتماد حتى يُفصل فيه:
          </p>
          {conflicts.map((c: { variantId: number; variantLabel: string; qty1: number; by1: string; qty2: number; by2: string }) => (
            <p key={c.variantId} className="text-xs">
              {c.variantLabel}: {c.by1} عدّ <b dir="ltr">{nf(c.qty1)}</b> — {c.by2} عدّ <b dir="ltr">{nf(c.qty2)}</b>
            </p>
          ))}
          {canReview && (
            <Link href={`/stocktakes/${sessionId}/review`} className="text-xs font-bold underline">
              الفصل في شاشة المراجعة ←
            </Link>
          )}
        </div>
      )}
      {pendingRecounts.length > 0 && (
        <div className="badge-status-done space-y-1 rounded-lg border px-4 py-2.5 text-sm">
          <p className="inline-flex items-center gap-1.5 font-bold">
            <RefreshCw aria-hidden className="size-4" /> {nf(pendingRecounts.length)} طلب إعادة عدّ بانتظار العامل:
          </p>
          {pendingRecounts.map((r: { variantId: number; variantLabel: string; reason: string; requestedByName: string }) => (
            <div key={r.variantId} className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span>{r.variantLabel} — السبب: {r.reason} (طلبها {r.requestedByName})</span>
              {s.waNotify && (
                <Button size="sm" variant="ghost" className="h-6 px-2 text-xs text-[var(--brand-whatsapp)]" onClick={() => notifyRecountWa(r.variantLabel)}>
                  <Mail aria-hidden className="size-3.5" /> اشعار واتساب
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      {/* طابور الباركود المجهول (ب-٤): باركوداتٌ مُسِحت خارج نطاق الجلسة */}
      {(unknownScansData?.length ?? 0) > 0 && (
        <div className="space-y-2 rounded-lg border px-4 py-3 text-sm badge-status-pending">
          <p className="inline-flex items-center gap-1.5 font-bold">
            <ScanBarcode aria-hidden className="size-4" /> {nf(unknownScansData!.length)} باركود
            مُسِح خارج نطاق الجلسة — راجعها: أضِف الصنف للنطاق أو تجاهل
          </p>
          <div className="space-y-1.5">
            {unknownScansData!.map((u) => (
              <div
                key={u.barcode}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-background/60 px-3 py-2"
              >
                <span className="font-mono text-xs font-bold" dir="ltr">
                  {u.barcode}
                </span>
                <span className="text-xs text-muted-foreground">
                  {u.resolvedName
                    ? `صنف معروف: ${u.resolvedName}${u.alreadyInScope ? " (مُدرَج سلفاً)" : ""}`
                    : "غير معروف في الكتالوج"}
                </span>
                <span className="text-xs text-muted-foreground">
                  {nf(u.occurrences)}× · آخر مسح: {u.lastScannedBy || "—"}
                </span>
                {canManageUnknown && (
                  <span className="ms-auto flex items-center gap-2">
                    {u.resolvable && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 gap-1 text-xs"
                        disabled={!canOperation("stocktakes.resolveUnknownScan") || (resolveUnknown.isPending)}
                        onClick={async () => {
                          const ok = await confirm({
                            title: "إضافة الصنف لنطاق الجرد",
                            description: `سيُضاف «${u.resolvedName}» إلى هذه الجلسة ليُعدّ. متابعة؟`,
                            confirmText: "أضِف للنطاق",
                          });
                          if (!ok) return;
                          (canOperation("stocktakes.resolveUnknownScan") && resolveUnknown.mutate({
                            sessionId,
                            barcode: u.barcode,
                            action: "ADD_TO_SCOPE",
                          }));
                        }}
                      >
                        <PackagePlus aria-hidden className="size-3.5" /> أضِف للنطاق
                      </Button>
                    )}
                    {u.alreadyInScope && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 gap-1 text-xs"
                        disabled={!canOperation("stocktakes.resolveUnknownScan") || (resolveUnknown.isPending)}
                        onClick={() =>
                          (canOperation("stocktakes.resolveUnknownScan") && resolveUnknown.mutate({
                            sessionId,
                            barcode: u.barcode,
                            action: "ADD_TO_SCOPE",
                          }))
                        }
                      >
                        <PackagePlus aria-hidden className="size-3.5" /> أغلِق (مُدرَج)
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 gap-1 text-xs"
                      disabled={!canOperation("stocktakes.resolveUnknownScan") || (resolveUnknown.isPending)}
                      onClick={async () => {
                        const ok = await confirm({
                          variant: "warning",
                          title: "تجاهل الباركود المجهول",
                          description:
                            "سيُغلق هذا الباركود بلا إضافته للنطاق (يبقى في السجل). متابعة؟",
                          confirmText: "تجاهل",
                        });
                        if (!ok) return;
                        (canOperation("stocktakes.resolveUnknownScan") && resolveUnknown.mutate({
                          sessionId,
                          barcode: u.barcode,
                          action: "DISMISS",
                        }));
                      }}
                    >
                      <Ban aria-hidden className="size-3.5" /> تجاهل
                    </Button>
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* مؤشرات */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="المنتجات المتبقية" value={nf(remaining)} sub="يمكن عرضها وطباعتها وتصديرها لتوجيه العمال" tone={remaining === 0 ? "emerald" : "blue"} />
        <Stat label="تقدم العدّ" value={`${nf(counted)} / ${nf(total)}`} sub="منتج معدود" tone="blue" />
        <Stat label="نسبة الإنجاز" value={`${nf(pct)}٪`} />
        <Stat
          label="عمّال الجرد"
          value={nf(currentAssignments.length)}
          sub={removedAssignments.length > 0
            ? `${nf(activeWorkerCount)} نشط · ${nf(removedAssignments.length)} أُزيلوا مع حفظ السجل`
            : submittedCount > 0 ? `${nf(submittedCount)} سلّموا العدّ` : "الكل يعمل الآن"}
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* العمّال */}
        <Card className="gap-0 py-0">
          <CardHeader className="border-b px-4 py-4">
            <CardTitle className="text-base">عمّال الجرد وروابط العدّ</CardTitle>
          <p className="text-xs text-muted-foreground">كل عامل يرى قائمة الجرد المشتركة دون الرصيد الدفتري؛ توجيه المنتجات يتم ميدانياً.</p>
          </CardHeader>
          <div className="divide-y">
            {currentAssignments.map(
              (a: {
                id: number;
                name: string;
                method: string;
                zone: string | null;
                status: string;
                userId: number | null;
                total: number;
                counted: number;
                lastActivityAt: string | Date | null;
              }) => (
                <div key={a.id} className="flex flex-wrap items-center gap-3 p-4">
                  <div className="grid size-10 shrink-0 place-items-center rounded-full bg-primary/10 text-sm font-bold text-primary">
                    {a.name.trim().slice(0, 2)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-1.5 font-bold">
                      {a.name}
                      {a.status === "SUBMITTED" ? (
                        <span className="badge-status-active inline-flex items-center rounded-full px-2 py-0.5 text-2xs font-semibold">
                          سلّم العدّ
                        </span>
                      ) : (
                        <span className="badge-status-pending inline-flex items-center rounded-full px-2 py-0.5 text-2xs font-semibold">
                          يعدّ الآن
                        </span>
                      )}
                      {a.method === "PIN" ? (
                        <span className="badge-stock-low inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-semibold">
                          <LinkIcon aria-hidden className="size-3" /> رابط خارجي PIN
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full border bg-muted px-2 py-0.5 text-2xs font-semibold text-muted-foreground">
                          <User aria-hidden className="size-3" /> حساب داخل النظام
                        </span>
                      )}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {a.zone ? <>المنطقة: {a.zone} · </> : null}آخر نشاط {rel(a.lastActivityAt)}
                    </p>
                    <p className="mt-1.5 text-xs tabular-nums text-muted-foreground">
                      سجّل {nf(a.counted)} عدّات في القائمة المشتركة
                    </p>
                  </div>
                  <div className="flex flex-col items-end gap-1.5">
                    {isCounting && (
                      <div className="flex flex-wrap justify-end gap-1">
                        {a.status === "ACTIVE" && s.waNotify && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-[var(--brand-whatsapp)]"
                            title="فتح واتساب برسالة تذكير جاهزة"
                            onClick={() => remind(a)}
                          >
                            <Mail aria-hidden className="size-4" /> تذكير واتساب
                          </Button>
                        )}
                        {a.status === "ACTIVE" && a.method === "PIN" && (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!canOperation("stocktakes.regeneratePin") || (regenPin.isPending)}
                            title="يُبطل الرمز الحالي ويولّد رمزاً جديداً يظهر مرة واحدة"
                            onClick={() => void onRegenPin(a)}
                          >
                            <Key aria-hidden className="size-4" /> PIN جديد
                          </Button>
                        )}
                        {canRemoveWorker && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-destructive"
                            disabled={!canOperation("stocktakes.removeWorker") || (removeWorker.isPending || (a.status === "ACTIVE" && activeWorkerCount <= 1))}
                            title={a.status === "ACTIVE" && activeWorkerCount <= 1
                              ? "أضف العامل البديل أولاً، ثم أزل هذا العامل"
                              : "إبطال وصول العامل مع حفظ كل العدّات السابقة"}
                            onClick={() => {
                              setRemoveReason("");
                              setRemoveFor({ id: a.id, name: a.name, counted: a.counted });
                            }}
                          >
                            <UserMinus aria-hidden className="size-4" /> إزالة
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              ),
            )}
          </div>
          {removedAssignments.length > 0 && (
            <details className="border-t bg-muted/20 px-4 py-3 text-sm">
              <summary className="cursor-pointer font-semibold text-muted-foreground">
                سجل العمال الذين تمت إزالتهم ({nf(removedAssignments.length)})
              </summary>
              <div className="mt-3 space-y-2">
                {removedAssignments.map((a: {
                  id: number;
                  name: string;
                  counted: number;
                  removedAt: string | Date | null;
                  removalReason: string | null;
                }) => (
                  <div key={a.id} className="rounded-md border bg-card px-3 py-2">
                    <p className="font-semibold">{a.name} · حفظ النظام {nf(a.counted)} عدّة</p>
                    <p className="text-xs text-muted-foreground">
                      {a.removalReason || "دون سبب مسجّل"} · {a.removedAt ? dt(a.removedAt) : "—"}
                    </p>
                  </div>
                ))}
              </div>
            </details>
          )}
        </Card>

        {/* آخر العدّات + السجلّ */}
        <div className="space-y-4">
          <Card className="gap-0 py-0">
            <CardHeader className="border-b px-4 py-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <CardTitle className="text-base">آخر الكميات المُدخلة</CardTitle>
                  <p className="text-xs text-muted-foreground">
                    {countQ
                      ? "نتائج البحث في كل العدّات — اطلب إعادة عدّ لأي منتج."
                      : `بثّ حيّ (آخر ${nf(20)}) — اسم العامل ووقت الإدخال، دون كشف الفروقات قبل المراجعة.`}
                  </p>
                </div>
                <UnifiedSearchInput
                  barcode={false}
                  debounceMs={0}
                  value={countSearch}
                  onChange={setCountSearch}
                  placeholder="بحث في العدّات: اسم / رمز الصنف…"
                  className="w-48"
                  inputClassName="h-8 text-xs"
                />
              </div>
            </CardHeader>
            <div className="max-h-[420px] divide-y overflow-auto">
              {recentCounts.map(
                (
                  c: {
                    variantId: number;
                    variantLabel: string;
                    qty: number;
                    kind: string;
                    byName: string;
                    at: string | Date;
                    baseUnit?: string | null;
                  },
                  i: number,
                ) => {
                  const k = KIND_META[c.kind] ?? KIND_META.FIRST;
                  return (
                    <div key={`${c.variantId}-${i}`} className="flex items-center justify-between gap-2 px-4 py-2.5 text-sm">
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-semibold">{c.variantLabel}</p>
                        <p className="text-xs text-muted-foreground">
                          {c.byName} · {rel(c.at)}
                          {c.kind !== "FIRST" && (
                            <span className={`mr-1.5 inline-flex items-center rounded-full border px-1.5 py-0 text-2xs font-semibold ${k.cls}`}>
                              {k.label}
                            </span>
                          )}
                        </p>
                      </div>
                      <span className="rounded-md bg-muted px-2 py-0.5 font-mono text-xs tabular-nums" dir="ltr">
                        {nf(c.qty)}
                        {c.baseUnit ? <span className="ml-1 font-sans text-muted-foreground">{c.baseUnit}</span> : null}
                      </span>
                      {isCounting && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="text-[var(--status-done)]"
                          aria-label={`طلب إعادة عدّ لـ ${c.variantLabel}`}
                          title="طلب إعادة عدّ لهذا المنتج (سبب إلزامي)"
                          onClick={() => {
                            setRecountReason("");
                            setRecountFor({ variantId: c.variantId, label: c.variantLabel });
                          }} disabled={!canOperation("stocktakes.requestRecount")}
                        >
                          <RefreshCw aria-hidden className="size-4" />
                        </Button>
                      )}
                    </div>
                  );
                },
              )}
              {recentCounts.length === 0 && (
                <p className="p-6 text-center text-sm text-muted-foreground">
                  {countQ ? "لا عدّات مطابقة للبحث." : "لم تُدخل كميات بعد."}
                </p>
              )}
            </div>
          </Card>

          {canReadLog && (
            <Card className="gap-0 py-0">
              <CardHeader className="border-b px-4 py-4">
                <CardTitle className="text-base">سجلّ الجلسة (تدقيق)</CardTitle>
                <p className="text-xs text-muted-foreground">من فعل ماذا ومتى — يُكتب آلياً ولا يُعدَّل.</p>
              </CardHeader>
              <div className="max-h-[320px] divide-y overflow-auto">
                {(logData ?? []).map(
                  (l: { at: string | Date; byName: string; action: string; detail?: string | null }, i: number) => (
                    <div key={i} className="flex items-start gap-3 px-4 py-2.5 text-sm">
                      <span className="mt-1.5 size-2 shrink-0 rounded-full bg-primary/50"></span>
                      <div>
                        <p>
                          {LOG_LABEL[l.action] ?? l.action}
                          {l.detail && <span className="text-muted-foreground"> — {l.detail}</span>}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {l.byName} · {dt(l.at)}
                        </p>
                      </div>
                    </div>
                  ),
                )}
                {logData && logData.length === 0 && (
                  <p className="p-6 text-center text-sm text-muted-foreground">لا أحداث مسجّلة بعد.</p>
                )}
              </div>
            </Card>
          )}
        </div>
      </div>

      {/* إضافة عامل أثناء العدّ — PIN خارجي أو حساب موظف داخلي. */}
      <Dialog open={addWorkerOpen} onOpenChange={setAddWorkerOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>إضافة عامل جرد</DialogTitle>
            <DialogDescription>
              سيظهر للعامل نطاق الجرد المشترك دون الرصيد الدفتري. يعيد النظام توزيع توجيه المنتجات المتبقية فقط، ولا يغيّر العدّات السابقة.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="stocktake-worker-method">طريقة الدخول</Label>
              <AppSelect
                id="stocktake-worker-method"
                value={addMethod}
                onValueChange={(next) => {
                  setAddMethod(next as "PIN" | "USER");
                  setAddName("");
                  setAddUserId("");
                }}
                className="h-10 px-3 text-sm"
              >
                <option value="PIN">عامل ميداني برمز PIN</option>
                <option value="USER">موظف بحساب داخل النظام</option>
              </AppSelect>
            </div>
            {addMethod === "PIN" ? (
              <div className="space-y-1.5">
                <Label htmlFor="stocktake-worker-name">اسم العامل</Label>
                <input
                  id="stocktake-worker-name"
                  value={addName}
                  onChange={(e) => setAddName(e.target.value)}
                  maxLength={120}
                  placeholder="مثال: علي حسن"
                  className="h-10 w-full rounded-md border bg-card px-3 text-sm"
                />
              </div>
            ) : (
              <div className="space-y-1.5">
                <Label htmlFor="stocktake-worker-user">حساب الموظف</Label>
                <AppSelect
                  id="stocktake-worker-user"
                  value={addUserId}
                  onValueChange={(next) => setAddUserId(next)}
                  className="h-10 px-3 text-sm"
                >
                  <option value="">اختر الموظف…</option>
                  {availableUsers.map((u) => (
                    <option key={u.id} value={u.id}>{u.name} — {u.role}</option>
                  ))}
                </AppSelect>
                {availableUsers.length === 0 && !assignableUsers.isLoading && (
                  <p className="text-xs text-muted-foreground">لا توجد حسابات أخرى متاحة للإضافة.</p>
                )}
              </div>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="stocktake-worker-zone">المنطقة أو الفريق (اختياري)</Label>
              <input
                id="stocktake-worker-zone"
                value={addZone}
                onChange={(e) => setAddZone(e.target.value)}
                maxLength={120}
                placeholder="مثال: الطابق الأول / القرطاسية"
                className="h-10 w-full rounded-md border bg-card px-3 text-sm"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setAddWorkerOpen(false)}>إلغاء</Button>
            <Button disabled={!canOperation("stocktakes.addWorker") || (addWorker.isPending)} onClick={submitAddWorker}>
              {addWorker.isPending ? "جارٍ الإضافة…" : "إضافة وتوزيع التوجيه"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* إزالة آمنة: لا حذف للعدّات، ويُطلب سبب تدقيقي إلزامي. */}
      <Dialog open={removeFor != null} onOpenChange={(open) => { if (!open) setRemoveFor(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>إزالة عامل الجرد</DialogTitle>
            <DialogDescription>
              سيُبطل وصول <b className="text-foreground">{removeFor?.name}</b> فوراً، مع حفظ {nf(removeFor?.counted)} عدّة سابقة باسمه وإعادة توجيه المنتجات غير المعدودة للعمال الباقين.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="stocktake-remove-reason">سبب الإزالة (إلزامي — يظهر في سجل التدقيق)</Label>
            <Textarea
              id="stocktake-remove-reason"
              rows={3}
              maxLength={255}
              value={removeReason}
              onChange={(e) => setRemoveReason(e.target.value)}
              placeholder="مثال: انتهاء الوردية أو استبدال العامل"
            />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRemoveFor(null)}>رجوع</Button>
            <Button variant="destructive" disabled={!canOperation("stocktakes.removeWorker") || (removeWorker.isPending)} onClick={submitRemoveWorker}>
              {removeWorker.isPending ? "جارٍ الإزالة…" : "إبطال الوصول مع حفظ السجل"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* حوار طلب إعادة العدّ — سبب إلزامي */}
      <Dialog open={recountFor != null} onOpenChange={(o) => { if (!o) setRecountFor(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>طلب إعادة عدّ ثانية</DialogTitle>
            <DialogDescription>
              سيظهر المنتج <b className="text-foreground">{recountFor?.label}</b> كمهمة إعادة عدّ في شاشة
              العامل، دون كشف الرصيد الدفتري أو سبب الفرق له.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="monitor-recount-reason">سبب الطلب (إلزامي — يُسجَّل في سجلّ التدقيق)</Label>
            <Textarea
              id="monitor-recount-reason"
              rows={2}
              value={recountReason}
              onChange={(e) => setRecountReason(e.target.value)}
              placeholder="مثال: فرق عالي القيمة — تأكيد العدّ"
            />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRecountFor(null)}>إلغاء</Button>
            {s.waNotify && (
              <Button variant="outline" className="text-[var(--brand-whatsapp)]" onClick={() => submitRecount(true)} disabled={!canOperation("stocktakes.requestRecount") || requestRecount.isPending}>
                <Mail aria-hidden className="size-4" /> ارسال واشعار واتساب
              </Button>
            )}
            <Button onClick={() => submitRecount(false)} disabled={!canOperation("stocktakes.requestRecount") || (requestRecount.isPending)}>
              {requestRecount.isPending ? ACTION_LABELS.sending : "إرسال الطلب للعامل"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* حوار إلغاء الجلسة — admin فقط */}
      <Dialog open={cancelOpen} onOpenChange={setCancelOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>إلغاء جلسة الجرد</DialogTitle>
            <DialogDescription>
              ستُلغى الجلسة <b className="text-foreground" dir="ltr">{s.code}</b> نهائياً — تبقى العدّات
              المسجّلة موثّقة للاطلاع، ولا تُنفَّذ أي تسوية على المخزون.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="monitor-cancel-reason">سبب الإلغاء (اختياري — يُسجَّل في سجلّ التدقيق)</Label>
            <Textarea id="monitor-cancel-reason" rows={2} value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCancelOpen(false)}>رجوع</Button>
            <Button
              variant="destructive"
              disabled={!canOperation("stocktakes.cancel") || (cancelSession.isPending)}
              onClick={() => (canOperation("stocktakes.cancel") && cancelSession.mutate({ sessionId, reason: cancelReason.trim() || undefined }))}
            >
              {cancelSession.isPending ? ACTION_LABELS.cancelling : "تأكيد إلغاء الجلسة"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* حوار عرض الـPIN الجديد — يظهر مرة واحدة */}
      <Dialog open={newPin != null} onOpenChange={(o) => { if (!o) setNewPin(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>رمز PIN الجديد</DialogTitle>
            <DialogDescription>
              للعامل <b className="text-foreground">{newPin?.name}</b> — يظهر هذه المرة فقط، انسخه وسلّمه له
              عبر قناة آمنة.
            </DialogDescription>
          </DialogHeader>
          <p className="rounded-lg border border-dashed bg-muted py-4 text-center font-mono text-3xl font-bold tracking-[0.5em]" dir="ltr">
            {newPin?.pin}
          </p>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={async () => {
                if (!newPin) return;
                const link = internalUrl(`/count/${s.code}`); // بوّابة عدّ داخلية ⇒ دومين الشركة حتماً
                const ok = await copyText(`رابط العدّ: ${link}\nPIN: ${newPin.pin}`);
                notify[ok ? "ok" : "warn"](ok ? "نُسخ الرابط مع الرمز" : "تعذّر النسخ — انسخه يدوياً");
              }}
            >
              نسخ الرابط + الرمز
            </Button>
            <Button onClick={() => setNewPin(null)}>تم</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
