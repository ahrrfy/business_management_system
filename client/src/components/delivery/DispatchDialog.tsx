import { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Truck, UserPlus } from "lucide-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { AnimatedDeliveryButton } from "@/components/delivery/AnimatedDeliveryButton";
import { WhatsAppStageActionsMenu } from "@/components/delivery/WhatsAppStageActionsMenu";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { D, fmt, moneyInput, positiveDiff } from "@/lib/money";
import { GOVERNORATES, deliveryFeeFor } from "@shared/governorates";
import { notify } from "@/lib/notify";
import type { RouterOutputs } from "@/lib/trpc";
import { deliveryDriverOptions, requiresDeliveryDriver } from "./driverOptions";
import { CreditCollectionChoice } from "./CreditCollectionChoice";

/** الحقول التي يحتاجها الحوار فقط — DeliveryHub (delivery.readyForDispatch) وطابور الاستقبال
 *  (workOrders.list) كلاهما يُطابق هذا الشكل بنيوياً بلا تحويل. */
export interface DispatchableOrder {
  id: number;
  branchId: number | null;
  orderNumber: string;
  title: string;
  sourceType?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  salePrice: string;
  deposit?: string | null;
  paymentMode?: string | null;
  deliveryAddress?: string | null;
  governorate?: string | null;
  deliveryPhone?: string | null;
  /** مَن يقبض الأجرة (Slice B، ٢٩/٨/٢٦): يحدّد ما يدفعه الزبون للمندوب صراحةً في المُلخّص. */
  deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  deliveryCost?: string | null;
  notes?: string | null;
}

export type DispatchParty = RouterOutputs["delivery"]["listParties"][number];

export interface DispatchConfirmArgs {
  partyId: number;
  fee: string;
  recipientName: string;
  recipientPhone: string;
  deliveryAddress?: string;
  governorate?: string;
  notes?: string;
  assignedUserId?: number;
  /** رقم التتبع / المرجع الخارجي من شركة التوصيل (إلزامي للشركات). */
  externalTrackingRef?: string;
  collectCreditOnDelivery?: boolean;
  absorbHeldFeeDifferenceByShop?: boolean;
}

/**
 * حوار «تسليم لمندوب» — اِستقبال (تكامل التوصيل، ٤/٨): مُستخرَج من DeliveryHub.tsx ليُستعمَل أيضاً
 * من طابور استقبال أوامر الشغل (ReceptionOrderQueue) بلا ازدواج منطق.
 *
 * أُصلحت معه علّة موجودة: الحوار القديم كان يقبل partyId/fee فقط رغم أن مخطّط `delivery.dispatch`
 * والخدمة يقبلان recipientName/recipientPhone — فيصل المندوب بلا اسم/هاتف مستلم صريحين حتى لو
 * وُثِّقا عند إنشاء/تصنيف الأمر. الحقلان الآن قابلان للتحرير، ومُهيَّآن افتراضياً من بيانات الأمر
 * (اسم العميل + هاتف التوصيل الصريح أو هاتف العميل احتياطاً).
 */
