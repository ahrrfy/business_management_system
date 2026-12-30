// تبويب «العمليات» — إيداع نقد / سحب / شراء دولار من الصيرفة.
// الإيداع والسحب نقلُ أصلٍ بين الخزينة والصيرفة؛ شراء الدولار (نموذج الدَّين، قرار مالك ٣/٨) يزيد
// ذمّتنا الدولارية على الصيرفة (الدولار يُسلَّم فوراً نقداً) ولا يمسّ الدينار إطلاقاً.
import { useCallback, useMemo, useRef, useState } from "react";
import { AppSelect } from "@/components/ui/AppSelect";
import { ArrowDownToLine, ArrowUpFromLine, Check, Clock, DollarSign, FileSpreadsheet, Printer, Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { ScopedBranchSelect } from "@/components/form/ScopedBranchSelect";
import { PageHeader } from "@/components/PageHeader";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import { trpc } from "@/lib/trpc";
import { moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { notify } from "@/lib/notify";
import { D, fmtAr, formatIqd } from "@/lib/money";
import { BalanceTag, isMoneyStr, isRateStr, NetExposureTag, newClientRequestId, selectCls, type ExchangeRow } from "@/components/exchange/shared";
import { exportRows } from "@/lib/export";
import { printPendingExchangeDepositsDoc } from "@/lib/printing/printExchangeStatement";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { fmtDateTime } from "@/lib/date";
import { RejectPendingExchangeDepositButton } from "@/components/treasury/RejectPendingExchangeDepositButton";


type Action = "deposit" | "withdraw" | "buyUsd" | "sellUsd";
type Currency = "IQD" | "USD";

export default function ExchangeOperations() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const branches = trpc.branches.list.useQuery();
  const houses = trpc.exchange.list.useQuery({ activeOnly: true, limit: 200, offset: 0 });

  const [houseId, setHouseId] = useState<number>(0);
  const [action, setAction] = useState<Action>("deposit");
  const [branchId, setBranchId] = useState<number>(0);
  // إيداع/سحب دولار مباشر (معزول تماماً عن الدينار) — مستقلّ عن شراء الدولار (تحويل داخلي).
  const [currency, setCurrency] = useState<Currency>("IQD");
  const [amount, setAmount] = useState("");
  const [usdAmount, setUsdAmount] = useState("");
  const [rate, setRate] = useState("");
  const [notes, setNotes] = useState("");
  const [warn, setWarn] = useState<string | null>(null);
  const pendingRetryRef = useRef<(() => void) | null>(null);

  const rows = (houses.data ?? []) as ExchangeRow[];
  const house = rows.find((h) => h.id === houseId) ?? null;
  const isAdmin = me.data?.role === "admin" || me.data?.isOwner === true;
  const depositPerm = useOperationPermission("exchange.deposit");
  const withdrawPerm = useOperationPermission("exchange.withdraw");
  const buyUsdPerm = useOperationPermission("exchange.buyUsd");
  const sellUsdPerm = useOperationPermission("exchange.sellUsd");
  const approveDepositPerm = useOperationPermission("exchange.approveDeposit");
  const canWrite = !!me.data?.role &&
    moduleAccessAllowed(me.data.role as RoleKey, (me.data.permissionsOverride ?? null) as PermissionMap | null, "treasury", "FULL", ["manager", "accountant"]);
  const canDeposit = canWrite && depositPerm.allowed;
  const canWithdraw = canWrite && withdrawPerm.allowed;
  const canBuyUsd = canWrite && buyUsdPerm.allowed;
  const canSellUsd = canWrite && sellUsdPerm.allowed;
  const canApproveDeposit = canWrite && approveDepositPerm.allowed;
  const canSelectBranch = isAdmin || (canWrite && me.data?.branchId == null);
  const effBranch = canSelectBranch ? branchId : (me.data?.branchId ?? branchId);

  const onErr = (e: any, retry?: () => void) => {
    if (e?.data?.code === "PRECONDITION_FAILED" && retry) {
      setWarn(e.message);
      pendingRetryRef.current = retry;
      return;
    }
    notify.err(e.message);
  };
  const reset = () => { setAmount(""); setUsdAmount(""); setRate(""); setNotes(""); setWarn(null); pendingRetryRef.current = null; };
  const afterOk = (msg: string) => {
    notify.ok(msg);
    reset();
    void utils.exchange.list.invalidate();
  };

  const deposit = trpc.exchange.deposit.useMutation({
    onSuccess: (r) => {
      afterOk(
        r?.pendingApproval
          ? currency === "IQD"
            ? "رُفع طلب الإيداع النقدي بلا أثر على الخزينة أو رصيد الصيرفة — ينفّذه مالكٌ آخر من سندات الصرف"
            : "سُجِّل إيداع الدولار — بانتظار اعتماد مديرٍ ثانٍ (فصل مهام)"
          : "تمّ الإيداع",
      );
      void utils.exchange.pendingDeposits.invalidate();
    },
    onError: (e) => notify.err(e.message),
  });
  const withdraw = trpc.exchange.withdraw.useMutation({
    onSuccess: () => afterOk("تمّ السحب"),
    onError: (e) => onErr(e, currency === "IQD" ? () => doWithdraw(true) : undefined),
  });
  const buyUsd = trpc.exchange.buyUsd.useMutation({ onSuccess: (r) => afterOk(`تمّ شراء الدولار — متوسط الكلفة الجديد ${r.newRate}`), onError: (e) => onErr(e, () => doBuyUsd(true)) });
  const sellUsd = trpc.exchange.sellUsd.useMutation({
    onSuccess: (r) => afterOk(`تمّ بيع الدولار وإضافة ${formatIqd(r.iqdProceeds)} لرصيد الدينار`),
    onError: (e) => notify.err(e.message),
  });

  // اعتماد ثانٍ (SOD، تدقيق ٢٥/٧) لإيداع الدولار المباشر المعلّق: طابور + اعتماد (الخادم يرفض اعتماد المُنشئ لسنده).
  const pendingDeps = trpc.exchange.pendingDeposits.useQuery({});
  const approveDep = trpc.exchange.approveDeposit.useMutation({
    onSuccess: () => {
      notify.ok("اعتُمد إيداع الدولار وطُبّق على المحفظة");
      void utils.exchange.pendingDeposits.invalidate();
      void utils.exchange.list.invalidate();
    },
    onError: (e) => notify.err(e.message),
  });

  const guard = (): boolean => {
    if (!houseId) { notify.err("اختر صيرفة"); return false; }
    if (!effBranch) { notify.err("اختر الفرع"); return false; }
    return true;
  };
  const doDeposit = () => {
    if (!guard()) return;
    if (!isMoneyStr(amount)) { notify.err("أدخل مبلغاً صحيحاً"); return; }
    deposit.mutate({
      exchangeHouseId: houseId,
      branchId: effBranch,
      amount,
      currency,
      notes: notes || undefined,
      clientRequestId: newClientRequestId("exdep"),
    });
  };
  const doWithdraw = (confirmNegative = false) => {
    if (!guard()) return;
    if (!isMoneyStr(amount)) { notify.err("أدخل مبلغاً صحيحاً"); return; }
    withdraw.mutate({ exchangeHouseId: houseId, branchId: effBranch, amount, currency, notes: notes || undefined, confirmNegative, clientRequestId: newClientRequestId("exwd") });
  };
  const doBuyUsd = (confirmNegative = false) => {
    if (!guard()) return;
    if (!isMoneyStr(usdAmount)) { notify.err("أدخل مبلغ دولار صحيحاً"); return; }
    if (!isRateStr(rate)) { notify.err("أدخل سعر صرف صحيحاً"); return; }
    buyUsd.mutate({ exchangeHouseId: houseId, branchId: effBranch, usdAmount, exchangeRate: rate, notes: notes || undefined, confirmNegative, clientRequestId: newClientRequestId("exfxb") });
  };
  const doSellUsd = () => {
    if (!guard()) return;
    if (!isMoneyStr(usdAmount)) { notify.err("أدخل مبلغ دولار صحيحاً"); return; }
    if (!isRateStr(rate)) { notify.err("أدخل سعر صرف صحيحاً"); return; }
    sellUsd.mutate({ exchangeHouseId: houseId, branchId: effBranch, usdAmount, exchangeRate: rate, notes: notes || undefined, clientRequestId: newClientRequestId("exfxs") });
  };

  const iqdSpent = useMemo(() => {
    if (!usdAmount || !rate) return null;
    try { return D(usdAmount).times(D(rate)).toFixed(2); } catch { return null; }
  }, [usdAmount, rate]);

  const pending = deposit.isPending || withdraw.isPending || buyUsd.isPending || sellUsd.isPending;

  const exportPendingDepositsExcel = useCallback(() => {
    const list = pendingDeps.data ?? [];
    if (list.length === 0) {
      notify.err("لا توجد إيداعات معلقة للتصدير");
      return;
    }
    exportRows(list, {
      filename: "ايداعات-دولار-معلقة",
      title: "إيداعات الدولار المعلقة — بانتظار الاعتماد الثاني",
      columns: [
        { key: "txnNumber", header: "رقم الحركة" },
        { key: "houseName", header: "الصيرفة", map: (p) => p.houseName ?? "—" },
        { key: "usdAmount", header: "المبلغ ($)", money: true, moneyPrecision: 2, map: (p) => Number(p.usdAmount) },
        { key: "exchangeRate", header: "سعر الصرف المرجعي", map: (p) => Number(p.exchangeRate) },
        { key: "notes", header: "ملاحظات", map: (p) => p.notes || "—" },
      ],
      totalsRow: {
        txnNumber: "الإجمالي",
        usdAmount: list.reduce((acc, p) => acc.plus(D(p.usdAmount || 0)), D(0)).toNumber(),
      },
    });
  }, [pendingDeps.data]);

  const printPendingDepositsDoc = useCallback(() => {
    const list = pendingDeps.data ?? [];
    if (list.length === 0) {
      notify.err("لا توجد إيداعات معلقة للطباعة");
      return;
    }
    if (!reservePrintWindow()) {
      notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
      return;
    }
    const totalUsd = list.reduce((acc, p) => acc.plus(D(p.usdAmount || 0)), D(0));
    const ok = printPendingExchangeDepositsDoc({
      count: list.length,
      totalUsdAmount: totalUsd.toFixed(2),
      printedByName: me.data?.name || "المحاسب",
      printRequestedAt: fmtDateTime(new Date()),
      deposits: list.map((p) => ({
        txnNumber: p.txnNumber,
        houseName: p.houseName ?? "—",
        usdAmount: p.usdAmount,
        exchangeRate: p.exchangeRate,
        notes: p.notes,
      })),
    });
    if (!ok) {
      releaseReservedPrintWindow();
      notify.err("تعذّر فتح نافذة الطباعة — تأكّد من السماح بالنوافذ المنبثقة.");
    }
  }, [pendingDeps.data, me.data?.name]);


  return (
    <div className="space-y-4" dir="rtl">
      <PageHeader
        icon={<Wallet className="h-5 w-5 text-primary" />}
        title="عمليات الصيرفة"
        description="إيداع نقد لدى الصيرفة، أو سحبه (يجوز أن يتجاوز الرصيد فيصبح دَيناً)، أو شراء دولار يزيد ذمّتنا الدولارية عليها."
      />

      <Card className="p-4 space-y-4">
        {!canWrite && (
          <div className="rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            صلاحيتك على الخزينة قراءة فقط — تنفيذ عمليات الصيرفة يتطلّب صلاحية كاملة على وحدة الخزينة.
          </div>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="exchange-ops-house" className="text-xs text-muted-foreground mb-1 block">الصيرفة</label>
            <AppSelect id="exchange-ops-house" aria-label="الصيرفة" className={`${selectCls} w-full`} value={String(houseId)} onValueChange={(value) => setHouseId(Number(value))}>
              <option value={0}>— اختر —</option>
              {rows.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
            </AppSelect>
          </div>
          <div>
            <label className="text-xs text-muted-foreground mb-1 block">الفرع</label>
            <ScopedBranchSelect
              className={`${selectCls} w-full`}
              user={canSelectBranch ? { ...me.data, role: "admin" } : me.data}
              branches={branches.data}
              value={String(effBranch)}
              onValueChange={(value) => setBranchId(Number(value))}
              allOptionValue="0"
              allOptionLabel="— اختر —"
            />
          </div>
        </div>

        {house && (
          <div className="flex flex-wrap gap-4 rounded-md bg-muted/40 px-3 py-2 text-sm">
            <span>رصيد الدينار: <BalanceTag value={house.balanceIqd} unit="د.ع" /></span>
            <span>رصيد الدولار: <BalanceTag value={house.balanceUsd} unit="$" /></span>
            <span className="text-muted-foreground">متوسط كلفة الدولار: <span dir="ltr">{D(house.usdCostRate).isZero() ? "—" : fmtAr(house.usdCostRate)}</span></span>
            <span>صافي التعرّض: <NetExposureTag house={house} /></span>
          </div>
        )}

        {/* اختيار العملية */}
        <div
          role="tablist"
          aria-label="نوع عملية الصيرفة"
          onKeyDown={(e) => {
            const actions = ["deposit", "withdraw", "buyUsd", "sellUsd"] as const;
            const idx = actions.indexOf(action);
            const nextIdx =
              e.key === "ArrowLeft"
                ? (idx + 1) % actions.length
                : e.key === "ArrowRight"
                  ? (idx - 1 + actions.length) % actions.length
                  : e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? actions.length - 1
                      : -1;
            if (nextIdx >= 0) {
              e.preventDefault();
              setAction(actions[nextIdx]);
              setCurrency("IQD");
              reset();
              const btns = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
              btns[nextIdx]?.focus();
            }
          }}
          className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden w-fit"
        >
          {([
            ["deposit", "إيداع", ArrowDownToLine],
            ["withdraw", "سحب", ArrowUpFromLine],
            ["buyUsd", "شراء دولار", DollarSign],
            ["sellUsd", "بيع دولار", DollarSign],
          ] as const).map(([a, lbl, Icon]) => (
            <button
              key={a}
              type="button"
              role="tab"
              tabIndex={action === a ? 0 : -1}
              aria-selected={action === a}
              onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
              onClick={() => { setAction(a); setCurrency("IQD"); reset(); }}
              className={
                action === a
                  ? "inline-flex min-h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-border/80 bg-[var(--macos-pill-bg,var(--card))] px-3 py-1.5 text-sm font-semibold text-foreground shadow-[var(--macos-pill-shadow)] transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] dark:border-[#2a3850]"
                  : "inline-flex min-h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-transparent px-3 py-1.5 text-sm text-muted-foreground transition-[color,background-color,border-color,box-shadow,transform] duration-150 hover:text-foreground active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
              }
            >
              <Icon className="h-3.5 w-3.5" aria-hidden />{lbl}
            </button>
          ))}
        </div>

        {/* اختيار العملة — إيداع/سحب دولار مباشر معزول تماماً عن الدينار (رصيدان مستقلّان). */}
        {(action === "deposit" || action === "withdraw") && (
          <div
            role="tablist"
            aria-label="عملة العملية"
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
                e.preventDefault();
                const next = e.key === "Home" ? "IQD" : e.key === "End" ? "USD" : currency === "IQD" ? "USD" : "IQD";
                setCurrency(next);
                setWarn(null);
                const btns = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                btns[next === "IQD" ? 0 : 1]?.focus();
              }
            }}
            className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden w-fit"
          >
            {(["IQD", "USD"] as const).map((c) => (
              <button
                key={c}
                type="button"
                role="tab"
                tabIndex={currency === c ? 0 : -1}
                aria-selected={currency === c}
                onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
                onClick={() => { setCurrency(c); setWarn(null); }}
                className={
                  currency === c
                    ? "inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-lg border border-border/80 bg-[var(--macos-pill-bg,var(--card))] px-4 py-1.5 text-sm font-semibold text-foreground shadow-[var(--macos-pill-shadow)] transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] dark:border-[#2a3850]"
                    : "inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-lg border border-transparent px-4 py-1.5 text-sm text-muted-foreground transition-[color,background-color,border-color,box-shadow,transform] duration-150 hover:text-foreground active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]"
                }
              >
                {c === "IQD" ? "بالدينار" : "بالدولار"}
              </button>
            ))}
          </div>
        )}

        {/* النماذج */}
        {action === "deposit" && (
          <div className="grid gap-4 sm:grid-cols-2 items-end">
            <div>
              <label htmlFor="exch-dep-amount" className="text-xs text-muted-foreground mb-1 block">مبلغ الإيداع ({currency === "USD" ? "$" : "د.ع"})</label>
              <MoneyInput id="exch-dep-amount" ariaLabel="مبلغ الإيداع" value={amount} onChange={setAmount} placeholder="0.00" />
            </div>
            <div>
              <label htmlFor="exch-dep-notes" className="text-xs text-muted-foreground mb-1 block">ملاحظات</label>
              <Input id="exch-dep-notes" value={notes} onChange={(e) => setNotes(e.target.value)} />
            </div>
            <div className="sm:col-span-2">
              <Button onClick={doDeposit} disabled={pending || !canDeposit} className="gap-1.5">
                <ArrowDownToLine className="h-4 w-4" />
                {pending ? "جارٍ…" : currency === "IQD" ? "رفع طلب الإيداع" : "تنفيذ الإيداع"}
              </Button>
              <p className="text-2xs text-muted-foreground mt-1.5">
                {currency === "USD"
                  ? "دولار مباشر من حيازة الفرع الدولارية إلى محفظة الصيرفة الدولارية بمتوسط الكلفة المرجّح الدفتري دون المساس بالرصيد الديناري."
                  : "يُنشئ طلب صرف من خزينة الفرع. لا يخرج النقد ولا يزيد رصيد الصيرفة قبل اعتماد مالكٍ آخر من شاشة سندات الصرف."}
              </p>
            </div>
          </div>
        )}

        {action === "withdraw" && (
          <div className="grid gap-4 sm:grid-cols-2 items-end">
            <div>
              <label htmlFor="exch-wdr-amount" className="text-xs text-muted-foreground mb-1 block">مبلغ السحب ({currency === "USD" ? "$" : "د.ع"})</label>
              <MoneyInput id="exch-wdr-amount" ariaLabel="مبلغ السحب" value={amount} onChange={setAmount} placeholder="0.00" />
            </div>
            <div>
              <label htmlFor="exch-wdr-notes" className="text-xs text-muted-foreground mb-1 block">ملاحظات</label>
              <Input id="exch-wdr-notes" value={notes} onChange={(e) => setNotes(e.target.value)} />
            </div>
            <div className="sm:col-span-2">
              <Button onClick={() => doWithdraw(false)} disabled={pending || !canWithdraw} className="gap-1.5">
                <ArrowUpFromLine className="h-4 w-4" />{pending ? "جارٍ…" : "تنفيذ السحب"}
              </Button>
              <p className="text-2xs text-muted-foreground mt-1.5">
                {currency === "USD"
                  ? "دولار مباشر من محفظة الصيرفة الدولارية (لا يمسّ رصيدنا الديناري إطلاقاً)."
                  : "يعود النقد من رصيدنا لدى الصيرفة إلى خزينة الفرع."}
              </p>
            </div>
          </div>
        )}

        {action === "buyUsd" && (
          <div className="grid gap-4 sm:grid-cols-3 items-end">
            <div>
              <label htmlFor="exch-buy-usd" className="text-xs text-muted-foreground mb-1 block">مبلغ الدولار ($)</label>
              <MoneyInput id="exch-buy-usd" ariaLabel="مبلغ الدولار" value={usdAmount} onChange={setUsdAmount} placeholder="0.00" />
            </div>
            <div>
              <label htmlFor="exch-buy-rate" className="text-xs text-muted-foreground mb-1 block">سعر الصرف (دينار/دولار)</label>
              <MoneyInput id="exch-buy-rate" ariaLabel="سعر الصرف" value={rate} onChange={setRate} decimals={4} placeholder="1450" />
            </div>
            <div>
              <label className="text-xs text-muted-foreground mb-1 block">القيمة الدينارية المعادلة</label>
              <div className="h-9 flex items-center px-3 rounded-md bg-muted/50 tabular-nums text-sm" dir="ltr">
                {iqdSpent ? formatIqd(iqdSpent) : "—"}
              </div>
            </div>
            <div className="sm:col-span-3">
              {canWrite && !canBuyUsd && (
                <p className="text-xs text-muted-foreground mb-2">
                  حسابك لا يملك صلاحية تثبيت وتحديث اسعار الصرف لشراء الدولار.
                </p>
              )}
              <Button onClick={() => doBuyUsd(false)} disabled={pending || !canBuyUsd} className="gap-1.5">
                <DollarSign className="h-4 w-4" />{pending ? "جارٍ…" : "تنفيذ الشراء"}
              </Button>
              <p className="text-2xs text-muted-foreground mt-1.5">
                الصيرفة تُسلِّمكم الدولار فوراً نقداً — يزيد هذا ذمّتكم الدولارية عليها (لا يمسّ رصيدكم الديناري) ويحدّث متوسط سعر الكلفة المرجّح للدَّين.
              </p>
            </div>
          </div>
        )}

        {action === "sellUsd" && (
          <div className="grid gap-4 sm:grid-cols-3 items-end">
            <div>
              <label htmlFor="exch-sell-usd" className="text-xs text-muted-foreground mb-1 block">مبلغ الدولار المباع ($)</label>
              <MoneyInput id="exch-sell-usd" ariaLabel="مبلغ الدولار المباع" value={usdAmount} onChange={setUsdAmount} placeholder="0.00" />
            </div>
            <div>
              <label htmlFor="exch-sell-rate" className="text-xs text-muted-foreground mb-1 block">سعر البيع (دينار/دولار)</label>
              <MoneyInput id="exch-sell-rate" ariaLabel="سعر البيع" value={rate} onChange={setRate} decimals={4} placeholder="1450" />
            </div>
            <div>
              <label className="text-xs text-muted-foreground mb-1 block">المتحصّل الديناري</label>
              <div className="h-9 flex items-center px-3 rounded-md bg-muted/50 tabular-nums text-sm" dir="ltr">
                {iqdSpent ? formatIqd(iqdSpent) : "—"}
              </div>
            </div>
            <div className="sm:col-span-3">
              <Button onClick={doSellUsd} disabled={pending || !canSellUsd} className="gap-1.5">
                <DollarSign className="h-4 w-4" />{pending ? "جارٍ…" : "تنفيذ بيع الدولار"}
              </Button>
              <p className="text-2xs text-muted-foreground mt-1.5">
                يُخرج الدولار من حيازة الفرع بمتوسط الكلفة المرجّح ويضيف المتحصّل إلى رصيد الدينار لدى الصيرفة مع احتساب فرق الصرف ذرياً.
              </p>
            </div>
          </div>
        )}

        {warn && (
          <div className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3">
            <div className="text-sm font-semibold text-[var(--sem-warn)] mb-1">تحذير: الرصيد قد يصبح سالباً</div>
            <div className="text-xs text-[var(--sem-warn)] mb-3">{warn}</div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => { setWarn(null); pendingRetryRef.current = null; }}>إلغاء</Button>
              <Button size="sm" onClick={() => { const fn = pendingRetryRef.current; setWarn(null); pendingRetryRef.current = null; fn?.(); }} disabled={pending}>متابعة على أيّ حال</Button>
            </div>
          </div>
        )}
      </Card>

      {(pendingDeps.data ?? []).length > 0 && (
        <Card className="p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Clock className="h-4 w-4 text-[var(--sem-warn)]" aria-hidden />
              إيداعات دولار معلّقة — بانتظار اعتماد ثانٍ (فصل مهام: لا يعتمدها مُنشئها)
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={printPendingDepositsDoc}
                className="gap-1.5"
              >
                <Printer className="size-4" aria-hidden />
                طباعة / PDF
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={exportPendingDepositsExcel}
                className="gap-1.5"
              >
                <FileSpreadsheet className="size-4" aria-hidden />
                تصدير Excel
              </Button>
            </div>
          </div>
          <div className="space-y-2">
            {(pendingDeps.data ?? []).map((p) => (
              <div key={p.id} className="flex flex-wrap items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="tabular-nums text-muted-foreground" dir="ltr">{p.txnNumber}</span>
                  <span>{p.houseName}</span>
                  <span className="font-semibold" dir="ltr">${fmtAr(p.usdAmount)}</span>
                  <span className="text-muted-foreground text-xs">سعر مرجعي <span dir="ltr">{fmtAr(p.exchangeRate)}</span></span>
                  {p.notes && <span className="text-muted-foreground text-xs">{p.notes}</span>}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => approveDep.mutate({ txnId: Number(p.id) })}
                    disabled={approveDep.isPending || !canApproveDeposit}
                    className="gap-1.5"
                  >
                    <Check className="h-3.5 w-3.5" aria-hidden />اعتماد
                  </Button>
                  {canApproveDeposit && (
                    <RejectPendingExchangeDepositButton
                      txnId={Number(p.id)}
                      txnNumber={String(p.txnNumber)}
                      disabled={approveDep.isPending}
                      onSuccess={() => {
                        void utils.exchange.pendingDeposits.invalidate();
                        void utils.exchange.list.invalidate();
                      }}
                    />
                  )}
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}
