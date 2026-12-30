import { useEffect, useMemo, useState } from "react";
import { trpc } from "@/lib/trpc";
import { fmtDate, fmtDateTime, fmtTime } from "@/lib/date";
import { METHOD_LABEL } from "@/lib/paymentMethod";
import { notify } from "@/lib/notify";
import {
  preopenShippingLabelWindow,
  printShippingLabel,
  resolveShippingLabelPaymentState,
} from "@/lib/printing/shippingLabel";
import { publicVerificationOrigin } from "@/lib/siteHosts";
import type { OfflinePrintSalePayload } from "@/lib/offline/outbox";
import type { Receipt } from "@/components/pos/posShared";
import {
  cacheCustomizableLineOptions,
  readCachedCustomizableLineOptions,
} from "@/lib/offline/printServicesCache";
import type { CartItem, PosRow, POSTab } from "@/components/pos/posShared";
import { lineIdOf, nextCartLineId } from "@/components/pos/posShared";
import type { CustomizableLineOption } from "@/components/recipe/RecipeVariantSelectorList";
import {
  serializeRecipeSelectionsKey,
  stripRecipeSelectionMeta,
  type RecipeLineSelectionWithMeta,
} from "@shared/recipeVariantSelection";
import type { PrintCartLine } from "@/components/print-pos/PrintCartList";

export function toPrintSaleLines(cart: ReadonlyArray<PrintCartLine>) {
  return cart.map((c) => {
    const stripped = stripRecipeSelectionMeta(c.recipeSelections);
    return {
      variantId: c.svc.variantId,
      productUnitId: c.svc.productUnitId,
      quantity: String(c.qty),
      unitPriceOverride: c.price.toFixed(2),
      ...(c.discountPercent ? { discountPercent: c.discountPercent } : {}),
      ...(stripped?.length ? { recipeSelections: stripped } : {}),
    };
  });
}

export function buildOfflinePrintPayloadAndReceipt(params: {
  branchId: number;
  shiftId: number;
  customerId: number | null;
  customerName?: string;
  customerPhone?: string;
  cashierName?: string;
  receiptNumber: string;
  clientRequestId: string;
  cart: ReadonlyArray<PrintCartLine>;
  total: number;
  rawTotal: number;
  cashTotal: number;
  paid: number;
  invoiceDiscountAmount: number;
  hasInvoiceDiscount: boolean;
  formattedDiscount: string;
}): { payload: OfflinePrintSalePayload; receipt: Receipt } {
  const now = new Date();
  const payload: OfflinePrintSalePayload = {
    branchId: params.branchId,
    shiftId: params.shiftId,
    ...(params.customerId ? { customerId: params.customerId } : {}),
    priceTier: "RETAIL",
    lines: toPrintSaleLines(params.cart),
    ...(params.hasInvoiceDiscount ? { invoiceDiscount: params.formattedDiscount } : {}),
    // إرسال المبلغ المقرّب الفعلي المقبوض نقداً (cashTotal) ليطابق roundCashIQD في الخادم عند التقريب للأعلى.
    payment: { amount: params.cashTotal.toFixed(2), method: "CASH" },
    clientRequestId: params.clientRequestId,
    cashRoundIQD: true,
  };
  const receipt: Receipt = {
    invoiceId: 0,
    invoiceNumber: params.receiptNumber,
    num: params.receiptNumber,
    date: fmtDateTime(now),
    printDate: fmtDate(now),
    printTime: fmtTime(now),
    cashierName: params.cashierName,
    customerName: params.customerName,
    customerPhone: params.customerPhone,
    shiftId: params.shiftId,
    lines: params.cart.map((c) => {
      const pct = Math.max(0, Math.min(100, Number(c.discountPercent || 0)));
      const gross = c.price * c.qty;
      const net = pct > 0 ? Math.round((gross * (1 - pct / 100)) * 100) / 100 : gross;
      return {
        name: c.svc.productName,
        unit: c.svc.unitName,
        qty: c.qty,
        price: c.price,
        ...(pct > 0 ? { disc: pct } : {}),
        total: net,
      };
    }),
    subtotal: params.rawTotal,
    ...(params.invoiceDiscountAmount > 0 ? { invoiceDiscount: params.invoiceDiscountAmount } : {}),
    cashRounding: params.cashTotal - params.total,
    total: params.cashTotal,
    received: params.paid,
    change: Math.max(0, params.paid - params.cashTotal),
    credit: 0,
    method: METHOD_LABEL.CASH,
    methodCode: "CASH",
    isCredit: false,
  };
  return { payload, receipt };
}

