import { Contact360Panel } from "@/components/contacts/Contact360Panel";
import { CustomizationDialog } from "@/components/CustomizationDialog";
import type { DeliveryDepartureData } from "@/components/delivery/DeliveryDepartureOverlay";
import { CashDropDialog, type PosTokens } from "@/components/pos/CashDropDialog";
import { DigitalCardsPickerDialog } from "@/components/pos/DigitalCardsPickerDialog";
import { DigitalFulfillmentDialog } from "@/components/pos/DigitalFulfillmentDialog";
import type { DigitalBasketCapture } from "@/components/pos/DigitalCardsPickerDialog";
import { RecipeVariantPickerDialog } from "@/components/recipe/RecipeVariantPickerDialog";
import type { CustomizableLineOption } from "@/components/recipe/RecipeVariantSelectorList";
import {
  formatDiscountPct,
  type CartLine,
  type LastSaleSummary,
  type PosRow,
} from "@/components/reception/cartMath";
import DepositDialog from "@/components/reception/DepositDialog";
import {
  ManagerApprovalDialog,
  type ManagerApprovalInput,
} from "@/components/reception/ManagerApprovalDialog";
import { ReceiptOverlay } from "@/components/reception/ReceiptOverlay";
import { ReceptionOrderDeliveryDialog } from "@/components/reception/ReceptionOrderDeliveryDialog";
import { triggerReceptionShippingLabel } from "@/components/reception/receptionShippingLabel";
import type { OrderDeliveryValue } from "@/components/reception/ReceptionTypes";
import { notify } from "@/lib/notify";
import { releaseReservedPrintWindow } from "@/lib/printing/brand";
import { preopenShippingLabelWindow } from "@/lib/printing/shippingLabel";
import { DraftDetailsModal } from "@/pages/reception/ReceptionDraftsPage";
import { canUserWaiveDeliveryFee } from "@shared/deliveryFeeCollection";
import type { RecipeLineSelectionWithMeta } from "@shared/recipeVariantSelection";
import { variantDisplayName } from "@shared/variantDisplay";
import type { MutableRefObject, ReactNode } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const RECEPTION_TOKENS: PosTokens = {
  card: "var(--card)",
  border: "var(--border)",
  muted: "var(--muted)",
  mutedFg: "var(--muted-foreground)",
  fg: "var(--foreground)",
  primary: "var(--primary)",
  danger: "var(--sem-neg)",
};

