import type { PrintDoc, PrintResult } from "./print";
import { FONT_ORIGIN, esc, fmt } from "./brand";
import type { DispatchSlipData } from "./printDeliveryDispatchSlip";
import { fmtBaghdadDateTime } from "@/lib/date";
import type { WorkflowDocumentType } from "@shared/deliveryWorkflow";

export interface WorkflowDocumentSnapshot {
  id: number;
  documentType: WorkflowDocumentType;
  documentNumber: string;
  eventOccurredAt: Date | string;
  payload: unknown;
  printHistory: Array<{
    status: string;
    id?: number;
    snapshotId?: number;
    clientRequestId?: string;
    copyType?: "ORIGINAL" | "REPRINT";
    reason?: string | null;
    printerKey?: string | null;
    requestedBy?: number;
  }>;
}
export interface DispatchDocumentPayload {
  shipment: { consignmentId: number; consignmentNumber: string; fulfillmentRequestId: number | null; sourceType: string; sourceId: number };
  party: { id: number; name: string };
  recipient: { name: string | null; phone: string | null; address: string | null; governorate: string | null };
  money: { codAmount: string | null; deliveryFee: string | null; feeCollection: "COURIER" | "COUNTER" | "SHOP" | null; currentTotal: string | null; paidAmount: string | null };
  invoices: Array<{ id: number; invoiceNumber: string; total: string | null }>;
  evidence?: { notice?: string; mode?: string };
}
export function dispatchDocumentPayload(snapshot: WorkflowDocumentSnapshot): DispatchDocumentPayload {
  const payload = snapshot.payload as Partial<DispatchDocumentPayload> | null;
  if (!payload?.shipment?.consignmentNumber || !payload.party || !payload.recipient || !payload.money || !Array.isArray(payload.invoices))
    throw new Error("لقطة الإسناد غير مكتملة؛ راجع المستند الأصلي قبل الطباعة");
  return payload as DispatchDocumentPayload;
}
export function dispatchDocumentData(snapshot: WorkflowDocumentSnapshot): DispatchSlipData {
  const payload = dispatchDocumentPayload(snapshot);
  const invoice = payload.invoices.length === 1 ? payload.invoices[0] : null;
  return {
    sourceType: payload.shipment.sourceType as DispatchSlipData["sourceType"], sourceId: payload.shipment.sourceId,
    fulfillmentRequestId: payload.shipment.fulfillmentRequestId, invoiceId: invoice?.id ?? null, invoiceNumber: invoice?.invoiceNumber ?? null,
    consignmentNumber: payload.shipment.consignmentNumber,
    title: payload.evidence?.mode === "COMMITTED_CLAIM_CHANGE_EVENT" ? "تعديل مطالبة التحصيل" : undefined,
    orderNumber: payload.invoices.map((item) => item.invoiceNumber).join("، ") || payload.shipment.consignmentNumber,
    orderKind: payload.shipment.sourceType === "AFTERCARE_EXECUTION" ? "aftercare" : undefined,
    partyName: payload.party.name, recipientName: payload.recipient.name ?? "", recipientPhone: payload.recipient.phone ?? "",
    deliveryAddress: payload.recipient.address ?? "", governorate: payload.recipient.governorate,
    salePrice: payload.money.currentTotal, deposit: payload.money.paidAmount, codAmount: payload.money.codAmount,
    deliveryFee: payload.money.deliveryFee, feeCollection: payload.money.feeCollection, dispatchedAt: snapshot.eventOccurredAt,
    notes: payload.evidence?.notice ?? null,
    items: payload.invoices.map((item) => ({ name: `فاتورة ${item.invoiceNumber}`, quantity: 1, ...(item.total == null ? {} : { total: item.total }) })),
    copy: snapshot.printHistory.some((attempt) => attempt.status === "SENT") ? { kind: "REPRINT", reason: "إعادة طباعة من محطة سير العمل" } : { kind: "ORIGINAL" },
  };
}
export function workflowEventDocument(snapshot: WorkflowDocumentSnapshot): PrintDoc {
  const payload = snapshot.payload as { schemaVersion?: number; title?: string; documentNumber?: string; eventOccurredAt?: string; rows?: Array<{ label: string; value: string }>; totals?: Array<{ label: string; value: string }>; notice?: string } | null;
  if (payload?.schemaVersion !== 1 || !payload.title || !Array.isArray(payload.rows) || payload.rows.some((row) => typeof row.label !== "string" || typeof row.value !== "string"))
    throw new Error("بيانات المستند الأصلي غير مكتملة؛ لا يمكن إنشاء إيصال من القيم الحية");
  return { kind: "zreport", title: payload.title, subtitle: payload.documentNumber ?? snapshot.documentNumber,
    meta: [`وقت العملية: ${fmtBaghdadDateTime(snapshot.eventOccurredAt)}`, `وقت الطباعة: ${fmtBaghdadDateTime(new Date())}`,
      snapshot.printHistory.some((attempt) => attempt.status === "SENT") ? "نسخة معاد طباعتها — من محطة سير العمل" : "نسخة من المستند المثبت"],
    columns: ["البيان", "القيمة"], rows: payload.rows.map((row) => [row.label, row.value]),
    totals: payload.totals?.map((total) => ({
      label: total.label,
      value: /^-?\d+(\.\d+)?$/.test(total.value.trim()) ? `${fmt(total.value.trim())} د.ع` : total.value,
    })),
    footer: payload.notice ?? "طباعة المستند لا تنشئ بيعاً أو قبضاً أو حركة مخزون.",
    barcodeSet: { barcode128: payload.documentNumber ?? snapshot.documentNumber, qrPayload: "", displayLabel: payload.documentNumber ?? snapshot.documentNumber },
  };
}

