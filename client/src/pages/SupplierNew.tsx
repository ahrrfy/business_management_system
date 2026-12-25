import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { MoneyInput } from "@/components/form/MoneyInput";
import { ImageUploader, type ImageItem } from "@/components/form/ImageUploader";
import { FormError } from "@/components/form/FormError";
import { ACTION_LABELS } from "@shared/actionLabels";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import { fmt } from "@/lib/money";
import { whatsappLink, displayE164 } from "@/lib/intlPhone";
import { cn } from "@/lib/utils";
import { PageHeader } from "@/components/PageHeader";
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation } from "wouter";
import { Star, TriangleAlert } from "lucide-react";
import { selectClsFull } from "@/lib/ui/formStyles";

/**
 * إضافة مورّد — v3 add-screens (+ تحسينات الأولوية العليا ٤/٧).
 *
 * تصميم:
 *  - ٣ أرقام هاتف دولية (E.164). لا بريد إلكتروني. معاينة رقم الواتساب الفعلي.
 *  - تصنيف المورّد + مدّة التوريد + حد أدنى للطلب (MoneyInput).
 *  - تقييم بـ٥ نجوم تفاعلية (radiogroup لقارئ الشاشة).
 *  - بيانات بنكية (IBAN + اسم البنك) — اختياريّة.
 *  - اختصارات: Ctrl+S حفظ، Esc إلغاء. شريط أزرار ثابت أسفل الشاشة.
 */

const CATEGORIES = ["محلي", "إقليمي", "دولي"] as const;
const PAYMENT_TERMS = ["نقدي فوري", "آجل 15 يوم", "آجل 30 يوم", "آجل 60 يوم", "آجل 90 يوم"];


