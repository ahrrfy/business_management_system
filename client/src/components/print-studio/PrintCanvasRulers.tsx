import { Eye, Grid, Maximize2, Minus, Plus, Ruler } from "lucide-react";
import type { PrintSurfaceKey } from "@shared/printDesignConfig";

interface HorizontalRulerProps {
  widthMm: number;
  widthPx: number;
  marginSideMm: number;
}

/** مسطرة مليمترية علوية دقيقة (0 .. 58/80/210 مم) مع تظليل منطقة الهوامش الجانبية. */
export function HorizontalMillimeterRuler({ widthMm, widthPx, marginSideMm }: HorizontalRulerProps) {
  const step = widthMm <= 80 ? 10 : 20;
  const minorStep = widthMm <= 80 ? 5 : 10;
  const ticks: { mm: number; major: boolean }[] = [];
  for (let mm = 0; mm <= widthMm; mm += minorStep) {
    ticks.push({ mm, major: mm % step === 0 });
  }
  const marginPct = Math.min(35, (marginSideMm / widthMm) * 100);

  return (
    <div
      dir="ltr"
      aria-hidden="true"
      className="relative mb-1.5 h-7 select-none overflow-hidden rounded-t-md border border-border/80 bg-card/90 text-xs font-mono text-muted-foreground shadow-2xs"
      style={{ width: `${widthPx}px` }}
    >
      {/* تظليل مناطق الهامش الأيسر والأيمن */}
      {marginPct > 0 && (
        <>
          <div
            className="pointer-events-none absolute inset-y-0 left-0 bg-primary/12 border-r border-primary/40"
            style={{ width: `${marginPct}%` }}
          />
          <div
            className="pointer-events-none absolute inset-y-0 right-0 bg-primary/12 border-l border-primary/40"
            style={{ width: `${marginPct}%` }}
          />
        </>
      )}

      {ticks.map(({ mm, major }) => {
        const leftPct = (mm / widthMm) * 100;
        return (
          <div
            key={mm}
            className="absolute bottom-0 flex flex-col items-center"
            style={{ left: `${leftPct}%`, transform: "translateX(-50%)" }}
          >
            {major && mm > 0 && mm < widthMm && (
              <span className="mb-0.5 text-2xs leading-none font-semibold text-foreground/70">
                {mm}
              </span>
            )}
            <span
              className={major ? "h-2.5 w-px bg-foreground/45" : "h-1.5 w-px bg-foreground/25"}
            />
          </div>
        );
      })}
      <span className="absolute right-1.5 top-0.5 rounded bg-background/85 px-1 text-2xs font-bold text-foreground/75">
        {widthMm}mm
      </span>
    </div>
  );
}

export type PrintSampleScenario = "standard" | "long" | "cod" | "credit" | "card";

const SCENARIO_LABELS: Record<PrintSampleScenario, string> = {
  standard: "نقدي قياسي",
  long: "مطوّلة (5 أصناف)",
  cod: "توصيل COD",
  credit: "آجل (متبقي)",
  card: "بطاقة دفع",
};

interface FloatingStudioBarProps {
  zoom: number;
  onZoomChange: (next: number) => void;
  showRulers: boolean;
  onToggleRulers: () => void;
  showGuides: boolean;
  onToggleGuides: () => void;
  snapGrid: boolean;
  onToggleSnapGrid: () => void;
  sampleScenario: PrintSampleScenario;
  onSampleScenarioChange: (v: PrintSampleScenario) => void;
  surface: PrintSurfaceKey;
  paperWidthMm: number;
  onPaperWidthChange: (mm: 58 | 80) => void;
}

