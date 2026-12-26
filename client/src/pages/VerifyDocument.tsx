import { useState } from "react";
import { Link, useRoute, useSearch, useLocation } from "wouter";
import {
  CheckCircle2,
  ShieldCheck,
  AlertTriangle,
  FileText,
  Calendar,
  DollarSign,
  Building2,
  Tag,
  Search,
  User,
} from "lucide-react";
import { trpc } from "@/lib/trpc";
import { fmt, D } from "@/lib/money";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { ACTION_LABELS } from "@shared/actionLabels";
import { docTypeLabel } from "@shared/barcodeTypes";
import { invoiceStatusBadgeVariant, invoiceStatusLabel } from "@shared/invoiceStatus";
import { orderStatusBadgeVariant, orderStatusLabel } from "@shared/onlineOrderStatus";
import { workOrderStatusLabel } from "@shared/workOrderStatus";
import { purchaseOrderStatusLabel } from "@shared/purchaseOrderEventType";
import { CONSIGNMENT_VERIFICATION_STATUS_LABELS } from "@shared/terms";

const CONSIGNMENT_STATUS_AR: Record<string, string> = CONSIGNMENT_VERIFICATION_STATUS_LABELS;

function getDocumentStatusBadge(docType?: string, status?: string | null) {
  if (!status) return null;

  if (docType === "INV") {
    if (status === "RETURNED") {
      return { label: "مرتجعة بالكامل", variant: "destructive" as const };
    }
    return {
      label: invoiceStatusLabel(status),
      variant: invoiceStatusBadgeVariant(status),
    };
  }

  if (docType === "ORD") {
    return {
      label: orderStatusLabel(status),
      variant: orderStatusBadgeVariant(status),
    };
  }

  if (docType === "WO") {
    if (status === "CANCELLED") {
      return { label: workOrderStatusLabel(status), variant: "destructive" as const };
    }
    const isCompleted = status === "READY" || status === "DELIVERED";
    return {
      label: workOrderStatusLabel(status),
      variant: isCompleted ? ("success" as const) : ("secondary" as const),
    };
  }

  if (docType === "PO") {
    const isCancelledPo = status === "CANCELLED";
    return {
      label: purchaseOrderStatusLabel(status),
      variant: isCancelledPo ? ("destructive" as const) : ("secondary" as const),
    };
  }

  if (docType === "CN") {
    const isBad = status === "CANCELLED" || status === "RETURNED";
    return {
      label: CONSIGNMENT_STATUS_AR[status] ?? status,
      variant: isBad ? ("destructive" as const) : ("secondary" as const),
    };
  }

  return {
    label: status,
    variant: "outline" as const,
  };
}

