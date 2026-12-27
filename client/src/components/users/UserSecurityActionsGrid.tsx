import React, { useEffect, useState } from "react";
import {
  KeyRound,
  Monitor,
  Printer,
  RefreshCw,
  ScanLine,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import type { RoleKey } from "@shared/permissions";
import { PermissionAuditHistoryCard } from "@/components/permissions/PermissionAuditHistoryCard";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { UsagePanel } from "@/components/UsagePanel";
import { confirm } from "@/lib/confirm";
import { fmtDateTime } from "@/lib/date";
import { notify } from "@/lib/notify";
import { printManagerBadge } from "@/lib/printing/managerBadge";
import { ROLE_LABEL } from "@/lib/roles";
import { trpc } from "@/lib/trpc";
import { describeUserAgent } from "@/lib/userAgent";

export interface UserSecurityActionsGridProps {
  userId: number;
  user: any;
  displayName: string;
  branches?: Array<{ id: number; name: string }>;
  isSupervisoryApprover: boolean;
  usageData: any;
  usageLoading: boolean;
  deletePending: boolean;
  onDelete: () => Promise<void> | void;
  childrenFirstSlot?: React.ReactNode;
}

export function UserSecurityActionsGrid({
  userId,
  user,
  displayName,
  branches,
  isSupervisoryApprover,
  usageData,
  usageLoading,
  deletePending,
  onDelete,
  childrenFirstSlot,
}: UserSecurityActionsGridProps) {
  const utils = trpc.useUtils();
  const [revokeMsg, setRevokeMsg] = useState("");

  const userSessions = trpc.users.sessions.useQuery(
    { userId },
    { enabled: userId > 0 },
  );

  const revokeSessions = trpc.users.revokeSessions.useMutation({
    onSuccess: () => {
      setRevokeMsg("أُبطلت جميع الجلسات الفعّالة لهذا المستخدم.");
      void userSessions.refetch();
    },
    onError: (e) => setRevokeMsg(e.message),
  });

  const revokeOneSession = trpc.users.revokeSession.useMutation({
    onSuccess: () => {
      void userSessions.refetch();
    },
    onError: (e) => setRevokeMsg(e.message),
  });

  const reset2fa = trpc.users.resetTwoFactor.useMutation({
    onSuccess: () => {
      setRevokeMsg("صُفِّرت المصادقة الثنائية وأُبطلت جلسات المستخدم.");
      void utils.users.get.invalidate({ userId });
      void userSessions.refetch();
    },
    onError: (e) => setRevokeMsg(e.message),
  });

  const doRevokeSessions = async () => {
    setRevokeMsg("");
    if (
      !(await confirm({
        variant: "danger",
        title: "تسجيل الخروج من كل الأجهزة",
        description: `سيُطرَد «${displayName}» من جميع جلساته الحالية فوراً بلا تغيير كلمة مروره. هل تتابع؟`,
        confirmText: "إنهاء الجلسات",
      }))
    ) {
      return;
    }
    revokeSessions.mutate({ userId });
  };

  return (
    <div dir="rtl" className="grid gap-4 lg:grid-cols-2 items-start">
      {/* العمود الأيمن المتراص (بلا فجوات صفوف شبكية): إدارة كلمة المرور + شارة الاعتماد + الحذف النظيف */}
      <div className="space-y-4 min-w-0">
        {childrenFirstSlot}

        {isSupervisoryApprover && (
          <UserManagerBadgeCard userId={userId} user={user} branches={branches} />
        )}

        {/* الحذف النهائي للحساب النظيف فقط */}
        <Card className="border-destructive/35">
          <CardHeader className="pb-2">
            <CardTitle className="text-base text-destructive">الحذف النهائي للحساب النظيف</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-xs leading-relaxed text-muted-foreground">
              يُحذف الحساب نهائياً من القاعدة ولا يمكن التراجع. متاح فقط للحساب النظيف الذي لم يُسجّل عليه أي نشاط مالي أو تشغيلي؛ والبديل الآمن هو «تعطيل المستخدم».
            </p>
            <UsagePanel usage={usageData} />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-destructive border-destructive/45 hover:bg-destructive/10"
              disabled={usageLoading || !usageData?.clean || deletePending}
              onClick={() => void onDelete()}
            >
              {deletePending ? ACTION_LABELS.deleting : "حذف نهائياً"}
            </Button>
          </CardContent>
        </Card>
      </div>

      {/* العمود الأيسر المتراص (بلا فجوات صفوف شبكية): الأجهزة والجلسات والمصادقة الثنائية + سجل الرقابة */}
      <div className="space-y-4 min-w-0">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">الأجهزة المسجّلة والجلسات والمصادقة الثنائية</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3.5">
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">
                يمكنك إنهاء جلسة جهاز واحد بعينه أو تسجيل الخروج الفوري من جميع الأجهزة عند الطوارئ دون تغيير كلمة المرور.
              </p>
              {userSessions.isLoading ? (
                <p className="text-xs text-muted-foreground">{ACTION_LABELS.loading}</p>
              ) : (userSessions.data?.length ?? 0) === 0 ? (
                <div className="rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5 text-xs text-muted-foreground">
                  لا توجد جلسات نشطة حالياً لهذا الحساب.
                </div>
              ) : (
                <div className="space-y-2">
                  {userSessions.data?.map((s) => (
                    <div
                      key={s.id}
                      className="flex items-center justify-between gap-3 rounded-xl border border-border/75 bg-background/60 p-3 text-sm"
                    >
                      <div className="flex items-start gap-3 min-w-0">
                        <Monitor
                          aria-hidden
                          strokeWidth={1.75}
                          className="size-4 mt-0.5 shrink-0 text-muted-foreground"
                        />
                        <div className="min-w-0">
                          <div className="font-medium text-xs sm:text-sm">{describeUserAgent(s.userAgent)}</div>
                          <div className="text-xs tabular-nums text-muted-foreground" dir="ltr">
                            {s.ipAddress ?? "-"} · آخر نشاط: {fmtDateTime(s.lastSeenAt)} · دخول:{" "}
                            {fmtDateTime(s.createdAt)}
                          </div>
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="shrink-0"
                        disabled={revokeOneSession.isPending}
                        onClick={async () => {
                          if (
                            !(await confirm({
                              variant: "danger",
                              title: "إنهاء هذه الجلسة",
                              description: `سيُطرَد «${displayName}» من هذا الجهاز تحديداً فوراً. هل تتابع؟`,
                              confirmText: "إنهاء الجلسة",
                            }))
                          ) {
                            return;
                          }
                          revokeOneSession.mutate({ userId, sessionId: s.id });
                        }}
                      >
                        إنهاء
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {revokeMsg && (
              <p
                className={`text-xs font-semibold ${
                  revokeSessions.isSuccess || reset2fa.isSuccess
                    ? "text-money-positive"
                    : "text-destructive"
                }`}
              >
                {revokeMsg}
              </p>
            )}

            <div className="flex flex-wrap items-center gap-2 border-t border-border/70 pt-3">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void doRevokeSessions()}
                disabled={revokeSessions.isPending}
              >
                {revokeSessions.isPending ? ACTION_LABELS.processing : "تسجيل الخروج من كل الأجهزة"}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={async () => {
                  if (
                    !(await confirm({
                      variant: "danger",
                      title: "تصفير المصادقة الثنائية",
                      description: `سيُعطَّل رمز التحقق لـ«${displayName}» وتُحذف رموز استرداده وتُبطل جلساته. هل تتابع؟`,
                      confirmText: "تصفير",
                    }))
                  ) {
                    return;
                  }
                  reset2fa.mutate({ userId });
                }}
                disabled={reset2fa.isPending}
              >
                {reset2fa.isPending ? ACTION_LABELS.processing : "تصفير المصادقة الثنائية (2FA)"}
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* سجل الرقابة وتغييرات الصلاحيات */}
        <PermissionAuditHistoryCard userId={userId} />
      </div>
    </div>
  );
}

function UserManagerBadgeCard({
  userId,
  user,
  branches,
}: {
  userId: number;
  user: any;
  branches?: Array<{ id: number; name: string }>;
}) {
  const utils = trpc.useUtils();
  const [pinInput, setPinInput] = useState("");
  const [issuedBarcode, setIssuedBarcode] = useState<string | null>(null);

  useEffect(() => {
    setIssuedBarcode(null);
  }, [userId]);

  const setPinMut = trpc.users.setPin.useMutation({
    onSuccess: async () => {
      await utils.users.get.invalidate({ userId });
      setPinInput("");
      notify.ok("تم تعيين رمز PIN الإشرافي بنجاح");
    },
    onError: (err) => notify.err(err.message || "فشل تعيين رمز PIN"),
  });

  const clearPinMut = trpc.users.clearPin.useMutation({
    onSuccess: async () => {
      await utils.users.get.invalidate({ userId });
      notify.ok("تم إلغاء رمز PIN بنجاح");
    },
    onError: (err) => notify.err(err.message || "فشل إلغاء رمز PIN"),
  });

  const genBadgeMut = trpc.users.generateBadgeBarcode.useMutation({
    onSuccess: async (res) => {
      setIssuedBarcode(res.barcode);
      await utils.users.get.invalidate({ userId });
      notify.ok("تم توليد شارة الاعتماد الإشرافي، اطبعها الآن إذ لا يُعرض الرمز لاحقاً");
    },
    onError: (err) => notify.err(err.message || "فشل توليد شارة الباركود"),
  });

  const clearBadgeMut = trpc.users.clearBadgeBarcode.useMutation({
    onSuccess: async () => {
      setIssuedBarcode(null);
      await utils.users.get.invalidate({ userId });
      notify.ok("تم إلغاء شارة الباركود بنجاح");
    },
    onError: (err) => notify.err(err.message || "فشل إلغاء شارة الباركود"),
  });

  if (!user) return null;
  const hasBadge = Boolean(user.hasBadgeBarcode || issuedBarcode);

  return (
    <Card data-testid="user-manager-badge-card">
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <ScanLine strokeWidth={1.75} className="size-4" aria-hidden />
          <span>شارة اعتماد المدير ورمز PIN الإشرافي (نقطة البيع والاستقبال)</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2.5">
        <p className="text-xs text-muted-foreground">
          مخصّصة حصراً للمديرين والمشرفين المخوّلين باعتماد تجاوز سقف الائتمان أو الخصم أو المرتجع بمسح الشارة أو إدخال رمز PIN السريع.
        </p>

        <div className="space-y-3 rounded-lg border p-3">
          <div className="flex items-center justify-between">
            <label htmlFor={`user-pin-${userId}`} className="text-sm font-semibold flex items-center gap-2">
              <KeyRound strokeWidth={1.75} className="size-4 text-primary" aria-hidden />
              <span>رمز PIN السريع للاعتماد (4-8 أرقام)</span>
            </label>
            {user.hasPin ? (
              <span className="text-xs font-medium text-money-positive bg-money-positive/10 px-2 py-0.5 rounded flex items-center gap-1">
                <ShieldCheck strokeWidth={1.75} className="size-3.5" aria-hidden />
                <span>مفعّل</span>
              </span>
            ) : (
              <span className="text-xs text-muted-foreground bg-muted px-2 py-0.5 rounded">
                غير معيّن
              </span>
            )}
          </div>

          <div className="flex gap-2 flex-wrap items-center">
            <Input
              id={`user-pin-${userId}`}
              aria-label="رمز PIN السريع للاعتماد (4-8 أرقام)"
              type="password"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={8}
              dir="ltr"
              placeholder="أدخل رمز PIN جديد (4-8 أرقام)"
              value={pinInput}
              onChange={(e) => setPinInput(e.target.value.replace(/\D/g, ""))}
              className="max-w-[240px] text-sm"
            />
            <Button
              type="button"
              size="sm"
              disabled={pinInput.length < 4 || setPinMut.isPending}
              onClick={() => setPinMut.mutate({ userId, pin: pinInput })}
            >
              {setPinMut.isPending
                ? ACTION_LABELS.saving
                : user.hasPin
                  ? "تحديث رمز PIN"
                  : "تعيين رمز PIN"}
            </Button>
            {user.hasPin && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="text-destructive hover:text-destructive"
                disabled={clearPinMut.isPending}
                onClick={async () => {
                  const ok = await confirm({
                    title: "إلغاء رمز PIN",
                    description: "هل أنت متأكد من إلغاء رمز PIN الإشرافي لهذا الحساب؟",
                    confirmText: "إلغاء الرمز",
                    variant: "danger",
                  });
                  if (ok) clearPinMut.mutate({ userId });
                }}
              >
                <Trash2 strokeWidth={1.75} className="size-3.5 ml-1" aria-hidden />
                {clearPinMut.isPending ? ACTION_LABELS.cancelling : "إلغاء الرمز"}
              </Button>
            )}
          </div>
        </div>

        <div className="space-y-3 rounded-lg border p-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold flex items-center gap-2">
              <ScanLine strokeWidth={1.75} className="size-4 text-primary" aria-hidden />
              <span>شارة الاعتماد الممسوحة (باركود مباشر)</span>
            </span>
            {issuedBarcode ? (
              <span
                className="text-xs font-mono font-bold text-primary bg-primary/10 px-2 py-0.5 rounded"
                dir="ltr"
              >
                {issuedBarcode}
              </span>
            ) : hasBadge ? (
              <span className="text-xs font-medium text-money-positive bg-money-positive/10 px-2 py-0.5 rounded flex items-center gap-1">
                <ShieldCheck strokeWidth={1.75} className="size-3.5" aria-hidden />
                <span>صادرة ومحمية بتشفير أحادي الاتجاه</span>
              </span>
            ) : (
              <span className="text-xs text-muted-foreground bg-muted px-2 py-0.5 rounded">
                لا توجد شارة صادرة
              </span>
            )}
          </div>

          {hasBadge ? (
            <div className="space-y-3">
              {!issuedBarcode && (
                <p className="text-xs text-muted-foreground">
                  لأسباب أمنية لا يُخزَّن نص الشارة قابلاً للقراءة بعد إصدارها. لإعادة الطباعة اضغط «تجديد الباركود» ثم اطبع الشارة فوراً.
                </p>
              )}
              <div className="flex gap-2 flex-wrap items-center">
                {issuedBarcode && (
                  <>
                    {(
                      [
                        { mode: "card", label: "طباعة شارة (بطاقة هوية)" },
                        { mode: "thermal", label: "طباعة شارة (إيصال 80مم)" },
                        { mode: "thermal-58", label: "طباعة شارة (إيصال 58مم)" },
                      ] as const
                    ).map((opt) => (
                      <Button
                        key={opt.mode}
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          const branch = branches?.find((b) => b.id === user.branchId);
                          printManagerBadge(
                            {
                              userName: user.name ?? "",
                              userRole:
                                ROLE_LABEL[user.role as RoleKey] ?? user.role ?? "مدير",
                              userIdentifier: user.username ?? user.email ?? "",
                              branchName: branch?.name,
                              badgeBarcode: issuedBarcode,
                            },
                            opt.mode,
                          );
                        }}
                      >
                        <Printer strokeWidth={1.75} className="size-3.5 ml-1" aria-hidden />
                        <span>{opt.label}</span>
                      </Button>
                    ))}
                  </>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={genBadgeMut.isPending}
                  onClick={async () => {
                    const ok = await confirm({
                      title: "تجديد شارة الباركود",
                      description:
                        "سيؤدي هذا إلى توليد باركود جديد وإبطال الباركود المطبوع حالياً. هل تريد المتابعة؟",
                      confirmText: "تجديد الباركود",
                    });
                    if (ok) genBadgeMut.mutate({ userId });
                  }}
                >
                  <RefreshCw strokeWidth={1.75} className="size-3.5 ml-1" aria-hidden />
                  <span>{genBadgeMut.isPending ? ACTION_LABELS.refreshing : "تجديد الباركود"}</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="text-destructive hover:text-destructive"
                  disabled={clearBadgeMut.isPending}
                  onClick={async () => {
                    const ok = await confirm({
                      title: "إلغاء شارة الباركود",
                      description:
                        "هل أنت متأكد من إلغاء شارة الباركود؟ لن يتمكن المستخدم من الاعتماد بالمسح المباشر.",
                      confirmText: "إلغاء الشارة",
                      variant: "danger",
                    });
                    if (ok) clearBadgeMut.mutate({ userId });
                  }}
                >
                  <Trash2 strokeWidth={1.75} className="size-3.5 ml-1" aria-hidden />
                  <span>{clearBadgeMut.isPending ? ACTION_LABELS.cancelling : "إلغاء الشارة"}</span>
                </Button>
              </div>
            </div>
          ) : (
            <Button
              type="button"
              size="sm"
              disabled={genBadgeMut.isPending}
              onClick={() => genBadgeMut.mutate({ userId })}
            >
              <ScanLine strokeWidth={1.75} className="size-3.5 ml-1" aria-hidden />
              <span>{genBadgeMut.isPending ? ACTION_LABELS.processing : "إصدار شارة باركود جديدة"}</span>
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
