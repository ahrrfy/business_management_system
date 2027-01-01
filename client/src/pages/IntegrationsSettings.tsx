import { Badge } from "@/components/ui/badge";
import { FILTER_LABELS } from "@shared/uiContracts";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { AppSelect } from "@/components/ui/AppSelect";
import { Input } from "@/components/ui/input";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Activity, AlertCircle, AlertTriangle, Cable, CheckCircle2, ChevronDown, Clock, Copy, KeyRound, LayoutTemplate, Loader2, Plus, Power, RefreshCw, Save, Scissors, Search, Settings2, ShoppingBag, Trash2, User, MessageSquare } from "lucide-react";
import { SecretField } from "@/components/integrations/SecretField";
import { ImageStudioIntegrationCard, AiImageStudioIntegrationCard } from "@/components/integrations/ImageStudioIntegrations";
import { NewIntegrationDialog } from "@/components/integrations/NewIntegrationDialog";
import { fmtDateTime } from "@/lib/date";
import { errMsg, notify } from "@/lib/notify";
import { confirm } from "@/lib/confirm";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import {
  filterIntegrations,
  summarizeIntegrations,
  type IntegrationChannelFilter,
  type IntegrationConnectionChannel,
  type IntegrationConnectionStatus,
  type IntegrationStatusFilter,
} from "@/lib/integrationCenter";
import { PageHeader } from "@/components/PageHeader";
import { ErrorState, LoadingState } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { Switch } from "@/components/ui/switch";
import { useEffect, useMemo, useState } from "react";

/**
 * مركز التكاملات — `/settings/integrations`.
 *
 * يجمع اتصالات القنوات، وأتمتة واتساب، وخدمات محتوى المنتجات في أقسام واضحة:
 *   - بطاقة تشغيلية لكل (فرع × قناة).
 *   - حقول secrets مقنّعة (•••abcd) مع زر «أظهر/أخف».
 *   - زر «تحقّق» يختبر Meta أو سلامة secret لقناة المتجر المخصّصة.
 *   - زر «انسخ webhook URL» للصق لدى مزوّد القناة.
 *   - قناة المتجر Webhook موقّع فقط، بلا مزامنة للمنتجات أو المخزون.
 *   - تعطيل/تفعيل/حذف بلا فقد audit history.
 *
 * RBAC: adminProcedure فقط (محمي في App.tsx بـRequireRole + في tRPC).
 * المتطلّب الوحيد: INTEGRATIONS_ENCRYPTION_KEY في .env (يتحقّق بـcryptoReady).
 */

type Integration = RouterOutputs["integrations"]["list"][number];

const CHANNEL_META: Record<IntegrationConnectionChannel, { label: string; Icon: typeof MessageSquare; cls: string }> = {
  WHATSAPP: { label: "واتساب", Icon: MessageSquare, cls: "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)] border-[var(--sem-pos)]/30" },
  INSTAGRAM: { label: "انستغرام", Icon: User, cls: "bg-pink-500/10 text-pink-700 dark:text-pink-400 border-pink-500/30" },
  STORE: { label: "رابط متجر مخصص", Icon: ShoppingBag, cls: "bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/30" },
};

const STATUS_META: Record<IntegrationConnectionStatus, { label: string; cls: string }> = {
  PENDING: { label: "بانتظار التحقّق", cls: "badge-status-pending" },
  ACTIVE: { label: "فعّال", cls: "badge-status-active" },
  FAILED: { label: "فشل", cls: "badge-stock-out" },
  DISABLED: { label: "معطّل", cls: "badge-status-cancelled" },
};

const WA_SLOT_LABEL: Record<string, string> = {
  DEFAULT: "افتراضي عام",
  STORE_OPS: "رقم 1 — المتجر وأوامر الشغل",
  FEEDBACK_FINANCE: "رقم 2 — التقييمات والمالية",
};

type CenterSection = "connections" | "whatsapp" | "content";

function CenterMetric({
  label,
  value,
  icon: Icon,
  iconClassName,
}: {
  label: string;
  value: number;
  icon: typeof Activity;
  iconClassName: string;
}) {
  return (
    <div className="flex min-h-24 items-center justify-between rounded-lg border bg-card p-4">
      <div>
        <div className="text-xs font-medium text-muted-foreground">{label}</div>
        <div className="mt-1 text-2xl font-bold tabular-nums">{value}</div>
      </div>
      <div className="grid size-10 place-items-center rounded-lg border bg-muted/30">
        <Icon aria-hidden className={`size-5 ${iconClassName}`} />
      </div>
    </div>
  );
}



interface DraftState {
  displayName: string;
  phoneNumberId: string;
  wabaId: string;
  verifyToken: string;
  appSecret: string;
  accessToken: string;
}

type PublicDraftField = "displayName" | "phoneNumberId" | "wabaId";
const CLEAN_PUBLIC_DRAFT: Record<PublicDraftField, boolean> = {
  displayName: false,
  phoneNumberId: false,
  wabaId: false,
};

