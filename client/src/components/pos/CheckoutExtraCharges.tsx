import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { D, formatIqd } from "@/lib/money";
import { trpc } from "@/lib/trpc";
import type {
  CheckoutChargesInput,
  CheckoutChargesResult,
} from "@shared/checkoutCharges";
import { printCheckoutAllocationReceipt } from "./printChargeReceipt";

import { checkoutExtraTotal, type CashierCollectionMode } from "./checkoutExtraAmounts";
export function CheckoutExtraCharges(props: {
  branchId: number;
  customerId: number | null;
  channel: "POS" | "PRINT_POS" | "RECEPTION";
  value?: CheckoutChargesInput;
  onChange: (value: CheckoutChargesInput) => void;
  disabled?: boolean;
  chargeOnly?: boolean;
  onChargeOnly?: () => void;
  onSplitChargeOnly?:()=>void;
  goodsTender?: string;
  collectionMode?: CashierCollectionMode;
  upfrontExtraAmount?: string;
  deferredExtraAmount?: string;
  firstMethodLabel?: string;
  lastResult?: { result: CheckoutChargesResult; recoveryToken: string } | null;
  alwaysExpanded?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const expanded = props.alwaysExpanded === true || open;
  const value = props.value ?? {},
    services = value.serviceCharges ?? [],
    approved = value.approvedChargeAllocations ?? [];
  const total = checkoutExtraTotal(value);
  const mode: CashierCollectionMode = props.collectionMode ?? "UPFRONT";
  const upfrontExtraD =
    props.upfrontExtraAmount != null
      ? D(props.upfrontExtraAmount || 0)
      : mode === "UPFRONT"
        ? total
        : D(0);
  const deferredExtraD =
    props.deferredExtraAmount != null
      ? D(props.deferredExtraAmount || 0)
      : total.minus(upfrontExtraD).gt(0)
        ? total.minus(upfrontExtraD)
        : D(0);
  const helperCopy =
    mode === "COD"
      ? "مشمولة في إجمالي الفاتورة وتُحصَّل بالدفع عند الاستلام مع جهة التوصيل."
      : mode === "CREDIT"
        ? "مشمولة في إجمالي الفاتورة وتُقيَّد على حساب العميل (آجل) أو تُحصَّل جزئياً حسب المدفوع."
        : mode === "PARTIAL"
          ? `المقبوض الآن من الأجور: ${formatIqd(upfrontExtraD.toFixed(2))} (نسبة من البضاعة والأجور) · المتبقي للتحصيل: ${formatIqd(deferredExtraD.toFixed(2))}.`
          : props.firstMethodLabel
            ? `تشمل الفاتورة الموحّدة وتُحصَّل مع إجمالي العملية عبر ${props.firstMethodLabel}.`
            : "تشمل الفاتورة الموحّدة وتُحصَّل مع إجمالي العملية.";
  const showBody = expanded || services.length > 0 || approved.length > 0;
  return (
    <div
      className={
        props.alwaysExpanded
          ? "space-y-1.5 text-xs"
          : props.channel === "RECEPTION"
            ? showBody
              ? "shrink-0 max-h-56 overflow-y-auto border-b border-border px-2.5 py-1.5 space-y-1.5 text-xs"
              : "shrink-0 border-b border-border/60 px-2.5 py-1 text-xs"
            : showBody
              ? "shrink-0 border-b border-border px-2.5 py-1.5 space-y-1.5 text-xs"
              : "shrink-0 border-b border-border/60 px-2.5 py-1 text-xs"
      }
    >
      {!props.alwaysExpanded && (
        <Button
          type="button"
          variant={total.gt(0) ? "secondary" : "ghost"}
          size="sm"
          className="h-6 px-2 text-[11.5px] font-bold text-primary hover:bg-primary/10"
          disabled={props.disabled}
          onClick={() => setOpen(!open)}
        >
          {total.gt(0) ? `أجور إضافية — ${formatIqd(total.toFixed(2))}` : "+ أجور إضافية"}
        </Button>
      )}
      {showBody && (
        <div className="space-y-2">
          {services.map((line, index) => (
            <div key={index} className="flex gap-1 items-center">
              <Input
                aria-label="بيان الخدمة الإضافية"
                value={line.description}
                disabled={props.disabled}
                onChange={(e) =>
                  props.onChange({
                    ...value,
                    serviceCharges: services.map((row, i) =>
                      i === index
                        ? { ...row, description: e.target.value }
                        : row,
                    ),
                  })
                }
                placeholder="بيان خدمة المكتبة"
                className="h-8 min-w-0"
              />
              <MoneyInput
                aria-label="مبلغ الخدمة الإضافية"
                value={line.amount}
                disabled={props.disabled}
                onChange={(amount) =>
                  props.onChange({
                    ...value,
                    serviceCharges: services.map((row, i) =>
                      i === index ? { ...row, amount } : row,
                    ),
                  })
                }
                className="h-8 w-28 shrink-0"
              />
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={props.disabled}
                onClick={() =>
                  props.onChange({
                    ...value,
                    serviceCharges: services.filter((_, i) => i !== index),
                  })
                }
              >
                حذف
              </Button>
            </div>
          ))}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={props.disabled || services.length >= 50}
            onClick={() =>
              props.onChange({
                ...value,
                serviceCharges: [...services, { description: "", amount: "" }],
              })
            }
          >
            إضافة خدمة
          </Button>
          {props.customerId != null && <ApprovedCheckoutCharges key={props.lastResult?.recoveryToken} branchId={props.branchId} customerId={props.customerId} channel={props.channel} open={expanded} disabled={props.disabled} value={value} approved={approved} onChange={props.onChange}/> }
          <p className="text-muted-foreground">{helperCopy}</p>
          {total.gt(0) && (
            <p className="font-semibold">
              {mode === "UPFRONT" ? (
                <>
                  الأجور {formatIqd(total.toFixed(2))} · إجمالي المقبوض شاملاً
                  الأجور{" "}
                  {formatIqd(
                    D(props.goodsTender || 0)
                      .plus(upfrontExtraD)
                      .toFixed(2),
                  )}
                </>
              ) : mode === "PARTIAL" ? (
                <>
                  الأجور {formatIqd(total.toFixed(2))} · المقبوض من الأجور الآن{" "}
                  {formatIqd(upfrontExtraD.toFixed(2))} · المتبقي{" "}
                  {formatIqd(deferredExtraD.toFixed(2))}
                </>
              ) : (
                <>
                  الأجور {formatIqd(total.toFixed(2))} ·{" "}
                  {mode === "COD"
                    ? "مشمولة في المطلوب عند التسليم (لا قبضَ الآن)"
                    : "مشمولة في رصيد الآجل"}
                </>
              )}
            </p>
          )}
          {props.chargeOnly && total.gt(0) && (
            <>
            {props.onSplitChargeOnly&&<Button type="button" size="sm" variant="outline" disabled={props.disabled} onClick={props.onSplitChargeOnly}>تقسيم قبض الأجور</Button>}
            <Button
              type="button"
              size="sm"
              disabled={props.disabled}
              onClick={props.onChargeOnly}
            >
              قبض الأجور فقط
            </Button>
            </>
          )}
        </div>
      )}
      {props.lastResult && (
        <div role="status" className="space-y-1">
          <p>
            تم القبض{" "}
            {formatIqd(
              props.lastResult.result.checkoutPaymentSummary.appliedAmount,
            )}{" "}
            · المرجع {props.lastResult.recoveryToken}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              printCheckoutAllocationReceipt(
                props.lastResult!.result,
                props.lastResult!.recoveryToken,
              )
            }
          >
            طباعة إيصال القبض والتخصيصات
          </Button>
        </div>
      )}
    </div>
  );
}

