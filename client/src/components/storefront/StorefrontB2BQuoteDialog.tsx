import React, { useMemo, useRef, useState } from "react";
import { Building2, Check, Copy, FileCheck2, Loader2, MessageCircle, Phone, Send } from "lucide-react";
import { GOVERNORATES } from "@shared/governorates";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { TurnstileWidget } from "@/components/storefront/TurnstileWidget";
import {
  STORE_B2B_PHONE,
  STORE_ORDERS_PHONE,
  STORE_SOCIAL_PRIMARY,
  STORE_SOCIAL_SECONDARY,
  toIraqiWhatsAppDigits,
} from "@/components/storefront/storefrontCatalogModel";
import { summarizeStorefrontCustomization } from "@/components/storefront/storefrontCustomizationModel";
import { trpc } from "@/lib/trpc";

export type B2BQuoteRequestType = "BULK" | "CUSTOM_PRINT" | "BUSINESS" | "GENERAL";
export type B2BQuoteContactPreference = "PHONE" | "WHATSAPP";

export interface B2BQuoteCartLineInput {
  cartKey: string;
  productUnitId: number;
  name: string;
  qty: number;
  price: string | number;
  variantLabel?: string;
  unitName?: string;
  customization?: unknown;
}

export interface StorefrontB2BQuoteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  cartLines: B2BQuoteCartLineInput[];
  orderingEnabled?: boolean;
  turnstileSiteKey?: string | null;
}

interface QuoteRequestSuccessState {
  requestNumber: string;
  guestTrackingToken: string | null;
  guestTrackingExpiresAt: Date | string | null;
}

const REQUEST_TYPE_OPTIONS: ReadonlyArray<{ value: B2BQuoteRequestType; label: string }> = [
  { value: "BUSINESS", label: "تجهيز شركات ومؤسسات" },
  { value: "BULK", label: "كميات وجملة" },
  { value: "CUSTOM_PRINT", label: "طباعة وتخصيص شعارات" },
  { value: "GENERAL", label: "استفسار تسعير عام" },
];

function createClientRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `sq-${crypto.randomUUID()}`;
  }
  return `sq-${Date.now()}-${Math.floor(Math.random() * 1_000_000_000)}`;
}

export const MAX_B2B_QUOTE_DISTINCT_UNITS = 30;
export const MAX_B2B_QUOTE_UNIT_QUANTITY = 10_000;
export const MAX_B2B_QUOTE_CUSTOM_ATTACHMENTS = 30;
export const MAX_B2B_QUOTE_ATTACHMENT_SUMMARY_CHARS = 300;

export interface B2BQuoteCustomizationAssetInput {
  productUnitId: number;
  quantity: number;
  summary?: string;
  logoAssetKey?: string;
  previewAssetKey?: string;
}

