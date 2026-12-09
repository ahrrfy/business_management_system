import { Bell, Share2, X, Smartphone, Check } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { notify } from "@/lib/notify";
import {
  autoResubscribeIfPermissionGranted,
  getPermissionState,
  isIosSafariBrowser,
  isPushSupported,
  isStandalonePwa,
  subscribeToPush,
  type SubscriptionKeys,
} from "@/lib/push";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";

const DISMISSED_KEY = "alroya.push-prompt.dismissed-until";
const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;

function isDismissed(): boolean {
  try {
    const raw = localStorage.getItem(DISMISSED_KEY);
    if (!raw) return false;
    const until = Number(raw);
    return Number.isFinite(until) && Date.now() < until;
  } catch {
    return false;
  }
}

function setDismissedPeriod(): void {
  try {
    localStorage.setItem(DISMISSED_KEY, String(Date.now() + FIVE_DAYS_MS));
  } catch {
    // تجاهل أخطاء التخزين المحلي
  }
}

async function getExistingBrowserPushEndpoint(): Promise<string | null> {
  if (!isPushSupported()) return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return null;
    const sub = await reg.pushManager.getSubscription();
    return sub?.endpoint ?? null;
  } catch {
    return null;
  }
}

export interface SilentPushSyncDeps {
  getExistingEndpoint: () => Promise<string | null>;
  checkEndpointStatus: (endpoint: string) => Promise<{
    activeCount: number;
    endpointOwnedByAnotherUser?: boolean;
  }>;
  resubscribeBrowser: (vapidPublicKey: string) => Promise<SubscriptionKeys | null>;
  registerOnServer: (sub: SubscriptionKeys) => Promise<unknown>;
  onSynced?: () => Promise<void> | void;
}

export type SilentPushSyncOutcome =
  | "skipped_foreign_endpoint"
  | "skipped_no_subscription"
  | "synced"
  | "failed_silently";

/**
 * مزامنة خلفية هادئة وآمنة لمحطات العمل المشتركة:
 * تفحص أولاً عبر استعلام قراءة (`push.myStatus`) إن كان `endpoint` المتصفح مسجّلاً لحساب موظف آخر
 * على نفس الحاسوب، فتتخطّى التسجيل بصمت تامّ دون رمي `CONFLICT` في `auditLogs` أو إظهار تنبيه خطأ.
 */
export async function syncGrantedBrowserPushSubscription(
  vapidPublicKey: string,
  deps: SilentPushSyncDeps,
): Promise<SilentPushSyncOutcome> {
  try {
    const existingEndpoint = await deps.getExistingEndpoint();
    if (existingEndpoint) {
      const precheck = await deps.checkEndpointStatus(existingEndpoint);
      if (precheck.endpointOwnedByAnotherUser) {
        return "skipped_foreign_endpoint";
      }
    }
    const sub = await deps.resubscribeBrowser(vapidPublicKey);
    if (!sub) return "skipped_no_subscription";
    if (sub.endpoint !== existingEndpoint) {
      const postcheck = await deps.checkEndpointStatus(sub.endpoint);
      if (postcheck.endpointOwnedByAnotherUser) {
        return "skipped_foreign_endpoint";
      }
    }
    await deps.registerOnServer(sub);
    await deps.onSynced?.();
    return "synced";
  } catch {
    return "failed_silently";
  }
}

/**
 * مكوّن ذكي لطلب إذن إشعارات Web Push للموظفين بهيئة مطابقة للتطبيقات الأصلية:
 * 1. لمستخدمي Safari على iOS: يوجّههم لإضافة التطبيق إلى الشاشة الرئيسية لفتح إمكانية Push.
 * 2. لمستخدمي PWA المثبتين (أو متصفحات تدعم Push): يعرض بطاقة واضحة لتفعيل الإشعارات بنقرة واحدة رسمية.
 * 3. للأجهزة الممنوحة إذن مسبقاً: يضمن تسجيلها تلقائياً بالخلفية بدون إزعاج (مع تخطّي المتصفحات المشتركة المربوطة بحساب زميل آخر).
 */
