import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { AlertTriangle, Camera, CheckCircle2, ImagePlus, Loader2, X } from "lucide-react";
import { useRef, useState, type DragEvent } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { compressImageDataUrl } from "@/components/form/ImageUploader";
import { describeAiError } from "@/lib/aiProductError";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import type { ExtractedProductFacts } from "@shared/productContentAi";

/**
 * ImageFirstProductAssistant — التدفّق العكسيّ (م٣): الموظّف يرفع صورة أوّلاً، والنظام
 * يستخرج ما يظهر بوضوح (اسم مقترح، نوع، ماركة، موديل، وصف قصير) ثمّ يعرضها للمراجعة.
 * الاعتماد بيد الموظّف — «طبّق» يملأ الحقول **الفارغة فقط** ولا يطمس ما كتبه بيده.
 * لا حفظ للصورة على الخادم ولا للمنتج — هذا مدخل تعبئةٍ لا مسار نشر.
 */

type CurrentFields = {
  name: string;
  productType: string;
  brand: string;
  modelName: string;
  description: string;
};

type ApplyPayload = {
  suggestedName: string | null;
  productType: string | null;
  brand: string | null;
  modelHint: string | null;
  description: string;
};

type Props = {
  currentFields: CurrentFields;
  onApply: (payload: ApplyPayload) => void;
};

const ACCEPTED_MIMES = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"] as const;
type AcceptedMime = (typeof ACCEPTED_MIMES)[number];

function parseDataUrl(dataUrl: string): { mime: AcceptedMime; base64: string } | null {
  const m = /^data:([a-z0-9.+/-]+);base64,([\s\S]+)$/i.exec(dataUrl.trim());
  if (!m) return null;
  const mime = m[1].toLowerCase() as AcceptedMime;
  if (!ACCEPTED_MIMES.includes(mime)) return null;
  return { mime, base64: m[2] };
}