/** شريط أدوات عائم بنمط Figma أسفل مساحة الرسم للتحكم بالتكبير والمساطر والهوامش وعرض الورق والسيناريوهات. */
export function FloatingStudioBar({
  zoom,
  onZoomChange,
  showRulers,
  onToggleRulers,
  showGuides,
  onToggleGuides,
  snapGrid,
  onToggleSnapGrid,
  sampleScenario,
  onSampleScenarioChange,
  surface,
  paperWidthMm,
  onPaperWidthChange,
}: FloatingStudioBarProps) {
  return (
    <div className="sticky bottom-3 z-20 mx-auto mt-4 flex w-fit flex-wrap items-center justify-center gap-1.5 rounded-2xl border border-border/80 bg-card/95 px-2.5 py-1.5 shadow-lg backdrop-blur-md">
      {/* عرض الورق الحراري 80مم / 58مم */}
      {(surface === "thermal80" || surface === "workOrder80" || surface === "shiftClose80") && (
        <div
          role="tablist"
          aria-label="عرض الورق الحراري"
          className="flex items-center rounded-lg border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-0.5 text-xs font-bold shadow-[var(--macos-trough-shadow)]"
        >
          <button
            type="button"
            role="tab"
            aria-selected={paperWidthMm === 80}
            onClick={() => onPaperWidthChange(80)}
            className={`rounded-md px-2 py-1 transition ${
              paperWidthMm === 80 ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            80مم
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={paperWidthMm === 58}
            onClick={() => onPaperWidthChange(58)}
            className={`rounded-md px-2 py-1 transition ${
              paperWidthMm === 58 ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            58مم
          </button>
        </div>
      )}

      {/* التكبير والتصغير */}
      <div className="flex items-center gap-0.5 rounded-lg border border-border/70 bg-muted/40 px-1 py-0.5">
        <button
          type="button"
          aria-label="تصغير العرض"
          onClick={() => onZoomChange(Math.max(60, zoom - 10))}
          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-card hover:text-foreground"
          title="تصغير (Ctrl -)"
        >
          <Minus aria-hidden className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label="إعادة التكبير إلى 100%"
          onClick={() => onZoomChange(100)}
          className="min-w-[44px] text-center font-mono text-xs font-bold text-foreground hover:text-primary"
          title="إعادة التكبير إلى 100%"
        >
          {zoom}%
        </button>
        <button
          type="button"
          aria-label="تكبير العرض"
          onClick={() => onZoomChange(Math.min(140, zoom + 10))}
          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-card hover:text-foreground"
          title="تكبير (Ctrl +)"
        >
          <Plus aria-hidden className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label="ملاءمة الشاشة"
          onClick={() => onZoomChange(surface === "a4" || surface === "purchaseA4" || surface === "voucherA4" || surface === "statementA4" ? 85 : 100)}
          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-card hover:text-foreground"
          title="ملاءمة الشاشة"
        >
          <Maximize2 aria-hidden className="size-3" />
        </button>
      </div>

      {/* إظهار المساطر وخطوط الهوامش */}
      <button
        type="button"
        aria-pressed={showRulers}
        onClick={onToggleRulers}
        className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-xs font-bold transition ${
          showRulers
            ? "border-primary/40 bg-primary/10 text-primary"
            : "border-border/70 bg-background text-muted-foreground hover:text-foreground"
        }`}
        title="إظهار أو إخفاء المسطرة المليمترية"
      >
        <Ruler aria-hidden="true" className="size-3.5" />
        المسطرة
      </button>

      <button
        type="button"
        aria-pressed={showGuides}
        onClick={onToggleGuides}
        className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-xs font-bold transition ${
          showGuides
            ? "border-primary/40 bg-primary/10 text-primary"
            : "border-border/70 bg-background text-muted-foreground hover:text-foreground"
        }`}
        title="إظهار أو إخفاء خطوط الهوامش والشبكة"
      >
        <Grid aria-hidden="true" className="size-3.5" />
        الهوامش
      </button>

      <button
        type="button"
        aria-pressed={snapGrid}
        onClick={onToggleSnapGrid}
        className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-xs font-bold transition ${
          snapGrid
            ? "border-primary/40 bg-primary/10 text-primary"
            : "border-border/70 bg-background text-muted-foreground hover:text-foreground"
        }`}
        title="التقاط مغناطيسي لشبكة 4px عند سحب العناصر الحرة"
      >
        التقاط 4px
      </button>

      {/* محاكي السيناريوهات الـ 5 الحية (نقدي / مطوّلة / توصيل COD / آجل / بطاقة) */}
      {surface !== "barcodeLabel" && (
        <label className="inline-flex h-7 items-center gap-1 rounded-lg border border-border/70 bg-background px-2 text-xs font-bold text-foreground">
          <Eye aria-hidden="true" className="size-3.5 text-muted-foreground" />
          <select
            aria-label="سيناريو محاكاة الفاتورة"
            value={sampleScenario}
            onChange={(e) => onSampleScenarioChange(e.target.value as PrintSampleScenario)}
            className="bg-transparent text-xs font-bold outline-none"
            title="محاكاة بيانات فاتورة حقيقية لاختبار الشروط والتنسيق"
          >
            {(Object.keys(SCENARIO_LABELS) as PrintSampleScenario[]).map((k) => (
              <option key={k} value={k}>
                {SCENARIO_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}
