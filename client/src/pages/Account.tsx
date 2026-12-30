import { PasswordInput } from "@/components/form/PasswordInput";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { Label } from "@/components/ui/label";
import { PASSWORD_POLICY_MSG, TWO_FACTOR_REQUIRED_ROLES, isStrongPassword } from "@shared/const";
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

/** إخفاء عناوين البريد الداخلية الوهمية المنتهية بـ `.local` من العرض الظاهر فقط دون المساس بالقيمة المحفوظة. */
export function formatAccountEmail(email: string | null | undefined): { label: string; isInternalOrMissing: boolean } {
  const trimmed = email?.trim() ?? "";
  if (!trimmed || trimmed.toLowerCase().endsWith(".local")) {
    return { label: "غير مضاف", isInternalOrMissing: true };
  }
  return { label: trimmed, isInternalOrMissing: false };
}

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
      notify.err("تنبيهات المتصفح غير مفعّلة في هذه البيئة حالياً");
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

  const emailDisplay = formatAccountEmail(me.data?.email);

  return (
    <div className="space-y-3">
      <PageHeader title="حسابي" />

      {mustChange && (
        <div className="rounded-lg border border-[var(--stock-low)] badge-stock-low px-3.5 py-2.5 text-sm flex gap-2.5 items-start">
          <AlertTriangle aria-hidden className="size-4 mt-0.5 shrink-0" />
          <div>
            <p className="font-semibold">كلمة المرور مؤقتة — يجب تغييرها الآن</p>
            <p className="text-xs opacity-80">أُنشئ حسابك بكلمة مرور مؤقتة. غيّرها أدناه للمتابعة.</p>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-2 items-start gap-4">
        {/* العمود الأيمن: بيانات الحساب، تفضيلات الجهاز، الجلسات النشطة، والخدمة الذاتية */}
        <div className="space-y-3">
          <Card className="py-3 gap-2">
            <CardHeader className="px-4 py-0">
              <CardTitle className="text-sm font-semibold">بيانات الحساب</CardTitle>
            </CardHeader>
            <CardContent className="px-4 py-0 grid grid-cols-1 gap-2.5 text-sm sm:grid-cols-3">
              <div className="rounded-md bg-muted/35 px-3 py-2">
                <div className="text-muted-foreground text-xs">الاسم</div>
                <div className="font-medium truncate">{me.data?.name ?? "—"}</div>
              </div>
              <div className="rounded-md bg-muted/35 px-3 py-2">
                <div className="text-muted-foreground text-xs">
                  {emailDisplay.isInternalOrMissing && (me.data as { username?: string | null } | undefined)?.username
                    ? "اسم المستخدم"
                    : "البريد"}
                </div>
                {emailDisplay.isInternalOrMissing ? (
                  (me.data as { username?: string | null } | undefined)?.username ? (
                    <div className="font-mono text-xs truncate" dir="ltr">
                      {(me.data as { username?: string | null }).username}
                    </div>
                  ) : (
                    <div className="text-muted-foreground">{emailDisplay.label}</div>
                  )
                ) : (
                  <div className="font-mono text-xs truncate" dir="ltr">{emailDisplay.label}</div>
                )}
              </div>
              <div className="rounded-md bg-muted/35 px-3 py-2">
                <div className="text-muted-foreground text-xs">الدور</div>
                <div className="font-medium truncate">
                  {me.data
                    ? (me.data.isOwner ? "مالك النظام" : (me.data.customRoleLabel ?? ROLE_LABEL[me.data.role] ?? me.data.role))
                    : "—"}
                  {me.data && me.data.customRoleLabel ? (
                    <span className="text-muted-foreground text-xs font-normal"> ({ROLE_LABEL[me.data.role] ?? me.data.role})</span>
                  ) : me.data && Object.keys((me.data.permissionsOverride as Record<string, string> | null) ?? {}).length > 0 ? (
                    <span className="text-muted-foreground text-xs font-normal"> (مخصّصة)</span>
                  ) : null}
                </div>
              </div>
            </CardContent>
          </Card>

          {/* تفضيلات الصوت وتنبيهات المتصفح بنمط مجموعات إعدادات النظام */}
          <Card className="py-3 gap-0">
            <CardHeader className="px-4 pb-2 pt-0">
              <CardTitle className="text-sm font-semibold">التنبيهات وأصوات الواجهة</CardTitle>
            </CardHeader>
            <CardContent className="px-4 py-0 divide-y divide-border/60 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2.5 pb-2.5">
                <div className="min-w-0 flex-1">
                  <div className="font-medium flex items-center gap-1.5">
                    {soundEnabled ? <Volume2 className="size-4 text-primary" aria-hidden /> : <VolumeX className="size-4 text-muted-foreground" aria-hidden />}
                    <span>أصوات الواجهة ({soundEnabled ? "مفعّلة" : "مكتومة"})</span>
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    أصوات قراءة الباركود والتأكيدات والتحذيرات على هذا الجهاز.
                  </p>
                </div>
                <Button type="button" size="sm" variant="outline" data-audio-feedback="none" onClick={toggleSoundFeedback}>
                  {soundEnabled ? <VolumeX className="size-3.5" aria-hidden /> : <Volume2 className="size-3.5" aria-hidden />}
                  {soundEnabled ? "كتم الأصوات" : "تشغيل الأصوات"}
                </Button>
              </div>

              {pushKey.data && (!pushKey.data.enabled || !isPushSupported()) && (
                <div className="pt-2.5 flex items-start gap-2">
                  <BellOff className="size-4 mt-0.5 shrink-0 text-muted-foreground" aria-hidden />
                  <div>
                    <div className="font-medium">إشعارات النظام</div>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {!pushKey.data.enabled
                        ? "تنبيهات المتصفح غير مفعّلة في هذه البيئة حالياً"
                        : "متصفّحك الحالي لا يدعم تنبيهات المتصفح — جرّب متصفّحاً حديثاً أو ثبّت التطبيق على الشاشة الرئيسية."}
                    </p>
                  </div>
                </div>
              )}

              {pushKey.data?.enabled && isPushSupported() && (
                <div className="pt-2.5 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-medium flex items-center gap-1.5">
                      <Bell className="size-4 text-primary" aria-hidden />
                      <span>إشعارات النظام</span>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap text-xs text-muted-foreground">
                      <span>
                        {pushStatus.data
                          ? pushStatus.data.activeCount > 0
                            ? `مفعّل (${pushStatus.data.activeCount} جهاز)`
                            : "غير مفعّل"
                          : "…"}
                      </span>
                      <span>·</span>
                      <span>
                        {getPermissionState() === "granted" ? "الإذن: ممنوح" :
                         getPermissionState() === "denied" ? "الإذن: مرفوض من المتصفح" :
                         "الإذن: غير مطلوب بعد"}
                      </span>
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    تنبيهات الحضور والمهام والطلبات الخاصة بحسابك خارج المتصفح.
                  </p>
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
                </div>
              )}
            </CardContent>
          </Card>

          <Card className="py-3 gap-2">
            <CardHeader className="px-4 py-0 flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
              <div>
                <CardTitle className="text-sm font-semibold">الجلسات النشطة والأمان</CardTitle>
                <p className="text-xs text-muted-foreground mt-0.5">
                  الأجهزة المسجَّل دخولها حالياً بحسابك.
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  if (!(await confirmDialog({
                    variant: "danger",
                    title: "إنهاء كل الجلسات",
                    description: "سيُسجَّل خروجك من كل الأجهزة فوراً وتحتاج للدخول من جديد. اكتب «إنهاء» للتأكيد.",
                    confirmText: "إنهاء الجلسات",
                    requireText: "إنهاء",
                  }))) return;
                  revoke.mutate();
                }}
                disabled={revoke.isPending}
              >
                {revoke.isPending ? "…" : "تسجيل الخروج من كل الأجهزة"}
              </Button>
            </CardHeader>
            <CardContent className="px-4 py-0 space-y-1.5">
              {sessions.isLoading && <p className="text-xs text-muted-foreground">{ACTION_LABELS.loading}</p>}
              {!sessions.isLoading && (sessions.data?.length ?? 0) === 0 && (
                <p className="text-xs text-muted-foreground">لا جلسات مسجَّلة حالياً.</p>
              )}
              <div className="space-y-1.5 max-h-60 overflow-y-auto">
                {sessions.data?.map((s) => (
                  <div key={s.id} className="flex items-center justify-between gap-2.5 rounded-md border px-2.5 py-2 text-xs">
                    <div className="flex items-start gap-2 min-w-0">
                      <Monitor aria-hidden className="size-3.5 mt-0.5 shrink-0 text-muted-foreground" />
                      <div className="min-w-0">
                        <div className="font-medium flex items-center gap-1.5 flex-wrap">
                          <span className="truncate">{describeUserAgent(s.userAgent)}</span>
                          {s.isCurrent && (
                            <span className="text-xs rounded-full bg-money-positive/15 text-money-positive px-2 py-0.5">هذا الجهاز</span>
                          )}
                        </div>
                        <div className="text-xs text-muted-foreground truncate tabular-nums" dir="ltr">
                          {s.ipAddress ?? "—"} · دخول: {fmtDateTime(s.createdAt)} · آخر نشاط: {fmtDateTime(s.lastSeenAt)}
                        </div>
                      </div>
                    </div>
                    {!s.isCurrent && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 px-2 text-xs shrink-0"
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

          {myPayslips.data && myPayslips.data.length > 0 && (
            <Card className="py-3 gap-2">
              <CardHeader className="px-4 py-0">
                <CardTitle className="text-sm font-semibold flex items-center gap-1.5">
                  <FileText className="size-4 text-primary" aria-hidden />
                  قسائم راتبي
                </CardTitle>
              </CardHeader>
              <CardContent className="px-4 py-0 text-sm">
                <div className="grid gap-2 sm:grid-cols-2">
                  {myPayslips.data.map((slip) => (
                    <Link
                      key={slip.runId}
                      href={`/hr/payslip/${slip.runId}`}
                      className="flex items-center justify-between gap-2 rounded-md border px-3 py-2 transition hover:border-primary/40 hover:bg-accent"
                    >
                      <div>
                        <div className="font-semibold text-xs" dir="ltr">{slip.period}</div>
                        <div className="text-xs text-muted-foreground">
                          {slip.paidAt ? "مدفوع" : "معتمد"}
                        </div>
                      </div>
                      <div className="font-bold text-xs tabular-nums text-primary" dir="ltr">
                        {formatIqd(slip.net)}
                      </div>
                    </Link>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}

          {/* أدائي — ذاتي بحت (وحدة الأهداف والعمولات)؛ تختفي لمن لا موظف/خطة/هدف له. */}
          <MyPerformanceCard />
        </div>

        {/* العمود الأيسر: كلمة المرور، المصادقة الثنائية، اعتماد المدير، وطلب السلفة */}
        <div className="space-y-3">
          <Card className="py-3 gap-2">
            <CardHeader className="px-4 py-0">
              <CardTitle className="text-sm font-semibold">تغيير كلمة المرور</CardTitle>
            </CardHeader>
            <CardContent className="px-4 py-0">
              <form
                className="space-y-2.5"
                onSubmit={(e) => { e.preventDefault(); submit(); }}
              >
                <div className="grid gap-2.5 sm:grid-cols-3">
                  <div className="space-y-1">
                    <Label htmlFor="old" className="text-xs">الحالية</Label>
                    <PasswordInput id="old" name="current-password" autoComplete="current-password" value={oldPassword} onChange={setOldPassword} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="new" className="text-xs">الجديدة</Label>
                    <PasswordInput id="new" name="new-password" autoComplete="new-password" value={newPassword} onChange={setNewPassword} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="confirm" className="text-xs">تأكيد الجديدة</Label>
                    <PasswordInput id="confirm" name="confirm-password" autoComplete="new-password" value={confirm} onChange={setConfirm} />
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs text-muted-foreground">{PASSWORD_POLICY_MSG}</p>
                  <Button type="submit" size="sm" disabled={change.isPending}>
                    {change.isPending ? "جارٍ التغيير…" : "تغيير كلمة المرور"}
                  </Button>
                </div>

                {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
                {done && <p className="text-xs text-money-positive">{done}</p>}
              </form>
            </CardContent>
          </Card>

          <TwoFactorCard />

          <ManagerBadgeAndPinCard />

          {/* سلفي وطلب سلفة شهرية — خدمة ذاتية تظهر فقط للموظف المرتبط بسجل وظيفي نشط */}
          <MyAdvanceSelfServiceCard />
        </div>
      </div>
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

  const meQ = trpc.auth.me.useQuery();
  const effectiveTwoFactorRole = meQ.data?.isOwner ? "admin" : (meQ.data?.role ?? "");
  const isTwoFactorMandatory = TWO_FACTOR_REQUIRED_ROLES.includes(effectiveTwoFactorRole);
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
    <Card className="py-3 gap-2">
      <CardHeader className="px-4 py-0">
        <CardTitle className="text-sm font-semibold flex items-center gap-1.5">
          <ShieldCheck className="size-4 text-primary" aria-hidden /> المصادقة الثنائية (2FA)
        </CardTitle>
      </CardHeader>
      <CardContent className="px-4 py-0 space-y-2.5 text-sm">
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
                {!isTwoFactorMandatory && (
                  <Button size="sm" variant="outline" className="text-destructive" onClick={() => { setPassword(""); setOtp(""); setDisableRecovery(""); setUseDisableRecovery(false); setStep("disable"); }}>
                    <ShieldOff className="size-3.5" aria-hidden /> تعطيل
                  </Button>
                )}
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
            <p className="text-xs text-muted-foreground">
              حماية إضافية عند الدخول برمز متغيّر من تطبيق المصادقة على هاتفك (اختياري).
            </p>
            {!cryptoReady && (
              <p className="text-xs text-[var(--stock-low)]">
                المصادقة الثنائية غير مفعّلة في هذه البيئة حالياً — راجع مدير النظام.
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
                  <Button size="sm" variant="ghost" className="h-6 px-2" onClick={() => copyText(secret, "نُسخ السرّ")} aria-label="نسخ المفتاح السري" title="نسخ المفتاح السري">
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
  const hasBadge = Boolean(u.hasBadgeBarcode || issuedBarcode);
  const isHrOnlyCustomRole = (u as { customRoleKey?: string | null }).customRoleKey === "hr_specialist";
  const isManagerOrAdmin =
    !isHrOnlyCustomRole &&
    (u.role === "admin" || u.role === "manager" || u.isOwner || u.hasPin || hasBadge);
  if (!isManagerOrAdmin) return null;
  const safeBadgeEmail = formatAccountEmail(u.email);
  const badgeUserIdentifier = u.username || (safeBadgeEmail.isInternalOrMissing ? "" : safeBadgeEmail.label);

  return (
    <Card className="py-3 gap-2">
      <CardHeader className="px-4 py-0">
        <CardTitle className="text-sm font-semibold flex items-center gap-1.5">
          <ScanLine className="size-4 text-primary" aria-hidden />
          اعتماد المدير وشارة الباركود
        </CardTitle>
      </CardHeader>
      <CardContent className="px-4 py-0 space-y-2.5">
        <p className="text-xs text-muted-foreground">
          للاعتماد السريع في نقطة البيع والاستقبال عبر مسح الشارة أو إدخال رمز PIN بدل كتابة كلمة المرور.
        </p>

        {/* قسم رمز PIN */}
        <div className="space-y-2 rounded-md border p-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold flex items-center gap-1.5">
              <KeyRound className="size-3.5 text-primary" aria-hidden />
              رمز PIN السريع (4-8 أرقام)
            </span>
            {(u as any).hasPin ? (
              <span className="text-xs font-medium text-money-positive bg-money-positive/10 px-2 py-0.5 rounded flex items-center gap-1">
                <ShieldCheck className="size-3" aria-hidden />
                مفعّل
              </span>
            ) : (
              <span className="text-xs text-muted-foreground bg-muted px-2 py-0.5 rounded">
                غير معيّن
              </span>
            )}
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="my-pin-input" className="text-xs">رمز PIN الجديد</Label>
              <Input
                id="my-pin-input"
                type="password"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={8}
                dir="ltr"
                placeholder="4-8 أرقام"
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
                className="text-sm"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="my-pin-pwd" className="text-xs">كلمة المرور الحالية</Label>
              <PasswordInput
                id="my-pin-pwd"
                autoComplete="current-password"
                placeholder="للتأكيد"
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
        <div className="space-y-2 rounded-md border p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold flex items-center gap-1.5">
              <ScanLine className="size-3.5 text-primary" aria-hidden />
              شارة الاعتماد الممسوحة (باركود)
            </span>
            {issuedBarcode ? (
              <span className="text-xs font-mono font-bold text-primary bg-primary/10 px-2 py-0.5 rounded" dir="ltr">
                {issuedBarcode}
              </span>
            ) : hasBadge ? (
              <span className="text-xs font-medium text-money-positive bg-money-positive/10 px-2 py-0.5 rounded flex items-center gap-1">
                <ShieldCheck className="size-3" aria-hidden />
                صادرة
              </span>
            ) : (
              <span className="text-xs text-muted-foreground bg-muted px-2 py-0.5 rounded">
                غير صادرة
              </span>
            )}
          </div>

          <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
            <div className="space-y-1">
              <Label htmlFor="badge-current-pw" className="text-xs">كلمة المرور الحالية لتأكيد الشارة</Label>
              <PasswordInput
                id="badge-current-pw"
                value={badgePassword}
                onChange={setBadgePassword}
                placeholder="أدخل كلمة المرور الحالية"
                autoComplete="current-password"
              />
            </div>
            {!hasBadge && (
              <Button
                type="button"
                size="sm"
                disabled={genBadgeMut.isPending || !badgePassword.trim()}
                onClick={() => genBadgeMut.mutate({ currentPassword: badgePassword })}
              >
                <ScanLine className="size-3.5 ml-1" aria-hidden />
                {genBadgeMut.isPending ? ACTION_LABELS.processing : "إصدار شارة جديدة"}
              </Button>
            )}
          </div>

          {hasBadge && (
            <div className="space-y-2">
              {!issuedBarcode && (
                <p className="text-xs text-muted-foreground">
                  لإعادة الطباعة اضغط «تجديد الباركود» ثم اطبع الشارة الجديدة فوراً.
                </p>
              )}
              <div className="flex gap-1.5 flex-wrap items-center">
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
                          userIdentifier: badgeUserIdentifier,
                          badgeBarcode: issuedBarcode,
                        }, "card");
                      }}
                    >
                      <Printer className="size-3.5 ml-1" aria-hidden />
                      بطاقة هوية
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        printManagerBadge({
                          userName: u.name ?? "",
                          userRole: ROLE_LABEL[u.role as RoleKey] ?? u.role ?? "مدير",
                          userIdentifier: badgeUserIdentifier,
                          badgeBarcode: issuedBarcode,
                        }, "thermal");
                      }}
                    >
                      <Printer className="size-3.5 ml-1" aria-hidden />
                      إيصال 80مم
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        printManagerBadge({
                          userName: u.name ?? "",
                          userRole: ROLE_LABEL[u.role as RoleKey] ?? u.role ?? "مدير",
                          userIdentifier: badgeUserIdentifier,
                          badgeBarcode: issuedBarcode,
                        }, "thermal-58");
                      }}
                    >
                      <Printer className="size-3.5 ml-1" aria-hidden />
                      إيصال 58مم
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
          )}
        </div>
      </CardContent>
    </Card>
  );
}