export default function VerifyDocument(props?: { params?: { id?: string } }) {
  const [match, routeParams] = useRoute("/verify/:id");
  const searchStr = useSearch();
  const searchParams = new URLSearchParams(searchStr);
  const [, setLocation] = useLocation();

  const decodePathPart = (val: string) => {
    try {
      return decodeURIComponent(val);
    } catch {
      return val;
    }
  };
  const routeId = props?.params?.id
    ? decodePathPart(props.params.id)
    : match && routeParams?.id
      ? decodePathPart(routeParams.id)
      : "";
  const rawInput = (
    routeId ||
    searchParams.get("ref") ||
    searchParams.get("id") ||
    searchParams.get("payload") ||
    searchParams.get("p") ||
    searchParams.get("number") ||
    ""
  ).trim();

  let docIdentifier = rawInput;
  if (
    docIdentifier.startsWith("http://") ||
    docIdentifier.startsWith("https://") ||
    docIdentifier.startsWith("/verify")
  ) {
    try {
      const u = new URL(
        docIdentifier,
        typeof window !== "undefined" ? window.location.origin : "https://alarabiya.online",
      );
      const qVal =
        u.searchParams.get("ref") ||
        u.searchParams.get("id") ||
        u.searchParams.get("payload") ||
        u.searchParams.get("p") ||
        u.searchParams.get("number");

      if (qVal) {
        docIdentifier = qVal.trim();
      } else {
        const segments = u.pathname.split("/").filter(Boolean);
        const verifyIdx = segments.indexOf("verify");
        if (verifyIdx !== -1 && segments[verifyIdx + 1]) {
          docIdentifier = decodePathPart(segments[verifyIdx + 1]).trim();
        }
      }
    } catch {
      // ignore invalid URL
    }
  }

  const [manualCode, setManualCode] = useState("");

  const handleManualSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = manualCode.trim();
    if (!clean) return;
    setLocation(`/verify/${encodeURIComponent(clean)}`);
  };

  // 3. استدعاء tRPC للتحقق العام
  const q = trpc.barcode.verify.useQuery(
    { payload: docIdentifier },
    { enabled: docIdentifier.length > 0 },
  );

  const statusBadge = getDocumentStatusBadge(q.data?.docType, q.data?.status);
  const isSignedQrFormat = docIdentifier.split("|").length >= 6;
  const branchName =
    q.data && "branchName" in q.data && typeof q.data.branchName === "string"
      ? q.data.branchName
      : undefined;

  return (
    <div className="min-h-screen bg-gradient-to-b from-background to-muted/30 p-4 md:p-8" dir="rtl">
      <div className="mx-auto max-w-md space-y-6 pt-6">
        {/* ترويسة المنشأة الرسمية */}
        <div className="text-center space-y-2.5">
          <div className="mx-auto inline-flex h-20 items-center justify-center rounded-2xl border border-border/70 bg-white px-4 py-2 shadow-sm">
            <img
              src="/logo.png"
              alt="شعار مكتبة ومطبعة العربية"
              className="h-full w-auto object-contain"
              draggable={false}
            />
          </div>
          <h2 className="text-xl font-black">مكتبة ومطبعة العربية</h2>
          <p className="text-xs text-muted-foreground">بوابة التحقق الرقمي من أصالة المستندات والفواتير</p>
        </div>

        {!docIdentifier ? (
          /* حالة 1: لا يوجد رمز أو معرّف مدخل */
          <Card className="text-center border-border/60 shadow-sm">
            <CardContent className="space-y-4 pt-6">
              <div className="mx-auto flex size-20 items-center justify-center rounded-[22px] border border-[#0A6B53]/15 bg-gradient-to-b from-white to-[#EEF5F2] p-2.5 shadow-[0_12px_28px_-12px_rgba(10,107,83,0.28)] dark:border-white/10 dark:from-white/10 dark:to-white/5">
                <img
                  src="/icons/home/statutoryAccounting.webp"
                  alt=""
                  aria-hidden="true"
                  className="size-full object-contain drop-shadow-2xs"
                  draggable={false}
                />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-bold">لا يوجد رمز تحقق</h3>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  امسح رمز QR المطبوع على الفاتورة أو الإيصال بكاميرا الهاتف للتحقق الفوري، أو الصق رمز التحقق الرقمي الموقّع من QR أدناه.
                </p>
              </div>

              {/* نموذج إدخال رمز التحقق الموقّع من QR */}
              <form onSubmit={handleManualSearch} className="flex gap-2 pt-2">
                <UnifiedSearchInput
                  dir="auto"
                  debounceMs={0}
                  placeholder="الصق رابط أو رمز التحقق الموقّع من QR..."
                  value={manualCode}
                  onChange={setManualCode}
                  onScan={(code) => {
                    const clean = code.trim();
                    if (clean) setLocation(`/verify/${encodeURIComponent(clean)}`);
                  }}
                  className="flex-1"
                  inputClassName={manualCode ? "text-xs font-mono" : "text-xs"}
                />
                <button
                  type="submit"
                  disabled={!manualCode.trim()}
                  className="px-4 py-2 text-xs font-bold rounded-lg bg-[#0A6B53] text-white hover:bg-[#085743] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0A6B53] disabled:opacity-50 transition-colors inline-flex items-center gap-1.5 shadow-2xs"
                >
                  <Search className="size-3.5" />
                  <span>تحقق</span>
                </button>
              </form>

              <div className="rounded-lg border border-border/60 bg-muted/30 p-2.5 text-xs text-muted-foreground leading-relaxed">
                هل لديك رقم طلب متجر فقط؟ التحقق العام يتطلب رمز QR الموقّع لحماية خصوصية الزبائن. يمكنك متابعة طلباتك عبر{" "}
                <Link href="/store" className="font-bold text-[#0A6B53] hover:underline dark:text-[#6EE7B7]">
                  المتجر الإلكتروني
                </Link>
                .
              </div>
            </CardContent>
          </Card>
        ) : q.isLoading ? (
          /* حالة 2: جارٍ التحقق من المستند والسجلات */
          <Card className="text-center border-border/60 shadow-sm">
            <CardContent className="space-y-3 py-8">
              <div className="mx-auto size-9 animate-spin rounded-full border-4 border-[#0A6B53] border-t-transparent" />
              <div className="space-y-1">
                <p className="text-sm font-bold text-foreground">{ACTION_LABELS.verifying}</p>
                <p className="text-xs text-muted-foreground">جارٍ مطابقة التوقيع الرقمي والسجلات المركزية…</p>
              </div>
            </CardContent>
          </Card>
        ) : q.data?.valid ? (
          /* حالة 3: المستند أصيل ومعتمد بنجاح */
          <Card className="border-[var(--sem-pos)]/30 shadow-lg relative overflow-hidden">
            <div className="absolute top-0 inset-x-0 h-1.5 bg-[var(--sem-pos)]" />
            <CardContent className="space-y-5 pt-6">
              <div className="flex items-center gap-3">
                <div className="size-10 rounded-full bg-[var(--sem-pos-bg)] text-[var(--sem-pos)] flex items-center justify-center shrink-0">
                  <CheckCircle2 className="size-6" />
                </div>
                <div>
                  <h2 className="text-base font-extrabold text-[var(--sem-pos)]">وثيقة أصلية ومعتمدة</h2>
                  <p className="text-xs text-muted-foreground">تم التحقق من صحة المستند وسجلاته بنجاح</p>
                </div>
              </div>

              <div className="divide-y divide-border/60 rounded-xl border bg-muted/20 p-3 text-sm space-y-2.5">
                {/* نوع المستند */}
                <div className="flex items-center justify-between pt-1">
                  <span className="flex items-center gap-2 text-xs text-muted-foreground">
                    <FileText className="size-3.5" /> نوع المستند
                  </span>
                  <span className="font-bold">
                    {docTypeLabel(q.data.docType)}
                  </span>
                </div>

                {/* رقم المستند */}
                <div className="flex items-center justify-between pt-2">
                  <span className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Tag className="size-3.5" /> رقم المستند
                  </span>
                  <span className="font-mono font-bold" dir="ltr">
                    {q.data.number}
                  </span>
                </div>

                {/* تاريخ الإصدار */}
                {q.data.date && (
                  <div className="flex items-center justify-between pt-2">
                    <span className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Calendar className="size-3.5" /> تاريخ الإصدار
                    </span>
                    <span className="font-mono text-xs" dir="ltr">
                      {q.data.date}
                    </span>
                  </div>
                )}

                {/* المبلغ الإجمالي بالدينار العراقي */}
                {q.data.amount && D(q.data.amount).greaterThan(0) && (
                  <div className="flex items-center justify-between pt-2">
                    <span className="flex items-center gap-2 text-xs text-muted-foreground">
                      <DollarSign className="size-3.5" /> المبلغ الإجمالي
                    </span>
                    <span className="font-bold text-primary font-mono" dir="ltr">
                      {fmt(q.data.amount)} د.ع
                    </span>
                  </div>
                )}

                {/* الفرع المُصدِر (بالاسم فقط دون كشف معرف رقمي داخلي) */}
                {branchName && (
                  <div className="flex items-center justify-between pt-2">
                    <span className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Building2 className="size-3.5" /> الفرع المُصدِر
                    </span>
                    <span className="text-xs font-medium">{branchName}</span>
                  </div>
                )}

                {/* حالة المستند */}
                {statusBadge && (
                  <div className="flex items-center justify-between pt-2">
                    <span className="flex items-center gap-2 text-xs text-muted-foreground">
                      <ShieldCheck className="size-3.5" /> حالة المستند
                    </span>
                    <Badge variant={statusBadge.variant}>
                      {statusBadge.label}
                    </Badge>
                  </div>
                )}

                {/* اسم العميل / المستلم إن وُجد */}
                {q.data.customerName && (
                  <div className="flex items-center justify-between pt-2">
                    <span className="flex items-center gap-2 text-xs text-muted-foreground">
                      <User className="size-3.5" /> العميل / المستلم
                    </span>
                    <span className="text-xs font-medium">{q.data.customerName}</span>
                  </div>
                )}
              </div>

              {/* شريط الضمان والتأكيد */}
              <div className="rounded-lg bg-[var(--sem-pos-bg)]/60 border border-[var(--sem-pos)]/20 p-2.5 text-center text-[11px] text-[var(--sem-pos)] font-medium leading-relaxed">
                هذه الوثيقة صادرة رسمياً من مكتبة ومطبعة العربية وسجلاتها الإلكترونية مطابقة للنظام المركزي.
              </div>
            </CardContent>
          </Card>
        ) : (
          /* حالة 4: تعذّر أو فشل التحقق من صحة المستند (Verbatim: فشل التحقق من صحة الوثيقة) */
          <Card className="border-destructive/30 shadow-lg text-center">
            <CardContent className="space-y-4 pt-6">
              <div className="mx-auto size-12 rounded-full bg-destructive/10 text-destructive flex items-center justify-center">
                <AlertTriangle className="size-7" />
              </div>
              <div className="space-y-2">
                <h2 className="text-base font-extrabold text-destructive">
                  {q.data?.status ? "وثيقة ملغاة أو مرتجعة" : "فشل التحقق من صحة الوثيقة"}
                </h2>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {q.data?.status
                    ? `هذا المستند (${q.data.number ?? docIdentifier}) مسجل في النظام ولكنه غير سارٍ حالياً.`
                    : !isSignedQrFormat
                      ? "هذا الرمز غير مرفق بتوقيع الفاتورة العام؛ يتطلب استعراض تفاصيل أوامر الشغل وعروض الأسعار تسجيل دخول الموظف المختص لحماية خصوصية الزبائن."
                      : "تعذّر مطابقة التوقيع الرقمي المرفق برمز QR. تأكد من مسح الرمز كاملاً من المستند الأصلي دون اقتصاص."}
                </p>
                {q.data?.status && statusBadge && (
                  <div className="flex items-center justify-center gap-2 pt-1">
                    <span className="text-xs text-muted-foreground">{docTypeLabel(q.data.docType)}:</span>
                    <Badge variant={statusBadge.variant}>{statusBadge.label}</Badge>
                  </div>
                )}
              </div>
              <div className="rounded-lg bg-muted/40 p-2 text-xs text-muted-foreground font-mono break-all" dir="ltr">
                {docIdentifier.length > 80 ? docIdentifier.slice(0, 80) + "…" : docIdentifier}
              </div>

              {!q.data?.status && !isSignedQrFormat && (
                <div className="rounded-lg border border-border/60 bg-muted/30 p-2.5 text-xs text-muted-foreground leading-relaxed">
                  لمتابعة حالة طلب من المتجر باستخدام رقم الطلب، انتقل مباشرة إلى{" "}
                  <Link href="/store" className="font-bold text-primary hover:underline">
                    المتجر الإلكتروني
                  </Link>
                  .
                </div>
              )}

              {/* إمكانية فحص رمز QR آخر */}
              <form onSubmit={handleManualSearch} className="flex gap-2 pt-2">
                <UnifiedSearchInput
                  dir="auto"
                  debounceMs={0}
                  placeholder="الصق رابط أو رمز التحقق الموقّع من QR..."
                  value={manualCode}
                  onChange={setManualCode}
                  onScan={(code) => {
                    const clean = code.trim();
                    if (clean) setLocation(`/verify/${encodeURIComponent(clean)}`);
                  }}
                  className="flex-1"
                  inputClassName={manualCode ? "text-xs font-mono" : "text-xs"}
                />
                <button
                  type="submit"
                  disabled={!manualCode.trim()}
                  className="px-4 py-2 text-xs font-bold rounded-lg bg-[#0A6B53] text-white hover:bg-[#085743] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0A6B53] disabled:opacity-50 transition-colors inline-flex items-center gap-1.5"
                >
                  <Search className="size-3.5" />
                  <span>فحص</span>
                </button>
              </form>
            </CardContent>
          </Card>
        )}

        <div className="text-center text-[11px] text-muted-foreground">
          جميع الحقوق محفوظة © {new Date().getFullYear()} — مكتبة العربية للطباعة والقرطاسية
        </div>
      </div>
    </div>
  );
}
