// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBrowserReceiptHtml } from "@/lib/printing/receiptLayoutHtml";
import { buildSalesInvoiceV2Html } from "@/lib/printing/printTemplatesV2";
import { workOrderToCanvas } from "@/lib/printing/workOrderRaster";
import { ReceiptOverlay } from "@/components/reception/ReceiptOverlay";
import { DispatchDialog, type DispatchParty } from "@/components/delivery/DispatchDialog";

vi.mock("@/components/ui/AppSelect", () => ({
  AppSelect: ({ children, onValueChange, ...props }: React.SelectHTMLAttributes<HTMLSelectElement> & { onValueChange: (v: string) => void }) => (
    <select {...props} onChange={(e) => onValueChange(e.target.value)}>
      {children}
    </select>
  ),
}));
vi.mock("@/components/delivery/AnimatedDeliveryButton", () => ({
  AnimatedDeliveryButton: ({
    label,
    isDispatching: _pending,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string; isDispatching?: boolean }) => (
    <button {...props}>{label}</button>
  ),
}));
vi.mock("@/components/delivery/WhatsAppStageActionsMenu", () => ({
  WhatsAppStageActionsMenu: () => null,
}));
vi.mock("@/components/form/IntlPhoneInput", () => ({
  IntlPhoneInput: ({
    value,
    onChange,
    ariaLabel,
  }: {
    value: string;
    onChange: (v: string) => void;
    ariaLabel?: string;
  }) => <input aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)} />,
}));
vi.mock("@/components/form/MoneyInput", () => ({
  MoneyInput: ({
    value,
    onChange,
    ariaLabel,
  }: {
    value: string;
    onChange: (v: string) => void;
    ariaLabel?: string;
  }) => <input aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)} />,
}));
vi.mock("@/lib/notify", () => ({
  notify: { err: vi.fn(), ok: vi.fn(), info: vi.fn() },
}));

const repoRoot = path.resolve(import.meta.dirname, "../../../../..");
const readRepo = (rel: string) => readFileSync(path.join(repoRoot, rel), "utf8");

