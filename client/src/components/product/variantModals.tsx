/**
 * variantModals.tsx — نافذتان لشاشة المتغيّرات:
 *  - ImportModal: لصق صفوف Excel (ذهاب-وإياب مع التصدير) ← دمج بمفتاح color|size.
 *  - LabelPrintModal: طباعة ملصق لكل وحدة من كل لون مفعّل، بالكمية المطلوبة،
 *    عبر printLabel (WebUSB لطابعة الملصقات ← نافذة المتصفّح بمقاس الملصق) — نفس مسار صفحة «ملصقات الباركود».
 */
import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { printLabel, type LabelRenderItem } from "@/lib/printing/print";
import { labelName } from "@/lib/printing/labelItem";
import {
  isValidEan13,
  onlyDigits,
  parseVariantPaste,
  toArabicDigits,
  variantStockTotal,
  type ClientUnit,
  type ClientVariant,
  type ParsedVariantRow,
} from "@/lib/variants";
import { ColorDot } from "./variantBits";
import { AlertTriangle, Printer } from "lucide-react";

/* ============================ استيراد / لصق ============================ */

/** مثال يتكيّف مع عدد الوحدات في القالب (عمود باركود لكل وحدة) — كي يطابق التحليل. */
function buildSample(unitCount: number, hideStock = false): string {
  const rows: Array<[string, string]> = [
    ["أزرق", "M"],
    ["أزرق", "L"],
    ["أخضر", "M"],
  ];
  return rows
    .map(([color, size], r) => {
      const barcodes = Array.from({ length: Math.max(1, unitCount) }, (_, i) => String(6291041500244 + r * 1000 + i * 100));
      return (hideStock ? [color, size, "", ...barcodes] : [color, size, "", ...barcodes, "0"]).join("\t");
    })
    .join("\n");
}

