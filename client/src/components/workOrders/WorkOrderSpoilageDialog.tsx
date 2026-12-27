import { useState } from "react";
import { MessageCircle, Printer, Truck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AppSelect } from "@/components/ui/AppSelect";
import { trpc } from "@/lib/trpc";
import { notify } from "@/lib/notify";
import { openWhatsApp, buildWorkOrderStatusMessage } from "@/lib/whatsapp";
import { printShippingLabel } from "@/lib/printing/shippingLabel";
import { printWoFromCard, printWoThermalFromCard, type Detail } from "@/components/workOrders/workOrderTypes";

export function WorkOrderHeaderOpsButtons({
  data,
  remainingDueFixed,
  canSpoilage,
  onOpenSpoilage,
}: {
  data: Detail;
  remainingDueFixed: string;
  canSpoilage: boolean;
  onOpenSpoilage: () => void;
}) {
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className="gap-1"
        disabled={!data.customerPhone}
        title={data.customerPhone ? "فتح واتساب برسالة تحديث حالة جاهزة للعميل" : "لا رقم هاتف مسجَّل للعميل"}
        onClick={() =>
          openWhatsApp(
            data.customerPhone,
            buildWorkOrderStatusMessage({
              orderNumber: data.orderNumber,
              title: data.title,
              status: data.status,
              customerName: data.customerName,
              quantity: data.quantity,
              dueDate: data.dueDate ? String(data.dueDate) : null,
              amountDue: remainingDueFixed,
              hasDelivery: data.hasDelivery,
              deliveryFee: data.deliveryCost ?? "0",
              deliveryFeeCollection: data.deliveryFeeCollection ?? "COURIER",
            }),
          )
        }
      >
        <MessageCircle className="h-3.5 w-3.5" />
        {data.consignmentId
          ? "إبلاغ الزبون واتساب بالإرسال"
          : data.status === "READY"
            ? "إبلاغ الزبون واتساب بالجاهزية"
            : "تحديث واتساب للزبون"}
      </Button>
      <Button
        variant="outline"
        size="sm"
        className="gap-1"
        title="طباعة بطاقة عمل للورشة بدون أسعار أو مبالغ مالية"
        onClick={() => printWoThermalFromCard(data, { hidePrices: true })}
      >
        <Printer className="h-3.5 w-3.5" />
        بطاقة ورشة بلا أسعار
      </Button>
      <Button
        variant="outline"
        size="sm"
        className="gap-1"
        title="طباعة وصل مالي للزبون يوضّح السعر والعربون والمتبقي"
        onClick={() => printWoThermalFromCard(data)}
      >
        <Printer className="h-3.5 w-3.5" />
        وصل زبون مالي
      </Button>
      <Button variant="outline" size="sm" onClick={() => printWoFromCard(data)}>
        طباعة A4
      </Button>
      {canSpoilage && (
        <Button variant="outline" size="sm" onClick={onOpenSpoilage}>
          تالف طباعة
        </Button>
      )}
      <Button
        variant="outline"
        size="sm"
        className="gap-1"
        title="ملصق شحن يُلصَق على الطرد (بالقياس المحفوظ — الافتراضي ٨٠×١٢٠مم)"
        onClick={async () => {
          const res = await printShippingLabel({
            orderNumber: data.orderNumber,
            customerName: data.customerName,
            customerPhone: data.customerPhone,
            governorate: null,
            addressText: data.deliveryAddress ?? null,
            total: remainingDueFixed,
            createdAt: data.createdAt,
            items: [{ productName: data.title, unitName: "", quantity: String(data.quantity) }],
          });
          if (!res.ok) notify.err("افسح مانع النوافذ المنبثقة لطباعة ملصق الشحن");
        }}
      >
        <Truck className="h-3.5 w-3.5" />
        ملصق شحن
      </Button>
    </>
  );
}

export function WorkOrderQuickStickyBar({
  orderNumber,
  status,
  hasDelivery,
  consignmentId,
  hasInvoice,
  canStart,
  canMarkReady,
  canDeliver,
  canDispatch,
  canEdit,
  markReadyPending,
  dispatchPending,
  onMarkReady,
  onDispatch,
  onEdit,
}: {
  orderNumber: string;
  status: string;
  hasDelivery: boolean;
  consignmentId: number | null;
  hasInvoice: boolean;
  canStart: boolean;
  canMarkReady: boolean;
  canDeliver: boolean;
  canDispatch: boolean;
  canEdit: boolean;
  markReadyPending: boolean;
  dispatchPending: boolean;
  onMarkReady: () => void;
  onDispatch: () => void;
  onEdit: () => void;
}) {
  if (status === "DELIVERED" || status === "CANCELLED") return null;
  const scrollToActions = () => document.getElementById("wo-lifecycle-actions")?.scrollIntoView({ behavior: "smooth" });
  return (
    <div className="sticky top-2 z-20 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card/95 px-3 py-2 shadow-sm backdrop-blur">
      <span className="text-xs font-bold text-muted-foreground">الإجراءات السريعة للأمر #{orderNumber}</span>
      <div className="flex flex-wrap items-center gap-1.5">
        {canStart && status === "RECEIVED" && <Button size="sm" onClick={scrollToActions}>بدء التنفيذ</Button>}
        {canMarkReady && status === "IN_PROGRESS" && (
          <Button size="sm" onClick={onMarkReady} disabled={markReadyPending}>
            {markReadyPending ? "جارٍ…" : "تثبيت الجاهزية الآن"}
          </Button>
        )}
        {canDeliver && status === "READY" && !hasDelivery && <Button size="sm" onClick={scrollToActions}>تسليم وقبض الآن</Button>}
        {canDispatch && status === "READY" && hasDelivery && !consignmentId && (
          <Button size="sm" onClick={onDispatch} disabled={dispatchPending}>إسناد لمندوب التوصيل</Button>
        )}
        {canEdit && !hasInvoice && <Button size="sm" variant="outline" onClick={onEdit}>تعديل الطلب</Button>}
      </div>
    </div>
  );
}