function isAllowedSameOriginAssetUrl(rawUrl: string): boolean {
  if (!FONT_ORIGIN) return false;
  const prefix = `${FONT_ORIGIN}/`;
  return rawUrl.startsWith(prefix) && !rawUrl.slice(FONT_ORIGIN.length).startsWith("//");
}

function decodeCssEscapes(s: string): string {
  return s
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_m, hex: string) =>
      String.fromCodePoint(Math.min(parseInt(hex, 16) || 0, 0x10ffff)),
    )
    .replace(/\\([\s\S])/g, "$1");
}

function isSafeCssAssetUrl(rawUrl: string): boolean {
  const cleaned = decodeCssEscapes(rawUrl).replace(/[\u0000-\u0020]+/g, "");
  if (!cleaned) return true;
  if (isAllowedSameOriginAssetUrl(cleaned)) return true;
  if (/^#[A-Za-z0-9_-]+$/.test(cleaned)) return true;
  if (/^data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(cleaned)) return true;
  if (/^\/(?!\/)[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/.test(cleaned)) return true;
  return false;
}

function sanitizeCssText(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@import\b[^;{}]*(?:;|$)/gi, "")
    .replace(/expression\s*\(/gi, "blocked(")
    .replace(
      /url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi,
      (_full, dq?: string, sq?: string, uq?: string) => {
        const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
        const candidate = (dq ?? sq ?? uq ?? "").trim();
        if (isSafeCssAssetUrl(candidate)) {
          return `url(${quote}${candidate}${quote})`;
        }
        return `url(${quote}about:invalid#blocked${quote})`;
      },
    )
    .replace(/-moz-binding\s*:/gi, "blocked:")
    .replace(/behavior\s*:/gi, "blocked:");
}

function sanitizePrintPackDocument(doc: Document): void {
  // حذف العناصر النشطة أو الحاملة لمحتوى غير مُفحوص بـ querySelectorAll (مثل <template>) أو القادرة على التحميل الخارجي.
  doc
    .querySelectorAll(
      "script, iframe, object, embed, base, meta, link, template, form, noscript, foreignObject, animate, set",
    )
    .forEach((node) => node.remove());
  // تعقيم جميع كتل <style> في <head> و<body> وشظايا المكوّنات دون حذف تنسيقات المستندات، مع حجب @import وurl() الخارجي.
  doc.querySelectorAll("style").forEach((styleEl) => {
    styleEl.textContent = sanitizeCssText(styleEl.textContent ?? "");
  });
  doc.querySelectorAll("*").forEach((el) => {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      // إزالة محارف التحكم ASCII C0 والمسافات قبل فحص المخطط (تجاوز trim() في EDGE-07).
      const normalizedVal = attr.value.replace(/[\u0000-\u0020]+/g, "");
      if (
        name.startsWith("on") ||
        name === "srcdoc" ||
        name === "action" ||
        name === "formaction" ||
        name === "poster" ||
        name === "background"
      ) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === "style") {
        el.setAttribute(attr.name, sanitizeCssText(attr.value));
        continue;
      }
      if (
        (name === "src" || name === "href" || name === "xlink:href") &&
        /^(?:javascript|vbscript|data:(?!image\/(?:png|jpe?g|webp|gif);base64,))/i.test(
          normalizedVal,
        )
      ) {
        el.removeAttribute(attr.name);
      }
    }
  });
}