export default function SupplierNew() {
  const me = trpc.auth.me.useQuery();
  const canCreate = canLifecycleOperation(me.data, "suppliers.create", true);
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();

  const [name, setName] = useState("");
  // بضاعة الأمانة (٢٠/٧): نوع الحساب + حقول اتفاقية المودِع (CONSIGNOR فقط).
  const [supplierKind, setSupplierKind] = useState<"REGULAR" | "CONSIGNOR">("REGULAR");
  const [settlementCycle, setSettlementCycle] = useState("MONTHLY");
  const [abandonedAfterMonths, setAbandonedAfterMonths] = useState("12");
  const [autoSettleThreshold, setAutoSettleThreshold] = useState("");
  const [agreementNotes, setAgreementNotes] = useState("");
  const [agreementImages, setAgreementImages] = useState<ImageItem[]>([]);
  const isConsignor = supplierKind === "CONSIGNOR";
  const [phone, setPhone] = useState("");
  const [phone2, setPhone2] = useState("");
  const [phone3, setPhone3] = useState("");
  const [whatsapp, setWhatsapp] = useState("");
  const [email, setEmail] = useState("");
  const [address, setAddress] = useState("");
  const [city, setCity] = useState("");
  const [supplierCategory, setSupplierCategory] = useState<string>("محلي");
  const [productTypes, setProductTypes] = useState("");
  const [taxId, setTaxId] = useState("");
  const [paymentTerms, setPaymentTerms] = useState("");
  const [leadTimeDays, setLeadTimeDays] = useState("");
  const [minOrderAmount, setMinOrderAmount] = useState("");
  const [rating, setRating] = useState(0);
  const [iban, setIban] = useState("");
  const [bankName, setBankName] = useState("");
  const [openingAmount, setOpeningAmount] = useState("");
  const [openingDir, setOpeningDir] = useState<"OWED_TO_US" | "OWED_BY_US">("OWED_BY_US");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");

  // مفتاح idempotency — UUID واحد لكل فتح للنموذج. إعادة الإرسال بنفس المفتاح (نقر مزدوج/انقطاع
  // شبكة وإعادة محاولة) تعيد المورّد نفسه من الخادم بدل إنشاء صفٍّ مكرّر (هجرة 0090).
  // مكمّل لكاشف التكرار الحيّ أدناه: ذاك يحذّر من مورّدٍ مشابه *قبل* الحفظ، وهذا يمنع صفّاً
  // ثانياً من *نفس* الإرسال. الطبقتان متعامدتان.
  const clientRequestId = useMemo(() => crypto.randomUUID(), []);

  // dup-detect (٢٠/٧): تحذير تكرار حيّ — مرآة شاشة إضافة العميل (اسم مطبَّع/لاحقة هاتف بتأخير كتابة).
  const [dupInput, setDupInput] = useState<{ name?: string; phones?: string[] }>({});
  useEffect(() => {
    const t = setTimeout(() => {
      const nm = name.trim();
      const phones = [phone, phone2, phone3]
        .map((p) => p.trim())
        .filter((p) => p.replace(/\D/g, "").length >= 7);
      setDupInput({
        name: nm.length >= 3 ? nm : undefined,
        phones: phones.length ? phones : undefined,
      });
    }, 400);
    return () => clearTimeout(t);
  }, [name, phone, phone2, phone3]);
  const dupEnabled = !!(dupInput.name || dupInput.phones?.length);
  const similar = trpc.suppliers.findSimilar.useQuery(dupInput, {
    enabled: dupEnabled,
    placeholderData: (prev) => prev,
  });
  const dupMatches = dupEnabled ? (similar.data ?? []) : [];

  const create = trpc.suppliers.create.useMutation({
    onSuccess: () => {
      notify.ok("تمّ حفظ المورّد");
      utils.suppliers.search.invalidate();
      utils.suppliers.list.invalidate();
      navigate("/suppliers");
    },
    onError: (e) => {
      setError(e.message);
      notify.err(e);
    },
  });

  function submit() {
    if (!canCreate) return;
    if (create.isPending) return; // حاجز واجهة أول؛ والحاجز البنيوي clientRequestId خادمياً (هجرة 0090).
    setError("");
    if (!name.trim()) {
      setError("اسم المورّد مطلوب.");
      return;
    }
    if (minOrderAmount.trim() && !/^\d+(\.\d{1,2})?$/.test(minOrderAmount.trim())) {
      setError("الحد الأدنى للطلب يجب أن يكون رقماً.");
      return;
    }
    const lead = leadTimeDays.trim() ? parseInt(leadTimeDays, 10) : null;
    if (leadTimeDays.trim() && (!Number.isFinite(lead!) || lead! < 0 || lead! > 365)) {
      setError("مدة التوريد بين 0 و365 يوماً.");
      return;
    }
    create.mutate({
      name: name.trim(),
      phone: phone.trim() || null,
      phone2: phone2.trim() || null,
      phone3: phone3.trim() || null,
      whatsapp: whatsapp.trim() || null,
      email: email.trim() || null,
      address: address.trim() || null,
      city: city.trim() || null,
      taxId: taxId.trim() || null,
      productTypes: productTypes.trim() || null,
      paymentTerms: paymentTerms || null,
      supplierCategory: supplierCategory || null,
      leadTimeDays: lead,
      minOrderAmount: minOrderAmount.trim() || null,
      rating: rating > 0 ? rating : null,
      iban: iban.trim() || null,
      bankName: bankName.trim() || null,
      openingBalance: openingAmount.trim() || null,
      openingBalanceDirection: openingDir,
      notes: notes.trim() || null,
      supplierKind,
      settlementCycle: isConsignor ? settlementCycle : null,
      abandonedAfterMonths: isConsignor ? Number(abandonedAfterMonths) || 12 : null,
      autoSettleThreshold: isConsignor ? (autoSettleThreshold.trim() || null) : null,
      agreementNotes: isConsignor ? (agreementNotes.trim() || null) : null,
      agreementAttachmentUrl: isConsignor
        ? (agreementImages[0]?.url || agreementImages[0]?.dataUrl || null)
        : null,
      clientRequestId,
    });
  }

  // اختصارات: Ctrl+S حفظ، Esc إلغاء (نظير نموذج السند).
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        navigate("/suppliers");
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        submit();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, phone, phone2, phone3, whatsapp, email, address, city, supplierCategory, productTypes, taxId, paymentTerms, leadTimeDays, minOrderAmount, rating, iban, bankName, openingAmount, openingDir, notes, supplierKind, settlementCycle, abandonedAfterMonths, autoSettleThreshold, agreementNotes, agreementImages]);

  const wa = whatsappLink(whatsapp || phone);

  return (
    <div className="space-y-4">
      <PageHeader
        title="إضافة مورّد"
        description="سجّل مورّداً جديداً ببياناته وشروط تعامله وتقييمه."
        backHref="/suppliers"
        backLabel="رجوع للمورّدين"
      />

      <div className="grid gap-4 lg:grid-cols-2 items-start">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">البيانات الأساسية</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5 md:col-span-2">
            <Label>نوع الحساب</Label>
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="نوع حساب المورّد">
              <button
                type="button"
                role="radio"
                aria-checked={!isConsignor}
                onClick={() => setSupplierKind("REGULAR")}
                className={cn(
                  "rounded-md border px-3 py-2 text-sm transition-colors",
                  !isConsignor ? "border-primary bg-primary/10 text-foreground" : "border-input text-muted-foreground hover:bg-muted"
                )}
              >
                مورّد اعتيادي
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={isConsignor}
                onClick={() => setSupplierKind("CONSIGNOR")}
                className={cn(
                  "rounded-md border px-3 py-2 text-sm transition-colors",
                  isConsignor ? "border-[var(--sem-warn)]/60 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]" : "border-input text-muted-foreground hover:bg-muted"
                )}
              >
                مودِع أمانة (برسم البيع)
              </button>
            </div>
            {isConsignor && (
              <p className="text-[11px] text-[var(--sem-warn)]">
                لا ينشأ دين عند استلام بضاعته — المستحق يتكوّن عند البيع فقط، وله سحبها في أي وقت بسند موقَّع.
              </p>
            )}
          </div>
          <div className="space-y-1 md:col-span-2">
            <Label htmlFor="name">{isConsignor ? "اسم المودِع" : "اسم المورّد"} <span className="text-destructive">*</span></Label>
            <Input
              id="name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={isConsignor ? "مثال: أ. حيدر — ملازم الفيزياء" : "مثال: مكتبة الرشيد للورق"}
              maxLength={255}
              autoFocus
              aria-required="true"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="cat">تصنيف المورّد</Label>
            <AppSelect id="cat" className="h-9" value={supplierCategory} onValueChange={(value) => setSupplierCategory(value)}>
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </AppSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="taxId">الرقم الضريبي</Label>
            <Input id="taxId" dir="ltr" value={taxId} onChange={(e) => setTaxId(e.target.value)} placeholder="—" maxLength={50} />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">أرقام الهاتف</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-xs text-muted-foreground">
            ٣ أرقام بصيغة دولية لدعم واتساب؛ الأول هو الرئيسي.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1">
              <Label htmlFor="ph1">الهاتف ١ <span className="text-[10px] text-primary mr-1">رئيسي</span></Label>
              <IntlPhoneInput id="ph1" value={phone} onChange={setPhone} />
              {wa && (
                <p className="text-[11px] text-muted-foreground">
                  واتساب:{" "}
                  <a href={wa} target="_blank" rel="noreferrer" className="text-primary underline" dir="ltr">
                    {displayE164(phone)}
                  </a>
                </p>
              )}
            </div>
            <div className="space-y-1">
              <Label htmlFor="ph2">الهاتف ٢</Label>
              <IntlPhoneInput id="ph2" value={phone2} onChange={setPhone2} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="ph3">الهاتف ٣</Label>
              <IntlPhoneInput id="ph3" value={phone3} onChange={setPhone3} />
            </div>
            <div className="space-y-1">
              <div className="flex items-center justify-between mb-1.5">
                <Label htmlFor="whatsapp">واتساب</Label>
                {wa && (
                  <a href={wa} target="_blank" rel="noreferrer" className="text-xs text-primary underline" dir="ltr">
                    {displayE164(whatsapp || phone)}
                  </a>
                )}
              </div>
              <IntlPhoneInput id="whatsapp" value={whatsapp} onChange={setWhatsapp} />
              <p className="text-[11px] text-muted-foreground">إن تُرك فارغاً يُستعمَل الرقم الرئيسي.</p>
            </div>
          </div>
        </CardContent>
      </Card>

      {dupMatches.length > 0 && (
        <Card className="lg:col-span-2 border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/60" role="status" aria-live="polite">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm text-[var(--sem-warn)]">
              <TriangleAlert aria-hidden className="size-4" />
              مورّدون مشابهون موجودون — تأكّد أنك لا تكرّر مورّداً قائماً
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            {dupMatches.map((m) => (
              <div key={m.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                <span className="font-medium">{m.name}</span>
                {m.phone && (
                  <span dir="ltr" className="text-muted-foreground">{displayE164(m.phone)}</span>
                )}
                <span className="text-xs text-muted-foreground">
                  {m.supplierCategory ?? ""}
                  {m.city ? ` — ${m.city}` : ""}
                </span>
                <span className="rounded border border-[var(--sem-warn)]/40 px-1.5 py-0.5 text-[10px] text-[var(--sem-warn)]">
                  {m.matchedOn === "phone" ? "تطابق هاتف" : m.matchedOn === "both" ? "تطابق اسم وهاتف" : "تشابه اسم"}
                </span>
                {!m.isActive && (
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">معطَّل</span>
                )}
                <Link href={`/suppliers/${m.id}/edit`} className="text-xs text-primary underline">
                  فتح البطاقة
                </Link>
              </div>
            ))}
            <p className="text-[11px] text-[var(--sem-warn)]">
              التحذير لا يمنع الحفظ — إن كان هو المورّد نفسه فافتح بطاقته بدل إنشائه من جديد.
            </p>
          </CardContent>
        </Card>
      )}

      <Card className="lg:col-span-2">
        <CardHeader>
          <CardTitle className="text-base">العنوان والنشاط</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          <div className="space-y-1">
            <Label htmlFor="city">المدينة</Label>
            <Input id="city" value={city} onChange={(e) => setCity(e.target.value)} placeholder="بغداد" maxLength={100} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="email">البريد الإلكتروني</Label>
            <Input id="email" dir="ltr" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="—" maxLength={320} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="prods">أنواع المنتجات</Label>
            <Input id="prods" value={productTypes} onChange={(e) => setProductTypes(e.target.value)} placeholder="مثال: ورق، أحبار، أدوات قرطاسية" />
          </div>
          <div className="space-y-1 md:col-span-2 lg:col-span-3">
            <Label htmlFor="address">العنوان التفصيلي</Label>
            <Textarea id="address" value={address} onChange={(e) => setAddress(e.target.value)} rows={2} placeholder="شارع/بناية/علامة" />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">شروط التعامل والتقييم</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1">
            <Label htmlFor="terms">شروط الدفع</Label>
            <AppSelect id="terms" className="h-9" value={paymentTerms} onValueChange={(value) => setPaymentTerms(value)}>
              <option value="">—</option>
              {PAYMENT_TERMS.map((t) => <option key={t} value={t}>{t}</option>)}
            </AppSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="lead">مدة التوريد (يوم)</Label>
            <Input id="lead" dir="ltr" inputMode="numeric" maxLength={3} value={leadTimeDays}
              onChange={(e) => setLeadTimeDays(e.target.value.replace(/\D/g, ""))} placeholder="7" />
            <p className="text-[11px] text-muted-foreground">بين 0 و365 يوماً.</p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="moq">الحد الأدنى للطلب (د.ع)</Label>
            <MoneyInput id="moq" value={minOrderAmount} onChange={setMinOrderAmount} placeholder="100000" ariaLabel="الحد الأدنى للطلب بالدينار" />
          </div>
          <div className="space-y-1">
            <Label>تقييم المورّد</Label>
            <div className="flex items-center gap-1.5 h-9" role="radiogroup" aria-label="تقييم المورّد">
              {[1, 2, 3, 4, 5].map((n) => (
                <button
                  key={n}
                  type="button"
                  role="radio"
                  aria-checked={n === rating}
                  onClick={() => setRating(rating === n ? 0 : n)}
                  aria-label={`${n} نجوم`}
                  className={cn(
                    "transition-colors",
                    n <= rating ? "text-[var(--sem-warn)]" : "text-muted-foreground/40 hover:text-muted-foreground"
                  )}
                >
                  <Star aria-hidden className={cn("size-5", n <= rating && "fill-current")} />
                </button>
              ))}
              {rating > 0 && (
                <span className="text-xs text-muted-foreground ml-2" dir="ltr">{rating} / 5</span>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">البيانات البنكية (اختياري)</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1">
            <Label htmlFor="bank">اسم البنك</Label>
            <Input id="bank" value={bankName} onChange={(e) => setBankName(e.target.value)} placeholder="مثال: مصرف الرافدين" maxLength={120} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="iban">IBAN / رقم الحساب</Label>
            <Input id="iban" dir="ltr" value={iban} onChange={(e) => setIban(e.target.value)} placeholder="IQ00 ...." maxLength={64} />
          </div>
          <div className="space-y-1 md:col-span-2">
            <Label htmlFor="notes">ملاحظات</Label>
            <Textarea id="notes" value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} placeholder="مندوب، أيام التوريد، تفضيلات…" />
          </div>
        </CardContent>
      </Card>

      <Card className="lg:col-span-2">
        <CardHeader>
          <CardTitle className="text-base">الرصيد الافتتاحي (اختياري)</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1">
            <Label htmlFor="openDir">اتجاه الرصيد</Label>
            <AppSelect
              id="openDir"
              className="h-9"
              value={openingDir}
              onValueChange={(value) => setOpeningDir(value as "OWED_TO_US" | "OWED_BY_US")}
            >
              <option value="OWED_BY_US">له علينا</option>
              <option value="OWED_TO_US">لنا على المورّد (دفعة مقدّمة لنا)</option>
            </AppSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="openAmt">المبلغ (د.ع)</Label>
            <MoneyInput
              id="openAmt"
              value={openingAmount}
              onChange={setOpeningAmount}
              placeholder="0"
              ariaLabel="مبلغ الرصيد الافتتاحي"
            />
          </div>
          <div className="md:col-span-2">
            {openingAmount.trim() && Number(openingAmount) > 0 ? (
              <p className="text-[11px] text-[var(--sem-warn)]">
                سيُسجَّل قيد رصيد افتتاحي:{" "}
                {openingDir === "OWED_BY_US"
                  ? `«له علينا» ${fmt(openingAmount)} د.ع (يبدأ رصيده له علينا).`
                  : `«لنا على المورّد» ${fmt(openingAmount)} د.ع (يبدأ رصيده مديناً لنا — كدفعة مقدّمة).`}{" "}
                يظهر فوراً في كشف حساب المورّد والأعمار.
              </p>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                اتركه فارغاً إن لم يكن للمورّد رصيد سابق. يُنشئ قيد افتتاحي مرجعياً (لا يتكرّر).
              </p>
            )}
          </div>
        </CardContent>
      </Card>

      {isConsignor && (
        <Card className="lg:col-span-2 border-[var(--sem-warn)]/30">
          <CardHeader>
            <CardTitle className="text-base text-[var(--sem-warn)]">اتفاقية الإيداع (بضاعة الأمانة)</CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            <div className="space-y-1">
              <Label htmlFor="cycle">دورية التسوية</Label>
              <AppSelect id="cycle" className="h-9" value={settlementCycle} onValueChange={(value) => setSettlementCycle(value)}>
                <option value="MONTHLY">شهرية</option>
                <option value="WEEKLY">أسبوعية</option>
                <option value="ON_DEMAND">عند الطلب</option>
              </AppSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="aband">مدة البضاعة المتروكة (شهر)</Label>
              <Input id="aband" dir="ltr" inputMode="numeric" maxLength={3} value={abandonedAfterMonths}
                onChange={(e) => setAbandonedAfterMonths(e.target.value.replace(/\D/g, ""))} placeholder="12" />
              <p className="text-[11px] text-muted-foreground">بلا بيع خلالها ⇒ تُرشَّح للإرجاع (بين 1 و120).</p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="autoSettle">عتبة التسوية الفورية (د.ع)</Label>
              <MoneyInput id="autoSettle" value={autoSettleThreshold} onChange={setAutoSettleThreshold} placeholder="اختياري" ariaLabel="عتبة التسوية الفورية" />
            </div>
            <div className="space-y-1 md:col-span-2 lg:col-span-3">
              <Label htmlFor="agrNotes">بنود/ملاحظات الاتفاق</Label>
              <Textarea id="agrNotes" value={agreementNotes} onChange={(e) => setAgreementNotes(e.target.value)} rows={2}
                placeholder="أي شرط خاص بهذا المودِع (التلف على المكتبة بند ثابت لا يُكتب هنا)…" />
            </div>
            <div className="space-y-1 md:col-span-2 lg:col-span-3">
              <Label>صورة الاتفاقية الموقَّعة (اختياري)</Label>
              <ImageUploader value={agreementImages} onChange={setAgreementImages} maxItems={1} singlePrimary={false}
                hint="ارفع صورة نسخة الاتفاقية بعد توقيع الطرفين — تُحفظ في بطاقة المودِع." />
            </div>
          </CardContent>
        </Card>
      )}
      </div>

      <FormError message={error} />
      <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 border-t bg-background/95 py-3 backdrop-blur supports-[backdrop-filter]:bg-background/80">
        <Button onClick={submit} disabled={!canCreate || create.isPending} title="Ctrl+S">
          {create.isPending ? ACTION_LABELS.saving : "حفظ المورّد"}
        </Button>
        <Link href="/suppliers"><Button variant="outline" title="Esc">إلغاء</Button></Link>
      </div>
    </div>
  );
}