export interface SpoilageMaterialOption {
  variantId: number;
  productName?: string | null;
  sku?: string | null;
  baseQuantity?: number | null;
}

export function WorkOrderSpoilageDialog({
  open,
  workOrderId,
  branchId,
  orderNumber,
  materials,
  onClose,
  onSuccess,
}: {
  open: boolean;
  workOrderId: number;
  branchId: number;
  orderNumber: string;
  materials: SpoilageMaterialOption[];
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [selectedVariantId, setSelectedVariantId] = useState<string>(
    materials[0]?.variantId ? String(materials[0].variantId) : "",
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [qty, setQty] = useState("1");
  const [reason, setReason] = useState("");
  const searchMaterials = trpc.workOrders.searchMaterials.useQuery(
    { branchId, query: searchQuery.trim() },
    { enabled: open && searchQuery.trim().length >= 2 },
  );
  const recordMut = trpc.workOrders.recordSpoilage.useMutation({
    onSuccess: (res) => {
      notify.ok("تم تسجيل تالف الطباعة", `خُصمت الكمية (${res.baseQuantity}) من المخزون ووثّقت على الأمر ${orderNumber}.`);
      setQty("1");
      setReason("");
      onSuccess();
      onClose();
    },
    onError: (err) => notify.err(err, "تعذّر تسجيل تالف الطباعة"),
  });

  if (!open) return null;

  const extraResults = (searchMaterials.data ?? []).filter(
    (r) => !materials.some((m) => Number(m.variantId) === Number(r.variantId)),
  );
  const allOptions = [
    ...materials.map((m) => ({
      variantId: Number(m.variantId),
      label: `${m.productName ?? "مادة"} (${m.sku ?? `#${m.variantId}`})`,
    })),
    ...extraResults.map((r) => ({
      variantId: Number(r.variantId),
      label: `${r.productName} (${r.sku}) — رصيد: ${r.stockBase}`,
    })),
  ];

  const handleSubmit = () => {
    const vid = Number(selectedVariantId);
    const numQty = Number(qty);
    if (!Number.isInteger(vid) || vid <= 0) {
      notify.err("اختر المادة التالفة أولاً");
      return;
    }
    if (!Number.isFinite(numQty) || numQty <= 0) {
      notify.err("أدخل كمية تالفة موجبة");
      return;
    }
    if (reason.trim().length < 3) {
      notify.err("اكتب سبب التلف (3 أحرف على الأقل)");
      return;
    }
    recordMut.mutate({
      workOrderId,
      variantId: vid,
      baseQuantity: numQty,
      reason: reason.trim(),
    });
  };

  return (
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      dir="rtl"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl bg-card p-5 shadow-2xl space-y-3"
        onClick={(e) => e.stopPropagation()}
      >
        <div>
          <h3 className="text-base font-extrabold">تسجيل تالف طباعة / هدر ورشة</h3>
          <p className="text-xs text-muted-foreground">الأمر {orderNumber} — يخصم التالف من مخزون الفرع ويُقيّد مصروف هدر نظامياً</p>
        </div>
        <div className="space-y-1">
          <Label htmlFor="wo-spoilage-search">بحث عن مادة خام إضافية (اختياري)</Label>
          <Input
            id="wo-spoilage-search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="ابحث باسم الورق أو الخامة..."
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="wo-spoilage-variant">المادة التالفة</Label>
          <AppSelect id="wo-spoilage-variant" value={selectedVariantId} onValueChange={setSelectedVariantId}>
            <option value="">اختر المادة...</option>
            {allOptions.map((opt) => (
              <option key={opt.variantId} value={String(opt.variantId)}>
                {opt.label}
              </option>
            ))}
          </AppSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="wo-spoilage-qty">الكمية التالفة (بوحدة الأساس)</Label>
          <Input
            id="wo-spoilage-qty"
            type="number"
            min="0.01"
            step="any"
            dir="ltr"
            value={qty}
            onChange={(e) => setQty(e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="wo-spoilage-reason">سبب التلف</Label>
          <Input
            id="wo-spoilage-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="مثال: انحشار ورق أو تلف كبس حراري"
          />
        </div>
        <div className="flex gap-2 pt-2">
          <Button type="button" variant="outline" className="flex-1" onClick={onClose} disabled={recordMut.isPending}>
            إلغاء
          </Button>
          <Button type="button" variant="destructive" className="flex-1" onClick={handleSubmit} disabled={recordMut.isPending}>
            {recordMut.isPending ? "جارٍ الحفظ…" : "تثبيت التالف"}
          </Button>
        </div>
      </div>
    </div>
  );
}
