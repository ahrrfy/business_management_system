import { receptionDialogBlocksInput } from "@/lib/receptionReceiptSettlement";
import { useCallback } from "react";
import { useBarcodeScanner } from "@/hooks/useBarcodeScanner";
import { offlineFindByBarcode } from "@/lib/offline/catalogSync";
import { notify } from "@/lib/notify";
import { parseScan } from "@/lib/scanRouter";
import { trpc } from "@/lib/trpc";
import { isValidIqMobile, toLocalIqMobileDigits } from "@/components/form/PhoneDigitsInput";
import type { PhoneCustomerTier } from "@/components/customers/customerByPhoneMachine";
import { type PosRow, type Tier } from "@/components/reception/cartMath";
export interface useReceptionScannerInput {
  draftResumeEpochRef: React.RefObject<number>;
  barcodePricingContextRef: React.RefObject<string>;
  requireAction: (path: string) => void;
  offline: boolean;
  effectiveTier: import("@/components/reception/cartMath").Tier;
  branchId: number;
  utils: ReturnType<typeof trpc.useUtils>;
  customer: import("@/components/customers/customerByPhoneMachine").PhoneCustomer;
  addRow: (row: import("@/components/reception/cartMath").PosRow) => void;
  draftPromotionFlightRef: React.RefObject<boolean>;
  draftTransitionPending: boolean;
  setSearch: React.Dispatch<React.SetStateAction<string>>;
  setCustomer: (
    customer: import("@/components/customers/customerByPhoneMachine").PhoneCustomer,
  ) => void;
  linkCustomer?: (input: {
    customerId: number;
    name: string;
    phone: string;
    tier?: PhoneCustomerTier | null;
    creditLimit?: string | null;
    creditHeadroom?: string | null;
    currentBalance?: string | number | null;
    deferredEligible?: boolean;
  }) => void;
  onHydrateScannedTier?: (tier: Tier) => void;
  paymentEditorOpen?: boolean;
  depositOpen: boolean;
  cardsOpen: boolean;
  fulfillIntentId: number | null;
  closing: boolean;
  deliveryDialogOpen: boolean;
  customerContextId: number | null;
  showInbox: boolean;
  showCustomization: {
    row: import("@/components/reception/cartMath").PosRow;
    editingKey?: string | undefined;
  } | null;
  cashDropping: boolean;
  approvalAsk: { lineKey: string; pct: number } | null;
  showReceiptOverlay: boolean;
  submitting: boolean;
  setShowDrop: React.Dispatch<React.SetStateAction<boolean>>;
}
export function useReceptionScanner({
  draftResumeEpochRef,
  barcodePricingContextRef,
  requireAction,
  offline,
  effectiveTier,
  branchId,
  utils,
  customer,
  addRow,
  draftPromotionFlightRef,
  draftTransitionPending,
  setSearch,
  setCustomer,
  linkCustomer,
  onHydrateScannedTier,
  paymentEditorOpen,
  depositOpen,
  cardsOpen,
  fulfillIntentId,
  closing,
  deliveryDialogOpen,
  customerContextId,
  showInbox,
  showCustomization,
  cashDropping,
  approvalAsk,
  showReceiptOverlay,
  submitting,
  setShowDrop,
}: useReceptionScannerInput) {
  const lookupBarcode = useCallback(
    async (code: string) => {
      const lookupEpoch = draftResumeEpochRef.current,
        pricingContext = barcodePricingContextRef.current;
      try {
        requireAction("catalog.byBarcode");
        // أوفلاين: المطابقة من النموذج المحلي (الباركود الأساسي + البدائل)، نمط POS.tsx.
        const row = offline
          ? await offlineFindByBarcode(code, effectiveTier, branchId)
          : await utils.catalog.byBarcode.fetch({
              barcode: code,
              branchId,
              tier: effectiveTier,
              customerId: customer.customerId ?? undefined,
            });
        if (
          lookupEpoch !== draftResumeEpochRef.current ||
          pricingContext !== barcodePricingContextRef.current
        )
          return;
        if (!row) notify.err(`باركود غير معروف: ${code}`);
        else addRow(row as PosRow);
      } catch (e: unknown) {
        if (
          lookupEpoch === draftResumeEpochRef.current &&
          pricingContext === barcodePricingContextRef.current
        )
          notify.err(e, "خطأ في المسح");
      }
    },
    [branchId, addRow, utils, effectiveTier, offline, customer.customerId],
  );

  const handleWorkOrderScan = useCallback(async (orderNumber: string) => {
    // التسليم والإسناد انتقلا إلى /reception/handover و /reception/workflow
    notify.info(`مسح أمر شغل ${orderNumber} — استخدم شاشة التسليم المباشر`);
  }, []);

  const resolveScannedCustomer = useCallback(
    async (id: number) => {
      const scanEpoch = draftResumeEpochRef.current;
      if (offline) {
        setCustomer({
          customerId: id,
          name: `عميل #${id}`,
          phone: null,
          isNew: false,
        });
        notify.ok(`تم تحديد العميل #${id}`);
        return;
      }
      let target: {
        id: number;
        name?: string | null;
        phone?: string | null;
        defaultPriceTier?: string | null;
        creditLimit?: string | number | null;
        creditHeadroom?: string | null;
        currentBalance?: string | number | null;
        isCashOnly?: boolean;
      } | null = null;
      try {
        const fetched = await utils.customers.get.fetch({ customerId: id });
        if (fetched) target = fetched;
      } catch {
        try {
          const resolved = await utils.customers.receptionResolveById.fetch({ customerId: id });
          if (resolved && resolved.status === "RESOLVED") {
            target = {
              id: resolved.customerId,
              name: (resolved as { name?: string | null }).name ?? null,
              phone: (resolved as { phone?: string | null }).phone ?? null,
              defaultPriceTier: resolved.defaultPriceTier,
              creditLimit: (resolved as { creditLimit?: string | number | null }).creditLimit ?? null,
              creditHeadroom: (resolved as { creditHeadroom?: string | null }).creditHeadroom ?? null,
            };
          }
        } catch {
          target = null;
        }
      }
      if (scanEpoch !== draftResumeEpochRef.current) return;
      if (!target) {
        notify.err(`لم يتم العثور على العميل #${id}`);
        return;
      }
      const name = target.name?.trim() || `عميل #${id}`;
      const localDigits = toLocalIqMobileDigits(target.phone ?? "");
      const validPhone = isValidIqMobile(localDigits) ? localDigits : "";
      const tier = ((target.defaultPriceTier as PhoneCustomerTier | undefined) ?? "RETAIL");
      const creditLimit = target.creditLimit != null ? String(target.creditLimit) : "";
      const isCashOnly =
        target.isCashOnly === true || (creditLimit !== "" && Number(creditLimit) === 0);
      if (linkCustomer) {
        linkCustomer({
          customerId: id,
          name,
          phone: validPhone,
          tier,
          creditLimit,
          creditHeadroom: target.creditHeadroom,
          currentBalance: target.currentBalance ?? null,
          deferredEligible: !isCashOnly,
        });
        onHydrateScannedTier?.(tier as Tier);
      } else {
        setCustomer({
          customerId: id,
          name,
          phone: validPhone || target.phone || null,
          isNew: false,
        });
      }
      notify.ok(`تم تحديد العميل: ${name}`);
    },
    [draftResumeEpochRef, linkCustomer, offline, onHydrateScannedTier, setCustomer, utils],
  );

  const handleHidScan = useCallback(
    async (raw: string) => {
      if (draftPromotionFlightRef.current || draftTransitionPending) return;
      if (typeof document !== "undefined" && document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      const r = parseScan(raw);
      if (r.type === "workOrder") {
        await handleWorkOrderScan(r.number);
        setSearch("");
      } else if (r.type === "product") {
        await lookupBarcode(r.barcode);
        setSearch("");
      } else if (r.type === "customer") {
        await resolveScannedCustomer(r.id);
      }
    },
    [lookupBarcode, handleWorkOrderScan, draftTransitionPending, resolveScannedCustomer, draftPromotionFlightRef, setSearch],
  );
  const blockingDialogOpen = receptionDialogBlocksInput([
    paymentEditorOpen,
  depositOpen,
    cardsOpen,
    fulfillIntentId,
    closing,
    deliveryDialogOpen,
    customerContextId,
    showInbox,
    showCustomization,
    cashDropping,
    approvalAsk,
  ]);
  useBarcodeScanner(handleHidScan, {
    enabled:
      !blockingDialogOpen &&
      !showReceiptOverlay &&
      !submitting &&
      !draftTransitionPending,
  });
  // مطابقة الماسح داخل حقل البحث المركَّز عبر hook مخصّص (PR #501): توقيتُ الحرف نفسه + تطبيع
  // مسح لوحة المفاتيح العربية (normalizeBarcodeScannerInput) — يحلّ خطأ «الباركود لا يُضاف
  // تلقائياً» بلا الاعتماد على استقرار البحث المؤجَّل، ويصحّح المسح حين تكون اللوحة عربيةً.
  const handleSearchScan = useCallback(
    (code: string) => {
      if (submitting || draftTransitionPending) return;
      setSearch("");
      setShowDrop(false);
      const r = parseScan(code);
      if (r.type === "workOrder") {
        void handleWorkOrderScan(r.number);
      } else if (r.type === "customer") {
        void resolveScannedCustomer(r.id);
      } else if (r.type === "product") {
        void lookupBarcode(r.barcode);
      } else {
        notify.info("باركود مستند نظام — استخدم شاشة التسليم المباشر أو سير عمل التوصيل");
      }
    },
    [draftTransitionPending, handleWorkOrderScan, lookupBarcode, resolveScannedCustomer, setSearch, setShowDrop, submitting],
  );

  return { blockingDialogOpen, handleSearchScan };
}