export function ImageFirstProductAssistant({ currentFields, onApply }: Props) {
  const { can } = useCatalogPeopleOperationAccess();
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewSizeKB, setPreviewSizeKB] = useState<number>(0);
  const [pendingUpload, setPendingUpload] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [facts, setFacts] = useState<ExtractedProductFacts | null>(null);
  const [applied, setApplied] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const extract = trpc.catalog.extractFactsFromImage.useMutation({
    onSuccess: (result) => {
      setFacts(result.facts);
      setApplied(false);
    },
  });

  function reset() {
    setPreviewUrl(null);
    setPreviewSizeKB(0);
    setUploadError(null);
    setFacts(null);
    setApplied(false);
    setIsDragging(false);
    extract.reset();
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function handleDragOver(e: DragEvent<HTMLLabelElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (!pendingUpload) setIsDragging(true);
  }

  function handleDragLeave(e: DragEvent<HTMLLabelElement>) {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  }

  function handleDrop(e: DragEvent<HTMLLabelElement>) {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (pendingUpload) return;
    const file = e.dataTransfer?.files?.[0];
    if (file) void handleFileChosen(file);
  }

  async function handleFileChosen(file: File) {
    setUploadError(null);
    setFacts(null);
    setApplied(false);
    extract.reset();
    setPendingUpload(true);
    try {
      const raw = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ""));
        reader.onerror = () => reject(reader.error ?? new Error("read failed"));
        reader.readAsDataURL(file);
      });
      // نضغط دائماً: صور الجوّال قد تبلغ عدّة ميغابايت. compressImageDataUrl يعود بالأصل حين
      // يكون الأصل أصغر من الناتج (صور مضغوطة أصلاً) — فلا فقدَ جودة بلا داعٍ.
      const { dataUrl, sizeKB } = await compressImageDataUrl(raw);
      const parsed = parseDataUrl(dataUrl);
      if (!parsed) {
        setUploadError("نوع الصورة غير مدعوم (استعمل JPEG/PNG/WEBP/GIF/AVIF).");
        return;
      }
      // هامش أمانٍ ٥٪ فوق سقف الخادم (900KB) — يعطي نافذةً لخطأ قياسٍ صغير.
      if (sizeKB > 945) {
        setUploadError(`الصورة كبيرة (${sizeKB}KB) — استعمل صورةً أصغر أو قصّها قبل الرفع.`);
        return;
      }
      setPreviewUrl(dataUrl);
      setPreviewSizeKB(sizeKB);
    } catch (err: any) {
      setUploadError(err?.message ?? "تعذّرت قراءة الصورة.");
    } finally {
      setPendingUpload(false);
    }
  }

  function runExtract() {
    if (!previewUrl) return;
    const parsed = parseDataUrl(previewUrl);
    if (!parsed) return;
    extract.mutate({
      imageBase64: parsed.base64,
      mime: parsed.mime,
      contextName: currentFields.name.trim() || null,
    });
  }

  function applyToForm() {
    if (!facts) return;
    onApply({
      suggestedName: facts.suggestedName,
      productType: facts.productType,
      brand: facts.brand,
      modelHint: facts.modelHint,
      description: facts.description,
    });
    setApplied(true);
  }

  const extractError = extract.error ? describeAiError(extract.error) : null;
  const anyFieldFilled = Boolean(
    currentFields.name.trim() ||
      currentFields.productType.trim() ||
      currentFields.brand.trim() ||
      currentFields.modelName.trim() ||
      currentFields.description.trim(),
  );

  const confidenceLabel =
    facts?.confidence === "high"
      ? "مرتفعة"
      : facts?.confidence === "medium"
        ? "متوسطة"
        : "منخفضة";

  return (
    <div dir="rtl" className="space-y-2">
      {!previewUrl ? (
        <label
          htmlFor="image-first-file"
          onDragEnter={handleDragOver}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={cn(
            "flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-dashed px-3.5 py-2.5 text-xs transition-colors",
            isDragging
              ? "border-primary bg-primary/5"
              : "border-border/80 bg-muted/25 hover:border-primary/40 hover:bg-muted/40",
          )}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            {pendingUpload ? (
              <Loader2 aria-hidden className="size-4 shrink-0 animate-spin text-primary" />
            ) : (
              <ImagePlus aria-hidden className="size-4 shrink-0 text-primary" />
            )}
            <span className="shrink-0 font-semibold text-foreground">
              بدء من صورة
            </span>
            <span className="hidden truncate text-muted-foreground sm:inline">
              {pendingUpload
                ? "جارٍ تحضير الصورة…"
                : "اسحب صورة المنتج أو اخترها لاقتراح الاسم والبيانات"}
            </span>
          </div>
          <span className="inline-flex h-7 shrink-0 items-center rounded-lg border bg-background px-2.5 text-xs font-medium text-foreground shadow-xs">
            {pendingUpload ? "جارٍ التحضير" : "اختيار صورة"}
          </span>
          <input
            id="image-first-file"
            ref={fileInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/gif,image/avif"
            capture="environment"
            className="sr-only"
            disabled={pendingUpload}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleFileChosen(file);
            }}
          />
        </label>
      ) : (
        <div className="space-y-2.5 rounded-xl border bg-card p-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <img
                src={previewUrl}
                alt="معاينة"
                className="size-11 shrink-0 rounded-lg border object-cover"
              />
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <span className="font-semibold text-foreground">بدء من صورة</span>
                <Badge variant="outline">{previewSizeKB}KB</Badge>
                {anyFieldFilled && (
                  <Badge variant="secondary" className="text-[10px]">
                    يملأ الحقول الفارغة فقط
                  </Badge>
                )}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {!facts && (
                <Button
                  type="button"
                  size="sm"
                  className="h-8"
                  onClick={runExtract}
                  disabled={!can("catalog.extractFactsFromImage") || extract.isPending}
                >
                  {extract.isPending ? (
                    <Loader2 aria-hidden className="size-3.5 animate-spin" />
                  ) : (
                    <Camera aria-hidden className="size-3.5" />
                  )}
                  {extract.isPending ? "جارٍ التحليل" : "حلّل الصورة"}
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={reset}
                className="h-8 text-muted-foreground"
              >
                <X aria-hidden className="size-3.5" />
                بدء من جديد
              </Button>
            </div>
          </div>

          {extractError && (
            <div
              role="alert"
              aria-live="assertive"
              className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
            >
              <p className="font-semibold">{extractError.title}</p>
              <p>{extractError.message}</p>
              {extractError.action && (
                <p className="mt-1 text-[11px] opacity-90">{extractError.action}</p>
              )}
            </div>
          )}

          {facts && (
            <div className="space-y-2.5 rounded-lg border bg-muted/15 p-3">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Badge variant="secondary">اقتراحات بصرية</Badge>
                <Badge variant="outline">الثقة: {confidenceLabel}</Badge>
                {applied && (
                  <Badge variant="secondary" className="text-[var(--sem-pos)]">
                    طُبِّقَت الحقول الفارغة
                  </Badge>
                )}
              </div>

              <dl className="grid gap-2 sm:grid-cols-2">
                <SuggestionRow label="الاسم المقترح" value={facts.suggestedName} />
                <SuggestionRow label="النوع" value={facts.productType} />
                <SuggestionRow label="الماركة" value={facts.brand} />
                <SuggestionRow label="الموديل" value={facts.modelHint} />
                <div className="sm:col-span-2">
                  <SuggestionRow label="الوصف" value={facts.description || null} multiline />
                </div>
              </dl>

              {facts.keywords.length > 0 && (
                <div className="rounded border bg-muted/30 p-2 text-xs">
                  <span className="font-semibold">كلمات بحث محتملة: </span>
                  <span>{facts.keywords.join(" · ")}</span>
                </div>
              )}

              {facts.unsupportedGuesses.length > 0 && (
                <div className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/70 px-3 py-2 text-xs text-[var(--sem-warn)]">
                  <p className="font-semibold">لم تُدرَج تلقائياً (اعتمدها يدوياً إن أردت):</p>
                  <ul className="mt-1 list-disc space-y-1 pe-5">
                    {facts.unsupportedGuesses.map((g) => (
                      <li key={`${g.text}-${g.reason}`}>
                        {g.text}
                        <span className="text-muted-foreground"> — {g.reason}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="flex items-center justify-between gap-2 border-t pt-2">
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <CheckCircle2 aria-hidden className="size-3.5 text-[var(--sem-pos)]" />
                  تُملأ الحقول الفارغة فقط.
                </div>
                <Button type="button" size="sm" onClick={applyToForm} disabled={applied}>
                  {applied ? "طُبِّقَت" : "طبّق على النموذج"}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {uploadError && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
        >
          <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span>{uploadError}</span>
        </div>
      )}
    </div>
  );
}

function SuggestionRow({
  label,
  value,
  multiline,
}: {
  label: string;
  value: string | null;
  multiline?: boolean;
}) {
  return (
    <div className="space-y-0.5 rounded border bg-muted/20 p-2">
      <div className="text-[10px] font-semibold text-muted-foreground">{label}</div>
      {value ? (
        <div className={multiline ? "text-sm leading-relaxed" : "text-sm"}>{value}</div>
      ) : (
        <div className="text-xs text-muted-foreground">— لم يتبيّن —</div>
      )}
    </div>
  );
}
