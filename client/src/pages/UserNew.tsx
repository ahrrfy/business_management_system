import { ACTION_LABELS } from "@shared/actionLabels";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/PageHeader";
import { CredentialsShare } from "@/components/form/CredentialsShare";
import {
  AccountFields,
  accountPermsPayload,
  emptyAccountValue,
  validateAccount,
  type AccountFieldsValue,
} from "@/components/form/AccountFields";
import { trpc } from "@/lib/trpc";
import { useSaveShortcuts } from "@/hooks/useSaveShortcuts";
import { useUnsavedGuard } from "@/hooks/useUnsavedGuard";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { ROLE_OPTIONS } from "@/lib/roles";

export default function UserNew() {
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();

  const [account, setAccount] = useState<AccountFieldsValue>(emptyAccountValue);
  const patch = (p: Partial<AccountFieldsValue>) => setAccount((a) => ({ ...a, ...p }));
  // لقطة القيم «غير المعدَّلة يدوياً» (تتحرّك مع افتراضي الفرع التلقائي أدناه) — أساس حارس فقد
  // البيانات؛ لا تُقارَن الحالة الخام بـemptyAccountValue الثابتة كي لا يُنذر الحارس زوراً بمجرّد
  // امتلاء فرع المستخدم تلقائياً.
  const baselineRef = useRef<AccountFieldsValue>(emptyAccountValue);
  const [error, setError] = useState("");
  const [createdInfo, setCreatedInfo] = useState<{
    name: string; email: string; username?: string; password: string; phone?: string;
    roleLabel?: string; roleKey?: string | null; branchName?: string | null; jobTitle?: string | null; mustChangePassword?: boolean;
  } | null>(null);

  const branches = trpc.branches.list.useQuery();
  const rolesQ = trpc.roles.list.useQuery();
  const customRoles = rolesQ.data?.custom ?? [];

  // افتراضي: فرع المستخدم الحالي (يُقرأ من السياق حين يتوفر).
  const me = trpc.auth.me?.useQuery?.();
  useEffect(() => {
    if (me?.data?.branchId && account.branchId === "") {
      setAccount((a) => ({ ...a, branchId: me.data!.branchId as number }));
      // يُحدَّث الأساس بنفس التصحيح (لا حالة المستخدم الحيّة) — تلقائي لا تعديل يدوي.
      baselineRef.current = { ...baselineRef.current, branchId: me.data!.branchId as number };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me?.data]);

  const isDirty = JSON.stringify(account) !== JSON.stringify(baselineRef.current);
  // الحارس يُعطَّل بعد النجاح (شاشة مشاركة بيانات الدخول) — لا داعي للتحذير من فقد بياناتٍ حُفظت فعلاً.
  // createdInfo (لا مرجع) يكفي: الحقول نفسها لا تتغيّر بعد النجاح، والشاشة تعرض بطاقة المشاركة بدلاً
  // من النموذج (JSX مبكر أدناه) فلا يبقى الحارس مسجَّلاً على نموذجٍ غير معروض أصلاً.
  useUnsavedGuard(isDirty && !createdInfo);

  const create = trpc.users.create.useMutation({
    onSuccess: (_, vars) => {
      utils.users.list.invalidate();
      setCreatedInfo({
        name: vars.name,
        email: vars.email ?? "",
        username: vars.username ?? undefined,
        password: vars.password,
        phone: vars.phone ?? undefined,
        roleLabel: vars.customRoleId
          ? (customRoles.find((r: any) => Number(r.id) === vars.customRoleId)?.label ?? "دور مخصّص")
          : (ROLE_OPTIONS.find((r) => r.value === vars.role)?.label ?? vars.role),
        // مفتاح الدور يحدّد دومين رابط الدعوة (المندوب ⇒ تطبيق الدومين العام).
        roleKey: vars.customRoleId ? null : vars.role,
        branchName: vars.branchId ? branches.data?.find((b: any) => b.id === vars.branchId)?.name ?? null : null,
        jobTitle: vars.jobTitle ?? null,
        mustChangePassword: vars.mustChangePassword,
      });
    },
    onError: (e) => setError(e.message),
  });

  /** تفريغ النموذج لإضافة مستخدم آخر (من بطاقة المشاركة بعد النجاح). */
  function resetForm() {
    setAccount({ ...emptyAccountValue, branchId: (me?.data?.branchId as number) ?? "" });
    setError("");
  }

  function buildAndSubmit() {
    setError("");
    if (!account.name.trim()) { setError("الاسم مطلوب."); return; }
    const v = validateAccount(account);
    if (v) {
      setError(v);
      return;
    }
    // النجاح يعرض بطاقة المشاركة (CredentialsShare) عبر onSuccess — لا تنقّل هنا (يُخفي البطاقة).
    create.mutate({
      email: account.email.trim().toLowerCase() || undefined,
      username: account.username.trim().toLowerCase() || undefined,
      password: account.password,
      name: account.name.trim(),
      role: account.role,
      customRoleId: account.customRoleId ?? undefined,
      branchId: account.branchId === "" ? null : Number(account.branchId),
      phone: account.phone.trim() || null,
      jobTitle: account.jobTitle.trim() || null,
      hiredAt: account.hiredAt || null,
      permissionsOverride: accountPermsPayload(account),
      mustChangePassword: account.mustChangePassword,
      operationPolicy: account.operationPolicy ?? null,
      operationalCaps: account.operationalCaps ?? null,
      accessExpiryDate: account.accessExpiryDate || null,
      linkEmployeeId: account.linkEmployeeId ?? null,
    });
  }

  // Ctrl/⌘+S ⇒ حفظ. بلا onCancel/Esc عمداً — AccountFields مكتظّ بـ<select> أصلية (الدور/الفرع)
  // وEsc يتعارض مع إغلاقها (نفس تحذير الهوك). يبقى فعّالاً حتى بعد النجاح (createdInfo) — الحفظ
  // حينها لا معنى له فعلياً لأن الحقول مخفية خلف بطاقة المشاركة، فلا ضرر من تفعيله دائماً.
  useSaveShortcuts({ onSave: () => buildAndSubmit(), enabled: !create.isPending });

  // عرض بطاقة المشاركة بعد الإنشاء
  if (createdInfo) {
    return (
      <div className="space-y-4 max-w-2xl">
        <PageHeader title="إضافة مستخدم" backHref="/users" backLabel="رجوع للقائمة" />
        <CredentialsShare
          name={createdInfo.name}
          email={createdInfo.email}
          username={createdInfo.username}
          password={createdInfo.password}
          phone={createdInfo.phone}
          roleLabel={createdInfo.roleLabel}
          branchName={createdInfo.branchName}
          jobTitle={createdInfo.jobTitle}
          mustChangePassword={createdInfo.mustChangePassword}
          roleKey={createdInfo.roleKey}
          onClose={() => navigate("/users")}
        />
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => { setCreatedInfo(null); resetForm(); }}>إضافة مستخدم آخر</Button>
          <Link href="/users"><Button>العودة للقائمة</Button></Link>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader title="إضافة مستخدم" backHref="/users" backLabel="رجوع للقائمة" />

      {/* عنصر نموذج حقيقي يلفّ حقول الحفظ الفعلية (كان غائباً — يمنع حفظ متصفح/تعبئة تلقائية ويكسر
          دلالة Enter-to-submit، نمط UserEdit.tsx). AccountFields مكوّن مشترك خارج ملكيتي (يُستعمله
          أيضاً EmployeeNew) فيُلَفّ من هنا لا يُعدَّل هو نفسه. */}
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); buildAndSubmit(); }}>
        <AccountFields
          value={account}
          onChange={patch}
          showName
          showJobData
          operationEditor
        />

        {error && <p className="text-sm text-destructive">{error}</p>}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            {/* type="submit" وبلا onClick مباشر — onSubmit في <form> وحده مصدر الإرسال. */}
            <Button type="submit" disabled={create.isPending}>
              {create.isPending ? ACTION_LABELS.saving : "حفظ المستخدم"}
            </Button>
            <Link href="/users"><Button type="button" variant="ghost">إلغاء</Button></Link>
            <span className="text-xs text-muted-foreground">
              بعد الحفظ تظهر بطاقة لمشاركة بيانات الدخول عبر واتساب أو نسخها.
            </span>
          </div>

          {/* ما تملكه شاشة التعديل ولا تملكه هذه — يُسمّى في درج مدمج بدل بطاقة ضخمة دائمة. */}
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none rounded-md border border-border bg-muted/30 px-2.5 py-1 font-medium text-foreground hover:bg-muted/60">
              ⓘ ما يتاح بعد الإنشاء (من شاشة التعديل)
            </summary>
            <Card className="mt-2 max-w-xl">
              <CardContent className="p-3 space-y-1.5 text-xs text-muted-foreground">
                <p>يمكنك ضبط الصلاحيات والسقوف المالية الفردية أعلاه عند الإنشاء، ويدار ما يلي من شاشة تعديل المستخدم بعد الحفظ:</p>
                <ul className="list-disc ps-4 space-y-1">
                  <li><span className="text-foreground font-medium">صفة «مالك النظام»:</span> يمنحها مالكٌ قائم وحده من شاشة التعديل.</li>
                  <li><span className="text-foreground font-medium">إصدار رمز استعادة كلمة المرور:</span> كلمة المرور هنا تُسلَّم مباشرةً في بطاقة المشاركة بعد الحفظ؛ الرمز لاحقاً لمن نسيها.</li>
                  <li><span className="text-foreground font-medium">إبطال الجلسات وتصفير المصادقة الثنائية:</span> بعد أول دخول للحساب.</li>
                  <li><span className="text-foreground font-medium">تعطيل الحساب أو حذفه نهائياً:</span> يُنشأ الحساب مفعّلاً، والحذف مشروطٌ بخلوّه من أي نشاط.</li>
                  <li><span className="text-foreground font-medium">لوحة «الأثر الفعليّ» لهذا الحساب:</span> تُقرأ من الحساب المحفوظ.</li>
                </ul>
              </CardContent>
            </Card>
          </details>
        </div>
      </form>
    </div>
  );
}
