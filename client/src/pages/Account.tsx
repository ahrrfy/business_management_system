import { PasswordInput } from "@/components/form/PasswordInput";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { Label } from "@/components/ui/label";
import { PASSWORD_POLICY_MSG, isStrongPassword } from "@shared/const";
import { ACTION_LABELS } from "@shared/actionLabels";
import { trpc } from "@/lib/trpc";
import { confirm as confirmDialog } from "@/lib/confirm";
import { fmtDateTime } from "@/lib/date";
import { qrCodeDataUrl } from "@/lib/printing/qr";
import { describeUserAgent } from "@/lib/userAgent";
import { REGEXP_ONLY_DIGITS } from "input-otp";
import { useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { AlertTriangle, Copy, FileText, Monitor, Bell, BellOff, ShieldCheck, ShieldOff, Volume2, VolumeX, KeyRound, Printer, RefreshCw, Trash2, ScanLine } from "lucide-react";
import { formatIqd } from "@/lib/money";
import { PageHeader } from "@/components/PageHeader";
import { MyPerformanceCard } from "@/components/account/MyPerformanceCard";
import { MyAdvanceSelfServiceCard } from "@/components/hr/MyAdvanceSelfServiceCard";
import { notify } from "@/lib/notify";
import { isPushSupported, getPermissionState, subscribeToPush, unsubscribeFromPushBrowser } from "@/lib/push";
import { ROLE_LABEL } from "@/lib/roles";
import { AUDIO_FEEDBACK_CHANGE_EVENT, isAudioFeedbackEnabled, playAudioFeedback, setAudioFeedbackEnabled } from "@/lib/audioFeedback";
import { printManagerBadge } from "@/lib/printing/managerBadge";
import type { RoleKey } from "@/lib/permissionsModel";

export default function Account() {
  const [location, navigate] = useLocation();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  // هل أُحيل المستخدم لهنا بسبب كلمة مرور مؤقتة تستوجب التغيير؟
  const mustChange = new URLSearchParams(location.split("?")[1] ?? "").get("mustChange") === "1"
    || !!(me.data as any)?.mustChangePassword;

  const [oldPassword, setOldPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  const change = trpc.auth.changePassword.useMutation({
    onSuccess: async () => {
      setDone("تمّ تغيير كلمة المرور بنجاح.");
      setOldPassword(""); setNewPassword(""); setConfirm("");
      await utils.auth.me.refetch();
      // بعد تغيير كلمة المرور المؤقتة نوجّه للوحة الرئيسية
      if (mustChange) navigate("/");
    },
    onError: (e) => setError(e.message),
  });

  const revoke = trpc.auth.revokeMySessions.useMutation({
    onSuccess: async () => { await utils.auth.me.invalidate(); navigate("/login"); },
  });

  const sessions = trpc.auth.mySessions.useQuery();
  const myPayslips = trpc.payroll.myPayslips.useQuery(undefined, { enabled: !!me.data });
  const revokeOne = trpc.auth.revokeSession.useMutation({
    onSuccess: async () => { await utils.auth.mySessions.invalidate(); },
  });

  // الاشتراك ذاتي لكل حساب؛ الخادم وحده يقرر الأحداث التي تخص هذا المستخدم.
  const pushKey = trpc.push.publicKey.useQuery(undefined, { enabled: !!me.data });
  const pushStatus = trpc.push.myStatus.useQuery(undefined, { enabled: !!me.data });
  const [soundEnabled, setSoundEnabled] = useState(() => isAudioFeedbackEnabled());
  const pushSubscribeMut = trpc.push.subscribe.useMutation({
    onSuccess: async () => { await utils.push.myStatus.invalidate(); notify.ok("تمّ تفعيل إشعارات النظام على هذا الجهاز"); },
    onError: (e) => notify.err(e.message || "تعذّر التفعيل"),
  });
  const pushUnsubMut = trpc.push.unsubscribe.useMutation({
    onSuccess: async () => { await utils.push.myStatus.invalidate(); notify.ok("تمّ إيقاف الإشعارات على هذا الجهاز"); },
    onError: (e) => notify.err(e.message || "تعذّر الإيقاف"),
  });
  const [pushBusy, setPushBusy] = useState(false);

  useEffect(() => {
    const syncSoundPreference = () => setSoundEnabled(isAudioFeedbackEnabled());
    window.addEventListener(AUDIO_FEEDBACK_CHANGE_EVENT, syncSoundPreference);
    window.addEventListener("storage", syncSoundPreference);
    return () => {
      window.removeEventListener(AUDIO_FEEDBACK_CHANGE_EVENT, syncSoundPreference);
      window.removeEventListener("storage", syncSoundPreference);
    };
  }, []);

  function toggleSoundFeedback() {
    if (soundEnabled) {
      // اسمع التأكيد قبل حفظ الكتم؛ بعدها تصمت الواجهة فوراً.
      playAudioFeedback("confirm");
      setAudioFeedbackEnabled(false);
      return;
    }
    setAudioFeedbackEnabled(true);
    playAudioFeedback("notification");
  }

  async function enablePush() {
    if (!pushKey.data?.enabled || !pushKey.data.publicKey) {
      notify.err("الإشعارات غير مُهيّأة على الخادم.");
      return;
    }
    setPushBusy(true);
    try {
      const sub = await subscribeToPush(pushKey.data.publicKey);
      await pushSubscribeMut.mutateAsync(sub);
    } catch (e) {
      notify.err(e instanceof Error ? e.message : "تعذّر التفعيل");
    } finally {
      setPushBusy(false);
    }
  }

  async function disablePush() {
    setPushBusy(true);
    try {
      const endpoint = await unsubscribeFromPushBrowser();
      if (endpoint) await pushUnsubMut.mutateAsync({ endpoint });
      else notify.ok("لا اشتراك نشط على هذا الجهاز");
    } catch (e) {
      notify.err(e instanceof Error ? e.message : "تعذّر الإيقاف");
    } finally {
      setPushBusy(false);
    }
  }

  function submit() {
    setError(""); setDone("");
    if (!oldPassword) return setError("أدخل كلمة المرور الحالية.");
    if (!isStrongPassword(newPassword)) return setError(PASSWORD_POLICY_MSG);
    if (newPassword !== confirm) return setError("تأكيد كلمة المرور لا يطابق.");
    if (newPassword === oldPassword) return setError("كلمة المرور الجديدة يجب أن تختلف عن الحالية.");
    change.mutate({ oldPassword, newPassword });
  }

  return (
    <div className="space-y-4">
      <PageHeader title="حسابي" />

      {mustChange && (
        <div className="rounded-lg border border-[var(--stock-low)] badge-stock-low p-4 text-sm flex gap-3 items-start">
          <AlertTriangle aria-hidden className="size-5 mt-0.5 shrink-0" />
          <div>
            <p className="font-semibold mb-1">كلمة المرور مؤقتة — يجب تغييرها الآن</p>
            <p className="text-xs opacity-80">أُنشئ حسابك بكلمة مرور مؤقتة. غيّرها أدناه قبل استخدام النظام.</p>
          </div>
        </div>
      )}

      <Card>
        <CardHeader><CardTitle className="text-base">بيانات الحساب</CardTitle></CardHeader>
        <CardContent className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
          <div><div className="text-muted-foreground text-xs">الاسم</div><div>{me.data?.name ?? "—"}</div></div>
          <div><div className="text-muted-foreground text-xs">البريد</div><div className="font-mono" dir="ltr">{me.data?.email ?? "—"}</div></div>
          <div>
            <div className="text-muted-foreground text-xs">الدور</div>
            {/* الدور المخصّص (مثل «كاشير طباعة») يُعرض بتسميته الحقيقية لا بفئته الأساس —
                كان يظهر «كاشير» فيبدو حصر نقطة البيع في قسمٍ واحد غير منطقي لصاحب الحساب. */}
            <div>
              {me.data
                ? ((me.data as any).isOwner ? "مالك النظام" : (me.data.customRoleLabel ?? ROLE_LABEL[me.data.role] ?? me.data.role))
                : "—"}
              {me.data && me.data.customRoleLabel ? (
                <span className="text-muted-foreground text-xs"> (الفئة: {ROLE_LABEL[me.data.role] ?? me.data.role})</span>
              ) : me.data && Object.keys((me.data.permissionsOverride as Record<string, string> | null) ?? {}).length > 0 ? (
                /* تخصيص فردي بلا دور مخصّص — نفس فجوة الصدق بطريق ثانٍ (مراجعة عدائية ٢٤/٧). */
                <span className="text-muted-foreground text-xs"> (صلاحيات مخصّصة)</span>
              ) : null}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* سلفي وطلب سلفة شهرية — خدمة ذاتية تظهر فقط للموظف المرتبط بسجل وظيفي نشط */}
      <MyAdvanceSelfServiceCard />

      {/* أدائي — ذاتي بحت (وحدة الأهداف والعمولات)؛ تختفي لمن لا موظف/خطة/هدف له. */}
      <MyPerformanceCard />

      {myPayslips.data && myPayslips.data.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <FileText className="size-4 text-primary" aria-hidden />
              قسائم راتبي
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {myPayslips.data.map((slip) => (
                <Link
                  key={slip.runId}
                  href={`/hr/payslip/${slip.runId}`}
                  className="flex items-center justify-between gap-2 rounded-lg border p-3 transition hover:border-primary/40 hover:bg-accent"
                >
                  <div>
                    <div className="font-semibold" dir="ltr">{slip.period}</div>
                    <div className="text-xs text-muted-foreground">
                      {slip.paidAt ? "مدفوع" : "معتمد"}
                    </div>
                  </div>
                  <div className="font-bold tabular-nums text-primary" dir="ltr">
                    {formatIqd(slip.net)}
                  </div>
                </Link>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            {soundEnabled ? <Volume2 className="size-4" aria-hidden /> : <VolumeX className="size-4" aria-hidden />}
            أصوات الواجهة
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center justify-between gap-3 text-sm">
          <div>
            <p>{soundEnabled ? "مفعّلة على هذا الجهاز" : "مكتومة على هذا الجهاز"}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              تشمل قراءة الباركود، نتائج العمليات، التحذيرات، التأكيدات، والنقرات التفاعلية الخفيفة.
            </p>
          </div>
          <Button type="button" size="sm" variant="outline" data-audio-feedback="none" onClick={toggleSoundFeedback}>
            {soundEnabled ? <VolumeX className="size-3.5" aria-hidden /> : <Volume2 className="size-3.5" aria-hidden />}
            {soundEnabled ? "كتم الأصوات" : "تشغيل الأصوات"}
          </Button>
        </CardContent>
      </Card>

      {/* إشعارات الدفع لكل حساب. البطاقة لا تختفي
          صامتةً كلياً حين VAPID غير مضبوطة أو المتصفّح لا يدعم Push — الآن تظهر بحالة معطَّلة
          مُفسِّرة كي يعرف المستخدم لماذا لا تصل الإشعارات خارج النظام. */}
      {pushKey.data && (!pushKey.data.enabled || !isPushSupported()) && (
        <Card>
          <CardHeader><CardTitle className="text-base flex items-center gap-2"><BellOff className="size-4" aria-hidden /> إشعارات النظام</CardTitle></CardHeader>
          <CardContent className="text-sm text-muted-foreground">
            {!pushKey.data.enabled
              ? "الإشعارات غير مفعَّلة على الخادم (مفاتيح VAPID غير مضبوطة في إعدادات التشغيل) — راجع مدير النظام لتفعيلها."
              : "متصفّحك الحالي لا يدعم إشعارات الدفع (Web Push) — جرّب متصفّحاً حديثاً أو ثبّت التطبيق على الشاشة الرئيسية."}
          </CardContent>
        </Card>
      )}
      {pushKey.data?.enabled && isPushSupported() && (
        <Card>
          <CardHeader><CardTitle className="text-base flex items-center gap-2"><Bell className="size-4" aria-hidden /> إشعارات النظام</CardTitle></CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p className="text-muted-foreground">
              تصلك خارج النظام إشعارات الحضور والانصراف والمهام والطلبات التي تخص حسابك. ويصل للمدير أيضاً ملخص برنامج اليوم والتنبيهات الإدارية الموجّهة إليه.
            </p>
            <div className="flex items-center gap-3 flex-wrap">
              <span className="text-xs text-muted-foreground">
                {pushStatus.data
                  ? pushStatus.data.activeCount > 0
                    ? `مفعّل على ${pushStatus.data.activeCount} جهاز/متصفّح`
                    : "غير مفعّل على هذا الحساب"
                  : "…"}
              </span>
              <span className="text-xs text-muted-foreground">
                {getPermissionState() === "granted" ? "إذن الإشعارات: مُمنوح" :
                 getPermissionState() === "denied" ? "إذن الإشعارات: مرفوض (فعّله من إعدادات المتصفّح)" :
                 "إذن الإشعارات: لم يُطلَب بعد"}
              </span>
            </div>
            <div className="flex gap-2 flex-wrap">
              <Button size="sm" onClick={enablePush} disabled={pushBusy || getPermissionState() === "denied"} className="gap-1">
                <Bell className="size-3.5" aria-hidden />
                {pushBusy ? "جارٍ…" : "تفعيل على هذا الجهاز"}
              </Button>
              <Button size="sm" variant="outline" onClick={disablePush} disabled={pushBusy} className="gap-1">
                <BellOff className="size-3.5" aria-hidden />
                إيقاف على هذا الجهاز
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <div className="grid gap-4 items-start lg:grid-cols-2">
        <Card>
          <CardHeader><CardTitle className="text-base">تغيير كلمة المرور</CardTitle></CardHeader>
          <CardContent>
            {/* form حقيقي + autocomplete ⇒ مدير كلمات المرور في المتصفح يعرض تحديث الكلمة المحفوظة */}
            <form
              className="space-y-3"
              onSubmit={(e) => { e.preventDefault(); submit(); }}
            >
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="old">كلمة المرور الحالية</Label>
                  <PasswordInput id="old" name="current-password" autoComplete="current-password" value={oldPassword} onChange={setOldPassword} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="new">كلمة المرور الجديدة</Label>
                  <PasswordInput id="new" name="new-password" autoComplete="new-password" value={newPassword} onChange={setNewPassword} />
                </div>
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor="confirm">تأكيد كلمة المرور</Label>
                  <PasswordInput id="confirm" name="confirm-password" autoComplete="new-password" value={confirm} onChange={setConfirm} />
                </div>
              </div>
              <p className="text-xs text-muted-foreground">{PASSWORD_POLICY_MSG}</p>

              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
              {done && <p className="text-sm text-money-positive">{done}</p>}

              <Button type="submit" disabled={change.isPending}>
                {change.isPending ? "جارٍ التغيير…" : "تغيير كلمة المرور"}
              </Button>
            </form>
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className="text-base">الأمان</CardTitle></CardHeader>
          <CardContent className="space-y-2">
            <p className="text-xs text-muted-foreground">
              إنهاء كل الجلسات النشطة على جميع الأجهزة. ستحتاج لتسجيل الدخول من جديد.
            </p>
            <Button variant="outline" onClick={async () => { if (!(await confirmDialog({ variant: "danger", title: "إنهاء كل الجلسات", description: "سيُسجَّل خروجك من كل الأجهزة فوراً وتحتاج للدخول من جديد. اكتب «إنهاء» للتأكيد.", confirmText: "إنهاء الجلسات", requireText: "إنهاء" }))) return; revoke.mutate(); }} disabled={revoke.isPending}>
              {revoke.isPending ? "…" : "تسجيل الخروج من كل الأجهزة"}
            </Button>
          </CardContent>
        </Card>
      </div>

      <TwoFactorCard />

      <ManagerBadgeAndPinCard />

      <Card>
        <CardHeader><CardTitle className="text-base">الجلسات النشطة</CardTitle></CardHeader>
        <CardContent className="space-y-2">
          <p className="text-xs text-muted-foreground">
            الأجهزة المسجَّل دخولها حالياً بحسابك. جلسات ما قبل آخر تسجيل خروج جماعي لا تظهر هنا.
          </p>
          {sessions.isLoading && <p className="text-sm text-muted-foreground">{ACTION_LABELS.loading}</p>}
          {!sessions.isLoading && (sessions.data?.length ?? 0) === 0 && (
            <p className="text-sm text-muted-foreground">لا جلسات مسجَّلة (ربما دخلتَ قبل تفعيل هذه الميزة).</p>
          )}
          <div className="space-y-2">
            {sessions.data?.map((s) => (
              <div key={s.id} className="flex items-center justify-between gap-3 rounded-lg border p-3 text-sm">
                <div className="flex items-start gap-3 min-w-0">
                  <Monitor aria-hidden className="size-4 mt-0.5 shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <div className="font-medium flex items-center gap-2">
                      {describeUserAgent(s.userAgent)}
                      {s.isCurrent && (
                        <span className="text-xs rounded-full bg-money-positive/15 text-money-positive px-2 py-0.5">هذا الجهاز</span>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground" dir="ltr">
                      {s.ipAddress ?? "—"} · آخر نشاط: {fmtDateTime(s.lastSeenAt)} · دخول: {fmtDateTime(s.createdAt)}
                    </div>
                  </div>
                </div>
                {!s.isCurrent && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="shrink-0"
                    disabled={revokeOne.isPending}
                    onClick={async () => {
                      if (!(await confirmDialog({
                        variant: "danger",
                        title: "إنهاء هذه الجلسة",
                        description: "سيُسجَّل خروج هذا الجهاز فوراً. هل تتابع؟",
                        confirmText: "إنهاء الجلسة",
                      }))) return;
                      revokeOne.mutate({ sessionId: s.id });
                    }}
                  >
                    إنهاء
                  </Button>
                )}
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

/**
 * بطاقة «المصادقة الثنائية» — تفعيل اختياري عبر Google Authenticator وأشباهه.
 * ثلاث خطوات: كلمة المرور ← مسح QR + تأكيد برمز ← حفظ رموز الاسترداد (تُعرَض مرّة واحدة).
 * الإدارة بعد التفعيل: إعادة توليد الرموز (برمز) / تعطيل (كلمة مرور + رمز).
 */
function TwoFactorCard() {
  const utils = trpc.useUtils();
  const status = trpc.auth.twoFactorStatus.useQuery();

  type Step = "idle" | "password" | "qr" | "codes" | "disable" | "regen";
  const [step, setStep] = useState<Step>("idle");
  const [password, setPassword] = useState("");
  const [otp, setOtp] = useState("");
  const [secret, setSecret] = useState("");
  const [otpauthUri, setOtpauthUri] = useState("");
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [disableRecovery, setDisableRecovery] = useState("");
  const [useDisableRecovery, setUseDisableRecovery] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (otpauthUri) {
      qrCodeDataUrl(otpauthUri, { size: 220, margin: 1 })
        .then((url) => { if (!cancelled) setQrDataUrl(url); })
        .catch(() => { if (!cancelled) setQrDataUrl(""); });
    } else {
      setQrDataUrl("");
    }
    return () => { cancelled = true; };
  }, [otpauthUri]);

  function resetFlow() {
    setStep("idle");
    setPassword("");
    setOtp("");
    setSecret("");
    setOtpauthUri("");
    setRecoveryCodes([]);
    setDisableRecovery("");
    setUseDisableRecovery(false);
  }

  const setupStart = trpc.auth.twoFactorSetupStart.useMutation({
    onSuccess: (d) => {
      setSecret(d.secretB32);
      setOtpauthUri(d.otpauthUri);
      setPassword("");
      setOtp("");
      setStep("qr");
    },
    onError: (e) => notify.err(e.message),
  });
  const setupConfirm = trpc.auth.twoFactorSetupConfirm.useMutation({
    onSuccess: async (d) => {
      setRecoveryCodes(d.recoveryCodes);
      setStep("codes");
      await utils.auth.twoFactorStatus.invalidate();
      notify.ok("فُعِّلت المصادقة الثنائية — احفظ رموز الاسترداد الآن");
    },
    onError: (e) => { setOtp(""); notify.err(e.message); },
  });
  const disableMut = trpc.auth.twoFactorDisable.useMutation({
    onSuccess: async () => {
      resetFlow();
      await utils.auth.twoFactorStatus.invalidate();
      notify.ok("عُطِّلت المصادقة الثنائية");
    },
    onError: (e) => { setOtp(""); notify.err(e.message); },
  });
  const regenMut = trpc.auth.twoFactorRegenerateCodes.useMutation({
    onSuccess: async (d) => {
      setRecoveryCodes(d.recoveryCodes);
      setOtp("");
      setStep("codes");
      await utils.auth.twoFactorStatus.invalidate();
      notify.ok("وُلِّدت رموز استرداد جديدة — القديمة لم تعد صالحة");
    },
    onError: (e) => { setOtp(""); notify.err(e.message); },
  });

  async function copyText(text: string, okMsg: string) {
    try {
      await navigator.clipboard.writeText(text);
      notify.ok(okMsg);
    } catch {
      notify.err("تعذّر النسخ — انسخ يدوياً");
    }
  }

  const enabled = status.data?.enabled ?? false;
  const cryptoReady = status.data?.cryptoReady ?? false;
  const busy = setupStart.isPending || setupConfirm.isPending || disableMut.isPending || regenMut.isPending;

  const otpSlots = (onComplete: (v: string) => void) => (
    <div dir="ltr" className="flex justify-center">
      <InputOTP
        maxLength={6}
        pattern={REGEXP_ONLY_DIGITS}
        inputMode="numeric"
        value={otp}
        onChange={setOtp}
        onComplete={onComplete}
        disabled={busy}
      >
        <InputOTPGroup>
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <InputOTPSlot key={i} index={i} className="h-10 w-9" />
          ))}
        </InputOTPGroup>
      </InputOTP>
    </div>
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <ShieldCheck className="size-4" aria-hidden /> المصادقة الثنائية (2FA)
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {status.isLoading ? (
          <p className="text-muted-foreground">{ACTION_LABELS.loading}</p>
        ) : enabled ? (
          <>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs rounded-full bg-money-positive/15 text-money-positive px-2 py-0.5">مفعّلة</span>
              {status.data?.enabledAt && (
                <span className="text-xs text-muted-foreground">منذ {fmtDateTime(status.data.enabledAt)}</span>
              )}
              <span className="text-xs text-muted-foreground">
                رموز الاسترداد المتبقية: {status.data?.recoveryCodesRemaining ?? 0}
              </span>
            </div>
            {(status.data?.recoveryCodesRemaining ?? 0) <= 3 && step !== "codes" && (
              <p className="text-xs text-[var(--stock-low)]">
                رموز الاسترداد المتبقية قليلة — أعد توليدها واحفظها في مكان آمن.
              </p>
            )}
            {step === "idle" && (
              <div className="flex gap-2 flex-wrap">
                <Button size="sm" variant="outline" onClick={() => { setOtp(""); setPassword(""); setStep("regen"); }}>
                  إعادة توليد رموز الاسترداد
                </Button>
                <Button size="sm" variant="outline" className="text-destructive" onClick={() => { setPassword(""); setOtp(""); setDisableRecovery(""); setUseDisableRecovery(false); setStep("disable"); }}>
                  <ShieldOff className="size-3.5" aria-hidden /> تعطيل
                </Button>
              </div>
            )}
            {step === "regen" && (
              <div className="space-y-3 rounded-lg border p-3">
                <p className="text-xs text-muted-foreground">أدخل كلمة المرور والرمز الحالي من تطبيق المصادقة لتوليد 10 رموز استرداد جديدة (تُبطل القديمة كلها).</p>
                <div className="space-y-1.5">
                  <Label htmlFor="regen-pw">كلمة المرور</Label>
                  <PasswordInput id="regen-pw" autoComplete="current-password" value={password} onChange={setPassword} />
                </div>
                {otpSlots((v) => regenMut.mutate({ password, code: v }))}
                <div className="flex gap-2">
                  <Button size="sm" disabled={busy || !password || otp.length !== 6} onClick={() => regenMut.mutate({ password, code: otp })}>
                    {regenMut.isPending ? "جارٍ…" : "توليد"}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={resetFlow}>إلغاء</Button>
                </div>
              </div>
            )}
            {step === "disable" && (
              <div className="space-y-3 rounded-lg border border-destructive/40 p-3">
                <p className="text-xs text-muted-foreground">
                  لتعطيل المصادقة الثنائية أدخل كلمة مرورك + {useDisableRecovery ? "رمز استرداد" : "الرمز من التطبيق"}.
                </p>
                <div className="space-y-1 max-w-xs">
                  <Label htmlFor="disable-pw">كلمة المرور</Label>
                  <PasswordInput id="disable-pw" autoComplete="current-password" value={password} onChange={setPassword} />
                </div>
                {useDisableRecovery ? (
                  <div className="space-y-1 max-w-xs">
                    <Label htmlFor="disable-rc">رمز الاسترداد</Label>
                    <Input id="disable-rc" dir="ltr" placeholder="XXXXX-XXXXX" value={disableRecovery} onChange={(e) => setDisableRecovery(e.target.value)} />
                  </div>
                ) : (
                  otpSlots(() => undefined)
                )}
                <button type="button" className="text-xs text-primary hover:underline" onClick={() => setUseDisableRecovery((v) => !v)}>
                  {useDisableRecovery ? "استخدم رمز التطبيق" : "فقدت هاتفك؟ استخدم رمز استرداد"}
                </button>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={busy || !password || (useDisableRecovery ? !disableRecovery.trim() : otp.length !== 6)}
                    onClick={() =>
                      disableMut.mutate(
                        useDisableRecovery
                          ? { password, recoveryCode: disableRecovery.trim() }
                          : { password, code: otp }
                      )
                    }
                  >
                    {disableMut.isPending ? "جارٍ…" : "تعطيل المصادقة الثنائية"}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={resetFlow}>إلغاء</Button>
                </div>
              </div>
            )}
          </>
        ) : (
          <>
            <p className="text-muted-foreground">
              حماية إضافية لحسابك: عند الدخول يُطلب — إضافةً لكلمة المرور — رمزٌ متغيّر من تطبيق
              مصادقة على هاتفك (Google Authenticator أو ما يشبهه). التفعيل اختياري.
            </p>
            {!cryptoReady && (
              <p className="text-xs text-[var(--stock-low)]">
                غير متاحة حالياً: يتطلّب التفعيل ضبط مفتاح التشفير على الخادم — راجع مدير النظام.
              </p>
            )}
            {step === "idle" && (
              <Button size="sm" disabled={!cryptoReady} onClick={() => { setPassword(""); setStep("password"); }}>
                <ShieldCheck className="size-3.5" aria-hidden /> تفعيل المصادقة الثنائية
              </Button>
            )}
            {step === "password" && (
              <form
                className="space-y-3 rounded-lg border p-3 max-w-sm"
                onSubmit={(e) => { e.preventDefault(); if (password) setupStart.mutate({ password }); }}
              >
                <div className="space-y-1">
                  <Label htmlFor="tfa-pw">أكّد كلمة مرورك للمتابعة</Label>
                  <PasswordInput id="tfa-pw" autoComplete="current-password" value={password} onChange={setPassword} />
                </div>
                <div className="flex gap-2">
                  <Button size="sm" type="submit" disabled={busy || !password}>
                    {setupStart.isPending ? "جارٍ…" : "متابعة"}
                  </Button>
                  <Button size="sm" variant="ghost" type="button" onClick={resetFlow}>إلغاء</Button>
                </div>
              </form>
            )}
            {step === "qr" && (
              <div className="space-y-3 rounded-lg border p-3">
                <p className="text-xs text-muted-foreground">
                  1) افتح تطبيق المصادقة على هاتفك واختر «إضافة حساب» ثم امسح هذا الرمز:
                </p>
                <div className="flex justify-center">
                  {qrDataUrl ? (
                    <img src={qrDataUrl} alt="رمز QR لإعداد المصادقة الثنائية" width={220} height={220} className="rounded-md border bg-white p-2" />
                  ) : (
                    <div className="h-[220px] w-[220px] animate-pulse rounded-md bg-muted" />
                  )}
                </div>
                <div className="flex items-center justify-center gap-2 text-xs">
                  <span className="text-muted-foreground">أو أدخل السرّ يدوياً:</span>
                  <code dir="ltr" className="rounded bg-muted px-2 py-0.5 font-mono select-all">{secret}</code>
                  <Button size="sm" variant="ghost" className="h-6 px-2" onClick={() => copyText(secret, "نُسخ السرّ")}>
                    <Copy className="size-3" aria-hidden />
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">2) أدخل الرمز الظاهر في التطبيق لتأكيد الربط:</p>
                {otpSlots((v) => setupConfirm.mutate({ code: v }))}
                <div className="flex gap-2">
                  <Button size="sm" disabled={busy || otp.length !== 6} onClick={() => setupConfirm.mutate({ code: otp })}>
                    {setupConfirm.isPending ? "جارٍ…" : "تأكيد التفعيل"}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={resetFlow}>إلغاء</Button>
                </div>
              </div>
            )}
          </>
        )}

        {step === "codes" && recoveryCodes.length > 0 && (
          <div className="space-y-3 rounded-lg border border-[var(--stock-low)] p-3">
            <p className="text-xs font-semibold">
              رموز الاسترداد — تُعرض مرّة واحدة فقط. احفظها في مكان آمن (كل رمز يُستخدم مرّة واحدة
              للدخول عند فقدان الهاتف، بلا رسائل نصية).
            </p>
            <div dir="ltr" className="grid grid-cols-2 gap-1 font-mono text-sm sm:grid-cols-5">
              {recoveryCodes.map((c) => (
                <code key={c} className="rounded bg-muted px-2 py-1 text-center select-all">{c}</code>
              ))}
            </div>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => copyText(recoveryCodes.join("\n"), "نُسخت الرموز")}>
                <Copy className="size-3.5" aria-hidden /> نسخ الكل
              </Button>
              <Button size="sm" onClick={resetFlow}>تم — حفظتها</Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ManagerBadgeAndPinCard() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const [pin, setPin] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [badgePassword, setBadgePassword] = useState("");
  const [issuedBarcode, setIssuedBarcode] = useState<string | null>(null);

  const changePinMut = trpc.users.changeMyPin.useMutation({
    onSuccess: async () => {
      await utils.auth.me.invalidate();
      setPin("");
      setCurrentPassword("");
      notify.ok("تم حفظ رمز PIN بنجاح");
    },
    onError: (err) => notify.err(err.message || "فشل تعيين رمز PIN"),
  });

  const genBadgeMut = trpc.users.generateMyBadgeBarcode.useMutation({
    onSuccess: async (res) => {
      setIssuedBarcode(res.barcode);
      setBadgePassword("");
      await utils.auth.me.invalidate();
      notify.ok("تم إصدار شارة الباركود بنجاح — اطبعها الآن إذ لا يعرض الرمز فيما بعد");
    },
    onError: (err) => notify.err(err.message || "فشل إصدار شارة الباركود"),
  });

  const clearBadgeMut = trpc.users.clearMyBadgeBarcode.useMutation({
    onSuccess: async () => {
      setIssuedBarcode(null);
      setBadgePassword("");
      await utils.auth.me.invalidate();
      notify.ok("تم إلغاء شارة الباركود بنجاح");
    },
    onError: (err) => notify.err(err.message || "فشل إلغاء شارة الباركود"),
  });

  const u = me.data;
  if (!u) return null;
  const hasBadge = Boolean((u as any).hasBadgeBarcode || issuedBarcode);
  const isManagerOrAdmin = u.role === "admin" || u.role === "manager" || (u as any).isOwner || (u as any).hasPin || hasBadge;
  if (!isManagerOrAdmin) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <ScanLine className="size-4" aria-hidden />
          اعتماد المدير وشارة الباركود (نقطة البيع والاستقبال)
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2.5">
        <p className="text-xs text-muted-foreground">
          تُتيح لك اعتماد سقف الائتمان، وردّ العربون، وردّ أمانة التوصيل، والتسليم على الحساب بمسح الباركود المباشر أو إدخال رمز PIN السريع دون الحاجة لكتابة كلمة المرور الكاملة في كل عملية.
        </p>

        {/* قسم رمز PIN */}
        <div className="space-y-3 rounded-lg border p-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold flex items-center gap-2">
              <KeyRound className="size-4 text-primary" aria-hidden />
              رمز PIN السريع (4-8 أرقام)
            </span>
            {(u as any).hasPin ? (
              <span className="text-xs font-medium text-money-positive bg-money-positive/10 px-2 py-0.5 rounded flex items-center gap-1">
                <ShieldCheck className="size-3.5" aria-hidden />
                مفعّل
              </span>
            ) : (
              <span className="text-xs text-muted-foreground bg-muted px-2 py-0.5 rounded">
                غير معيّن
              </span>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2 max-w-xl">
            <div className="space-y-1">
              <Label htmlFor="my-pin-input">رمز PIN الجديد</Label>
              <Input
                id="my-pin-input"
                type="password"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={8}
                dir="ltr"
                placeholder="4-8 أرقام عددية"
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
                className="text-sm"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="my-pin-pwd">كلمة المرور الحالية (مطلوبة للتأكيد)</Label>
              <PasswordInput
                id="my-pin-pwd"
                autoComplete="current-password"
                placeholder="كلمة المرور الحالية"
                value={currentPassword}
                onChange={setCurrentPassword}
              />
            </div>
          </div>
          <div>
            <Button
              type="button"
              size="sm"
              disabled={pin.length < 4 || !currentPassword.trim() || changePinMut.isPending}
              onClick={() => changePinMut.mutate({ pin, currentPassword })}
            >
              {changePinMut.isPending ? ACTION_LABELS.saving : (u as any).hasPin ? "تحديث رمز PIN" : "تعيين رمز PIN"}
            </Button>
          </div>
        </div>

        {/* قسم شارة الباركود */}
        <div className="space-y-3 rounded-lg border p-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold flex items-center gap-2">
              <ScanLine className="size-4 text-primary" aria-hidden />
              شارة الاعتماد الممسوحة (باركود مباشر)
            </span>
            {issuedBarcode ? (
              <span className="text-xs font-mono font-bold text-primary bg-primary/10 px-2 py-0.5 rounded" dir="ltr">
                {issuedBarcode}
              </span>
            ) : hasBadge ? (
              <span className="text-xs font-medium text-money-positive bg-money-positive/10 px-2 py-0.5 rounded flex items-center gap-1">
                <ShieldCheck className="size-3.5" aria-hidden />
                صادرة ومحمية بتشفير أحادي الاتجاه
              </span>
            ) : (
              <span className="text-xs text-muted-foreground bg-muted px-2 py-0.5 rounded">
                لا توجد شارة صادرة
              </span>
            )}
          </div>

          <div className="space-y-1.5 max-w-sm">
            <Label htmlFor="badge-current-pw">كلمة المرور الحالية لتأكيد الشارة</Label>
            <PasswordInput
              id="badge-current-pw"
              value={badgePassword}
              onChange={setBadgePassword}
              placeholder="أدخل كلمة المرور الحالية"
              autoComplete="current-password"
            />
          </div>

          {hasBadge ? (
            <div className="space-y-2">
              {!issuedBarcode && (
                <p className="text-xs text-muted-foreground">
                  لأسباب أمنية لا يُخزَّن نص الشارة قابلاً للقراءة بعد إصدارها. لإعادة الطباعة اضغط «تجديد الباركود» ثم اطبع الشارة الجديدة فوراً.
                </p>
              )}
              <div className="flex gap-2 flex-wrap items-center">
                {issuedBarcode && (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        printManagerBadge({
                          userName: u.name ?? "",
                          userRole: ROLE_LABEL[u.role as RoleKey] ?? u.role ?? "مدير",
                          userIdentifier: (u as any).username ?? u.email ?? "",
                          badgeBarcode: issuedBarcode,
                        }, "card");
                      }}
                    >
                      <Printer className="size-3.5 ml-1" aria-hidden />
                      طباعة شارة (بطاقة هوية)
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        printManagerBadge({
                          userName: u.name ?? "",
                          userRole: ROLE_LABEL[u.role as RoleKey] ?? u.role ?? "مدير",
                          userIdentifier: (u as any).username ?? u.email ?? "",
                          badgeBarcode: issuedBarcode,
                        }, "thermal");
                      }}
                    >
                      <Printer className="size-3.5 ml-1" aria-hidden />
                      طباعة شارة (طابعة إيصالات 80مم)
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        printManagerBadge({
                          userName: u.name ?? "",
                          userRole: ROLE_LABEL[u.role as RoleKey] ?? u.role ?? "مدير",
                          userIdentifier: (u as any).username ?? u.email ?? "",
                          badgeBarcode: issuedBarcode,
                        }, "thermal-58");
                      }}
                    >
                      <Printer className="size-3.5 ml-1" aria-hidden />
                      طباعة شارة (طابعة إيصالات 58مم)
                    </Button>
                  </>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={genBadgeMut.isPending || !badgePassword.trim()}
                  onClick={async () => {
                    const ok = await confirmDialog({
                      title: "تجديد شارة الباركود",
                      description: "سيؤدي هذا إلى توليد باركود جديد وإبطال الباركود المطبوع الآن. هل تريد المتابعة؟",
                      confirmText: "تجديد الباركود",
                    });
                    if (ok) genBadgeMut.mutate({ currentPassword: badgePassword });
                  }}
                >
                  <RefreshCw className="size-3.5 ml-1" aria-hidden />
                  {genBadgeMut.isPending ? ACTION_LABELS.refreshing : "تجديد الباركود"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="text-destructive hover:text-destructive"
                  disabled={clearBadgeMut.isPending || !badgePassword.trim()}
                  onClick={async () => {
                    const ok = await confirmDialog({
                      title: "إلغاء شارة الباركود",
                      description: "هل أنت متأكد من إلغاء شارة الباركود؟ لن تتمكن من الاعتماد بالمسح المباشر.",
                      confirmText: "إلغاء الشارة",
                      variant: "danger",
                    });
                    if (ok) clearBadgeMut.mutate({ currentPassword: badgePassword });
                  }}
                >
                  <Trash2 className="size-3.5 ml-1" aria-hidden />
                  {clearBadgeMut.isPending ? ACTION_LABELS.cancelling : "إلغاء الشارة"}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-3">
              <Button
                type="button"
                size="sm"
                disabled={genBadgeMut.isPending || !badgePassword.trim()}
                onClick={() => genBadgeMut.mutate({ currentPassword: badgePassword })}
              >
                <ScanLine className="size-3.5 ml-1" aria-hidden />
                {genBadgeMut.isPending ? ACTION_LABELS.processing : "إصدار شارة باركود جديدة"}
              </Button>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
