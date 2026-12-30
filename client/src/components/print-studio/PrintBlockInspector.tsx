import { useRef, useState } from "react";
import { notify } from "@/lib/notify";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowDown,
  ArrowUp,
  BookmarkPlus,
  Code2,
  Copy,
  Download,
  FileText,
  FolderOpen,
  History,
  ImagePlus,
  Lock,
  Plus,
  RotateCcw,
  Sliders,
  Trash2,
  Upload,
} from "lucide-react";
import {
  DEFAULT_TABLE_COL_ORDER,
  LOCKED_PRINT_BLOCKS,
  PRINT_TEMPLATE_VARIABLES,
  sanitizeImageSrc,
  type PrintBlockBgTint,
  type PrintCanvasBlock,
  type PrintConditionType,
  type PrintDesignConfig,
  type PrintDesignVersionEntry,
  type PrintDividerStyle,
  type PrintFloatingElement,
  type PrintFontFamily,
  type PrintFontWeight,
  type PrintSurfaceDesign,
  type PrintSurfaceKey,
  type PrintTableColKey,
  type PrintTotalsStyle,
  type SavedPrintTemplate,
} from "@shared/printDesignConfig";
import { RICH_FLOW_BLOCK_KINDS } from "@/lib/printing/customPrintBlocksHtml";

const ACCENT_SWATCHES = [
  { hex: "#0A6B53", name: "زمردي مكتبة العربية" },
  { hex: "#0F3D2E", name: "زمردي داكن" },
  { hex: "#1E3A5F", name: "كحلي رسمي" },
  { hex: "#111827", name: "أسود رسمي" },
] as const;

const DIVIDER_OPTIONS: { value: PrintDividerStyle; label: string }[] = [
  { value: "none", label: "بلا" },
  { value: "solid", label: "متصل" },
  { value: "dashed", label: "متقطع" },
  { value: "double", label: "مزدوج" },
];

const WEIGHT_OPTIONS: { value: PrintFontWeight; label: string }[] = [
  { value: "normal", label: "عادي" },
  { value: "medium", label: "متوسط" },
  { value: "bold", label: "عريض" },
  { value: "extrabold", label: "فائق" },
];

const CONDITION_OPTIONS: { value: PrintConditionType; label: string }[] = [
  { value: "always", label: "إظهار دائماً" },
  { value: "has_discount", label: "فقط عند وجود خصم" },
  { value: "has_customer", label: "فقط للعميل المسجّل" },
  { value: "has_delivery", label: "فقط لفواتير التوصيل" },
  { value: "is_credit", label: "فقط للآجل / المتبقي > 0" },
  { value: "total_gte", label: "إذا كان الإجمالي ≥ مبلغ" },
];

interface PrintBlockInspectorProps {
  surface: PrintSurfaceKey;
  config: PrintDesignConfig;
  activeSurface: PrintSurfaceDesign;
  selectedBlock: PrintCanvasBlock | null;
  selectedFloatingElement: PrintFloatingElement | null;
  onUpdateSurface: (patch: Partial<PrintSurfaceDesign>) => void;
  onUpdateBlock: (id: string, patch: Partial<PrintCanvasBlock>) => void;
  onRemoveBlock: (id: string) => void;
  onUpdateFloatingElement: (id: string, patch: Partial<PrintFloatingElement>) => void;
  onDuplicateFloatingElement: (el: PrintFloatingElement) => void;
  onRemoveFloatingElement: (id: string) => void;
  onResetDefaults: () => void;
  onSaveNamedTemplate: (name: string) => void;
  onLoadNamedTemplate: (tpl: SavedPrintTemplate) => void;
  onDeleteNamedTemplate: (id: string) => void;
  onExportJson: () => void;
  onImportJson: (jsonText: string) => void;
  versionHistory: PrintDesignVersionEntry[];
  onRollbackVersion: (version: number) => void;
  canEdit: boolean;
}

const isA4Surface = (s: PrintSurfaceKey) =>
  s === "a4" || s === "purchaseA4" || s === "voucherA4" || s === "statementA4";

