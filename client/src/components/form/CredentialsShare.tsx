import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { buildCredentialsMessage, whatsappLink } from "@/lib/credentialsMessage";
import { printCredentialsSlip80mm } from "@/lib/printing/credentialsSlip80mm";
import { INTERNAL_ORIGIN } from "@/lib/siteHosts";
import { AlertTriangle, CheckCircle2, CheckIcon, CopyIcon, MessageCircleIcon, Printer, XIcon } from "lucide-react";
import { useState } from "react";

export interface CredentialsShareProps {
  name: string;
  email: string;
  /** اسم المستخدم — معرّف دخول بديل/إضافي للبريد. */
  username?: string | null;
  password: string;
  phone?: string | null;
  /** تسمية الصلاحية بالعربية (مثل «كاشير»). */
  roleLabel?: string | null;
  /** اسم الفرع، أو فارغ ⇒ «كل الفروع». */
  branchName?: string | null;
  /** المسمّى الوظيفي. */
  jobTitle?: string | null;
  /** هل سيُجبَر على تغيير الكلمة عند أول دخول (يضبط نصّ التعليمات). */
  mustChangePassword?: boolean;
  /** مفتاح الدور (لا تسميته) — يحدّد **الدومين** المُرسَل: المندوب يعمل على تطبيق الدومين العام. */
  roleKey?: string | null;
  appUrl?: string;
  onClose?: () => void;
}

/** رابط الدخول المُرسَل للمستخدم الجديد: جميع حسابات الموظفين والمندوبين تدخل عبر دومين الشركة حصراً. */
function defaultAppUrl(_roleKey?: string | null): string {
  return INTERNAL_ORIGIN;
}

/**
 * بطاقة مشاركة بيانات حساب مستخدم جديد — تعرض معلوماته وبيانات دخوله، وتُرسلها جاهزةً
 * إلى رقمه على واتساب (رسالة فيها بيانات الدخول + معلوماته + تعليمات أوّلية)، أو تنسخ النصّ.
 */
export function CredentialsShare({
  name,
  email,
  username,
  password,
  phone,
  roleLabel,
  branchName,
  jobTitle,
  mustChangePassword = true,
  roleKey,
  appUrl,
  onClose,
}: CredentialsShareProps) {
  const [copied, setCopied] = useState(false);
  const resolvedUrl = appUrl ?? defaultAppUrl(roleKey);

  const message = buildCredentialsMessage({
    name,
    email,
    username,
    password,
    appUrl: resolvedUrl,
    roleLabel,
    branchName,
    jobTitle,
    mustChangePassword,
  });
  const waUrl = whatsappLink(phone, message);

  function openWhatsApp() {
    if (!waUrl) return;
    window.open(waUrl, "_blank", "noopener,noreferrer");
  }

  async function copyAll() {
    try {
      await navigator.clipboard.writeText(message);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // fallback: نسخ يدوي
    }
  }

  return (
    <Card className="border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)]">
      <CardHeader className="pb-2 flex flex-row items-center justify-between">
        <CardTitle className="text-base text-[var(--sem-pos)] inline-flex items-center gap-1">
          <CheckCircle2 aria-hidden className="size-4" /> تمّ إنشاء الحساب بنجاح
        </CardTitle>
        {onClose && (
          <Button variant="ghost" size="icon" className="h-6 w-6" onClick={onClose} aria-label="إغلاق">
            <XIcon aria-hidden className="h-4 w-4" />
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="rounded-xl border border-border/80 bg-[var(--macos-well-bg,var(--card))] p-3 font-mono text-sm space-y-1 text-right shadow-[var(--macos-well-shadow)]" dir="rtl">
          <div><span className="text-muted-foreground text-xs">الاسم: </span>{name}</div>
          {jobTitle?.trim() ? (
            <div><span className="text-muted-foreground text-xs">المسمّى: </span>{jobTitle}</div>
          ) : null}
          {roleLabel?.trim() ? (
            <div><span className="text-muted-foreground text-xs">الصلاحية: </span>{roleLabel}</div>
          ) : null}
          <div><span className="text-muted-foreground text-xs">الفرع: </span>{branchName?.trim() || "كل الفروع"}</div>
          {username?.trim() ? (
            <div><span className="text-muted-foreground text-xs">اسم المستخدم: </span><span dir="ltr">{username}</span></div>
          ) : null}
          {email?.trim() ? (
            <div><span className="text-muted-foreground text-xs">البريد: </span><span dir="ltr">{email}</span></div>
          ) : null}
          <div><span className="text-muted-foreground text-xs">كلمة المرور: </span><span dir="ltr" className="font-bold tracking-wider">{password}</span></div>
          <div><span className="text-muted-foreground text-xs">الرابط: </span><span dir="ltr">{resolvedUrl}</span></div>
          {mustChangePassword && (
            <p className="text-xs text-[var(--sem-warn)] mt-1 inline-flex items-center gap-1"><AlertTriangle aria-hidden className="size-3.5" /> سيُطلب تغيير كلمة المرور عند أول دخول (صالحة 72 ساعة)</p>
          )}
        </div>

        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={openWhatsApp}
            disabled={!waUrl}
            title={!waUrl ? "أضف رقم الهاتف أولاً لإرسال واتساب" : undefined}
            className="gap-1"
          >
            <MessageCircleIcon className="h-4 w-4 text-[var(--sem-pos)]" />
            إرسال واتساب
          </Button>

          <Button variant="outline" size="sm" onClick={copyAll} className="gap-1">
            {copied ? <CheckIcon className="h-4 w-4 text-[var(--sem-pos)]" /> : <CopyIcon className="h-4 w-4" />}
            {copied ? "تمّ النسخ!" : "نسخ الكل"}
          </Button>

          <Button
            variant="outline"
            size="sm"
            data-testid="btn-print-80mm-credentials-slip"
            onClick={() =>
              printCredentialsSlip80mm({
                employeeName: name,
                roleLabel,
                branchName,
                loginUrl: resolvedUrl,
                username,
                email,
                password,
                mustChangePassword,
              })
            }
            className="gap-1"
          >
            <Printer className="h-4 w-4" />
            طباعة قصاصة 80مم
          </Button>
        </div>

        {!waUrl && (
          <p className="text-xs text-[var(--sem-warn)]">
            لا يوجد رقم هاتف لهذا المستخدم — أضفه في «البيانات الوظيفية» لتفعيل إرسال الواتساب (يبقى بإمكانك «نسخ الكل»).
          </p>
        )}
      </CardContent>
    </Card>
  );
}
