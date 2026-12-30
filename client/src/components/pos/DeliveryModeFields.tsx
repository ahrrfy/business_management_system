/**
 * حقول وضع «توصيل» في كاشير التجزئة (م١ PR-B): المحافظة · العنوان · الجهة · الأجرة · مَن يقبضها ·
 * المستلم — في نفس شاشة البيع. المنطق النقيّ (البناء/التحقّق/الاقتراح) في `deliveryMode.ts`.
 *
 *  - المحافظة من `shared/governorates` والتحصيل من `shared/deliveryFeeCollection` (⛔ لا قاموس محلّيّ).
 *  - اختيار المحافظة يقترح الجهة تلقائياً حين تصل `suggestedPartyId` من الخادم، ويقدّر الأجرة —
 *    «المستخدم يعدّل لا يبتدئ».
 *  - `disabledReason` (الأوفلاين) يُعطّل الحقول ويُعلن السبب: لا إسناد بلا حرّاس الخادم الحيّة.
 */
import { useEffect, useState } from "react";
import { KeyRound, Truck } from "lucide-react";
import { Link } from "wouter";
import { AppSelect } from "@/components/ui/AppSelect";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import {
  ManagerApprovalDialog,
  type ManagerApprovalInput,
} from "@/components/reception/ManagerApprovalDialog";
import { D } from "@/lib/money";
import { trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import { deliveryDriverOptions, requiresDeliveryDriver } from "@/components/delivery/driverOptions";
import {
  DELIVERY_FEE_COLLECTIONS,
  DELIVERY_FEE_COLLECTION_HINT_AR,
  DELIVERY_FEE_COLLECTION_LABEL_AR,
  canUserWaiveDeliveryFee,
  type DeliveryFeeCollection,
} from "@shared/deliveryFeeCollection";
import {
  DELIVERY_ISSUE_AR,
  applyGovernorateSelection,
  applyPartySelection,
  governorateOptions,
  validateDeliveryDraft,
  type DeliveryDraft,
  type DeliveryPartyOption,
} from "./deliveryMode";

export interface DeliveryModeFieldsProps {
  branchId: number;
  draft: DeliveryDraft;
  onChange: (next: DeliveryDraft) => void;
  /** الجهة المقترَحة لمحافظة المسوّدة (من `delivery.suggestPartyForZone`) — تُطبَّق عند اختيار المحافظة. */
  suggestedPartyId?: number | null;
  /** سببُ تعطيل الوضع (الأوفلاين): يُعرض ويُعطّل الحقول. */
  disabledReason?: string | null;
  /** اسم عرض التوصيل المجاني المؤهّل حالياً في السلة إن وُجد. */
  freeShippingPromoName?: string | null;
}

const LABEL = "mb-1 block text-2xs font-bold text-muted-foreground";

export function DeliveryModeFields({ branchId, draft, onChange, suggestedPartyId = null, disabledReason = null, freeShippingPromoName = null }: DeliveryModeFieldsProps) {
  const disabled = !!disabledReason;
  const meQ = trpc.auth?.me?.useQuery ? trpc.auth.me.useQuery(undefined, { staleTime: 60_000 }) : null;
  const verifyManagerM = trpc.sales?.verifyManager?.useMutation ? trpc.sales.verifyManager.useMutation() : null;
  const [managerPromptOpen, setManagerPromptOpen] = useState(false);
  const [managerPromptError, setManagerPromptError] = useState<string | null>(null);
  const canWaiveShipping =
    (meQ?.data ? canUserWaiveDeliveryFee(meQ.data) : true) ||
    draft.shopManagerOverrideApproved === true;
  const isPromoFreeShipping = Boolean(freeShippingPromoName);
  const partiesQ = trpc.delivery.listParties.useQuery({ activeOnly: true }, { staleTime: 60_000, enabled: !disabled });
  const quoteQ = trpc.delivery.previewDeliveryQuoteByGovernorate.useQuery(
    { governorate: draft.governorate },
    { enabled: !disabled && !!draft.governorate, staleTime: 60_000 },
  );

  useEffect(() => {
    if (quoteQ.data?.fee != null && !draft.feeManual && draft.partyId == null) {
      onChange({ ...draft, fee: String(quoteQ.data.fee) });
    }
  }, [quoteQ.data?.fee, draft.feeManual, draft.partyId]);

  const parties: DeliveryPartyOption[] = (partiesQ.data ?? []).map((p) => {
    const drivers = deliveryDriverOptions(p, branchId);
    return {
      id: Number(p.id),
      name: p.name,
      partyType: p.partyType,
      defaultFee: String(p.defaultFee ?? "0"),
      driverRequired: requiresDeliveryDriver(p),
      driverUserIds: drivers.map((driver) => driver.userId),
    };
  });
  const selectedParty = (partiesQ.data ?? []).find((party) => Number(party.id) === draft.partyId);
  const selectedDrivers = deliveryDriverOptions(selectedParty, branchId);

  // ترقية مسودات POS القديمة المحفوظة قبل إضافة partyType. من دونها قد تُستعاد شركةٌ
  // كأنها جهة غير معروفة، فيختفي حقل البوليصة حتى يعيد الموظف اختيار الشركة يدوياً.
  useEffect(() => {
    if (draft.partyId == null) return;
    const selected = parties.find((party) => party.id === draft.partyId);
    if (!selected) return;
    const assignedStillValid = draft.assignedUserId == null || (selected.driverUserIds ?? []).includes(draft.assignedUserId);
    if (draft.partyType === selected.partyType && draft.driverRequired === (selected.driverRequired === true) && assignedStillValid) return;
    onChange({
      ...applyPartySelection(draft, selected),
      partyName: draft.partyName || selected.name,
    });
  // parties تُشتق من partiesQ.data؛ حصر التبعيات بالقيم المستقرة يمنع إعادة كتابة المسودة كل render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [partiesQ.data, draft.partyId, draft.partyType, draft.driverRequired, draft.assignedUserId, branchId]);

  // PF-08: عند التوصيل على حساب المكتبة (SHOP) لا نثبّت fee="0"؛ نعتمد أجرة الجهة الافتراضية أو نتركها فارغة قبل اختيار الجهة.
  useEffect(() => {
    if (draft.feeCollection !== "SHOP" || D(draft.fee || 0).gt(0)) return;
    const partyDef = selectedParty?.defaultFee ? String(selectedParty.defaultFee) : "";
    if (partyDef && D(partyDef).gt(0)) {
      onChange({ ...draft, fee: partyDef, feeManual: false });
      return;
    }
    if (draft.partyId == null && quoteQ.data?.fee != null && D(String(quoteQ.data.fee)).gt(0)) {
      onChange({ ...draft, fee: String(quoteQ.data.fee), feeManual: false });
      return;
    }
    if (draft.fee.trim() !== "") {
      onChange({ ...draft, fee: "", feeManual: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.feeCollection, draft.fee, draft.partyId, selectedParty?.defaultFee, quoteQ.data?.fee]);

  const issues = disabled
    ? []
    : validateDeliveryDraft(draft).filter(
        (issue) => !(issue === "NO_PARTY" && draft.feeCollection === "COUNTER"),
      );

  return (
    <section className="space-y-2 rounded-lg border bg-card p-2" aria-label="بيانات التوصيل">
      <div className="flex items-center justify-between gap-2">
        <h2 className="inline-flex items-center gap-1.5 text-xs font-black">
          <Truck aria-hidden className="size-4" /> التوصيل — يُحصَّل عند التسليم
        </h2>
        <Link href="/delivery" className="text-2xs font-bold text-primary hover:underline">إدارة التوصيل</Link>
      </div>

      {draft.driverRequired && (
        <div>
          <label className={LABEL} htmlFor="pos-delivery-driver">المندوب الموظف</label>
          <AppSelect
            id="pos-delivery-driver"
            value={draft.assignedUserId != null ? String(draft.assignedUserId) : ""}
            onValueChange={(value) => onChange({ ...draft, assignedUserId: value ? Number(value) : null })}
            aria-label="المندوب الموظف"
            className="h-9 text-xs"
            disabled={disabled || selectedDrivers.length === 0}
          >
            <option value="">اختر المندوب الذي سيستلم الإرسالية</option>
            {selectedDrivers.map((driver) => <option key={driver.userId} value={String(driver.userId)}>{driver.name}</option>)}
          </AppSelect>
          {!partiesQ.isLoading && selectedDrivers.length === 0 && (
            <p className="mt-1 text-2xs font-bold text-[var(--sem-warn)]">لا يوجد مندوب نشط ومخوّل في هذا الفرع لهذه الجهة.</p>
          )}
        </div>
      )}

      {disabledReason && (
        <p role="status" className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2 py-1 text-2xs font-bold text-[var(--sem-warn)]">
          {disabledReason}
        </p>
      )}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div>
          <label className={LABEL} htmlFor="pos-delivery-governorate">المحافظة</label>
          <AppSelect
            id="pos-delivery-governorate"
            value={draft.governorate}
            onValueChange={(v) => onChange(applyGovernorateSelection(draft, v, { suggestedPartyId, parties }))}
            aria-label="المحافظة"
            className="h-9 text-xs"
            disabled={disabled}
          >
            <option value="">اختر المحافظة</option>
            {governorateOptions().map((g) => (
              <option key={g.value} value={g.value}>{g.label}</option>
            ))}
          </AppSelect>
        </div>
        <div>
          <label className={LABEL} htmlFor="pos-delivery-party">
            {draft.feeCollection === "COUNTER" ? "جهة التوصيل (اختياري قبل الإسناد)" : "جهة التوصيل"}
          </label>
          <AppSelect
            id="pos-delivery-party"
            value={draft.partyId != null ? String(draft.partyId) : ""}
            onValueChange={(v) => onChange(applyPartySelection(draft, parties.find((p) => String(p.id) === v) ?? null))}
            aria-label="جهة التوصيل"
            className="h-9 text-xs"
            disabled={disabled}
          >
            <option value="">
              {partiesQ.isLoading
                ? ACTION_LABELS.loading
                : draft.feeCollection === "COUNTER"
                  ? "غير محددة بعد — تُسنَد لاحقاً"
                  : "اختر مندوباً أو شركة"}
            </option>
            {parties.map((p) => (
              <option key={p.id} value={String(p.id)}>
                {p.name}{p.id === suggestedPartyId ? " — مقترَحة للمنطقة" : ""}
              </option>
            ))}
          </AppSelect>
          {!partiesQ.isLoading && !disabled && parties.length === 0 && draft.feeCollection !== "COUNTER" && (
            <p className="mt-1 text-2xs font-bold text-[var(--sem-warn)]">
              لا جهات توصيل نشطة — <Link href="/delivery?tab=parties" className="underline">أضِف مندوباً أو شركة</Link> أوّلاً.
            </p>
          )}
        </div>
      </div>

      <div>
        <label className={LABEL} htmlFor="pos-delivery-address">عنوان التوصيل</label>
        <Input
          id="pos-delivery-address"
          value={draft.address}
          onChange={(e) => onChange({ ...draft, address: e.target.value })}
          placeholder="المنطقة والشارع وأقرب نقطة دالّة"
          className="h-9 text-xs"
          disabled={disabled}
        />
      </div>

      {draft.partyType === "COMPANY" && (
        <div>
          <label className={LABEL} htmlFor="pos-delivery-external-tracking-ref">
            رقم بوليصة شركة التوصيل (إلزامي)
          </label>
          <Input
            id="pos-delivery-external-tracking-ref"
            value={draft.externalTrackingRef}
            onChange={(e) => onChange({ ...draft, externalTrackingRef: e.target.value })}
            placeholder="امسح باركود البوليصة أو اكتب الرقم"
            autoComplete="off"
            maxLength={100}
            dir="ltr"
            className="h-9 font-mono text-xs"
            disabled={disabled}
          />
        </div>
      )}

      {freeShippingPromoName && (
        <p
          role="status"
          data-testid="pos-free-shipping-promo-banner"
          className="rounded-md border border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] px-2.5 py-1.5 text-2xs font-bold text-[var(--sem-pos)]"
        >
          التوصيل مجاني بالعرض ({freeShippingPromoName}) — الأجرة على حساب المكتبة ومجاناً للزبون، وتنطبع بالوصل وملصق الطلب.
        </p>
      )}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div>
          <label className={LABEL} htmlFor="pos-delivery-fee">أجرة التوصيل (د.ع)</label>
          <MoneyInput
            id="pos-delivery-fee"
            value={draft.fee}
            onChange={(v) => {
              const quoteCapD = D(quoteQ.data?.fee ?? 0);
              const partyCapD = D(selectedParty?.defaultFee ?? 0);
              const officialCapD = quoteCapD.gt(partyCapD) ? quoteCapD : partyCapD;
              if (draft.feeCollection === "SHOP" && !canWaiveShipping && officialCapD.gt(0) && v.trim() !== "" && D(v || 0).gt(officialCapD)) {
                onChange({ ...draft, fee: officialCapD.toFixed(2), feeManual: false });
                return;
              }
              onChange({ ...draft, fee: v, feeManual: v.trim() !== "" });
            }}
            ariaLabel="أجرة التوصيل"
            className="h-9 text-xs"
            disabled={disabled}
          />
        </div>
        <div>
          <label className={LABEL} htmlFor="pos-delivery-fee-collection">تحصيل أجرة التوصيل</label>
          <AppSelect
            id="pos-delivery-fee-collection"
            value={draft.feeCollection}
            onValueChange={(v) => {
              const nextCollection = v as DeliveryFeeCollection;
              if (nextCollection === "SHOP" && !isPromoFreeShipping && !canWaiveShipping) {
                if (verifyManagerM) {
                  setManagerPromptError(null);
                  setManagerPromptOpen(true);
                }
                return;
              }
              const partyDef = selectedParty?.defaultFee ? String(selectedParty.defaultFee) : "";
              const quoteFee = quoteQ.data?.fee != null ? String(quoteQ.data.fee) : "";
              const nextFee =
                (nextCollection === "SHOP" || nextCollection === "COUNTER") && !D(draft.fee || 0).gt(0)
                  ? partyDef && D(partyDef).gt(0)
                    ? partyDef
                    : quoteFee && D(quoteFee).gt(0)
                      ? quoteFee
                      : ""
                  : nextCollection === "SHOP" && !D(draft.fee || 0).gt(0)
                    ? ""
                    : draft.fee;
              onChange({
                ...draft,
                fee: nextFee,
                feeCollection: nextCollection,
                autoFreeShippingOwned: false,
                autoFreeShippingPrevCollection: undefined,
              });
            }}
            aria-label="من يقبض أجرة التوصيل"
            className="h-9 text-xs"
            disabled={disabled || isPromoFreeShipping}
          >
            {DELIVERY_FEE_COLLECTIONS.filter(
              (k) => k !== "SHOP" || isPromoFreeShipping || canWaiveShipping || draft.feeCollection === "SHOP" || Boolean(verifyManagerM),
            ).map((k) => (
              <option key={k} value={k}>{DELIVERY_FEE_COLLECTION_LABEL_AR[k]}</option>
            ))}
          </AppSelect>
        </div>
      </div>
      <div className="flex items-center justify-between gap-2">
        <p className="text-2xs text-muted-foreground">{DELIVERY_FEE_COLLECTION_HINT_AR[draft.feeCollection]}</p>
        {!disabled && !isPromoFreeShipping && !canWaiveShipping && verifyManagerM && (
          <button
            type="button"
            onClick={() => {
              setManagerPromptError(null);
              setManagerPromptOpen(true);
            }}
            className="inline-flex shrink-0 items-center gap-1 text-2xs font-bold text-primary hover:underline"
          >
            <KeyRound aria-hidden className="size-3" />
            اعتماد مدير للتوصيل المجاني
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div>
          <label className={LABEL} htmlFor="pos-delivery-recipient-name">اسم المستلم</label>
          <Input
            id="pos-delivery-recipient-name"
            value={draft.recipientName}
            onChange={(e) => onChange({ ...draft, recipientName: e.target.value })}
            placeholder="افتراضياً العميل نفسه"
            className="h-9 text-xs"
            disabled={disabled}
          />
        </div>
        <div>
          <label className={LABEL} htmlFor="pos-delivery-recipient-phone">هاتف المستلم</label>
          <IntlPhoneInput
            id="pos-delivery-recipient-phone"
            value={draft.recipientPhone}
            onChange={(v) => onChange({ ...draft, recipientPhone: v })}
            ariaLabel="هاتف المستلم"
            className="text-xs"
            disabled={disabled}
          />
        </div>
      </div>

      {issues.length > 0 && (
        <ul className="space-y-0.5 text-2xs font-bold text-[var(--sem-warn)]" aria-live="polite">
          {issues.map((issue) => <li key={issue}>{DELIVERY_ISSUE_AR[issue]}</li>)}
        </ul>
      )}

      {managerPromptOpen && verifyManagerM && (
        <ManagerApprovalDialog
          title="اعتماد مدير — توصيل على حساب المكتبة"
          description="امسح شارة المدير أو أدخل رمز PIN لاعتماد تحمّل المكتبة لأجرة التوصيل على هذه الفاتورة."
          zIndexClass="z-[70]"
          loading={verifyManagerM.isPending}
          error={managerPromptError}
          onApprove={(approval: ManagerApprovalInput) => {
            setManagerPromptError(null);
            void verifyManagerM
              .mutateAsync({ approval })
              .then(() => {
                const partyDef = selectedParty?.defaultFee ? String(selectedParty.defaultFee) : "";
                const quoteFee = quoteQ.data?.fee != null ? String(quoteQ.data.fee) : "";
                const nextFee = !D(draft.fee || 0).gt(0)
                  ? partyDef && D(partyDef).gt(0)
                    ? partyDef
                    : quoteFee && D(quoteFee).gt(0)
                      ? quoteFee
                      : ""
                  : draft.fee;
                onChange({
                  ...draft,
                  fee: nextFee,
                  feeCollection: "SHOP",
                  shopManagerOverrideApproved: true,
                  shopManagerApproval: approval,
                  autoFreeShippingOwned: false,
                  autoFreeShippingPrevCollection: undefined,
                });
                setManagerPromptOpen(false);
              })
              .catch((err: unknown) => {
                setManagerPromptError(err instanceof Error ? err.message : "تعذّر التحقق من اعتماد المدير");
              });
          }}
          onCancel={() => {
            setManagerPromptOpen(false);
            setManagerPromptError(null);
          }}
        />
      )}
    </section>
  );
}