export function DispatchDialog({ order, parties, pending, onClose, onConfirm, onDirectHandover }: {
  order: DispatchableOrder | null;
  parties: DispatchParty[];
  pending: boolean;
  onClose: () => void;
  onConfirm: (args: DispatchConfirmArgs) => void;
  onDirectHandover?: () => void;
}) {
  const [partyId, setPartyId] = useState<string>("");
  const [fee, setFee] = useState<string>("0");
  const [recipientName, setRecipientName] = useState("");
  const [recipientPhone, setRecipientPhone] = useState("");
  const [deliveryAddress, setDeliveryAddress] = useState("");
  const [governorate, setGovernorate] = useState("");
  const [notes, setNotes] = useState("");
  const [assignedUserId, setAssignedUserId] = useState("");
  const [externalTrackingRef, setExternalTrackingRef] = useState("");
  const [collectCreditOnDelivery, setCollectCreditOnDelivery] = useState<boolean>();
  const [absorbHeldDiff, setAbsorbHeldDiff] = useState(false);
  const selectedParty = parties.find((p) => String(p.id) === partyId);
  const driverChoices = order?.branchId != null ? deliveryDriverOptions(selectedParty, order.branchId) : [];
  const requiresDriver = requiresDeliveryDriver(selectedParty);
  const invalidDriver = assignedUserId !== "" && !driverChoices.some(driver => driver.userId === Number(assignedUserId));

  useMemo(() => {
    if (order) {
      setPartyId("");
      // طلب المتجر يحتفظ بأجرته المثبتة؛ تبقى أجرة أمر الشغل قابلة للتعديل عند اختيار الجهة.
      setFee(D(order.deliveryCost).toFixed(2));
      setRecipientName(order.customerName?.trim() || "");
      setRecipientPhone(order.deliveryPhone?.trim() || order.customerPhone?.trim() || "");
      setDeliveryAddress(order.deliveryAddress?.trim() || "");
      setGovernorate(order.governorate?.trim() || "");
      setNotes(order.notes?.trim() || "");
      setAssignedUserId("");
      setExternalTrackingRef("");
      setCollectCreditOnDelivery(undefined);
      setAbsorbHeldDiff(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.id, order?.sourceType]);

  if (!order) return null;
  const fixedOnlineFee = order.sourceType === "ONLINE_ORDER";
  const remaining = positiveDiff(order.salePrice, order.deposit);
  const creditChoiceRequired = order.paymentMode === "CREDIT" && remaining.gt(0);
  const cod = creditChoiceRequired && collectCreditOnDelivery !== true ? D(0) : remaining;
  const feeNum = moneyInput(fee).isPositive() ? moneyInput(fee) : D(0);
  const feeCollection = order.deliveryFeeCollection ?? "COURIER";
  const savedCounterFeeD =
    feeCollection === "COUNTER" ? D(order.deliveryCost ?? 0) : D(0);
  const counterHeldDiffD =
    feeCollection === "COUNTER" && savedCounterFeeD.gt(0) && feeNum.gt(savedCounterFeeD)
      ? feeNum.minus(savedCounterFeeD)
      : D(0);
  const needsHeldDiffAbsorption = counterHeldDiffD.gt(0);
  // «الكلي الذي سيدفعه العميل للمندوب» — تغيَّر بمَن قبض الأجرة (بلاغ المالك ٢٨/٨/٢٦):
  //   COURIER: المندوب يقبض COD + الأجرة معاً.
  //   COUNTER: الأجرة قُبضت أمانةً في الاستقبال ⇒ للمندوب COD فقط.
  //   SHOP: المكتبة تدفع للمندوب ⇒ للمندوب COD فقط.
  const customerPaysCourier = feeCollection === "COURIER" ? cod.plus(feeNum) : cod;
  const feeCollectionLabel =
    feeCollection === "COURIER" ? "المندوب يقبض الأجرة"
    : feeCollection === "COUNTER" ? "الأجرة قُبضت مسبقاً في الاستقبال"
    : "المكتبة تتحمّل الأجرة";

  const pickParty = (id: string) => {
    setPartyId(id);
    setAssignedUserId("");
    setExternalTrackingRef("");
    const p = parties.find((x) => String(x.id) === id);
    if (p && !fixedOnlineFee && feeCollection !== "COUNTER") {
      const partyDef = D(p.defaultFee ?? 0);
      const savedOrderFee = D(order.deliveryCost ?? 0);
      if (partyDef.gt(0) || savedOrderFee.lte(0)) {
        setFee(partyDef.toFixed(2));
      }
    }
  };

  // النافذة نفسها هي حوار التأكيد (تعرض الجهة والمبالغ و«لا رجعة» صراحةً) ⇒ لا نفتح حوار تأكيد
  // ثانياً فوقها (نمط DeliveryHub الأصلي — راجع تعليقه التاريخي هناك).
  const submit = () => {
    if (creditChoiceRequired && collectCreditOnDelivery == null) { notify.err("اختر طريقة تحصيل الرصيد الآجل"); return; }
    if (!partyId) { notify.err("اختر جهة التوصيل"); return; }
    if ((requiresDriver && !assignedUserId) || invalidDriver) { notify.err("اختر مندوباً موظفاً نشطاً من فرع الطلب صراحةً"); return; }
    if (selectedParty?.partyType === "COMPANY" && !externalTrackingRef.trim()) {
      notify.err("رقم بوليصة شركة التوصيل مطلوب", "امسح باركود البوليصة أو أدخل الرقم المطبوع أسفله.");
      return;
    }
    if (feeCollection === "SHOP" && feeNum.lte(0)) {
      notify.err("أدخل أجرة جهة التوصيل", "التوصيل على المكتبة يتطلب تحديد أجرة جهة التوصيل (أكبر من صفر) ليتم استقطاعها أو دفعها للجهة.");
      return;
    }
    onConfirm({
      partyId: Number(partyId),
      fee: fee || "0",
      recipientName: recipientName.trim(),
      recipientPhone: recipientPhone.trim(),
      deliveryAddress: deliveryAddress.trim() || undefined,
      ...(governorate ? { governorate } : {}),
      notes: notes.trim() || undefined,
      assignedUserId: assignedUserId ? Number(assignedUserId) : undefined,
      externalTrackingRef: selectedParty?.partyType === "COMPANY" && externalTrackingRef.trim() ? externalTrackingRef.trim() : undefined,
      ...(creditChoiceRequired ? { collectCreditOnDelivery } : {}),
      ...(needsHeldDiffAbsorption && absorbHeldDiff
        ? { absorbHeldFeeDifferenceByShop: true }
        : {}),
    });
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--pos-overlay)] backdrop-blur-sm p-4" dir="rtl" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="dispatch-dialog-title"
        className="w-full max-w-md rounded-2xl border border-border/80 bg-card p-6 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="dispatch-dialog-title" className="mb-1 text-lg font-extrabold">تسليم «{order.title}»</h3>
        <p className="mb-4 text-xs text-muted-foreground">{order.orderNumber} — {order.customerName ?? "عميل نقدي"}</p>

        {onDirectHandover && (
          <div className="mb-5 rounded-xl border-2 border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h4 className="text-sm font-black text-[var(--sem-pos)]">تسليم مباشر للزبون الآن</h4>
                <p className="text-xs text-muted-foreground">الزبون حاضر في المحل · تحصيل نقدي فوري وإغلاق الأمر من اللوحة</p>
              </div>
              <Button
                type="button"
                variant="default"
                className="shrink-0 bg-[var(--sem-pos)] font-black text-background hover:bg-[var(--sem-pos-hover)]"
                disabled={pending}
                onClick={onDirectHandover}
              >
                <CheckCircle2 aria-hidden className="size-4 me-1.5" />
                تسليم مباشر (نقدي)
              </Button>
            </div>
          </div>
        )}

        <div className="mb-2 text-xs font-bold text-muted-foreground">أو إسناد لشركة/مندوب توصيل:</div>
        <div className="mb-3 grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="dispatch-party-select" className="mb-1.5 block text-sm font-bold">جهة التوصيل</label>
            {/* Slice DFP1 (٣٠/٨/٢٦، P1 UX): قائمةٌ فارغة كانت تُظهر منسدلاً فارغاً بلا سياق ⇒ المستعمِل
                عالق يظنّ عطباً. الآن: بطاقةٌ ظاهرة تُخبره صراحةً «لا مناديب مُعرَّفون بعد» بزرّ مباشر
                لإضافة جهةٍ جديدة، بدل قائمة صامتة. */}
            {parties.length === 0 ? (
              <div className="flex flex-col items-start gap-2 rounded-md border border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)] p-3 text-xs">
                <div className="flex items-center gap-1.5 font-bold text-[var(--sem-warn)]">
                  <Truck aria-hidden className="size-3.5" />
                  لا مناديب أو شركات توصيل مُعرَّفون بعد
                </div>
                <div className="text-muted-foreground">
                  أضِف مندوباً أو شركة توصيل أوّلاً من صفحة «جهات التوصيل» ثمّ عُدْ لتسليم هذا الطلب.
                </div>
                <Link href="/delivery/parties" onClick={onClose}>
                  <Button size="sm" variant="outline" className="mt-1">
                    <UserPlus aria-hidden className="size-3.5" /> فتح صفحة جهات التوصيل
                  </Button>
                </Link>
              </div>
            ) : (
              <AppSelect id="dispatch-party-select" aria-label="جهة التوصيل" value={partyId} onValueChange={pickParty} placeholder="— اختر —" className="h-11">
                {parties.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.partyType === "COMPANY" ? "شركة" : "مندوب"}){p.hasPortalAccess === false ? " — بلا حساب بوابة" : ""}
                  </option>
                ))}
              </AppSelect>
            )}
          </div>
          <div>
            <label className="mb-1.5 block text-sm font-bold">أجرة التوصيل (د.ع)</label>
            {fixedOnlineFee ? (
              <div role="status" aria-label="أجرة التوصيل المثبتة" className="flex h-11 items-center justify-end rounded-md border px-3 tabular-nums">{fmt(fee)} د.ع</div>
            ) : (
            <MoneyInput
              value={fee}
              onChange={(next) => {
                setFee(next);
                setAbsorbHeldDiff(false);
              }}
              className="h-11 text-end tabular-nums"
              ariaLabel="أجرة التوصيل"
            />
            )}
          </div>
        </div>
        <div className="mb-3 grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="dispatch-recipient-name" className="mb-1.5 block text-sm font-bold">اسم المستلم</label>
            <Input id="dispatch-recipient-name" aria-label="اسم المستلم" value={recipientName} onChange={(e) => setRecipientName(e.target.value)} placeholder="اسم من يستلم الطلب" className="h-11" />
          </div>
          <div>
            <label className="mb-1.5 block text-sm font-bold">هاتف المستلم</label>
            <IntlPhoneInput value={recipientPhone} onChange={setRecipientPhone} ariaLabel="هاتف المستلم" className="h-11" />
          </div>
        </div>
        {feeCollection === "COUNTER" && (
          <div
            role="status"
            className="mb-3 space-y-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2.5 text-xs font-semibold text-[var(--sem-warn)]"
          >
            <div className="flex items-start gap-2">
              <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>
                أجرة التوصيل مقبوضة مسبقا في الاستقبال ({fmt(savedCounterFeeD.gt(0) ? savedCounterFeeD.toFixed(2) : String(feeNum))} د.ع) — لا تطلب الأجرة من الزبون عند التسليم
              </span>
            </div>
            {needsHeldDiffAbsorption && (
              <label className="flex cursor-pointer items-start gap-2 border-t border-[var(--sem-warn)]/30 pt-2 text-xs font-bold text-foreground">
                <input
                  type="checkbox"
                  checked={absorbHeldDiff}
                  onChange={(e) => setAbsorbHeldDiff(e.target.checked)}
                  className="mt-0.5 size-4 accent-primary"
                />
                <span>
                  تحمل المكتبة فرق الأجرة ({fmt(counterHeldDiffD.toFixed(2))} د.ع) فوق الأمانة المقبوضة والمتابعة
                </span>
              </label>
            )}
          </div>
        )}
        {feeCollection === "SHOP" && (
          <div
            role="status"
            className="mb-3 flex items-start gap-2 rounded-md border border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] p-2.5 text-xs font-semibold text-[var(--sem-pos)]"
          >
            <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span>
              الطلب مشمول بعرض التوصيل المجاني — التوصيل 0 د.ع على الزبون، وأجرة المندوب على المكتبة
            </span>
          </div>
        )}
        <div className="mb-3 grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="dispatch-gov" className="mb-1.5 block text-sm font-bold">المحافظة</label>
            <AppSelect
              id="dispatch-gov"
              value={governorate}
              onValueChange={(value) => {
                setGovernorate(value);
                if (value && !fixedOnlineFee && moneyInput(fee).lte(0)) {
                  const quote = deliveryFeeFor(value);
                  if (quote > 0) setFee(D(quote).toFixed(2));
                }
              }}
              aria-label="المحافظة"
              className="h-11"
            >
              <option value="">اختر المحافظة (اختياري)</option>
              {GOVERNORATES.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </AppSelect>
          </div>
          <div>
            <label htmlFor="dispatch-address" className="mb-1.5 block text-sm font-bold">عنوان التوصيل</label>
            <Input id="dispatch-address" aria-label="عنوان التوصيل" value={deliveryAddress} onChange={(e) => setDeliveryAddress(e.target.value)} placeholder="المدينة - الحي - أقرب نقطة دالة…" className="h-11" />
          </div>
        </div>
        <div className="mb-3">
          <label htmlFor="dispatch-notes" className="mb-1.5 block text-sm font-bold">ملاحظات التوصيل</label>
          <Input id="dispatch-notes" aria-label="ملاحظات التوصيل" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="أي تعليمات للمندوب أو وقت التسليم المفضل…" className="h-11" />
        </div>
        <div className="mb-4 space-y-1 rounded-md border bg-muted/30 p-3 text-sm">
          <div className="flex justify-between"><span className="text-muted-foreground">سعر البيع</span><span dir="ltr" className="tabular-nums">{fmt(order.salePrice)} د.ع</span></div>
          {D(order.deposit).isPositive() && <div className="flex justify-between"><span className="text-muted-foreground">العربون المقبوض</span><span dir="ltr" className="tabular-nums text-[var(--sem-pos)]">−{fmt(order.deposit ?? "0")} د.ع</span></div>}
          <div className="flex justify-between border-t pt-1"><span className="text-muted-foreground">مبلغ التحصيل (COD)</span><span dir="ltr" className="tabular-nums">{fmt(String(cod))} د.ع</span></div>
          {/* Slice B (٢٩/٨/٢٦): «إجمالي ما يدفعه الزبون للمندوب» = COD (+ الأجرة إن كان المندوب يقبضها).
             بلاغ المالك: «يجب أن يعلم الزبون بالمبلغ الكلي النهائي شاملاً التوصيل». يُقرأ للزبون قبل الإرسال. */}
          {feeNum.isPositive() && (
            <div className="flex justify-between text-xs"><span className="text-muted-foreground">أجرة التوصيل — {feeCollectionLabel}</span><span dir="ltr" className="tabular-nums">{fmt(String(feeNum))} د.ع</span></div>
          )}
          <div className="flex justify-between border-t border-[var(--sem-info)] pt-2 mt-1 text-base font-black text-[var(--sem-info)]">
            <span>يدفعه العميل للمندوب</span>
            <span dir="ltr" className="tabular-nums">{fmt(String(customerPaysCourier))} د.ع</span>
          </div>
        </div>
        {(requiresDriver || (selectedParty?.partyType === "COMPANY" && driverChoices.length > 0)) && (
          <div className="mb-3">
            <label className="mb-1.5 block text-sm font-bold">{requiresDriver ? "المندوب الموظف المحدد" : "السائق داخل الشركة"}</label>
            <AppSelect
              value={assignedUserId}
              onValueChange={setAssignedUserId}
              aria-label={requiresDriver ? "المندوب الموظف المحدد" : "السائق داخل الشركة"}
              className="h-11"
            >
              <option value="">{requiresDriver ? "اختر موظفاً نشطاً من الفرع صراحة" : "طابور الشركة — يطالب به أول سائق"}</option>
              {driverChoices.map((driver) => (
                <option key={driver.userId} value={driver.userId}>{driver.name}</option>
              ))}
            </AppSelect>
            {requiresDriver && driverChoices.length === 0 && <p className="text-xs text-destructive">لا يوجد حساب مندوب نشط مؤهل في فرع الطلب؛ راجع ربط جهة التوصيل قبل الإسناد.</p>}
          </div>
        )}
        {selectedParty?.partyType === "COMPANY" && (
          <div className="mb-3">
            <label htmlFor="dispatch-tracking-ref" className="mb-1.5 block text-sm font-bold">
              رقم تتبّع / بوليصة الشركة
              <span className="mr-1.5 text-destructive">*</span>
            </label>
            <Input
              id="dispatch-tracking-ref"
              aria-label="رقم تتبع أو بوليصة الشركة"
              value={externalTrackingRef}
              onChange={(e) => setExternalTrackingRef(e.target.value)}
              placeholder="امسح باركود بوليصة الشركة أو أدخل الرقم…"
              maxLength={100}
              className="h-9 text-sm font-mono"
              dir="ltr"
            />
          </div>
        )}
        {selectedParty?.hasPortalAccess === false && (
          <p className="mb-3 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2 text-xs font-medium text-[var(--sem-warn)]">
            هذه الجهة بلا حساب بوابة؛ سيُسجَّل الإسناد إدارياً لكنها لن ترى الطلب في «توصيلاتي» حتى تربط حساباً بها.
          </p>
        )}
        {creditChoiceRequired && <div className="mb-3"><CreditCollectionChoice creditAmount={remaining.toFixed(2)} fee={fee} feeCollection={feeCollection} value={collectCreditOnDelivery} onChange={setCollectCreditOnDelivery} disabled={pending} /></div>}
        <div className="mb-3 flex justify-end">
          <WhatsAppStageActionsMenu
            data={{
              orderNumber: order.orderNumber,
              title: order.title,
              customerName: recipientName || order.customerName,
              customerPhone: recipientPhone || order.deliveryPhone || order.customerPhone,
              deliveryAddress: deliveryAddress || order.deliveryAddress,
              courierName: selectedParty?.name,
              codAmount: cod.toFixed(2),
              deliveryFee: feeNum.toFixed(2),
              feeCollection: feeCollection,
            }}
            size="sm"
            label="معاينة رسائل واتساب للطلب"
          />
        </div>
        <p className="mb-4 flex items-start gap-1.5 text-xs text-destructive">
          <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>ستُسنَد مطالبة بضاعة بقيمة {fmt(String(cod))} د.ع إلى «{selectedParty?.name ?? "المندوب"}». لا يُثبت الإسناد قبض المبلغ من العميل.</span>
        </p>
        <div className="flex gap-2.5">
          <Button variant="outline" className="flex-1" onClick={onClose} disabled={pending}>إلغاء</Button>
          <AnimatedDeliveryButton
            variant="destructive"
            className="flex-1"
            onClick={submit}
            disabled={pending || !partyId || (feeCollection === "SHOP" && feeNum.lte(0)) || (needsHeldDiffAbsorption && !absorbHeldDiff) || (creditChoiceRequired && collectCreditOnDelivery == null) || (requiresDriver && !assignedUserId) || invalidDriver || (selectedParty?.partyType === "COMPANY" && !externalTrackingRef.trim())}
            isDispatching={pending}
            label="تأكيد التسليم للمندوب"
          />
        </div>
      </div>
    </div>
  );
}
