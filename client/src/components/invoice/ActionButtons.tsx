/**
 * ActionButtons — primary save + secondary actions (draft, print, send, PDF, convert, duplicate, return).
 * Ported from `_design-bundle/project/invoice-footer.jsx#ActionButtons`.
 *
 * The page wires `onAction` to real tRPC mutations (e.g. sale.create, quotation.convert).
 */
import {
  Check,
  ClipboardList,
  ClipboardPaste,
  FilePen,
  FileText,
  Printer,
  RefreshCw,
  Send,
  Undo2,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { INVOICE_TYPES, type InvoiceLine, type InvoiceType } from "./types";

export type InvoiceActionKind =
  | "save"
  | "draft"
  | "print"
  | "send"
  | "pdf"
  | "convert"
  | "duplicate"
  | "paste"
  | "return";

export interface ActionButtonsProps {
  invoiceType: InvoiceType;
  items: InvoiceLine[];
  onAction: (action: InvoiceActionKind) => void;
  /** Disable the primary save (e.g. while a mutation is in flight). */
  saving?: boolean;
  pasteAvailable?: boolean;
  /** الإجراءات الحقيقية التي تدعمها الشاشة الحالية. */
  availableActions?: readonly InvoiceActionKind[];
  primaryLabel?: string;
  printLabel?: string;
}

const DEFAULT_ACTIONS: Record<InvoiceType, readonly InvoiceActionKind[]> = {
  SALE: ["save", "print", "send", "pdf", "duplicate", "paste", "return"],
  QUOTATION: [
    "save",
    "draft",
    "print",
    "send",
    "pdf",
    "convert",
    "duplicate",
    "paste",
  ],
  PURCHASE: ["save", "draft", "print", "duplicate", "paste"],
  SALE_RETURN: ["save", "print", "pdf", "duplicate", "paste"],
  PURCHASE_RETURN: ["save", "print", "duplicate", "paste"],
};

export function ActionButtons({
  invoiceType,
  items,
  onAction,
  saving,
  pasteAvailable = false,
  availableActions = DEFAULT_ACTIONS[invoiceType],
  primaryLabel,
  printLabel,
}: ActionButtonsProps) {
  const typeInfo = INVOICE_TYPES[invoiceType];
  const isQuote = invoiceType === "QUOTATION";
  const hasItems = items.length > 0;
  const supports = (action: InvoiceActionKind) =>
    availableActions.includes(action);

  return (
    <section className="flex flex-col gap-1.5 rounded-xl border bg-card p-3">
      <div className="mb-0.5 flex items-center gap-1.5 text-xs font-extrabold">
        <Zap aria-hidden className="size-4" /> الإجراءات
      </div>

      {/* Primary */}
      {supports("save") && (
        <Button
          type="button"
          disabled={!hasItems || saving}
          onClick={() => onAction("save")}
          title={
            // ٢٣/٨ (بلاغ فحص UX): زرٌّ خابٍ صامتاً ⇒ الموظّف يظنّ عطلاً. `title` يشرح السبب.
            saving ? "جارٍ الحفظ…" :
            !hasItems ? "أضف منتجاً واحداً على الأقل" :
            `${primaryLabel ?? "حفظ واعتماد"} (F4)`
          }
          className={cn(
            "h-9.5 w-full text-sm font-bold text-white",
            hasItems && typeInfo.colorBg,
          )}
        >
          {saving ? (
            "جارٍ الحفظ…"
          ) : (
            <span className="inline-flex items-center gap-1.5">
              <Check aria-hidden className="size-4" /> {primaryLabel ?? "حفظ واعتماد"}
              <kbd className="ms-auto rounded bg-white/25 px-1.5 py-0.5 font-mono text-[10px] font-bold">F4</kbd>
            </span>
          )}
        </Button>
      )}

      {(supports("draft") || supports("print")) && (
        <div className="grid grid-cols-2 gap-1.5">
          {supports("draft") && (
            <Button
              type="button"
              variant="outline"
              onClick={() => onAction("draft")}
              title="حفظ كمسوّدة — بلا اعتماد، قابلة للاستكمال لاحقاً"
              className="h-9 border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-xs text-[var(--sem-warn)] hover:bg-[var(--sem-warn-bg)]/80"
            >
              <FilePen aria-hidden className="size-4" /> مسوّدة
            </Button>
          )}
          {supports("print") && (
            <Button
              type="button"
              variant="outline"
              disabled={!hasItems}
              onClick={() => onAction("print")}
              title={!hasItems ? "أضف منتجاً واحداً على الأقل" : `${printLabel ?? "حفظ وطباعة"} (F9)`}
              className="h-9 text-xs"
            >
              <Printer aria-hidden className="size-4" /> {printLabel ?? "حفظ وطباعة"}
              <kbd className="ms-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-bold">F9</kbd>
            </Button>
          )}
        </div>
      )}

      {(supports("send") || supports("pdf")) && (
        <div className="grid grid-cols-2 gap-1.5">
          {supports("send") && (
            <Button
              type="button"
              variant="outline"
              onClick={() => onAction("send")}
              className="h-9 border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] text-xs text-[var(--sem-pos)] hover:bg-[var(--sem-pos-bg)]/80"
            >
              <Send aria-hidden className="size-4" /> إرسال
            </Button>
          )}
          {supports("pdf") && (
            <Button
              type="button"
              variant="outline"
              onClick={() => onAction("pdf")}
              className="h-9 text-xs"
            >
              <FileText aria-hidden className="size-4" /> تصدير PDF
            </Button>
          )}
        </div>
      )}

      {isQuote && supports("convert") && (
        <Button
          type="button"
          variant="outline"
          disabled={!hasItems}
          onClick={() => onAction("convert")}
          className="h-9.5 w-full border-primary/40 bg-primary/10 text-xs text-primary hover:bg-primary/20"
        >
          <RefreshCw aria-hidden className="size-4" /> تحويل إلى فاتورة بيع
        </Button>
      )}

      {(supports("duplicate") ||
        (supports("paste") && pasteAvailable) ||
        supports("return")) && (
        <div className="flex gap-1.5 border-t border-dashed pt-2">
          {supports("duplicate") && (
            <Button
              type="button"
              variant="outline"
              disabled={!hasItems}
              onClick={() => onAction("duplicate")}
              className="h-9 flex-1 text-xs"
            >
              <ClipboardList aria-hidden className="size-3.5" /> نسخ
            </Button>
          )}
          {supports("paste") && pasteAvailable && (
            <Button
              type="button"
              variant="outline"
              onClick={() => onAction("paste")}
              className="h-9 flex-1 border-primary/40 bg-primary/10 text-xs text-primary hover:bg-primary/20"
            >
              <ClipboardPaste aria-hidden className="size-3.5" /> لصق
            </Button>
          )}
          {supports("return") && (
            <Button
              type="button"
              variant="outline"
              onClick={() => onAction("return")}
              className="h-9 flex-1 border-[var(--sem-neg)]/40 text-xs text-[var(--sem-neg)] hover:bg-[var(--sem-neg-bg)]"
            >
              <Undo2 aria-hidden className="size-3.5" /> مرتجع
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