export function triggerPrintPosShippingLabel(params: {
  receipt: Receipt;
  contactName?: string;
  contactPhone?: string;
  printAuthorizedDocument: (
    invoiceId: number,
    docType: "SHIPPING_LABEL",
    reprint: boolean,
    fn: () => Promise<{ ok: boolean; via: "browser"; reason?: string }>,
  ) => Promise<{ ok: boolean }>;
  onError: (msg: string) => void;
}) {
  const { receipt, contactName, contactPhone, printAuthorizedDocument, onError } = params;
  const win = preopenShippingLabelWindow();
  const origin = publicVerificationOrigin(typeof window !== "undefined" ? window.location.origin : "");
  const orderRef = receipt.invoiceNumber || receipt.num || "";
  const deliveryFeeNum = receipt.delivery?.fee ? Number(receipt.delivery.fee) : 0;
  const deliveryFee = deliveryFeeNum > 0 ? deliveryFeeNum.toFixed(2) : null;
  const remainingGoods = Math.max(0, Number(receipt.total || 0) - Number(receipt.received || 0));
  const isCredit =
    receipt.paymentMode === "CREDIT" ||
    (receipt.isCredit === true && receipt.paymentMode !== "COD");
  const courierDeliveryFee =
    receipt.delivery?.feeCollection === "COURIER" && deliveryFeeNum > 0 ? deliveryFeeNum : 0;
  const codToCollect = isCredit ? courierDeliveryFee : remainingGoods + courierDeliveryFee;
  const paymentState = resolveShippingLabelPaymentState(codToCollect, { isCredit: isCredit && codToCollect <= 0 });
  void printAuthorizedDocument(receipt.invoiceId ?? 0, "SHIPPING_LABEL", false, async () => {
    const result = await printShippingLabel(
      {
        orderNumber: orderRef,
        customerName: receipt.customerName || contactName || null,
        customerPhone: receipt.customerPhone || contactPhone || null,
        governorate: (() => {
          const rawGov =
            receipt.delivery && "governorate" in receipt.delivery
              ? (receipt.delivery as Record<string, unknown>).governorate
              : null;
          return rawGov != null && String(rawGov).trim() !== ""
            ? String(rawGov).trim()
            : null;
        })(),
        addressText: receipt.delivery?.address ?? null,
        total: codToCollect.toFixed(2),
        subtotal: receipt.subtotal != null ? String(receipt.subtotal) : String(receipt.total),
        paidAmount: receipt.received > 0 ? String(receipt.received) : null,
        shippingFee: deliveryFee,
        feeCollection: receipt.delivery?.feeCollection ?? null,
        paymentState,
        creditAmount: isCredit && remainingGoods > 0 ? remainingGoods.toFixed(2) : null,
        isReprint: false,
        qrUrl: orderRef && origin ? `${origin}/verify?ref=${encodeURIComponent(orderRef)}` : null,
        items: receipt.lines.map((line) => ({
          productName: line.name,
          unitName: line.unit,
          quantity: String(line.qty),
        })),
      },
      { into: win },
    );
    return result.ok ? { ok: true, via: "browser" } : { ok: false, via: "browser", reason: "popup-blocked" };
  })
    .then((r) => {
      if (!r.ok) onError("فشل طباعة الليبل");
    })
    .catch((error) => {
      try {
        win?.close();
      } catch {
        /* noop */
      }
      notify.err(error);
    });
}

