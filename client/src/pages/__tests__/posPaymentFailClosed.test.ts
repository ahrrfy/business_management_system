import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  INBOUND_ENABLED_PAYMENT_METHODS,
  isInboundPaymentMethodEnabled,
} from "@shared/inboundPaymentPolicy";
import { isPosPaymentMethodEnabled } from "@shared/posPaymentPolicy";

const readPage = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const readComponent = (relative: string) =>
  readFileSync(new URL(`../../components/${relative}`, import.meta.url), "utf8");
/**
 * الكاشير (م١ PR-A): لوحة الدفع استُخرجت من `POS.tsx` إلى `components/pos/PaymentPanel.tsx` بلا
 * تغيير سلوكيّ — العقد المحروس يمتدّ على الشاشة **ومكوّنها** معاً (أزرار الطريقة وحقل المرجع
 * في المكوّن، والمحاولة الخارجية المؤكَّدة في الشاشة).
 */
const readRetailPos = () =>
  readPage("POS.tsx") +
  "\n" +
  readComponent("pos/PaymentPanel.tsx") +
  "\n" +
  readComponent("pos/usePOSExternalPayment.ts");
const readPrintPos = () =>
  readPage("PrintPOS.tsx") +
  "\n" +
  readComponent("print-pos/PrintPosCheckout.tsx") +
  "\n" +
  readComponent("print-pos/PrintBottomToolbar.tsx");

/**
 * العقد الحاكم للدفع غير النقدي في نقاط البيع:
 *   البوّابة = **محاولة دفع خارجية مؤكَّدة خادمياً** (`externalPaymentAttempts`)، لا إقفالُ الطريقة.
 * وهذه الاختبارات تحرس ضدّ الانتكاسة التي حدثت في #596: إقفالٌ شامل مبثوثٌ في الشاشات
 * أوقف بيع البطاقة كلّياً. لذلك: لا شاشة تُقفل طريقةً بنصٍّ ثابت — الإقفال من السياسة وحدها.
 */
describe("عقد الدفع غير النقدي في نقاط البيع", () => {
  it("السياسة تسمح بالنقد والبطاقة في الكاشير وترفض التحويل والمحفظة والمجهول ورصيد زين (fail-closed)", () => {
    expect(isPosPaymentMethodEnabled("CASH")).toBe(true);
    expect(isPosPaymentMethodEnabled("CARD")).toBe(true);
    expect(isPosPaymentMethodEnabled("TRANSFER")).toBe(false);
    expect(isPosPaymentMethodEnabled("WALLET")).toBe(false);
    // السندات الإدارية تبقى مستقلة وتدعم سياسة القبض العامة:
    for (const method of INBOUND_ENABLED_PAYMENT_METHODS) {
      expect(isInboundPaymentMethodEnabled(method)).toBe(true);
    }
    // رصيد زين لا يُقبض على الفاتورة — مساره شاشة البطاقات الرقمية.
    expect(isPosPaymentMethodEnabled("TELECOM")).toBe(false);
    // قرار المالك (٢٢/٧): لا تعامل بالصكوك — CHECK للسجلّات التاريخية فقط.
    expect(isPosPaymentMethodEnabled("CHECK")).toBe(false);
    expect(isPosPaymentMethodEnabled("FUTURE_PROVIDER")).toBe(false);
    expect(isPosPaymentMethodEnabled(null)).toBe(false);
    expect(isPosPaymentMethodEnabled(undefined)).toBe(false);
    expect(isInboundPaymentMethodEnabled("CARD")).toBe(true);
  });

  it("الكاشير يُتيح النقد والبطاقة فقط ولا يفتح الإتمام قبل التأكيد الخادميّ", () => {
    const source = readRetailPos();

    expect(source).toContain('onClick={() => setMethod("CASH")}');
    expect(source).toContain('onClick={() => setMethod("CARD")}');
    expect(source).not.toContain('onClick={() => setMethod("TRANSFER")}');
    expect(source).not.toContain('onClick={() => setMethod("WALLET")}');
    // البوّابة الحقيقية: المحاولة المؤكَّدة تُرسَل مع البيع، وحقل المرجع يحكم فتح الإتمام.
    expect(source).toContain("initiateExternalPayment");
    expect(source).toContain("confirmExternalPaymentMutation");
    expect(source).toContain("externalPaymentAttemptId");
    expect(source).toContain("PaymentReferenceField");
    // لا إقفال مبثوث: لا زرّ طريقةٍ مُعطَّلٌ بنصٍّ ثابت في الشاشة.
    expect(source).not.toContain('disabled aria-describedby="pos-external-payment-disabled"');
  });

  it("شاشة المطبعة (PrintPOS) تتبع العقد نفسه (نقدي + بطاقة فقط)", () => {
    const source = readPrintPos();

    expect(source).toContain('onClick={() => setMethod("CASH")}');
    expect(source).toContain('onClick={() => setMethod("CARD")}');
    expect(source).not.toContain('onClick={() => setMethod("TRANSFER")}');
    expect(source).toContain("externalPaymentConfirmed");
    expect(source).toContain("PaymentReferenceField");
    // لا إقفال مبثوث: لا زرّ طريقةٍ مُعطَّلٌ بنصٍّ ثابت في الشاشة.
    expect(source).not.toContain('disabled aria-describedby="pos-external-payment-disabled"');
  });

  it("تحصيل دفعة لاحقة على فاتورة يشتقّ طرقه من السياسة لا من نصٍّ ثابت", () => {
    const source = readPage("InvoiceDetail.tsx");

    expect(source).toContain("const ENABLED_COLLECTION_METHODS = METHODS.filter");
    expect(source).toContain("isPosPaymentMethodEnabled(method.v)");
    expect(source).toContain("ENABLED_COLLECTION_METHODS.map");
    expect(source).toContain("if (!isPosPaymentMethodEnabled(payMethod))");
    expect(source).not.toContain('if (payMethod !== "CASH") return setError(');
  });
});