function ApprovedCheckoutCharges(props:{branchId:number;customerId:number;channel:"POS"|"PRINT_POS"|"RECEPTION";open:boolean;disabled?:boolean;value:CheckoutChargesInput;approved:NonNullable<CheckoutChargesInput["approvedChargeAllocations"]>;onChange:(value:CheckoutChargesInput)=>void}){
  const query={branchId:props.branchId,customerId:props.customerId};
  const retail=trpc.sales.checkoutChargeOptions.useQuery(query,{enabled:props.open&&props.channel==="POS",staleTime:0,refetchOnWindowFocus:false});
  const print=trpc.printPos.checkoutChargeOptions.useQuery(query,{enabled:props.open&&props.channel==="PRINT_POS",staleTime:0,refetchOnWindowFocus:false});
  const reception=trpc.reception.checkoutChargeOptions.useQuery(query,{enabled:props.open&&props.channel==="RECEPTION",staleTime:0,refetchOnWindowFocus:false});
  const options=props.channel==="POS"?retail:props.channel==="RECEPTION"?reception:print;
  return (            <div className="space-y-1">
              {options.error && <p role="alert">{options.error.message}</p>}
              {(options.data ?? []).map((row) => (
                <Button
                  key={row.id}
                  type="button"
                  variant={
                    props.approved.some((a) => a.chargeId === row.id)
                      ? "secondary"
                      : "ghost"
                  }
                  size="sm"
                  disabled={props.disabled}
                  onClick={() =>
                    props.onChange({
                      ...props.value,
                      approvedChargeAllocations: props.approved.some(
                        (a) => a.chargeId === row.id,
                      )
                        ? props.approved.filter((a) => a.chargeId !== row.id)
                        : [
                            ...props.approved,
                            {
                              chargeId: row.id,
                              expectedVersion: row.version,
                              amount: row.remainingAmount,
                            },
                          ],
                    })
                  }
                >
                  أجر #{row.id} · {row.description} ·{" "}
                  {formatIqd(row.remainingAmount)}
                </Button>
              ))}
            </div>);
}
