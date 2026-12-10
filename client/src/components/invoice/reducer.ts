/**
 * Pure reducer for the invoice editor.
 * Mirrors `_design-bundle/project/invoice-app.jsx#invoiceReducer` with TS types.
 */
import { baghdadTodayYmd } from "@shared/hr";
import { serializeRecipeSelectionsKey } from "@shared/recipeVariantSelection";
import { INVOICE_TYPES, type InvoiceAction, type InvoiceLine, type InvoiceState, type InvoiceType } from "./types";

function canMergeInvoiceLines(left: InvoiceLine, right: InvoiceLine): boolean {
  return (
    !left.digital &&
    !right.digital &&
    left.productUnitId === right.productUnitId &&
    Boolean(left.isGift) === Boolean(right.isGift) &&
    serializeRecipeSelectionsKey(left.recipeSelections) ===
      serializeRecipeSelectionsKey(right.recipeSelections)
  );
}

function generateInvoiceNumber(prefix: string): string {
  const d = new Date();
  const y = String(d.getFullYear()).slice(-2);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const seq = String(Math.floor(Math.random() * 9000) + 1000);
  return `${prefix}-${y}${m}-${seq}`;
}

function todayStr(): string {
  return baghdadTodayYmd();
}

export function createInitialState(type: InvoiceType, branchId = 1): InvoiceState {
  const info = INVOICE_TYPES[type];
  return {
    invoiceNumber: generateInvoiceNumber(info.prefix),
    date: todayStr(),
    entityId: null,
    branchId,
    tier: "RETAIL",
    paymentTerms: "CASH",
    paymentMethod: "CASH",
    dueDate: "",
    expectedDeliveryDate: "",
    currency: "IQD",
    supplierInvoiceTotal: "",
    agreedRate: "",
    salesRepId: "",
    refInvoice: "",
    poReference: "",
    validUntil: "",
    notes: "",
    terms: "",
    globalDiscount: "0",
    globalDiscountType: "percent",
    shipping: "",
    shippingFree: false,
    shippingFundingSource: type === "PURCHASE" ? "DRAWER" : "ACCRUAL",
    otherExpenses: "",
    paidAmount: "",
    taxEnabled: false,
    taxRatePercent: "0",
    items: [],
  };
}

