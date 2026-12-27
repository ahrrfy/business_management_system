import React, { useEffect, useState } from "react";
import {
  Camera,
  CheckCircle2,
  Clock,
  Copy,
  KeyRound,
  Loader2,
  MessageCircle,
  ShieldCheck,
  Trash2,
  UserCheck,
  UserPlus,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import { trpc } from "@/lib/trpc";

interface IssuedAccountCredentials {
  name: string;
  username: string;
  secret: string;
  subtitle: string;
}

const TEMP_DURATION_OPTIONS = [
  { hours: 24, label: "24 ساعة" },
  { hours: 72, label: "3 أيام" },
  { hours: 168, label: "7 أيام" },
  { hours: 336, label: "14 يوماً" },
] as const;

export function StudioPhotographersCard() {
  const me = trpc.auth.me.useQuery();
  const isAdminOrOwner = Boolean(me.data?.isOwner || me.data?.role === "admin");

  const canListPerm = useOperationPermission("productStudio.listPermanentPhotographers");
  const canListTemp = useOperationPermission("productStudio.listTemporaryStudioPhotographers");
  const canCreateTemp = useOperationPermission("productStudio.createTemporaryStudioPhotographer");
  const canRevokeTemp = useOperationPermission("productStudio.revokeTemporaryStudioPhotographer");

  const companyCode =
    (me.data as { companyCode?: string | null } | undefined)?.companyCode?.trim() || "";

  const branchesQuery = trpc.branches.list.useQuery(undefined, {
    enabled: isAdminOrOwner,
    staleTime: 60_000,
  });

  const permListQuery = trpc.productStudio.listPermanentPhotographers.useQuery(undefined, {
    enabled: isAdminOrOwner || canListPerm.allowed,
    staleTime: 20_000,
  });

  const tempListQuery = trpc.productStudio.listTemporaryStudioPhotographers.useQuery(undefined, {
    enabled: canListTemp.allowed,
    staleTime: 20_000,
  });

  // حالة إصدار حساب مصور دائم (للمالك ومدير النظام)
  const [permName, setPermName] = useState("");
  const [permUsername, setPermUsername] = useState("");
  const [permPassword, setPermPassword] = useState("");
  const [permBranchId, setPermBranchId] = useState<number | null>(() =>
    me.data?.branchId != null ? Number(me.data.branchId) : null,
  );
  useEffect(() => {
    if (permBranchId != null) return;
    if (me.data?.branchId != null) {
      setPermBranchId(Number(me.data.branchId));
      return;
    }
    const firstBranchId = branchesQuery.data?.[0]?.id;
    if (firstBranchId != null) {
      setPermBranchId(Number(firstBranchId));
    }
  }, [permBranchId, me.data?.branchId, branchesQuery.data]);
  const [permTrusted, setPermTrusted] = useState(false);
  const [permMustChange, setPermMustChange] = useState(false);

  // حالة إصدار حساب مصور مؤقت
  const [tempName, setTempName] = useState("");
  const [tempHours, setTempHours] = useState<number>(24);

  const [issuedCreds, setIssuedCreds] = useState<IssuedAccountCredentials | null>(null);

  const createPermMutation = trpc.productStudio.createPermanentPhotographer.useMutation({
    onSuccess: (res) => {
      setIssuedCreds({
        name: res.name,
        username: res.username,
        secret: permPassword,
        subtitle: "حساب مصوّر منتجات دائم (موجّه للاستوديو فقط)",
      });
      setPermName("");
      setPermUsername("");
      setPermPassword("");
      setPermTrusted(false);
      toast.success("تم إصدار حساب المصوّر الدائم بنجاح");
      void permListQuery.refetch();
    },
    onError: (err) => {
      toast.error(err.message || "تعذر إصدار حساب المصوّر الدائم");
    },
  });

  const toggleTrustedMutation = trpc.productStudio.setPhotographerAutoPublish.useMutation({
    onSuccess: (res) => {
      toast.success(
        res.trustedAutoPublish
          ? "تم تفعيل النشر الفوري للقطات المصوّر"
          : "تم تحويل لقطات المصوّر إلى طابور مراجعة المشرف",
      );
      void permListQuery.refetch();
    },
    onError: (err) => {
      toast.error(err.message || "تعذر تحديث حالة النشر الفوري للمصوّر");
    },
  });

  const createTempMutation = trpc.productStudio.createTemporaryStudioPhotographer.useMutation({
    onSuccess: (res) => {
      const durLabel =
        TEMP_DURATION_OPTIONS.find((o) => o.hours === tempHours)?.label ?? `${tempHours} ساعة`;
      setIssuedCreds({
        name: res.name,
        username: res.username,
        secret: res.code,
        subtitle: `حساب تصوير مؤقت صالح لمدة ${durLabel}`,
      });
      setTempName("");
      toast.success(`تم إصدار الحساب المؤقت (${durLabel})`);
      void tempListQuery.refetch();
    },
    onError: (err) => {
      toast.error(err.message || "تعذر إصدار الحساب المؤقت");
    },
  });

  const revokeTempMutation = trpc.productStudio.revokeTemporaryStudioPhotographer.useMutation({
    onSuccess: () => {
      toast.success("تم إلغاء الحساب المؤقت وإخلاء أقفال التصوير المرتبطة به");
      void tempListQuery.refetch();
    },
    onError: (err) => {
      toast.error(err.message || "تعذر إلغاء الحساب المؤقت");
    },
  });

  if (!isAdminOrOwner && !canListPerm.allowed && !canListTemp.allowed && !canCreateTemp.allowed) {
    return null;
  }

  const buildShareText = (creds: IssuedAccountCredentials) => {
    const h = typeof window !== "undefined" ? window.location.hostname.toLowerCase() : "";
    const baseOrigin =
      typeof window !== "undefined" && (h === "localhost" || h === "127.0.0.1")
        ? window.location.origin
        : "https://erp.alarabiya.online";
    const loginUrl = typeof window !== "undefined" ? `${baseOrigin}/catalog/image-studio` : "";
    return [
      `بيانات الدخول إلى استوديو صور المنتجات — مكتبة ومطبعة العربية (${creds.name}):`,
      creds.subtitle,
      ...(loginUrl ? [`رابط الاستوديو: ${loginUrl}`] : []),
      ...(companyCode ? [`رمز الشركة: ${companyCode}`] : []),
      `اسم المستخدم: ${creds.username}`,
      `كلمة المرور: ${creds.secret}`,
    ].join("\n");
  };

  const handleCopy = async (creds: IssuedAccountCredentials) => {
    try {
      await navigator.clipboard.writeText(buildShareText(creds));
      toast.success("تم نسخ بيانات الدخول إلى الحافظة");
    } catch {
      toast.info(`اسم المستخدم: ${creds.username} | كلمة المرور: ${creds.secret}`);
    }
  };

  const handleWhatsApp = (creds: IssuedAccountCredentials) => {
    const url = `https://wa.me/?text=${encodeURIComponent(buildShareText(creds))}`;
    window.open(url, "_blank", "noopener,noreferrer");
  };

  const handleCreatePermanent = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdminOrOwner || !createPermMutation) return;
    const resolvedBranch =
      permBranchId ??
      (me.data?.branchId != null ? Number(me.data.branchId) : null) ??
      (branchesQuery?.data?.[0]?.id != null ? Number(branchesQuery.data[0].id) : null);
    if (!resolvedBranch) {
      toast.error("يرجى اختيار الفرع المخصص لحساب المصوّر");
      return;
    }
    createPermMutation.mutate({
      name: permName.trim(),
      username: permUsername.trim().toLowerCase(),
      password: permPassword,
      branchId: resolvedBranch,
      mustChangePassword: permMustChange,
      trustedAutoPublish: permTrusted,
    });
  };

  const handleCreateTemp = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canCreateTemp.allowed || !createTempMutation) return;
    createTempMutation.mutate({
      name: tempName.trim(),
      hoursValid: tempHours,
    });
  };

  const permanentList = permListQuery?.data ?? [];
  const tempList = tempListQuery?.data ?? [];
  const branches = branchesQuery?.data ?? [];

  return (
    <div dir="rtl" className="space-y-4" data-testid="studio-photographers-management">
      {issuedCreds && (
        <div
          data-testid="issued-photographer-credentials"
          className="rounded-xl border border-primary/40 bg-primary/5 p-3.5 space-y-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-sm font-bold text-primary">
                تم تجهيز حساب «{issuedCreds.name}» (انسخ البيانات الآن)
              </p>
              <p className="text-xs text-muted-foreground">{issuedCreds.subtitle}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleCopy(issuedCreds)}
                className="gap-1.5"
              >
                <Copy aria-hidden strokeWidth={1.75} className="size-3.5" />
                <span>نسخ البيانات</span>
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => handleWhatsApp(issuedCreds)}
                className="gap-1.5"
              >
                <MessageCircle aria-hidden strokeWidth={1.75} className="size-3.5" />
                <span>إرسال واتساب</span>
              </Button>
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs sm:text-sm">
            <div className="rounded-lg border bg-background px-3 py-2">
              <span className="text-muted-foreground">اسم المستخدم: </span>
              <code className="font-mono font-bold select-all" dir="ltr">
                {issuedCreds.username}
              </code>
            </div>
            <div className="rounded-lg border bg-background px-3 py-2">
              <span className="text-muted-foreground">كلمة المرور: </span>
              <code className="font-mono font-bold select-all" dir="ltr">
                {issuedCreds.secret}
              </code>
            </div>
          </div>
        </div>
      )}

      {/* القسم الأول: حسابات المصورين الدائمين */}
      {(isAdminOrOwner || canListPerm.allowed) && (
        <Card className="border-border/70" data-testid="studio-permanent-photographers-card">
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-1">
                <CardTitle className="flex items-center gap-2 text-base">
                  <Camera aria-hidden strokeWidth={1.75} className="size-4 text-primary" />
                  <span>حسابات المصوّرين الدائمين (مخصّصة للاستوديو فقط)</span>
                </CardTitle>
                <CardDescription className="text-xs sm:text-sm">
                  حساب دائم يوجّه الموظف مباشرة إلى استوديو التصوير وقائمة المنتجات الناقصة دون إظهار المبيعات أو التكاليف أو ربط الباركود.
                </CardDescription>
              </div>
              <Badge variant="secondary" className="gap-1 text-xs">
                <UserCheck aria-hidden strokeWidth={1.75} className="size-3.5" />
                <span>دائم وموجّه</span>
              </Badge>
            </div>
          </CardHeader>

          <CardContent className="space-y-4">
            {isAdminOrOwner && (
              <form
                onSubmit={handleCreatePermanent}
                data-testid="create-permanent-photographer-form"
                className="rounded-xl border border-border/70 bg-muted/20 p-3.5 space-y-3"
              >
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                  <div className="space-y-1">
                    <Label htmlFor="perm-photo-name" className="text-xs">
                      اسم المصوّر
                    </Label>
                    <Input
                      id="perm-photo-name"
                      value={permName}
                      onChange={(e) => setPermName(e.target.value)}
                      placeholder="مثال: علي جاسم"
                      minLength={2}
                      maxLength={80}
                      className="h-10 text-xs sm:text-sm"
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor="perm-photo-username" className="text-xs">
                      اسم المستخدم للدخول
                    </Label>
                    <Input
                      id="perm-photo-username"
                      value={permUsername}
                      onChange={(e) => setPermUsername(e.target.value)}
                      placeholder="studio.ali"
                      dir="ltr"
                      minLength={3}
                      maxLength={40}
                      className="h-10 font-mono text-xs sm:text-sm"
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor="perm-photo-password" className="text-xs">
                      كلمة المرور (8 أحرف فأكثر)
                    </Label>
                    <Input
                      id="perm-photo-password"
                      type="text"
                      value={permPassword}
                      onChange={(e) => setPermPassword(e.target.value)}
                      placeholder="كلمة مرور واضحة"
                      dir="ltr"
                      minLength={8}
                      maxLength={128}
                      className="h-10 font-mono text-xs sm:text-sm"
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor="perm-photo-branch" className="text-xs">
                      الفرع
                    </Label>
                    <select
                      id="perm-photo-branch"
                      value={permBranchId ?? ""}
                      onChange={(e) =>
                        setPermBranchId(e.target.value ? Number(e.target.value) : null)
                      }
                      className="h-10 w-full rounded-md border border-input bg-background px-3 text-xs sm:text-sm"
                    >
                      {branches.length === 0 ? (
                        <option value="">اختر الفرع…</option>
                      ) : (
                        branches.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.name}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <div className="flex flex-wrap items-center gap-4 text-xs">
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <Switch checked={permTrusted} onCheckedChange={setPermTrusted} />
                      <span className="font-medium text-foreground">
                        مصوّر موثوق (نشر فوري للقطاته دون انتظار مراجعة)
                      </span>
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <Switch checked={permMustChange} onCheckedChange={setPermMustChange} />
                      <span className="text-muted-foreground">
                        إلزام بتغيير كلمة المرور عند أول دخول
                      </span>
                    </label>
                  </div>

                  <Button
                    type="submit"
                    disabled={
                      Boolean(createPermMutation?.isPending) ||
                      permName.trim().length < 2 ||
                      permUsername.trim().length < 3 ||
                      permPassword.length < 8
                    }
                    data-testid="btn-create-permanent-photographer"
                    className="h-10 gap-1.5 px-4 text-xs sm:text-sm font-semibold"
                  >
                    {createPermMutation?.isPending ? (
                      <Loader2 aria-hidden strokeWidth={1.75} className="size-4 animate-spin" />
                    ) : (
                      <UserPlus aria-hidden strokeWidth={1.75} className="size-4" />
                    )}
                    <span>إصدار حساب مصوّر دائم</span>
                  </Button>
                </div>
              </form>
            )}

            {permanentList.length > 0 ? (
              <div className="divide-y divide-border/60 rounded-xl border border-border/70">
                {permanentList.map((p) => (
                  <div
                    key={p.id}
                    data-testid={`permanent-photographer-row-${p.id}`}
                    className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-sm"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-foreground">{p.name}</span>
                        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs" dir="ltr">
                          {p.username}
                        </code>
                        {!p.isActive && (
                          <Badge variant="destructive" className="text-2xs">
                            معطّل
                          </Badge>
                        )}
                        {p.trustedAutoPublish ? (
                          <Badge variant="secondary" className="gap-1 text-2xs text-[var(--sem-pos)]">
                            <CheckCircle2 aria-hidden strokeWidth={1.75} className="size-3" />
                            <span>نشر فوري</span>
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="text-2xs">
                            يمر بطابور المراجعة
                          </Badge>
                        )}
                      </div>
                    </div>

                    {isAdminOrOwner && p.isActive && (
                      <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                        <ShieldCheck aria-hidden strokeWidth={1.75} className="size-3.5 text-primary" />
                        <span className="text-muted-foreground">مصوّر موثوق</span>
                        <Switch
                          checked={p.trustedAutoPublish}
                          disabled={Boolean(toggleTrustedMutation?.isPending)}
                          onCheckedChange={(checked) =>
                            toggleTrustedMutation?.mutate({
                              userId: p.id,
                              trustedAutoPublish: checked,
                            })
                          }
                        />
                      </label>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                لا يوجد حساب مصوّر منتجات دائم مسجّل حالياً.
              </p>
            )}
          </CardContent>
        </Card>
      )}

      {/* القسم الثاني: حسابات التصوير المؤقتة (مرنة المدة وتمر بطابور الاعتماد دائماً) */}
      {(canListTemp.allowed || canCreateTemp.allowed) && (
        <Card className="border-border/60" data-testid="studio-temp-photographer-card">
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-1">
                <CardTitle className="flex items-center gap-2 text-base">
                  <KeyRound aria-hidden strokeWidth={1.75} className="size-4 text-primary" />
                  <span>حسابات التصوير المؤقتة لحملات الجرد والتصوير</span>
                </CardTitle>
                <CardDescription className="text-xs sm:text-sm">
                  للمتعاون المؤقت؛ يفتح الاستوديو فقط، تمر لقطاته بطابور المراجعة دائماً، وينتهي تلقائياً بعد المدة المحددة.
                </CardDescription>
              </div>
              <Badge variant="outline" className="gap-1 text-xs">
                <Clock aria-hidden strokeWidth={1.75} className="size-3" />
                <span>ينتهي تلقائياً</span>
              </Badge>
            </div>
          </CardHeader>

          <CardContent className="space-y-4">
            {canCreateTemp.allowed && (
              <form onSubmit={handleCreateTemp} className="flex flex-col gap-2 sm:flex-row">
                <Input
                  value={tempName}
                  onChange={(e) => setTempName(e.target.value)}
                  aria-label="اسم المصوّر المؤقت"
                  placeholder="اسم المصوّر المؤقت (مثال: أحمد علي)"
                  className="h-10 flex-1 text-xs sm:text-sm"
                  minLength={3}
                  maxLength={80}
                />
                <select
                  value={tempHours}
                  onChange={(e) => setTempHours(Number(e.target.value))}
                  aria-label="مدة صلاحية الحساب المؤقت"
                  data-testid="temp-photographer-hours-select"
                  className="h-10 rounded-md border border-input bg-background px-3 text-xs sm:text-sm"
                >
                  {TEMP_DURATION_OPTIONS.map((opt) => (
                    <option key={opt.hours} value={opt.hours}>
                      صلاحية {opt.label}
                    </option>
                  ))}
                </select>
                <Button
                  type="submit"
                  disabled={Boolean(createTempMutation?.isPending) || tempName.trim().length < 3}
                  className="h-10 gap-1.5 px-4 text-xs sm:text-sm font-semibold"
                >
                  {createTempMutation?.isPending ? (
                    <Loader2 aria-hidden strokeWidth={1.75} className="size-4 animate-spin" />
                  ) : (
                    <UserPlus aria-hidden strokeWidth={1.75} className="size-4" />
                  )}
                  <span>إصدار حساب مؤقت</span>
                </Button>
              </form>
            )}

            {tempList.length > 0 && (
              <div className="space-y-2">
                <p className="text-xs font-medium text-muted-foreground">
                  الحسابات المؤقتة النشطة حالياً ({tempList.length})
                </p>
                <div className="divide-y divide-border/60 rounded-lg border border-border/60">
                  {tempList.map((item) => (
                    <div
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="font-medium truncate">{item.name}</div>
                        <div className="text-xs text-muted-foreground">
                          <code className="font-mono" dir="ltr">
                            {item.username}
                          </code>
                          {item.expiresAt && (
                            <>
                              {" "}
                              · ينتهي:{" "}
                              {new Date(item.expiresAt).toLocaleString("ar-IQ-u-nu-latn")}
                            </>
                          )}
                        </div>
                      </div>
                      {canRevokeTemp.allowed && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="text-destructive hover:text-destructive gap-1"
                          disabled={Boolean(revokeTempMutation?.isPending)}
                          onClick={() => revokeTempMutation?.mutate({ userId: item.id })}
                        >
                          <Trash2 aria-hidden strokeWidth={1.75} className="size-3.5" />
                          <span>إلغاء فوري</span>
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
