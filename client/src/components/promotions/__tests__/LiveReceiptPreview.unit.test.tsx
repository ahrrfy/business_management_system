// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Field } from "@/components/product/variantBits";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { LiveReceiptPreview } from "../LiveReceiptPreview";
import {
  INITIAL_PROMOTION_FORM_DATA,
  type PromotionFormData,
} from "../promotionBuilderTypes";

describe("LiveReceiptPreview — thermal 80mm simulation & safety-valve scenarios", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("يحافظ على ورقة الإيصال الحراري البيضاء 80مم ويعرض QR وCode128 وأزرار المحاكاة بسمات ARIA الصحيحة", async () => {
    const data: PromotionFormData = {
      ...INITIAL_PROMOTION_FORM_DATA,
      name: "عرض العودة للمدارس",
      sampleCode: "SCHOOL-26",
      type: "PERCENT",
      discountPercent: "20",
      maxDiscountAmount: "25000",
      minOrderSpend: "50000",
    };

    await act(async () => {
      root.render(<LiveReceiptPreview data={data} />);
    });

    const paper = container.querySelector('[data-print-paper="thermal-80mm"]');
    expect(paper).not.toBeNull();
    expect(paper!.className).toContain("bg-white");
    expect(paper!.className).toContain("text-black");

    const simGroup = container.querySelector('[role="group"][aria-label="محاكاة قيمة سلة المشتريات"]');
    expect(simGroup).not.toBeNull();

    const qr = container.querySelector('[aria-label="رمز QR للكوبون SCHOOL-26"] svg');
    const barcode = container.querySelector('[aria-label="باركود الكوبون SCHOOL-26"] svg');
    expect(qr).not.toBeNull();
    expect(barcode).not.toBeNull();
    expect(container.textContent).toContain("مؤهل للخصم");
  });

  it("يفعّل صمام الحد الأدنى للسلة وسقف الخصم الأقصى عند تبديل أزرار محاكاة السلة (25 ألف -> 250 ألف)", async () => {
    const data: PromotionFormData = {
      ...INITIAL_PROMOTION_FORM_DATA,
      sampleCode: "CAP-50",
      type: "PERCENT",
      discountPercent: "20",
      maxDiscountAmount: "25000",
      minOrderSpend: "50000",
    };

    await act(async () => {
      root.render(<LiveReceiptPreview data={data} />);
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="group"] button'));
    const btn25k = buttons.find((b) => b.textContent?.includes("25 ألف"))!;
    const btn250k = buttons.find((b) => b.textContent?.includes("250 ألف"))!;

    act(() => btn25k.click());
    expect(btn25k.getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("دون الحد الأدنى");
    expect(container.textContent).toContain("لم يتم تطبيق الكوبون");

    act(() => btn250k.click());
    expect(btn250k.getAttribute("aria-pressed")).toBe("true");
    expect(btn25k.getAttribute("aria-pressed")).toBe("false");
    expect(container.textContent).toContain("مؤهل للخصم");
    expect(container.textContent).toContain("(تم تفعيل سقف الخصم الأقصى)");
  });

  it("يحجب الكود والباركود في نمط العرض المباشر (DIRECT_PROMO) ويفصل الحصة المشمولة (60%/40%) في العروض المقيّدة بالتصنيف", async () => {
    const directScopedEmpty: PromotionFormData = {
      ...INITIAL_PROMOTION_FORM_DATA,
      archetype: "DIRECT_PROMO",
      name: "خصم مباشر على الدفاتر",
      type: "AMOUNT",
      discountAmount: "5000",
      minOrderSpend: "0",
      scope: "CATEGORIES",
      targetCategoryIds: [],
    };

    await act(async () => {
      root.render(<LiveReceiptPreview data={directScopedEmpty} />);
    });

    expect(container.textContent).toContain("خصم ترويجي مباشر تلقائي");
    expect(container.textContent).toContain("غير مشمول بالسلة");
    expect(container.querySelector('[aria-label^="باركود الكوبون"]')).toBeNull();

    await act(async () => {
      root.render(
        <LiveReceiptPreview
          data={{ ...directScopedEmpty, targetCategoryIds: [7] }}
        />,
      );
    });

    expect(container.textContent).toContain("مؤهل للخصم");
    expect(container.textContent).toContain("أصناف مشمولة بالعرض (تصنيفات مختارة)");
    expect(container.textContent).toContain("أصناف عامة غير مشمولة بالعرض");
  });
});

describe("macOS Sequoia /a11y-debugging Label auto-association & SaveBar form unification", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("يربط <Label> تلقائياً مع <Input> و<Switch> و<Field> الشقيقة دون كسر htmlFor الصريح أو الحقول المتعددة", async () => {
    await act(async () => {
      root.render(
        <div>
          <div id="case-input">
            <Label>تاريخ الشراء</Label>
            <Input type="date" defaultValue="2026-12-26" />
          </div>
          <div id="case-switch" className="flex items-center justify-between">
            <div>
              <Label>تفعيل الحساب</Label>
            </div>
            <Switch checked={true} onCheckedChange={() => {}} />
          </div>
          <Field label="النشر في المتجر">
            <div className="flex items-center gap-2">
              <Switch checked={false} onCheckedChange={() => {}} />
              <span>مخفي</span>
            </div>
          </Field>
          <div id="case-multi">
            <Label>نطاق التاريخ</Label>
            <Input aria-label="من" type="date" />
            <Input aria-label="إلى" type="date" />
          </div>
        </div>,
      );
    });

    const inputLabel = container.querySelector("#case-input label") as HTMLLabelElement;
    const inputCtrl = container.querySelector("#case-input input") as HTMLInputElement;
    expect(inputCtrl.id).toBeTruthy();
    expect(inputLabel.htmlFor).toBe(inputCtrl.id);

    const swLabel = container.querySelector("#case-switch label") as HTMLLabelElement;
    const swCtrl = container.querySelector('#case-switch button[role="switch"]') as HTMLButtonElement;
    expect(swCtrl.id).toBeTruthy();
    expect(swLabel.htmlFor).toBe(swCtrl.id);

    const fieldLabels = container.querySelectorAll("label");
    const storeLabel = Array.from(fieldLabels).find((l) => l.textContent?.includes("النشر في المتجر"))!;
    const storeSwitch = storeLabel.parentElement!.querySelector('button[role="switch"]') as HTMLButtonElement;
    expect(storeSwitch.id).toBeTruthy();
    expect(storeLabel.htmlFor).toBe(storeSwitch.id);

    // Multi-control wrapper must never guess
    const multiLabel = container.querySelector("#case-multi label") as HTMLLabelElement;
    expect(multiLabel.getAttribute("for")).toBeNull();
  });

  it("يوحّد شاشات الإنشاء والتعديل الست جميعاً على <SaveBar> الموحّد بلا أشرطة sticky bottom-0 يدوية", () => {
    for (const pageFile of [
      "CustomerNew.tsx",
      "CustomerEdit.tsx",
      "SupplierNew.tsx",
      "SupplierEdit.tsx",
      "EmployeeNew.tsx",
      "ConsignmentNotes.tsx",
    ]) {
      const src = readFileSync(
        path.resolve(process.cwd(), "client/src/pages", pageFile),
        "utf8",
      );
      expect(src, pageFile).toContain("<SaveBar");
      expect(src, pageFile).not.toContain("sticky bottom-0");
    }
  });
});
