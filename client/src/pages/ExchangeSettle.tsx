import { useRef, useState } from "react";
import { HandCoins, Printer } from "lucide-react";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { printDoc } from "@/lib/printing/print";
import { fmtBaghdadDateTime } from "@/lib/date";
import { Link, useSearch } from "wouter";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { FormError } from "@/components/form/FormError";
import { MoneyInput } from "@/components/form/MoneyInput";
import { PageHeader } from "@/components/PageHeader";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import { trpc } from "@/lib/trpc";
import { notify } from "@/lib/notify";
import { D, fmtAr, formatIqd } from "@/lib/money";
import {
  BalanceTag,
  isMoneyStr,
  isRateStr,
  newClientRequestId,
} from "@/components/exchange/shared";

type Currency = "USD" | "IQD";
const label = "mb-1 block text-sm font-medium";

export default function ExchangeSettle() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const operation = useOperationPermission("exchange.settle");
  const branches = trpc.branches.list.useQuery();
  const houses = trpc.exchange.list.useQuery({
    activeOnly: true,
    limit: 200,
    offset: 0,
  });
  const suppliers = trpc.suppliers.list.useQuery();
  const search = useSearch();

  const [houseId, setHouseId] = useState(0);
  const [supplierId, setSupplierId] = useState(() => {
    const id = Number(new URLSearchParams(search).get("supplierId"));
    return Number.isSafeInteger(id) && id > 0 ? id : 0;
  });
  const [branchId, setBranchId] = useState(0);
  const [currency, setCurrency] = useState<Currency>("IQD");
  const [amount, setAmount] = useState("");
  const [commission, setCommission] = useState("");
  const [rate, setRate] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [lastReceipt, setLastReceipt] = useState<{
    txnNumber: string;
    voucherNumber?: string | null;
    houseName: string;
    supplierName: string;
    branchName: string;
    currency: Currency;
    amount: string;
    commission: string;
    rate: string;
    fxDiff: string;
    createdAt: string;
  } | null>(null);
  const pendingMeta = useRef<{
    houseName: string;
    supplierName: string;
    branchName: string;
    currency: Currency;
    amount: string;
    commission: string;
    rate: string;
  } | null>(null);
  const request = useRef<{ fingerprint: string; id: string } | null>(null);

  // The server uses the account's assigned branch if there is one.
  const effBranch = me.data?.branchId ?? branchId;
  const house = (houses.data ?? []).find((row) => row.id === houseId);
  const supplier = (suppliers.data ?? []).find((row) => row.id === supplierId);
  const usd = currency === "USD";
  const unit = usd ? "$" : "د.ع";
  const total =
    isMoneyStr(amount) && (!commission || isMoneyStr(commission))
      ? D(amount)
          .plus(commission || "0")
          .toFixed(2)
      : null;
  const ready =
    operation.allowed && !!house && !!supplier && effBranch > 0 && !!amount;

  const clearMessages = () => {
    setError(null);
    setWarning(null);
  };
  const resetAmounts = () => {
    setAmount("");
    setCommission("");
    setRate("");
    clearMessages();
  };
  const settle = trpc.exchange.settle.useMutation({
    onSuccess: (result) => {
      const fx = D(result.fxDiff);
      const receipt = result.voucherNumber
        ? ` · سند الصرف ${result.voucherNumber}`
        : "";
      const difference = fx.isZero()
        ? ""
        : ` · ${fx.gt(0) ? "مكسب" : "خسارة"} صرف ${formatIqd(fx.abs().toFixed(2))}`;
      notify.ok(`تم سداد حساب المورد وتحديث المستحقات${receipt}${difference}`);
      if (pendingMeta.current) {
        setLastReceipt({
          txnNumber: result.txnNumber,
          voucherNumber: result.voucherNumber,
          fxDiff: result.fxDiff,
          createdAt: fmtBaghdadDateTime(new Date()),
          ...pendingMeta.current,
        });
        pendingMeta.current = null;
      }
      request.current = null;
      resetAmounts();
      void Promise.all([
        utils.exchange.list.invalidate(),
        utils.exchange.statement.invalidate(),
        utils.suppliers.list.invalidate(),
        utils.suppliers.get.invalidate({ supplierId }),
        utils.reports.supplierStatement.invalidate(),
        utils.purchases.list.invalidate(),
        utils.purchases.get.invalidate(),
        utils.supplierPayments.paymentSources.invalidate(),
        utils.vouchers.list.invalidate(),
      ]);
    },
    onError: (err) => {
      if (
        err.data?.code === "PRECONDITION_FAILED" &&
        err.message.includes("سيصبح الفرق ديناً للصيرفة")
      ) {
        setWarning(err.message);
      } else {
        setWarning(null);
        setError(err.message);
      }
    },
  });

  const doSettle = (confirmNegative = false) => {
    if (!ready || !house || !supplier || settle.isPending) return;
    clearMessages();
    if (!isMoneyStr(amount) || !D(amount).gt(0)) {
      setError("أدخل مبلغ الدفعة أكبر من صفر.");
      return;
    }
    if (commission && !isMoneyStr(commission)) {
      setError("تحقّق من مبلغ العمولة.");
      return;
    }
    if (usd && rate && (!isRateStr(rate) || !D(rate).gt(0))) {
      setError("أدخل سعر صرف أكبر من صفر.");
      return;
    }
    const payload = {
      exchangeHouseId: house.id,
      branchId: effBranch,
      supplierId: supplier.id,
      allocationMode: "ACCOUNT" as const,
      currency,
      walletAmount: amount,
      commission: commission || undefined,
      exchangeRate: usd ? rate || undefined : undefined,
    };
    const fingerprint = JSON.stringify(payload);
    if (request.current?.fingerprint !== fingerprint)
      request.current = { fingerprint, id: newClientRequestId("exset") };
    pendingMeta.current = {
      houseName: house.name,
      supplierName: supplier.name,
      branchName: (branches.data ?? []).find((b) => b.id === effBranch)?.name ?? `فرع #${effBranch}`,
      currency,
      amount,
      commission: commission || "0",
      rate: usd ? rate : "",
    };
    settle.mutate({
      ...payload,
      clientRequestId: request.current.id,
      confirmNegative,
    });
  };

  return (
    <div className="space-y-2.5" dir="rtl">
      <PageHeader
        icon={<HandCoins className="size-5 text-primary" />}
        title="تسديد مورد عبر الصيرفة"
        description="تسجيل دفعة لمورد من محفظة الصيرفة وتوزيعها على أقدم المستحقات."
      />
      {lastReceipt && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/30 bg-primary/5 px-3.5 py-2.5 text-sm">
          <span>
            تم تسجيل التسوية <strong className="font-mono" dir="ltr">{lastReceipt.txnNumber}</strong> للمورد <strong>{lastReceipt.supplierName}</strong>
            {lastReceipt.voucherNumber ? <> · سند <strong className="font-mono" dir="ltr">{lastReceipt.voucherNumber}</strong></> : null}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                const u = lastReceipt.currency === "USD" ? "$" : "د.ع";
                void printDoc({
                  kind: "opening",
                  title: "إيصال تسديد مورد عبر الصيرفة",
                  meta: [
                    `رقم العملية: ${lastReceipt.txnNumber}`,
                    ...(lastReceipt.voucherNumber ? [`سند الصرف: ${lastReceipt.voucherNumber}`] : []),
                    `التاريخ: ${lastReceipt.createdAt}`,
                    `الفرع: ${lastReceipt.branchName}`,
                    `الصيرفة: ${lastReceipt.houseName}`,
                    `المورد: ${lastReceipt.supplierName}`,
                    ...(D(lastReceipt.commission).gt(0) ? [`العمولة: ${fmtAr(lastReceipt.commission)} ${u}`] : []),
                    ...(lastReceipt.rate ? [`سعر الصرف: ${fmtAr(lastReceipt.rate)}`] : []),
                    ...(!D(lastReceipt.fxDiff).isZero()
                      ? [`${D(lastReceipt.fxDiff).gt(0) ? "مكسب" : "خسارة"} صرف: ${formatIqd(D(lastReceipt.fxDiff).abs().toFixed(2))}`]
                      : []),
                  ],
                  totals: [{ label: "مبلغ الدفعة", value: `${fmtAr(lastReceipt.amount)} ${u}`, emphasize: true }],
                  footer: "توقيع المحاسب: ____________",
                }).then((res) => {
                  if (!res.ok) notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
                }).catch((e) => notify.err(e));
              }}
            >
              <Printer aria-hidden className="size-3.5" /> إيصال 80مم
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                const u = lastReceipt.currency === "USD" ? "$" : "د.ع";
                const ok = printReportDoc({
                  title: "سند تسديد مورد عبر الصيرفة",
                  docNum: lastReceipt.txnNumber,
                  docDate: lastReceipt.createdAt,
                  headerExtra: [
                    { label: "الفرع", value: lastReceipt.branchName },
                    { label: "الصيرفة", value: lastReceipt.houseName },
                    ...(lastReceipt.voucherNumber ? [{ label: "سند الصرف", value: lastReceipt.voucherNumber }] : []),
                  ],
                  meta: [
                    {
                      title: "تفاصيل العملية",
                      fields: [
                        { label: "المورد", value: lastReceipt.supplierName },
                        { label: "محفظة الدفع", value: lastReceipt.currency === "USD" ? "الدولار" : "الدينار" },
                        ...(lastReceipt.rate ? [{ label: "سعر الصرف", value: fmtAr(lastReceipt.rate) }] : []),
                      ],
                    },
                  ],
                  columns: [
                    { key: "item", label: "البيان" },
                    { key: "value", label: "القيمة", align: "left", numeric: true },
                  ],
                  rows: [
                    { item: "مبلغ الدفعة", value: `${fmtAr(lastReceipt.amount)} ${u}` },
                    ...(D(lastReceipt.commission).gt(0) ? [{ item: "عمولة الصيرفة", value: `${fmtAr(lastReceipt.commission)} ${u}` }] : []),
                    ...(!D(lastReceipt.fxDiff).isZero()
                      ? [{ item: D(lastReceipt.fxDiff).gt(0) ? "مكسب صرف محقّق" : "خسارة صرف محقّقة", value: formatIqd(D(lastReceipt.fxDiff).abs().toFixed(2)) }]
                      : []),
                  ],
                  note: "توقيع المحاسب: ____________   المدير المُعتمِد: ____________",
                });
                if (!ok) notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
              }}
            >
              <Printer aria-hidden className="size-3.5" /> سند A4
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setLastReceipt(null)}>
              إخفاء
            </Button>
          </div>
        </div>
      )}
      <Card className="p-3.5">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!warning) doSettle();
          }}
        >
          {me.data && !operation.allowed && (
            <p className="text-sm text-muted-foreground">
              حسابك لا يملك صلاحية تسجيل سداد من محفظة الصيرفة.
            </p>
          )}
          <fieldset className="space-y-4" disabled={settle.isPending}>
            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label className={label} htmlFor="exchange-settle-house">
                  الصيرفة
                </label>
                <AppSelect
                  id="exchange-settle-house"
                  value={String(houseId)}
                  disabled={settle.isPending}
                  onValueChange={(v) => {
                    setHouseId(Number(v));
                    resetAmounts();
                  }}
                >
                  <option value="0">اختر الصيرفة</option>
                  {(houses.data ?? []).map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.name}
                    </option>
                  ))}
                </AppSelect>
              </div>
              <div>
                <label className={label} htmlFor="exchange-settle-supplier">
                  المورد
                </label>
                <AppSelect
                  id="exchange-settle-supplier"
                  value={String(supplierId)}
                  disabled={settle.isPending}
                  onValueChange={(v) => {
                    setSupplierId(Number(v));
                    resetAmounts();
                  }}
                >
                  <option value="0">اختر المورد</option>
                  {(suppliers.data ?? []).map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.name}
                    </option>
                  ))}
                </AppSelect>
              </div>
              <div>
                <label className={label} htmlFor="exchange-settle-branch">
                  الفرع
                </label>
                <AppSelect
                  id="exchange-settle-branch"
                  value={String(effBranch)}
                  disabled={
                    !me.data || me.data.branchId != null || settle.isPending
                  }
                  onValueChange={(v) => {
                    setBranchId(Number(v));
                    resetAmounts();
                  }}
                >
                  <option value="0">اختر الفرع</option>
                  {(branches.data ?? []).map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.name}
                    </option>
                  ))}
                </AppSelect>
              </div>
            </div>

            {supplier && (
              <div className="space-y-1 rounded-md bg-muted px-3 py-2 text-sm">
                <div className="flex flex-wrap gap-x-5 gap-y-1">
                  <span className="inline-flex items-baseline gap-1.5">
                    <span>ذمة المورد بالدينار:</span>
                    <strong dir="ltr">
                      {formatIqd(supplier.currentBalance)}
                    </strong>
                  </span>
                  {D(supplier.currentBalanceUsd ?? 0).gt(0) && (
                    <span className="inline-flex items-baseline gap-1.5">
                      <span>منها مستحقات بالدولار:</span>
                      <strong dir="ltr">
                        {fmtAr(supplier.currentBalanceUsd ?? "0")} $
                      </strong>
                    </span>
                  )}
                </div>
                <Link
                  className="inline-block text-primary underline"
                  href={`/suppliers?tab=statement&id=${supplier.id}`}
                >
                  كشف حساب المورد
                </Link>
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label className={label} htmlFor="exchange-settle-currency">
                  محفظة الدفع
                </label>
                <AppSelect
                  id="exchange-settle-currency"
                  value={currency}
                  disabled={settle.isPending}
                  onValueChange={(v) => {
                    setCurrency(v as Currency);
                    resetAmounts();
                  }}
                >
                  <option value="IQD">محفظة الدينار</option>
                  <option value="USD">محفظة الدولار</option>
                </AppSelect>
                {house && (
                  <p className="mt-1 text-sm text-muted-foreground">
                    رصيد المحفظة:{" "}
                    <BalanceTag
                      value={usd ? house.balanceUsd : house.balanceIqd}
                      unit={unit}
                    />
                  </p>
                )}
              </div>
              <div>
                <label className={label} htmlFor="exchange-settle-amount">
                  مبلغ الدفعة ({unit})
                </label>
                <MoneyInput
                  id="exchange-settle-amount"
                  value={amount}
                  onChange={(v) => {
                    setAmount(v);
                    clearMessages();
                  }}
                  placeholder="0.00"
                />
              </div>
              <div>
                <label className={label} htmlFor="exchange-settle-fee">
                  عمولة الصيرفة ({unit}) — اختياري
                </label>
                <MoneyInput
                  id="exchange-settle-fee"
                  value={commission}
                  onChange={(v) => {
                    setCommission(v);
                    clearMessages();
                  }}
                  placeholder="0.00"
                />
              </div>
            </div>
            <p className="text-sm text-muted-foreground">
              {usd
                ? "تُسدّد دفعة الدولار أقدم فواتير الدولار تلقائياً."
                : "تُسدّد دفعة الدينار أقدم المستحقات بالقيمة المثبتة في الدفتر."}
            </p>
            {usd && (
              <details className="text-sm">
                <summary className="cursor-pointer text-muted-foreground">
                  سعر صرف محفظة الدولار (اختياري)
                </summary>
                <MoneyInput
                  aria-label="سعر صرف محفظة الدولار"
                  className="mt-2 max-w-xs"
                  value={rate}
                  decimals={4}
                  onChange={(v) => {
                    setRate(v);
                    clearMessages();
                  }}
                  placeholder="د.ع لكل دولار"
                />
              </details>
            )}
            {total && (
              <p className="rounded-md bg-muted px-3 py-2 text-sm">
                إجمالي الخصم من المحفظة مع العمولة:{" "}
                <strong dir="ltr">
                  {fmtAr(total)} {unit}
                </strong>
              </p>
            )}
          </fieldset>

          <FormError message={error} />
          {warning ? (
            <div
              role="alert"
              className="space-y-2 rounded-md border bg-muted p-3 text-sm"
            >
              <p>{warning}</p>
              <div className="flex gap-2">
                <Button
                  type="button"
                  onClick={() => doSettle(true)}
                  disabled={settle.isPending || !ready}
                >
                  تأكيد السداد بالدين
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setWarning(null)}
                >
                  رجوع إلى المبلغ
                </Button>
              </div>
            </div>
          ) : (
            <Button type="submit" disabled={settle.isPending || !ready}>
              <HandCoins className="size-4" /> تسجيل السداد
            </Button>
          )}
        </form>
      </Card>
    </div>
  );
}
