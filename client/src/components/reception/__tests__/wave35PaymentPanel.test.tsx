// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { PaymentPanel } from "../PaymentPanel";
import { tenderTotals } from "@/components/payments/splitTender";
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true });
describe("reception payment controls", () => {
  let host: HTMLDivElement;
  let root: Root;
  const submit = vi.fn();
  const confirmFee = vi.fn();
  const base = () => ({
    payInput: "100",
    setPayInput: vi.fn(),
    deferred: false,
    setDeferred: vi.fn(),
    deferredAvailable: false,
    deferredCustomerName: null,
    deferredDisabledReason: null,
    method: "CASH",
    setMethod: vi.fn(),
    paymentReference: "",
    setPaymentReference: vi.fn(),
    needPaymentRef: false,
    grandTotal: 100,
    expectedNow: 100,
    cashRoundingDelta: 0,
    sumDirect: 100,
    sumCustom: 0,
    heldDelivery: 0,
    cashDueNow: 100,
    invoiceDiscountPct: "",
    setInvoiceDiscountPct: vi.fn(),
    invoiceDiscountAmount: 0,
    invoiceDiscountAllowed: false,
    invoiceDiscountMaxPct: 15,
    orderDelivery: null,
    heldDeposit: 0,
    paid: 100,
    change: 0,
    remaining: 0,
    isChange: false,
    isOwing: false,
    hasCustom: false,
    depositMenuOpen: false,
    setDepositMenuOpen: vi.fn(),
    depositOptions: [],
    payAll: vi.fn(),
    couponCode: null,
    couponLabel: null,
    couponInput: "",
    setCouponInput: vi.fn(),
    couponOpen: false,
    setCouponOpen: vi.fn(),
    applyCoupon: vi.fn(),
    clearCoupon: vi.fn(),
    couponPending: false,
    submitting: false,
    cartEmpty: false,
    hasShift: true,
    onSubmit: submit,
  });
  const split = () => ({
    active: true,
    parts: [
      { id: "one", method: "CASH", amount: "100", reference: "", proof: null },
    ],
    tendered: "100.00",
    proofAmount: (part: { amount: string }) => part.amount + ".00",
    problem: () => null,
    totals: (due: string) =>
      tenderTotals(
        [
          {
            id: "one",
            method: "CASH",
            amount: "100",
            reference: "",
            proof: null,
          },
        ],
        due,
      ),
    editorOpen: false,
    setEditorOpen: vi.fn(),
    enable: vi.fn(),
  });
  beforeEach(() => {
    submit.mockClear();
    confirmFee.mockClear();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });
  function render(extra: Record<string, unknown> = {}) {
    act(() => root.render(<PaymentPanel {...(base() as any)} {...extra} />));
  }
  it("submits exactly the chosen split, with one explicit action and no quick-full override", () => {
    render({ splitTender: split(), hasCustom: true, sumCustom: 100 });
    const buttons = [...host.querySelectorAll("button")];
    expect(host.textContent).not.toContain("بلا عربون");
    expect(host.textContent).not.toContain("تحصيل الإجمالي وطباعة");
    expect(host.textContent).not.toContain("إتمام البيع المباشر");
    const save = buttons.find((b) => b.textContent?.includes("حفظ الفاتورة وطباعة"));
    expect(save).toBeDefined();
    act(() => save!.click());
    expect(submit).toHaveBeenCalledExactlyOnceWith({ quickFullPay: false });
    expect(
      host.querySelector<HTMLInputElement>('input[inputmode="decimal"]')
        ?.readOnly,
    ).toBe(true);
  });
  it("preserves ordinary cash/card controls, unified save & print, and save-only without printing", () => {
    render();
    expect(host.textContent).toContain("نقدي");
    expect(host.textContent).toContain("بطاقة");
    expect(host.textContent).not.toContain("إتمام البيع المباشر");
    expect(host.textContent).not.toContain("تحصيل المطلوب وطباعة");
    const savePrint = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("حفظ الفاتورة وطباعة"),
    );
    expect(savePrint).toBeDefined();
    act(() => savePrint!.click());
    expect(submit).toHaveBeenCalledWith({ quickFullPay: false });
    submit.mockClear();
    const saveOnly = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent === "حفظ فقط",
    );
    expect(saveOnly).toBeDefined();
    act(() => saveOnly!.click());
    expect(submit).toHaveBeenCalledWith({ quickFullPay: false, skipPrint: true });
    expect(
      host.querySelector<HTMLInputElement>('input[inputmode="decimal"]')
        ?.readOnly,
    ).toBe(false);
  });
  it("separately explains and confirms the delivery fee without claiming a combined charge", () => {
    render({
      splitTender: split(),
      method: "CARD",
      heldDelivery: 5,
      cashDueNow: 105,
      deliveryFeePayment: {
        capturedAmount: "5.00",
        confirmed: false,
        pending: false,
        error: null,
        confirm: confirmFee,
      },
    });
    expect(host.textContent).toContain("أجرة التوصيل في عملية مستقلة");
    expect(host.textContent).not.toContain("البضاعة والأجور والأمانة في عملية واحدة");
    const proof = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("تأكيد نجاح الدفع لدى المزوّد"),
    );
    act(() => proof!.click());
    expect(confirmFee).toHaveBeenCalledOnce();
    const save = [...host.querySelectorAll("button")].find(
      (b) => b.textContent?.includes("حفظ الفاتورة وطباعة"),
    );
    expect(save?.disabled).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });
  it("charge-only collection shows its actual rail and one clearly named command",()=>{
    render({chargesOnly:true,extraChargeAmount:3000,payInput:"",paid:0,grandTotal:0,expectedNow:3000,cashDueNow:3000});
    expect(host.textContent).not.toContain("بلا قبض الآن");expect(host.textContent).toContain("إجمالي الأجور");
    expect(host.textContent).not.toContain("إتمام البيع المباشر");expect(host.textContent).not.toContain("تحصيل الإجمالي وطباعة");
    const buttons=[...host.querySelectorAll("button")].filter(b=>b.textContent==="قبض الأجور وطباعة");expect(buttons).toHaveLength(1);
    act(()=>buttons[0].click());expect(submit).toHaveBeenCalledExactlyOnceWith({quickFullPay:false});
  });
  it("charge-only CARD command stays blocked until its actual service payment is confirmed",()=>{
    render({chargesOnly:true,extraChargeAmount:3000,payInput:"",paid:0,expectedNow:3000,method:"CARD",deliveryFeePayment:{capturedAmount:"3000.00",confirmed:false,pending:false,error:null,confirm:confirmFee}});
    expect(host.textContent).not.toContain("بلا قبض الآن");
    const pay=[...host.querySelectorAll("button")].find(b=>b.textContent==="قبض الأجور وطباعة");expect(pay?.disabled).toBe(true);expect(submit).not.toHaveBeenCalled();
  });
  it("supports toggling invoice discount between percentage (%) and amount (د.ع) while respecting the cap", () => {
    const setInvoiceDiscountPct = vi.fn();
    render({
      invoiceDiscountAllowed: true,
      invoiceDiscountBaseAmount: 20000,
      invoiceDiscountMaxPct: 15,
      invoiceDiscountEffectiveMaxPct: 15,
      setInvoiceDiscountPct,
    });
    const modeGroup = host.querySelector('[aria-label="نوع خصم الفاتورة"]');
    expect(modeGroup).not.toBeNull();
    const amountBtn = Array.from(modeGroup!.querySelectorAll("button")).find((b) => b.textContent === "د.ع");
    expect(amountBtn).toBeDefined();
    act(() => amountBtn!.click());
    const amtInput = host.querySelector<HTMLInputElement>('input[aria-label="مبلغ خصم الفاتورة"]');
    expect(amtInput).not.toBeNull();
    if (!amtInput) throw new Error("missing amtInput");
    // 2000 out of 20000 = 10%
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(amtInput, "2000");
      amtInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(setInvoiceDiscountPct).toHaveBeenCalledWith("10");
    // 5000 exceeds 15% cap (3000) -> clamps to 3000 (15%)
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(amtInput, "5000");
      amtInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(setInvoiceDiscountPct).toHaveBeenCalledWith("15");
  });
  it("keeps the COD reservation button enabled on partial combined goods and extra-charge payment", () => {
    render({
      grandTotal: 10000,
      extraChargeAmount: 10000,
      expectedNow: 10000,
      cashDueNow: 10000,
      payInput: "10000",
      paid: 5000,
      upfrontExtra: 5000,
      remaining: 10000,
      isOwing: true,
    });
    const codBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("تجهيز للاستلام من المكتبة"),
    );
    expect(codBtn).toBeDefined();
    expect(codBtn?.disabled).toBe(false);
  });

});