function IntegrationCard({ integ, onChanged, wide = false }: { integ: Integration; onChanged: () => void; wide?: boolean }) {
  const ch = CHANNEL_META[integ.channel as IntegrationConnectionChannel];
  const st = STATUS_META[integ.status] ?? STATUS_META.PENDING;
  const [draft, setDraft] = useState<DraftState>({
    displayName: integ.displayName ?? "",
    phoneNumberId: integ.phoneNumberId ?? "",
    wabaId: integ.wabaId ?? "",
    verifyToken: "",
    appSecret: "",
    accessToken: "",
  });
  const [publicDirty, setPublicDirty] = useState(CLEAN_PUBLIC_DRAFT);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setDraft((current) => ({
      ...current,
      displayName: publicDirty.displayName ? current.displayName : (integ.displayName ?? ""),
      phoneNumberId: publicDirty.phoneNumberId ? current.phoneNumberId : (integ.phoneNumberId ?? ""),
      wabaId: publicDirty.wabaId ? current.wabaId : (integ.wabaId ?? ""),
    }));
  }, [integ.displayName, integ.phoneNumberId, integ.wabaId, publicDirty]);

  const utils = trpc.useUtils();
  const upsert = trpc.integrations.upsert.useMutation({
    onSuccess: () => {
      notify.ok("تم الحفظ", "حُفظت رموز الربط مشفّرة في قاعدة البيانات. اضغط «تحقّق» لاختبار الاتصال.");
      setPublicDirty(CLEAN_PUBLIC_DRAFT);
      utils.integrations.list.invalidate();
      onChanged();
    },
    onError: (e) => notify.err(e),
  });
  const verify = trpc.integrations.verify.useMutation({
    onSuccess: (r) => {
      const successTitle = integ.channel === "STORE" ? "الإعداد صالح" : "متّصل";
      (r.ok ? notify.ok : notify.warn)(r.ok ? successTitle : "فشل التحقّق", r.message);
      utils.integrations.list.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  const disable = trpc.integrations.disable.useMutation({
    onSuccess: () => { notify.ok("تم التعطيل"); utils.integrations.list.invalidate(); },
    onError: (e) => notify.err(e),
  });
  const enable = trpc.integrations.enable.useMutation({
    onSuccess: () => { notify.ok("تم التفعيل"); utils.integrations.list.invalidate(); },
    onError: (e) => notify.err(e),
  });
  const del = trpc.integrations.delete.useMutation({
    onSuccess: () => { notify.ok("تم الحذف"); utils.integrations.list.invalidate(); onChanged(); },
    onError: (e) => notify.err(e),
  });

  const save = () => {
    upsert.mutate({
      branchId: integ.branchId,
      channel: integ.channel as IntegrationConnectionChannel,
      channelSlot: integ.channelSlot,
      displayName: publicDirty.displayName ? (draft.displayName.trim() || null) : undefined,
      phoneNumberId: publicDirty.phoneNumberId ? (draft.phoneNumberId.trim() || null) : undefined,
      wabaId: publicDirty.wabaId ? (draft.wabaId.trim() || null) : undefined,
      // فقط الحقول التي كتب فيها نصّ جديد ⇒ undefined لبقاء القديم.
      verifyToken: draft.verifyToken ? draft.verifyToken : undefined,
      appSecret: draft.appSecret ? draft.appSecret : undefined,
      accessToken: draft.accessToken ? draft.accessToken : undefined,
    });
    setDraft((d) => ({ ...d, verifyToken: "", appSecret: "", accessToken: "" })); // امسح النصّ بعد الحفظ.
  };

  const copyUrl = async () => {
    try {
      await navigator.clipboard.writeText(integ.webhookUrl);
      notify.ok("تم النسخ", "نُسخ عنوان الربط إلى الحافظة.");
    } catch {
      notify.err("تعذّر النسخ إلى الحافظة. حدّد العنوان وانسخه يدوياً.");
    }
  };
  const hasDraftChanges = Object.values(publicDirty).some(Boolean)
    || Boolean(draft.verifyToken || draft.appSecret || draft.accessToken);

  return (
    <Card className={`gap-0 overflow-hidden py-0 shadow-none ${open || wide ? "xl:col-span-2" : ""}`}>
      <CardHeader className="p-4 pb-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-3 min-w-0">
            <div className={`size-10 rounded-lg grid place-items-center flex-shrink-0 border ${ch.cls}`}>
              <ch.Icon aria-hidden className="size-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <CardTitle className="text-base"><h3>{ch.label}</h3></CardTitle>
                {integ.channel === "WHATSAPP" && (
                  <Badge variant="outline" className="text-[11px] font-medium">
                    {WA_SLOT_LABEL[integ.channelSlot] ?? integ.channelSlot}
                  </Badge>
                )}
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                {integ.branchName ?? `فرع #${integ.branchId}`}{integ.displayName ? ` — ${integ.displayName}` : ""}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <Badge variant="outline" className={st.cls}>{st.label}</Badge>
            {integ.lastVerifiedAt && (
              <span className="text-xs text-muted-foreground">
                آخر تحقّق: <span dir="ltr">{fmtDateTime(integ.lastVerifiedAt)}</span>
              </span>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 px-4 pb-4">
        {integ.lastError && integ.status === "FAILED" && (
          <div className="rounded-md border border-destructive/30 bg-destructive/5 p-2.5 text-xs flex items-start gap-2">
            <AlertCircle aria-hidden className="size-4 text-destructive flex-shrink-0 mt-0.5" />
            <div className="text-destructive break-words">{errMsg(integ.lastError)}</div>
          </div>
        )}

        {/* الحقول السرّية — مطوية لتقليل الازدحام البصري */}
        <details open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
          <summary className="inline-flex min-h-9 cursor-pointer select-none items-center gap-1.5 text-sm font-medium text-primary">
            <ChevronDown aria-hidden className={`size-4 transition-transform ${open ? "rotate-0" : "-rotate-90"}`} />
            إدارة الاتصال
          </summary>
          <div className="space-y-3 mt-3 pt-3 border-t">
            <div className="rounded-md border bg-muted/30 p-2.5 space-y-1.5">
              <div className="text-xs text-muted-foreground">عنوان الاستقبال المسجّل لدى المزوّد</div>
              <div className="flex gap-2 items-center">
                <code className="flex-1 truncate rounded border bg-background px-2 py-1 text-xs" dir="ltr">{integ.webhookUrl}</code>
                <Button size="sm" variant="outline" onClick={copyUrl}>
                  <Copy aria-hidden className="size-3.5 me-1" /> نسخ
                </Button>
              </div>
            </div>
            <div className="grid gap-3 md:grid-cols-2 items-start">
              <div className="space-y-1">
                <label htmlFor={`integ-${integ.id}-display-name`} className="text-xs font-medium">اسم العرض (اختياري)</label>
                <input
                  id={`integ-${integ.id}-display-name`}
                  type="text"
                  value={draft.displayName}
                  onChange={(e) => {
                    setDraft({ ...draft, displayName: e.target.value });
                    setPublicDirty((current) => ({ ...current, displayName: true }));
                  }}
                  placeholder={`${ch.label} — ${integ.branchName ?? ""}`}
                  className="w-full h-9 px-3 rounded-[var(--ui-radius-control)] border border-input bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] text-sm focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
                />
              </div>
              {integ.channel === "WHATSAPP" && (
                <div className="space-y-1">
                  <label htmlFor={`integ-${integ.id}-wa-number-id`} className="text-xs font-medium">معرّف رقم الهاتف</label>
                  <div className="text-xs text-muted-foreground">من مدير واتساب الأعمال ← أرقام الهواتف ← إعداد الواجهة</div>
                  <input
                    id={`integ-${integ.id}-wa-number-id`}
                    type="text"
                    value={draft.phoneNumberId}
                    onChange={(e) => {
                      setDraft({ ...draft, phoneNumberId: e.target.value });
                      setPublicDirty((current) => ({ ...current, phoneNumberId: true }));
                    }}
                    placeholder="مثلاً: 123456789012345"
                    dir="ltr"
                    className="w-full h-9 px-3 rounded-[var(--ui-radius-control)] border border-input bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] text-sm focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
                  />
                </div>
              )}
              {integ.channel === "WHATSAPP" && (
                <div className="space-y-1">
                  <label htmlFor={`integ-${integ.id}-waba-id`} className="text-xs font-medium">معرّف حساب واتساب الأعمال</label>
                  <div className="text-xs text-muted-foreground">من مدير واتساب الأعمال ← نظرة عامة — مطلوب لمزامنة القوالب من مركز واتساب.</div>
                  <input
                    id={`integ-${integ.id}-waba-id`}
                    type="text"
                    value={draft.wabaId}
                    onChange={(e) => {
                      setDraft({ ...draft, wabaId: e.target.value });
                      setPublicDirty((current) => ({ ...current, wabaId: true }));
                    }}
                    placeholder="مثلاً: 987654321098765"
                    dir="ltr"
                    className="w-full h-9 px-3 rounded-[var(--ui-radius-control)] border border-input bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] text-sm focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
                  />
                </div>
              )}
              <SecretField
                label="رمز التحقّق"
                hint="كلمة سرّية تختارها أنت — الصقها في لوحة المزوّد عند تسجيل عنوان الاستقبال."
                masked={integ.verifyTokenMasked}
                value={draft.verifyToken}
                onChange={(v) => setDraft({ ...draft, verifyToken: v })}
              />
              <SecretField
                label="المفتاح السري للتطبيق"
                hint={integ.channel === "STORE" ? "المفتاح السري للتوقيع من منصّة المتجر." : "المفتاح السري من لوحة تطبيقات ميتا ← الإعدادات الأساسية."}
                masked={integ.appSecretMasked}
                value={draft.appSecret}
                onChange={(v) => setDraft({ ...draft, appSecret: v })}
              />
              {integ.channel !== "STORE" && (
                <SecretField
                  label="رمز الوصول الدائم"
                  hint="من إعدادات أعمال ميتا ← مستخدمو النظام ← توليد رمز جديد بصلاحية مراسلات واتساب الأعمال."
                  masked={integ.accessTokenMasked}
                  value={draft.accessToken}
                  onChange={(v) => setDraft({ ...draft, accessToken: v })}
                />
              )}
            </div>

            <div className="flex gap-2 flex-wrap pt-2">
              <Button onClick={save} disabled={upsert.isPending || !hasDraftChanges}>
                {upsert.isPending ? <Loader2 aria-hidden className="size-4 me-1 animate-spin" /> : null}
                حفظ
              </Button>
              <Button
                variant="outline"
                onClick={() => verify.mutate({ integrationId: integ.id })}
                disabled={verify.isPending || integ.status === "DISABLED"}
              >
                {verify.isPending ? <Loader2 aria-hidden className="size-4 me-1 animate-spin" /> : <CheckCircle2 aria-hidden className="size-4 me-1" />}
                تحقّق من الاتصال
              </Button>
              {integ.status === "DISABLED" ? (
                <Button variant="outline" onClick={() => enable.mutate({ integrationId: integ.id })} disabled={enable.isPending}>
                  تفعيل
                </Button>
              ) : (
                <Button variant="outline" onClick={() => disable.mutate({ integrationId: integ.id })} disabled={disable.isPending}>
                  تعطيل
                </Button>
              )}
              <Button
                variant="ghost"
                className="text-destructive hover:bg-destructive/10"
                onClick={async () => {
                  if (!(await confirm({
                    variant: "danger",
                    title: "حذف التكامل",
                    description: `حذف تكامل ${ch.label} لفرع ${integ.branchName ?? integ.branchId} نهائياً — ستُحذف مفاتيح الربط المحفوظة. اكتب «حذف» للتأكيد.`,
                    confirmText: "حذف",
                    cancelText: "تراجع",
                    requireText: "حذف",
                  }))) return;
                  del.mutate({ integrationId: integ.id });
                }}
                disabled={del.isPending}
              >
                <Trash2 aria-hidden className="size-4 me-1" /> حذف
              </Button>
            </div>
          </div>
        </details>
      </CardContent>
    </Card>
  );
}



/**
 * مركز واتساب الأعمال — الإعدادات والأتمتة (T4.3). القسم كاملاً محصور بالأدمن (نفس بوّابة
 * هذه الشاشة gate: adminOnly في AdminHub.tsx) ⇒ لا حاجة لفصل عرض/تحرير للمدير هنا — **القرار
 * الأنظف** المذكور في المواصفة: get على managerProcedure خادمياً (تستهلكه شاشات أخرى لاحقاً)،
 * وواجهياً القسم بأكمله خلف بوّابة الأدمن أصلاً.
 */
type WaHubSettingsData = RouterOutputs["integrations"]["waHubSettings"]["get"];
type TriageMode = WaHubSettingsData["triageMode"];

interface AutomationDraft {
  triageMode: TriageMode;
  autoTaskEnabled: boolean;
  days: number[];
  hoursFrom: string;
  hoursTo: string;
  afterHoursReply: string;
  welcomeReply: string;
  autoReplyAfterHours: boolean;
  autoReplyWelcome: boolean;
  flowArReminder: boolean;
  flowOrderReady: boolean;
  flowPurchaseThanks: boolean;
  flowConsignmentWithdraw: boolean;
  flowReservationNearExpiry: boolean;
  csatOnResolve: boolean;
  flowStoreOrderReceived: boolean;
  flowStoreOrderConfirmed: boolean;
  flowPostDeliveryFeedback: boolean;
  feedbackIncludeDirectPosSales: boolean;
  feedbackDelayHours: string;
  feedbackCooldownDays: string;
  feedbackQuietHoursEnabled: boolean;
  feedbackHappyThankYouReply: string;
  googleReviewUrl: string;
  feedbackIncludeStoreLink: boolean;
  throttlePerMinute: string;
  campaignApprovalThreshold: string;
  optOutKeywords: string;
}

const DAY_LABELS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];

/** يطابق `parseBusinessHours` الخادمية (flowNotify.ts) — قراءة عرض فقط، لا تحقّق صارم هنا
 *  (الخادم مصدر الحقيقة النهائي؛ قيمة غير صالحة تعرض كـ«بلا ساعات دوام مضبوطة»). */
function parseBusinessHoursDraft(raw: unknown): { days: number[]; from: string; to: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const days = Array.isArray(o.days)
    ? (o.days.filter((d): d is number => typeof d === "number" && d >= 0 && d <= 6) as number[])
    : null;
  const from = typeof o.from === "string" ? o.from : null;
  const to = typeof o.to === "string" ? o.to : null;
  if (!days || !days.length || !from || !to) return null;
  return { days, from, to };
}

function draftFromServer(d: WaHubSettingsData): AutomationDraft {
  const hours = parseBusinessHoursDraft(d.businessHoursJson);
  return {
    triageMode: d.triageMode,
    autoTaskEnabled: d.autoTaskEnabled,
    days: hours?.days ?? [],
    hoursFrom: hours?.from ?? "09:00",
    hoursTo: hours?.to ?? "17:00",
    afterHoursReply: d.afterHoursReply ?? "",
    welcomeReply: d.welcomeReply ?? "",
    autoReplyAfterHours: d.autoReplyAfterHours,
    autoReplyWelcome: d.autoReplyWelcome,
    flowArReminder: d.flowArReminder,
    flowOrderReady: d.flowOrderReady,
    flowPurchaseThanks: d.flowPurchaseThanks,
    flowConsignmentWithdraw: d.flowConsignmentWithdraw,
    flowReservationNearExpiry: d.flowReservationNearExpiry,
    csatOnResolve: d.csatOnResolve,
    flowStoreOrderReceived: d.flowStoreOrderReceived,
    flowStoreOrderConfirmed: d.flowStoreOrderConfirmed,
    flowPostDeliveryFeedback: d.flowPostDeliveryFeedback,
    feedbackIncludeDirectPosSales: d.feedbackIncludeDirectPosSales,
    feedbackDelayHours: String(d.feedbackDelayHours ?? 24),
    feedbackCooldownDays: String(d.feedbackCooldownDays ?? 14),
    feedbackQuietHoursEnabled: d.feedbackQuietHoursEnabled ?? true,
    feedbackHappyThankYouReply: d.feedbackHappyThankYouReply ?? "",
    googleReviewUrl: d.googleReviewUrl ?? "",
    feedbackIncludeStoreLink: d.feedbackIncludeStoreLink ?? true,
    throttlePerMinute: String(d.throttlePerMinute),
    campaignApprovalThreshold: String(d.campaignApprovalThreshold),
    optOutKeywords: d.optOutKeywords ?? "",
  };
}

/** إيقاف الطوارئ — بارز أعلى القسم، يعمل فوراً (بلا انتظار زرّ حفظ الأتمتة) + تأكيد عند
 *  التفعيل (خطير: يوقف كل إرسال آلي — تذكيرات/إشعارات/ردود). الإرسال اليدوي من الوارد لا يتأثّر. */
function KillSwitchCard() {
  const utils = trpc.useUtils();
  const q = trpc.integrations.waHubSettings.get.useQuery();
  const update = trpc.integrations.waHubSettings.update.useMutation({
    onSuccess: () => { utils.integrations.waHubSettings.invalidate(); },
    onError: (e) => notify.err(e),
  });

  if (q.isError) {
    return <ErrorState message="تعذّر تحميل حالة إيقاف الطوارئ." onRetry={() => void q.refetch()} />;
  }
  if (q.isLoading || !q.data) return <LoadingState />;
  const killSwitch = q.data.killSwitch;

  const handleToggle = async (next: boolean) => {
    if (next) {
      if (!(await confirm({
        variant: "danger",
        title: "إيقاف كل الإرسال الآلي فوراً",
        description: "سيتوقّف كل إرسال تلقائي (تذكيرات/إشعارات/ردود آلية) عبر مركز واتساب فوراً حتى إعادة التفعيل. الإرسال اليدوي من الوارد يبقى يعمل.",
        confirmText: "إيقاف الآن",
        cancelText: "تراجع",
      }))) return;
    }
    update.mutate({ killSwitch: next }, { onSuccess: () => notify.ok(next ? "أوقف الإرسال الآلي" : "أعيد تفعيل الإرسال الآلي") });
  };

  return (
    <Card className={killSwitch ? "border-destructive/40 bg-destructive/5" : "border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)]/60"}>
      <CardContent className="p-4 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3">
          <div className={`size-10 rounded-lg grid place-items-center flex-shrink-0 border ${killSwitch ? "bg-destructive/10 text-destructive border-destructive/30" : "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)] border-[var(--sem-pos)]/30"}`}>
            <Power aria-hidden className="size-5" />
          </div>
          <div>
            <div className="font-bold text-sm">إيقاف الطوارئ الفوري</div>
            <div className="text-xs text-muted-foreground">يوقف كل إرسال آلي فوراً — الإرسال اليدوي من الوارد يبقى يعمل.</div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline" className={killSwitch ? "badge-stock-out" : "badge-status-active"}>
            {killSwitch ? "الإرسال الآلي موقف" : "الإرسال الآلي فعّال"}
          </Badge>
          <Switch
            checked={killSwitch}
            onCheckedChange={handleToggle}
            disabled={q.isLoading || update.isPending}
            aria-label="إيقاف كل الإرسال الآلي"
          />
        </div>
      </CardContent>
    </Card>
  );
}

const FLOW_KEYS: {
  key:
    | "flowStoreOrderReceived"
    | "flowStoreOrderConfirmed"
    | "flowOrderReady"
    | "flowPostDeliveryFeedback"
    | "flowArReminder"
    | "flowPurchaseThanks"
    | "flowConsignmentWithdraw"
    | "flowReservationNearExpiry"
    | "csatOnResolve";
  label: string;
}[] = [
  { key: "flowStoreOrderReceived", label: "إشعار استلام طلب المتجر (تفاصيل + مبلغ)" },
  { key: "flowStoreOrderConfirmed", label: "الرسالة المدموجة (تثبيت الطلب + بدء التجهيز)" },
  { key: "flowOrderReady", label: "إشعار جاهزية أمر الشغل والتخصيص" },
  { key: "flowPostDeliveryFeedback", label: "استبيان رضا العميل بعد الاستلام (24 ساعة)" },
  { key: "flowArReminder", label: "تذكير ذمم آجلة" },
  { key: "flowPurchaseThanks", label: "شكر الشراء" },
  { key: "flowConsignmentWithdraw", label: "إشعار سحب بضاعة أمانة" },
  { key: "flowReservationNearExpiry", label: "تنبيه قرب انتهاء الحجز" },
  { key: "csatOnResolve", label: "استبيان رضا العملاء عند إغلاق المحادثة" },
];

/** نموذج إعدادات الأتمتة (وضع الفرز/ساعات الدوام/الردود الآلية/مفاتيح التدفّقات/الحدود) —
 *  حفظ شامل بزرّ واحد (undefined للحقول غير المهيّأة بعد = لا تغيّر خادمياً، لكن هنا
 *  الدرافت دائماً مهيّأ كاملاً من آخر قراءة خادمية فنرسل كل الحقول). */
function AutomationSettingsCard() {
  const utils = trpc.useUtils();
  const q = trpc.integrations.waHubSettings.get.useQuery();
  const [draft, setDraftState] = useState<AutomationDraft | null>(null);
  const [draftDirty, setDraftDirty] = useState(false);
  const setDraft = (next: Parameters<typeof setDraftState>[0]) => {
    setDraftDirty(true);
    setDraftState(next);
  };

  useEffect(() => {
    if (q.data && !draftDirty) setDraftState(draftFromServer(q.data));
  }, [q.data, draftDirty]);

  const update = trpc.integrations.waHubSettings.update.useMutation({
    onSuccess: (row) => {
      notify.ok("حفظت إعدادات الأتمتة");
      utils.integrations.waHubSettings.invalidate();
      setDraftDirty(false);
      setDraftState(draftFromServer(row));
    },
    onError: (e) => notify.err(e),
  });

  if (q.isError) {
    return <ErrorState message="تعذّر تحميل إعدادات الأتمتة." onRetry={() => void q.refetch()} />;
  }
  if (q.isLoading || !draft) return <LoadingState />;

  function toggleDay(d: number) {
    setDraft((cur) => (cur ? { ...cur, days: cur.days.includes(d) ? cur.days.filter((x) => x !== d) : [...cur.days, d].sort((a, b) => a - b) } : cur));
  }

  function save() {
    if (!draft) return;
    const throttle = Math.round(Number(draft.throttlePerMinute));
    const threshold = Math.round(Number(draft.campaignApprovalThreshold));
    const delayHours = Math.round(Number(draft.feedbackDelayHours));
    const cooldownDays = Math.round(Number(draft.feedbackCooldownDays));
    if (!Number.isFinite(throttle) || throttle < 1 || throttle > 1000) {
      notify.err("حدّ الإرسال بالدقيقة يجب أن يكون رقماً بين ١ و١٠٠٠");
      return;
    }
    if (!Number.isFinite(threshold) || threshold < 0) {
      notify.err("سقف اعتماد الحملة يجب أن يكون رقماً صحيحاً ≥ صفر");
      return;
    }
    if (!Number.isFinite(delayHours) || delayHours < 1 || delayHours > 168) {
      notify.err("ساعات تأخير الاستبيان يجب أن تكون بين 1 و 168 ساعة");
      return;
    }
    if (!Number.isFinite(cooldownDays) || cooldownDays < 0 || cooldownDays > 90) {
      notify.err("فترة التهدئة بين استبيانين يجب أن تكون بين 0 و 90 يوماً");
      return;
    }
    const cleanGoogleUrl = draft.googleReviewUrl.trim();
    if (cleanGoogleUrl && !/^https:\/\/[^\s]+$/i.test(cleanGoogleUrl)) {
      notify.err("رابط تقييم Google يجب أن يبدأ بـ https:// (مثال: https://g.page/r/.../review)");
      return;
    }
    update.mutate({
      triageMode: draft.triageMode,
      autoTaskEnabled: draft.autoTaskEnabled,
      businessHoursJson: draft.days.length > 0 ? { days: draft.days, from: draft.hoursFrom, to: draft.hoursTo } : null,
      afterHoursReply: draft.afterHoursReply.trim() || null,
      welcomeReply: draft.welcomeReply.trim() || null,
      throttlePerMinute: throttle,
      campaignApprovalThreshold: threshold,
      optOutKeywords: draft.optOutKeywords.trim() || null,
      autoReplyAfterHours: draft.autoReplyAfterHours,
      autoReplyWelcome: draft.autoReplyWelcome,
      flowArReminder: draft.flowArReminder,
      flowOrderReady: draft.flowOrderReady,
      flowPurchaseThanks: draft.flowPurchaseThanks,
      flowConsignmentWithdraw: draft.flowConsignmentWithdraw,
      flowReservationNearExpiry: draft.flowReservationNearExpiry,
      csatOnResolve: draft.csatOnResolve,
      flowStoreOrderReceived: draft.flowStoreOrderReceived,
      flowStoreOrderConfirmed: draft.flowStoreOrderConfirmed,
      flowPostDeliveryFeedback: draft.flowPostDeliveryFeedback,
      feedbackIncludeDirectPosSales: draft.feedbackIncludeDirectPosSales,
      feedbackDelayHours: delayHours,
      feedbackCooldownDays: cooldownDays,
      feedbackQuietHoursEnabled: draft.feedbackQuietHoursEnabled,
      feedbackHappyThankYouReply: draft.feedbackHappyThankYouReply.trim() || null,
      googleReviewUrl: cleanGoogleUrl || null,
      feedbackIncludeStoreLink: draft.feedbackIncludeStoreLink,
    });
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center gap-2">
          <Settings2 aria-hidden className="size-4.5 text-primary" /> إعدادات الأتمتة
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor="wa-triage-mode" className="text-xs font-medium">وضع الفرز</label>
            <AppSelect
              id="wa-triage-mode"
              value={draft.triageMode}
              onValueChange={(next) => setDraft({ ...draft, triageMode: next as TriageMode })}
              className="h-9 px-2 text-sm"
            >
              <option value="AUTO_ALL">تلقائي للكلّ</option>
              <option value="KEYWORD_ONLY">حسب الكلمات المفتاحية فقط</option>
              <option value="MANUAL">يدوي بالكامل</option>
            </AppSelect>
          </div>
          <div className="flex items-center justify-between rounded-md border px-3 h-9 self-end">
            <label htmlFor="wa-auto-task" className="text-xs font-medium">إنشاء مهام تلقائياً</label>
            <Switch id="wa-auto-task" checked={draft.autoTaskEnabled} onCheckedChange={(v) => setDraft({ ...draft, autoTaskEnabled: v })} aria-label="إنشاء مهام تلقائياً" />
          </div>
        </div>

        <div className="space-y-2 border-t pt-4">
          <label className="text-xs font-medium inline-flex items-center gap-1.5">
            <Clock aria-hidden className="size-3.5" /> ساعات الدوام
          </label>
          <div className="flex flex-wrap gap-1.5">
            {DAY_LABELS.map((label, i) => (
              <button
                key={i}
                type="button"
                onClick={() => toggleDay(i)}
                aria-pressed={draft.days.includes(i)}
                className={`text-xs px-2.5 py-1 rounded-md border font-medium ${
                  draft.days.includes(i) ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground hover:bg-accent"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <Input type="time" aria-label="بداية ساعات الدوام" value={draft.hoursFrom} onChange={(e) => setDraft({ ...draft, hoursFrom: e.target.value })} className="h-9 w-32" />
            <span className="text-xs text-muted-foreground">إلى</span>
            <Input type="time" aria-label="نهاية ساعات الدوام" value={draft.hoursTo} onChange={(e) => setDraft({ ...draft, hoursTo: e.target.value })} className="h-9 w-32" />
          </div>
          <p className="text-xs text-muted-foreground">اترك الأيام كلها بلا اختيار لإلغاء ساعات الدوام (كل الأوقات ضمن الدوام). توقيت بغداد (UTC+3).</p>
        </div>

        <div className="space-y-3 border-t pt-4">
          <div className="flex items-center justify-between">
            <label htmlFor="wa-after-hours-reply" className="text-xs font-medium">ردّ خارج الدوام</label>
            <Switch checked={draft.autoReplyAfterHours} onCheckedChange={(v) => setDraft({ ...draft, autoReplyAfterHours: v })} aria-label="تفعيل ردّ خارج الدوام" />
          </div>
          <textarea
            id="wa-after-hours-reply"
            value={draft.afterHoursReply}
            onChange={(e) => setDraft({ ...draft, afterHoursReply: e.target.value })}
            rows={2}
            maxLength={2000}
            placeholder="مثال: شكراً لتواصلكم، نحن خارج أوقات الدوام حالياً وسنعاود الردّ في أقرب وقت."
            className="w-full rounded-[var(--ui-radius-control)] border border-input bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] px-3 py-2 text-sm focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
          />
          <div className="flex items-center justify-between">
            <label htmlFor="wa-welcome-reply" className="text-xs font-medium">ردّ الترحيب (أوّل رسالة واردة)</label>
            <Switch checked={draft.autoReplyWelcome} onCheckedChange={(v) => setDraft({ ...draft, autoReplyWelcome: v })} aria-label="تفعيل ردّ الترحيب" />
          </div>
          <textarea
            id="wa-welcome-reply"
            value={draft.welcomeReply}
            onChange={(e) => setDraft({ ...draft, welcomeReply: e.target.value })}
            rows={2}
            maxLength={2000}
            placeholder="مثال: أهلاً بك في مكتبة العربية للطباعة والقرطاسية! كيف يمكننا خدمتك؟"
            className="w-full rounded-[var(--ui-radius-control)] border border-input bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] px-3 py-2 text-sm focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
          />
        </div>

        <div className="space-y-2 border-t pt-4">
          <label className="text-xs font-medium">مفاتيح التدفّقات الآلية بقالب معتمد (كلّها معطّلة افتراضياً)</label>
          <div className="grid gap-2 sm:grid-cols-2">
            {FLOW_KEYS.map(({ key, label }) => (
              <div key={key} className="flex items-center justify-between rounded-md border px-3 h-9">
                <span className="text-xs">{label}</span>
                <Switch checked={draft[key]} onCheckedChange={(v) => setDraft({ ...draft, [key]: v })} aria-label={label} />
              </div>
            ))}
          </div>
        </div>

        <div className="space-y-3 border-t pt-4">
          <div className="text-xs font-medium">ضبط استبيان ما بعد التسليم الذكي (الرقم 2 — FEEDBACK_FINANCE)</div>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="flex items-center justify-between rounded-md border px-3 h-9">
              <span className="text-xs">شمول كاشير الاستقبال والتجزئة (العملاء المسجّلين فقط — دون النقدي)</span>
              <Switch
                checked={draft.feedbackIncludeDirectPosSales}
                onCheckedChange={(v) => setDraft({ ...draft, feedbackIncludeDirectPosSales: v })}
                aria-label="شمول كاشير الاستقبال والتجزئة للعملاء المسجلين"
              />
            </div>
            <div className="flex items-center justify-between rounded-md border px-3 h-9">
              <span className="text-xs">احترام الهدوء الليلي (10م–9ص بغداد ⇒ 9:30ص)</span>
              <Switch
                checked={draft.feedbackQuietHoursEnabled}
                onCheckedChange={(v) => setDraft({ ...draft, feedbackQuietHoursEnabled: v })}
                aria-label="احترام الهدوء الليلي للاستبيان"
              />
            </div>
            <div className="flex items-center justify-between rounded-md border px-3 h-9 sm:col-span-2">
              <span className="text-xs">تضمين رابط المتجر بوسم تتبّع الزيارات (UTM) في رسالة شكر العميل السعيد</span>
              <Switch
                checked={draft.feedbackIncludeStoreLink}
                onCheckedChange={(v) => setDraft({ ...draft, feedbackIncludeStoreLink: v })}
                aria-label="تضمين رابط المتجر بوسم UTM"
              />
            </div>
          </div>
          <div className="space-y-1">
            <label htmlFor="wa-google-review-url" className="text-xs font-medium">رابط تقييم Google Maps المباشر (من Google Business Profile ← Ask for reviews)</label>
            <input
              id="wa-google-review-url"
              type="url"
              value={draft.googleReviewUrl}
              onChange={(e) => setDraft({ ...draft, googleReviewUrl: e.target.value })}
              dir="ltr"
              placeholder="https://g.page/r/YOUR_PLACE_ID/review"
              className="w-full h-9 px-3 rounded-[var(--ui-radius-control)] border border-input bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] text-sm focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
            />
            <p className="text-xs text-muted-foreground">يُرسل مجاناً ($0.00) فقط للعملاء الراضين (4–5 نجوم) داخل نافذة الـ 24 ساعة ويُوثَّق تلقائياً في تقارير رضا العملاء.</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor="wa-feedback-delay" className="text-xs font-medium">تأخير الإرسال بعد الاستلام (بالساعات)</label>
              <input
                id="wa-feedback-delay"
                type="number"
                min={1}
                max={168}
                value={draft.feedbackDelayHours}
                onChange={(e) => setDraft({ ...draft, feedbackDelayHours: e.target.value })}
                dir="ltr"
                className="w-full h-9 px-3 rounded-[var(--ui-radius-control)] border border-input bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] text-sm tabular-nums focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="wa-feedback-cooldown" className="text-xs font-medium">فترة التهدئة بين استبيانين لنفس العميل (بالأيام)</label>
              <input
                id="wa-feedback-cooldown"
                type="number"
                min={0}
                max={90}
                value={draft.feedbackCooldownDays}
                onChange={(e) => setDraft({ ...draft, feedbackCooldownDays: e.target.value })}
                dir="ltr"
                className="w-full h-9 px-3 rounded-[var(--ui-radius-control)] border border-input bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] text-sm tabular-nums focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
              />
            </div>
          </div>
          <div className="space-y-1">
            <label htmlFor="wa-feedback-happy-reply" className="text-xs font-medium">رسالة الشكر المجانية للعميل السعيد («ممتاز» — اختياري، يمكنك وضع رابط تقييم Google Maps)</label>
            <textarea
              id="wa-feedback-happy-reply"
              value={draft.feedbackHappyThankYouReply}
              onChange={(e) => setDraft({ ...draft, feedbackHappyThankYouReply: e.target.value })}
              rows={2}
              maxLength={2000}
              placeholder="مثال: شكراً لتقييمك الرائع! يسعدنا دعمك لنا بتقييم مكتبة العربية على خرائط Google أو تصفّح عروضنا في alarabiya.online/store"
              className="w-full rounded-[var(--ui-radius-control)] border border-input bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] px-3 py-2 text-sm focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
            />
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 border-t pt-4">
          <div className="space-y-1">
            <label htmlFor="wa-throttle" className="text-xs font-medium">حدّ الإرسال بالدقيقة</label>
            <input
              id="wa-throttle"
              type="number"
              min={1}
              max={1000}
              value={draft.throttlePerMinute}
              onChange={(e) => setDraft({ ...draft, throttlePerMinute: e.target.value })}
              dir="ltr"
              className="w-full h-9 px-3 rounded-[var(--ui-radius-control)] border border-input bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] text-sm tabular-nums focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="wa-campaign-threshold" className="text-xs font-medium">سقف اعتماد الحملة (يدوياً تحته)</label>
            <input
              id="wa-campaign-threshold"
              type="number"
              min={0}
              value={draft.campaignApprovalThreshold}
              onChange={(e) => setDraft({ ...draft, campaignApprovalThreshold: e.target.value })}
              dir="ltr"
              className="w-full h-9 px-3 rounded-[var(--ui-radius-control)] border border-input bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] text-sm tabular-nums focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <label htmlFor="wa-optout-keywords" className="text-xs font-medium">كلمات إلغاء الاشتراك</label>
            <input
              id="wa-optout-keywords"
              type="text"
              value={draft.optOutKeywords}
              onChange={(e) => setDraft({ ...draft, optOutKeywords: e.target.value })}
              placeholder="مثال: إيقاف، إلغاء"
              className="w-full h-9 px-3 rounded-[var(--ui-radius-control)] border border-input bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] text-sm focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
            />
          </div>
        </div>

        <div className="pt-1">
          <Button onClick={save} disabled={update.isPending}>
            {update.isPending ? <Loader2 aria-hidden className="size-4 me-1 animate-spin" /> : <Save aria-hidden className="size-4 me-1" />}
            حفظ إعدادات الأتمتة
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

/** صفُّ قالب Meta — مشتقٌّ من عقد `integrations.templates.list` فلا ينجرف عن الخادم. */
type MetaTemplateRow = RouterOutputs["integrations"]["templates"]["list"][number];

const TEMPLATE_STATUS_META: Record<string, { label: string; cls: string }> = {
  APPROVED: { label: "معتمد", cls: "badge-status-active" },
  PENDING: { label: "قيد المراجعة", cls: "badge-status-pending" },
  REJECTED: { label: "مرفوض", cls: "badge-stock-out" },
  PAUSED: { label: "معلّق", cls: "badge-status-cancelled" },
  DISABLED: { label: "معطّل", cls: "badge-status-cancelled" },
};

const metaTemplateColumns: ColumnDef<MetaTemplateRow, unknown>[] = [
  { id: "name", header: "الاسم", accessorFn: (t) => t.name, meta: { width: "wide" }, cell: ({ row }) => <span className="font-medium">{row.original.name}</span> },
  { id: "language", header: "اللغة", accessorFn: (t) => t.language, meta: { kind: "code", align: "center" }, cell: ({ row }) => row.original.language },
  {
    id: "category",
    header: "الفئة",
    accessorFn: (t) => t.category,
    meta: { align: "center" },
    cell: ({ row }) => <span className="text-xs text-muted-foreground">{row.original.category}</span>,
  },
  {
    id: "templateStatus",
    header: "الحالة",
    // التسمية المعروضة لا الرمز الخامّ.
    accessorFn: (t) => (TEMPLATE_STATUS_META[t.templateStatus] ?? TEMPLATE_STATUS_META.PENDING).label,
    meta: { kind: "status" },
    cell: ({ row }) => {
      const st = TEMPLATE_STATUS_META[row.original.templateStatus] ?? TEMPLATE_STATUS_META.PENDING;
      return <Badge variant="outline" className={st.cls}>{st.label}</Badge>;
    },
  },
  {
    id: "variableCount",
    header: "المتغيّرات",
    accessorFn: (t) => t.variableCount,
    meta: { kind: "number", align: "center" },
    cell: ({ row }) => row.original.variableCount,
  },
  {
    id: "syncedAt",
    header: "آخر مزامنة",
    accessorFn: (t) => (t.syncedAt ? fmtDateTime(t.syncedAt) : "—"),
    meta: { kind: "datetime" },
    cell: ({ row }) => <span className="text-xs text-muted-foreground">{row.original.syncedAt ? fmtDateTime(row.original.syncedAt) : "—"}</span>,
  },
];

/** مزامنة قوالب Meta + جدول القوالب المخزّنة (waTemplates — عامّة، ليست بحسب الفرع؛
 *  الفرع هنا يحدّد فقط أيّ تكامل واتساب ACTIVE يستعمل كمصدر للمزامنة). */
function TemplateSyncSection({ branches }: { branches: { id: number; name: string }[] }) {
  const utils = trpc.useUtils();
  const [branchId, setBranchId] = useState<number>(branches[0]?.id ?? 0);
  useEffect(() => {
    if (!branchId && branches[0]) setBranchId(branches[0].id);
  }, [branches, branchId]);

  const templatesQ = trpc.integrations.templates.list.useQuery();
  const sync = trpc.integrations.syncTemplates.useMutation({
    onSuccess: (r) => {
      notify.ok("تمّت المزامنة", `${r.synced} قالباً (${r.approved} معتمد).`);
      utils.integrations.templates.invalidate();
    },
    onError: (e) => notify.err(e),
  });

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center gap-2">
          <LayoutTemplate aria-hidden className="size-4.5 text-primary" /> قوالب المراسلة المعتمدة
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <label htmlFor="wa-template-sync-branch" className="text-xs font-medium">الفرع (لتحديد تكامل واتساب المصدر)</label>
            <AppSelect
              id="wa-template-sync-branch"
              value={String(branchId || "")}
              onValueChange={(next) => setBranchId(Number(next))}
              className="h-9 px-2 text-sm"
            >
              {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </AppSelect>
          </div>
          <Button variant="outline" onClick={() => sync.mutate({ branchId })} disabled={sync.isPending || !branchId}>
            {sync.isPending ? <Loader2 aria-hidden className="size-4 me-1 animate-spin" /> : <RefreshCw aria-hidden className="size-4 me-1" />}
            مزامنة القوالب المعتمدة
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">يتطلّب تكامل واتساب فعّالاً على الفرع المختار مع ضبط معرّف حساب واتساب الأعمال في بطاقة التكامل أعلاه.</p>

        {(templatesQ.data?.length ?? 0) === 0 && !templatesQ.isLoading && !templatesQ.isError ? (
          <div className="text-xs text-muted-foreground border border-dashed rounded-lg p-4 text-center">
            لا قوالب مزامنة بعد. اضغط «مزامنة القوالب المعتمدة» بعد ضبط معرّف حساب واتساب الأعمال.
          </div>
        ) : (
          /* مُضمَّن: البطاقة تحمل عنوان «قوالب المراسلة المعتمدة» وأدواتها أعلاه. */
          <DataTable<MetaTemplateRow>
            embedded
            searchable={false}
            bounded={false}
            pageSize={Infinity}
            columns={metaTemplateColumns}
            data={templatesQ.data ?? []}
            loading={templatesQ.isLoading}
            errorState={{ isError: templatesQ.isError, message: "تعذّر تحميل القوالب المعتمدة.", onRetry: () => void templatesQ.refetch() }}
            emptyText="لا قوالب مزامنة بعد."
          />
        )}
      </CardContent>
    </Card>
  );
}

/** القسم الكامل — يركّب تحت PageHeader في الشاشة الرئيسية. */
function WaHubAutomationSection({ branches }: { branches: { id: number; name: string }[] }) {
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <MessageSquare aria-hidden className="size-5 text-[var(--sem-pos)]" />
        <h2 className="text-base font-bold">مركز واتساب الأعمال — الإعدادات والأتمتة</h2>
      </div>
      <KillSwitchCard />
      <AutomationSettingsCard />
      <TemplateSyncSection branches={branches} />
    </div>
  );
}

export default function IntegrationsSettings() {
  const cryptoReady = trpc.integrations.cryptoReady.useQuery();
  const list = trpc.integrations.list.useQuery(undefined, { enabled: cryptoReady.data?.ready });
  const branchesQ = trpc.branches.list.useQuery();
  const [showNew, setShowNew] = useState(false);
  const [section, setSection] = useState<CenterSection>("connections");
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<IntegrationStatusFilter>("ALL");
  const [channelFilter, setChannelFilter] = useState<IntegrationChannelFilter>("ALL");
  const [branchFilter, setBranchFilter] = useState<number | null>(null);

  const branches = useMemo(
    () => (branchesQ.data ?? []).map((b) => ({ id: Number(b.id), name: b.name })),
    [branchesQ.data],
  );
  const integrations = list.data ?? [];
  const summary = useMemo(() => summarizeIntegrations(integrations), [integrations]);
  const filteredIntegrations = useMemo(
    () => filterIntegrations(integrations, {
      query,
      status: statusFilter,
      channel: channelFilter,
      branchId: branchFilter,
    }),
    [integrations, query, statusFilter, channelFilter, branchFilter],
  );
  const hasFilters = query.trim() !== "" || statusFilter !== "ALL" || channelFilter !== "ALL" || branchFilter != null;

  const clearFilters = () => {
    setQuery("");
    setStatusFilter("ALL");
    setChannelFilter("ALL");
    setBranchFilter(null);
  };

  // المفتاح الرئيسي غير مضبوط ⇒ توجيه واضح بدل صفحة فارغة.
  if (cryptoReady.data && !cryptoReady.data.ready) {
    return (
      <div className="max-w-2xl mx-auto p-6">
        <Card className="border-[var(--sem-warn)]/30 bg-[var(--sem-warn-bg)]">
          <CardHeader>
            <CardTitle className="text-base inline-flex items-center gap-2">
              <KeyRound aria-hidden className="size-5 text-[var(--sem-warn)]" />
              مفتاح التشفير غير مضبوط
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p>
              مفتاح تشفير التكاملات غير مهيّأ على الخادم حالياً. راجع مسؤول النظام لإعداد مفتاح التشفير الآمن قبل حفظ رموز القنوات الخارجية.
            </p>
            <div className="text-xs text-muted-foreground inline-flex items-start gap-1.5">
              <AlertCircle aria-hidden className="size-3.5 flex-shrink-0 mt-0.5 text-[var(--sem-warn)]" />
              <span>لا يُغيَّر مفتاح التشفير بعد اعتماده حفاظاً على الرموز المشفّرة المحفوظة، وتُؤخذ نسخة احتياطية دائماً قبل أي تعديل خادمي.</span>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (cryptoReady.isLoading || branchesQ.isLoading || (cryptoReady.data?.ready && list.isLoading)) {
    return <LoadingState message="جارٍ تحميل مركز التكاملات…" />;
  }

  if (cryptoReady.isError || list.isError || branchesQ.isError) {
    return (
      <ErrorState
        message="تعذّر تحميل مركز التكاملات. لم تُعرض البيانات كأنها قائمة فارغة."
        onRetry={() => {
          void cryptoReady.refetch();
          if (cryptoReady.data?.ready) void list.refetch();
          void branchesQ.refetch();
        }}
      />
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="مركز التكاملات"
        description="إدارة الاتصالات الخارجية وحالتها حسب الفرع. الاعتمادات مشفّرة ولا تظهر في سجلات التدقيق."
        icon={<Cable aria-hidden className="size-6 text-primary" />}
        actions={
          <Button onClick={() => setShowNew(true)} disabled={branches.length === 0}>
            <Plus aria-hidden className="size-4 me-1" /> إضافة قناة
          </Button>
        }
      />

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <CenterMetric label="إجمالي الاتصالات" value={summary.total} icon={Cable} iconClassName="text-primary" />
        <CenterMetric label="فعّال" value={summary.active} icon={CheckCircle2} iconClassName="text-[var(--sem-pos)]" />
        <CenterMetric label="يحتاج تدخلاً" value={summary.attention} icon={AlertTriangle} iconClassName="text-[var(--sem-warn)]" />
        <CenterMetric label="معطّل إدارياً" value={summary.disabled} icon={Power} iconClassName="text-muted-foreground" />
      </div>

      <Tabs value={section} onValueChange={(value) => setSection(value as CenterSection)} dir="rtl">
        <TabsList>
          <TabsTrigger value="connections"><Cable aria-hidden />الاتصالات</TabsTrigger>
          <TabsTrigger value="whatsapp"><MessageSquare aria-hidden />واتساب والأتمتة</TabsTrigger>
          <TabsTrigger value="content"><Scissors aria-hidden />خدمات المحتوى</TabsTrigger>
        </TabsList>

        <TabsContent value="connections" forceMount className="mt-2 space-y-4 data-[state=inactive]:hidden">
          {summary.attention > 0 && !list.isLoading && (
            <div role="status" className="flex items-start gap-2 rounded-lg border badge-status-pending p-3 text-sm">
              <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
              <div>
                <span className="font-bold">{summary.attention} اتصال يحتاج متابعة.</span>{" "}
                افتح بطاقة الاتصال للاطلاع على الخطأ أو إكمال التحقق.
              </div>
            </div>
          )}

          <Card className="gap-0 py-0 shadow-none">
            <CardContent className="p-4">
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-[minmax(240px,1fr)_180px_180px_180px_auto]">
                <UnifiedSearchInput
                  debounceMs={0}
                  value={query}
                  onChange={setQuery}
                  placeholder="ابحث بالاسم أو الفرع"
                  aria-label="البحث في الاتصالات"
                  barcode={false}
                />
                <AppSelect value={statusFilter} onValueChange={(value) => setStatusFilter(value as IntegrationStatusFilter)} aria-label="حالة الاتصال">
                  <option value="ALL">كل الحالات</option>
                  <option value="ACTIVE">فعّال</option>
                  <option value="ATTENTION">يحتاج تدخلاً</option>
                  <option value="DISABLED">معطّل</option>
                </AppSelect>
                <AppSelect value={channelFilter} onValueChange={(value) => setChannelFilter(value as IntegrationChannelFilter)} aria-label="نوع القناة">
                  <option value="ALL">كل القنوات</option>
                  <option value="WHATSAPP">واتساب</option>
                  <option value="INSTAGRAM">انستغرام</option>
                  <option value="STORE">رابط متجر مخصص</option>
                </AppSelect>
                <AppSelect
                  value={branchFilter == null ? "ALL" : String(branchFilter)}
                  onValueChange={(value) => setBranchFilter(value === "ALL" ? null : Number(value))}
                  aria-label="الفرع"
                >
                  <option value="ALL">كل الفروع</option>
                  {branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
                </AppSelect>
                <Button variant="outline" onClick={clearFilters} disabled={!hasFilters}>{FILTER_LABELS.reset}</Button>
              </div>
              <div className="mt-3 text-xs text-muted-foreground">
                عرض {filteredIntegrations.length} من {summary.total} اتصال
              </div>
            </CardContent>
          </Card>

          {cryptoReady.isLoading || list.isLoading ? (
            <LoadingState />
          ) : integrations.length === 0 ? (
            <Card className="shadow-none">
              <CardContent className="space-y-3 py-12 text-center">
                <div className="mx-auto grid size-14 place-items-center rounded-full border bg-muted/30">
                  <Cable aria-hidden className="size-6 text-muted-foreground" />
                </div>
                <div className="font-medium">لا توجد قنوات اتصال مهيأة</div>
                <div className="text-sm text-muted-foreground">أضف واتساب أو انستغرام أو رابط متجر مخصص، ثم اختبر الاتصال قبل الاعتماد عليه.</div>
                <Button onClick={() => setShowNew(true)} disabled={branches.length === 0}>
                  <Plus aria-hidden className="size-4 me-1" /> إضافة قناة
                </Button>
              </CardContent>
            </Card>
          ) : filteredIntegrations.length === 0 ? (
            <Card className="shadow-none">
              <CardContent className="space-y-3 py-10 text-center">
                <Search aria-hidden className="mx-auto size-6 text-muted-foreground" />
                <div className="font-medium">لا توجد نتائج مطابقة</div>
                <Button variant="outline" onClick={clearFilters}>{FILTER_LABELS.reset}</Button>
              </CardContent>
            </Card>
          ) : (
            <div className="grid gap-4 xl:grid-cols-2">
              {filteredIntegrations.map((integ, index) => (
                <IntegrationCard
                  key={integ.id}
                  integ={integ}
                  wide={filteredIntegrations.length % 2 === 1 && index === filteredIntegrations.length - 1}
                  onChanged={() => list.refetch()}
                />
              ))}
            </div>
          )}
        </TabsContent>

        <TabsContent value="whatsapp" forceMount className="mt-2 data-[state=inactive]:hidden">
          <WaHubAutomationSection branches={branches} />
        </TabsContent>

        <TabsContent value="content" forceMount className="mt-2 space-y-4 data-[state=inactive]:hidden">
          <div className="flex items-center gap-2">
            <Scissors aria-hidden className="size-5 text-primary" />
            <div>
              <h2 className="text-base font-bold">خدمات محتوى المنتجات</h2>
              <p className="text-xs text-muted-foreground">إعداد مزوّدي معالجة الصور والتوليد بعيداً عن اتصالات القنوات التشغيلية.</p>
            </div>
          </div>
          <ImageStudioIntegrationCard />
          <AiImageStudioIntegrationCard />
        </TabsContent>
      </Tabs>

      {showNew && (
        <NewIntegrationDialog
          branches={branches}
          channelMeta={CHANNEL_META}
          onCreated={() => list.refetch()}
          onClose={() => setShowNew(false)}
        />
      )}
    </div>
  );
}
