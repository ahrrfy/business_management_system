/**
 * SalesReturnPortal — المنفذ الأول: مرتجعات المبيعات (العملاء والتجزئة)
 *
 * يشمل:
 *  - مسح الباركود السريع وسلة المنتجات التفاعلية
 *  - الفاتورة الأصلية (اختيارية) مع زر فحص
 *  - العميل المرتبط بـ CRM (ذكي واختياري)
 *  - المسار المخزني للصنف: رجوع للرف (Restock) أو تالف مسجل خسارة (Damaged)
 *  - طرق الاسترداد المالي: نقدي (درج الكاشير)، بطاقة، أو رصيد متجر
 *  - طباعة حرارية فورية 80مم/58مم
 */
import { useEffect, useMemo } from "react";
import { isDeadInvoiceStatus } from "@shared/invoiceStatus";
import { D, moneyInput, round2 } from "@/lib/money";
import Decimal from "decimal.js";
import { SALES_RETURN_TREASURY_CHOICE } from "./salesReturnPortalTypes";
import type { useSalesReturnState } from "./useSalesReturnState";
export function useSalesReturnSettlement(
  ctx: Pick<
    ReturnType<typeof useSalesReturnState>,
    | "salesCart"
    | "salesRefundMethod"
    | "setSalesRefundMethod"
    | "splitCardAmount"
    | "setSplitCardAmount"
    | "splitCashAmount"
    | "setSplitCashAmount"
    | "openDrawers"
    | "selectedShiftId"
    | "inspectedInvoice"
    | "invoiceState"
  >,
) {
  const {
    salesCart,
    salesRefundMethod,
    splitCardAmount,
    setSplitCardAmount,
    splitCashAmount,
    setSplitCashAmount,
    openDrawers,
    selectedShiftId,
    inspectedInvoice,
    invoiceState,
  } = ctx;

  const goodsCart = useMemo(
    () => salesCart.filter((i) => i.extraChargeId == null),
    [salesCart],
  );
  const extraCart = useMemo(
    () => salesCart.filter((i) => i.extraChargeId != null),
    [salesCart],
  );

  const salesTotal = useMemo(() => {
    const remainingItems =
      inspectedInvoice?.items.filter((item) => item.remainingQuantity > 0) ??
      [];
    const remainingExtras =
      inspectedInvoice?.extraCharges?.lines.filter((ch) =>
        D(ch.remainingAmount).gt(0),
      ) ?? [];
    const completesInvoice =
      (remainingItems.length > 0 || remainingExtras.length > 0) &&
      goodsCart.length === remainingItems.length &&
      extraCart.length === remainingExtras.length &&
      remainingItems.every((item) => {
        const selected = goodsCart.find(
          (line) => line.invoiceItemId === item.invoiceItemId,
        );
        return (
          selected != null &&
          selected.quantity === item.remainingQuantity &&
          moneyInput(selected.unitPrice).eq(
            item.effectiveUnitPrice || item.unitPrice,
          )
        );
      }) &&
      remainingExtras.every((ch) => {
        const selected = extraCart.find(
          (line) => line.extraChargeId === ch.chargeId,
        );
        return (
          selected != null &&
          moneyInput(selected.unitPrice).eq(ch.remainingAmount)
        );
      });
    if (completesInvoice)
      return round2(D(inspectedInvoice!.remainingInvoiceTotal)).toNumber();
    const goodsSum = goodsCart.reduce((sum, item) => {
      const matchedInvItem = inspectedInvoice?.items.find((it) =>
        item.invoiceItemId
          ? it.invoiceItemId === item.invoiceItemId
          : it.variantId === item.variantId,
      );
      if (
        matchedInvItem &&
        item.quantity === matchedInvItem.remainingQuantity &&
        matchedInvItem.remainingLineTotal != null &&
        moneyInput(item.unitPrice || "0").eq(
          D(
            matchedInvItem.effectiveUnitPrice ||
              matchedInvItem.unitPrice ||
              0,
          ),
        )
      ) {
        return sum.plus(D(matchedInvItem.remainingLineTotal));
      }
      return sum.plus(round2(moneyInput(item.unitPrice).times(item.quantity)));
    }, D(0));
    const extraSum = extraCart.reduce(
      (sum, item) => sum.plus(round2(moneyInput(item.unitPrice))),
      D(0),
    );
    return round2(goodsSum.plus(extraSum)).toNumber();
  }, [goodsCart, extraCart, inspectedInvoice]);

  const hasIncompletePrice = salesCart.some(
    (item) => !/^\d+(\.\d{1,2})?$/.test(item.unitPrice),
  );

  const salesTotalPieces = useMemo(() => {
    return goodsCart.reduce((sum, item) => sum + item.quantity, 0);
  }, [goodsCart]);

  const usesTreasury = selectedShiftId === SALES_RETURN_TREASURY_CHOICE;

  const selectedDrawer = useMemo(() => {
    if (usesTreasury) return null;
    return openDrawers.find((d) => d.shiftId === selectedShiftId) ?? null;
  }, [openDrawers, selectedShiftId, usesTreasury]);

  const autoDebtOffsetPortion = useMemo(() => {
    if (!inspectedInvoice) return 0;
    if (inspectedInvoice.extraCharges) {
      const extraLinesById = new Map(
        inspectedInvoice.extraCharges.lines.map((l) => [l.chargeId, l]),
      );
      const extraOffset = extraCart.reduce((acc, item) => {
        const line = extraLinesById.get(item.extraChargeId ?? -1);
        if (!line) return acc;
        const cap = D(line.unpaidRemaining).plus(D(line.unremittedCourierRemaining));
        return acc.plus(Decimal.min(moneyInput(item.unitPrice), cap));
      }, D(0));
      const extraTotalValue = extraCart.reduce(
        (acc, item) => acc.plus(moneyInput(item.unitPrice)),
        D(0),
      );
      const goodsReturnPortion = Decimal.max(0, D(salesTotal).minus(extraTotalValue));
      const totalCreditCap = Decimal.max(
        0,
        D(
          inspectedInvoice.maxCreditOffsetAmount ??
            inspectedInvoice.unpaidAmount ??
            "0",
        ),
      );
      const goodsCreditCap = Decimal.max(
        0,
        totalCreditCap
          .minus(D(inspectedInvoice.extraCharges.unpaidRemaining ?? "0"))
          .minus(D(inspectedInvoice.extraCharges.unremittedCourierRemaining ?? "0")),
      );
      return round2(
        Decimal.min(goodsReturnPortion, goodsCreditCap).plus(extraOffset),
      ).toNumber();
    }
    const unpaidD = Decimal.max(
      0,
      D(
        inspectedInvoice.maxCreditOffsetAmount ??
          inspectedInvoice.unpaidAmount ??
          "0",
      ),
    );
    return round2(Decimal.min(D(salesTotal), unpaidD)).toNumber();
  }, [inspectedInvoice, salesTotal, extraCart]);

  const effectiveCashOrCardRefund = useMemo(() => {
    if (!inspectedInvoice) return salesTotal;
    return round2(Decimal.max(0, D(salesTotal).minus(autoDebtOffsetPortion))).toNumber();
  }, [inspectedInvoice, salesTotal, autoDebtOffsetPortion]);

  const sourcePaidAmount =
    invoiceState.data?.sourcePaidAmountIqd ??
    inspectedInvoice?.sourcePaidAmountIqd;

  const actuallyUnpaid =
    sourcePaidAmount != null && D(sourcePaidAmount).isZero();

  const noCashRequired =
    inspectedInvoice != null &&
    salesRefundMethod !== "STORE_CREDIT" &&
    (salesRefundMethod === "CREDIT_OFFSET" ||
      effectiveCashOrCardRefund <= 0 ||
      actuallyUnpaid);

  const settlementMethod = noCashRequired ? "CREDIT_OFFSET" : salesRefundMethod;

  const creditOffsetCap =
    inspectedInvoice?.maxCreditOffsetAmount ??
    inspectedInvoice?.unpaidAmount ??
    "0";

  const noCashNoAccount =
    noCashRequired && inspectedInvoice?.customerId == null;

  const cashRefundCapNum = Number(inspectedInvoice?.cashRefundCap ?? 0);
  const cardRefundCapNum = Number(inspectedInvoice?.cardRefundCap ?? 0);
  const canSplitRefund =
    inspectedInvoice != null && cashRefundCapNum > 0 && cardRefundCapNum > 0;

  useEffect(() => {
    if (salesRefundMethod !== "SPLIT") return;
    const totalToSplit = round2(D(effectiveCashOrCardRefund));
    const defaultCard = round2(Decimal.min(totalToSplit, D(cardRefundCapNum)));
    const defaultCash = round2(Decimal.max(0, totalToSplit.minus(defaultCard)));
    setSplitCardAmount(defaultCard.toFixed(2).replace(/\.00$/, ""));
    setSplitCashAmount(defaultCash.toFixed(2).replace(/\.00$/, ""));
  }, [salesRefundMethod, effectiveCashOrCardRefund, cardRefundCapNum, setSplitCardAmount, setSplitCashAmount]);

  const requiredCashForDrawer =
    salesRefundMethod === "SPLIT"
      ? Number(splitCashAmount || 0)
      : effectiveCashOrCardRefund;

  const isInsufficientCash = useMemo(() => {
    if (salesRefundMethod !== "CASH" && salesRefundMethod !== "SPLIT") return false;
    if (requiredCashForDrawer <= 0) return false;
    if (usesTreasury) {
      return (
        inspectedInvoice?.treasuryCash != null &&
        D(inspectedInvoice.treasuryCash).lt(requiredCashForDrawer)
      );
    }
    return (
      selectedDrawer != null &&
      (selectedDrawer.expectedCash != null
        ? D(selectedDrawer.expectedCash).lt(requiredCashForDrawer)
        : (selectedDrawer as { sufficient?: boolean }).sufficient === false)
    );
  }, [
    salesRefundMethod,
    usesTreasury,
    inspectedInvoice?.treasuryCash,
    selectedDrawer,
    requiredCashForDrawer,
  ]);

  const isOverInvoiceLimit = useMemo(() => {
    if (!inspectedInvoice) return false;
    if (salesRefundMethod === "STORE_CREDIT") {
      return D(salesTotal).gt(D(inspectedInvoice.remainingInvoiceTotal || 0));
    }
    if (noCashRequired) {
      return D(salesTotal).gt(creditOffsetCap);
    }
    if (D(inspectedInvoice.paidAmount || 0).lte(0)) {
      return salesTotal > 0;
    }
    if (salesTotal > 0 && effectiveCashOrCardRefund <= 0) {
      return true;
    }
    return (
      D(salesTotal).gt(D(inspectedInvoice.remainingInvoiceTotal || 0)) ||
      D(effectiveCashOrCardRefund).gt(D(inspectedInvoice.maxRefundable || 0))
    );
  }, [
    inspectedInvoice,
    salesTotal,
    salesRefundMethod,
    effectiveCashOrCardRefund,
    noCashRequired,
    creditOffsetCap,
  ]);

  const isInvoiceFullyReturned = useMemo(() => {
    if (!inspectedInvoice) return false;
    const hasRemainingExtras = Boolean(inspectedInvoice.extraCharges?.hasRemaining);
    return (
      inspectedInvoice.isFullyReturned === true ||
      inspectedInvoice.isDead === true ||
      (isDeadInvoiceStatus(inspectedInvoice.status) &&
        !(inspectedInvoice.status === "RETURNED" && hasRemainingExtras)) ||
      Number(inspectedInvoice.remainingInvoiceTotal || 0) <= 0
    );
  }, [inspectedInvoice]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== "F2") return;
      e.preventDefault();
      const el = document.querySelector<HTMLInputElement>(
        "input[data-product-search='1']",
      );
      el?.focus();
      el?.select();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return {
    salesTotal,
    hasIncompletePrice,
    salesTotalPieces,
    selectedDrawer,
    autoDebtOffsetPortion,
    effectiveCashOrCardRefund,
    sourcePaidAmount,
    actuallyUnpaid,
    noCashRequired,
    settlementMethod,
    creditOffsetCap,
    noCashNoAccount,
    isInsufficientCash,
    isOverInvoiceLimit,
    isInvoiceFullyReturned,
  };
}