export function PushNotificationPrompt({ className }: { className?: string }) {
  const [dismissed, setDismissed] = useState<boolean>(true);
  const [busy, setBusy] = useState(false);
  const [permState, setPermState] = useState<NotificationPermission | "unsupported">("unsupported");
  const silentSyncAttemptedRef = useRef(false);

  const pushKey = trpc.push.publicKey.useQuery(undefined, {
    staleTime: 5 * 60 * 1000,
  });
  const myStatus = trpc.push.myStatus.useQuery(undefined, {
    staleTime: 60 * 1000,
  });
  const utils = trpc.useUtils();
  const subscribeMut = trpc.push.subscribe.useMutation();

  useEffect(() => {
    setPermState(getPermissionState());
    setDismissed(isDismissed());
  }, []);

  // المزامنة الهادئة: إن كان الإذن ممنوحاً مسبقاً على الجهاز الشخصي وغير مسجّل لحساب آخر على محطة مشتركة
  useEffect(() => {
    const publicKey = pushKey.data?.enabled ? pushKey.data.publicKey : null;
    if (!publicKey) return;
    if (permState !== "granted") return;
    if (!myStatus.data || myStatus.data.activeCount !== 0) return;
    if (silentSyncAttemptedRef.current) return;
    silentSyncAttemptedRef.current = true;

    void syncGrantedBrowserPushSubscription(publicKey, {
      getExistingEndpoint: getExistingBrowserPushEndpoint,
      checkEndpointStatus: (endpoint) => utils.push.myStatus.fetch({ endpoint }),
      resubscribeBrowser: autoResubscribeIfPermissionGranted,
      registerOnServer: (sub) => subscribeMut.mutateAsync(sub),
      onSynced: async () => {
        await utils.push.myStatus.invalidate();
        setDismissed(true);
      },
    });
  }, [pushKey.data, permState, myStatus.data, subscribeMut, utils.push.myStatus]);

  if (dismissed) return null;
  if (!pushKey.data?.enabled || !pushKey.data.publicKey) return null;

  // حالة مستخدم آيفون داخل Safari العادي (وليس من الشاشة الرئيسية)
  if (isIosSafariBrowser()) {
    return (
      <div
        role="region"
        aria-label="إرشاد تثبيت التطبيق وتفعيل الإشعارات"
        className={cn(
          "relative flex items-start gap-3 rounded-lg border border-primary/20 bg-primary/5 p-3 text-start text-xs leading-relaxed text-foreground shadow-xs transition",
          className,
        )}
      >
        <div className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
          <Share2 className="size-4" aria-hidden />
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-semibold text-primary">تفعيل إشعارات التطبيق على آيفون</p>
          <p className="text-muted-foreground">
            لتلقي إشعارات النظام كالبرامج الأصلية: اضغط زر المشاركة أسفل المتصفح ثم اختر «إضافة إلى الشاشة الرئيسية» وافتح التطبيق منها.
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
          onClick={() => {
            setDismissedPeriod();
            setDismissed(true);
          }}
          aria-label="إغلاق التنبيه"
        >
          <X className="size-3.5" aria-hidden />
        </Button>
      </div>
    );
  }

  // حالة المتصفح لا يدعم Push أو تم حظره صراحةً
  if (!isPushSupported() || permState === "denied" || permState === "granted") {
    return null;
  }

  // حالة انتظار الإذن (default)
  async function handleEnablePush() {
    if (!pushKey.data?.publicKey) return;
    setBusy(true);
    try {
      const sub = await subscribeToPush(pushKey.data.publicKey);
      await subscribeMut.mutateAsync(sub);
      await utils.push.myStatus.invalidate();
      notify.ok("تم تفعيل إشعارات الهاتف بنجاح");
      setDismissed(true);
      setPermState("granted");
    } catch (err) {
      setPermState(getPermissionState());
      const msg = err instanceof Error ? err.message : "تعذّر الحصول على إذن الإشعارات";
      notify.err(msg);
    } finally {
      setBusy(false);
    }
  }

  function handleDismiss() {
    setDismissedPeriod();
    setDismissed(true);
  }

  return (
    <div
      role="region"
      aria-label="تفعيل إشعارات الهاتف"
      className={cn(
        "relative flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/30 bg-card px-3 py-1.5 shadow-2xs transition",
        className,
      )}
    >
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <div className="flex size-6 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
          <Bell className="size-3.5 animate-pulse" aria-hidden />
        </div>
        <div className="min-w-0 flex-1 flex items-center gap-2 text-xs">
          <span className="font-bold text-foreground shrink-0">تفعيل إشعارات الهاتف الفورية</span>
          {isStandalonePwa() && (
            <span className="inline-flex items-center gap-0.5 rounded-full bg-primary/10 px-1.5 py-0.2 text-[10px] text-primary shrink-0">
              <Smartphone className="size-2.5" aria-hidden />
              تطبيق مثبت
            </span>
          )}
          <span className="text-muted-foreground truncate hidden md:inline">
            — تلقّ تنبيهات أوامر الشغل والموافقات المستعجلة فوراً.
          </span>
        </div>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        <Button
          type="button"
          size="sm"
          onClick={handleEnablePush}
          disabled={busy}
          className="h-7 px-2.5 text-xs gap-1 font-semibold"
        >
          <Check className="size-3" aria-hidden />
          <span>{busy ? "جارٍ التفعيل…" : "تفعيل الآن"}</span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={handleDismiss}
          disabled={busy}
          className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
        >
          لاحقاً
        </Button>
      </div>
    </div>
  );
}