export interface ReceptionDialogsHostProps {
  branchId: number;
  branchName: string;
  shiftId: number | null;
  offline: boolean;
  isElevatedRole: boolean;
  meData: Parameters<typeof canUserWaiveDeliveryFee>[0] & { name?: string | null };
  canAction: (path: string) => boolean;
  canActionRef: MutableRefObject<(path: string) => boolean>;
  cashDropping: boolean;
  setCashDropping: (v: boolean) => void;
  depositOpen: boolean;
  setDepositOpen: (v: boolean) => void;
  activeDraft: { id: number; version: number } | null;
  draftInfo: { draftNumber: string } | null;
  customer: { customerId: number | null; name: string; phone: string | null };
  receptionPhone: string;
  grandTotalStr: string;
  draftHeld: string;
  setDraftHeld: (v: string) => void;
  setDraftHeldHasNonCash?: (v: boolean) => void;
  setPayInput: (v: string) => void;
  suggestedDepositAmount: string;
  onDraftListInvalidate: () => void;
  onResumeActiveDraft: (draftId: number) => void;
  paymentsOpen: boolean;
  setPaymentsOpen: (v: boolean) => void;
  deliveryDialogOpen: boolean;
  setDeliveryDialogOpen: (v: boolean) => void;
  rawOrderDelivery: OrderDeliveryValue | null;
  setOrderDelivery: (v: OrderDeliveryValue | null) => void;
  parties: unknown[];
  freeShippingPromoName: string | null;
  showCustomization: { row: PosRow; editingKey?: string } | null;
  setShowCustomization: (v: { row: PosRow; editingKey?: string } | null) => void;
  cart: CartLine[];
  hasKnownBranchCustomOptions: boolean;
  customizableLinesByVariantId: Map<number, CustomizableLineOption[]>;
  staff: Array<{ id: number; name?: string | null; role?: string | null }>;
  addDirectLine: (row: PosRow, selections?: RecipeLineSelectionWithMeta[]) => void;
  saveCustomization: Parameters<typeof CustomizationDialog>[0]["onSave"];
  focusSearch: () => void;
  variantPicker: {
    row: PosRow;
    lines: CustomizableLineOption[];
    editingLineKey?: string;
    initialSelections?: RecipeLineSelectionWithMeta[];
    quantity?: number;
  } | null;
  setVariantPicker: (v: ReceptionDialogsHostProps["variantPicker"]) => void;
  changeLineRecipeSelections: (key: string, selections: RecipeLineSelectionWithMeta[]) => void;
  customerContextId: number | null;
  setCustomerContextId: (v: number | null) => void;
  showReceiptOverlay: boolean;
  setShowReceiptOverlay: (v: boolean) => void;
  lastSale: LastSaleSummary | null;
  deliveryDeparture: DeliveryDepartureData | null;
  setDeliveryDeparture: (v: DeliveryDepartureData | null) => void;
  onReprintLast: () => void;
  printAuthorizedDocument: (
    invoiceId: number,
    docType: "SHIPPING_LABEL",
    isReprint: boolean,
    render: () => Promise<{ ok: true; via: "browser" } | { ok: false; via: "browser"; reason: "popup-blocked" }>,
  ) => Promise<unknown>;
  approvalAsk: { lineKey: string; pct: number } | null;
  setApprovalAsk: (v: { lineKey: string; pct: number } | null) => void;
  mgrCredsRef: MutableRefObject<ManagerApprovalInput | null>;
  onMgrCredsChanged?: () => void;
  setLineDiscount: (key: string, pct: number | null) => void;
  cardsOpen: boolean;
  setCardsOpen: (v: boolean) => void;
  addDigitalBasket: (basket: DigitalBasketCapture) => void;
  fulfillIntentId: number | null;
  setFulfillIntentId: (v: number | null) => void;
  digitalCheckoutBusy: boolean;
  digitalCheckoutError: string | null;
  finalizeDigitalPrepared: (id: number) => Promise<unknown>;
  cancelDigitalPrepared?: (id: number) => Promise<unknown>;
  extraChargesOpen?: boolean;
  setExtraChargesOpen?: (v: boolean) => void;
  extraChargesContent?: ReactNode;
}