export function invoiceReducer(state: InvoiceState, action: InvoiceAction): InvoiceState {
  switch (action.type) {
    case "REPLACE_STATE":
      return action.state;

    case "SET_FIELD":
      if (Object.is(state[action.field], action.value)) {
        return state;
      }
      if (action.field === "branchId" && action.value !== state.branchId) {
        return {
          ...state,
          branchId: action.value as number,
          items: state.items.map(({
            availableBase: _available,
            reservedBase: _reserved,
            stockBranchId: _stockBranch,
            ...item
          }) => item),
        };
      }
      return { ...state, [action.field]: action.value } as InvoiceState;

    case "SET_TIER_PRICES":
      return {
        ...state,
        tier: action.tier,
        items: state.items.map((item) => {
          // السعر الرقميّ لقطة إصدار مؤكَّدة؛ تغيير فئة السعر لا يعيد تسعير كرتٍ سبق تأكيده.
          if (item.digital) return item;
          const resolved = action.pricesByUnitId[item.productUnitId];
          return resolved === undefined
            ? item
            : { ...item, price: resolved.price, referencePrice: resolved.price, priceSource: resolved.priceSource };
        }),
      };

    case "SET_ENTITY_PRICES":
      return {
        ...state,
        entityId: action.id,
        ...(action.tier ? { tier: action.tier } : {}),
        items: state.items.map((item) => {
          if (item.digital) return item;
          const resolved = action.pricesByUnitId[item.productUnitId];
          return resolved === undefined
            ? item
            : { ...item, price: resolved.price, referencePrice: resolved.price, priceSource: resolved.priceSource };
        }),
      };

    case "SET_STOCK_SNAPSHOTS": {
      if (state.items.length === 0) return state;
      const queriedSet =
        action.queriedUnitIds == null
          ? null
          : action.queriedUnitIds instanceof Set
            ? action.queriedUnitIds
            : new Set(action.queriedUnitIds);
      let anyChanged = false;
      const nextItems = state.items.map((item) => {
        if (queriedSet && !queriedSet.has(item.productUnitId)) {
          return item;
        }
        const snapshot = action.snapshotsByUnitId[item.productUnitId];
        const nextStockBase = snapshot ? snapshot.stockBase : 0;
        const nextStockBranchId = snapshot
          ? snapshot.stockBranchId
          : (action.effectiveBranchId ?? state.branchId);
        const nextReservedBase = snapshot ? snapshot.reservedBase : 0;
        const nextAvailableBase = snapshot ? snapshot.availableBase : 0;
        const nextIsService = snapshot ? snapshot.isService : Boolean(item.isService);
        const nextAllowBackorder = snapshot ? snapshot.allowBackorder : Boolean(item.allowBackorder);

        if (
          item.stockBase === nextStockBase &&
          item.stockBranchId === nextStockBranchId &&
          item.reservedBase === nextReservedBase &&
          item.availableBase === nextAvailableBase &&
          item.isService === nextIsService &&
          item.allowBackorder === nextAllowBackorder
        ) {
          return item;
        }
        anyChanged = true;
        return {
          ...item,
          stockBase: nextStockBase,
          stockBranchId: nextStockBranchId,
          reservedBase: nextReservedBase,
          availableBase: nextAvailableBase,
          isService: nextIsService,
          allowBackorder: nextAllowBackorder,
        };
      });
      return anyChanged ? { ...state, items: nextItems } : state;
    }

    case "MARK_STOCK_STALE": {
      if (state.items.length === 0) return state;
      const hasFreshFields = state.items.some(
        (item) =>
          item.availableBase !== undefined ||
          item.reservedBase !== undefined ||
          item.stockBranchId !== undefined,
      );
      if (!hasFreshFields) return state;
      return {
        ...state,
        items: state.items.map(({
          availableBase: _available,
          reservedBase: _reserved,
          stockBranchId: _stockBranch,
          ...item
        }) => item),
      };
    }

    case "SET_ENTITY":
      return {
        ...state,
        entityId: action.id,
        ...(action.tier ? { tier: action.tier } : {}),
      };

    case "ADD_ITEM": {
      // كل كرتٍ رقميّ مثيل مستقل (مرجع/طالب/نسخة سعر)، ولو اتحد productUnitId.
      if (action.item.digital) {
        return { ...state, items: [...state.items, { ...action.item, qty: 1 }] };
      }
      const existing = state.items.findIndex((i) =>
        canMergeInvoiceLines(i, action.item),
      );
      if (existing >= 0) {
        const items = [...state.items];
        items[existing] = { ...items[existing], qty: items[existing].qty + 1 };
        return { ...state, items };
      }
      return { ...state, items: [...state.items, action.item] };
    }

    case "ADD_ITEMS": {
      // الأصناف العادية فقط تُدمج. البطاقة الرقمية تبقى سطراً بكمية 1 لكل إصدار فعليّ.
      const items = [...state.items];
      for (const newItem of action.items) {
        if (newItem.digital) {
          items.push({ ...newItem, qty: 1 });
          continue;
        }
        const ix = items.findIndex((i) => canMergeInvoiceLines(i, newItem));
        if (ix >= 0) items[ix] = { ...items[ix], qty: items[ix].qty + newItem.qty };
        else items.push(newItem);
      }
      return { ...state, items };
    }

    case "UPDATE_ITEM": {
      // لا يتحول مثيل كرتٍ واحد إلى كمية مجمّعة ولا ينفصل سعره عن نسخة السعر المؤكدة.
      if (state.items[action.idx]?.digital && (action.field === "qty" || action.field === "price")) {
        return state;
      }
      const items = [...state.items];
      items[action.idx] = { ...items[action.idx], [action.field]: action.value };
      return { ...state, items };
    }

    case "REMOVE_ITEM":
      return { ...state, items: state.items.filter((_, i) => i !== action.idx) };

    case "CLEAR_ITEMS":
      return { ...state, items: [] };

    case "RESET":
      return createInitialState(action.invoiceType, state.branchId);

    default:
      return state;
  }
}