describe("PR 8B functional, print, dispatch, and payee parity fixes", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("Fix 1: F4 shortcut quickFullPay matches green submit button conditions in Reception.tsx", () => {
    const receptionSrc = readRepo("client/src/pages/Reception.tsx");
    expect(receptionSrc).toContain(
      "onSubmit: () => submitRef.current?.({ quickFullPay: !splitTender.active && !deferred && !hasCustom && !orderDelivery && paid <= 0 && !payInput.trim() })",
    );
  });

  it("Fix 2: COD + COUNTER (paid=0, heldDeliveryFee=5000) renders payment method and total collected in 80mm HTML and A4 HTML", () => {
    const html80 = buildBrowserReceiptHtml({
      receiptNumber: "INV-COD-CNT-1",
      date: "21/12/2026",
      items: [{ name: "مطبوعات", quantity: 1, price: "25000", total: "25000" }],
      subtotal: "25000",
      total: "25000",
      paid: "0",
      credit: "25000",
      paymentMode: "COD",
      paymentMethod: "بطاقة",
      heldDeliveryFee: "5000",
      delivery: {
        partyName: "مندوب سريع",
        fee: "5000",
        feeCollection: "COUNTER",
      },
    });
    expect(html80).toContain("أجرة التوصيل (مدفوعة الآن للمندوب)");
    expect(html80).toContain("إجمالي المقبوض من العميل (شاملاً التوصيل)");
    expect(html80).toContain("5,000 د.ع");
    expect(html80).toContain("ملاحظة: أجرة التوصيل تمرير للمندوب وليست ضمن مبيعات المكتبة");
    expect(html80).not.toContain(">الدفع عند الاستلام<");

    const htmlA4 = buildSalesInvoiceV2Html({
      invoiceNumber: "INV-COD-CNT-1",
      status: "UNPAID",
      subtotal: "25000.00",
      total: "25000.00",
      paidAmount: "0.00",
      paymentMethod: "بطاقة",
      heldDeliveryFee: "5000.00",
      courierDelivery: {
        partyName: "مندوب سريع",
        fee: "5000.00",
        feeCollection: "COUNTER",
      },
      items: [{ productName: "مطبوعات", quantity: 1, unitPrice: "25000.00", total: "25000.00" }],
    });
    expect(htmlA4).toContain("أجرة التوصيل (مدفوعة الآن للمندوب)");
    expect(htmlA4).toContain("إجمالي المقبوض من العميل (شاملاً التوصيل)");
    expect(htmlA4).toContain("5,000");
  });

  it("Fix 3: workOrderToCanvas renders delivery party, recipient, phone, address, and SHOP free fee; ReceptionCheckoutReceipts populates structured fields", async () => {
    const receiptsBuilderSrc = readRepo("client/src/components/reception/ReceptionCheckoutReceipts.tsx");
    expect(receiptsBuilderSrc).toContain("hasDelivery: eff.has");
    expect(receiptsBuilderSrc).toContain("deliveryPartyName:");
    expect(receiptsBuilderSrc).toContain("recipientName: eff.has ? (eff.recipientName?.trim() || customerName) : null");
    expect(receiptsBuilderSrc).not.toContain("orderDelivery?.recipientName?.trim() || customerName");
    expect(receiptsBuilderSrc).toContain("recipientPhone:");
    expect(receiptsBuilderSrc).toContain("deliveryAddress:");
    const submissionSrc = readRepo("client/src/components/reception/ReceptionSubmission.tsx");
    expect(submissionSrc).toContain("recipientName: orderDelivery.recipientName?.trim() || null");
    expect(submissionSrc).toContain("recipientName: null as string | null");

    const drawnTexts: string[] = [];
    const fakeCtx = {
      fillStyle: "#000",
      strokeStyle: "#000",
      lineWidth: 1,
      font: "",
      textAlign: "right",
      textBaseline: "alphabetic",
      direction: "rtl",
      fillRect: () => {},
      drawImage: () => {},
      save: () => {},
      restore: () => {},
      setLineDash: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      stroke: () => {},
      measureText: (t: string) => ({ width: t.length * 10 }),
      fillText: (text: string) => {
        drawnTexts.push(String(text));
      },
    };
    const origCreateElement = document.createElement.bind(document);
    Object.defineProperty(document, "createElement", {
      value: (tag: string) =>
        tag === "canvas"
          ? ({ width: 0, height: 0, getContext: () => fakeCtx } as unknown as HTMLCanvasElement)
          : origCreateElement(tag),
      configurable: true,
    });
    const origImage = globalThis.Image;
    globalThis.Image = class {
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onerror?.());
      }
    } as unknown as typeof Image;

    try {
      await workOrderToCanvas({
        orderNumber: "WO-888",
        customerName: "أحمد علي",
        customerPhone: "07701112222",
        jobTitle: "ختم ليزري",
        quantity: 1,
        total: "20000.00",
        hasDelivery: true,
        deliveryPartyName: "شركة النهر للتوصيل",
        recipientName: "زينب كريم",
        recipientPhone: "07809998888",
        deliveryAddress: "بغداد - الكرادة - قرب ساحة كهرمانة",
        deliveryFee: "0.00",
        deliveryFeeCollection: "SHOP",
      });
      const joined = drawnTexts.join(" | ");
      expect(joined).toContain("جهة التوصيل:");
      expect(joined).toContain("شركة النهر للتوصيل");
      expect(joined).toContain("المستلم:");
      expect(joined).toContain("زينب كريم");
      expect(joined).toContain("هاتف المستلم:");
      expect(joined).toContain("07809998888");
      expect(joined).toContain("العنوان:");
      expect(joined).toContain("بغداد - الكرادة");
      expect(joined).toContain("مجاناً (على المكتبة)");
    } finally {
      Object.defineProperty(document, "createElement", { value: origCreateElement, configurable: true });
      globalThis.Image = origImage;
    }
  });

  it("Fix 4: ReceiptOverlay renders saved sale timestamp, COUNTER held delivery fee, and multi-leg payment breakdown", () => {
    const html = renderToStaticMarkup(
      React.createElement(ReceiptOverlay, {
        lastSale: {
          invoiceNumbers: ["130055"],
          workOrderNumbers: [],
          totalStr: "25000.00",
          changeStr: null,
          creditStr: null,
          paymentMode: "PREPAID",
          createdAtIso: "2026-08-15T09:30:00.000Z",
          printFailures: 0,
          workOrders: [],
          receipts: [
            {
              receiptNumber: "130055",
              date: "15/08/2026",
              time: "12:30",
              items: [{ name: "ملزمة", quantity: 1, price: "25000", total: "25000" }],
              subtotal: "25000",
              total: "25000",
              paid: "25000",
              heldDeliveryFee: "5000",
              paymentLegs: [
                { method: "نقدي", amount: "10000.00" },
                { method: "بطاقة", amount: "20000.00", reference: "AUTH-77" },
              ],
            },
          ],
        },
        onReprint: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(html).toContain("2026");
    expect(html).not.toContain("2026/12/21");
    expect(html).toContain("أمانة التوصيل (مقبوضة الآن للمندوب)");
    expect(html).toContain("إجمالي المقبوض الآن (مواد + توصيل)");
    expect(html).toContain("30,000");
    expect(html).toContain("تفصيل الدفعات");
    expect(html).toContain("AUTH-77");

    // Draft completion with prior 10,000 deposit + 15,000 paid now + 5,000 COUNTER fee => collected now = 20,000 (not 30,000)
    const draftHtml = renderToStaticMarkup(
      React.createElement(ReceiptOverlay, {
        lastSale: {
          invoiceNumbers: ["130056"],
          workOrderNumbers: [],
          totalStr: "25000.00",
          changeStr: null,
          creditStr: null,
          collectedNowStr: "15000.00",
          paymentMode: "PREPAID",
          createdAtIso: "2026-08-15T09:30:00.000Z",
          printFailures: 0,
          workOrders: [],
          receipts: [
            {
              receiptNumber: "130056",
              date: "15/08/2026",
              items: [{ name: "طلب مسودة", quantity: 1, price: "25000", total: "25000" }],
              subtotal: "25000",
              total: "25000",
              paid: "15000",
              heldDeliveryFee: "5000",
            },
          ],
        },
        onReprint: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(draftHtml).toContain("20,000");
    expect(draftHtml).not.toContain("30,000");

    // Mixed checkout: 5,000 retail COUNTER fee + 3,000 custom work-order COUNTER fee + 15,000 goods paid now => 8,000 held, 23,000 total collected now
    const mixedHeldHtml = renderToStaticMarkup(
      React.createElement(ReceiptOverlay, {
        lastSale: {
          invoiceNumbers: ["130057"],
          workOrderNumbers: ["WO-701"],
          totalStr: "35000.00",
          changeStr: null,
          creditStr: "20000.00",
          collectedNowStr: "15000.00",
          paymentMode: "PREPAID",
          createdAtIso: "2026-08-15T09:30:00.000Z",
          printFailures: 0,
          workOrders: [
            {
              orderNumber: "WO-701",
              total: "20000.00",
              hasDelivery: true,
              deliveryFee: "3000.00",
              deliveryFeeCollection: "COUNTER",
            },
          ],
          receipts: [
            {
              receiptNumber: "130057",
              date: "15/08/2026",
              items: [{ name: "قرطاسية", quantity: 1, price: "15000", total: "15000" }],
              subtotal: "15000",
              total: "15000",
              paid: "15000",
              heldDeliveryFee: "5000",
            },
          ],
        },
        onReprint: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(mixedHeldHtml).toContain("8,000");
    expect(mixedHeldHtml).toContain("23,000");
  });

  it("Fix 5: DispatchDialog enforces explicit shop-absorption confirmation when COUNTER fee exceeds held amount, and InvoiceDispatchDialog & dispatch.ts protect held fees", () => {
    const onConfirm = vi.fn();
    const party: DispatchParty = {
      id: 11,
      name: "مندوب سريع",
      partyType: "INDIVIDUAL",
      defaultFee: "7000",
      userId: 7,
      hasActiveDriverMembership: true,
      linkedUserDriverEligible: true,
      linkedUserBranchId: 1,
      linkedUserName: "سائق 1",
      drivers: [{ userId: 7, name: "سائق 1", branchId: 1 }],
    } as unknown as DispatchParty;

    act(() => {
      root.render(
        <DispatchDialog
          order={{
            id: 501,
            branchId: 1,
            orderNumber: "WO-501",
            title: "طباعة بنر",
            salePrice: "30000",
            deposit: "10000",
            deliveryCost: "5000",
            deliveryFeeCollection: "COUNTER",
          }}
          parties={[party]}
          pending={false}
          onClose={vi.fn()}
          onConfirm={onConfirm}
        />,
      );
    });

    const selects = Array.from(host.querySelectorAll<HTMLSelectElement>("select"));
    act(() => {
      selects[0].value = "11";
      selects[0].dispatchEvent(new Event("change", { bubbles: true }));
    });
    const feeInput = host.querySelector<HTMLInputElement>('input[aria-label="أجرة التوصيل"]')!;
    // Party change must NOT overwrite saved COUNTER fee (5000.00)
    expect(feeInput.value).toBe("5000.00");

    const driverSelect = host.querySelector<HTMLSelectElement>('select[aria-label="المندوب الموظف المحدد"]')!;
    act(() => {
      driverSelect.value = "7";
      driverSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // Manually raise courier fee above held 5000 -> requires shop absorption checkbox
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(feeInput, "7000");
      feeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const confirmBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("تأكيد التسليم للمندوب"),
    )!;
    expect(confirmBtn.disabled).toBe(true);
    expect(host.textContent).toContain("2,000");

    const checkbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    act(() => {
      checkbox.click();
    });
    expect(confirmBtn.disabled).toBe(false);
    act(() => {
      confirmBtn.click();
    });
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        fee: "7000",
        absorbHeldFeeDifferenceByShop: true,
      }),
    );

    const invDlgSrc = readRepo("client/src/components/delivery/InvoiceDispatchDialog.tsx");
    expect(invDlgSrc).toContain("if (selected && !hasAutoHeldFee && !hasHeaderBilledFee)");
    expect(invDlgSrc).toContain("تحمّل المكتبة لفرق الأجرة");

    const dispatchSvcSrc = readRepo("server/services/delivery/dispatch.ts");
    expect(dispatchSvcSrc).toContain("absorbHeldFeeDifferenceByShop?: boolean");
    expect(dispatchSvcSrc).toContain("absorbedHeldFeeDifferenceByShop");
    const linkIdx = dispatchSvcSrc.indexOf("isNull(receipts.invoiceId)");
    const prepareIdx = dispatchSvcSrc.indexOf("if (prepareOnly) {");
    expect(linkIdx).toBeGreaterThan(-1);
    expect(prepareIdx).toBeGreaterThan(linkIdx);
  });

  it("Fix 6: CompanyRemittances and CompanyStatement surface fulfillmentChargesPayable", () => {
    const remSrc = readRepo("client/src/components/delivery/CompanyRemittances.tsx");
    const stmtSrc = readRepo("client/src/components/delivery/CompanyStatement.tsx");
    expect(remSrc).toContain("shopFees.summary.fulfillmentChargesPayable");
    expect(remSrc).toContain("أجور خدمات مستحقة للجهة (مستفيد خارجي)");
    expect(stmtSrc).toContain("shopFeeSummary.fulfillmentChargesPayable");
    expect(stmtSrc).toContain("أجور خدمات مستحقة للجهة (مستفيد خارجي)");
  });
});