function normalizeLocaleDigits(raw: string): string {
  return raw
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

export function aggregateB2BQuoteLines(
  cartLines: ReadonlyArray<B2BQuoteCartLineInput>,
): Array<{ productUnitId: number; quantity: number }> {
  const byUnit = new Map<number, number>();
  for (const line of cartLines) {
    const unitId = Math.floor(Number(line.productUnitId));
    const qty = Math.floor(Number(line.qty));
    if (!Number.isSafeInteger(unitId) || unitId <= 0 || qty <= 0) continue;
    byUnit.set(unitId, (byUnit.get(unitId) ?? 0) + qty);
  }
  return Array.from(byUnit.entries()).map(([productUnitId, quantity]) => ({
    productUnitId,
    quantity,
  }));
}

function summarizeCartCustomizationText(customization: unknown): string | null {
  if (!customization || typeof customization !== "object") return null;
  const record = customization as {
    values?: Record<string, string>;
  };
  const base = summarizeStorefrontCustomization(customization as never);
  if (base) return base;
  if (!record.values) return null;
  const fallback = Object.entries(record.values)
    .map(([, v]) => (typeof v === "string" ? v.trim() : ""))
    .filter(Boolean)
    .join(" • ");
  return fallback || null;
}

function describeB2BCartLineCustomization(customization: unknown): string | null {
  if (!customization || typeof customization !== "object") return null;
  const record = customization as {
    logoAssetKey?: string;
    previewAssetKey?: string;
  };
  const textSummary = summarizeCartCustomizationText(customization);
  const logoKey = typeof record.logoAssetKey === "string" ? record.logoAssetKey.trim() : "";
  const previewKey =
    typeof record.previewAssetKey === "string" ? record.previewAssetKey.trim() : "";
  const parts = [
    textSummary,
    logoKey ? "شعار مرفوع" : null,
    previewKey ? "معاينة تصميم معتمدة" : null,
  ].filter((p): p is string => Boolean(p));
  return parts.length > 0 ? parts.join(" • ") : null;
}

export function extractB2BCartCustomizationAssets(
  cartLines: ReadonlyArray<B2BQuoteCartLineInput>,
): B2BQuoteCustomizationAssetInput[] {
  const result: B2BQuoteCustomizationAssetInput[] = [];
  for (const line of cartLines) {
    const unitId = Math.floor(Number(line.productUnitId));
    const qty = Math.floor(Number(line.qty));
    if (!Number.isSafeInteger(unitId) || unitId <= 0 || qty <= 0) continue;
    if (!line.customization || typeof line.customization !== "object") continue;
    const record = line.customization as {
      logoAssetKey?: string;
      previewAssetKey?: string;
    };
    const logoAssetKey =
      typeof record.logoAssetKey === "string" && record.logoAssetKey.trim().length > 0
        ? record.logoAssetKey.trim()
        : undefined;
    const previewAssetKey =
      typeof record.previewAssetKey === "string" && record.previewAssetKey.trim().length > 0
        ? record.previewAssetKey.trim()
        : undefined;
    if (!logoAssetKey && !previewAssetKey) continue;
    const summary =
      summarizeCartCustomizationText(line.customization)?.slice(
        0,
        MAX_B2B_QUOTE_ATTACHMENT_SUMMARY_CHARS,
      ) || undefined;
    result.push({
      productUnitId: unitId,
      quantity: qty,
      ...(summary ? { summary } : {}),
      ...(logoAssetKey ? { logoAssetKey } : {}),
      ...(previewAssetKey ? { previewAssetKey } : {}),
    });
  }
  return result;
}

export default function StorefrontB2BQuoteDialog({
  open,
  onOpenChange,
  cartLines,
  orderingEnabled = true,
  turnstileSiteKey = null,
}: StorefrontB2BQuoteDialogProps) {
  const hasCustomItems = useMemo(
    () => cartLines.some((l) => Boolean(describeB2BCartLineCustomization(l.customization))),
    [cartLines],
  );

  const [requestType, setRequestType] = useState<B2BQuoteRequestType>(
    hasCustomItems ? "CUSTOM_PRINT" : "BUSINESS",
  );
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [companyName, setCompanyName] = useState("");
  const [governorate, setGovernorate] = useState("baghdad");
  const [contactPreference, setContactPreference] = useState<B2BQuoteContactPreference>("WHATSAPP");
  const [note, setNote] = useState("");
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileResetKey, setTurnstileResetKey] = useState(0);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<QuoteRequestSuccessState | null>(null);
  const [copiedField, setCopiedField] = useState<"number" | "token" | null>(null);
  const [isSubmittingLocal, setIsSubmittingLocal] = useState(false);

  const attemptRef = useRef<{ fingerprint: string; clientRequestId: string } | null>(null);
  const isSubmittingRef = useRef(false);

  const normalizedLines = useMemo(() => aggregateB2BQuoteLines(cartLines), [cartLines]);
  const customizationAssets = useMemo(
    () => extractB2BCartCustomizationAssets(cartLines),
    [cartLines],
  );
  const lineLimitError = useMemo(() => {
    if (normalizedLines.length > MAX_B2B_QUOTE_DISTINCT_UNITS) {
      return `تحتوي السلة على ${normalizedLines.length} صنفاً مختلفاً، بينما الحد الأقصى لطلب عرض السعر الواحد هو ${MAX_B2B_QUOTE_DISTINCT_UNITS} صنفاً. يرجى تقسيم السلة أو تنزيل عرض سعر رسمي (PDF).`;
    }
    if (normalizedLines.some((line) => line.quantity > MAX_B2B_QUOTE_UNIT_QUANTITY)) {
      return `تتجاوز كمية أحد الأصناف الحد الأقصى المسموح للطلب الواحد (${MAX_B2B_QUOTE_UNIT_QUANTITY} وحدة). يرجى تقليل الكمية أو توضيح الكمية الكلية في تفاصيل الطلب.`;
    }
    if (customizationAssets.length > MAX_B2B_QUOTE_CUSTOM_ATTACHMENTS) {
      return `تحتوي السلة على ${customizationAssets.length} تصميماً مرفوعاً منفصلاً، بينما الحد الأقصى للطلب الواحد هو ${MAX_B2B_QUOTE_CUSTOM_ATTACHMENTS} تصميماً. يرجى تقسيم التصاميم على أكثر من طلب.`;
    }
    return null;
  }, [normalizedLines, customizationAssets.length]);
  const canSubmitOnline = Boolean(orderingEnabled && turnstileSiteKey);

  const createQuoteM = trpc.storefront.createQuoteRequest.useMutation({
    onSuccess: (res) => {
      isSubmittingRef.current = false;
      setIsSubmittingLocal(false);
      setFormError(null);
      setSubmitted({
        requestNumber: res.requestNumber,
        guestTrackingToken: res.guestTrackingToken ?? null,
        guestTrackingExpiresAt: res.guestTrackingExpiresAt ?? null,
      });
    },
    onError: (err) => {
      isSubmittingRef.current = false;
      setIsSubmittingLocal(false);
      setTurnstileToken(null);
      setTurnstileResetKey((k) => k + 1);
      setFormError(err.message || "تعذّر إرسال طلب عرض السعر — يرجى المحاولة مرة أخرى.");
    },
  });

  const isQuotePending = createQuoteM.isPending || isSubmittingLocal;

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && (createQuoteM.isPending || isSubmittingRef.current)) {
      return;
    }
    onOpenChange(nextOpen);
  }

  function resetForAnotherRequest() {
    setSubmitted(null);
    setFormError(null);
    attemptRef.current = null;
    setTurnstileToken(null);
    setTurnstileResetKey((k) => k + 1);
  }

  async function copyValue(value: string, kind: "number" | "token") {
    try {
      await navigator.clipboard?.writeText(value);
      setCopiedField(kind);
      window.setTimeout(() => setCopiedField(null), 2000);
    } catch {
      /* ignore clipboard denial */
    }
  }

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (createQuoteM.isPending || isSubmittingRef.current) {
      return;
    }
    setFormError(null);

    if (normalizedLines.length === 0) {
      setFormError("السلة لا تحتوي على وحدات صالحة لطلب عرض السعر.");
      return;
    }
    if (lineLimitError) {
      setFormError(lineLimitError);
      return;
    }
    const cleanName = customerName.trim();
    if (!cleanName) {
      setFormError("يرجى إدخال الاسم الكامل لمقدم الطلب.");
      return;
    }
    const cleanPhone = normalizeLocaleDigits(customerPhone).replace(/\s+/g, " ").trim();
    const phoneDigits = cleanPhone.replace(/\D/g, "");
    if (phoneDigits.length < 10 || cleanPhone.length > 20) {
      setFormError("يرجى إدخال رقم هاتف صحيح للتواصل.");
      return;
    }

    const customSummaries = cartLines
      .map((line) => {
        const unitId = Math.floor(Number(line.productUnitId));
        const qtyNum = Math.floor(Number(line.qty));
        if (!Number.isSafeInteger(unitId) || unitId <= 0 || qtyNum <= 0) return null;
        const summary = describeB2BCartLineCustomization(line.customization);
        if (!summary) return null;
        const unitLabel = line.unitName ? ` ${line.unitName}` : "";
        const itemLabel = line.variantLabel
          ? `${line.name} (${line.variantLabel})`
          : line.name;
        return `${itemLabel} [×${qtyNum}${unitLabel}]: ${summary}`;
      })
      .filter((v): v is string => Boolean(v));

    const userNote = note.trim();
    const summaryBlock =
      customSummaries.length > 0 ? `تفاصيل التخصيص: ${customSummaries.join(" | ")}` : "";
    const combinedNote =
      summaryBlock && !userNote.includes(summaryBlock)
        ? [userNote, summaryBlock].filter(Boolean).join("\n")
        : userNote;

    if (combinedNote.length < 5) {
      setFormError("يرجى كتابة وصف مختصر لاحتياجكم أو شروط التوريد (5 أحرف على الأقل).");
      return;
    }
    if (combinedNote.length > 2000) {
      setFormError(
        "يتجاوز إجمالي الملاحظة وتفاصيل التخصيص الحد الأقصى المسموح (2000 حرف). يرجى اختصار الملاحظة.",
      );
      return;
    }
    if (!canSubmitOnline) {
      setFormError(
        !orderingEnabled
          ? "استقبال الطلبات متوقف مؤقتاً؛ يمكنك تنزيل عرض السعر التقديري (PDF) أو التواصل عبر واتساب."
          : "التحقق الأمني قيد التهيئة؛ يمكنك أيضاً تنزيل عرض السعر التقديري (PDF) مباشرة.",
      );
      return;
    }
    if (!turnstileToken) {
      setFormError("أكمل التحقق الأمني قبل إرسال طلب عرض السعر.");
      return;
    }

    const cleanCompany = companyName.trim() || undefined;
    const cleanGovernorate = governorate.trim() || undefined;
    const finalNote = combinedNote;

    const fingerprint = JSON.stringify({
      cleanName,
      cleanPhone,
      cleanCompany,
      cleanGovernorate,
      contactPreference,
      requestType,
      finalNote,
      normalizedLines,
      customizationAssets,
    });

    if (!attemptRef.current || attemptRef.current.fingerprint !== fingerprint) {
      attemptRef.current = {
        fingerprint,
        clientRequestId: createClientRequestId(),
      };
    }

    isSubmittingRef.current = true;
    setIsSubmittingLocal(true);
    createQuoteM.mutate({
      customerName: cleanName,
      customerPhone: cleanPhone,
      companyName: cleanCompany,
      governorate: cleanGovernorate,
      contactPreference,
      requestType,
      note: finalNote,
      clientRequestId: attemptRef.current.clientRequestId,
      turnstileToken,
      lines: normalizedLines,
      ...(customizationAssets.length > 0 ? { customizationAssets } : {}),
    });
  }

  const formattedExpiry = useMemo(() => {
    if (!submitted?.guestTrackingExpiresAt) return null;
    const dt = new Date(submitted.guestTrackingExpiresAt);
    if (Number.isNaN(dt.getTime())) return null;
    return new Intl.DateTimeFormat("ar-IQ-u-nu-latn", {
      day: "numeric",
      month: "short",
      year: "numeric",
    }).format(dt);
  }, [submitted?.guestTrackingExpiresAt]);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        overlayClassName="z-[80]"
        className="z-[81] sm:max-w-lg max-h-[90vh] overflow-y-auto"
        dir="rtl"
        onEscapeKeyDown={(e) => {
          if (isQuotePending) e.preventDefault();
        }}
        onInteractOutside={(e) => {
          if (isQuotePending) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base font-black text-foreground">
            <Building2 className="size-5 text-primary" aria-hidden />
            <span>طلب عرض سعر رسمي للشركات والمؤسسات</span>
          </DialogTitle>
          <DialogDescription className="text-right text-xs leading-relaxed text-muted-foreground">
            يُرسل هذا الطلب كاستفسار رسمي لفريق المبيعات لمراجعة التوفر والتخصيص وإصدار عرض سعر معتمد برقم مرجعي، دون حجز مخزون أو إنشاء فاتورة فورية.
          </DialogDescription>
        </DialogHeader>

        {submitted ? (
          <div className="space-y-4 py-2 text-xs">
            <div className="rounded-xl border border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)] p-4 space-y-2">
              <div className="flex items-center gap-2 font-black text-sm text-[var(--sem-pos)]">
                <FileCheck2 className="size-5 shrink-0" aria-hidden />
                <span>تم استلام طلب عرض السعر بنجاح</span>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2">
                <div>
                  <div className="text-[11px] text-muted-foreground">رقم المتابعة المرجعي</div>
                  <div className="font-mono text-sm font-black text-foreground" dir="ltr">
                    {submitted.requestNumber}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void copyValue(submitted.requestNumber, "number")}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2.5 py-1 text-[11px] font-bold text-foreground transition hover:bg-accent"
                >
                  {copiedField === "number" ? (
                    <>
                      <Check className="size-3.5 text-[var(--sem-pos)]" aria-hidden />
                      <span>تم النسخ</span>
                    </>
                  ) : (
                    <>
                      <Copy className="size-3.5" aria-hidden />
                      <span>نسخ الرقم</span>
                    </>
                  )}
                </button>
              </div>

              {submitted.guestTrackingToken && (
                <div className="rounded-lg border border-border bg-background px-3 py-2 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold text-foreground">
                      رمز التتبع السري للضيف {formattedExpiry ? `(صالح حتى ${formattedExpiry})` : ""}
                    </span>
                    <button
                      type="button"
                      onClick={() => void copyValue(submitted.guestTrackingToken!, "token")}
                      className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2 py-0.5 text-[11px] font-bold text-foreground transition hover:bg-accent"
                    >
                      {copiedField === "token" ? "تم النسخ" : "نسخ الرمز"}
                    </button>
                  </div>
                  <div className="truncate font-mono text-[11px] text-muted-foreground" dir="ltr">
                    {submitted.guestTrackingToken}
                  </div>
                </div>
              )}

              <p className="text-[11px] leading-relaxed text-muted-foreground">
                احتفظ برقم المتابعة ورمز التتبع السري اعلاه؛ يمكنك لصق الرمز في نافذة تتبع الطلبات بالمتجر لمتابعة حالة العرض واعتماده الكترونيا فور صدوره.
              </p>
            </div>

            <DialogFooter className="gap-2">
              <button
                type="button"
                onClick={resetForAnotherRequest}
                className="rounded-xl border border-border bg-background px-4 py-2.5 text-xs font-bold text-foreground transition hover:bg-accent"
              >
                طلب عرض سعر جديد
              </button>
              <button
                type="button"
                onClick={() => handleOpenChange(false)}
                className="flex-1 rounded-xl bg-primary px-4 py-2.5 text-xs font-black text-primary-foreground transition hover:opacity-90"
              >
                إغلاق
              </button>
            </DialogFooter>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-3 py-1 text-xs">
            <div className="rounded-xl border border-slate-200/80 bg-[#f5f5f7] px-3 py-2 flex items-center justify-between dark:border-slate-800 dark:bg-slate-900">
              <span className="text-muted-foreground">عدد بنود السلة المشمولة بالطلب</span>
              <span className="font-black text-foreground tabular-nums">{normalizedLines.length} صنف</span>
            </div>

            <div className="rounded-xl border border-slate-200/80 bg-white px-3 py-2 text-[11px] leading-relaxed text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 space-y-1.5">
              <div>
                <strong className="font-bold text-slate-900 dark:text-white">ضوابط التسعير للشركات والمدارس:</strong>{" "}
                تسري عروض الأسعار لمدة <strong>5 أيام كحد أقصى</strong> من تاريخ الإصدار، ولا تشمل <strong>ورق الاستنساخ</strong> أو الأصناف المتعامَل بها يومياً ذات الأسعار المتغيّرة.
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-slate-100 pt-1.5 text-[11px] dark:border-slate-800">
                <a
                  href={`https://wa.me/${toIraqiWhatsAppDigits(STORE_B2B_PHONE)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-bold text-primary hover:underline"
                >
                  <MessageCircle aria-hidden className="size-3.5" />
                  <span>المدارس الأهلية ورياض الأطفال والمناهج والجملة:</span>
                  <span dir="ltr" className="font-mono">{STORE_B2B_PHONE}</span>
                </a>
                <a
                  href={`tel:${STORE_ORDERS_PHONE}`}
                  className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
                >
                  <Phone aria-hidden className="size-3" />
                  <span>المبيعات والطلبات:</span>
                  <span dir="ltr" className="font-mono font-semibold">{STORE_ORDERS_PHONE}</span>
                </a>
                <span dir="ltr" className="font-mono text-muted-foreground">
                  {STORE_SOCIAL_PRIMARY} · {STORE_SOCIAL_SECONDARY}
                </span>
              </div>
            </div>

            <div className="space-y-1">
              <label className="block font-bold text-foreground" htmlFor="b2b-quote-request-type">
                نوع الطلب
              </label>
              <Select
                dir="rtl"
                value={requestType}
                onValueChange={(value) => setRequestType(value as B2BQuoteRequestType)}
              >
                <SelectTrigger
                  id="b2b-quote-request-type"
                  className="w-full !h-9 rounded-lg border border-border bg-background px-3 text-xs font-semibold text-foreground shadow-none"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent dir="rtl" align="start">
                  {REQUEST_TYPE_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="block font-bold text-foreground" htmlFor="b2b-quote-customer-name">
                  الاسم الكامل
                </label>
                <input
                  id="b2b-quote-customer-name"
                  type="text"
                  required
                  maxLength={255}
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  placeholder="الاسم الثلاثي أو المخوّل"
                  className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground"
                />
              </div>

              <div className="space-y-1">
                <label className="block font-bold text-foreground" htmlFor="b2b-quote-customer-phone">
                  رقم الهاتف
                </label>
                <IntlPhoneInput
                  id="b2b-quote-customer-phone"
                  value={customerPhone}
                  onChange={setCustomerPhone}
                  ariaLabel="رقم الهاتف"
                  placeholder="0783 800 0017"
                  className="bg-background"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="block font-bold text-foreground" htmlFor="b2b-quote-company-name">
                  اسم الشركة / الجهة (اختياري)
                </label>
                <input
                  id="b2b-quote-company-name"
                  type="text"
                  maxLength={255}
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                  placeholder="شركة / مؤسسة / دائرة"
                  className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground"
                />
              </div>

              <div className="space-y-1">
                <label className="block font-bold text-foreground" htmlFor="b2b-quote-governorate">
                  المحافظة
                </label>
                <Select
                  dir="rtl"
                  value={governorate}
                  onValueChange={setGovernorate}
                >
                  <SelectTrigger
                    id="b2b-quote-governorate"
                    className="w-full !h-9 rounded-lg border border-border bg-background px-3 text-xs font-semibold text-foreground shadow-none"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent dir="rtl" align="start">
                    {GOVERNORATES.map((g) => (
                      <SelectItem key={g.id} value={g.id}>
                        {g.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-1">
              <span className="block font-bold text-foreground">طريقة التواصل المفضلة</span>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setContactPreference("WHATSAPP")}
                  className={`rounded-lg border px-3 py-2 text-xs font-bold transition ${
                    contactPreference === "WHATSAPP"
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background text-muted-foreground hover:bg-accent"
                  }`}
                >
                  واتساب
                </button>
                <button
                  type="button"
                  onClick={() => setContactPreference("PHONE")}
                  className={`rounded-lg border px-3 py-2 text-xs font-bold transition ${
                    contactPreference === "PHONE"
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background text-muted-foreground hover:bg-accent"
                  }`}
                >
                  اتصال هاتفي
                </button>
              </div>
            </div>

            <div className="space-y-1">
              <label className="block font-bold text-foreground" htmlFor="b2b-quote-note">
                تفاصيل الطلب أو شروط التجهيز
              </label>
              <textarea
                id="b2b-quote-note"
                rows={3}
                required
                minLength={5}
                maxLength={2000}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="اذكر تفاصيل الكميات، مواعيد التوريد المطلوبة، أو ملاحظات الطباعة والتغليف..."
                className="w-full rounded-lg border border-border bg-background p-2.5 text-xs leading-relaxed text-foreground"
              />
            </div>

            {canSubmitOnline ? (
              <TurnstileWidget
                siteKey={turnstileSiteKey!}
                resetKey={turnstileResetKey}
                onTokenChange={setTurnstileToken}
              />
            ) : !orderingEnabled ? (
              <p
                role="alert"
                className="rounded-xl bg-[var(--sem-neg)]/5 px-3 py-2 text-xs font-medium text-[var(--sem-neg)]"
              >
                استقبال الطلبات متوقف مؤقتاً؛ يمكنك تنزيل عرض السعر التقديري (PDF) أو التواصل عبر واتساب.
              </p>
            ) : (
              <p
                role="alert"
                className="rounded-xl bg-slate-100 px-3 py-2 text-xs font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300"
              >
                التحقق الأمني قيد التهيئة؛ يمكنك أيضاً تنزيل عرض السعر التقديري (PDF) مباشرة.
              </p>
            )}

            {(lineLimitError || formError) && (
              <p
                role="alert"
                className="rounded-xl bg-[var(--sem-neg)]/5 px-3 py-2 text-xs font-semibold text-[var(--sem-neg)]"
              >
                {lineLimitError ?? formError}
              </p>
            )}

            <DialogFooter className="gap-2 pt-1">
              <button
                type="button"
                disabled={isQuotePending}
                onClick={() => handleOpenChange(false)}
                className="rounded-xl border border-border bg-background px-4 py-2.5 text-xs font-bold text-muted-foreground transition hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={
                  isQuotePending ||
                  !canSubmitOnline ||
                  normalizedLines.length === 0 ||
                  Boolean(lineLimitError)
                }
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-primary px-5 py-2.5 text-xs font-black text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isQuotePending ? (
                  <>
                    <Loader2 className="size-4 animate-spin" aria-hidden />
                    <span>جارٍ الإرسال…</span>
                  </>
                ) : (
                  <>
                    <Send className="size-3.5" aria-hidden />
                    <span>إرسال طلب عرض السعر</span>
                  </>
                )}
              </button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
