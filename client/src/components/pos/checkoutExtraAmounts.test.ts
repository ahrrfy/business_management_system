import {describe,expect,it} from "vitest";
import {buildChargeOnlyTender,clearedChargeOnlyTender,checkoutGoodsTenderAmount,checkoutExtraPayload,resolveReceptionUpfrontExtra,splitCombinedCashierPaid,validateCheckoutExtraCharges,extractExtraChargeLines} from "./checkoutExtraAmounts";
const service={serviceCharges:[{description:"تغليف",amount:"3000"}]};
describe("charge-only actual tender mapping",()=>{
  it("completed POS charge-only split removes consumed proof legs before the next checkout",()=>{
    const tab={paymentLegs:[{method:"CARD",externalPayment:{attemptId:81,state:"CONFIRMED"}}],payInput:"3000",paymentRef:"BANK-81",externalPayment:{attemptId:81,state:"CONFIRMED"}};
    expect({...tab,...clearedChargeOnlyTender("POS")}).toEqual({paymentLegs:[],payInput:"",paymentRef:"",externalPayment:null});
  });
  it("completed PRINT_POS charge-only split leaves split mode and removes consumed proof legs",()=>{
    const tab={splitMode:true,splitLegs:[{method:"CARD",externalPayment:{attemptId:81,state:"CONFIRMED"}}],payInput:"3000",paymentRef:"BANK-81",externalPayment:{attemptId:81,state:"CONFIRMED"}};
    expect({...tab,...clearedChargeOnlyTender("PRINT_POS")}).toEqual({splitMode:false,splitLegs:[],payInput:"",paymentRef:"",externalPayment:null});
  });
  it("COD with zero goods collected keeps an explicit zero leg and the full separate service allocation",()=>{
    const extraPayload = checkoutExtraPayload(service) as {
      serviceCharges?: Array<{ description: string; amount: string }>;
      chargePayments?: Array<{ paymentIndex: number; amount: string }>;
    };
    const payload={...extraPayload,payment:{method:"CASH",amount:checkoutGoodsTenderAmount({extraCharges:service,method:"CASH",paidAmount:"0",codMode:true,fallbackAmount:"50000.00"})}};
    expect(payload.payment).toEqual({method:"CASH",amount:"0.00"});
    expect(payload.chargePayments).toEqual([{paymentIndex:0,amount:"3000.00"}]);
    expect(payload.serviceCharges).toEqual(service.serviceCharges);
  });
  it("preserves explicit COD part-payment and ordinary cash full-payment defaults",()=>{
    const input={extraCharges:service,method:"CASH",paidAmount:"0",codMode:true,fallbackAmount:"50000.00"};
    expect(checkoutGoodsTenderAmount({...input,paidAmount:"2000"})).toBe("2000.00");
    expect(checkoutGoodsTenderAmount({...input,codMode:false})).toBe("50000.00");
  });
  it("keeps CARD and CASH independently and returns cash change once",()=>{
    const result=buildChargeOnlyTender(service,[{method:"CARD",amount:"1500",externalPaymentAttemptId:81,externalPaymentDeviceId:"TERMINAL"},{method:"CASH",amount:"2000"}]);
    expect(result.payments).toEqual([{method:"CARD",amount:"0.00",externalPaymentAttemptId:81,externalPaymentDeviceId:"TERMINAL"},{method:"CASH",amount:"500.00"}]);
    expect(result.chargePayments).toEqual([{paymentIndex:0,amount:"1500.00"},{paymentIndex:1,amount:"1500.00"}]);
  });
  it("never turns an underpaid service into a fully paid cash receipt",()=>{
    expect(()=>buildChargeOnlyTender(service,[{method:"CASH",amount:"1000"}])).toThrow(/كاملة/);
  });
  it("never returns noncash overpayment as cash",()=>{
    expect(()=>buildChargeOnlyTender(service,[{method:"CARD",amount:"4000",externalPaymentAttemptId:81}])).toThrow(/غير النقدي/);
  });
  it("keeps two actual bank operations rather than inventing a drawer leg",()=>{
    const result=buildChargeOnlyTender(service,[{method:"CARD",amount:"1000",externalPaymentAttemptId:81},{method:"TRANSFER",amount:"2000",externalPaymentAttemptId:82}]);
    expect(result.payments.map(row=>row.method)).toEqual(["CARD","TRANSFER"]);
    expect(result.chargePayments.map(row=>row.amount)).toEqual(["1000.00","2000.00"]);
  });
  it("splits combined cashier payInput without double-counting goods and extra charges",()=>{
    const full = splitCombinedCashierPaid({ payInput: "13000", extraCharges: service, goodsDue: "10000" });
    expect(full.underpaidExtra).toBe(false);
    expect(full.goodsTenderD.toFixed(2)).toBe("10000.00");
    expect(full.combinedDueD.toFixed(2)).toBe("13000.00");

    const blankDefault = splitCombinedCashierPaid({ payInput: "", extraCharges: service, goodsDue: "10000" });
    expect(blankDefault.underpaidExtra).toBe(false);
    expect(blankDefault.goodsTenderD.toFixed(2)).toBe("10000.00");

    const partialNormal = splitCombinedCashierPaid({ payInput: "2000", extraCharges: service, goodsDue: "10000" });
    expect(partialNormal.underpaidExtra).toBe(false);
    expect(partialNormal.splitMode).toBe("PARTIAL_UPFRONT");
    expect(partialNormal.goodsTenderD.toFixed(2)).toBe("1538.46");
    expect(partialNormal.extraTenderD.toFixed(2)).toBe("461.54");
    expect(partialNormal.remainingGoodsD.toFixed(2)).toBe("8461.54");
    expect(partialNormal.remainingExtraD.toFixed(2)).toBe("2538.46");

    const chargeOnlyUnderpaid = splitCombinedCashierPaid({ payInput: "2000", extraCharges: service, goodsDue: "0" });
    expect(chargeOnlyUnderpaid.underpaidExtra).toBe(true);
    expect(chargeOnlyUnderpaid.goodsTenderD.toFixed(2)).toBe("0.00");

    const chargeOnlyExact = splitCombinedCashierPaid({ payInput: "3000", extraCharges: service, goodsDue: "0" });
    expect(chargeOnlyExact.underpaidExtra).toBe(false);
    expect(chargeOnlyExact.goodsTenderD.toFixed(2)).toBe("0.00");
  });
  it("rejects blank description, zero amount, or trailing dot before submit",()=>{
    expect(validateCheckoutExtraCharges({ serviceCharges: [{ description: "   ", amount: "3000" }] })).toMatch(/بيان/);
    expect(validateCheckoutExtraCharges({ serviceCharges: [{ description: "تغليف", amount: "0" }] })).toMatch(/مبلغاً موجباً/);
    expect(validateCheckoutExtraCharges({ serviceCharges: [{ description: "تغليف", amount: "100." }] })).toMatch(/مبلغاً موجباً/);
    expect(validateCheckoutExtraCharges(service)).toBeNull();
    expect(extractExtraChargeLines(service)).toEqual([{ description: "تغليف", amount: "3000.00" }]);
  });
  it("reserves heldDelivery as Slice 0 before extra charges and goods, and computes change above totalDueWithHeld", () => {
    const under = splitCombinedCashierPaid({ payInput: "2000", extraCharges: service, goodsDue: "10000", heldDelivery: "5000" });
    expect(under.underpaidHeldDelivery).toBe(true);
    expect(under.goodsTenderD.toFixed(2)).toBe("0.00");
    expect(under.extraTenderD.toFixed(2)).toBe("0.00");

    const feeOnly = splitCombinedCashierPaid({ payInput: "5000", extraCharges: service, goodsDue: "10000", heldDelivery: "5000", codMode: true });
    expect(feeOnly.underpaidHeldDelivery).toBe(false);
    expect(feeOnly.extraTenderD.toFixed(2)).toBe("0.00");
    expect(feeOnly.goodsTenderD.toFixed(2)).toBe("0.00");

    const over = splitCombinedCashierPaid({ payInput: "20000", extraCharges: service, goodsDue: "10000", heldDelivery: "5000" });
    expect(over.underpaidHeldDelivery).toBe(false);
    expect(over.extraTenderD.toFixed(2)).toBe("3000.00");
    expect(over.goodsTenderD.toFixed(2)).toBe("12000.00");
    expect(over.changeD.toFixed(2)).toBe("2000.00");
  });
  it("resolveReceptionUpfrontExtra defaults to 0 when hasDelivery is true and payInput is blank", () => {
    const result = resolveReceptionUpfrontExtra({
      extraCharges: service,
      goodsDue: "10000",
      heldDelivery: "5000",
      payInput: "",
      deferred: false,
      isReserve: false,
      quickFullPay: true,
      hasDirect: true,
      hasDelivery: true,
    });
    expect(result.toFixed(2)).toBe("0.00");
  });
});