export function ImportModal({
  open,
  onOpenChange,
  units,
  hideStock = false,
  onImport,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  units: ClientUnit[];
  hideStock?: boolean;
  onImport: (rows: ParsedVariantRow[]) => void;
}) {
  const [text, setText] = useState("");
  const parsed = parseVariantPaste(text, units.length);
  const headerHint = ["اللون", "القياس", "رمز الصنف", ...units.map((u) => `باركود ${u.name || "وحدة"}`), ...(hideStock ? [] : ["المخزون"])].join(" · ");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>استيراد / لصق من Excel</DialogTitle>
          <DialogDescription>
            الصق صفوفاً من Excel (مفصولة بـ Tab) بنفس ترتيب أعمدة التصدير. الأعمدة الفارغة تُملأ تلقائياً، والدمج بمفتاح اللون+القياس.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-2xs font-mono text-muted-foreground truncate" dir="ltr">{headerHint}</p>
            <button type="button" className="text-2xs text-primary hover:underline shrink-0" onClick={() => setText(buildSample(units.length, hideStock))}>
              إدراج مثال
            </button>
          </div>
          {hideStock && (
            <p className="text-2xs text-muted-foreground">
              يستورد التعريف الجديد الالوان والقياسات والباركودات برصيد افتتاحي صفري، ويثبت الرصيد لاحقا عبر فاتورة شراء او جرد افتتاحي معتمد.
            </p>
          )}
          <Textarea
            rows={6}
            dir="ltr"
            aria-label="بيانات استيراد المتغيّرات والباركودات"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={hideStock ? "أزرق\tM\t\t6291041500244" : "أزرق\tM\t\t6291041500244\t…\t0"}
            className="font-mono text-xs"
          />
          {parsed.length > 0 && (
            <div className="rounded-lg border overflow-hidden max-h-56 overflow-y-auto">
              <table className="w-full text-right text-xs">
                <thead className="sticky top-0">
                  <tr className="bg-muted/60 text-2xs text-muted-foreground">
                    <th className="px-2 py-1.5">اللون</th>
                    <th className="px-2 py-1.5">القياس</th>
                    {units.map((u) => (
                      <th key={u.id} className="px-2 py-1.5">باركود {u.name || "وحدة"}</th>
                    ))}
                    {!hideStock && <th className="px-2 py-1.5">مخزون</th>}
                  </tr>
                </thead>
                <tbody>
                  {parsed.slice(0, 8).map((r, i) => (
                    <tr key={i} className="border-t">
                      <td className="px-2 py-1.5"><span className="inline-flex items-center gap-1"><ColorDot name={r.color} size={10} />{r.color}</span></td>
                      <td className="px-2 py-1.5" dir="ltr">{r.size || "—"}</td>
                      {units.map((u, j) => (
                        <td key={u.id} className="px-2 py-1.5 font-mono" dir="ltr">{r.barcodes[j] || "—"}</td>
                      ))}
                      {!hideStock && <td className="px-2 py-1.5 text-center">{toArabicDigits(r.stock || "0")}</td>}
                    </tr>
                  ))}
                  {parsed.length > 8 && (
                    <tr className="border-t">
                      <td colSpan={3 + units.length} className="px-2 py-1.5 text-center text-muted-foreground">
                        + {toArabicDigits(parsed.length - 8)} صف آخر…
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <DialogFooter className="flex items-center justify-between gap-2 sm:justify-between">
          <span className="text-xs text-muted-foreground">
            {parsed.length ? <>سيُضاف/يُحدَّث <b className="text-foreground">{toArabicDigits(parsed.length)}</b> متغيّر</> : "لا صفوف بعد"}
          </span>
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>إلغاء</Button>
            <Button
              type="button"
              size="sm"
              disabled={!parsed.length}
              onClick={() => {
                onImport(parsed);
                setText("");
                onOpenChange(false);
              }}
            >
              إضافة المتغيّرات
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ============================ طباعة الملصقات بالجملة ============================ */

interface PrintLabel {
  key: string;
  variant: ClientVariant;
  unit: ClientUnit;
  barcode: string;
  qty: string;
}

export function LabelPrintModal({
  open,
  onOpenChange,
  variants,
  units,
  baseName,
  baseRetail,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  variants: ClientVariant[];
  units: ClientUnit[];
  baseName: string;
  baseRetail: string;
}) {
  // كمية مخصّصة لكل (متغيّر×وحدة) — الافتراضي: وحدة الأساس = مخزون اللون، غيرها = 0.
  const [qtyOverride, setQtyOverride] = useState<Record<string, string>>({});

  const labels: PrintLabel[] = [];
  for (const v of variants) {
    if (!v.isActive) continue;
    for (const u of units) {
      const barcode = (v.unitBarcodes[u.id] || "").trim();
      if (!barcode) continue;
      const key = `${v.id}:${u.id}`;
      const def = u.isBase ? String(Math.max(0, variantStockTotal(v.stockByBranch))) : "0";
      labels.push({ key, variant: v, unit: u, barcode, qty: qtyOverride[key] ?? def });
    }
  }
  const totalCopies = labels.reduce((s, l) => s + Math.max(0, parseInt(l.qty, 10) || 0), 0);

  const priceFor = (l: PrintLabel) =>
    l.unit.isBase && l.variant.priceOverride && l.variant.retail.trim()
      ? l.variant.retail.trim()
      : l.unit.retail.trim() || (l.unit.isBase ? baseRetail : "");

  function doPrint() {
    const items: LabelRenderItem[] = labels.flatMap((l) => {
      const n = Math.max(0, parseInt(l.qty, 10) || 0);
      // نفس دالّة صفحة الملصقات — مصدر واحد لاسم الملصق فلا يتفرّق الموضعان مجدّداً.
      const fullName = labelName({
        productName: baseName,
        color: l.variant.color,
        size: l.variant.size,
        unitName: l.unit.name || "وحدة",
      });
      return Array.from({ length: n }, () => ({
        name: fullName,
        sku: l.variant.sku,
        price: priceFor(l) || null,
        barcode: l.barcode,
      }));
    });
    if (items.length) void printLabel(items);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>طباعة الملصقات بالجملة</DialogTitle>
          <DialogDescription>
            ملصق لكل وحدة من كل لون مفعّل — الكمية الافتراضية = المخزون الافتتاحي للأساس. عدّلها ثم اطبع الورقة كاملة (تصميم النظام المُعلَّم).
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[55vh] overflow-y-auto">
          {labels.length === 0 ? (
            <p className="text-center text-sm text-muted-foreground py-8">
              لا باركودات صالحة للطباعة بعد. أدخل باركوداً لوحدة واحدة على الأقل من لون مفعّل.
            </p>
          ) : (
            <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
              {labels.map((l) => (
                <div key={l.key} className="rounded-lg border bg-card p-3 flex flex-col gap-1.5">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium">
                      <ColorDot name={l.variant.color} hex={l.variant.colorHex} size={11} />
                      {l.variant.color || "—"}{l.variant.size ? ` · ${l.variant.size}` : ""}
                    </span>
                    <span className="text-2xs rounded bg-secondary px-1.5 py-0.5 text-secondary-foreground">{l.unit.name || "وحدة"}</span>
                  </div>
                  <div className="text-2xs text-muted-foreground truncate inline-flex items-center gap-1" dir="ltr">
                    <span>{l.barcode}</span>
                    {!isValidEan13(l.barcode) && <AlertTriangle aria-hidden className="size-3 text-[var(--sem-warn)]" />}
                  </div>
                  <label className="flex items-center justify-between gap-1 text-2xs text-muted-foreground">
                    عدد النسخ:
                    <Input
                      value={l.qty}
                      onChange={(e) => setQtyOverride((q) => ({ ...q, [l.key]: onlyDigits(e.target.value) }))}
                      dir="ltr"
                      className="h-7 w-16 text-center text-xs"
                    />
                  </label>
                </div>
              ))}
            </div>
          )}
        </div>

        <DialogFooter className="flex items-center justify-between gap-2 sm:justify-between">
          <span className="text-xs text-muted-foreground">
            {toArabicDigits(labels.length)} ملصق مختلف • {toArabicDigits(totalCopies)} نسخة إجمالاً
          </span>
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>إغلاق</Button>
            <Button type="button" size="sm" disabled={!totalCopies} onClick={doPrint} className="inline-flex items-center gap-1.5">
              <span>اطبع {toArabicDigits(totalCopies)} ملصق</span>
              <Printer aria-hidden className="size-4" />
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
