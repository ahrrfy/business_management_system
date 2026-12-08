import { D } from "@/lib/money";
import type {
  CheckoutChargesInput,
  CheckoutReceiptAllocation,
  InvoiceExtraChargesSummary,
} from "@shared/checkoutCharges";
import type {PosPaymentLegDraft} from "./posShared";

/** Confirmed charge-only tenders are consumed and cannot remain on the next checkout. */
export function clearedChargeOnlyTender(channel:"POS"):{payInput:string;paymentRef:string;externalPayment:null;paymentLegs:PosPaymentLegDraft[]};
export function clearedChargeOnlyTender(channel:"PRINT_POS"):{payInput:string;paymentRef:string;externalPayment:null;splitMode:false;splitLegs:PosPaymentLegDraft[]};
export function clearedChargeOnlyTender(channel:"POS"|"PRINT_POS"):object{
  const common={payInput:"",paymentRef:"",externalPayment:null};
  return channel==="POS"?{...common,paymentLegs:[]}:{...common,splitMode:false as const,splitLegs:[]};
}

/** Extras require a real goods leg even when all COD goods are payable later. */
export function checkoutGoodsTenderAmount(input:{extraCharges?:CheckoutChargesInput;method:string;paidAmount:string;codMode:boolean;fallbackAmount:string}){
  const paid=D(input.paidAmount);
  return checkoutExtraTotal(input.extraCharges).gt(0)&&input.method==="CASH"&&(input.codMode||paid.gt(0))
    ?paid.toFixed(2):input.fallbackAmount;
}
export function checkoutExtraTotal(input?: CheckoutChargesInput) {
  return [
    ...(input?.serviceCharges ?? []),
    ...(input?.approvedChargeAllocations ?? []),
  ].reduce((sum, row) => sum.plus(/^\d+(\.\d{0,2})?$/.test(row.amount)?D(row.amount):D(0)), D(0));
}

const STRICT_MONEY_RE = /^\d{1,13}(\.\d{1,2})?$/;

export function validateCheckoutExtraCharges(input?: CheckoutChargesInput): string | null {
  for (const row of input?.serviceCharges ?? []) {
    const desc = row.description.trim();
    const amt = row.amount.trim();
    if (!desc) return "أدخل بيان الخدمة الإضافية أو احذف السطر الفارغ";
    if (!STRICT_MONEY_RE.test(amt) || !D(amt).gt(0))
      return `أدخل مبلغاً موجباً صحيحاً للخدمة «${desc}»`;
  }
  for (const row of input?.approvedChargeAllocations ?? []) {
    const amt = row.amount.trim();
    if (!STRICT_MONEY_RE.test(amt) || !D(amt).gt(0))
      return `مبلغ التخصيص CHG-${row.chargeId} غير صالح`;
  }
  return null;
}

export function extractExtraChargeLines(
  input?: CheckoutChargesInput,
): Array<{ description: string; amount: string }> {
  return [
    ...(input?.serviceCharges ?? [])
      .filter((r) => r.description.trim() && STRICT_MONEY_RE.test(r.amount.trim()) && D(r.amount.trim()).gt(0))
      .map((r) => ({ description: r.description.trim(), amount: D(r.amount.trim()).toFixed(2) })),
    ...(input?.approvedChargeAllocations ?? [])
      .filter((r) => STRICT_MONEY_RE.test(r.amount.trim()) && D(r.amount.trim()).gt(0))
      .map((r) => ({ description: `أجر معتمد CHG-${r.chargeId}`, amount: D(r.amount.trim()).toFixed(2) })),
  ];
}

export function buildPrintedExtraCharges(
  input?: CheckoutChargesInput,
  checkoutReceipts?: CheckoutReceiptAllocation[] | null,
): InvoiceExtraChargesSummary | null {
  const totalD = checkoutExtraTotal(input);
  if (!totalD.gt(0)) return null;
  const payments = (checkoutReceipts ?? [])
    .filter((r) => (r.kind === "SERVICE" || r.kind === "CHARGE") && D(r.amount || 0).gt(0))
    .map((r) => ({
      method: r.method,
      amount: D(r.amount).toFixed(2),
      reference: r.reference ?? null,
      paymentIndex: r.paymentIndex,
    }));
  return {
    total: totalD.toFixed(2),
    lines: extractExtraChargeLines(input),
    ...(payments.length > 0 ? { payments } : {}),
  };
}

