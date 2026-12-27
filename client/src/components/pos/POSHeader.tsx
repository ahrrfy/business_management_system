// رأس الكاشير: العلامة + زرّ الكروت + البحث الذكيّ بالمسح + شارة آخر فاتورة.
// استُخرج حرفياً من client/src/pages/POS.tsx (برنامج v2 «السهل الممتنع» م١ — PR-A) بلا تغيير
// سلوكيّ: الصفحةُ العملاقة (٣٧٨٣ سطراً) قُسِّمت مكوّنياً كي تنزل تحت خطّ أساس `check:page-size`
// ومقياس الاحتكاك D4، وتبقى كلّ الحالة المالية عند الأب (POS.tsx) وتصل عبر props.

import { FulfillmentShortcuts } from "@/components/fulfillment/FulfillmentShortcuts";
import type { RouterOutputs } from "@/lib/trpc";
import { useEffect, useRef, useState } from "react";
import { Store, Search, X, CreditCard, WifiOff, Printer, ScanBarcode } from "lucide-react";
import { CopyButton } from "@/components/CopyButton";
import { SHOP, fmt, type PosColors as C, type Tier } from "./posShared";
import { PosQuickPriceCheckDialog } from "./PosQuickPriceCheckDialog";
import { formatQuantity } from "@shared/quantityFormat";
import { variantDisplayName } from "@shared/variantDisplay";

export interface POSHeaderProps {
  C: C;
  search: string; setSearch: (s: string) => void;
  showDrop: boolean; setShowDrop: (v: boolean) => void;
  results: RouterOutputs["catalog"]["posList"];
  searching: boolean;
  /** النتائج مطابقة لنص البحث الحالي (لا طلب معلّقاً ولا تأجيلاً) ⇒ Enter آمن */
  searchSettled: boolean;
  addToCart: (row: RouterOutputs["catalog"]["posList"][number]) => void;
  searchRef: React.RefObject<HTMLInputElement | null>;
  handleScanKeyDown: (e: React.KeyboardEvent<HTMLInputElement>, curVal: string, setValue: (s: string) => void) => void;
  lastInv: { num: string; total: number } | null;
  canReprintLast?: boolean;
  onReprintLast?: () => void;
  /** فتح شبكة «الكروت والاشتراكات» (ش٥) — معطَّل أثناء الانقطاع (البيع الرقميّ أونلاين حصراً). */
  onOpenCards: () => void;
  cardsDisabled: boolean;
  cardsDisabledReason?: string;
  branchName: string;
  branchId?: number | null;
  effectiveTier?: Tier;
  customerId?: number | null;
  offline?: boolean;
  searchDisabled?: boolean;
}

