// شاشة «تذكيرات الذمم الآجلة» — مراجعة يومية للعملاء المتأخّرين ≥٧ أيام + إرسال واتساب يدوي.
//
// القرار السياسي (المالك، ٤/٧/٢٦): مراجعة يدوية ⇒ إرسال يدوي عبر واتساب — لا cron ولا أوتوماتيك.
// كل تذكير مُرسَل يُسجَّل في `arReminders` مع snapshots اللحظية (مبلغ + أقدم فاتورة + نصّ الرسالة).
// نافذة التبريد ٧ أيام تمنع تكرار العميل في القائمة قبل استحقاق تذكير جديد.
import { useMemo, useState } from "react";
import { normalizeSearchText } from "@shared/searchNormalize";
import { WA_AR_SEND_SKIP_REASON_LABELS } from "@shared/terms";
import { FILTER_LABELS } from "@shared/uiContracts";
import { Send, SkipForward, Clock, RotateCcw, History, CalendarClock, Landmark, Info, Bot, Printer, Download, Phone, UserCheck, FileText } from "lucide-react";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { notify } from "@/lib/notify";
import { sum, D } from "@/lib/money";
import { openWhatsApp, sanitizeForWhatsApp, toIraqiIntl } from "@/lib/whatsapp";
import { PageHeader } from "@/components/PageHeader";
import { LoadingState, ErrorState } from "@/components/PageState";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { Textarea } from "@/components/ui/textarea";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { CustomerDossierDrawer } from "@/components/crm/CustomerDossierDrawer";
import { WhatsAppShare } from "@/components/WhatsAppShare";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { fmtDateTime } from "@/lib/date";
import { RowActions } from "@/components/list";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { exportRows } from "@/lib/export";
import { dashboardActionBranchId } from "@/lib/dashboardActionScope";

const COMPANY_NAME = "المكتبة العربية للطباعة والقرطاسية";

/** بناء رسالة تذكير ودّية بالعربية — نفس نبرة `buildStatementMessage` القائمة، مركّزة على المبلغ + أقدم فاتورة. */
function buildReminderMessage(row: {
  customerName: string;
  totalUnpaid: string;
  oldestInvoiceDate: string;
  daysOverdue: number;
  isOpeningBalance?: boolean;
}): string {
  const amount = Number(row.totalUnpaid).toLocaleString("ar-IQ-u-nu-latn", { maximumFractionDigits: 2 });
  const lines: string[] = [
    `السلام عليكم ${row.customerName}،`,
    `تذكير ودّي بمستحقات لدى ${COMPANY_NAME}.`,
    "",
    // «المبلغ المستحقّ عن الفواتير المتأخّرة» لا «الرصيد» — القيمة = min(متبقّي الفواتير، الرصيد
    // الجاري)، وقد تقلّ عن رصيد كشف الحساب (افتتاحي مدين فوق الفواتير) فتسمية «الرصيد» تكون كاذبة.
    // مدين الرصيد الافتتاحي (بلا فواتير نظام): المبلغ = كامل الرصيد المُدوَّر، والصياغة تناسبه.
    row.isOpeningBalance ? `الرصيد المستحقّ (رصيد سابق مُدوَّر):` : `المبلغ المستحقّ عن الفواتير المتأخّرة:`,
    `*${amount} د.ع.*`,
    "",
    row.isOpeningBalance
      ? `الرصيد قائم منذ: ${row.oldestInvoiceDate} (${row.daysOverdue} يوماً)`
      : `أقدم فاتورة غير مدفوعة: ${row.oldestInvoiceDate} (${row.daysOverdue} يوماً)`,
    "",
    "يرجى مراجعة الرصيد والتسديد في أقرب وقت ممكن.",
    "إن كان هناك أيّ فرق أو استفسار، تواصلوا معنا.",
    "",
    "شكراً لتعاونكم.",
    COMPANY_NAME,
  ];
  return sanitizeForWhatsApp(lines.join("\n"));
}

function fmtAmount(v: string | number): string {
  return Number(v).toLocaleString("ar-IQ-u-nu-latn", { maximumFractionDigits: 2 });
}

/** أَسباب تَخطّي flowNotify (رُموز إنجليزية — راجِع server/services/whatsapp/flowNotify.ts) مُترجَمة
 *  لِلعَربية. بَعض الأَسباب المُرسَلة مِن الخادِم عَربية جاهِزة أَصلاً (مِثلاً «لا رَقم هاتف...») ⇒
 *  تَمُرّ كَما هي (fallback). */
const SEND_VIA_API_REASON_AR: Record<string, string> = WA_AR_SEND_SKIP_REASON_LABELS;
function sendViaApiReasonAr(reason: string): string {
  return SEND_VIA_API_REASON_AR[reason] ?? reason;
}

function daysBadgeCls(days: number): string {
  if (days >= 90) return "bg-destructive/15 text-destructive font-semibold";
  if (days >= 60) return "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)] font-semibold";
  if (days >= 30) return "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]";
  return "bg-muted text-muted-foreground";
}

/** فلتر شريحة التقادم — نفس حدود daysBadgeCls (٧ أدنى القائمة أصلاً — REMINDER_MIN_DAYS_OVERDUE). */
function matchesAgingBracket(days: number, bracket: "7-30" | "31-60" | "61-90" | "90+"): boolean {
  if (bracket === "7-30") return days < 31;
  if (bracket === "31-60") return days >= 31 && days < 61;
  if (bracket === "61-90") return days >= 61 && days < 91;
  return days >= 91;
}

