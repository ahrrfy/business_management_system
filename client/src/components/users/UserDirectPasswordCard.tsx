import React, { useState } from "react";
import {
  AlertTriangle,
  Clock,
  Copy,
  KeyRound,
  LockOpen,
  MessageCircle,
  Printer,
  ShieldAlert,
  Zap,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { PasswordInput } from "@/components/form/PasswordInput";
import { isStrongPassword, PASSWORD_POLICY_MSG } from "@shared/const";
import { buildCredentialsMessage, whatsappLink } from "@/lib/credentialsMessage";
import { fmtDateTime } from "@/lib/date";
import { notify } from "@/lib/notify";
import { printCredentialsSlip80mm } from "@/lib/printing/credentialsSlip80mm";
import { INTERNAL_ORIGIN } from "@/lib/siteHosts";
import { trpc } from "@/lib/trpc";

export interface UserDirectPasswordCardProps {
  userId: number;
  userName: string;
  username?: string | null;
  email?: string | null;
  phone?: string | null;
  roleLabel?: string | null;
  branchName?: string | null;
  isCashCustodyRole?: boolean;
  hasOpenShift?: boolean;
  isTemporarilyLocked?: boolean;
  isTempPasswordExpired?: boolean;
  cardRef?: React.RefObject<HTMLDivElement | null>;
}

export function UserDirectPasswordCard({
  userId,
  userName,
  username,
  email,
  phone,
  roleLabel,
  branchName,
  isCashCustodyRole = false,
  hasOpenShift = false,
  isTemporarilyLocked = false,
  isTempPasswordExpired = false,
  cardRef,
}: UserDirectPasswordCardProps) {
  const utils = trpc.useUtils();

  const [directPassword, setDirectPassword] = useState("");
  const [mustChange, setMustChange] = useState<boolean>(isCashCustodyRole);
  const [savedCredentials, setSavedCredentials] = useState<{
    password: string;
    mustChangePassword: boolean;
  } | null>(null);

  const [resumeCode, setResumeCode] = useState<string | null>(null);
  const [resumeExpiresAt, setResumeExpiresAt] = useState<Date | string | null>(null);

  const [resetToken, setResetToken] = useState<string>("");
  const [resetExpiresAt, setResetExpiresAt] = useState<Date | string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const invalidateUser = async () => {
    await Promise.all([
      utils.users.get.invalidate({ userId }),
      utils.users.list.invalidate(),
      utils.users.permissionAuditHistory.invalidate({ userId }),
    ]);
  };

  const setDirectMut = trpc.users.setPasswordDirect.useMutation({
    onSuccess: async (_res, variables) => {
      setSavedCredentials({
        password: variables.newPassword,
        mustChangePassword: Boolean(variables.mustChangePassword),
      });
      setDirectPassword("");
      await invalidateUser();
      notify.ok("تم تعيين كلمة المرور الجديدة وإبطال الجلسات السابقة");
    },
    onError: (err) => notify.err(err.message || "تعذّر تعيين كلمة المرور"),
  });

  const issueResumeMut = trpc.users.issueInPersonResumeCode.useMutation({
    onSuccess: async (res) => {
      setResumeCode(res.code);
      setResumeExpiresAt(res.expiresAt);
      await invalidateUser();
      notify.ok("صدر رمز الاستئناف الحضوري (6 أرقام - صالح 10 دقائق)");
    },
    onError: (err) => notify.err(err.message || "تعذّر إصدار رمز الاستئناف الحضوري"),
  });

  const issueResetTokenMut = trpc.users.issuePasswordResetToken.useMutation({
    onSuccess: async (res) => {
      setResetToken(res.token);
      setResetExpiresAt(res.expiresAt);
      await invalidateUser();
      notify.ok("صدر رمز استعادة كلمة المرور (صالح 15 دقيقة)");
    },
    onError: (err) => notify.err(err.message || "تعذّر إصدار رمز الاستعادة"),
  });

  const unlockMut = trpc.users.unlockLockout.useMutation({
    onSuccess: async () => {
      await invalidateUser();
      notify.ok("تم فك القفل المؤقت عن الحساب فوراً");
    },
    onError: (err) => notify.err(err.message || "تعذّر فك القفل المؤقت"),
  });

  const extendTempMut = trpc.users.extendTempPassword.useMutation({
    onSuccess: async () => {
      await invalidateUser();
      notify.ok("تم تمديد صلاحية كلمة المرور المؤقتة لمدة 72 ساعة إضافية");
    },
    onError: (err) => notify.err(err.message || "تعذّر تمديد مهلة الكلمة المؤقتة"),
  });

  const handleGeneratePassword = async () => {
    try {
      const res = await utils.users.generatePassword.fetch();
      setDirectPassword(res.password);
    } catch {
      notify.err("تعذّر توليد كلمة مرور تلقائية");
    }
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      notify.err("تعذّر النسخ التلقائي؛ انسخ النص يدوياً");
    }
  };

  const handleDirectSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isStrongPassword(directPassword)) {
      notify.err(PASSWORD_POLICY_MSG);
      return;
    }
    setDirectMut.mutate({
      userId,
      newPassword: directPassword,
      mustChangePassword: mustChange,
    });
  };

  return (
    <Card id="password-reset" ref={cardRef} dir="rtl" data-testid="user-direct-password-card">
      <CardHeader className="pb-2.5">
        <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base">
          <span className="inline-flex items-center gap-2">
            <KeyRound aria-hidden strokeWidth={1.75} className="size-4 text-primary" />
            <span>إدارة كلمة المرور والإنقاذ السريع للدخول</span>
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {isTemporarilyLocked && (
              <Badge variant="destructive" className="text-xs">
                مقفل مؤقتاً بسبب محاولات خاطئة
              </Badge>
            )}
            {isTempPasswordExpired && (
              <Badge variant="outline" className="text-xs border-[var(--sem-warn)] text-[var(--sem-warn)]">
                انتهت مهلة الكلمة المؤقتة (72س)
              </Badge>
            )}
          </div>
        </CardTitle>
      </CardHeader>

      <CardContent className="space-y-4">
        {/* أزرار الإنقاذ السريع بنقرة واحدة عند القفل أو انتهاء مهلة 72 ساعة */}
        {(isTemporarilyLocked || isTempPasswordExpired) && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3 text-xs">
            <span className="font-semibold text-foreground">
              إجراءات إنقاذ فورية بدون تغيير كلمة المرور:
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {isTemporarilyLocked && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={unlockMut.isPending}
                  onClick={() => unlockMut.mutate({ userId })}
                  data-testid="btn-unlock-user-lockout"
                  className="h-8 gap-1.5 text-xs font-semibold"
                >
                  <LockOpen aria-hidden strokeWidth={1.75} className="size-3.5 text-primary" />
                  <span>فك القفل المؤقت الآن</span>
                </Button>
              )}
              {isTempPasswordExpired && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={extendTempMut.isPending}
                  onClick={() => extendTempMut.mutate({ userId })}
                  data-testid="btn-extend-temp-password"
                  className="h-8 gap-1.5 text-xs font-semibold"
                >
                  <Clock aria-hidden strokeWidth={1.75} className="size-3.5 text-primary" />
                  <span>تمديد مهلة الكلمة المؤقتة 72 ساعة</span>
                </Button>
              )}
            </div>
          </div>
        )}

        {/* القسم الأول: التعيين المباشر لكلمة المرور (أو التحويل للاستئناف الحضوري عند وجود وردية مفتوحة) */}
        {hasOpenShift ? (
          <div
            data-testid="open-shift-password-guard"
            className="rounded-xl border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3.5 space-y-2.5 text-xs"
          >
            <div className="flex items-start gap-2">
              <ShieldAlert
                aria-hidden
                strokeWidth={1.75}
                className="size-4 text-[var(--sem-warn)] shrink-0 mt-0.5"
              />
              <div className="space-y-1">
                <p className="font-bold text-foreground">
                  الموظف يحمل حالياً عهدة وردية نقدية مفتوحة
                </p>
                <p className="text-muted-foreground leading-relaxed">
                  حفاظاً على المسؤولية الفردية عن الصندوق، يُمنع تغيير كلمة مروره عن بُعد أثناء الوردية المفتوحة. أصدر له رمز استئناف حضوري مكوّناً من 6 أرقام ليكتب كلمته الجديدة بنفسه على شاشة الكاشير خلال 10 دقائق.
                </p>
              </div>
            </div>
          </div>
        ) : (
          <form
            onSubmit={handleDirectSubmit}
            className="rounded-xl border border-border/80 bg-muted/20 p-3.5 space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="direct-new-pw" className="text-xs sm:text-sm font-bold">
                تعيين كلمة مرور جديدة مباشرة (للمالك ومدير النظام)
              </Label>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void handleGeneratePassword()}
                className="h-7 px-2 text-xs gap-1"
              >
                <Zap aria-hidden strokeWidth={1.75} className="size-3.5 text-primary" />
                <span>توليد كلمة قوية</span>
              </Button>
            </div>

            <PasswordInput
              id="direct-new-pw"
              value={directPassword}
              onChange={setDirectPassword}
              autoComplete="new-password"
            />
            <p className="text-xs text-muted-foreground">{PASSWORD_POLICY_MSG}</p>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                <Switch checked={mustChange} onCheckedChange={setMustChange} />
                <span>
                  {mustChange
                    ? "كلمة مؤقتة: يُلزم الموظف بتغييرها عند أول دخول (صالحة 72 ساعة)"
                    : "كلمة ثابتة جاهزة للعمل فوراً بدون إلزام تغيير"}
                </span>
              </label>

              <Button
                type="submit"
                size="sm"
                disabled={setDirectMut.isPending || !directPassword.trim()}
                data-testid="btn-set-password-direct"
                className="h-9 px-4 text-xs font-semibold"
              >
                {setDirectMut.isPending ? "جار الحفظ..." : "حفظ كلمة المرور الجديدة"}
              </Button>
            </div>
          </form>
        )}

        {/* بطاقة تسليم وطباعة قصاصة 80مم فور تعيين كلمة المرور */}
        {savedCredentials && (
          <div
            data-testid="direct-password-saved-slip"
            className="rounded-xl border border-primary/40 bg-primary/5 p-3.5 space-y-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs sm:text-sm font-bold text-primary">
                تم تحديث كلمة المرور بنجاح (انسخها أو اطبع قصاصة التسليم الآن)
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    printCredentialsSlip80mm({
                      employeeName: userName,
                      roleLabel,
                      branchName,
                      loginUrl: INTERNAL_ORIGIN,
                      username,
                      email,
                      password: savedCredentials.password,
                      mustChangePassword: savedCredentials.mustChangePassword,
                    })
                  }
                  data-testid="btn-print-80mm-slip-edit"
                  className="h-8 gap-1.5 text-xs font-semibold"
                >
                  <Printer aria-hidden strokeWidth={1.75} className="size-3.5" />
                  <span>طباعة قصاصة 80مم</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    const msg = buildCredentialsMessage({
                      name: userName,
                      email: email ?? "",
                      username: username ?? undefined,
                      password: savedCredentials.password,
                      appUrl: INTERNAL_ORIGIN,
                      roleLabel,
                      branchName,
                      mustChangePassword: savedCredentials.mustChangePassword,
                    });
                    void copyText("savedCreds", msg);
                  }}
                  className="h-8 gap-1 text-xs"
                >
                  <Copy aria-hidden strokeWidth={1.75} className="size-3.5" />
                  <span>{copiedKey === "savedCreds" ? "تم النسخ" : "نسخ"}</span>
                </Button>
                {phone?.trim() && (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      const msg = buildCredentialsMessage({
                        name: userName,
                        email: email ?? "",
                        username: username ?? undefined,
                        password: savedCredentials.password,
                        appUrl: INTERNAL_ORIGIN,
                        roleLabel,
                        branchName,
                        mustChangePassword: savedCredentials.mustChangePassword,
                      });
                      const wa = whatsappLink(phone, msg);
                      if (wa) window.open(wa, "_blank", "noopener,noreferrer");
                    }}
                    className="h-8 gap-1 text-xs"
                  >
                    <MessageCircle aria-hidden strokeWidth={1.75} className="size-3.5" />
                    <span>واتساب</span>
                  </Button>
                )}
              </div>
            </div>
            <div className="rounded-lg border bg-background px-3 py-2 text-xs font-mono" dir="ltr">
              {savedCredentials.password}
            </div>
          </div>
        )}

        {/* القسم الثاني: رمز الاستئناف الحضوري السريع (6 أرقام - 10 دقائق) + رمز الاستعادة عن بُعد */}
        <div className="rounded-xl border border-border/70 p-3.5 space-y-3">
          <div className="space-y-1">
            <p className="text-xs sm:text-sm font-bold text-foreground">
              رموز الاستعادة أحادية الاستخدام (يختار الموظف كلمته بنفسه دون اطلاع الإدارة)
            </p>
            <p className="text-xs text-muted-foreground">
              لشاشات الكاشير اللمسية والورديات المفتوحة استعمل الرمز الحضوري المكوّن من 6 أرقام فقط؛ وللإرسال عن بُعد عبر واتساب استعمل رمزاً أحادي الاستخدام الطويل.
            </p>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant={hasOpenShift ? "default" : "outline"}
              disabled={issueResumeMut.isPending}
              onClick={() => issueResumeMut.mutate({ userId })}
              data-testid="btn-issue-in-person-resume"
              className="h-9 gap-1.5 text-xs font-semibold"
            >
              <KeyRound aria-hidden strokeWidth={1.75} className="size-3.5" />
              <span>
                {issueResumeMut.isPending
                  ? "جار الإصدار..."
                  : "إصدار رمز استئناف حضوري (6 أرقام - 10 دقائق)"}
              </span>
            </Button>

            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={issueResetTokenMut.isPending}
              onClick={() => issueResetTokenMut.mutate({ userId })}
              data-testid="btn-issue-reset-token"
              className="h-9 gap-1.5 text-xs"
            >
              <span>
                {issueResetTokenMut.isPending
                  ? "جار الإصدار..."
                  : "إصدار رمز استعادة طويل (15 دقيقة)"}
              </span>
            </Button>
          </div>

          {resumeCode && (
            <div
              data-testid="in-person-resume-code-box"
              className="rounded-lg border border-primary/40 bg-primary/5 p-3 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-primary">
                  الرمز الحضوري لشاشة الكاشير (يُدخل في خانة «لدي رمز استعادة»):
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void copyText("resume", resumeCode)}
                  className="h-7 px-2 text-xs gap-1"
                >
                  <Copy aria-hidden strokeWidth={1.75} className="size-3" />
                  <span>{copiedKey === "resume" ? "نُسخ" : "نسخ"}</span>
                </Button>
              </div>
              <div
                className="text-center font-mono text-2xl font-extrabold tracking-[0.25em] text-foreground bg-background rounded-md border py-2"
                dir="ltr"
              >
                {resumeCode}
              </div>
              <p className="text-xs text-muted-foreground">
                ينتهي {resumeExpiresAt ? fmtDateTime(resumeExpiresAt) : "خلال 10 دقائق"} أو بعد 5 محاولات خاطئة.
              </p>
            </div>
          )}

          {resetToken && (
            <div className="rounded-lg border bg-muted/30 p-3 space-y-2">
              <Label htmlFor="passwordResetToken" className="text-xs">
                رمز الاستعادة الطويل (يظهر في هذه الجلسة فقط)
              </Label>
              <div className="flex gap-2">
                <Input
                  id="passwordResetToken"
                  readOnly
                  dir="ltr"
                  value={resetToken}
                  className="font-mono text-xs"
                />
                <Button
                  type="button"
                  variant="outline"
                  className="shrink-0"
                  onClick={() => void copyText("token", resetToken)}
                >
                  <Copy aria-hidden strokeWidth={1.75} className="size-4" />
                  <span>{copiedKey === "token" ? "نُسخ" : "نسخ"}</span>
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                ينتهي {resetExpiresAt ? fmtDateTime(resetExpiresAt) : "خلال 15 دقيقة"}.
              </p>
            </div>
          )}

          {isCashCustodyRole && !hasOpenShift && (
            <p className="text-xs text-muted-foreground inline-flex items-center gap-1">
              <AlertTriangle aria-hidden strokeWidth={1.75} className="size-3.5 text-[var(--sem-warn)] shrink-0" />
              <span>
                لحسابات الصندوق والورديات يُنصح بإبقاء «إلزام تغيير كلمة المرور عند أول دخول» مفعّلاً لضمان سرّية كلمة الموظف.
              </span>
            </p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