/**
 * Splits a combined cashier tender input (`payInput` = goods + extra charges)
 * into the goods-only tender share and extra-charge share using Decimal math.
 * Prevents double-counting in `checkoutTenderGroups` and rejects underpaid extras.
 */
export function splitCombinedCashierPaid(input: {
  payInput: string;
  extraCharges?: CheckoutChargesInput;
  goodsDue: string | number;
  codMode?: boolean;
}) {
  const extraD = checkoutExtraTotal(input.extraCharges);
  const goodsDueD = D(input.goodsDue || 0);
  const combinedDueD = goodsDueD.plus(extraD);
  const trimmed = input.payInput.trim();
  const hasExplicit = trimmed !== "";
  const parseExplicitD = (raw: string) => {
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) return D(0);
    return D(raw);
  };
  if (!extraD.gt(0)) {
    const goodsTenderD = hasExplicit
      ? parseExplicitD(trimmed)
      : input.codMode
        ? D(0)
        : goodsDueD;
    return { goodsTenderD, extraD, combinedDueD, hasExplicit, underpaidExtra: false };
  }
  if (!hasExplicit) {
    const goodsTenderD = input.codMode ? D(0) : goodsDueD;
    return { goodsTenderD, extraD, combinedDueD, hasExplicit: false, underpaidExtra: false };
  }
  const combinedD = parseExplicitD(trimmed);
  if (combinedD.lt(extraD)) {
    return { goodsTenderD: D(0), extraD, combinedDueD, hasExplicit: true, underpaidExtra: true };
  }
  return {
    goodsTenderD: combinedD.minus(extraD),
    extraD,
    combinedDueD,
    hasExplicit: true,
    underpaidExtra: false,
  };
}

export const UNDERPAID_EXTRA_CHARGES_ERROR =
  "المبلغ المقبوض لا يغطي الأجور الإضافية الفورية؛ يجب قبض الأجور كاملة الآن";
export function checkoutExtraPayload(input?: CheckoutChargesInput) {
  const amount = checkoutExtraTotal(input);
  return amount.gt(0)
    ? {
        serviceCharges: input?.serviceCharges ?? [],
        approvedChargeAllocations: input?.approvedChargeAllocations ?? [],
        chargePayments: [{ paymentIndex: 0, amount: amount.toFixed(2) }],
      }
    : {};
}

/** Charge-only split amounts are actual tender, with change restricted to CASH. */
export function buildChargeOnlyTender(input:CheckoutChargesInput|undefined,legs:Array<{method:"CASH"|"CARD"|"TRANSFER"|"WALLET";amount:string;externalPaymentAttemptId?:number|null;externalPaymentDeviceId?:string|null}>){
  const total=checkoutExtraTotal(input);
  if(!total.gt(0)||!legs.length||legs.length>10)throw new Error("حدد أجوراً موجبة ودفعات قبض صحيحة");
  const amounts=legs.map(leg=>{if(!/^\d+(\.\d{1,2})?$/.test(leg.amount)||!D(leg.amount).gt(0))throw new Error("مبلغ كل دفعة قبض يجب أن يكون موجباً");return D(leg.amount);});
  const tendered=amounts.reduce((sum,amount)=>sum.plus(amount),D(0));
  const nonCash=legs.reduce((sum,leg,index)=>leg.method==="CASH"?sum:sum.plus(amounts[index]),D(0));
  if(tendered.lt(total))throw new Error("الأجور الفورية تحتاج قبض قيمتها كاملة؛ أكمل مبلغ القبض أولاً");
  if(nonCash.gt(total))throw new Error("القبض غير النقدي يتجاوز قيمة الأجور؛ الباقي يخرج من النقد فقط");
  let cashLeft=total.minus(nonCash);
  const chargePayments:Array<{paymentIndex:number;amount:string}>=[];
  const payments=legs.map((leg,paymentIndex)=>{
    const raw=amounts[paymentIndex],applied=leg.method==="CASH"?(raw.gt(cashLeft)?cashLeft:raw):raw;
    if(leg.method==="CASH")cashLeft=cashLeft.minus(applied);
    if(applied.gt(0))chargePayments.push({paymentIndex,amount:applied.toFixed(2)});
    return {...leg,amount:raw.minus(applied).toFixed(2)};
  });
  return {payments,chargePayments};
}