export function ReceptionDialogsHost(props: ReceptionDialogsHostProps) {
  const {
    branchId,
    branchName,
    shiftId,
    offline,
    isElevatedRole,
    meData,
    canAction,
    canActionRef,
    cashDropping,
    setCashDropping,
    depositOpen,
    setDepositOpen,
    activeDraft,
    draftInfo,
    customer,
    receptionPhone,
    grandTotalStr,
    draftHeld,
    setDraftHeld,
    setDraftHeldHasNonCash,
    setPayInput,
    suggestedDepositAmount,
    onDraftListInvalidate,
    onResumeActiveDraft,
    paymentsOpen,
    setPaymentsOpen,
    deliveryDialogOpen,
    setDeliveryDialogOpen,
    rawOrderDelivery,
    setOrderDelivery,
    parties,
    freeShippingPromoName,
    showCustomization,
    setShowCustomization,
    cart,
    hasKnownBranchCustomOptions,
    customizableLinesByVariantId,
    staff,
    addDirectLine,
    saveCustomization,
    focusSearch,
    variantPicker,
    setVariantPicker,
    changeLineRecipeSelections,
    customerContextId,
    setCustomerContextId,
    showReceiptOverlay,
    setShowReceiptOverlay,
    lastSale,
    deliveryDeparture,
    setDeliveryDeparture,
    onReprintLast,
    printAuthorizedDocument,
    approvalAsk,
    setApprovalAsk,
    mgrCredsRef,
    onMgrCredsChanged,
    setLineDiscount,
    cardsOpen,
    setCardsOpen,
    extraChargesOpen,
    setExtraChargesOpen,
    extraChargesContent,
    addDigitalBasket,
    fulfillIntentId,
    setFulfillIntentId,
    digitalCheckoutBusy,
    digitalCheckoutError,
    finalizeDigitalPrepared,
    cancelDigitalPrepared,
  } = props;

  return (
    <>
      {cashDropping && shiftId != null && canAction("shifts.cashDrop") && (
        <CashDropDialog
          C={RECEPTION_TOKENS}
          shiftId={shiftId}
          onClose={() => setCashDropping(false)}
        />
      )}

      {depositOpen && activeDraft && (
        <DepositDialog
          branchId={branchId}
          draftId={activeDraft.id}
          draftNumber={draftInfo?.draftNumber ?? `طلب #${activeDraft.id}`}
          contactName={customer.name?.trim() || null}
          orderTotal={grandTotalStr}
          heldTotal={draftHeld}
          suggestedAmount={suggestedDepositAmount}
          currentShiftId={shiftId}
          branchName={branchName}
          cashierName={meData?.name ?? null}
          onClose={() => setDepositOpen(false)}
          onCollected={(total, hasNonCash) => {
            setDraftHeld(total);
            if (hasNonCash) setDraftHeldHasNonCash?.(true);
            setPayInput("");
            onDraftListInvalidate();
          }}
        />
      )}

      {paymentsOpen && activeDraft && (
        <DraftDetailsModal
          draftId={activeDraft.id}
          isElevated={isElevatedRole}
          onClose={() => setPaymentsOpen(false)}
          onActionSuccess={() => {
            onResumeActiveDraft(activeDraft.id);
            onDraftListInvalidate();
          }}
        />
      )}

      <ReceptionOrderDeliveryDialog
        open={deliveryDialogOpen}
        value={rawOrderDelivery}
        parties={parties as never}
        defaultRecipientName={customer.name}
        defaultRecipientPhone={receptionPhone || customer.phone || ""}
        canWaiveShipping={canUserWaiveDeliveryFee(meData)}
        freeShippingPromoName={freeShippingPromoName}
        onClose={() => setDeliveryDialogOpen(false)}
        onSave={setOrderDelivery}
        onManagerApproved={(appr) => {
          mgrCredsRef.current = appr;
        }}
      />

      {showCustomization && (
        <CustomizationDialog
          open
          productName={variantDisplayName(showCustomization.row)}
          price={showCustomization.row.price ?? "0"}
          quantity={
            showCustomization.editingKey
              ? (cart.find((c) => c.key === showCustomization.editingKey)?.qty ?? 1)
              : 1
          }
          productId={Number(showCustomization.row.variantId) > 0 ? showCustomization.row.productId : undefined}
          variantId={Number(showCustomization.row.variantId) > 0 ? showCustomization.row.variantId : undefined}
          branchId={branchId}
          isService={showCustomization.row.isService}
          offline={offline}
          conversionFactor={
            Number(showCustomization.row.conversionFactor) > 0
              ? Number(showCustomization.row.conversionFactor)
              : 1
          }
          initial={
            showCustomization.editingKey
              ? cart.find((c) => c.key === showCustomization.editingKey)?.custom
              : undefined
          }
          preloadedCustomizableLines={
            !showCustomization.row.isService || !(Number(showCustomization.row.variantId) > 0)
              ? []
              : hasKnownBranchCustomOptions
                ? (customizableLinesByVariantId.get(Number(showCustomization.row.variantId)) ?? [])
                : undefined
          }
          staff={staff.map((member) => ({
            id: Number(member.id),
            name: member.name ?? null,
            role: member.role ?? null,
          }))}
          canEditInternalCost={isElevatedRole}
          onAddPlain={
            !showCustomization.editingKey && Number(showCustomization.row.variantId) > 0
              ? (recipeSelections) => {
                  addDirectLine(showCustomization.row, recipeSelections);
                  setShowCustomization(null);
                  focusSearch();
                }
              : undefined
          }
          onCancel={() => setShowCustomization(null)}
          onSave={saveCustomization}
        />
      )}

      {variantPicker && (
        <RecipeVariantPickerDialog
          open
          title={`اختيار ألوان/متغيرات: ${variantDisplayName(variantPicker.row)}`}
          lines={variantPicker.lines}
          initialSelections={variantPicker.initialSelections}
          quantity={variantPicker.quantity ?? 1}
          conversionFactor={Number(variantPicker.row.conversionFactor) || 1}
          confirmLabel={variantPicker.editingLineKey ? "تحديث اللون" : "إضافة للسلة"}
          onCancel={() => setVariantPicker(null)}
          onConfirm={(selections) => {
            if (variantPicker.editingLineKey) {
              changeLineRecipeSelections(variantPicker.editingLineKey, selections);
            } else {
              addDirectLine(variantPicker.row, selections);
              focusSearch();
            }
            setVariantPicker(null);
          }}
        />
      )}

      {customerContextId != null && (
        <Contact360Panel
          kind="customer"
          id={customerContextId}
          onClose={() => setCustomerContextId(null)}
          onOpenContact={(kind, id) => {
            if (kind === "customer") setCustomerContextId(id);
          }}
        />
      )}

      {showReceiptOverlay && lastSale && (
        <ReceiptOverlay
          lastSale={lastSale}
          deliveryDeparture={deliveryDeparture}
          onCloseDeliveryDeparture={() => setDeliveryDeparture(null)}
          onReprint={onReprintLast}
          onReprintLabel={() => {
            const snap = deliveryDeparture ?? lastSale.deliveryDepartureSnapshot ?? null;
            if (!lastSale.workOrders.length) {
              const reprintWin = preopenShippingLabelWindow();
              const render = async () => {
                const result = await triggerReceptionShippingLabel(
                  lastSale,
                  snap,
                  customer.phone,
                  { into: reprintWin, isReprint: true },
                );
                return result.ok
                  ? { ok: true as const, via: "browser" as const }
                  : { ok: false as const, via: "browser" as const, reason: "popup-blocked" as const };
              };
              void printAuthorizedDocument(
                lastSale.receipts[0]?.invoiceId ?? 0,
                "SHIPPING_LABEL",
                true,
                render,
              ).catch((error) => {
                try {
                  reprintWin?.close();
                } catch {
                  /* noop */
                }
                notify.err(error);
              });
            } else {
              void triggerReceptionShippingLabel(lastSale, snap, customer.phone, {
                isReprint: true,
              });
            }
          }}
          onClose={() => setShowReceiptOverlay(false)}
        />
      )}

      {approvalAsk && (
        <ManagerApprovalDialog
          pct={approvalAsk.pct}
          onCancel={() => setApprovalAsk(null)}
          onApprove={(appr) => {
            mgrCredsRef.current = appr;
            onMgrCredsChanged?.();
            if (approvalAsk.lineKey !== "__CREDIT_OVERRIDE__") {
              setLineDiscount(approvalAsk.lineKey, approvalAsk.pct);
              notify.ok(
                `خصم ${formatDiscountPct(approvalAsk.pct)}٪ بانتظار اعتماد المدير عند التثبيت`,
                "تُفحص بيانات المدير خادمياً لحظة إتمام الطلب",
              );
            } else {
              notify.ok(
                "اعتماد تجاوز سقف الآجل جاهز",
                "اضغط «حفظ الفاتورة (آجل) وطباعة» لإتمام الطلب",
              );
            }
            setApprovalAsk(null);
          }}
        />
      )}

      <DigitalCardsPickerDialog
        open={cardsOpen}
        branchId={branchId}
        offline={offline}
        onClose={() => setCardsOpen(false)}
        onPickBasket={addDigitalBasket}
        selectedCustomer={{
          name: customer.name,
          phone: customer.phone || receptionPhone,
        }}
        existingReferences={cart.flatMap((line) =>
          line.digital
            ? [
                {
                  providerId: line.digital.providerId,
                  providerReference: line.digital.providerReference,
                },
              ]
            : [],
        )}
        existingCardCount={cart.filter((line) => line.digital).length}
      />

      <DigitalFulfillmentDialog
        intentId={fulfillIntentId}
        finalizing={digitalCheckoutBusy}
        finalizeError={digitalCheckoutError}
        onClose={() => {
          releaseReservedPrintWindow();
          setFulfillIntentId(null);
        }}
        onAllExecuted={(id: number) => {
          if (!canActionRef.current("digitalCards.sales.finalize")) {
            notify.err("تثبيت البيع الرقمي غير مفوض لحسابك");
            return;
          }
          if (!digitalCheckoutBusy) {
            void finalizeDigitalPrepared(id).catch(() => releaseReservedPrintWindow());
          }
        }}
        onCancelledWithoutExecution={(id: number) => {
          if (cancelDigitalPrepared) {
            return cancelDigitalPrepared(id).then(() => undefined);
          }
        }}
      />

      {setExtraChargesOpen && (
        <Dialog open={Boolean(extraChargesOpen)} onOpenChange={setExtraChargesOpen}>
          <DialogContent className="sm:max-w-lg max-h-[85dvh] overflow-y-auto" dir="rtl">
            <DialogHeader>
              <DialogTitle>أجور إضافية على الطلب</DialogTitle>
              <DialogDescription>
                أضف خدمات إضافية أو خصّص أجوراً معتمدة للزبون لتُدرج تلقائياً ضمن إجمالي الفاتورة.
              </DialogDescription>
            </DialogHeader>
            {extraChargesContent}
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
