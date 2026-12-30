import { notify } from "@/lib/notify";
import { useState, useMemo, useEffect } from "react";
import { PageHeader } from "@/components/PageHeader";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ACTION_LABELS as L } from "@shared/actionLabels";
import { Printer, Eye, RotateCcw, ZoomIn, ZoomOut, FileText, Package, Layers, CheckCircle2, Barcode, DollarSign, Receipt } from "lucide-react";
import { buildOnlineOrderThermalDoc } from "@/lib/printing/onlineOrder";
import { docToHtml } from "@/lib/printing/render";
import { shippingLabelHtml, type ShippingLabelData } from "@/lib/printing/shippingLabel";
import { getSavedShippingLabelSize, saveShippingLabelSize } from "@/lib/printing/shippingLabelSize";
import { buildShiftOpenHtml, buildShiftCloseHtml, buildBrowserReceiptHtml, type ShiftOpenData, type ShiftCloseData, type ReceiptBrowserData } from "@/lib/printing/printTemplates";
import { useSearch } from "wouter";
import { openPrintWindow } from "@/lib/printing/brand";
import { subscribePrintDesign } from "@/lib/printing/printDesignStore";
import { PrintCanvasEditor } from "@/components/print-studio/PrintCanvasEditor";

type DocType = "online_order" | "shipping_label" | "shift_open" | "shift_close" | "pos_receipt";
type StudioMode = "canvas" | "preview";

