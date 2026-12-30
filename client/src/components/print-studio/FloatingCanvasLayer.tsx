import { useState } from "react";
import { AlignCenterHorizontal, Copy, Lock, RotateCw, Trash2, Unlock } from "lucide-react";
import {
  resolvePrintTemplateVars,
  type PrintFloatingElement,
  type PrintSurfaceKey,
  type PrintTemplateContext,
} from "@shared/printDesignConfig";
import { code128Svg } from "@/lib/printing/barcode";
import { qrCodeSvgSync } from "@/lib/printing/qr";

const isThermalSurface = (s: PrintSurfaceKey) =>
  s === "thermal80" || s === "workOrder80" || s === "shiftClose80";

const WEIGHT_MAP = {
  normal: 400,
  medium: 600,
  bold: 700,
  extrabold: 900,
} as const;

interface FloatingCanvasLayerProps {
  elements: PrintFloatingElement[];
  selectedId: string | null;
  paperWidthPx: number;
  zoom: number;
  snapGrid: boolean;
  surface: PrintSurfaceKey;
  sampleCtx: PrintTemplateContext;
  onSelect: (id: string) => void;
  onChange: (id: string, patch: Partial<PrintFloatingElement>, commit?: boolean) => void;
  onDuplicate: (el: PrintFloatingElement) => void;
  onDelete: (id: string) => void;
}