/** One browser preview for the documents which did NOT reach a silent printer. */
export function workflowPrintPackHtml(documents: Array<{ title: string; html: string }>): string {
  if (!documents.length) throw new Error("حزمة الطباعة فارغة");
  const parsed = documents.map((item) => ({ title: item.title, doc: new DOMParser().parseFromString(item.html, "text/html") }));
  for (const { doc } of parsed) sanitizePrintPackDocument(doc);
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>حزمة مستندات سير العمل — 80 مم</title>${parsed.map(({ doc }) => doc.head.innerHTML).join("")}<style>
  .workflow-pack-toolbar{position:sticky;top:0;background:#fff;color:#000;border-bottom:1px solid #777;padding:10px;font:700 14px Arial;z-index:20;width:100%}.workflow-pack-toolbar button{padding:8px 14px;margin:3px;border:1px solid #777;background:#fff;color:#000;cursor:pointer}.workflow-pack-item{break-after:page;margin-bottom:8mm}.workflow-pack-item:last-child{break-after:auto}.workflow-pack-title{font:700 11px Arial;border-bottom:1px solid #000;margin-bottom:3mm;padding:2mm}
  @media print{.workflow-pack-toolbar{display:none!important}.workflow-pack-item{margin:0}body{width:80mm!important;margin:0!important}}
  </style></head><body data-auto-print="true"><nav class="workflow-pack-toolbar">معاينة حزمة 80 مم <button id="doc-btn-print" type="button">طباعة الحزمة</button><button id="doc-btn-close" type="button">إغلاق</button></nav>${parsed.map(({ title, doc }) => `<section class="workflow-pack-item"><div class="workflow-pack-title">${esc(title)}</div>${doc.body.innerHTML}</section>`).join("")}<script src="${FONT_ORIGIN}/vendor/doc-toolbar.js"></script></body></html>`;
}

export interface WorkflowPrintJob {
  title: string;
  silent: () => Promise<PrintResult>;
  html: () => Promise<string>;
  complete: (sent: boolean, error?: string) => Promise<void>;
}
export interface WorkflowPrintOutcome { title: string; sent: boolean; via?: PrintResult["via"]; error?: string }
/** Printing and its journal are isolated from the already committed transaction. */
export async function runWorkflowPrintPack(jobs: WorkflowPrintJob[], openPreview: (html: string) => boolean): Promise<WorkflowPrintOutcome[]> {
  const outcomes: WorkflowPrintOutcome[] = [];
  const browser: Array<{ index: number; html: string }> = [];
  for (const job of jobs) {
    const index = outcomes.length;
    outcomes.push({ title: job.title, sent: false });
    try {
      const result = await job.silent();
      if (result.ok) outcomes[index] = { title: job.title, sent: true, via: result.via };
      else browser.push({ index, html: await job.html() });
    } catch (cause) { outcomes[index].error = cause instanceof Error ? cause.message : "تعذرت طباعة المستند"; }
  }
  if (browser.length) {
    try {
      const opened = openPreview(workflowPrintPackHtml(browser.map((item) => ({ title: jobs[item.index].title, html: item.html }))));
      for (const item of browser) outcomes[item.index] = { title: jobs[item.index].title, sent: opened, via: "browser", ...(!opened ? { error: "حُجبت نافذة الطباعة؛ أعد فتح المعاينة من زر الطباعة" } : {}) };
    } catch (cause) { for (const item of browser) outcomes[item.index].error = cause instanceof Error ? cause.message : "تعذرت معاينة الحزمة"; }
  }
  for (const [index, outcome] of Array.from(outcomes.entries())) {
    try { await jobs[index].complete(outcome.sent, outcome.error); }
    catch { outcome.error = outcome.sent ? "أرسل المستند للطباعة؛ تعذر تسجيل النتيجة، راجع سجل الطباعة قبل تكرار النسخة" : outcome.error ?? "تعذر تسجيل فشل الطباعة"; }
  }
  return outcomes;
}