export default function PrintStudio() {
  const searchStr = useSearch();
  const searchDoc = useMemo(() => {
    try {
      const params = new URLSearchParams(searchStr);
      const doc = params.get("doc");
      return (["online_order", "shipping_label", "shift_open", "shift_close", "pos_receipt"] as const)
        .includes(doc as DocType) ? doc as DocType : null;
    } catch {
      return null;
    }
  }, [searchStr]);

  const hasDocParam = useMemo(() => {
    try {
      return new URLSearchParams(searchStr).has("doc");
    } catch {
      return false;
    }
  }, [searchStr]);
  const [activeDoc, setActiveDoc] = useState<DocType>(searchDoc || "shipping_label");
  const [studioMode, setStudioMode] = useState<StudioMode>(hasDocParam ? "preview" : "canvas");
  const [designRev, setDesignRev] = useState(0);
  useEffect(() => subscribePrintDesign(() => setDesignRev((r) => r + 1)), []);

  useEffect(() => {
    if (searchDoc && searchDoc !== activeDoc) {
      setActiveDoc(searchDoc);
    }
  }, [searchDoc]);

  const handleTabChange = (val: string) => {
    const nextDoc = val as DocType;
    setActiveDoc(nextDoc);
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("doc", nextDoc);
      window.history.replaceState(null, "", url.toString());
    } catch {
      // ignore
    }
  };

  const [isReprint, setIsReprint] = useState<boolean>(false);
  const [isPrepaid, setIsPrepaid] = useState<boolean>(false);
  const [hasLongNotes, setHasLongNotes] = useState<boolean>(false);
  const [hasLocationCoords, setHasLocationCoords] = useState<boolean>(true);
  const [shippingSize, setShippingSize] = useState<"80x120" | "120x80" | "80x50">(() => {
    const saved = getSavedShippingLabelSize();
    const key = `${saved.widthMm}x${saved.heightMm}`;
    return key === "120x80" || key === "80x50" ? key : "80x120";
  });
  const handleShippingSizeChange = (next: "80x120" | "120x80" | "80x50") => {
    setShippingSize(next);
    const [w, h] = next.split("x").map(Number);
    saveShippingLabelSize({ widthMm: w, heightMm: h });
  };
  const [zoomLevel, setZoomLevel] = useState<number>(100);
  const [generatedHtml, setGeneratedHtml] = useState<string>("");
  const [printableHtml, setPrintableHtml] = useState<string>("");
  const [isBuilding, setIsBuilding] = useState<boolean>(false);

  // 1. بيانات نموذج طلبية المتجر الإلكتروني
  const sampleOnlineOrder = useMemo(() => {
    return {
      orderNumber: "ORD-2026-8942",
      status: "CONFIRMED",
      createdAt: new Date("2026-09-19T14:30:00"),
      customerName: hasLongNotes
        ? "الأستاذ عبد الرحمن سعد الدين محمد علي الجبوري"
        : "عبد الرحمن سعد الجبوري",
      customerPhone: "07701234567",
      governorate: "بغداد - الكرخ",
      addressText: hasLongNotes
        ? "حي الجامعة - محلة 629 - زقاق 14 - دار 22 / قرب جامع الملا حويش، العمارة البيضاء مقابل صيدلية النور"
        : "حي الجامعة - شارع الربيع - قرب تقاطع الكندي",
      notes: hasLongNotes
        ? "يرجى الاتصال قبل الوصول بنصف ساعة، الطرد يحتوي على مواد قرطاسية وهدايا حساسة لا تقبل الكسر أو الضغط الزائد."
        : "التسليم في الفترة المسائية حصراً",
      latitude: hasLocationCoords ? "33.3218" : null,
      longitude: hasLocationCoords ? "44.3312" : null,
      subtotal: "48500",
      deliveryFee: "5000",
      discountAmount: "3500",
      total: isPrepaid ? "0" : "50000",
      items: [
        {
          productName: "دفتر جامعي سلك فاخر A4 غلاف مقوى كلاسيك 200 ورقة مسطر",
          variantLabel: "أزرق كلاسيكي",
          imageUrl: null,
          unitName: "دفتر",
          quantity: "3",
          unitPrice: "4500",
          total: "13500",
        },
        {
          productName: "طقم أقلام حبر جاف ياباني يوني بول 0.7 مم (أسود، أزرق، أحمر)",
          variantLabel: "عبوة مكتبية",
          imageUrl: null,
          unitName: "علبة",
          quantity: "2",
          unitPrice: "7500",
          total: "15000",
        },
        {
          productName: "آلة حاسبة علمية كاسيو الأصلية fx-991ARX ثنائية اللغة",
          variantLabel: "إصدار الشرق الأوسط",
          imageUrl: null,
          unitName: "قطعة",
          quantity: "1",
          unitPrice: "20000",
          total: "20000",
        },
      ],
      isReprint,
      reprintedBy: isReprint ? "أحمد المشرف" : undefined,
      reprintedAt: isReprint ? new Date() : undefined,
    };
  }, [isReprint, isPrepaid, hasLongNotes, hasLocationCoords]);

  // 2. بيانات نموذج بوليصة الشحن
  const sampleShippingLabel: ShippingLabelData = useMemo(() => {
    return {
      orderNumber: "ORD-2026-8942",
      barcodeValue: "ORD-2026-8942",
      customerName: hasLongNotes
        ? "الأستاذ عبد الرحمن سعد الدين محمد علي الجبوري"
        : "عبد الرحمن سعد الجبوري",
      customerPhone: "07701234567",
      governorate: "بغداد",
      addressText: hasLongNotes
        ? "حي الجامعة - محلة 629 - زقاق 14 - دار 22 / قرب جامع الملا حويش، العمارة البيضاء مقابل صيدلية النور"
        : "حي الجامعة - شارع الربيع - قرب تقاطع الكندي",
      latitude: hasLocationCoords ? "33.3218" : null,
      longitude: hasLocationCoords ? "44.3312" : null,
      notes: hasLongNotes
        ? "يرجى الاتصال قبل الوصول بنصف ساعة. الطرد يحتوي هدايا حساسة."
        : "التسليم مساءً",
      total: isPrepaid ? "0" : "50000",
      paymentState: isPrepaid ? "PREPAID" : "COD",
      deliveryPartyName: "شركة اليمامة إكسبريس للتوصيل السريع",
      externalTrackingRef: "TRK-9982410",
      createdAt: new Date("2026-09-19T14:30:00"),
      items: [
        {
          productName: "دفتر جامعي سلك فاخر A4 (200 ورقة)",
          unitName: "دفتر",
          quantity: "3",
        },
        {
          productName: "طقم أقلام حبر جاف ياباني يوني بول 0.7 مم",
          unitName: "علبة",
          quantity: "2",
        },
        {
          productName: "آلة حاسبة علمية كاسيو الأصلية fx-991ARX",
          unitName: "قطعة",
          quantity: "1",
        },
      ],
      isReprint,
      reprintedBy: isReprint ? "مسؤول المستودع" : undefined,
      reprintedAt: isReprint ? new Date() : undefined,
    };
  }, [isReprint, isPrepaid, hasLongNotes, hasLocationCoords]);

  // 3. بيانات نموذج فتح الوردية
  const sampleShiftOpen: ShiftOpenData = useMemo(() => {
    return {
      shiftId: 1048,
      openingBalance: 250000,
      cashierName: "حسين علي محمد",
      branchName: "فرع العامرية الرئيسي",
      openedAt: new Date("2026-09-19T08:00:00"),
      departmentName: "قسم الكاشير والتجزئة",
    };
  }, []);

  // 4. بيانات نموذج إغلاق الوردية Z-Report
  const sampleShiftClose: ShiftCloseData = useMemo(() => {
    return {
      shiftId: 1048,
      openedAt: new Date("2026-09-19T08:00:00"),
      closedAt: new Date("2026-09-19T16:00:00"),
      cashierName: "حسين علي محمد",
      branchName: "فرع العامرية الرئيسي",
      departmentName: "قسم الكاشير والتجزئة",
      openingBalance: "250000",
      invoiceCount: 42,
      salesTotal: "1285000",
      discountsTotal: "15000",
      returnsTotal: "25000",
      payments: [
        { method: "CASH", direction: "IN", count: 35, total: "985000" },
        { method: "CARD", direction: "IN", count: 7, total: "300000" },
      ],
      expectedCash: "1210000",
      countedCash: "1210000",
      variance: "0",
      treasuryReturn: {
        amount: "960000",
        referenceNumber: "TR-2026-0919-01",
      },
    };
  }, []);

  // 5. بيانات نموذج إيصال التجزئة POS
  const samplePosReceipt: ReceiptBrowserData = useMemo(() => {
    return {
      receiptNumber: "REC-2026-00489",
      date: "2026-09-19",
      time: "11:15",
      cashierName: "حسين علي محمد",
      customerName: hasLongNotes ? "الأستاذ عبد الرحمن سعد الدين" : undefined,
      items: [
        {
          name: "قلم حبر باركر فيكتور أصلي أزرق معدني",
          quantity: 1,
          price: 25000,
          total: 25000,
        },
        {
          name: "مفكرة جلدية فاخرة A5 مؤرخة 2026",
          quantity: 1,
          price: 15000,
          total: 15000,
        },
        {
          name: "علبة أقلام تمييز زيبرا مايلدلاينر 5 ألوان",
          quantity: 1,
          price: 12000,
          total: 12000,
        },
      ],
      subtotal: 52000,
      discount: 2000,
      total: 50000,
      paymentMethod: isPrepaid ? "بطاقة دفع إلكتروني (كي كارد)" : "CASH",
      paid: 50000,
      change: 0,
      shiftId: 1048,
    };
  }, [hasLongNotes, isPrepaid]);

  // بناء كود HTML الفعلي للمستند بناءً على النوع المختار
  useEffect(() => {
    let active = true;
    setIsBuilding(true);
    setGeneratedHtml("");
    setPrintableHtml("");

    const generate = async () => {
      try {
        let html = "";
        if (activeDoc === "online_order") {
          const doc = buildOnlineOrderThermalDoc(sampleOnlineOrder);
          html = await docToHtml(doc);
        } else if (activeDoc === "shipping_label") {
          const size =
            shippingSize === "80x120"
              ? { widthMm: 80, heightMm: 120, name: "٨٠×١٢٠مم (طولي قياسي)" }
              : shippingSize === "120x80"
                ? { widthMm: 120, heightMm: 80, name: "١٢٠×٨٠مم (عرضي)" }
                : { widthMm: 80, heightMm: 50, name: "٨٠×٥٠مم (مضغوط)" };
          html = await shippingLabelHtml(sampleShippingLabel, size);
        } else if (activeDoc === "shift_open") {
          html = buildShiftOpenHtml(sampleShiftOpen);
        } else if (activeDoc === "shift_close") {
          html = buildShiftCloseHtml(sampleShiftClose);
        } else if (activeDoc === "pos_receipt") {
          html = buildBrowserReceiptHtml(samplePosReceipt);
        }

        if (active) {
          const baseTag = typeof window !== "undefined" ? `<base href="${window.location.origin}/">` : "";
          const withBase = html.includes("<head>")
            ? html.replace("<head>", `<head>${baseTag}`)
            : `${baseTag}${html}`;
          const previewHtml = withBase
            .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
            .replace(/<body\b/i, '<body data-preview-only="1"');
          setPrintableHtml(withBase);
          setGeneratedHtml(previewHtml);
          setIsBuilding(false);
        }
      } catch (err) {
        if (active) {
          setPrintableHtml("");
          setGeneratedHtml("");
          notify.err("تعذّر إنشاء معاينة الطباعة");
          setIsBuilding(false);
        }
      }
    };

    void generate();
    return () => {
      active = false;
    };
  }, [
    activeDoc,
    shippingSize,
    sampleOnlineOrder,
    sampleShippingLabel,
    sampleShiftOpen,
    sampleShiftClose,
    samplePosReceipt,
    designRev,
  ]);

  // دالة الطباعة التجريبية — تستعمل نسخة الطباعة الكاملة غير المنزوعة السكربت
  const handlePrint = () => {
    if (isBuilding || !printableHtml) return;
    const winFeatures =
      activeDoc === "shipping_label" && shippingSize === "120x80"
        ? "width=540,height=440"
        : "width=420,height=760";
    if (!openPrintWindow(printableHtml, winFeatures)) {
      notify.err("حجب المتصفح نافذة الطباعة. اسمح بالنوافذ المنبثقة ثم أعد المحاولة.");
    }
  };

  return (
    <div className="min-w-0 space-y-3 p-3 sm:p-4">
      <PageHeader
        title="استوديو المطبوعات والهوية البصرية"
        description="معاينة وفحص الإيصالات الحرارية وبوالص الشحن وتقارير الورديات قبل الطباعة."
        actions={
          studioMode === "preview" ? (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {/* تحكم الزوم */}
              <div className="flex items-center border rounded-lg p-1 bg-background shadow-xs">
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-7"
                  onClick={() => setZoomLevel((z) => Math.max(z - 10, 50))}
                  aria-label="تصغير المعاينة"
                  title="تصغير المعاينة"
                >
                  <ZoomOut className="size-3.5" />
                </Button>
                <span className="text-xs font-mono px-2 min-w-[42px] text-center font-bold">
                  {zoomLevel}%
                </span>
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-7"
                  onClick={() => setZoomLevel((z) => Math.min(z + 10, 150))}
                  aria-label="تكبير المعاينة"
                  title="تكبير المعاينة"
                >
                  <ZoomIn className="size-3.5" />
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-7 text-muted-foreground"
                  onClick={() => setZoomLevel(100)}
                  aria-label="إعادة ضبط الحجم الطبيعي 100%"
                  title="إعادة ضبط الحجم الطبيعي 100%"
                >
                  <RotateCcw className="size-3" />
                </Button>
              </div>

              <Button type="button" disabled={isBuilding || !printableHtml} onClick={handlePrint} className="gap-2 font-bold shadow-md">
                <Printer aria-hidden="true" className="size-4" />
                طباعة تجريبية الآن
              </Button>
            </div>
          ) : undefined
        }
      />

      {/* تبديل الوضع الرئيسي: كانفاس التحرير التفاعلي مقابل معاينة السيناريوهات */}
      <div className="flex flex-wrap items-center gap-2">
        <div
          role="tablist"
          aria-label="وضع استوديو المطبوعات"
          className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <button
            type="button"
            role="tab"
            aria-selected={studioMode === "canvas"}
            onClick={() => setStudioMode("canvas")}
            className={`inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-lg border px-3.5 text-xs font-extrabold whitespace-nowrap transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)] ${
              studioMode === "canvas"
                ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            <Layers className="size-3.5" aria-hidden />
            كانفاس تصميم الفواتير التفاعلي
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={studioMode === "preview"}
            onClick={() => setStudioMode("preview")}
            className={`inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-lg border px-3.5 text-xs font-extrabold whitespace-nowrap transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)] ${
              studioMode === "preview"
                ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            <Eye className="size-3.5" aria-hidden />
            معاينة المستندات والملصقات
          </button>
        </div>
      </div>

      {studioMode === "canvas" ? (
        <PrintCanvasEditor />
      ) : (
        <>
      {/* شريط اختيار المستند المطلوب فحصه */}
      <Tabs
        value={activeDoc}
        onValueChange={handleTabChange}
        className="w-full"
      >
        <TabsList className="w-full justify-start">
          <TabsTrigger value="pos_receipt" className="gap-2 py-2 text-xs font-bold">
            <Receipt className="size-4" />
            إيصال البيع الحراري
          </TabsTrigger>
          <TabsTrigger value="shift_close" className="gap-2 py-2 text-xs font-bold">
            <FileText className="size-4" />
            تقرير إغلاق الوردية
          </TabsTrigger>
          <TabsTrigger value="shift_open" className="gap-2 py-2 text-xs font-bold">
            <DollarSign className="size-4" />
            فتح الوردية (80مم)
          </TabsTrigger>
          <TabsTrigger value="shipping_label" className="gap-2 py-2 text-xs font-bold">
            <Barcode className="size-4" />
            بوليصة الشحن (80×120)
          </TabsTrigger>
          <TabsTrigger value="online_order" className="gap-2 py-2 text-xs font-bold">
            <Package className="size-4" />
            طلبية المتجر (80مم)
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {/* منطقة المعاينة ولوحة السيناريوهات */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* لوحة تحكم سيناريوهات الفحص الميداني */}
        <div className="lg:col-span-4 space-y-4">
          <Card className="border-border/80 shadow-xs">
            <CardHeader className="pb-3">
              <CardTitle className="text-sm font-bold flex items-center gap-2">
                <Layers className="size-4 text-primary" />
                سيناريوهات الاختبار الميداني
              </CardTitle>
              <CardDescription className="text-xs">
                تغيير المعطيات لاختبار الجداول، التفقيط، حالات الدفع، وتدقيق إعادة الطباعة
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 pt-0 text-xs">
              {/* تبديل حالة الأصل / إعادة الطباعة — يظهر فقط للتبويبات الداعمة */}
              {(activeDoc === "online_order" || activeDoc === "shipping_label") && (
                <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg border bg-muted/30">
                  <div>
                    <div className="font-semibold text-foreground">حالة المستند</div>
                    <div className="text-2xs text-muted-foreground">
                      {isReprint ? "إعادة استخراج رسمية مع ختم التدقيق" : "نسخة أصلية أولى"}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant={isReprint ? "default" : "outline"}
                    onClick={() => setIsReprint((v) => !v)}
                    className="h-7 text-xs px-2.5"
                  >
                    {isReprint ? "إعادة طباعة" : "أصلي"}
                  </Button>
                </div>
              )}

              {/* طريقة الدفع: نقدي COD مقابل مدفوع مسبقاً */}
              {activeDoc !== "shift_open" && activeDoc !== "shift_close" && (
                <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg border bg-muted/30">
                  <div>
                    <div className="font-semibold text-foreground">طريقة الدفع</div>
                    <div className="text-2xs text-muted-foreground">
                      {isPrepaid ? "مدفوع مسبقاً (إلغاء التحصيل)" : "الدفع عند الاستلام (50,000 د.ع)"}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant={isPrepaid ? "secondary" : "default"}
                    onClick={() => setIsPrepaid((v) => !v)}
                    className="h-7 text-xs px-2.5"
                  >
                    {isPrepaid ? "مدفوع" : "دفع عند الاستلام"}
                  </Button>
                </div>
              )}

              {activeDoc !== "shift_open" && activeDoc !== "shift_close" && <div className="flex flex-wrap items-center gap-2 rounded-md border p-2">
                <Button size="sm" variant={hasLongNotes ? "secondary" : "outline"} aria-pressed={hasLongNotes} onClick={() => setHasLongNotes(value => !value)}>نصوص وأسماء طويلة</Button>
                {activeDoc === "shipping_label" && <Button size="sm" variant={hasLocationCoords ? "secondary" : "outline"} aria-pressed={hasLocationCoords} onClick={() => setHasLocationCoords(value => !value)}>إحداثيات الموقع</Button>}
              </div>}
              {/* قياس ورقة ملصق الشحن */}
              {activeDoc === "shipping_label" && (
                <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg border bg-muted/30">
                  <div>
                    <div className="font-semibold text-foreground">مقاس ورقة الملصق</div>
                    <div className="text-2xs text-muted-foreground">
                      {shippingSize === "80x120"
                        ? "80×120مم (طولي قياسي لطابعات الطرود)"
                        : shippingSize === "120x80"
                          ? "120×80مم (عرضي)"
                          : "80×50مم (مضغوط)"}
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      size="sm"
                      variant={shippingSize === "80x120" ? "default" : "outline"}
                      onClick={() => handleShippingSizeChange("80x120")}
                      className="h-7 text-xs px-1.5"
                    >
                      80×120
                    </Button>
                    <Button
                      size="sm"
                      variant={shippingSize === "120x80" ? "default" : "outline"}
                      onClick={() => handleShippingSizeChange("120x80")}
                      className="h-7 text-xs px-1.5"
                    >
                      120×80
                    </Button>
                    <Button
                      size="sm"
                      variant={shippingSize === "80x50" ? "default" : "outline"}
                      onClick={() => handleShippingSizeChange("80x50")}
                      className="h-7 text-xs px-1.5"
                    >
                      80×50
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          {/* بطاقة المواصفات القياسية والمعايير المطبقة */}
          <details className="rounded-md border border-border/60">
            <summary className="cursor-pointer p-3 text-xs font-semibold text-muted-foreground">المعايير المعتمدة في المطبوعات</summary>
            <CardContent className="space-y-2 text-xs text-muted-foreground pt-0">
              <div className="flex items-start gap-2">
                <div className="size-1.5 rounded-full bg-primary mt-1.5 shrink-0" />
                <div>
                  <strong className="text-foreground">طباعة أحادية اللون:</strong> تباين واضح على الرؤوس الحرارية بدون تدرجات رمادية.
                </div>
              </div>
              <div className="flex items-start gap-2">
                <div className="size-1.5 rounded-full bg-primary mt-1.5 shrink-0" />
                <div>
                  <strong className="text-foreground">جداول واضحة الحدود والفواصل:</strong> تنظيم البيانات داخل خلايا بحدود صريحة (1px - 2px) تمنع التشتت وتفصل الأعمدة والصفوف بدقة.
                </div>
              </div>
              <div className="flex items-start gap-2">
                <div className="size-1.5 rounded-full bg-primary mt-1.5 shrink-0" />
                <div>
                  <strong className="text-foreground">تكامل الباركود والكيو آر:</strong> باركود Code 128 لقراءة المسدس الليزري، ورمز QR للملاحة عبر خرائط Google.
                </div>
              </div>
              <div className="flex items-start gap-2">
                <div className="size-1.5 rounded-full bg-primary mt-1.5 shrink-0" />
                <div>
                  <strong className="text-foreground">تفقيط المبالغ بالدينار العراقي:</strong> تحويل الأرقام إلى كلمات عربية رسمية لضمان عدم التلاعب وإحكام المطابقة المالية.
                </div>
              </div>
              <div className="flex items-start gap-2">
                <div className="size-1.5 rounded-full bg-primary mt-1.5 shrink-0" />
                <div>
                  <strong className="text-foreground">قائمة فحص الأصناف والتجهيز:</strong> مربعات تدقيق [ ] لموظف التجهيز والمندوب لمنع أخطاء الشحن.
                </div>
              </div>
            </CardContent>
          </details>
        </div>

        {/* مساحة المعاينة الحية */}
        <div className="min-w-0 lg:col-span-8 flex flex-col items-center">
          <div className="w-full mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground px-2">
            <span className="flex items-center gap-1.5 font-medium">
              <Eye className="size-4 text-primary" />
              معاينة مطابقة للمخرجات الفعلية (التكبير: {zoomLevel}%)
            </span>
            <div className="flex items-center gap-3">
              <Badge variant="outline" className="text-2xs font-bold">
                {activeDoc === "shipping_label"
                  ? shippingSize === "80x120"
                    ? "ملصق شحن 80×120مم (عمودي)"
                    : shippingSize === "120x80"
                      ? "ملصق شحن 120×80مم (أفقي)"
                      : "ملصق شحن 80×50مم (مضغوط)"
                  : "إيصال حراري 80مم (عرض طباعة 72مم)"}
              </Badge>
              {isBuilding && <span className="text-primary font-semibold">{L.refreshing}</span>}
            </div>
          </div>

          {/* محاكاة الورق الحراري وظلال سطح المكتب */}
          <div
            className="w-full flex justify-center overflow-x-auto p-6 bg-muted/40 rounded-xl border border-dashed border-border/80 min-h-[620px]"
            style={{
              direction: "ltr",
            }}
          >
            <div
              style={{
                transform: `scale(${zoomLevel / 100})`,
                transformOrigin: "top center",
                transition: "transform 0.15s ease-out",
                width:
                  activeDoc === "shipping_label"
                    ? shippingSize === "120x80"
                      ? "460px"
                      : "320px"
                    : "320px",
              }}
              className="bg-white text-black shadow-2xl rounded-sm border border-neutral-400 relative overflow-hidden"
            >
              {/* إطار محاكاة أعلى ورقة الإيصال */}
              <div className="h-1.5 bg-neutral-900 w-full" />

              {/* الـ iframe الذي يحوي كود HTML الحقيقي المعزول تماماً */}
              <iframe
                title="معاينة المطبوع"
                data-preview-only="1"
                srcDoc={generatedHtml}
                sandbox="allow-same-origin"
                className="w-full border-0 block"
                style={{
                  height:
                    activeDoc === "shipping_label"
                      ? shippingSize === "80x120"
                        ? "480px"
                        : shippingSize === "120x80"
                          ? "310px"
                          : "205px"
                      : "840px",
                  backgroundColor: "#ffffff",
                }}
              />
            </div>
          </div>
        </div>
      </div>
        </>
      )}
    </div>
  );
}