export function usePrintCustomizableLines<TSvc extends { variantId: number }>({
  branchId,
  offline,
}: {
  branchId: number;
  offline: boolean;
}) {
  const customizableOptionsQ = trpc.production.recipes.customizableLineOptions.useQuery(
    { branchId },
    { enabled: !offline && branchId > 0, staleTime: 60_000 },
  );
  const [cachedState, setCachedState] = useState<{
    branchId: number;
    lines: CustomizableLineOption[];
    hydrated: boolean;
    source: "none" | "cache" | "live";
  }>({ branchId: -1, lines: [], hydrated: false, source: "none" });

  useEffect(() => {
    if (!offline && branchId > 0 && customizableOptionsQ.data?.lines) {
      setCachedState({
        branchId,
        lines: customizableOptionsQ.data.lines,
        hydrated: true,
        source: "live",
      });
      void cacheCustomizableLineOptions(branchId, customizableOptionsQ.data.lines);
    }
  }, [offline, customizableOptionsQ.data, branchId]);

  useEffect(() => {
    if (branchId <= 0) {
      setCachedState({ branchId: -1, lines: [], hydrated: false, source: "none" });
      return;
    }
    let cancelled = false;
    void readCachedCustomizableLineOptions<CustomizableLineOption>(branchId).then((cached) => {
      if (cancelled || !cached) return;
      setCachedState((prev) => {
        if (prev.branchId === branchId && prev.source === "live") return prev;
        return { branchId, lines: cached, hydrated: true, source: "cache" };
      });
    });
    return () => {
      cancelled = true;
    };
  }, [offline, branchId]);

  const branchCachedLines = cachedState.branchId === branchId ? cachedState.lines : [];
  const hasKnownBranchCustomOptions = offline
    ? cachedState.branchId === branchId && cachedState.hydrated
    : Boolean(customizableOptionsQ.data?.lines);

  const customizableLinesByVariantId = useMemo(() => {
    const source = offline
      ? branchCachedLines
      : (customizableOptionsQ.data?.lines ?? branchCachedLines);
    const map = new Map<number, CustomizableLineOption[]>();
    for (const line of source) {
      const ov = Number(line.outputVariantId);
      if (!Number.isInteger(ov) || ov <= 0) continue;
      const list = map.get(ov) ?? [];
      list.push(line);
      map.set(ov, list);
    }
    return map;
  }, [offline, customizableOptionsQ.data, branchCachedLines]);

  const customizableVariantIds = useMemo(
    () => new Set<number>(customizableLinesByVariantId.keys()),
    [customizableLinesByVariantId],
  );

  const [variantPicker, setVariantPicker] = useState<{
    svc: TSvc;
    lines: CustomizableLineOption[];
    editingUid?: number;
    initialSelections?: RecipeLineSelectionWithMeta[];
    quantity?: number;
  } | null>(null);

  function openForCartLine(line: {
    uid: number;
    svc: TSvc;
    qty: number;
    recipeSelections?: RecipeLineSelectionWithMeta[];
  }) {
    const lines = customizableLinesByVariantId.get(Number(line.svc.variantId));
    if (!lines?.length) return;
    setVariantPicker({
      svc: line.svc,
      lines,
      editingUid: line.uid,
      initialSelections: line.recipeSelections,
      quantity: line.qty,
    });
  }

  return {
    customizableLinesByVariantId,
    customizableVariantIds,
    hasKnownBranchCustomOptions,
    variantPicker,
    setVariantPicker,
    openForCartLine,
  };
}