export function POSHeader({ C, search, setSearch, showDrop, setShowDrop, results, searching, searchSettled, addToCart, searchRef, handleScanKeyDown, lastInv, canReprintLast, onReprintLast, onOpenCards, cardsDisabled, cardsDisabledReason, branchName, branchId, effectiveTier, customerId, offline, searchDisabled = false }: POSHeaderProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [priceCheckOpen, setPriceCheckOpen] = useState(false);
  useEffect(() => {
    function h(e: MouseEvent) {
      if (!wrapRef.current?.contains(e.target as Node)) setShowDrop(false);
    }
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [setShowDrop]);

  const stockColor = (stock: number) =>
    stock < 5 ? C.danger : stock < 15 ? C.amber : C.mutedFg;

  return (
    <div style={{ display: "flex", flexWrap: "nowrap", alignItems: "center", gap: 7, padding: "4px 10px", minHeight: 48, flexShrink: 0, background: C.card, borderBottom: `1px solid ${C.border}`, position: "relative", zIndex: 40 }}>

      {/* Brand */}
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
        <div style={{ width: 32, height: 32, borderRadius: "50%", background: C.primary, color: C.primaryFg, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}><Store aria-hidden size={17} /></div>
        <div className="hidden xl:block">
          <div style={{ fontSize: 12.5, fontWeight: 800, lineHeight: 1.15, color: C.fg, whiteSpace: "nowrap" }}>{SHOP}</div>
          <div style={{ fontSize: "var(--text-2xs)", color: C.mutedFg, lineHeight: 1.15, whiteSpace: "nowrap" }}>نقطة البيع</div>
        </div>
      </div>

      {offline && (
        <div
          role="status"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            background: "var(--sem-warn-bg)",
            color: "var(--sem-warn)",
            border: "1px solid var(--sem-warn)",
            borderRadius: 7,
            padding: "3px 8px",
            fontSize: "var(--text-xs)",
            fontWeight: 800,
            flexShrink: 0,
            whiteSpace: "nowrap",
          }}
        >
          <WifiOff aria-hidden size={14} />
          <span>دون اتصال (حفظ محلي)</span>
        </div>
      )}

      <div style={{ width: 1, height: 24, background: C.border, flexShrink: 0 }} />

      {/* الكروت والاشتراكات (ش٥) — مدخل نافذة البطاقات الرقمية داخل نفس نقطة البيع والوردية */}
      <button
        type="button"
        onClick={onOpenCards}
        disabled={cardsDisabled}
        title={cardsDisabled ? cardsDisabledReason : "الكروت والاشتراكات (F3)"}
        style={{
          height: 38, padding: "0 10px", borderRadius: 8, flexShrink: 0, fontFamily: "inherit",
          fontSize: 12.5, fontWeight: 800, display: "inline-flex", alignItems: "center", gap: 5,
          border: `1.5px solid ${cardsDisabled ? C.border : C.primary}`,
          background: cardsDisabled ? C.muted : C.primarySoft,
          color: cardsDisabled ? C.mutedFg : C.fg,
          cursor: cardsDisabled ? "not-allowed" : "pointer",
          whiteSpace: "nowrap",
        }}
      >
        <CreditCard aria-hidden size={16} /> الكروت والاشتراكات
      </button>

      <FulfillmentShortcuts branchId={branchId} offline={offline} />

      {/* Search with smart scan */}
      <div ref={wrapRef} style={{ flex: "1 1 240px", minWidth: 150, position: "relative" }}>
        <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
          <span style={{ position: "absolute", right: 11, zIndex: 1, color: C.mutedFg, display: "flex", pointerEvents: "none" }} aria-hidden><Search size={16} /></span>
          <input
            ref={searchRef} autoFocus={!searchDisabled}
            aria-label="بحث المنتجات أو مسح الباركود"
            disabled={searchDisabled}
            placeholder="ابحث بالاسم أو الرمز أو امسح الباركود… (F2)"
            value={search}
            onChange={(e) => { if (!searchDisabled) { setSearch(e.target.value); setShowDrop(true); } }}
            onFocus={(e) => { if (!searchDisabled && search) setShowDrop(true); e.target.style.borderColor = C.primary; }}
            onBlur={(e) => (e.target.style.borderColor = C.primary)}
            onKeyDown={(e) => {
              if (searchDisabled) return;
              handleScanKeyDown(e, search, setSearch);
              if (e.defaultPrevented) return;
              // Enter يضيف أول نتيجة — فقط حين تطابق النتائج نصَّ البحث الحالي
              // (أثناء التأجيل/الجلب قد تكون النتائج لاستعلام أقدم ⇒ إضافة خاطئة).
              if (e.key === "Enter" && searchSettled && results.length > 0) addToCart(results[0]);
              if (e.key === "Escape") { setSearch(""); setShowDrop(false); }
            }}
            style={{ width: "100%", height: 38, border: `2px solid ${searchDisabled ? C.border : C.primary}`, borderRadius: 8, background: searchDisabled ? C.muted : C.primarySoft, boxShadow: searchDisabled ? "none" : `inset 0 0 0 1px ${C.primary}22`, color: C.fg, fontFamily: "inherit", fontSize: 13.5, outline: "none", paddingRight: 36, paddingLeft: search ? 34 : 12, opacity: searchDisabled ? 0.65 : 1 }}
          />
          {search && !searchDisabled && (
            <button type="button" onClick={() => { setSearch(""); setShowDrop(false); searchRef.current?.focus(); }}
              aria-label="مسح البحث"
              style={{ position: "absolute", left: 6, background: "none", border: "none", cursor: "pointer", color: C.mutedFg, display: "flex", padding: 3 }}><X aria-hidden size={15} /></button>
          )}
        </div>

        {/* Dropdown — نتائج، أو حالة واضحة (قصير/جارٍ البحث/لا نتائج) بدل الصمت */}
        {!searchDisabled && showDrop && search.trim().length > 0 && (
          <div style={{ position: "absolute", top: "calc(100% + 6px)", right: 0, left: 0, background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, boxShadow: "0 10px 36px rgb(0 0 0/.18)", zIndex: 60, maxHeight: "60vh", overflowY: "auto" }}>
            {results.length === 0 && (
              <div style={{ padding: "14px 16px", fontSize: 12.5, color: C.mutedFg, textAlign: "center" }}>
                {search.trim().length < 2
                  ? "اكتب حرفين فأكثر للبحث…"
                  : searching
                    ? "جارٍ البحث…"
                    : `لا نتائج لـ «${search.trim()}» — جرّب كلمة أقصر أو امسح الباركود`}
              </div>
            )}
            {results.map((p) => (
              <div key={p.productUnitId} onClick={() => addToCart(p)}
                style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 16px", cursor: "pointer", borderBottom: `1px solid ${C.border}`, minHeight: 60 }}
                onMouseEnter={(e) => (e.currentTarget.style.background = C.muted)}
                onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
              >
                <div>
                  <div style={{ fontWeight: 700, fontSize: 13.5, color: C.fg }}>
                    {variantDisplayName({
                      productName: p.productName,
                      variantName: p.variantName,
                      color: p.color,
                      size: p.size,
                      sku: p.sku,
                    })}
                    {/* شارتا نوع السطر: «خِدمة» معلومة و«أمانة» تنبيهٌ محاسبيّ ⇒ توكنا
                        `--sem-info`/`--sem-warn` مع خلفيّتيهما: زوجٌ مُعايَرٌ على ≥٤.٥:١ نصّاً في
                        الوضعين، بينما زوج الكاشير `C.amber` على `C.amberSoft` يبلغ ~٣.٢:١ في
                        الفاتح فلا يصلح نصّاً هنا. دلالةٌ لا هويّةَ سطحٍ ⇒ لا تكسران لوحة الكاشير. */}
                    {p.isService && (
                      <span style={{ fontSize: "var(--text-2xs)", fontWeight: 700, color: "var(--sem-info)", background: "var(--sem-info-bg)", padding: "1px 6px", borderRadius: 4, marginRight: 6, verticalAlign: "middle" }}>خِدمة</span>
                    )}
                    {p.isConsignment && (
                      <span style={{ fontSize: "var(--text-2xs)", fontWeight: 700, color: "var(--sem-warn)", background: "var(--sem-warn-bg)", padding: "1px 6px", borderRadius: 4, marginRight: 6, verticalAlign: "middle" }}>أمانة</span>
                    )}
                  </div>
                  <div style={{ fontSize: "var(--text-xs)", color: C.mutedFg, marginTop: 2 }}>
                    {p.sku} · {p.unitName}
                    {!p.isService && (
                      <span style={{ marginRight: 10, color: stockColor(p.availableBase ?? p.stockBase) }}>
                        {branchName} · فعلي: {formatQuantity(p.stockBase)} · محجوز: {formatQuantity(p.reservedBase ?? 0)} · متاح للبيع: {formatQuantity(p.availableBase ?? p.stockBase)}
                      </span>
                    )}
                  </div>
                </div>
                <div style={{ textAlign: "left", flexShrink: 0, marginRight: 16 }}>
                  {p.price == null
                    ? <span style={{ fontSize: 12, color: C.danger }}>بلا سعر</span>
                    : <>
                        <div style={{ fontWeight: 900, color: C.primary, fontSize: 17, direction: "ltr" }}>{fmt(Number(p.price))}</div>
                        <div style={{ fontSize: "var(--text-2xs)", color: C.mutedFg, textAlign: "center" }}>د.ع</div>
                      </>
                  }
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* فحص سعر ورصيد سريع دون مغادرة السلة */}
      <button
        type="button"
        onClick={() => setPriceCheckOpen(true)}
        title="فحص سعر ورصيد سريع دون الإضافة للسلة"
        aria-label="فحص سعر ورصيد سريع"
        style={{
          height: 38, padding: "0 9px", borderRadius: 8, flexShrink: 0, fontFamily: "inherit",
          fontSize: 12, fontWeight: 800, display: "inline-flex", alignItems: "center", gap: 5,
          border: `1.5px solid ${C.border}`, background: C.muted, color: C.fg, cursor: "pointer", whiteSpace: "nowrap",
        }}
      >
        <ScanBarcode aria-hidden size={15} />
        <span className="hidden lg:inline">فحص سعر</span>
      </button>

      {/* Last invoice badge + 1-tap reprint */}
      {lastInv && (
        <div style={{ display: "flex", alignItems: "center", gap: 5, background: "var(--pos-branch-bg)", border: "1px solid var(--pos-branch-bord)", borderRadius: 8, padding: "2px 6px 2px 10px", flexShrink: 0, lineHeight: 1.2 }}>
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
            <span style={{ fontSize: "var(--text-2xs)", color: C.mutedFg, fontWeight: 700 }}>آخر فاتورة</span>
            <span style={{ fontSize: 13.5, fontWeight: 900, direction: "ltr", color: C.primary }}>{fmt(lastInv.total)}</span>
            <span style={{ fontSize: "var(--text-2xs)", color: C.mutedFg }}>{lastInv.num}</span>
          </div>
          {canReprintLast && onReprintLast && (
            <button
              type="button"
              onClick={onReprintLast}
              title="إعادة طباعة آخر وصل فوراً (F9)"
              aria-label="إعادة طباعة آخر وصل"
              style={{
                height: 30, padding: "0 8px", borderRadius: 6, border: `1px solid ${C.primary}`,
                background: C.primarySoft, color: C.primary, cursor: "pointer",
                display: "inline-flex", alignItems: "center", gap: 4, fontSize: "var(--text-xs)", fontWeight: 800, fontFamily: "inherit",
              }}
            >
              <Printer aria-hidden size={13} />
              <span className="hidden xl:inline">إعادة طباعة</span>
            </button>
          )}
          <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
            <CopyButton value={lastInv.num} title="نسخ رقم آخر فاتورة" successMessage="تم نسخ رقم الفاتورة" />
            <CopyButton value={lastInv.total} title="نسخ إجمالي آخر فاتورة" successMessage="تم نسخ الإجمالي" />
          </div>
        </div>
      )}

      <PosQuickPriceCheckDialog
        open={priceCheckOpen}
        onClose={() => { setPriceCheckOpen(false); setTimeout(() => searchRef.current?.focus(), 0); }}
        branchId={branchId}
        branchName={branchName}
        tier={effectiveTier}
        customerId={customerId}
        offline={offline}
        onAddToCart={addToCart}
        C={C}
      />

    </div>
  );
}
