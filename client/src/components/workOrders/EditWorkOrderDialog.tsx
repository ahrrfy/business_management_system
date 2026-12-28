// حوار تعديل تفاصيل أمر الشغل — مستخرج من WorkOrders.tsx لخفض حجم الصفحة.
import React, { useEffect, useRef, useState } from "react";
import { Truck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { MoneyInput } from "@/components/form/MoneyInput";
import CustomerPicker from "@/components/CustomerPicker";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { trpc } from "@/lib/trpc";
import { notify } from "@/lib/notify";
import { D, fmtAr, round2 } from "@/lib/money";
import type { RefundRail } from "@shared/refundRail";
import { canCancelWorkOrder } from "@/lib/workOrderRefundPolicy";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import { newClientRequestId } from "@/lib/countQueue";
import { editorDate } from "@/lib/editorDate";
import { confirm } from "@/lib/confirm";
import { ACTION_LABELS } from "@shared/actionLabels";
import { WORK_ORDER_CHANNELS, receptionChannelOptions } from "@shared/receptionChannel";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/** ثابت تنسيق حقل الإدخال — مُكرَّر من WorkOrders.tsx بدل التصدير لتجنّب الارتباط الدوريّ. */
const dlgInput = "h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

/** خيارات الأولوية — نسخة خفيفة للتعديل فقط (الأصل في WorkOrders.tsx يحمل `cls` و`rank` أيضاً). */
const PRIORITIES: Record<string, { label: string }> = {
  LOW: { label: "منخفضة" },
  NORMAL: { label: "عادية" },
  URGENT: { label: "عاجلة" },
};

// ─────────────── تعديل تفاصيل الطلب (مديرٌ فأعلى — يقفل بعد DELIVERED/CANCELLED) ───────────────
const CUSTOMIZATION_QUICK_CHIPS = [
  "[المقاس] ",
  "[الخامة] ",
  "[اللون] ",
  "[ملاحظة طباعة] ",
] as const;

type EditForm = {
  title: string;
  customizationText: string;
  salePrice: string;
  laborCost: string;
  quantity: string;
  baseVariantId: number | null;
  baseVariantLabel: string;
  dueDate: string;
  priority: "LOW" | "NORMAL" | "URGENT";
  customerId: number | null;
  contactName: string;
  contactPhone: string;
  receptionChannel: "WALK_IN" | "WHATSAPP" | "INSTAGRAM" | "TIKTOK" | "PHONE" | "OTHER";
  channelHandle: string;
};

export function EditWorkOrderDialog({
  workOrderId,
  onClose,
  onSaved,
  onSwitchToDelivery,
}: {
  workOrderId: number | null;
  onClose: () => void;
  onSaved: () => void;
  onSwitchToDelivery?: () => void;
}) {
  const detail = trpc.workOrders.get.useQuery({ workOrderId: workOrderId ?? 0 }, { enabled: workOrderId != null });
  const preflight = trpc.workOrders.controlPreflight.useQuery(
    { workOrderId: workOrderId ?? 0 },
    { enabled: workOrderId != null },
  );
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const [form, setForm] = useState<EditForm | null>(null);
  const [reason, setReason] = useState("");
  const [baseSearch, setBaseSearch] = useState("");
  const [refundExcessEnabled, setRefundExcessEnabled] = useState(false);
  const [excessRail, setExcessRail] = useState<RefundRail>("DRAWER");
  const [excessShiftId, setExcessShiftId] = useState<number | null>(null);
  const [excessReference, setExcessReference] = useState("");
  const [returnBaseInput, setReturnBaseInput] = useState("");
  const [wasteBaseInput, setWasteBaseInput] = useState("0");
  const searchBranchId = detail.data?.branchId;
  const baseSearchQuery = trpc.workOrders.searchMaterials.useQuery(
    { query: baseSearch.trim(), branchId: searchBranchId ?? -1 },
    { enabled: workOrderId != null && searchBranchId != null && searchBranchId > 0 && baseSearch.trim().length >= 2 },
  );
  const [baseline, setBaseline] = useState<typeof detail.data>(undefined);
  const [baselineDirect, setBaselineDirect] = useState(false);
  const [reloadGeneration, setReloadGeneration] = useState<number | null>(null);
  const requestKeyRef = useRef<{ fingerprint: string; key: string } | null>(null);
  // Both reads are independent cache entries: never borrow routing from another order/revision.
  const coherentSnapshot = detail.data && preflight.data && !detail.error && !preflight.error &&
    detail.data.id === workOrderId && preflight.data.workOrderId === workOrderId &&
    detail.data.version === preflight.data.version
      ? { detail: detail.data, direct: preflight.data.controlRequired.commercial === false }
      : null;
  const generationRef = useRef({ id: workOrderId, value: 0 });
  if (generationRef.current.id !== workOrderId) {
    generationRef.current = { id: workOrderId, value: generationRef.current.value + 1 };
  }
  const latestSnapshotRef = useRef({ generation: generationRef.current.value, snapshot: coherentSnapshot });
  latestSnapshotRef.current = { generation: generationRef.current.value, snapshot: coherentSnapshot };
  const baselineGenerationRef = useRef<number | null>(null);
  const recoveryGenerationRef = useRef<number | null>(null);
  const hasDirectAuthority = canLifecycleOperation(me.data, "workOrders.update", canCancelWorkOrder(me.data?.role, me.data?.permissionsOverride ?? null));
  const canRequestControl = canLifecycleOperation(me.data, "workOrders.requestControl", true);

  // يعبّئ النموذج من بيانات الخادم عند فتح طلبٍ جديد — لا يُعيد الكتابة فوق تعديلات المستخدم
  // الجارية إن أُعيد جلب نفس الطلب (invalidate) أثناء الفتح.
  function hydrate(snapshot: NonNullable<typeof coherentSnapshot>) {
    const d = snapshot.detail;
    baselineGenerationRef.current = generationRef.current.value;
    setBaseline(d);
    setBaselineDirect(snapshot.direct);
    setReloadGeneration(null);
    setReason("");
    setBaseSearch("");
    setRefundExcessEnabled(false);
    setExcessRail((preflight.data?.preferredDepositRefundRail as RefundRail | undefined) ?? "DRAWER");
    setExcessShiftId(null);
    setExcessReference("");
    setReturnBaseInput("");
    setWasteBaseInput("0");
    requestKeyRef.current = null;
    const baseMat = (d?.materials ?? []).find((m) => (m as { isBaseMaterial?: boolean }).isBaseMaterial);
    setForm(
      d
        ? {
            title: d.title,
            customizationText: d.customizationText ?? "",
            salePrice: d.salePrice,
            laborCost: String((d as { laborCost?: string | null }).laborCost ?? "0"),
            quantity: String(d.quantity ?? 1),
            baseVariantId: (d as { baseVariantId?: number | null }).baseVariantId ?? null,
            baseVariantLabel: baseMat
              ? `${baseMat.productName ?? ""}${baseMat.variantName ? ` — ${baseMat.variantName}` : ""}`.trim()
              : (d as { baseVariantId?: number | null }).baseVariantId != null
                ? `صنف #${(d as { baseVariantId?: number | null }).baseVariantId}`
                : "",
            dueDate: editorDate(d.dueDate),
            priority: (d.priority as EditForm["priority"]) ?? "NORMAL",
            customerId: d.customerId ?? null,
            contactName: d.contactName ?? "",
            contactPhone: d.contactPhone ?? "",
            receptionChannel: d.receptionChannel ?? "WALK_IN",
            channelHandle: d.channelHandle ?? "",
          }
        : null,
    );
  }
  useEffect(() => {
    if (workOrderId == null) { setBaseline(undefined); setForm(null); setReloadGeneration(null); return; }
    if (coherentSnapshot && (baselineGenerationRef.current !== generationRef.current.value || reloadGeneration === generationRef.current.value)) {
      hydrate(coherentSnapshot);
    }
  }, [workOrderId, detail.data, detail.error, preflight.data, preflight.error, reloadGeneration]); // eslint-disable-line react-hooks/exhaustive-deps

  function refreshSnapshot() {
    // Refresh only the missing/older side. One automatic attempt per opening/entity;
    // persistent failures stay visible and may be retried explicitly, never in a loop.
    const refreshDetail = !detail.data || detail.data.id !== workOrderId || !!detail.error ||
      (!!preflight.data && preflight.data.workOrderId === workOrderId && preflight.data.version > detail.data.version);
    const refreshPreflight = !preflight.data || preflight.data.workOrderId !== workOrderId || !!preflight.error ||
      (!!detail.data && detail.data.id === workOrderId && detail.data.version > preflight.data.version);
    if (refreshDetail && !detail.isFetching) void detail.refetch();
    if (refreshPreflight && !preflight.isFetching) void preflight.refetch();
  }
  useEffect(() => {
    if (workOrderId == null || coherentSnapshot || detail.isLoading || preflight.isLoading || detail.isFetching || preflight.isFetching) return;
    if (recoveryGenerationRef.current === generationRef.current.value) return;
    recoveryGenerationRef.current = generationRef.current.value;
    refreshSnapshot();
  }, [workOrderId, detail.data, detail.error, detail.isLoading, detail.isFetching, preflight.data, preflight.error, preflight.isLoading, preflight.isFetching]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!preflight.data) return;
    const depositD = D(baseline?.deposit ?? detail.data?.deposit ?? 0);
    const nextPriceD = D(form?.salePrice || "0");
    const nextExcessD = form && nextPriceD.gt(0) && nextPriceD.lt(depositD) ? round2(depositD.minus(nextPriceD)) : D(0);
    const cashInsufficientForCardDeposit =
      D(preflight.data.cardDepositNet ?? "0").gt(0) &&
      (D(preflight.data.cashDepositNet ?? "0").lte(0) ||
        (nextExcessD.gt(0) && D(preflight.data.cashDepositNet ?? "0").lt(nextExcessD)));
    if (cashInsufficientForCardDeposit && (excessRail === "DRAWER" || excessRail === "TREASURY")) {
      setExcessRail("CARD");
    }
  }, [preflight.data, baseline?.deposit, detail.data?.deposit, form?.salePrice, excessRail]);

  const update = trpc.workOrders.update.useMutation({
    onSuccess: () => {
      notify.ok("حُفظ التعديل");
      if (workOrderId != null) void utils.workOrders.eventTimeline.invalidate({ workOrderId });
      onSaved();
    },
    onError: (e) => notify.err(e),
  });
  const requestControl = trpc.workOrders.requestControl.useMutation({
    onSuccess: (result) => {
      notify.ok(result.status === "APPROVED"
        ? "تم اعتماد التعديل وتطبيقه فوراً."
        : result.replayed
          ? "أُعيد تحميل طلب التعديل السابق — ما زال بانتظار مراجع مستقل."
          : "أُرسل طلب التعديل بلا تغيير فوري؛ ينتظر اعتماد مدير مستقل.");
      requestKeyRef.current = null;
      if (workOrderId != null) void utils.workOrders.eventTimeline.invalidate({ workOrderId });
      onSaved();
    },
    onError: (e) => notify.err(e),
  });

  if (workOrderId == null) return null;
  const d = baseline?.id === workOrderId && baselineGenerationRef.current === generationRef.current.value ? baseline : undefined;
  const snapshotPending = !coherentSnapshot;
  const stale = !!d && (
    snapshotPending ||
    (!!detail.data && detail.data.version !== d.version) ||
    (!!preflight.data && preflight.data.version !== d.version)
  );
  const invoiced = !!d && (d as { invoiceId?: number | null }).invoiceId != null;
  const locked = !!d && (d.status === "DELIVERED" || d.status === "CANCELLED" || invoiced);
  const deposit = D(d?.deposit ?? 0);
  const laborCostRedacted = !!d && (d as { laborCost?: string | null }).laborCost == null;
  const baselineLaborCost = laborCostRedacted
    ? null
    : round2(D((d as { laborCost?: string | null } | undefined)?.laborCost ?? 0)).toFixed(2);
  const canEditLaborCost =
    !laborCostRedacted &&
    (me.data?.role === "admin" || me.data?.role === "manager" || Boolean((me.data as { isOwner?: boolean } | null)?.isOwner));
  const isConsumed = d?.status === "IN_PROGRESS" || d?.status === "READY";
  const prevBaseVariantId = (d as { baseVariantId?: number | null } | undefined)?.baseVariantId ?? null;
  const prevQty = Number(d?.quantity ?? 1);
  const nextQtyNum = Number(form?.quantity ?? prevQty);
  const priceBelowDeposit = !!form && D(form.salePrice || "0").gt(0) && D(form.salePrice || "0").lt(deposit);
  const excessAmountD = priceBelowDeposit && form ? round2(deposit.minus(D(form.salePrice))) : D(0);
  const consumedBaseReducedOrSwapped =
    Boolean(isConsumed && prevBaseVariantId != null && form) &&
    (form!.baseVariantId !== prevBaseVariantId || nextQtyNum < prevQty);
  const openShifts = preflight.data?.openReceptionShifts ?? [];
  const canDirect =
    hasDirectAuthority &&
    baselineDirect;

  function submit() {
    if (!canDirect && !canRequestControl) { notify.err("تتطلب حالة الأمر تفويض طلب التعديل واعتماده من مراجع مستقل."); return; }
    if (!form || !d || locked) return;
    const title = form.title.trim();
    if (!title) { notify.err("عنوان الطلب مطلوب"); return; }
    const priceD = D(form.salePrice);
    if (priceD.lte(0)) { notify.err("السعر يجب أن يكون أكبر من صفر"); return; }
    if (priceD.lt(deposit) && !refundExcessEnabled) {
      notify.err(`السعر أقلّ من العربون المقبوض (${fmtAr(deposit.toFixed(2))} د.ع) — فعّل خيار «رد فرق العربون فوراً»`);
      return;
    }
    if (priceD.lt(deposit) && refundExcessEnabled) {
      if (excessRail === "DRAWER" && excessShiftId == null && openShifts.length !== 1) {
        notify.err("اختر وردية الاستقبال لرد فرق العربون نقداً");
        return;
      }
      if (excessRail === "CARD" && excessReference.trim().length < 3) {
        notify.err("أدخل مرجع البطاقة لرد فرق العربون إلكترونياً");
        return;
      }
    }
    const qtyInt = Number(form.quantity);
    if (!Number.isInteger(qtyInt) || qtyInt <= 0) {
      notify.err("الكمية يجب أن تكون عدداً صحيحاً موجباً (1 فأكثر)");
      return;
    }
    const normalizedReason = reason.trim();
    if (normalizedReason.length < 3) { notify.err("سبب التعديل مطلوب من 3 محارف على الأقل"); return; }
    const payload = {
      title,
      customizationText: form.customizationText.trim() || null,
      salePrice: round2(priceD).toFixed(2),
      ...(canEditLaborCost && round2(D(form.laborCost || "0")).toFixed(2) !== baselineLaborCost
        ? { laborCost: round2(D(form.laborCost || "0")).toFixed(2) }
        : {}),
      ...(qtyInt !== prevQty ? { quantity: qtyInt } : {}),
      ...(form.baseVariantId !== prevBaseVariantId ? { baseVariantId: form.baseVariantId, baseProductUnitId: null } : {}),
      ...(consumedBaseReducedOrSwapped && returnBaseInput.trim() !== ""
        ? {
            oldBaseDisposition: {
              returnBase: Number(returnBaseInput || 0),
              wasteBase: Number(wasteBaseInput || 0),
            },
          }
        : {}),
      ...(priceD.lt(deposit) && refundExcessEnabled
        ? {
            refundExcessDeposit: {
              refundRail: excessRail,
              refundShiftId:
                excessRail === "DRAWER"
                  ? (excessShiftId ?? (openShifts.length === 1 ? openShifts[0]!.id : null))
                  : null,
              refundReference: excessRail === "CARD" ? excessReference.trim() : null,
            },
          }
        : {}),
      dueDate: form.dueDate || null,
      priority: form.priority,
      customerId: form.customerId,
      contactName: form.contactName.trim() || null,
      contactPhone: form.contactPhone.trim() || null,
      receptionChannel: form.receptionChannel,
      channelHandle: form.channelHandle.trim() || null,
    };
    if (canDirect) {
      update.mutate({ workOrderId: workOrderId!, expectedVersion: Number(d?.version), reason: normalizedReason, ...payload });
      return;
    }
    const fingerprint = JSON.stringify({ workOrderId, version: d?.version, normalizedReason, payload });
    const existing = requestKeyRef.current;
    const requestKey = existing?.fingerprint === fingerprint ? existing.key : newClientRequestId();
    requestKeyRef.current = { fingerprint, key: requestKey };
    requestControl.mutate({
      requestType: "COMMERCIAL_EDIT",
      requestKey,
      workOrderId: workOrderId!,
      baseVersion: Number(d?.version),
      reason: normalizedReason,
      payload,
    });
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>تعديل طلب الخدمة{d ? ` — ${d.orderNumber}` : ""}</DialogTitle>
          <DialogDescription>
            {!d
              ? "ننتظر تطابق بيانات الأمر مع حالة التعديل قبل فتح النموذج."
              : locked
              ? invoiced
                ? "صدرت فاتورة لهذا الطلب — يعالج التعديل بتصحيح او مرتجع الفاتورة."
                : "هذا الطلب مسلم او ملغى — لا يمكن تعديله بعد الان."
              : canDirect
                ? "يسري التعديل فوراً على البيانات والكمية والصنف الأساس لأن الأمر لم يبدأ ولم يُقبض عليه شيء."
                : "سيُرسل التعديل التجاري الكامل إلى الاعتماد الرقابي مع معالجة المخزون وفرق العربون ذرياً."}
          </DialogDescription>
        </DialogHeader>
        {stale && <div role="alert" className="rounded-md border p-3 text-sm">
          تغيّر هذا الأمر لدى مستخدم آخر. مدخلاتك محفوظة ومرتبطة بالنسخة الأصلية؛ راجع الأحدث قبل الحفظ.
          <button type="button" className="wob-btn wob-btn-ghost" disabled={update.isPending || requestControl.isPending} onClick={async () => {
            const generation = generationRef.current.value;
            if (await confirm({ title: "تحميل النسخة الأحدث", description: "ستُلغى تعديلاتك الحالية ويُحمّل الأمر الأحدث كاملاً.", confirmText: "تحميل الأحدث" })) {
              // Confirmation may outlive a refetch or navigation: use the current pair only.
              if (latestSnapshotRef.current.generation !== generation) return;
              if (latestSnapshotRef.current.snapshot) hydrate(latestSnapshotRef.current.snapshot);
              else setReloadGeneration(generation);
            }
          }}>تحميل الأحدث وإلغاء تعديلاتي</button>
        </div>}
        {snapshotPending && <div role="status" className="rounded-md border p-3 text-sm">
          {detail.error || preflight.error
            ? "تعذّر تحميل حالة التعديل. مدخلاتك محفوظة؛ أعد المحاولة للحصول على نسخة متطابقة."
            : "ننتظر تطابق بيانات الأمر وحالة التعديل؛ مدخلاتك محفوظة حتى اكتمال القراءة."}
          <button type="button" className="wob-btn wob-btn-ghost" disabled={detail.isFetching || preflight.isFetching} onClick={refreshSnapshot}>إعادة المحاولة</button>
        </div>}
        {!d || !form ? (
          <div className="py-8 text-center text-sm text-muted-foreground">{ACTION_LABELS.loading}</div>
        ) : locked ? (
          <DialogFooter><button className="wob-btn wob-btn-ghost" onClick={onClose}>إغلاق</button></DialogFooter>
        ) : (
          <>
            <div className="grid gap-3 py-1 max-h-[65vh] overflow-y-auto pe-1">
              <div className="space-y-1">
                <Label htmlFor="wo-edit-title">عنوان الطلب</Label>
                <input id="wo-edit-title" className={dlgInput} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
              </div>
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="wo-edit-customization">التخصيص/الملاحظات</Label>
                  <div className="flex flex-wrap gap-1">
                    {CUSTOMIZATION_QUICK_CHIPS.map((chip) => (
                      <button
                        key={chip}
                        type="button"
                        onClick={() =>
                          setForm({
                            ...form,
                            customizationText: form.customizationText
                              ? `${form.customizationText}\n${chip}`
                              : chip,
                          })
                        }
                        className="rounded-full border bg-muted/40 px-2 py-0.5 text-xs hover:bg-muted"
                      >
                        + {chip.replace(/[[\]]/g, "").trim()}
                      </button>
                    ))}
                  </div>
                </div>
                <Textarea id="wo-edit-customization" value={form.customizationText} onChange={(e) => setForm({ ...form, customizationText: e.target.value })} rows={3} />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="wo-edit-qty">الكمية</Label>
                  <Input
                    id="wo-edit-qty"
                    type="number"
                    min={1}
                    step={1}
                    className={dlgInput}
                    value={form.quantity}
                    onChange={(e) => setForm({ ...form, quantity: e.target.value })}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="wo-edit-base-search">الصنف الأساس</Label>
                  <div className="flex gap-1">
                    <Input
                      id="wo-edit-base-search"
                      className={dlgInput}
                      value={baseSearch}
                      onChange={(e) => setBaseSearch(e.target.value)}
                      placeholder={form.baseVariantLabel || "ابحث لتغيير الصنف الأساس..."}
                    />
                    {form.baseVariantId != null && (
                      <button
                        type="button"
                        className="wob-btn wob-btn-ghost shrink-0 text-xs"
                        onClick={() => setForm({ ...form, baseVariantId: null, baseVariantLabel: "" })}
                      >
                        خدمة
                      </button>
                    )}
                  </div>
                  {baseSearch.trim().length >= 2 && (baseSearchQuery.data?.length ?? 0) > 0 && (
                    <div className="max-h-28 overflow-y-auto rounded-md border bg-popover p-1 text-xs">
                      {baseSearchQuery.data!.slice(0, 6).map((item) => (
                        <button
                          key={item.variantId}
                          type="button"
                          onClick={() => {
                            setForm({
                              ...form,
                              baseVariantId: Number(item.variantId),
                              baseVariantLabel: `${item.productName}${item.variantName ? ` — ${item.variantName}` : ""}`,
                            });
                            setBaseSearch("");
                          }}
                          className="block w-full rounded px-2 py-1 text-start hover:bg-muted"
                        >
                          {item.productName} {item.variantName ? `— ${item.variantName}` : ""}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
              {consumedBaseReducedOrSwapped && (
                <div className="grid grid-cols-2 gap-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2.5 text-xs">
                  <div className="col-span-2 font-semibold text-[var(--sem-warn)]">
                    مصير الصنف الأساس المستهلك سابقاً (اختياري — الافتراضي 100% عائد للمخزون سليم)
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="wo-edit-return-base">سليم عائد للمخزون</Label>
                    <Input id="wo-edit-return-base" type="number" min={0} step="any" value={returnBaseInput} onChange={(e) => setReturnBaseInput(e.target.value)} placeholder="الكمية السليمة" />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="wo-edit-waste-base">تالف / هدر</Label>
                    <Input id="wo-edit-waste-base" type="number" min={0} step="any" value={wasteBaseInput} onChange={(e) => setWasteBaseInput(e.target.value)} placeholder="0" />
                  </div>
                </div>
              )}
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="wo-edit-sale-price">سعر البيع</Label>
                  <MoneyInput id="wo-edit-sale-price" ariaLabel="سعر البيع" value={form.salePrice} onChange={(v) => setForm({ ...form, salePrice: v })} className={dlgInput} />
                  {deposit.gt(0) && <p className="text-xs text-muted-foreground">العربون المقبوض: {fmtAr(deposit.toFixed(2))} د.ع</p>}
                </div>
                {canEditLaborCost ? (
                  <div className="space-y-1">
                    <Label htmlFor="wo-edit-labor-cost">تكلفة العمالة (إداري)</Label>
                    <MoneyInput id="wo-edit-labor-cost" ariaLabel="تكلفة العمالة" value={form.laborCost} onChange={(v) => setForm({ ...form, laborCost: v })} className={dlgInput} />
                  </div>
                ) : (
                  <div className="space-y-1">
                    <Label htmlFor="wo-edit-due-date">موعد الاستحقاق</Label>
                    <Input id="wo-edit-due-date" type="date" className={dlgInput} value={form.dueDate} onChange={(e) => setForm({ ...form, dueDate: e.target.value })} />
                  </div>
                )}
              </div>
              {canEditLaborCost && (
                <div className="space-y-1">
                  <Label htmlFor="wo-edit-due-date-admin">موعد الاستحقاق</Label>
                  <Input id="wo-edit-due-date-admin" type="date" className={dlgInput} value={form.dueDate} onChange={(e) => setForm({ ...form, dueDate: e.target.value })} />
                </div>
              )}
              {priceBelowDeposit && (
                <div className="space-y-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3 text-xs">
                  <label className="flex items-center gap-2 font-bold text-[var(--sem-warn)]">
                    <input
                      type="checkbox"
                      checked={refundExcessEnabled}
                      onChange={(e) => setRefundExcessEnabled(e.target.checked)}
                    />
                    رد فرق العربون فوراً ({fmtAr(excessAmountD.toFixed(2))} د.ع) مع تخفيض السعر
                  </label>
                  {refundExcessEnabled && (() => {
                    const cardOnlyDeposit =
                      preflight.data != null &&
                      D(preflight.data.cashDepositNet ?? "0").lt(excessAmountD) &&
                      D(preflight.data.cardDepositNet ?? "0").gt(0);
                    return (
                      <div className="grid grid-cols-2 gap-2">
                        <AppSelect aria-label="قناة رد فرق العربون" value={excessRail} onValueChange={(v) => setExcessRail(v as RefundRail)}>
                          <option value="DRAWER" disabled={cardOnlyDeposit}>
                            درج الاستقبال{cardOnlyDeposit ? " (غير متاح — العربون بالبطاقة)" : ""}
                          </option>
                          <option value="TREASURY" disabled={cardOnlyDeposit}>
                            الخزينة الإدارية{cardOnlyDeposit ? " (غير متاح — العربون بالبطاقة)" : ""}
                          </option>
                          <option value="CARD">بطاقة إلكترونية</option>
                        </AppSelect>
                        {excessRail === "DRAWER" && openShifts.length > 1 && (
                          <AppSelect aria-label="وردية رد فرق العربون" value={excessShiftId != null ? String(excessShiftId) : ""} onValueChange={(v) => setExcessShiftId(v ? Number(v) : null)}>
                            <option value="">اختر الوردية...</option>
                            {openShifts.map((sh) => (
                              <option key={sh.id} value={String(sh.id)}>{sh.userName} (#{sh.id})</option>
                            ))}
                          </AppSelect>
                        )}
                        {excessRail === "CARD" && (
                          <Input aria-label="مرجع البطاقة لرد فرق العربون" value={excessReference} onChange={(e) => setExcessReference(e.target.value)} placeholder="مرجع البطاقة" />
                        )}
                      </div>
                    );
                  })()}
                </div>
              )}
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="wo-edit-priority">الأولوية</Label>
                  <AppSelect id="wo-edit-priority" value={form.priority} onValueChange={(value) => setForm({ ...form, priority: value as EditForm["priority"] })}>
                    {Object.entries(PRIORITIES).map(([k, p]) => <option key={k} value={k}>{p.label}</option>)}
                  </AppSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="wo-edit-channel">قناة الاستلام</Label>
                  <AppSelect id="wo-edit-channel" value={form.receptionChannel} onValueChange={(value) => setForm({ ...form, receptionChannel: value as EditForm["receptionChannel"] })}>
                    {receptionChannelOptions(WORK_ORDER_CHANNELS).map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                  </AppSelect>
                </div>
              </div>
              {form.receptionChannel !== "WALK_IN" && (
                <div className="space-y-1">
                  <Label htmlFor="wo-edit-channel-handle">معرّف القناة (رقم/حساب)</Label>
                  <input id="wo-edit-channel-handle" className={dlgInput} value={form.channelHandle} onChange={(e) => setForm({ ...form, channelHandle: e.target.value })} />
                </div>
              )}
              <CustomerPicker customerId={form.customerId} onCustomerChange={(id) => setForm({ ...form, customerId: id })} />
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="wo-edit-contact-name">اسم مرجعي (زبون عابر بلا سجلّ)</Label>
                  <input id="wo-edit-contact-name" className={dlgInput} value={form.contactName} onChange={(e) => setForm({ ...form, contactName: e.target.value })} />
                </div>
                <div className="space-y-1">
                  <Label>هاتف مرجعي</Label>
                  <IntlPhoneInput value={form.contactPhone} onChange={(v) => setForm({ ...form, contactPhone: v })} />
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="wo-edit-reason">سبب التعديل</Label>
                <Textarea id="wo-edit-reason" value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} rows={2} placeholder="ما الذي تغيّر ولماذا؟" />
              </div>
            </div>
            <DialogFooter>
              {onSwitchToDelivery && !d.consignmentId && (
                <Button
                  type="button"
                  variant="outline"
                  className="me-auto gap-1.5"
                  disabled={update.isPending || requestControl.isPending}
                  onClick={() => {
                    onClose();
                    onSwitchToDelivery();
                  }}
                >
                  <Truck aria-hidden className="size-3.5" />
                  {d.hasDelivery ? "تعديل التوصيل والدفع" : "تحويل إلى توصيل"}
                </Button>
              )}
              <button className="wob-btn wob-btn-ghost" onClick={onClose} disabled={update.isPending || requestControl.isPending}>إلغاء</button>
              <button className="wob-btn wob-btn-primary" disabled={update.isPending || requestControl.isPending || reason.trim().length < 3} onClick={submit}>
                {update.isPending || requestControl.isPending ? ACTION_LABELS.saving : canDirect ? "حفظ التعديل" : "إرسال طلب التعديل"}
              </button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