type QueueRow = RouterOutputs["arReminders"]["queue"][number];
type HistoryRow = RouterOutputs["arReminders"]["history"][number];

type Tab = "queue" | "history";

export default function ARReminders() {
  const [tab, setTab] = useState<Tab>("queue");
  const [dossierCustomerId, setDossierCustomerId] = useState<number | null>(null);
  const utils = trpc.useUtils();

  const me = trpc.auth.me.useQuery();
  const isAdmin = me.data?.role === "admin" || Boolean(me.data?.isOwner);
  const branches = trpc.branches.list.useQuery(undefined, { enabled: isAdmin });
  const accountBranchId = dashboardActionBranchId(me.data?.branchId);
  const requestedBranchId = useMemo(
    () => dashboardActionBranchId(typeof window === "undefined" ? undefined : new URLSearchParams(window.location.search).get("branch")),
    [],
  );
  // نطاق العرض: فرع محدَّد (رقم) | مدينو الرصيد الافتتاحي ("opening") | كل الفروع ("all") | undefined (فرع المستخدم لغير الأدمن).
  const [scope, setScope] = useState<number | "opening" | "all" | undefined>(undefined);
  const effectiveScope: number | "opening" | "all" | undefined =
    scope ?? (isAdmin ? requestedBranchId ?? accountBranchId ?? branches.data?.[0]?.id : undefined);
  const queueInput =
    effectiveScope === "all"
      ? { allBranches: true as const }
      : effectiveScope === "opening"
        ? { openingScope: true as const }
        : typeof effectiveScope === "number"
          ? { branchId: effectiveScope }
          : undefined;
  // فرع الكتابة: للنطاق الفرعيّ = الفرع نفسه (يطابق القراءة)؛ للكل أو الافتتاحي = undefined.
  const writeBranchId = typeof effectiveScope === "number" ? effectiveScope : undefined;
  // السجلّ يتبع النطاق نفسه بدقّة: كل الفروع ⇒ allBranches؛ فرع محدَّد ⇒ سجلّ ذلك الفرع؛ نطاق الافتتاحي ⇒ openingScope.
  const historyInput =
    effectiveScope === "all"
      ? { allBranches: true as const }
      : effectiveScope === "opening"
        ? { openingScope: true as const }
        : typeof effectiveScope === "number"
          ? { branchId: effectiveScope }
          : undefined;

  const queue = trpc.arReminders.queue.useQuery(queueInput, { staleTime: 30_000 });
  const history = trpc.arReminders.history.useQuery(historyInput, {
    enabled: tab === "history",
    staleTime: 30_000,
  });

  const logSent = trpc.arReminders.logSent.useMutation({
    onSuccess: async () => {
      notify.ok("سُجِّل التذكير في القائمة");
      await utils.arReminders.queue.invalidate();
      await utils.arReminders.history.invalidate();
    },
    onError: (e) => notify.err(e.message || "تعذّر تسجيل التذكير"),
  });
  const sendViaApi = trpc.arReminders.sendViaApi.useMutation({
    onSuccess: async (r) => {
      if (r.sent) {
        notify.ok("أُرسِل التذكير عبر واتساب (API)");
      } else {
        notify.warn("لم يُرسَل عبر API", sendViaApiReasonAr(r.reason));
      }
      await utils.arReminders.queue.invalidate();
      await utils.arReminders.history.invalidate();
    },
    onError: (e) => notify.err(e.message || "تعذّر الإرسال عبر API"),
  });
  const logSkipped = trpc.arReminders.logSkipped.useMutation({
    onSuccess: async () => {
      notify.ok("تمّ التخطّي");
      await utils.arReminders.queue.invalidate();
      await utils.arReminders.history.invalidate();
      setSkipTarget(null);
      setSkipReason("");
      setPromisedDate("");
    },
    onError: (e) => notify.err(e.message || "تعذّر تسجيل التخطّي"),
  });

  const [search, setSearch] = useState("");
  const [agingBracket, setAgingBracket] = useState<"" | "7-30" | "31-60" | "61-90" | "90+">("");
  const [skipTarget, setSkipTarget] = useState<QueueRow | null>(null);
  const [skipReason, setSkipReason] = useState("");
  const [promisedDate, setPromisedDate] = useState("");

  const filteredQueue = useMemo(() => {
    let list = queue.data ?? [];
    if (search.trim()) {
      const s = normalizeSearchText(search.trim());
      list = list.filter((r) => {
        const normName = normalizeSearchText(r.customerName);
        const phone = r.phone ?? "";
        return normName.includes(s) || phone.includes(search.trim()) || normalizeSearchText(phone).includes(s);
      });
    }
    if (agingBracket) list = list.filter((r) => matchesAgingBracket(r.daysOverdue, agingBracket));
    return list;
  }, [queue.data, search, agingBracket]);

  const totalUnpaidSum = useMemo(
    () => sum(filteredQueue.map((r) => r.totalUnpaid)),
    [filteredQueue],
  );

  /** طباعة/تصدير قائمة اليوم (بعد فلاتر البحث/شريحة التقادم) — للمشاركة الورقية أو مراجعة خارج النظام. */
  function printTodayList() {
    const opened = printReportDoc({
      title: "تذكيرات الذمم الآجلة — قائمة اليوم",
      headerExtra: [{ label: "عدد العملاء", value: String(filteredQueue.length) }],
      columns: [
        { key: "customerName", label: "العميل" },
        { key: "phone", label: "الهاتف" },
        { key: "amount", label: "الرصيد الآجل", align: "left" },
        { key: "days", label: "أيام التأخّر", align: "center" },
      ],
      rows: filteredQueue.map((r) => ({
        customerName: r.customerName,
        phone: r.phone ?? "—",
        amount: `${fmtAmount(r.totalUnpaid)} د.ع`,
        days: String(r.daysOverdue),
      })),
      summary: [{ label: "إجمالي الذمم", value: `${fmtAmount(totalUnpaidSum)} د.ع`, bold: true, large: true }],
    });
    if (!opened) notify.err("حجب المتصفح نافذة الطباعة");
  }

  function exportTodayList(format: "xlsx" | "csv" = "xlsx") {
    void exportRows(filteredQueue, {
      filename: "تذكيرات-الذمم-اليوم",
      format,
      title: "تذكيرات الذمم الآجلة — قائمة اليوم",
      columns: [
        { key: "customerName", header: "العميل" },
        { key: "phone", header: "الهاتف", map: (r) => r.phone ?? "" },
        { key: "totalUnpaid", header: "الرصيد الآجل", money: true, map: (r) => Number(r.totalUnpaid) },
        { key: "daysOverdue", header: "أيام التأخّر" },
        { key: "oldestInvoiceDate", header: "متأخّر منذ" },
      ],
    });
  }

  function resolveRowTargetBranch(row: Pick<QueueRow, "branchId">): number | undefined {
    return row.branchId ?? writeBranchId ?? accountBranchId ?? branches.data?.[0]?.id;
  }

  function recordManualReminder(row: QueueRow, message: string): boolean {
    const targetBranch = resolveRowTargetBranch(row);
    if (!targetBranch) {
      notify.err("تعذر تحديد الفرع — يرجى تحديد فرع أو الانتظار حتى اكتمال تحميل الفروع.");
      return false;
    }
    const isAll = effectiveScope === "all";
    logSent.mutate({
      customerId: row.customerId,
      totalUnpaidSnapshot: row.totalUnpaid,
      oldestInvoiceDate: row.oldestInvoiceDate,
      daysOverdue: row.daysOverdue,
      messageBody: message,
      isOpeningBalance: row.isOpeningBalance || undefined,
      isAllBranches: isAll || undefined,
      branchId: targetBranch,
    });
    return true;
  }

  function handleSend(row: QueueRow) {
    if (!row.phone) {
      notify.err("لا رقم هاتف مسجل لهذا العميل — أضف الهاتف من صفحة العميل أولا.");
      return;
    }
    if (!resolveRowTargetBranch(row)) {
      notify.err("تعذر تحديد الفرع — يرجى تحديد فرع أو الانتظار حتى اكتمال تحميل الفروع.");
      return;
    }
    const message = buildReminderMessage(row);
    openWhatsApp(row.phone, message);
    recordManualReminder(row, message);
  }

  function handleSendViaApi(row: QueueRow) {
    if (!row.phone) {
      notify.err("لا رقم هاتف مسجَّل لهذا العميل — أضف الهاتف من صفحة العميل أولاً.");
      return;
    }
    const targetBranch = row.branchId ?? writeBranchId ?? accountBranchId ?? branches.data?.[0]?.id;
    if (!targetBranch) {
      notify.err("تعذّر تحديد الفرع — يُرجى تحديد فرع أو الانتظار حتى اكتمال تحميل الفروع.");
      return;
    }
    const isAll = effectiveScope === "all";
    sendViaApi.mutate({
      customerId: row.customerId,
      totalUnpaidSnapshot: row.totalUnpaid,
      oldestInvoiceDate: row.oldestInvoiceDate,
      daysOverdue: row.daysOverdue,
      isOpeningBalance: row.isOpeningBalance || undefined,
      isAllBranches: isAll || undefined,
      branchId: targetBranch,
    });
  }

  function handleSkipConfirm() {
    if (!skipTarget) return;
    if (!skipReason.trim()) {
      notify.err("سبب التخطّي مطلوب");
      return;
    }
    // منتقي التاريخ HTML يعيد نصّاً YYYY-MM-DD أو فراغاً — الفارغ يعني «بلا وعد» ⇒ تخطٍّ عاديّ.
    const promise = promisedDate.trim();
    if (promise) {
      const todayYmd = new Date().toISOString().slice(0, 10);
      if (promise < todayYmd) {
        notify.err("تاريخ الوعد يجب ألّا يكون في الماضي");
        return;
      }
    }
    const targetBranch = skipTarget.branchId ?? writeBranchId ?? accountBranchId ?? branches.data?.[0]?.id;
    if (!targetBranch) {
      notify.err("تعذّر تحديد الفرع — يُرجى تحديد فرع أو الانتظار حتى اكتمال تحميل الفروع.");
      return;
    }
    const isAll = effectiveScope === "all";
    logSkipped.mutate({
      customerId: skipTarget.customerId,
      totalUnpaidSnapshot: skipTarget.totalUnpaid,
      oldestInvoiceDate: skipTarget.oldestInvoiceDate,
      daysOverdue: skipTarget.daysOverdue,
      skipReason: skipReason.trim(),
      promisedDate: promise || null,
      isOpeningBalance: skipTarget.isOpeningBalance || undefined,
      isAllBranches: isAll || undefined,
      branchId: targetBranch,
    });
  }

  return (
    <div className="space-y-2.5">
      <PageHeader
        title="تذكيرات الذمم الآجلة"
        description="متابعة الذمم المتأخرة لسبعة أيام فأكثر وإرسال التذكيرات عبر واتساب أو توثيق سبب التخطي."
      />

      {/* منتقي النطاق — للأدمن حصراً: عبور الفروع + كل الفروع + نطاق مدينِي الرصيد الافتتاحي. */}
      {isAdmin && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-muted-foreground">النطاق:</span>
          <AppSelect
            aria-label="نطاق الفروع"
            value={
              effectiveScope === "all"
                ? "all"
                : effectiveScope === "opening"
                  ? "opening"
                  : String(effectiveScope ?? "")
            }
            onValueChange={(value) =>
              setScope(value === "all" ? "all" : value === "opening" ? "opening" : Number(value))
            }
            className="h-9 border-input px-3 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <option value="all">كل الفروع (شامل كل الذمم والافتتاحي)</option>
            {(branches.data ?? []).map((b) => (
              <option key={b.id} value={b.id}>{b.name}</option>
            ))}
            <option value="opening">مدينو الرصيد الافتتاحي فقط</option>
          </AppSelect>
          {effectiveScope === "all" && (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Info className="size-3.5" aria-hidden />
              عرض شامل لكل الفروع مع رصيد الذمم الافتتاحي المجمّع.
            </span>
          )}
          {effectiveScope === "opening" && (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Landmark className="size-3.5" aria-hidden />
              أرصدة سابقة مُدوَّرة بلا فواتير نظام — للمتابعة والتحصيل.
            </span>
          )}
          {typeof effectiveScope === "number" && (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Info className="size-3.5" aria-hidden />
              عرض فواتير الفرع المحدد فقط.
            </span>
          )}
        </div>
      )}

      {/* شريط الملخّص المدمج */}
      {tab === "queue" && queue.data && queue.data.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-xl border bg-muted/20 px-3.5 py-2 text-xs">
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">عملاء بحاجة تذكير:</span>
            <span className="font-extrabold tabular-nums">
              {filteredQueue.length === queue.data.length
                ? queue.data.length
                : `${filteredQueue.length} من ${queue.data.length}`}
            </span>
          </div>
          <span className="text-border">|</span>
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">إجمالي الذمم:</span>
            <span className="font-extrabold tabular-nums text-money-negative" dir="ltr">{fmtAmount(totalUnpaidSum)} د.ع</span>
          </div>
          <span className="text-border">|</span>
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">أقدم تأخّر:</span>
            <span className="font-extrabold tabular-nums">
              {filteredQueue.length > 0
                ? Math.max(...filteredQueue.map((r) => r.daysOverdue))
                : 0} يوماً
            </span>
          </div>
        </div>
      )}

      {/* تبويبات — كبسولة macOS Sequoia أحادية السطر */}
      <div
        role="tablist"
        aria-label="تبويبات متابعة الذمم"
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          const nextTab = tab === "queue" ? "history" : "queue";
          setTab(nextTab);
          const tabs = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
          tabs[nextTab === "queue" ? 0 : 1]?.focus();
        }}
        className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "queue"}
          onClick={() => setTab("queue")}
          onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
          className={`shrink-0 whitespace-nowrap rounded-lg border px-4 py-1.5 text-sm transition-all duration-150 outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] ${
            tab === "queue"
              ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] font-bold text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
              : "border-transparent text-muted-foreground hover:text-foreground"
          }`}
        >
          قائمة اليوم
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "history"}
          onClick={() => setTab("history")}
          onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
          className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-4 py-1.5 text-sm transition-all duration-150 outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] ${
            tab === "history"
              ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] font-bold text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
              : "border-transparent text-muted-foreground hover:text-foreground"
          }`}
        >
          <History className="size-3.5" aria-hidden /> السجلّ (٣٠ يوماً)
        </button>
      </div>

      {tab === "queue" ? (
        <QueueTab
          data={queue.data ?? []}
          isLoading={queue.isLoading}
          isError={queue.isError}
          refetch={() => queue.refetch()}
          filtered={filteredQueue}
          search={search}
          setSearch={setSearch}
          agingBracket={agingBracket}
          setAgingBracket={setAgingBracket}
          onSend={handleSend}
          onSendLoggedOnly={(r) => { recordManualReminder(r, buildReminderMessage(r)); }}
          canResolveBranch={(r) => Boolean(resolveRowTargetBranch(r))}
          onSendViaApi={handleSendViaApi}
          onSkip={setSkipTarget}
          onPrint={printTodayList}
          onExport={exportTodayList}
          onOpenDossier={setDossierCustomerId}
          sendingId={logSent.isPending ? logSent.variables?.customerId ?? null : null}
          sendingViaApiId={sendViaApi.isPending ? sendViaApi.variables?.customerId ?? null : null}
        />
      ) : (
        <HistoryTab
          data={history.data ?? []}
          isLoading={history.isLoading}
          isError={history.isError}
          refetch={() => history.refetch()}
          onOpenDossier={setDossierCustomerId}
        />
      )}

      {/* حوار التخطّي */}
      <Dialog open={skipTarget != null} onOpenChange={(o) => { if (!o) { setSkipTarget(null); setSkipReason(""); setPromisedDate(""); } }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>تخطّي تذكير — {skipTarget?.customerName}</DialogTitle>
            <DialogDescription>
              سيُسجَّل التخطّي في السجلّ. بلا وعد: يختفي ٧ أيام. مع تاريخ وعد: يعود يوم الوعد نفسه بشارة «موعود» ليُذكَّرك بالمتابعة.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <label htmlFor="ar-skip-reason" className="block text-sm font-medium">
                سبب التخطّي
                <span className="text-destructive"> *</span>
              </label>
              <Textarea
                id="ar-skip-reason"
                aria-label="سبب التخطي"
                value={skipReason}
                onChange={(e) => setSkipReason(e.target.value)}
                placeholder="مثال: العميل وعد بالدفع، أو خارج البلد هذا الأسبوع"
                maxLength={255}
                rows={3}
                autoFocus
              />
              <div className="text-xs text-muted-foreground">
                {skipReason.length}/255 حرفاً
              </div>
            </div>
            <div className="space-y-2">
              <label htmlFor="ar-promised-date" className="block text-sm font-medium inline-flex items-center gap-1.5">
                <CalendarClock className="size-4 text-muted-foreground" aria-hidden />
                تاريخ الوعد بالدفع
                <span className="text-xs font-normal text-muted-foreground">(اختياري)</span>
              </label>
              <Input
                id="ar-promised-date"
                type="date"
                aria-label="تاريخ الوعد بالدفع"
                value={promisedDate}
                min={new Date().toISOString().slice(0, 10)}
                onChange={(e) => setPromisedDate(e.target.value)}
                className="max-w-[220px]"
                dir="ltr"
              />
              <p className="text-xs text-muted-foreground">
                {promisedDate
                  ? `سيعود العميل لقائمة اليوم بتاريخ ${promisedDate} بشارة «موعود»، متجاوزاً تبريد ٧ أيام.`
                  : "اترك فارغاً لتخطٍّ عاديّ (يخضع لتبريد ٧ أيام)."}
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSkipTarget(null)}>إلغاء</Button>
            <Button onClick={handleSkipConfirm} disabled={logSkipped.isPending || !skipReason.trim()}>
              {logSkipped.isPending ? "جارٍ…" : (promisedDate ? "تخطَّ + سجِّل الوعد" : "تخطَّ الآن")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <CustomerDossierDrawer
        customerId={dossierCustomerId}
        open={dossierCustomerId != null}
        onClose={() => setDossierCustomerId(null)}
      />
    </div>
  );
}

function QueueTab({
  data,
  isLoading,
  isError,
  refetch,
  filtered,
  search,
  setSearch,
  agingBracket,
  setAgingBracket,
  onSend,
  onSendLoggedOnly,
  canResolveBranch,
  onSendViaApi,
  onSkip,
  onPrint,
  onExport,
  onOpenDossier,
  sendingId,
  sendingViaApiId,
}: {
  data: QueueRow[];
  isLoading: boolean;
  isError: boolean;
  refetch: () => void;
  filtered: QueueRow[];
  search: string;
  setSearch: (v: string) => void;
  agingBracket: "" | "7-30" | "31-60" | "61-90" | "90+";
  setAgingBracket: (v: "" | "7-30" | "31-60" | "61-90" | "90+") => void;
  onSend: (row: QueueRow) => void;
  onSendLoggedOnly: (row: QueueRow) => void;
  canResolveBranch: (row: QueueRow) => boolean;
  onSendViaApi: (row: QueueRow) => void;
  onSkip: (row: QueueRow) => void;
  onPrint: () => void;
  onExport: (format?: "xlsx" | "csv") => void;
  onOpenDossier: (customerId: number) => void;
  sendingId: number | null;
  sendingViaApiId: number | null;
}) {
  const queueColumns = useMemo<ColumnDef<QueueRow, unknown>[]>(
    () => [
      {
        id: "customer",
        header: "العميل",
        accessorKey: "customerName",
        cell: ({ row }) => {
          const r = row.original;
          return (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-medium">{r.customerName}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => onOpenDossier(r.customerId)}
                className="text-primary hover:bg-primary/10 h-6 w-6 p-0"
                title={`الملف الموحّد للعميل — ${r.customerName}`}
                aria-label={`الملف الموحّد للعميل — ${r.customerName}`}
              >
                <UserCheck className="size-3.5" aria-hidden />
              </Button>
              {r.isPromiseDue && (
                <span className="inline-flex items-center gap-1 rounded-md bg-[var(--sem-warn-bg)] px-2 py-0.5 text-2xs font-bold text-[var(--sem-warn)]">
                  <CalendarClock className="size-3" aria-hidden />
                  موعود{r.promisedDate ? ` (${r.promisedDate})` : ""}
                </span>
              )}
              {r.isOpeningBalance && (
                <span className="inline-flex items-center gap-1 rounded-md bg-[var(--sem-info-bg)] px-2 py-0.5 text-2xs font-bold text-[var(--sem-info)]">
                  <Landmark className="size-3" aria-hidden />
                  رصيد مُدوَّر
                </span>
              )}
            </div>
          );
        },
      },
      {
        id: "phone",
        header: "الهاتف",
        accessorKey: "phone",
        cell: ({ row }) => {
          const r = row.original;
          if (!r.phone) return <span className="text-muted-foreground">—</span>;
          const intlPhone = toIraqiIntl(r.phone) || r.phone;
          return (
            <div className="flex items-center gap-1.5" dir="ltr">
              <a
                href={`tel:${intlPhone}`}
                className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                title={`اتصال: ${r.phone}`}
                aria-label={`اتصال: ${r.phone}`}
              >
                <Phone className="size-3" aria-hidden />
                <span className="tabular-nums">{r.phone}</span>
              </a>
              <WhatsAppShare
                phone={r.phone}
                message={buildReminderMessage(r)}
                size="icon-sm"
                iconOnly
                label={`واتساب ${r.customerName}`}
                className="h-6 w-6 p-0"
                disabled={sendingId === r.customerId || !canResolveBranch(r)}
                onAfterOpen={() => onSendLoggedOnly(r)}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => onSend(r)}
                disabled={sendingId === r.customerId}
                className="text-primary hover:bg-primary/10 h-6 w-6 p-0"
                title={`إرسال تذكير واتساب وتسجيله: ${r.customerName}`}
                aria-label={`إرسال تذكير واتساب وتسجيله: ${r.customerName}`}
              >
                <Send className="size-3" aria-hidden />
              </Button>
            </div>
          );
        },
      },
      {
        id: "totalUnpaid",
        header: "الرصيد الآجل",
        accessorKey: "totalUnpaid",
        meta: { kind: "money" },
        sortDescFirst: true,
        sortingFn: (a, b) => D(a.original.totalUnpaid).cmp(D(b.original.totalUnpaid)),
        cell: ({ row }) => (
          <span className="text-end font-bold tabular-nums text-money-negative block w-full">
            {fmtAmount(row.original.totalUnpaid)}
          </span>
        ),
      },
      {
        id: "oldestInvoiceDate",
        header: "متأخّر منذ",
        accessorKey: "oldestInvoiceDate",
        cell: ({ row }) => (
          <span className="text-center text-xs tabular-nums block" dir="ltr">
            {row.original.oldestInvoiceDate}
          </span>
        ),
      },
      {
        id: "daysOverdue",
        header: "أيام التأخّر",
        accessorKey: "daysOverdue",
        sortDescFirst: true,
        cell: ({ row }) => (
          <div className="text-center">
            <span className={`inline-flex items-center rounded-md px-2.5 py-1 text-xs tabular-nums ${daysBadgeCls(row.original.daysOverdue)}`}>
              {row.original.daysOverdue}
            </span>
          </div>
        ),
      },
      {
        id: "lastReminderAt",
        header: "آخر تذكير",
        accessorKey: "lastReminderAt",
        cell: ({ row }) => (
          <span className="text-center text-xs text-muted-foreground block">
            {row.original.lastReminderAt ? fmtDateTime(row.original.lastReminderAt) : "—"}
          </span>
        ),
      },
      {
        id: "actions",
        header: "إجراءات",
        meta: { kind: "actions" },
        enableSorting: false,
        cell: ({ row }) => {
          const r = row.original;
          return (
            <RowActions
              mode="menu"
              actions={[
                {
                  key: "dossier",
                  kind: "view",
                  label: "الملف الموحّد للعميل",
                  icon: UserCheck,
                  onSelect: () => onOpenDossier(r.customerId),
                  gate: { module: "crm", level: "READ" },
                },
                {
                  key: "send",
                  kind: "other",
                  label: "أرسل",
                  icon: Send,
                  disabled: !r.phone || sendingId === r.customerId,
                  disabledReason: !r.phone ? "لا رقم هاتف مسجّل" : "الإرسال قيد التنفيذ",
                  onSelect: () => onSend(r),
                  gate: { roles: ["manager", "accountant"], module: "collections", level: "FULL" },
                },
                {
                  key: "send-api",
                  kind: "other",
                  label: "أرسل عبر API",
                  icon: Bot,
                  disabled: !r.phone || sendingViaApiId === r.customerId,
                  disabledReason: !r.phone ? "لا رقم هاتف مسجّل" : "الإرسال قيد التنفيذ",
                  onSelect: () => onSendViaApi(r),
                  gate: { roles: ["manager", "accountant"], module: "collections", level: "FULL" },
                },
                {
                  key: "skip",
                  kind: "approve",
                  label: "تخطَّ",
                  icon: SkipForward,
                  onSelect: () => onSkip(r),
                  gate: { roles: ["manager", "accountant"], module: "collections", level: "FULL" },
                },
              ]}
            />
          );
        },
      },
    ],
    [onOpenDossier, onSend, onSendViaApi, onSkip, sendingId, sendingViaApiId],
  );

  if (isLoading) return <LoadingState />;
  if (isError) {
    return <ErrorState message="تعذّر تحميل قائمة التذكيرات." onRetry={refetch} />;
  }
  if (data.length === 0) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-2 py-12 text-center">
          <Clock className="size-10 text-muted-foreground" aria-hidden />
          <p className="text-lg font-semibold">لا تذكيرات مستحقّة اليوم</p>
          <p className="text-sm text-muted-foreground">جميع الذمم إمّا حديثة (&lt;٧ أيام) أو ذُكِّرت مؤخّراً.</p>
        </CardContent>
      </Card>
    );
  }
  return (
    <Card>
      <CardContent className="p-0">
        <div className="flex flex-wrap items-center gap-2 border-b p-3">
          <UnifiedSearchInput
            barcode={false}
            debounceMs={0}
            value={search}
            onChange={setSearch}
            placeholder="ابحث بالاسم أو الهاتف…"
            className="h-9"
            wrapperClassName="flex-1 max-w-md"
          />
          <AppSelect
            value={agingBracket}
            onValueChange={(v) => setAgingBracket(v as typeof agingBracket)}
            className="h-9 w-44"
            aria-label="شريحة التقادم"
          >
            <option value="">كل شرائح التقادم</option>
            <option value="7-30">7-30 يوماً</option>
            <option value="31-60">31-60 يوماً</option>
            <option value="61-90">61-90 يوماً</option>
            <option value="90+">أكثر من 90 يوماً</option>
          </AppSelect>
          <Button variant="outline" size="sm" onClick={refetch} className="gap-1.5">
            <RotateCcw className="size-3.5" aria-hidden /> تحديث
          </Button>
          <Button variant="outline" size="sm" onClick={() => onExport("xlsx")} className="gap-1.5">
            <Download className="size-3.5" aria-hidden /> تصدير Excel
          </Button>
          <Button variant="outline" size="sm" onClick={() => onExport("csv")} className="gap-1.5">
            <FileText className="size-3.5" aria-hidden /> تصدير CSV
          </Button>
          <Button variant="outline" size="sm" onClick={onPrint} className="gap-1.5">
            <Printer className="size-3.5" aria-hidden /> طباعة القائمة
          </Button>
        </div>
        <DataTable<QueueRow>
          columns={queueColumns}
          data={filtered}
          searchable={false}
          externalFiltersActive={Boolean(search || agingBracket)}
          emptyState="لا تذكيرات مستحقّة اليوم"
          emptyFilteredState={search ? `لا نتائج للبحث «${search}»` : "لا نتائج مطابقة لشريحة التقادم المختارة"}
        />
      </CardContent>
    </Card>
  );
}

function HistoryTab({
  data,
  isLoading,
  isError,
  refetch,
  onOpenDossier,
}: {
  data: HistoryRow[];
  isLoading: boolean;
  isError: boolean;
  refetch: () => void;
  onOpenDossier: (customerId: number) => void;
}) {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<"" | "SENT" | "SKIPPED">("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const filtered = useMemo(() => {
    let rows = data;
    if (search.trim()) {
      const s = search.trim().toLowerCase();
      rows = rows.filter((r) => r.customerName.toLowerCase().includes(s));
    }
    if (status) rows = rows.filter((r) => r.status === status);
    if (from) rows = rows.filter((r) => new Date(r.createdAt).toISOString().slice(0, 10) >= from);
    if (to) rows = rows.filter((r) => new Date(r.createdAt).toISOString().slice(0, 10) <= to);
    return rows;
  }, [data, search, status, from, to]);

  const historyColumns = useMemo<ColumnDef<HistoryRow, unknown>[]>(
    () => [
      {
        id: "createdAt",
        header: "التاريخ",
        accessorKey: "createdAt",
        cell: ({ row }) => (
          <span className="text-xs text-muted-foreground tabular-nums block" dir="ltr">
            {fmtDateTime(row.original.createdAt)}
          </span>
        ),
      },
      {
        id: "customer",
        header: "العميل",
        accessorKey: "customerName",
        cell: ({ row }) => {
          const r = row.original;
          return (
            <div className="flex items-center gap-2">
              <span className="font-medium">{r.customerName}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => onOpenDossier(r.customerId)}
                className="text-primary hover:bg-primary/10 h-6 w-6 p-0"
                title={`الملف الموحّد للعميل — ${r.customerName}`}
                aria-label={`الملف الموحّد للعميل — ${r.customerName}`}
              >
                <UserCheck className="size-3.5" aria-hidden />
              </Button>
            </div>
          );
        },
      },
      {
        id: "branch",
        header: "الفرع",
        accessorKey: "branchName",
        cell: ({ row }) => {
          const r = row.original;
          if (r.isAllBranches) {
            return (
              <div className="text-center">
                <span className="inline-flex items-center rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                  كل الفروع
                </span>
              </div>
            );
          }
          return (
            <span className="text-xs text-muted-foreground block text-center">
              {r.branchName ?? `فرع #${r.branchId}`}
            </span>
          );
        },
      },
      {
        id: "totalUnpaidSnapshot",
        header: "الرصيد وقت التذكير",
        accessorKey: "totalUnpaidSnapshot",
        meta: { kind: "money" },
        sortDescFirst: true,
        sortingFn: (a, b) => D(a.original.totalUnpaidSnapshot).cmp(D(b.original.totalUnpaidSnapshot)),
        cell: ({ row }) => (
          <span className="text-end tabular-nums block w-full">
            {fmtAmount(row.original.totalUnpaidSnapshot)}
          </span>
        ),
      },
      {
        id: "daysOverdue",
        header: "أيام التأخّر",
        accessorKey: "daysOverdue",
        sortDescFirst: true,
        cell: ({ row }) => (
          <span className="text-center tabular-nums block">
            {row.original.daysOverdue}
          </span>
        ),
      },
      {
        id: "status",
        header: "الحالة",
        accessorKey: "status",
        cell: ({ row }) => {
          const r = row.original;
          return (
            <div className="text-center">
              <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs ${r.status === "SENT" ? "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]" : r.promisedDate ? "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]" : "bg-muted text-muted-foreground"}`}>
                {r.status === "SENT" ? "أُرسل" : r.promisedDate ? "وعد" : "تُخطّي"}
              </span>
            </div>
          );
        },
      },
      {
        id: "skipReason",
        header: "السبب/الملاحظة",
        accessorKey: "skipReason",
        cell: ({ row }) => {
          const r = row.original;
          return (
            <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
              <span>{r.skipReason ?? (r.status === "SENT" ? "رسالة واتساب" : "—")}</span>
              {r.promisedDate && (
                <span className="text-2xs text-[var(--sem-warn)] inline-flex items-center gap-1">
                  <CalendarClock className="size-3" aria-hidden />
                  موعود بالدفع: <span dir="ltr" className="tabular-nums">{r.promisedDate}</span>
                </span>
              )}
            </div>
          );
        },
      },
    ],
    [onOpenDossier],
  );

  function exportHistory(format: "xlsx" | "csv" = "xlsx") {
    void exportRows(filtered, {
      filename: "سجل-تذكيرات-الذمم",
      format,
      title: "سجل تذكيرات الذمم الآجلة (٣٠ يوماً)",
      columns: [
        { key: "createdAt", header: "التاريخ", map: (r) => fmtDateTime(r.createdAt) },
        { key: "customerName", header: "العميل" },
        { key: "branch", header: "الفرع", map: (r) => (r.isAllBranches ? "كل الفروع" : (r.branchName ?? `فرع #${r.branchId}`)) },
        { key: "totalUnpaidSnapshot", header: "الرصيد وقت التذكير", money: true, map: (r) => Number(r.totalUnpaidSnapshot) },
        { key: "daysOverdue", header: "أيام التأخّر" },
        { key: "status", header: "الحالة", map: (r) => (r.status === "SENT" ? "أُرسل" : r.promisedDate ? "وعد" : "تُخطّي") },
        { key: "skipReason", header: "السبب / الملاحظة", map: (r) => r.skipReason ?? (r.status === "SENT" ? "رسالة واتساب" : "") },
        { key: "promisedDate", header: "تاريخ الوعد بالدفع", map: (r) => r.promisedDate ?? "" },
      ],
    });
  }

  if (isLoading) return <LoadingState />;
  if (isError) {
    return <ErrorState message="تعذّر تحميل السجلّ." onRetry={refetch} />;
  }
  if (data.length === 0) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-2 py-12 text-center">
          <History className="size-10 text-muted-foreground" aria-hidden />
          <p className="text-lg font-semibold">لا تذكيرات في آخر ٣٠ يوماً</p>
          <p className="text-sm text-muted-foreground">سيظهر هنا كل تذكير أُرسل أو تُخطّي فور تسجيله.</p>
        </CardContent>
      </Card>
    );
  }
  const rows = filtered;
  return (
    <Card>
      <CardContent className="p-0">
        <div className="flex flex-wrap items-center gap-2 border-b p-3">
          <UnifiedSearchInput barcode={false} debounceMs={0} value={search} onChange={setSearch} placeholder="ابحث بالاسم…" className="h-9" wrapperClassName="flex-1 max-w-xs" />
          <AppSelect
            value={status}
            onValueChange={(v) => setStatus(v as typeof status)}
            className="h-9 w-36"
            aria-label="الحالة"
            placeholder="كل الحالات"
          >
            <option value="SENT">أُرسل</option>
            <option value="SKIPPED">تُخطّي/وعد</option>
          </AppSelect>
          <Input type="date" dir="ltr" value={from} onChange={(e) => setFrom(e.target.value)} className="h-9 w-36" aria-label="من تاريخ" />
          <Input type="date" dir="ltr" value={to} onChange={(e) => setTo(e.target.value)} className="h-9 w-36" aria-label="إلى تاريخ" />
          {(search || status || from || to) && (
            <Button variant="ghost" size="sm" onClick={() => { setSearch(""); setStatus(""); setFrom(""); setTo(""); }}>{FILTER_LABELS.reset}</Button>
          )}
          <Button variant="outline" size="sm" onClick={() => exportHistory("xlsx")} disabled={rows.length === 0} className="gap-1.5">
            <Download className="size-3.5" aria-hidden /> تصدير Excel
          </Button>
          <Button variant="outline" size="sm" onClick={() => exportHistory("csv")} disabled={rows.length === 0} className="gap-1.5">
            <FileText className="size-3.5" aria-hidden /> تصدير CSV
          </Button>
        </div>
        <DataTable<HistoryRow>
          columns={historyColumns}
          data={rows}
          searchable={false}
          externalFiltersActive={Boolean(search || status || from || to)}
          emptyState="لا تذكيرات في آخر ٣٠ يوماً"
          emptyFilteredState="لا نتائج مطابقة للفلاتر."
        />
      </CardContent>
    </Card>
  );
}