/** طبقة عناصر حرة 2D فوق الورقة (سحب حر + تحجيم + تدوير + تحرير نصي مباشر) بنمط Figma/Canva. */
export function FloatingCanvasLayer({
  elements,
  selectedId,
  paperWidthPx,
  zoom,
  snapGrid,
  surface,
  sampleCtx,
  onSelect,
  onChange,
  onDuplicate,
  onDelete,
}: FloatingCanvasLayerProps) {
  const [liveHud, setLiveHud] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);

  if (elements.length === 0) return null;

  const scale = zoom / 100 || 1;
  const snap = (v: number) => (snapGrid ? Math.round(v / 4) * 4 : Math.round(v));

  const startDrag = (el: PrintFloatingElement, e: React.PointerEvent) => {
    if (editingId === el.id || el.locked) return;
    e.preventDefault();
    e.stopPropagation();
    onSelect(el.id);

    const startX = e.clientX;
    const startY = e.clientY;
    const origXPx = (el.xPct / 100) * paperWidthPx;
    const origYPx = el.yPx;
    let lastXPct = el.xPct;
    let lastYPx = el.yPx;

    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / scale;
      const dy = (ev.clientY - startY) / scale;
      const nextXPx = Math.min(paperWidthPx - 20, Math.max(0, snap(origXPx + dx)));
      const nextYPx = Math.min(1350, Math.max(0, snap(origYPx + dy)));
      lastXPct = Math.min(95, Math.max(0, Math.round((nextXPx / paperWidthPx) * 1000) / 10));
      lastYPx = nextYPx >= 0 ? nextYPx : 0;
      setLiveHud(`X: ${lastXPct}% · Y: ${lastYPx}px`);
      onChange(el.id, { xPct: lastXPct, yPx: lastYPx }, false);
    };

    const onUp = () => {
      setLiveHud(null);
      onChange(el.id, { xPct: lastXPct, yPx: lastYPx }, true);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const startResize = (el: PrintFloatingElement, e: React.PointerEvent) => {
    if (el.locked) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const origW = el.widthPx;
    const origH = el.heightPx;
    let nextW = origW;
    let nextH = origH;

    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / scale;
      const dy = (ev.clientY - startY) / scale;
      nextW = Math.min(580, Math.max(24, snap(origW + dx)));
      nextH = Math.min(380, Math.max(20, snap(origH + dy)));
      setLiveHud(`${nextW} × ${nextH}px`);
      onChange(el.id, { widthPx: nextW, heightPx: nextH }, false);
    };

    const onUp = () => {
      setLiveHud(null);
      onChange(el.id, { widthPx: nextW, heightPx: nextH }, true);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const startRotate = (el: PrintFloatingElement, e: React.PointerEvent) => {
    if (el.locked) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const origRot = el.rotation;
    let nextRot = origRot;

    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / scale;
      nextRot = Math.max(-180, Math.min(180, Math.round((origRot + dx * 0.8) / 5) * 5));
      setLiveHud(`${nextRot}°`);
      onChange(el.id, { rotation: nextRot }, false);
    };

    const onUp = () => {
      setLiveHud(null);
      onChange(el.id, { rotation: nextRot }, true);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  return (
    <div className="pointer-events-none absolute inset-0 z-20 overflow-visible">
      {elements.map((el) => {
        const selected = selectedId === el.id;
        const resolvedText = resolvePrintTemplateVars(el.text || el.label, sampleCtx);
        const thermal = isThermalSurface(surface);
        const inkColor = thermal ? "#000000" : el.color || "#0A6B53";
        const borderCol = thermal ? "#000000" : el.borderColor || inkColor;

        return (
          <div
            key={el.id}
            onPointerDown={(e) => startDrag(el, e)}
            onClick={(e) => {
              e.stopPropagation();
              onSelect(el.id);
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              if (!el.locked && (el.type === "text" || el.type === "stamp" || el.type === "badge")) setEditingId(el.id);
            }}
            style={{
              left: `${el.xPct}%`,
              top: `${el.yPx}px`,
              width: `${el.widthPx}px`,
              height: `${el.heightPx}px`,
              zIndex: el.zIndex + 10,
              opacity: el.opacity / 100,
              transform: `rotate(${el.rotation}deg)`,
            }}
            className={`pointer-events-auto absolute select-none ${
              editingId === el.id ? "cursor-text" : "cursor-move"
            } ${selected ? "ring-2 ring-sky-500" : "hover:ring-1 hover:ring-dashed hover:ring-sky-500/75"}`}
          >
            {/* شريط أدوات عائم فوق العنصر الحر المحدّد */}
            {selected && (
              <div
                dir="rtl"
                onPointerDown={(e) => e.stopPropagation()}
                className="absolute -top-7 right-0 z-30 flex items-center gap-0.5 whitespace-nowrap rounded-md border border-border/80 bg-popover/95 px-1.5 py-0.5 text-xs font-bold text-popover-foreground shadow-md backdrop-blur-md"
              >
                <span className="max-w-[82px] truncate px-0.5">{el.label}</span>
                <button
                  type="button"
                  onClick={() => {
                    const centerPct = Math.min(95, Math.max(0, Math.round((((paperWidthPx - el.widthPx) / 2) / paperWidthPx) * 1000) / 10));
                    onChange(el.id, { xPct: centerPct }, true);
                  }}
                  disabled={el.locked}
                  className="inline-flex size-5 items-center justify-center rounded hover:bg-muted disabled:opacity-35"
                  aria-label="توسيط أفقي تلقائي"
                  title="توسيط أفقي تلقائي"
                >
                  <AlignCenterHorizontal aria-hidden="true" className="size-3" />
                </button>
                <button
                  type="button"
                  onPointerDown={(e) => startRotate(el, e)}
                  disabled={el.locked}
                  className="inline-flex size-5 cursor-ew-resize items-center justify-center rounded hover:bg-muted disabled:opacity-35"
                  aria-label="اسحب للتدوير"
                  title="اسحب للتدوير"
                >
                  <RotateCw aria-hidden="true" className="size-3" />
                </button>
                <button
                  type="button"
                  onClick={() => onChange(el.id, { locked: !el.locked }, true)}
                  className="inline-flex size-5 items-center justify-center rounded hover:bg-muted"
                  aria-label={el.locked ? "فتح القفل" : "قفل الموضع"}
                  title={el.locked ? "فتح القفل" : "قفل الموضع"}
                >
                  {el.locked ? <Lock aria-hidden="true" className="size-3 text-[var(--sem-warn)]" /> : <Unlock aria-hidden="true" className="size-3" />}
                </button>
                <button
                  type="button"
                  onClick={() => onDuplicate(el)}
                  className="inline-flex size-5 items-center justify-center rounded hover:bg-muted"
                  aria-label="تكرار العنصر"
                  title="تكرار العنصر"
                >
                  <Copy aria-hidden="true" className="size-3" />
                </button>
                <button
                  type="button"
                  onClick={() => onDelete(el.id)}
                  className="inline-flex size-5 items-center justify-center rounded text-[var(--sem-neg)] hover:bg-[var(--sem-neg-bg)]"
                  aria-label="حذف العنصر"
                  title="حذف العنصر"
                >
                  <Trash2 aria-hidden="true" className="size-3" />
                </button>
              </div>
            )}

            {/* المحتوى الفعلي للعنصر الحر */}
            {el.type === "text" && (
              <div
                className="flex h-full w-full items-center justify-center overflow-hidden px-1.5 text-center leading-tight"
                style={{
                  fontSize: `${el.fontSize ?? 13}px`,
                  fontWeight: WEIGHT_MAP[el.fontWeight ?? "bold"],
                  color: inkColor,
                  backgroundColor: el.bgColor && el.bgColor !== "transparent" ? el.bgColor : undefined,
                  border: el.borderWidth ? `${el.borderWidth}px solid ${borderCol}` : undefined,
                  borderRadius: `${el.borderRadius ?? 6}px`,
                }}
              >
                {editingId === el.id ? (
                  <input
                    type="text"
                    autoFocus
                    aria-label={el.label}
                    value={el.text ?? ""}
                    onChange={(e) => onChange(el.id, { text: e.target.value }, false)}
                    onBlur={() => {
                      setEditingId(null);
                      onChange(el.id, { text: el.text }, true);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === "Escape") {
                        setEditingId(null);
                        onChange(el.id, { text: el.text }, true);
                      }
                    }}
                    className="w-full bg-transparent text-center outline-none"
                  />
                ) : (
                  <span>{resolvedText}</span>
                )}
              </div>
            )}

            {el.type === "stamp" && (
              <div
                className="flex h-full w-full flex-col items-center justify-center border-2 border-double px-2 text-center font-black uppercase leading-tight"
                style={{
                  fontSize: `${el.fontSize ?? 13}px`,
                  color: inkColor,
                  borderColor: borderCol,
                  borderRadius: `${el.borderRadius ?? 99}px`,
                  backgroundColor: el.bgColor && el.bgColor !== "transparent" ? el.bgColor : undefined,
                }}
              >
                {editingId === el.id ? (
                  <input
                    type="text"
                    autoFocus
                    aria-label={el.label}
                    value={el.text ?? ""}
                    onChange={(e) => onChange(el.id, { text: e.target.value }, false)}
                    onBlur={() => {
                      setEditingId(null);
                      onChange(el.id, { text: el.text }, true);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === "Escape") {
                        setEditingId(null);
                        onChange(el.id, { text: el.text }, true);
                      }
                    }}
                    className="w-full bg-transparent text-center outline-none"
                  />
                ) : (
                  <span>{resolvedText}</span>
                )}
              </div>
            )}

            {el.type === "image" && (
              <img
                src={el.imageDataUrl || "/logo.png"}
                alt={el.label}
                draggable={false}
                className="h-full w-full object-contain"
                style={{
                  filter: thermal ? "grayscale(100%) contrast(1.2)" : undefined,
                  borderRadius: `${el.borderRadius ?? 0}px`,
                }}
              />
            )}

            {el.type === "qr" && (
              <div className="flex h-full w-full flex-col items-center justify-center overflow-hidden rounded border border-black bg-white p-1">
                <div
                  className="flex flex-1 items-center justify-center overflow-hidden"
                  dangerouslySetInnerHTML={{
                    __html: qrCodeSvgSync(
                      resolvePrintTemplateVars(
                        el.qrValue?.trim() || el.text?.trim() || "https://alarabiya.online/store",
                        sampleCtx,
                      ),
                      {
                        size: Math.max(32, Math.min(el.widthPx - 8, el.heightPx - (el.text ? 18 : 8))),
                        margin: 4,
                        errorCorrectionLevel: "M",
                      },
                    ),
                  }}
                />
                {el.text && <span className="mt-0.5 max-w-full truncate text-[8px] font-bold">{resolvedText}</span>}
              </div>
            )}

            {el.type === "badge" && (
              <div
                className="flex h-full w-full items-center justify-center px-2 text-center font-black text-white"
                style={{
                  fontSize: `${el.fontSize ?? 12}px`,
                  backgroundColor: inkColor,
                  borderRadius: `${el.borderRadius ?? 99}px`,
                }}
              >
                {editingId === el.id ? (
                  <input
                    type="text"
                    autoFocus
                    value={el.text ?? ""}
                    onChange={(e) => onChange(el.id, { text: e.target.value }, false)}
                    onBlur={() => {
                      setEditingId(null);
                      onChange(el.id, { text: el.text }, true);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === "Escape") {
                        setEditingId(null);
                        onChange(el.id, { text: el.text }, true);
                      }
                    }}
                    className="w-full bg-transparent text-center text-white outline-none"
                    aria-label={el.label}
                  />
                ) : (
                  <span>{resolvedText}</span>
                )}
              </div>
            )}

            {el.type === "line" && (
              <div className="flex h-full w-full items-center">
                <div
                  className="w-full"
                  style={{
                    height: `${Math.max(1, el.borderWidth ?? 2)}px`,
                    backgroundColor: borderCol,
                  }}
                />
              </div>
            )}

            {el.type === "barcode" && (() => {
              const bcVal = resolvedText.trim();
              let bcSvg = "";
              if (bcVal) {
                try {
                  bcSvg = code128Svg(bcVal, {
                    moduleWidth: 1.5,
                    height: Math.max(18, el.heightPx - 18),
                    quietZone: 10,
                    showText: false,
                    fitToBox: true,
                  }).svg;
                } catch {
                  bcSvg = "";
                }
              }
              return (
                <div className="flex h-full w-full flex-col items-center justify-center overflow-hidden bg-white px-1">
                  {bcSvg ? (
                    <div
                      className="flex w-full flex-1 items-center justify-center overflow-hidden [&>svg]:h-full [&>svg]:w-full"
                      dangerouslySetInnerHTML={{ __html: bcSvg }}
                    />
                  ) : (
                    <span className="text-[8.5px] font-bold text-neutral-600">قيمة غير مدعومة</span>
                  )}
                  <span dir="ltr" className="truncate font-mono text-[8.5px] font-bold">
                    {resolvedText}
                  </span>
                </div>
              );
            })()}

            {el.type === "box" && (
              <div
                className="h-full w-full"
                style={{
                  backgroundColor: el.bgColor && el.bgColor !== "transparent" ? el.bgColor : undefined,
                  border: `${Math.max(1, el.borderWidth ?? 2)}px solid ${borderCol}`,
                  borderRadius: `${el.borderRadius ?? 6}px`,
                }}
              />
            )}

            {/* مقبض التحجيم في الزاوية */}
            {selected && (
              <button
                type="button"
                aria-label={`تحجيم ${el.label}`}
                onPointerDown={(e) => startResize(el, e)}
                onKeyDown={(e) => {
                  if (el.locked) return;
                  const step = e.shiftKey ? 12 : 4;
                  if (e.key === "ArrowRight") {
                    e.preventDefault();
                    e.stopPropagation();
                    onChange(el.id, { widthPx: Math.min(580, el.widthPx + step) }, true);
                  } else if (e.key === "ArrowLeft") {
                    e.preventDefault();
                    e.stopPropagation();
                    onChange(el.id, { widthPx: Math.max(24, el.widthPx - step) }, true);
                  } else if (e.key === "ArrowDown") {
                    e.preventDefault();
                    e.stopPropagation();
                    onChange(el.id, { heightPx: Math.min(380, el.heightPx + step) }, true);
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    e.stopPropagation();
                    onChange(el.id, { heightPx: Math.max(20, el.heightPx - step) }, true);
                  }
                }}
                title="اسحب أو استخدم الأسهم لتغيير العرض والارتفاع"
                className="absolute -bottom-1.5 -right-1.5 z-30 size-3.5 cursor-nwse-resize rounded-sm border-2 border-white bg-sky-600 shadow-sm focus-visible:ring-2 focus-visible:ring-[#007aff]"
              />
            )}

            {/* مؤشر الإحداثيات الحي أثناء السحب / التحجيم / التدوير */}
            {selected && liveHud && (
              <span
                dir="ltr"
                className="absolute -bottom-6 left-1/2 z-30 -translate-x-1/2 whitespace-nowrap rounded border border-border/80 bg-popover px-1.5 py-0.5 font-mono text-xs font-bold text-popover-foreground shadow"
              >
                {liveHud}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