export function useRetailPosCustomizableLines({
  branchId,
  offline,
  resetCouponItems,
  patchActive,
  onAdded,
}: {
  branchId: number;
  offline: boolean;
  resetCouponItems: (items: CartItem[]) => CartItem[];
  patchActive: (patch: Partial<POSTab> | ((tab: POSTab) => Partial<POSTab>)) => void;
  onAdded: () => void;
}) {
  const { customizableLinesByVariantId, customizableVariantIds } = usePrintCustomizableLines<{
    variantId: number;
  }>({ branchId, offline });

  const [picker, setPicker] = useState<{
    row: PosRow;
    lines: CustomizableLineOption[];
    editingLineId?: number;
    initialSelections?: RecipeLineSelectionWithMeta[];
    quantity?: number;
  } | null>(null);

  function commitCartRow(row: PosRow, recipeSelections?: RecipeLineSelectionWithMeta[]) {
    const currentRow = { ...row, branchId: row.branchId ?? branchId };
    const safeSelections =
      currentRow.isService &&
      Number.isInteger(Number(currentRow.variantId)) &&
      Number(currentRow.variantId) > 0 &&
      recipeSelections?.length
        ? recipeSelections
        : undefined;
    const selKey = safeSelections ? serializeRecipeSelectionsKey(safeSelections) : "";
    patchActive((tab) => {
      const prev = resetCouponItems(tab.cart);
      const couponReset = tab.couponCode
        ? { couponCode: null, couponLabel: null, couponFreeShippingPromo: null }
        : {};
      const i = prev.findIndex(
        (c) =>
          !c.digital &&
          c.row.productUnitId === currentRow.productUnitId &&
          serializeRecipeSelectionsKey(currentRow.isService ? c.recipeSelections : undefined) === selKey,
      );
      if (i >= 0) {
        const next = [...prev];
        const { recipeSelections: _oldSel, ...existingBase } = next[i];
        const updated: CartItem = {
          ...existingBase,
          row: currentRow,
          qty: existingBase.qty + 1,
          ...(safeSelections ? { recipeSelections: safeSelections } : {}),
        };
        next.splice(i, 1);
        next.unshift(updated);
        return { ...couponReset, cart: next, selId: lineIdOf(next[0]) };
      }
      const nextCustomId = safeSelections ? nextCartLineId(prev) : undefined;
      const inserted: CartItem = {
        row: currentRow,
        qty: 1,
        ...(safeSelections ? { recipeSelections: safeSelections, customLineId: nextCustomId } : {}),
      };
      return { ...couponReset, cart: [inserted, ...prev], selId: lineIdOf(inserted) };
    });
    onAdded();
  }

  function addOrPromptRow(row: PosRow) {
    const customLines = customizableLinesByVariantId.get(Number(row.variantId));
    if (row.isService && customLines?.length) {
      setPicker({ row: { ...row, branchId: row.branchId ?? branchId }, lines: customLines, quantity: 1 });
      return;
    }
    commitCartRow(row);
  }

  function openForCartItem(item: CartItem) {
    if (item.digital || !item.row.isService) return;
    const customLines = customizableLinesByVariantId.get(Number(item.row.variantId));
    if (!customLines?.length) return;
    setPicker({
      row: item.row,
      lines: customLines,
      editingLineId: lineIdOf(item),
      initialSelections: item.recipeSelections,
      quantity: item.qty,
    });
  }

  function confirmPicker(selections: RecipeLineSelectionWithMeta[]) {
    if (!picker) return;
    if (picker.editingLineId != null) {
      const editingId = picker.editingLineId;
      patchActive((tab) => ({
        ...(tab.couponCode
          ? { couponCode: null, couponLabel: null, couponFreeShippingPromo: null }
          : {}),
        cart: resetCouponItems(tab.cart).map((c) =>
          lineIdOf(c) === editingId ? { ...c, recipeSelections: selections } : c,
        ),
      }));
    } else {
      commitCartRow(picker.row, selections);
    }
    setPicker(null);
  }

  return {
    customizableVariantIds,
    picker,
    closePicker: () => setPicker(null),
    addOrPromptRow,
    openForCartItem,
    confirmPicker,
  };
}
