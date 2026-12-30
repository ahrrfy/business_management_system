import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dialog = readFileSync(new URL("./DigitalFulfillmentDialog.tsx", import.meta.url), "utf8");
const pos = readFileSync(new URL("../../pages/POS.tsx", import.meta.url), "utf8");
const reception = readFileSync(new URL("../../pages/Reception.tsx", import.meta.url), "utf8");
const receptionDigitalValidation = readFileSync(
  new URL("../reception/ReceptionDigitalValidation.ts", import.meta.url),
  "utf8",
);
const receptionDialogsHost = readFileSync(new URL("../reception/ReceptionDialogsHost.tsx", import.meta.url), "utf8");
const receptionCartEditing = readFileSync(new URL("../reception/useReceptionCartEditing.tsx", import.meta.url), "utf8");
const advancedInvoice = readFileSync(new URL("../../pages/SalesInvoiceNew.tsx", import.meta.url), "utf8");
const digitalBasket = readFileSync(new URL("./digitalBasket.ts", import.meta.url), "utf8");
const trpc = readFileSync(new URL("../../../../server/trpc.ts", import.meta.url), "utf8");

describe("نافذة تنفيذ الكروت — سبب فشل التثبيت الحقيقي لا «تعذّر الاتصال» دائماً", () => {
  it("تقبل finalizeError وتعرضه بدل النصّ الثابت حين موجود", () => {
    expect(dialog).toContain("finalizeError?: string | null");
    expect(dialog).toContain("finalizeError ? (");
    expect(dialog).toContain("{finalizeError}");
  });

  it("لا يُتّهم تعذّر الاتصال حين السبب الحقيقي معروف ومعروض", () => {
    expect(dialog).toContain('"أعد محاولة تثبيت الفاتورة"');
    expect(dialog).toContain('"إعادة محاولة تثبيت الفاتورة عند تعذّر الاتصال"');
  });

  it("POS.tsx يمرّر خطأ الاستكمال الفعلي إلى النافذة بدل إسقاطه صامتاً", () => {
    expect(pos).toContain("finalizeError={durable.error}");
  });

  it("يعرض صافي السطر المحصّل بعد الخصم لا سعر القائمة", () => {
    expect(dialog).toContain("sum.plus(item.chargeAmount)");
    expect(dialog).toContain("الصافي المحصّل {fmtAr(item.chargeAmount)}");
    expect(dialog).toContain("الصافي المحصّل {fmtAr(it.chargeAmount)}");
  });

  it("يدعم POS قبض CARD والبيع بالآجل CREDIT لسلة رقمية بربط محاولة الدفع المؤكدة مع النية", () => {
    expect(pos).toContain('if (!isDigitalCredit && activeTab.method !== "CASH" && activeTab.method !== "CARD")');
    expect(pos).toContain("externalPaymentAttemptId: activeTab.externalPayment!.attemptId!");
    expect(pos).toContain('!(cartHasDigital && (isSplitPayment || (activeTab.method !== "CASH" && activeTab.method !== "CARD")))');
    expect(pos).toContain("(!cartHasDigital || paidD.eq(0))");
  });
});

describe("تكامل بيع الكروت — الاستقبال والفاتورة المتقدمة", () => {
  it("تسمح بوابة البيع الرقمي لمحطتي التجزئة والاستقبال وتبقي الطباعة محجوبة", () => {
    expect(trpc).toContain("canUseDigitalCardsSellingStation");
    expect(trpc).not.toContain("requireDigitalCardsRetailStation");
  });

  it("ترسل الفاتورة المتقدمة إصدار السعر الحقيقي ومرجع سلة المزوّد", () => {
    expect(advancedInvoice).not.toContain("priceVersionId: 1");
    expect(advancedInvoice).toContain("captureDigitalInvoiceBasketItems(basket)");
    expect(advancedInvoice).toContain("toDigitalPrepareLine(c.digital!)");
    expect(digitalBasket).toContain("captureDigitalBasketLines(basket)");
  });

  it("يحفظ الاستقبال بيانات الكرت ويجهّز نيّة RECEPTION قبل التثبيت", () => {
    expect(reception).toContain("buildReceptionDigitalCheckoutPayload({");
    expect(`${reception}\n${receptionDigitalValidation}`).toContain('sourceType: "RECEPTION"');
    expect(`${reception}\n${receptionDigitalValidation}`).toContain("toDigitalPrepareLine");
    expect(receptionCartEditing).toMatch(
      /captureDigitalReceptionCartLines\(\s*basket,\s*branchId,?\s*\)/,
    );
    expect(reception).toContain(
      'from "@/components/reception/useReceptionCartEditing"',
    );
    expect(reception).toMatch(
      /const \{[^}]*\baddDigitalBasket\b[^}]*\} = useReceptionCartEditing\(\{/,
    );
    expect(receptionCartEditing).toMatch(
      /return\s*\{[^}]*\baddDigitalBasket\b/,
    );
    expect(`${reception}\n${receptionDialogsHost}`).toContain("onPickBasket={addDigitalBasket}");
    expect(digitalBasket).toContain("digital,");
  });
});
