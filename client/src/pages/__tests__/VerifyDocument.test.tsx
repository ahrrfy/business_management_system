import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { maskPublicPartyName } from "../../../../server/routers/barcodeRouter";

const pageContent = readFileSync(new URL("../VerifyDocument.tsx", import.meta.url), "utf8");
const appContent = readFileSync(new URL("../../App.tsx", import.meta.url), "utf8");
const barcodeServiceContent = readFileSync(
  new URL("../../../../server/services/barcodeService.ts", import.meta.url),
  "utf8",
);

describe("VerifyDocument — عقد الواجهة والتوجيه العام وحماية الخصوصية", () => {
  it("يسجّل مسار /verify/:id في App.tsx للمطابقة المباشرة", () => {
    expect(appContent).toContain('<Route path="/verify/:id" component={VerifyDocument} />');
    expect(appContent).toContain('<Route path="/verify" component={VerifyDocument} />');
  });

  it("يعتمد هوية مكتبة ومطبعة العربية والشعار الرسمي /logo.png دون قص ولا يسرب اسم مضيف الخادم", () => {
    expect(pageContent).toContain('src="/logo.png"');
    expect(pageContent).toContain("object-contain");
    expect(pageContent).toContain("مكتبة ومطبعة العربية");
    expect(pageContent).not.toContain("نظام الرؤية العربية");
    expect(pageContent).not.toContain("نظام إدارة أعمال الرؤية العربية");
    expect(barcodeServiceContent).not.toContain("srv1548487.hstgr.cloud");
  });

  it("يستخرج المعرف من مسار wouter ومعلمات الاستعلام (ref, id, payload, p, number)", () => {
    expect(pageContent).toContain('useRoute("/verify/:id")');
    expect(pageContent).toContain('searchParams.get("ref")');
    expect(pageContent).toContain('searchParams.get("id")');
    expect(pageContent).toContain('searchParams.get("payload")');
    expect(pageContent).toContain('searchParams.get("p")');
    expect(pageContent).toContain('searchParams.get("number")');
  });

  it("يُفكّك الروابط الكاملة والرموز المشفرة تلقائياً", () => {
    expect(pageContent).toContain('docIdentifier.startsWith("http://")');
    expect(pageContent).toContain('docIdentifier.startsWith("https://")');
    expect(pageContent).toContain("decodeURIComponent(val)");
  });

  it("يوفّر نموذج إدخال لرمز QR الموقّع مع رابط /store لمتابعة الطلبات دون حلقة وهم للأرقام الخام", () => {
    expect(pageContent).toContain("handleManualSearch");
    expect(pageContent).toContain("لا يوجد رمز تحقق");
    expect(pageContent).toContain('placeholder="الصق رابط أو رمز التحقق الموقّع من QR..."');
    expect(pageContent).not.toContain("ORD-100009");
    expect(pageContent).toContain('href="/store"');
    expect(pageContent).toContain("isSignedQrFormat");
    expect(pageContent).not.toContain("التلاعب");
    expect(pageContent).toContain("setLocation(`/verify/${encodeURIComponent(clean)}`)");
  });

  it("يستهلك نص التحميل الموحد من ACTION_LABELS.verifying", () => {
    expect(pageContent).toContain("ACTION_LABELS.verifying");
  });

  it("يعرض تفاصيل المستند المعتمد مع شارة الحالة واسم العميل المعمّى واسم الفرع دون رقم الفرع الداخلي", () => {
    expect(pageContent).toContain("docTypeLabel(q.data.docType)");
    expect(pageContent).toContain("q.data.number");
    expect(pageContent).toContain("q.data.date");
    expect(pageContent).toContain("fmt(q.data.amount)");
    expect(pageContent).toContain("branchName");
    expect(pageContent).not.toContain("فرع #{q.data.branchId}");
    expect(pageContent).toContain("statusBadge");
    expect(pageContent).toContain("q.data.customerName");
  });

  it("يعمّي اسم الطرف للزائر العام غير المسجّل بإظهار الحرف الأول والنجوم فقط", () => {
    expect(maskPublicPartyName("أحمد خالد")).toBe("أ*** خ***");
    expect(maskPublicPartyName("  علي   محمد   الشمري ")).toBe("ع*** م*** ا***");
    expect(maskPublicPartyName("")).toBeUndefined();
    expect(maskPublicPartyName(null)).toBeUndefined();
  });

  it("يعرض العنوان الحرفي الصارم عند الفشل: فشل التحقق من صحة الوثيقة", () => {
    expect(pageContent).toContain("فشل التحقق من صحة الوثيقة");
  });

  it("يلتزم بحظر الإيموجي تماماً (Zero Emojis)", () => {
    const surrogateEmoji = new RegExp("[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]");
    const miscSymbols = new RegExp("[\\u2600-\\u27BF]");
    expect(surrogateEmoji.test(pageContent)).toBe(false);
    expect(miscSymbols.test(pageContent)).toBe(false);
  });
});