export function PrintBlockInspector({
  surface,
  config,
  activeSurface,
  selectedBlock,
  selectedFloatingElement,
  onUpdateSurface,
  onUpdateBlock,
  onRemoveBlock,
  onUpdateFloatingElement,
  onDuplicateFloatingElement,
  onRemoveFloatingElement,
  onResetDefaults,
  onSaveNamedTemplate,
  onLoadNamedTemplate,
  onDeleteNamedTemplate,
  onExportJson,
  onImportJson,
  versionHistory,
  onRollbackVersion,
  canEdit,
}: PrintBlockInspectorProps) {
  const [tab, setTab] = useState<"block" | "page" | "templates">("block");
  const [newTemplateName, setNewTemplateName] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const floatImageRef = useRef<HTMLInputElement | null>(null);

  const isCustomBlock = selectedBlock ? RICH_FLOW_BLOCK_KINDS.has(selectedBlock.kind) : false;
  const isA4 = isA4Surface(surface);
  const isBarcodeLabel = surface === "barcodeLabel";

  const isLocked = selectedBlock ? LOCKED_PRINT_BLOCKS.has(selectedBlock.kind) : false;

  const appendVar = (current: string, token: string, apply: (v: string) => void) => {
    const sep = current.trim() ? " " : "";
    apply(`${current}${sep}${token}`);
  };

  return (
    <aside className="flex flex-col overflow-hidden rounded-2xl border border-border/80 bg-card/95 shadow-xs">
      {/* تبويبات المفتّش الاحترافي: المكوّن | الورقة | القوالب — كبسولة macOS Sequoia */}
      <div
        role="tablist"
        aria-label="أقسام مفتّش المطبوعات"
        className="m-2 flex flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "block"}
          onClick={() => setTab("block")}
          className={`inline-flex h-8 flex-1 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-2.5 text-xs font-extrabold transition ${
            tab === "block"
              ? "bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)]"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <Sliders aria-hidden className="size-3.5" />
          المكوّن
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "page"}
          onClick={() => setTab("page")}
          className={`inline-flex h-8 flex-1 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-2.5 text-xs font-extrabold transition ${
            tab === "page"
              ? "bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)]"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <FileText aria-hidden className="size-3.5" />
          الورقة
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "templates"}
          onClick={() => setTab("templates")}
          className={`inline-flex h-8 flex-1 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-2.5 text-xs font-extrabold transition ${
            tab === "templates"
              ? "bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)]"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <FolderOpen aria-hidden className="size-3.5" />
          القوالب
        </button>
      </div>

      <div className="max-h-[78vh] space-y-4 overflow-y-auto p-3.5">
        {/* ─── التبويب 3: إدارة القوالب والتصدير/الاستيراد ─── */}
        {tab === "templates" && (
          <div className="space-y-3.5">
            <div>
              <div className="text-xs font-bold text-muted-foreground">إدارة قوالب الطباعة</div>
              <div className="text-sm font-extrabold text-foreground">
                القالب النشط: {config.activeTemplateName || "قياسي مكتبة العربية"}
              </div>
            </div>

            <div className="space-y-1.5 rounded-xl border border-border/70 bg-muted/25 p-2.5">
              <span className="block text-xs font-bold">حفظ التصميم الحالي كقالب مسمّى</span>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  aria-label="اسم قالب الطباعة الجديد"
                  placeholder="مثال: فاتورة المدارس والجملة"
                  value={newTemplateName}
                  onChange={(e) => setNewTemplateName(e.target.value)}
                  className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-background px-2 text-xs"
                />
                <button
                  type="button"
                  onClick={() => {
                    const name = newTemplateName.trim();
                    if (!name) return;
                    onSaveNamedTemplate(name);
                    setNewTemplateName("");
                  }}
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-primary px-2.5 text-xs font-bold text-primary-foreground hover:bg-primary/90"
                >
                  <BookmarkPlus className="size-3.5" />
                  حفظ
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <span className="block text-xs font-extrabold text-muted-foreground">
                القوالب المحفوظة ({config.savedTemplates?.length ?? 0})
              </span>
              {!config.savedTemplates?.length ? (
                <div className="rounded-xl border border-dashed border-border p-3 text-center text-xs text-muted-foreground">
                  لم تحفظ قوالب مخصّصة بعد. احفظ التصميم أعلاه للتبديل السريع بين الفواتير.
                </div>
              ) : (
                <div className="space-y-1.5">
                  {config.savedTemplates.map((tpl) => (
                    <div
                      key={tpl.id}
                      className="flex items-center justify-between gap-1.5 rounded-xl border border-border/80 bg-background px-2.5 py-2 text-xs"
                    >
                      <button
                        type="button"
                        onClick={() => onLoadNamedTemplate(tpl)}
                        className="min-w-0 flex-1 text-right font-bold hover:text-primary"
                      >
                        <div className="truncate">{tpl.name}</div>
                        <div className="text-xs text-muted-foreground">انقر لتطبيق القالب</div>
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteNamedTemplate(tpl.id)}
                        className="inline-flex size-7 items-center justify-center rounded-lg text-destructive hover:bg-destructive/10"
                        aria-label={`حذف القالب ${tpl.name}`}
                        title="حذف القالب"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-1.5 border-t border-border/70 pt-3">
              <button
                type="button"
                onClick={onExportJson}
                className="inline-flex h-8 items-center justify-center gap-1 rounded-lg border border-border bg-background text-xs font-bold hover:bg-muted"
              >
                <Download className="size-3.5" />
                تصدير JSON
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex h-8 items-center justify-center gap-1 rounded-lg border border-border bg-background text-xs font-bold hover:bg-muted"
              >
                <Upload className="size-3.5" />
                استيراد JSON
              </button>
              <input
                ref={fileInputRef}
                type="file"
                aria-label="استيراد ملف قالب JSON"
                accept="application/json,.json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const reader = new FileReader();
                  reader.onload = () => {
                    if (typeof reader.result === "string") onImportJson(reader.result);
                  };
                  reader.readAsText(file);
                  e.target.value = "";
                }}
              />
            </div>

            <button
              type="button"
              onClick={onResetDefaults}
              className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-muted/40 text-xs font-bold text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <RotateCcw className="size-3.5" />
              استعادة إعدادات مكتبة العربية القياسية
            </button>

            {/* سجل الإصدارات المحفوظة على الخادم (آخر 10 نسخ) */}
            <div className="space-y-1.5 border-t border-border/70 pt-3">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1 text-xs font-extrabold text-foreground">
                  <History className="size-3.5 text-primary" />
                  سجل الإصدارات المعتمدة ({versionHistory.length})
                </span>
                <span className="font-mono text-xs text-muted-foreground">v{config.version}</span>
              </div>
              {versionHistory.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border p-2.5 text-center text-xs text-muted-foreground">
                  يُحفظ سجل تلقائي لآخر 10 نسخ عند كل عملية «حفظ وتطبيق».
                </div>
              ) : (
                <div className="max-h-[200px] space-y-1.5 overflow-y-auto pe-0.5">
                  {versionHistory.map((entry) => (
                    <div
                      key={entry.version}
                      className="flex items-center justify-between gap-2 rounded-xl border border-border/70 bg-background px-2.5 py-1.5 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-extrabold text-foreground">
                          نسخة v{entry.version} · {entry.templateName}
                        </div>
                        <div className="truncate text-xs text-muted-foreground">
                          {entry.savedBy} · {new Date(entry.savedAt).toLocaleString("ar-IQ-u-nu-latn", { dateStyle: "short", timeStyle: "short" })}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={!canEdit}
                        onClick={() => onRollbackVersion(entry.version)}
                        className="shrink-0 rounded-lg border border-primary/40 bg-primary/10 px-2 py-1 text-xs font-bold text-primary hover:bg-primary/15 disabled:opacity-40"
                      >
                        استعادة
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ─── التبويب 2: الورقة والهوامش والإطار والعلامة المائية ─── */}
        {tab === "page" && (
          <div className="space-y-3.5">
            <div className="flex items-center justify-between border-b border-border/60 pb-2">
              <div>
                <div className="text-xs font-bold text-muted-foreground">إعدادات الورقة بالمليمتر</div>
                <div className="text-sm font-extrabold text-foreground">
                  {surface === "thermal80"
                    ? `رول حراري (${activeSurface.paperWidthMm} مم)`
                    : surface === "workOrder80"
                      ? `أمر شغل حراري (${activeSurface.paperWidthMm} مم)`
                      : surface === "shiftClose80"
                        ? `إغلاق وردية حراري (${activeSurface.paperWidthMm} مم)`
                        : surface === "purchaseA4"
                          ? "فاتورة مشتريات A4 (210×297 مم)"
                          : surface === "voucherA4"
                            ? "سند قبض / صرف A4 (210×297 مم)"
                            : surface === "statementA4"
                              ? "كشف حساب تفصيلي A4 (210×297 مم)"
                              : surface === "barcodeLabel"
                                ? "ملصق باركود (المقاس من شاشة الملصقات)"
                                : "ورقة رسمية A4 (210×297 مم)"}
                </div>
              </div>
              <button
                type="button"
                onClick={onResetDefaults}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-border px-2 text-xs font-bold text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <RotateCcw className="size-3" />
                قياسي
              </button>
            </div>

            {(surface === "thermal80" || surface === "workOrder80" || surface === "shiftClose80") && (
              <div>
                <span className="mb-1.5 block text-xs font-bold">عرض الورق الحراري</span>
                <div className="grid grid-cols-2 gap-1.5">
                  {([80, 58] as const).map((mm) => (
                    <button
                      key={mm}
                      type="button"
                      onClick={() => onUpdateSurface({ paperWidthMm: mm })}
                      className={`h-8 rounded-lg border text-xs font-bold transition ${
                        activeSurface.paperWidthMm === mm
                          ? "border-primary bg-primary/10 text-primary"
                          : "border-border bg-background hover:bg-muted"
                      }`}
                    >
                      {mm === 80 ? "80 مم (كاشير قياسي)" : "58 مم (محمولة)"}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div>
              <span className="mb-1.5 block text-xs font-bold">عائلة الخط الطباعي</span>
              <div className="grid grid-cols-2 gap-1.5">
                {(
                  [
                    { v: "cairo", l: "Cairo (هوية العربية)" },
                    { v: "ibm", l: "IBM Plex تحريري" },
                    { v: "system", l: "Tahoma كلاسيكي" },
                    { v: "mono", l: "Monospace رقمي" },
                  ] as { v: PrintFontFamily; l: string }[]
                ).map((f) => (
                  <button
                    key={f.v}
                    type="button"
                    onClick={() => onUpdateSurface({ fontFamily: f.v })}
                    className={`h-8 rounded-lg border px-1.5 text-xs font-bold transition ${
                      activeSurface.fontFamily === f.v
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border bg-background hover:bg-muted"
                    }`}
                  >
                    {f.l}
                  </button>
                ))}
              </div>
            </div>

            {isBarcodeLabel && (
              <p className="rounded-lg border border-dashed border-border bg-muted/25 p-2 text-xs text-muted-foreground">
                ملصق الباركود يُرتَّب تلقائياً لضمان دقة المسح. الإعدادات المطبّقة فعلياً هنا هي: الخط، الإطار الخارجي، سماكته، إظهار أرقام الباركود، وCSS المخصّص.
              </p>
            )}

            {!isBarcodeLabel && (
              <>
                <NumericSlider label="الهامش العلوي" value={activeSurface.marginTopMm} unit="mm" min={0} max={25} step={1} onChange={(v) => onUpdateSurface({ marginTopMm: v })} />
                <NumericSlider label="الهوامش الجانبية" value={activeSurface.marginSideMm} unit="mm" min={0} max={25} step={1} onChange={(v) => onUpdateSurface({ marginSideMm: v })} />
                <NumericSlider label="الهامش السفلي" value={activeSurface.marginBottomMm} unit="mm" min={0} max={25} step={1} onChange={(v) => onUpdateSurface({ marginBottomMm: v })} />
                <NumericSlider label="تباعد الأسطر" value={Math.round(activeSurface.lineHeight * 100) / 100} unit="×" min={1.15} max={1.85} step={0.05} onChange={(v) => onUpdateSurface({ lineHeight: v })} />
              </>
            )}
            <NumericSlider label="سماكة الحدود" value={activeSurface.borderWidthPx} unit="px" min={0.5} max={3} step={0.5} onChange={(v) => onUpdateSurface({ borderWidthPx: v })} />

            {!isBarcodeLabel && (
              <div>
                <span className="mb-1.5 block text-xs font-bold">نمط حدود الجداول</span>
                <div className="grid grid-cols-2 gap-1.5">
                  {DIVIDER_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => onUpdateSurface({ borderStyle: opt.value })}
                      className={`h-8 rounded-lg border text-xs font-bold transition ${
                        activeSurface.borderStyle === opt.value
                          ? "border-primary bg-primary/10 text-primary"
                          : "border-border bg-background hover:bg-muted"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <ToggleRow
              label="إظهار الإطار الخارجي للورقة"
              checked={activeSurface.showPageFrame}
              onChange={(v) => onUpdateSurface({ showPageFrame: v })}
            />
            {!isBarcodeLabel && (
              <>
                <ToggleRow
                  label="شريط حالة الفاتورة التلقائي (ملغى / مرتجع / آجل)"
                  checked={activeSurface.autoStatusWatermark}
                  onChange={(v) => onUpdateSurface({ autoStatusWatermark: v })}
                />

                {/* العلامة المائية (Watermark) */}
                <div className="space-y-2 rounded-xl border border-border/70 bg-muted/25 p-2.5">
                  <ToggleRow
                    label="تفعيل العلامة المائية (Watermark)"
                    checked={activeSurface.watermarkEnabled}
                    onChange={(v) => onUpdateSurface({ watermarkEnabled: v })}
                  />
                  {activeSurface.watermarkEnabled && (
                    <>
                      <input
                        type="text"
                        aria-label="نص العلامة المائية"
                        value={activeSurface.watermarkText}
                        onChange={(e) => onUpdateSurface({ watermarkText: e.target.value })}
                        placeholder="مكتبة العربية / أصلي"
                        className="h-8 w-full rounded-lg border border-input bg-background px-2 text-xs font-bold"
                      />
                      <NumericSlider
                        label="شفافية العلامة المائية"
                        value={activeSurface.watermarkOpacity}
                        unit="%"
                        min={3}
                        max={25}
                        step={1}
                        onChange={(v) => onUpdateSurface({ watermarkOpacity: v })}
                      />
                    </>
                  )}
                </div>
              </>
            )}

            {isA4 && (
              <div>
                <span className="mb-1.5 block text-xs font-bold">لون هوية المستند A4</span>
                <div className="flex flex-wrap items-center gap-2">
                  {ACCENT_SWATCHES.map((sw) => (
                    <button
                      key={sw.hex}
                      type="button"
                      aria-label={`لون ${sw.name}`}
                      aria-pressed={activeSurface.accentHex.toUpperCase() === sw.hex}
                      onClick={() => onUpdateSurface({ accentHex: sw.hex, tableHeaderBg: sw.hex })}
                      title={sw.name}
                      className={`size-7 rounded-full border-2 transition ${
                        activeSurface.accentHex.toUpperCase() === sw.hex
                          ? "scale-110 border-[var(--macos-focus)] ring-2 ring-[var(--macos-focus-ring)]"
                          : "border-border"
                      }`}
                      style={{ backgroundColor: sw.hex }}
                    />
                  ))}
                  <input
                    type="color"
                    aria-label="اختيار لون هوية مخصّص"
                    value={activeSurface.accentHex}
                    onChange={(e) => onUpdateSurface({ accentHex: e.target.value, tableHeaderBg: e.target.value })}
                    className="h-7 w-9 cursor-pointer rounded border border-border bg-transparent p-0.5"
                    title="اختيار لون مخصّص"
                  />
                </div>
              </div>
            )}

            {/* محرر CSS الطباعي المتقدّم */}
            <div className="space-y-1.5 border-t border-border/70 pt-3">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1 text-xs font-extrabold text-foreground">
                  <Code2 className="size-3.5 text-primary" />
                  CSS طباعي متقدّم (للمحترفين)
                </span>
                {activeSurface.customCss.trim() && (
                  <button
                    type="button"
                    onClick={() => onUpdateSurface({ customCss: "" })}
                    className="text-xs font-bold text-destructive hover:underline"
                  >
                    مسح
                  </button>
                )}
              </div>
              <textarea
                dir="ltr"
                rows={4}
                aria-label="CSS طباعي متقدّم"
                value={activeSurface.customCss}
                onChange={(e) => onUpdateSurface({ customCss: e.target.value })}
                placeholder=".receipt-brand b { letter-spacing: 0.5px; }"
                className="w-full rounded-lg border border-input bg-background p-2 font-mono text-xs leading-relaxed"
              />
            </div>
          </div>
        )}

        {/* ─── التبويب 1: خصائص العنصر الحر 2D أو المكوّن المحدّد بالتفصيل ─── */}
        {tab === "block" && (selectedFloatingElement ? (
          <div className="space-y-3">
            <div className="flex items-start justify-between gap-2 border-b border-border/60 pb-2">
              <div className="min-w-0">
                <div className="text-xs font-bold text-[var(--sem-info)]">عنصر حر 2D فوق الورقة</div>
                <div className="truncate text-sm font-extrabold text-foreground">{selectedFloatingElement.label}</div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => onDuplicateFloatingElement(selectedFloatingElement)}
                  className="inline-flex size-7 items-center justify-center rounded-lg border border-border bg-background hover:bg-muted"
                  aria-label="تكرار العنصر"
                  title="تكرار العنصر"
                >
                  <Copy className="size-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => onRemoveFloatingElement(selectedFloatingElement.id)}
                  className="inline-flex size-7 items-center justify-center rounded-lg border border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/15"
                  aria-label="حذف العنصر"
                  title="حذف العنصر"
                >
                  <Trash2 className="size-3.5" />
                </button>
              </div>
            </div>

            {/* الإحداثيات والأبعاد والتدوير والشفافية والطبقة */}
            <div className="grid grid-cols-2 gap-2 rounded-xl border border-border/70 bg-muted/25 p-2.5">
              <NumericSlider label="الموضع X" value={selectedFloatingElement.xPct} unit="%" min={0} max={95} step={0.5} compact onChange={(v) => onUpdateFloatingElement(selectedFloatingElement.id, { xPct: v })} />
              <NumericSlider label="الموضع Y" value={selectedFloatingElement.yPx} unit="px" min={0} max={1400} step={2} compact onChange={(v) => onUpdateFloatingElement(selectedFloatingElement.id, { yPx: v })} />
              <NumericSlider label="العرض W" value={selectedFloatingElement.widthPx} unit="px" min={24} max={580} step={2} compact onChange={(v) => onUpdateFloatingElement(selectedFloatingElement.id, { widthPx: v })} />
              <NumericSlider label="الارتفاع H" value={selectedFloatingElement.heightPx} unit="px" min={20} max={380} step={2} compact onChange={(v) => onUpdateFloatingElement(selectedFloatingElement.id, { heightPx: v })} />
              <NumericSlider label="التدوير" value={selectedFloatingElement.rotation} unit="°" min={-180} max={180} step={5} compact onChange={(v) => onUpdateFloatingElement(selectedFloatingElement.id, { rotation: v })} />
              <NumericSlider label="الشفافية" value={selectedFloatingElement.opacity} unit="%" min={5} max={100} step={5} compact onChange={(v) => onUpdateFloatingElement(selectedFloatingElement.id, { opacity: v })} />
              <NumericSlider label="الطبقة Z" value={selectedFloatingElement.zIndex} unit="" min={0} max={30} step={1} compact onChange={(v) => onUpdateFloatingElement(selectedFloatingElement.id, { zIndex: v })} />
              <NumericSlider label="الحواف" value={selectedFloatingElement.borderRadius ?? 6} unit="px" min={0} max={99} step={1} compact onChange={(v) => onUpdateFloatingElement(selectedFloatingElement.id, { borderRadius: v })} />
            </div>

            {selectedFloatingElement.type === "image" && (
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => floatImageRef.current?.click()}
                  className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-primary/50 bg-primary/8 text-xs font-bold text-primary hover:bg-primary/15"
                >
                  <ImagePlus className="size-4" />
                  رفع صورة ختم أو توقيع (PNG / WebP)
                </button>
                <input
                  ref={floatImageRef}
                  type="file"
                  aria-label="رفع صورة ختم أو توقيع"
                  accept="image/png,image/webp,image/jpeg"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
                      notify.err("صيغة الصورة غير مدعومة؛ اختر PNG أو WebP أو JPEG فقط.");
                      e.target.value = "";
                      return;
                    }
                    if (file.size > 200_000) {
                      notify.err("حجم الصورة يتجاوز الحد المسموح (200 كيلوبايت).");
                      e.target.value = "";
                      return;
                    }
                    const reader = new FileReader();
                    reader.onload = () => {
                      if (typeof reader.result === "string") {
                        const safe = sanitizeImageSrc(reader.result);
                        if (!safe) {
                          notify.err("محتوى الصورة غير صالح أو غير آمن للطباعة.");
                          return;
                        }
                        onUpdateFloatingElement(selectedFloatingElement.id, { imageDataUrl: safe });
                      }
                    };
                    reader.readAsDataURL(file);
                    e.target.value = "";
                  }}
                />
                <p className="text-xs text-muted-foreground">
                  الحد الأقصى 200 كيلوبايت لضمان سرعة الطباعة الحرارية الفورية.
                </p>
              </div>
            )}

            {(selectedFloatingElement.type === "text" ||
              selectedFloatingElement.type === "stamp" ||
              selectedFloatingElement.type === "badge" ||
              selectedFloatingElement.type === "barcode" ||
              selectedFloatingElement.type === "qr") && (
              <div className="space-y-2">
                {selectedFloatingElement.type === "stamp" && (
                  <div className="flex flex-wrap gap-1">
                    {["مكتبة العربية · معتمد", "مدفوع بالكامل", "نسخة أصلية", "عاجل — توصيل"].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => onUpdateFloatingElement(selectedFloatingElement.id, { text: preset })}
                        className="rounded-md border border-border bg-background px-1.5 py-0.5 text-xs font-bold hover:border-primary/60 hover:text-primary"
                      >
                        {preset}
                      </button>
                    ))}
                  </div>
                )}
                {selectedFloatingElement.type === "qr" && (
                  <div className="space-y-1.5">
                    <label className="block space-y-1">
                      <span className="text-xs font-bold">رابط / محتوى QR الحقيقي (قابل للمسح بالكاميرا)</span>
                      <input
                        type="text"
                        dir="ltr"
                        value={selectedFloatingElement.qrValue ?? ""}
                        onChange={(e) => onUpdateFloatingElement(selectedFloatingElement.id, { qrValue: e.target.value })}
                        placeholder="https://alarabiya.online/store"
                        className="h-8 w-full rounded-lg border border-input bg-background px-2 font-mono text-xs"
                      />
                    </label>
                    <div className="flex flex-wrap gap-1">
                      {[
                        { l: "متجر العربية", u: "https://alarabiya.online/store" },
                        { l: "واتساب الطلبات", u: "https://wa.me/9647838666999" },
                        { l: "إنستغرام", u: "https://instagram.com/alarabiya_st" },
                      ].map((q) => (
                        <button
                          key={q.l}
                          type="button"
                          onClick={() => onUpdateFloatingElement(selectedFloatingElement.id, { qrValue: q.u, text: q.l })}
                          className="rounded-md border border-border bg-background px-1.5 py-0.5 text-xs font-bold hover:border-primary/60 hover:text-primary"
                        >
                          {q.l}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <label className="block space-y-1">
                  <span className="text-xs font-bold">
                    {selectedFloatingElement.type === "qr"
                      ? "التسمية أسفل رمز QR"
                      : selectedFloatingElement.type === "barcode"
                        ? "قيمة الباركود (يدعم {{invoiceNumber}})"
                        : "نص العنصر (يدعم المتغيرات)"}
                  </span>
                  <input
                    type="text"
                    value={selectedFloatingElement.text ?? ""}
                    onChange={(e) => onUpdateFloatingElement(selectedFloatingElement.id, { text: e.target.value })}
                    className="h-8 w-full rounded-lg border border-input bg-background px-2 text-xs font-bold"
                  />
                </label>
                <VariableChips
                  onInsert={(tok) =>
                    appendVar(selectedFloatingElement.text ?? "", tok, (v) =>
                      onUpdateFloatingElement(selectedFloatingElement.id, { text: v }),
                    )
                  }
                />
                {selectedFloatingElement.type !== "qr" && (
                  <NumericSlider
                    label="حجم الخط"
                    value={selectedFloatingElement.fontSize ?? 13}
                    unit="px"
                    min={8}
                    max={42}
                    step={1}
                    onChange={(v) => onUpdateFloatingElement(selectedFloatingElement.id, { fontSize: v })}
                  />
                )}
              </div>
            )}

            <div className="grid grid-cols-2 gap-2">
              <label className="flex items-center justify-between rounded-lg border border-border bg-background px-2 py-1 text-xs font-bold">
                <span>اللون</span>
                <input
                  type="color"
                  value={selectedFloatingElement.color || "#0A6B53"}
                  onChange={(e) => onUpdateFloatingElement(selectedFloatingElement.id, { color: e.target.value })}
                  className="h-6 w-8 cursor-pointer border-0 bg-transparent"
                />
              </label>
              <label className="flex items-center justify-between rounded-lg border border-border bg-background px-2 py-1 text-xs font-bold">
                <span>الإطار</span>
                <input
                  type="color"
                  value={selectedFloatingElement.borderColor || "#0A6B53"}
                  onChange={(e) => onUpdateFloatingElement(selectedFloatingElement.id, { borderColor: e.target.value })}
                  className="h-6 w-8 cursor-pointer border-0 bg-transparent"
                />
              </label>
            </div>
            <NumericSlider
              label="سماكة إطار العنصر"
              value={selectedFloatingElement.borderWidth ?? 0}
              unit="px"
              min={0}
              max={4}
              step={1}
              onChange={(v) => onUpdateFloatingElement(selectedFloatingElement.id, { borderWidth: v })}
            />
          </div>
        ) : isBarcodeLabel ? (
          <div className="space-y-3">
            <div className="rounded-xl border border-dashed border-border bg-muted/25 p-3 text-xs text-muted-foreground">
              ملصقات الباركود تستخدم تخطيطاً تلقائياً لقراءة الماسح. عدّل إظهار الأرقام أدناه، أو افتح تبويب «الورقة» لضبط الخط والإطار وCSS المخصّص.
            </div>
            <ToggleRow
              label="إظهار الرقم أسفل الباركود"
              checked={activeSurface.showBarcodeText}
              onChange={(v) => onUpdateSurface({ showBarcodeText: v })}
            />
          </div>
        ) : !selectedBlock ? (
          <div className="rounded-xl border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
            انقر على أي مكوّن فوق الورقة لتعديل تفاصيله بدقة.
          </div>
        ) : (
          <div className="space-y-3.5">
            <div className="flex items-start justify-between gap-2 border-b border-border/60 pb-2.5">
              <div className="min-w-0">
                <div className="text-xs font-bold text-muted-foreground">المكوّن المحدّد</div>
                <div className="truncate text-sm font-extrabold text-foreground">{selectedBlock.label}</div>
              </div>
              {isLocked && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-muted px-1.5 py-0.5 text-xs font-bold text-muted-foreground">
                  <Lock className="size-3" />
                  محمي
                </span>
              )}
            </div>

            {/* الصندوق الهندسي: المحاذاة + الفراغات + الفواصل + الشروط البرمجية */}
            <div className="space-y-2.5 rounded-xl border border-border/70 bg-muted/25 p-2.5">
              <div className="grid grid-cols-3 gap-1">
                {(
                  [
                    { k: "right", icon: AlignRight, label: "يمين" },
                    { k: "center", icon: AlignCenter, label: "وسط" },
                    { k: "left", icon: AlignLeft, label: "يسار" },
                  ] as const
                ).map(({ k, icon: Icon, label }) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => onUpdateBlock(selectedBlock.id, { align: k })}
                    className={`inline-flex h-7 items-center justify-center gap-1 rounded-lg border text-xs font-bold transition ${
                      selectedBlock.align === k
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Icon className="size-3.5" />
                    {label}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <NumericSlider label="فراغ أعلى" value={selectedBlock.paddingTop ?? 4} unit="px" min={0} max={28} step={1} compact onChange={(v) => onUpdateBlock(selectedBlock.id, { paddingTop: v })} />
                <NumericSlider label="فراغ أسفل" value={selectedBlock.paddingBottom ?? 4} unit="px" min={0} max={28} step={1} compact onChange={(v) => onUpdateBlock(selectedBlock.id, { paddingBottom: v })} />
                <NumericSlider label="فراغ جانبي" value={selectedBlock.paddingX ?? 0} unit="px" min={0} max={28} step={1} compact onChange={(v) => onUpdateBlock(selectedBlock.id, { paddingX: v })} />
                <NumericSlider label="إطار المكوّن" value={selectedBlock.borderWidth ?? 0} unit="px" min={0} max={4} step={1} compact onChange={(v) => onUpdateBlock(selectedBlock.id, { borderWidth: v })} />
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => onUpdateBlock(selectedBlock.id, { italic: !selectedBlock.italic })}
                  className={`h-7 rounded-lg border text-xs font-bold italic ${
                    selectedBlock.italic ? "border-primary bg-primary/10 text-primary" : "border-border bg-background text-muted-foreground"
                  }`}
                >
                  مائل (Italic)
                </button>
                <button
                  type="button"
                  onClick={() => onUpdateBlock(selectedBlock.id, { underline: !selectedBlock.underline })}
                  className={`h-7 rounded-lg border text-xs font-bold underline ${
                    selectedBlock.underline ? "border-primary bg-primary/10 text-primary" : "border-border bg-background text-muted-foreground"
                  }`}
                >
                  تسطير (Underline)
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <span className="mb-1 block text-xs font-bold text-muted-foreground">فاصل علوي</span>
                  <div className="flex flex-wrap gap-1">
                    {DIVIDER_OPTIONS.map((o) => (
                      <button
                        key={o.value}
                        type="button"
                        onClick={() => onUpdateBlock(selectedBlock.id, { dividerTop: o.value })}
                        className={`rounded-md border px-1.5 py-0.5 text-xs font-bold ${
                          (selectedBlock.dividerTop ?? "none") === o.value
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border bg-background text-muted-foreground"
                        }`}
                      >
                        {o.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <span className="mb-1 block text-xs font-bold text-muted-foreground">فاصل سفلي</span>
                  <div className="flex flex-wrap gap-1">
                    {DIVIDER_OPTIONS.map((o) => (
                      <button
                        key={o.value}
                        type="button"
                        onClick={() => onUpdateBlock(selectedBlock.id, { dividerBottom: o.value })}
                        className={`rounded-md border px-1.5 py-0.5 text-xs font-bold ${
                          (selectedBlock.dividerBottom ?? "none") === o.value
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border bg-background text-muted-foreground"
                        }`}
                      >
                        {o.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {!isLocked && (
                <div className="space-y-1.5 border-t border-border/60 pt-2">
                  <span className="flex items-center gap-1 text-xs font-extrabold text-foreground">
                    <Code2 className="size-3 text-primary" />
                    شرط الإظهار البرمجي
                  </span>
                  <select
                    aria-label="شرط الإظهار البرمجي"
                    value={selectedBlock.condition?.type ?? "always"}
                    onChange={(e) =>
                      onUpdateBlock(selectedBlock.id, {
                        condition: {
                          type: e.target.value as PrintConditionType,
                          threshold: selectedBlock.condition?.threshold ?? 25000,
                        },
                      })
                    }
                    className="h-8 w-full rounded-lg border border-input bg-background px-2 text-xs font-bold"
                  >
                    {CONDITION_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  {selectedBlock.condition?.type === "total_gte" && (
                    <label className="flex items-center justify-between gap-2 text-xs font-bold">
                      <span>الحد الأدنى (د.ع):</span>
                      <input
                        type="number"
                        min={0}
                        step={1000}
                        value={selectedBlock.condition.threshold ?? 25000}
                        onChange={(e) =>
                          onUpdateBlock(selectedBlock.id, {
                            condition: { type: "total_gte", threshold: Math.max(0, Number(e.target.value) || 0) },
                          })
                        }
                        className="h-7 w-28 rounded-lg border border-input bg-background px-2 font-mono text-xs"
                      />
                    </label>
                  )}
                </div>
              )}

              {isA4 && (
                <div>
                  <span className="mb-1 block text-xs font-bold text-muted-foreground">خلفية المكوّن (A4)</span>
                  <div className="grid grid-cols-3 gap-1">
                    {(
                      [
                        { v: "none", l: "شفاف" },
                        { v: "subtle", l: "رمادي خفيف" },
                        { v: "accent", l: "بلون الهوية" },
                      ] as { v: PrintBlockBgTint; l: string }[]
                    ).map((opt) => (
                      <button
                        key={opt.v}
                        type="button"
                        onClick={() => onUpdateBlock(selectedBlock.id, { bgTint: opt.v })}
                        className={`h-7 rounded-lg border text-xs font-bold ${
                          (selectedBlock.bgTint ?? "none") === opt.v
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border bg-background text-muted-foreground"
                        }`}
                      >
                        {opt.l}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* ── 1. تفاصيل الترويسة ── */}
            {selectedBlock.kind === "brand_header" && (
              <div className="space-y-2.5">
                <label className="block space-y-1">
                  <span className="text-xs font-bold">العنوان الرئيسي المتصدّر</span>
                  <input
                    type="text"
                    value={activeSurface.primaryTitle}
                    onChange={(e) => onUpdateSurface({ primaryTitle: e.target.value })}
                    className="h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm font-extrabold"
                  />
                </label>
                <NumericSlider label="حجم خط العنوان الرئيسي" value={activeSurface.primaryTitleSize} unit="px" min={16} max={36} step={1} onChange={(v) => onUpdateSurface({ primaryTitleSize: v })} />

                <ToggleRow label="إظهار اسم الشركة أسفل العنوان" checked={activeSurface.showLegalCompany} onChange={(v) => onUpdateSurface({ showLegalCompany: v })} />
                {activeSurface.showLegalCompany && (
                  <>
                    <input
                      type="text"
                      aria-label="اسم الشركة القانوني"
                      placeholder="اسم الشركة الافتراضي من الإعدادات"
                      value={activeSurface.legalCompanyText}
                      onChange={(e) => onUpdateSurface({ legalCompanyText: e.target.value })}
                      className="h-8 w-full rounded-lg border border-input bg-background px-2 text-xs"
                    />
                    <NumericSlider label="حجم خط اسم الشركة" value={activeSurface.legalCompanySize} unit="px" min={9} max={22} step={1} onChange={(v) => onUpdateSurface({ legalCompanySize: v })} />
                  </>
                )}

                <ToggleRow label="إظهار الوصف الفرعي" checked={activeSurface.showSubtitle} onChange={(v) => onUpdateSurface({ showSubtitle: v })} />
                {activeSurface.showSubtitle && (
                  <input
                    type="text"
                    aria-label="الوصف الفرعي للترويسة"
                    placeholder="الوصف الافتراضي (للطباعة والقرطاسية)"
                    value={activeSurface.subtitleText}
                    onChange={(e) => onUpdateSurface({ subtitleText: e.target.value })}
                    className="h-8 w-full rounded-lg border border-input bg-background px-2 text-xs"
                  />
                )}

                <ToggleRow label="إظهار الشعار الرسمي" checked={activeSurface.showLogo} onChange={(v) => onUpdateSurface({ showLogo: v })} />
                {activeSurface.showLogo && (
                  <>
                    <NumericSlider label="حجم الشعار (مع حفظ النسبة)" value={activeSurface.logoSize} unit="px" min={28} max={120} step={1} onChange={(v) => onUpdateSurface({ logoSize: v })} />
                    <NumericSlider label="المسافة بين الشعار والنص" value={activeSurface.logoGapPx} unit="px" min={2} max={28} step={1} onChange={(v) => onUpdateSurface({ logoGapPx: v })} />
                    <div>
                      <span className="mb-1 block text-xs font-bold">موضع الشعار</span>
                      <div className="grid grid-cols-3 gap-1">
                        {(
                          [
                            { v: "right", l: "يمين" },
                            { v: "top", l: "أعلى وسط" },
                            { v: "left", l: "يسار" },
                          ] as const
                        ).map((pos) => (
                          <button
                            key={pos.v}
                            type="button"
                            onClick={() => onUpdateSurface({ logoPosition: pos.v })}
                            className={`h-8 rounded-lg border text-xs font-bold ${
                              activeSurface.logoPosition === pos.v ||
                              (pos.v === "top" && activeSurface.logoPosition === "center")
                                ? "border-primary bg-primary/10 text-primary"
                                : "border-border bg-background"
                            }`}
                          >
                            {pos.l}
                          </button>
                        ))}
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* ── 2. تفاصيل الباركود ── */}
            {selectedBlock.kind === "doc_barcode" && (
              <div className="space-y-2.5">
                <ToggleRow label="إظهار باركود رقم الفاتورة" checked={activeSurface.showBarcode} onChange={(v) => onUpdateSurface({ showBarcode: v })} />
                <NumericSlider label="ارتفاع الباركود" value={activeSurface.barcodeHeightPx} unit="px" min={16} max={60} step={2} onChange={(v) => onUpdateSurface({ barcodeHeightPx: v })} />
                <ToggleRow label="إظهار الرقم أسفل الباركود" checked={activeSurface.showBarcodeText} onChange={(v) => onUpdateSurface({ showBarcodeText: v })} />
              </div>
            )}

            {/* ── 3. تفاصيل بيانات الفاتورة والعميل ── */}
            {selectedBlock.kind === "meta_grid" && (
              <div className="space-y-2.5">
                <div className="grid grid-cols-2 gap-1.5">
                  {([2, 1] as const).map((cols) => (
                    <button
                      key={cols}
                      type="button"
                      onClick={() => onUpdateSurface({ metaColumns: cols })}
                      className={`h-8 rounded-lg border text-xs font-bold ${
                        activeSurface.metaColumns === cols
                          ? "border-primary bg-primary/10 text-primary"
                          : "border-border bg-background"
                      }`}
                    >
                      {cols === 2 ? "عمودان (قياسي)" : "عمود واحد مفصّل"}
                    </button>
                  ))}
                </div>
                <NumericSlider label="حجم خط البيانات" value={activeSurface.metaFontSize} unit="px" min={8.5} max={15} step={0.5} onChange={(v) => onUpdateSurface({ metaFontSize: v })} />
                <ToggleRow label="إظهار اسم الكاشير" checked={activeSurface.showCashier} onChange={(v) => onUpdateSurface({ showCashier: v })} />
                <ToggleRow label="إظهار رقم الوردية" checked={activeSurface.showShift} onChange={(v) => onUpdateSurface({ showShift: v })} />
                <ToggleRow label="إظهار هاتف العميل" checked={activeSurface.showCustomerPhone} onChange={(v) => onUpdateSurface({ showCustomerPhone: v })} />
                <ToggleRow label="إظهار عنوان العميل" checked={activeSurface.showCustomerAddress} onChange={(v) => onUpdateSurface({ showCustomerAddress: v })} />

                <div className="space-y-1.5 border-t border-border/60 pt-2">
                  <span className="block text-xs font-extrabold text-muted-foreground">تخصيص مسميات الحقول</span>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(
                      [
                        ["invoiceNo", "الفاتورة"],
                        ["date", "التاريخ"],
                        ["cashier", "الكاشير"],
                        ["shift", "الوردية"],
                        ["customer", "العميل"],
                        ["phone", "الهاتف"],
                      ] as const
                    ).map(([key, ph]) => (
                      <input
                        key={key}
                        type="text"
                        aria-label={`تسمية حقل ${ph}`}
                        placeholder={ph}
                        value={activeSurface.metaLabels[key]}
                        onChange={(e) =>
                          onUpdateSurface({
                            metaLabels: { ...activeSurface.metaLabels, [key]: e.target.value },
                          })
                        }
                        className="h-7 rounded-lg border border-input bg-background px-2 text-xs font-bold"
                      />
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* ── 4. تفاصيل جدول الأصناف ── */}
            {selectedBlock.kind === "items_table" && (
              <div className="space-y-2.5">
                <ToggleRow label="إظهار عمود التسلسل (#)" checked={activeSurface.showIndexCol} onChange={(v) => onUpdateSurface({ showIndexCol: v })} />
                <ToggleRow label="إظهار عمود الوحدة" checked={activeSurface.showUnitCol} onChange={(v) => onUpdateSurface({ showUnitCol: v })} />
                <ToggleRow label="إظهار عمود السعر" checked={activeSurface.showPriceCol} onChange={(v) => onUpdateSurface({ showPriceCol: v })} />
                <ToggleRow label="إظهار عمود الباركود" checked={activeSurface.showBarcodeCol} onChange={(v) => onUpdateSurface({ showBarcodeCol: v })} />
                <ToggleRow label="إظهار سطر ملخص عدد الأصناف" checked={activeSurface.showItemsSummaryRow} onChange={(v) => onUpdateSurface({ showItemsSummaryRow: v })} />
                <ToggleRow label="تظليل الصفوف المتبادلة (Zebra)" checked={activeSurface.tableZebra} onChange={(v) => onUpdateSurface({ tableZebra: v })} />

                <div className="grid grid-cols-2 gap-2">
                  <label className="flex items-center justify-between rounded-lg border border-border bg-background px-2 py-1 text-xs font-bold">
                    <span>خلفية الرأس</span>
                    <input
                      type="color"
                      value={activeSurface.tableHeaderBg}
                      onChange={(e) => onUpdateSurface({ tableHeaderBg: e.target.value })}
                      className="h-6 w-8 cursor-pointer rounded border-0 bg-transparent"
                    />
                  </label>
                  <label className="flex items-center justify-between rounded-lg border border-border bg-background px-2 py-1 text-xs font-bold">
                    <span>نص الرأس</span>
                    <input
                      type="color"
                      value={activeSurface.tableHeaderText}
                      onChange={(e) => onUpdateSurface({ tableHeaderText: e.target.value })}
                      className="h-6 w-8 cursor-pointer rounded border-0 bg-transparent"
                    />
                  </label>
                </div>

                <NumericSlider label="حجم خط رأس الجدول" value={activeSurface.tableHeaderFontSize} unit="px" min={9} max={15} step={0.5} onChange={(v) => onUpdateSurface({ tableHeaderFontSize: v })} />
                <NumericSlider label="حجم خط أصناف الجدول" value={activeSurface.tableBodyFontSize} unit="px" min={9} max={15} step={0.5} onChange={(v) => onUpdateSurface({ tableBodyFontSize: v })} />

                <div>
                  <span className="mb-1 block text-xs font-bold">كثافة الصفوف</span>
                  <div className="grid grid-cols-3 gap-1">
                    {(["compact", "normal", "relaxed"] as const).map((d) => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => onUpdateSurface({ density: d })}
                        className={`h-7 rounded-lg border text-xs font-bold ${
                          activeSurface.density === d
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border bg-background"
                        }`}
                      >
                        {d === "compact" ? "مضغوط" : d === "normal" ? "قياسي" : "مريح"}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5 border-t border-border/60 pt-2">
                  <span className="block text-xs font-extrabold text-muted-foreground">عروض الأعمدة (%)</span>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(
                      [
                        ["name", "المنتج", 20, 65],
                        ["unit", "الوحدة", 8, 25],
                        ["qty", "الكمية", 7, 22],
                        ["price", "السعر", 10, 30],
                        ["total", "المبلغ", 12, 32],
                      ] as const
                    ).map(([key, lbl, min, max]) => (
                      <NumericSlider
                        key={key}
                        label={lbl}
                        value={activeSurface.tableColWidths[key]}
                        unit="%"
                        min={min}
                        max={max}
                        step={1}
                        compact
                        onChange={(v) =>
                          onUpdateSurface({
                            tableColWidths: { ...activeSurface.tableColWidths, [key]: v },
                          })
                        }
                      />
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5 border-t border-border/60 pt-2">
                  <span className="block text-xs font-extrabold text-muted-foreground">ترتيب أعمدة الجدول</span>
                  <div className="space-y-1">
                    {((activeSurface.tableColOrder?.length ? activeSurface.tableColOrder : DEFAULT_TABLE_COL_ORDER) as PrintTableColKey[]).map(
                      (colKey, idx, arr) => {
                        const colNameMap: Record<PrintTableColKey, string> = {
                          index: activeSurface.tableColLabels.index || "#",
                          name: activeSurface.tableColLabels.name || "المنتج",
                          barcode: activeSurface.tableColLabels.barcode || "الباركود",
                          unit: activeSurface.tableColLabels.unit || "الوحدة",
                          qty: activeSurface.tableColLabels.qty || "الكمية",
                          price: activeSurface.tableColLabels.price || "السعر",
                          total: activeSurface.tableColLabels.total || "المبلغ",
                        };
                        const moveCol = (delta: -1 | 1) => {
                          const target = idx + delta;
                          if (target < 0 || target >= arr.length) return;
                          const next = [...arr];
                          const [item] = next.splice(idx, 1);
                          next.splice(target, 0, item!);
                          onUpdateSurface({ tableColOrder: next });
                        };
                        return (
                          <div
                            key={colKey}
                            className="flex items-center justify-between rounded-lg border border-border/70 bg-background px-2 py-1 text-xs font-bold"
                          >
                            <span>{colNameMap[colKey]}</span>
                            <div className="flex items-center gap-0.5">
                              <button
                                type="button"
                                disabled={idx === 0}
                                aria-label={`تحريك العمود ${colNameMap[colKey]} يميناً`}
                                onClick={() => moveCol(-1)}
                                className="inline-flex size-5 items-center justify-center rounded hover:bg-muted disabled:opacity-30"
                                title="تحريك العمود يميناً"
                              >
                                <ArrowUp aria-hidden className="size-3" />
                              </button>
                              <button
                                type="button"
                                disabled={idx === arr.length - 1}
                                aria-label={`تحريك العمود ${colNameMap[colKey]} يساراً`}
                                onClick={() => moveCol(1)}
                                className="inline-flex size-5 items-center justify-center rounded hover:bg-muted disabled:opacity-30"
                                title="تحريك العمود يساراً"
                              >
                                <ArrowDown aria-hidden className="size-3" />
                              </button>
                            </div>
                          </div>
                        );
                      },
                    )}
                  </div>
                </div>

                <div className="space-y-1.5 border-t border-border/60 pt-2">
                  <span className="block text-xs font-extrabold text-muted-foreground">عناوين الأعمدة</span>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(
                      [
                        ["name", "المنتج"],
                        ["unit", "الوحدة"],
                        ["qty", "الكمية"],
                        ["price", "السعر"],
                        ["total", "المبلغ"],
                      ] as const
                    ).map(([key, ph]) => (
                      <input
                        key={key}
                        type="text"
                        aria-label={`تسمية عمود ${ph}`}
                        placeholder={ph}
                        value={activeSurface.tableColLabels[key]}
                        onChange={(e) =>
                          onUpdateSurface({
                            tableColLabels: { ...activeSurface.tableColLabels, [key]: e.target.value },
                          })
                        }
                        className="h-7 rounded-lg border border-input bg-background px-2 text-xs font-bold"
                      />
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* ── 5. تفاصيل صندوق الإجماليات ── */}
            {selectedBlock.kind === "totals_box" && (
              <div className="space-y-2.5">
                <ToggleRow label="إظهار المجموع الفرعي" checked={activeSurface.showSubtotalRow} onChange={(v) => onUpdateSurface({ showSubtotalRow: v })} />
                <ToggleRow label="إظهار سطر الخصم" checked={activeSurface.showDiscountRow} onChange={(v) => onUpdateSurface({ showDiscountRow: v })} />
                <ToggleRow label="إظهار المبلغ كتابة (التفقيط)" checked={activeSurface.showTafqeet} onChange={(v) => onUpdateSurface({ showTafqeet: v })} />
                <ToggleRow label="إظهار طريقة الدفع" checked={activeSurface.showPaymentMethodRow} onChange={(v) => onUpdateSurface({ showPaymentMethodRow: v })} />
                <ToggleRow label="إظهار المبلغ المدفوع" checked={activeSurface.showPaidRow} onChange={(v) => onUpdateSurface({ showPaidRow: v })} />
                <NumericSlider label="حجم خط الإجمالي النهائي" value={activeSurface.totalsGrandFontSize} unit="px" min={13} max={26} step={1} onChange={(v) => onUpdateSurface({ totalsGrandFontSize: v })} />
                <div>
                  <span className="mb-1 block text-xs font-bold">نمط شريط الإجمالي النهائي</span>
                  <div className="grid grid-cols-3 gap-1">
                    {(
                      [
                        { v: "filled", l: "ممتلئ داكن" },
                        { v: "outlined", l: "إطار مزدوج" },
                        { v: "minimal", l: "بسيط" },
                      ] as { v: PrintTotalsStyle; l: string }[]
                    ).map((st) => (
                      <button
                        key={st.v}
                        type="button"
                        onClick={() => onUpdateSurface({ totalsBoxStyle: st.v })}
                        className={`h-7 rounded-lg border text-xs font-bold ${
                          activeSurface.totalsBoxStyle === st.v
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border bg-background"
                        }`}
                      >
                        {st.l}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* ── 6. تفاصيل QR ── */}
            {selectedBlock.kind === "qr_verify" && (
              <div className="space-y-2.5">
                <NumericSlider label="حجم رمز QR" value={activeSurface.qrSizeMm} unit="mm" min={12} max={36} step={1} onChange={(v) => onUpdateSurface({ qrSizeMm: v })} />
                <label className="block space-y-1">
                  <span className="text-xs font-bold">النص المصاحب للرمز</span>
                  <input
                    type="text"
                    value={activeSurface.qrCaption}
                    onChange={(e) => onUpdateSurface({ qrCaption: e.target.value })}
                    className="h-8 w-full rounded-lg border border-input bg-background px-2 text-xs"
                  />
                </label>
              </div>
            )}

            {/* ── 7. تفاصيل التواقيع ── */}
            {selectedBlock.kind === "signatures" && (
              <div className="space-y-2.5">
                <ToggleRow label="إظهار دائرة الختم الرسمي" checked={activeSurface.showStampSlot} onChange={(v) => onUpdateSurface({ showStampSlot: v })} />
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold">خانات التواقيع ({activeSurface.signatureLabels.length})</span>
                    {activeSurface.signatureLabels.length < 3 && (
                      <button
                        type="button"
                        onClick={() =>
                          onUpdateSurface({
                            signatureLabels: [...activeSurface.signatureLabels, "اعتماد الإدارة"],
                          })
                        }
                        className="inline-flex items-center gap-0.5 text-xs font-bold text-primary hover:underline"
                      >
                        <Plus className="size-3" />
                        إضافة خانة
                      </button>
                    )}
                  </div>
                  {activeSurface.signatureLabels.map((lbl, idx) => (
                    <div key={idx} className="flex items-center gap-1">
                      <input
                        type="text"
                        aria-label={`عنوان خانة التوقيع ${idx + 1}`}
                        value={lbl}
                        onChange={(e) => {
                          const next = [...activeSurface.signatureLabels];
                          next[idx] = e.target.value;
                          onUpdateSurface({ signatureLabels: next });
                        }}
                        className="h-8 flex-1 rounded-lg border border-input bg-background px-2 text-xs font-bold"
                      />
                      {activeSurface.signatureLabels.length > 1 && (
                        <button
                          type="button"
                          onClick={() =>
                            onUpdateSurface({
                              signatureLabels: activeSurface.signatureLabels.filter((_, i) => i !== idx),
                            })
                          }
                          aria-label="حذف خانة التوقيع"
                          title="حذف خانة التوقيع"
                          className="inline-flex size-8 items-center justify-center rounded-lg text-destructive hover:bg-destructive/10"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* ── 8. تفاصيل التذييل والتواصل ── */}
            {selectedBlock.kind === "footer_contacts" && (
              <div className="space-y-2.5">
                <NumericSlider label="حجم خط التذييل" value={activeSurface.footerFontSize} unit="px" min={8} max={14} step={0.5} onChange={(v) => onUpdateSurface({ footerFontSize: v })} />
                <ToggleRow label="إظهار أرقام الهواتف" checked={activeSurface.showPhones} onChange={(v) => onUpdateSurface({ showPhones: v })} />
                {activeSurface.showPhones && (
                  <textarea
                    rows={1}
                    aria-label="أرقام التواصل المطبوعة"
                    placeholder="أرقام التواصل المطبوعة (اختياري)"
                    value={activeSurface.customPhonesText}
                    onChange={(e) => onUpdateSurface({ customPhonesText: e.target.value })}
                    className="w-full rounded-lg border border-input bg-background px-2 py-1.5 font-mono text-xs"
                  />
                )}
                <ToggleRow label="إظهار العنوان" checked={activeSurface.showAddress} onChange={(v) => onUpdateSurface({ showAddress: v })} />
                {activeSurface.showAddress && (
                  <input
                    type="text"
                    aria-label="العنوان المطبوع"
                    placeholder="عنوان مخصّص (اختياري)"
                    value={activeSurface.customAddressText}
                    onChange={(e) => onUpdateSurface({ customAddressText: e.target.value })}
                    className="h-8 w-full rounded-lg border border-input bg-background px-2 text-xs"
                  />
                )}
                <ToggleRow label="إظهار حسابات المتجر والتواصل" checked={activeSurface.showSocialHandle} onChange={(v) => onUpdateSurface({ showSocialHandle: v })} />
                {activeSurface.showSocialHandle && (
                  <input
                    type="text"
                    aria-label="حسابات المتجر والتواصل"
                    value={activeSurface.socialHandle}
                    onChange={(e) => onUpdateSurface({ socialHandle: e.target.value })}
                    className="h-8 w-full rounded-lg border border-input bg-background px-2 font-mono text-xs"
                  />
                )}
                <label className="block space-y-1">
                  <span className="text-xs font-bold">عبارة الشكر والتذييل</span>
                  <input
                    type="text"
                    value={activeSurface.footerNote}
                    onChange={(e) => onUpdateSurface({ footerNote: e.target.value })}
                    className="h-8 w-full rounded-lg border border-input bg-background px-2 text-xs"
                  />
                </label>
                <VariableChips onInsert={(tok) => appendVar(activeSurface.footerNote, tok, (v) => onUpdateSurface({ footerNote: v }))} />
                <label className="block space-y-1">
                  <span className="text-xs font-bold">سياسة الاستبدال / الاعتماد</span>
                  <textarea
                    rows={2}
                    value={activeSurface.returnPolicyText}
                    onChange={(e) => onUpdateSurface({ returnPolicyText: e.target.value })}
                    className="w-full rounded-lg border border-input bg-background p-2 text-xs"
                  />
                </label>
              </div>
            )}

            {/* ── 9. جميع المكوّنات المخصّصة والمتخصّصة (بما فيها جدول الحقول KV) ── */}
            {isCustomBlock && (
              <div className="space-y-2.5">
                {selectedBlock.kind !== "custom_divider" && (
                  <>
                    {selectedBlock.kind !== "custom_promo" &&
                      selectedBlock.kind !== "custom_note" &&
                      selectedBlock.kind !== "custom_social" &&
                      selectedBlock.kind !== "signature_strip" && (
                        <label className="block space-y-1">
                          <span className="text-xs font-bold">عنوان المكوّن</span>
                          <input
                            type="text"
                            value={selectedBlock.title ?? ""}
                            onChange={(e) => onUpdateBlock(selectedBlock.id, { title: e.target.value })}
                            placeholder={selectedBlock.label}
                            className="h-8 w-full rounded-lg border border-input bg-background px-2 text-xs font-bold"
                          />
                        </label>
                      )}

                    {selectedBlock.kind === "kv_grid" ? (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold">صفوف الجدول ({selectedBlock.rows?.length ?? 0})</span>
                          <button
                            type="button"
                            onClick={() =>
                              onUpdateBlock(selectedBlock.id, {
                                rows: [...(selectedBlock.rows ?? []), { label: "حقل جديد", value: "{{invoiceNumber}}" }],
                              })
                            }
                            className="inline-flex items-center gap-0.5 text-xs font-bold text-primary hover:underline"
                          >
                            <Plus className="size-3" />
                            إضافة صف
                          </button>
                        </div>
                        {(selectedBlock.rows ?? []).map((rw, idx) => (
                          <div key={idx} className="grid grid-cols-[1fr_1fr_auto] items-center gap-1">
                            <input
                              type="text"
                              aria-label={`تسمية الصف ${idx + 1}`}
                              value={rw.label}
                              placeholder="التسمية"
                              onChange={(e) => {
                                const next = [...(selectedBlock.rows ?? [])];
                                next[idx] = { ...rw, label: e.target.value };
                                onUpdateBlock(selectedBlock.id, { rows: next });
                              }}
                              className="h-7 rounded-md border border-input bg-background px-1.5 text-xs font-bold"
                            />
                            <input
                              type="text"
                              aria-label={`قيمة الصف ${idx + 1}`}
                              value={rw.value}
                              placeholder="القيمة أو {{...}}"
                              onChange={(e) => {
                                const next = [...(selectedBlock.rows ?? [])];
                                next[idx] = { ...rw, value: e.target.value };
                                onUpdateBlock(selectedBlock.id, { rows: next });
                              }}
                              className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                onUpdateBlock(selectedBlock.id, {
                                  rows: (selectedBlock.rows ?? []).filter((_, i) => i !== idx),
                                })
                              }
                              aria-label="حذف صف الجدول"
                              title="حذف صف الجدول"
                              className="inline-flex size-7 items-center justify-center rounded text-destructive hover:bg-destructive/10"
                            >
                              <Trash2 className="size-3" />
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <>
                        <label className="block space-y-1">
                          <span className="text-xs font-bold">
                            {selectedBlock.kind === "signature_strip"
                              ? "مسميات التواقيع (افصل بينها بعلامة |)"
                              : "نص المكوّن (يدعم المتغيرات الحية)"}
                          </span>
                          <textarea
                            rows={3}
                            value={selectedBlock.text ?? ""}
                            onChange={(e) => onUpdateBlock(selectedBlock.id, { text: e.target.value })}
                            className="w-full rounded-lg border border-input bg-background p-2 text-xs"
                          />
                        </label>
                        <VariableChips
                          onInsert={(tok) =>
                            appendVar(selectedBlock.text ?? "", tok, (v) => onUpdateBlock(selectedBlock.id, { text: v }))
                          }
                        />
                      </>
                    )}
                    <NumericSlider label="حجم الخط" value={selectedBlock.fontSize ?? 11} unit="px" min={8} max={24} step={1} onChange={(v) => onUpdateBlock(selectedBlock.id, { fontSize: v })} />
                    <NumericSlider label="استدارة الحواف" value={selectedBlock.borderRadius ?? 4} unit="px" min={0} max={24} step={1} onChange={(v) => onUpdateBlock(selectedBlock.id, { borderRadius: v })} />
                    <div>
                      <span className="mb-1 block text-xs font-bold">سماكة الخط</span>
                      <div className="grid grid-cols-2 gap-1">
                        {WEIGHT_OPTIONS.map((w) => (
                          <button
                            key={w.value}
                            type="button"
                            onClick={() => onUpdateBlock(selectedBlock.id, { fontWeight: w.value })}
                            className={`h-7 rounded-lg border text-xs font-bold ${
                              (selectedBlock.fontWeight ?? "bold") === w.value
                                ? "border-primary bg-primary/10 text-primary"
                                : "border-border bg-background"
                            }`}
                          >
                            {w.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => onRemoveBlock(selectedBlock.id)}
                  className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-lg border border-destructive/40 bg-destructive/10 text-xs font-bold text-destructive hover:bg-destructive/15"
                >
                  <Trash2 className="size-3.5" />
                  حذف هذا المكوّن
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
    </aside>
  );
}

function VariableChips({ onInsert }: { onInsert: (token: string) => void }) {
  return (
    <div className="space-y-1">
      <span className="block text-xs font-bold text-muted-foreground">إدراج متغير حي من الفاتورة:</span>
      <div className="flex flex-wrap gap-1">
        {PRINT_TEMPLATE_VARIABLES.slice(0, 7).map((v) => (
          <button
            key={v.token}
            type="button"
            onClick={() => onInsert(v.token)}
            title={v.token}
            className="rounded-md border border-primary/30 bg-primary/8 px-1.5 py-0.5 text-xs font-bold text-primary hover:bg-primary/15"
          >
            + {v.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function ToggleRow({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-border/70 bg-background px-2.5 py-1.5 text-xs font-bold">
      <span>{label}</span>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="size-4 accent-primary"
      />
    </label>
  );
}

/** شريط تمرير + حقل رقمي مباشر للدقة الهندسية (px / mm / %). */
function NumericSlider({
  label,
  value,
  unit,
  min,
  max,
  step,
  compact,
  onChange,
}: {
  label: string;
  value: number;
  unit: string;
  min: number;
  max: number;
  step: number;
  compact?: boolean;
  onChange: (v: number) => void;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-1 text-xs font-bold">
        <span className={compact ? "text-xs text-muted-foreground" : ""}>{label}</span>
        <div className="flex items-center gap-0.5 rounded-md border border-border bg-background px-1">
          <input
            type="number"
            aria-label={label}
            min={min}
            max={max}
            step={step}
            value={value}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)));
            }}
            dir="ltr"
            className="w-11 bg-transparent py-0.5 text-center font-mono text-xs font-extrabold outline-none"
          />
          <span className="font-mono text-xs text-muted-foreground">{unit}</span>
        </div>
      </div>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-primary"
      />
    </div>
  );
}
