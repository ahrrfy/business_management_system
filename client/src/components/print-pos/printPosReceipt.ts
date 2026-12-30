import type {Receipt} from "@/components/pos/posShared";
import type {PaymentMethod} from "./PrintPosCheckout";
import {fmtBaghdadDate,fmtBaghdadDateTime,fmtBaghdadTime} from "@/lib/date";
import {METHOD_LABEL} from "@/lib/paymentMethod";
import {buildPrintedExtraCharges} from "@/components/pos/checkoutExtraAmounts";
import type {SavedCheckout} from "@/components/pos/useCashierExtraCharges";
export type PrintReceiptSnapshot={
  tabId?:number;
  extraChargesSnapshot?:import("@shared/checkoutCharges").CheckoutChargesInput;
  lines:Receipt["lines"];customerName?:string;customerPhone?:string;method:PaymentMethod|"MIXED";methodLabel?:string;paymentMode?:"COD"|"CREDIT"|"PREPAID"|null;paymentLegs?:Receipt["paymentLegs"];
  cashTotal:number;rawTotal:number;invoiceDiscount?:number;cashRounding:number;received:number;change:number;credit:number;isCredit:boolean;
};
export function buildPrintPosReceipt(input:{invoiceId:number;invoiceNumber:string;shiftId?:number|null},snapshot:PrintReceiptSnapshot|null,cashierName:string|undefined,currentShiftId:number|null,completedCheckout?:SavedCheckout|null):Receipt{
  const now=new Date();
  const printedExtra=buildPrintedExtraCharges(snapshot?.extraChargesSnapshot,completedCheckout?.result.checkoutReceipts);
  return {
    invoiceId:input.invoiceId,invoiceNumber:input.invoiceNumber,num:input.invoiceNumber,
    date:fmtBaghdadDateTime(now),printDate:fmtBaghdadDate(now),printTime:fmtBaghdadTime(now),cashierName,customerName:snapshot?.customerName,customerPhone:snapshot?.customerPhone,
    shiftId:input.shiftId??currentShiftId,
    lines:(snapshot?.lines??[]).map(line=>({...line})),subtotal:snapshot?.rawTotal??snapshot?.cashTotal??0,
    ...(snapshot?.invoiceDiscount&&snapshot.invoiceDiscount>0?{invoiceDiscount:snapshot.invoiceDiscount}:{}),
    cashRounding:snapshot?.cashRounding,total:snapshot?.cashTotal??0,received:snapshot?.received??0,change:snapshot?.change??0,
    credit:snapshot?.credit??0,method:snapshot?.methodLabel??METHOD_LABEL[snapshot?.method??"CASH"],methodCode:snapshot?.method,paymentLegs:snapshot?.paymentLegs,isCredit:snapshot?.isCredit??false,paymentMode:snapshot?.paymentMode??null,
    ...(printedExtra?{extraCharges:printedExtra,extraCheckout:completedCheckout??null}:{}),
  };
}
