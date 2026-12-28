import { lifecycleActionAllowed } from "@/lib/lifecycleActionPermission";
import { useEffect, useRef, useState } from "react"; import { useLocation } from "wouter";
import { preopenDocumentWindow } from "@/lib/printing/print";
import { printShortfallSettlementVoucher } from "@/lib/printing/cashierLifecycleReceipts";
import { Banknote, Truck, Wallet, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/PageState";
import { WhatsAppStageActionsMenu } from "@/components/delivery/WhatsAppStageActionsMenu";
import { CollectConsignmentDialog } from "@/components/delivery/CollectConsignmentDialog";
import { ConsignmentsTab, type OrderState } from "@/components/delivery/CompanyConsignments";
import { RemittancesTab } from "@/components/delivery/CompanyRemittances";
import { PartyFinancialSummary } from "@/components/delivery/CompanyFinancialSummary";
import { StatementTab } from "@/components/delivery/CompanyStatement";
import { Table, TableHeader, TableBody, TableHead, TableRow, TableCell } from "@/components/ui/table";
import { AppSelect } from "@/components/ui/AppSelect";
import { D, fmt } from "@/lib/money";
import { balanceDirection } from "@shared/predicates";
import { notify } from "@/lib/notify";
import { confirm } from "@/lib/confirm";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  DEFAULT_CASH_TENDER,
  DeliveryInboundTenderPicker,
  type InboundTenderSelection,
} from "@/components/reception/collect/DeliveryInboundTenderPicker";
type PartyRow = RouterOutputs["delivery"]["listParties"][number];
const tabBtn = (active: boolean) =>
  cn(
    "inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-lg border px-3.5 py-1.5 text-xs font-bold transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)]",
    active
      ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
      : "border-transparent text-muted-foreground hover:text-foreground",
  );
export default function DeliveryPartyDetail({
  party,
  onClose,
  onChanged,
}: {
  party: PartyRow;
  onClose: () => void;
  onChanged: () => void;
}) {
  const me = trpc.auth.me.useQuery(); const [, navigate] = useLocation();
  const financialsQ = trpc.delivery.partyFinancials.useQuery(
    { partyId: party.id },
    { staleTime: 15_000 },
  );
  const liveCashInCustody =
    financialsQ.data?.summary.cashInCustody ??
    party.cashInHandLedger ??
    party.currentBalance;
  const liveShortfall =
    financialsQ.data?.summary.shortfallAssigned ?? party.shortfallOwedAmount;
  const storedCashDrift =
    party.cashInHandStored != null &&
    D(party.cashInHandStored).minus(D(liveCashInCustody ?? 0)).abs().gte("0.01");
  // مرآة بوّابة الخادم deliveryManagerProcedure (store=FULL على manager) — لا قائمة أدوار خام:
  // مدير سُحبت منه store لا يرى لوحةً سيرفضها الخادم، ودورٌ مُنح store:FULL صراحةً يراها.
  const canManageParty =
    lifecycleActionAllowed(me.data, "delivery.updateParty", !!me.data?.role &&
    moduleAccessAllowed(
      me.data.role as RoleKey,
      (me.data.permissionsOverride ?? undefined) as PermissionMap | undefined,
      "store",
      "FULL",
      ["manager"],
    ));
  const canSettle =
    lifecycleActionAllowed(me.data, "delivery.recordRemittance", !!me.data?.role &&
    moduleAccessAllowed(
      me.data.role as RoleKey,
      (me.data.permissionsOverride ?? undefined) as PermissionMap | undefined,
      "store",
      "FULL",
      ["cashier", "manager"],
    ));
  const canRecover = lifecycleActionAllowed(me.data, "delivery.recoverWriteOff", canManageParty);
  const [tab, setTab] = useState<
    | "consignments"
    | "remittances"
    | "statement"
    | "members"
    | "commission"
    | "settings"
  >("consignments");
  const [showCollectModal, setShowCollectModal] = useState(false);
  const [orderState, setOrderState] = useState<OrderState>("ALL");
  const openOrders = (state: typeof orderState) => {
    setOrderState(state);
    setTab("consignments");
  };

  return (
    <div
      className="fixed inset-0 z-[45] flex items-center justify-center overflow-hidden bg-[var(--pos-overlay)] p-2 md:p-4"
      dir="rtl"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`مساحة عمل ${party.name}`}
        className="relative max-h-[calc(100dvh-2rem)] min-h-[min(85dvh,calc(100dvh-2rem))] w-full max-w-[1600px] overflow-y-auto rounded-lg border bg-background px-4 pt-4 pb-0 shadow-xl md:px-6 md:pt-6 md:pb-0"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div className="pe-8">
            <h2 className="flex flex-wrap items-center gap-2 text-lg font-extrabold sm:text-xl">
              <Truck aria-hidden className="size-5 text-primary" />
              {party.name}
              <Badge variant="secondary">
                {party.partyType === "COMPANY" ? "شركة توصيل" : "مندوب"}
              </Badge>
              {!party.isActive && <Badge variant="outline">معطل</Badge>}
            </h2>
            {party.phone && (
              <div className="mt-1 text-xs text-muted-foreground" dir="ltr">
                {party.phone}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs sm:text-sm">
            <WhatsAppStageActionsMenu
              data={{
                courierName: party.name,
                courierPhone: party.phone,
                totalSettlementCod: liveCashInCustody,
                openConsignmentsCount: party.openConsignments,
              }}
              target="courier"
              size="sm"
              label="رسائل واتساب للمندوب"
            />
            <div
              className="rounded-lg border px-3 py-1.5 text-sm"
              title={
                storedCashDrift
                  ? `الرصيد الدفتري الحي للعهدة (${fmt(liveCashInCustody)} د.ع) يختلف عن الحقل التراكمي القديم (${fmt(party.cashInHandStored)} د.ع)`
                  : undefined
              }
            >
              {D(liveCashInCustody ?? 0).lte(0) &&
              D(liveShortfall ?? 0).gt(0) ? (
                <span className="font-bold text-destructive tabular-nums">
                  عهدة طرود: 0 · عجز مستحق على الجهة: {fmt(liveShortfall)} د.ع
                </span>
              ) : (
                <>
                  <span className="text-muted-foreground">نقد وعهدة الجهة: </span>
                  <b
                    className={cn(
                      "tabular-nums",
                      balanceDirection({ currentBalance: liveCashInCustody }, "deliveryParty") === "receivable"
                        ? "text-destructive"
                        : "",
                    )}
                    dir="ltr"
                  >
                    {fmt(liveCashInCustody)} د.ع
                  </b>
                  {D(liveShortfall ?? 0).gt(0) && (
                    <span className="ms-1.5 text-xs font-bold text-[var(--sem-neg)]" dir="ltr">
                      (+ عجز {fmt(liveShortfall)})
                    </span>
                  )}
                </>
              )}
            </div>
            {canSettle && (
              <>
                <Button
                  size="sm"
                  className="gap-1.5 font-bold"
                  onClick={() => setShowCollectModal(true)}
                  title="قبض النقد وتوريد الشحنات مباشرة"
                >
                  <Wallet aria-hidden className="size-4" />{" "}
                  {party.partyType === "COMPANY" ? "تحصيل وتوريد سريع" : "استلام توريد وتسوية"}
                </Button>
                {party.partyType === "COMPANY" && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="gap-1.5 font-bold"
                    onClick={() => {
                      onClose();
                      navigate(`/delivery?tab=settlement&party=${party.id}`);
                    }}
                    title="فتح طابور واستيراد كشف تسوية الشركة المفصّل"
                  >
                    كشف تسوية مفصّل
                  </Button>
                )}
              </>
            )}
            <StoreInTransitChip partyId={party.id} />
            <Button
              variant="ghost"
              size="icon"
              className="absolute end-2 top-2 md:static"
              onClick={onClose}
              aria-label="إغلاق"
            >
              <X aria-hidden className="size-4" />
            </Button>
          </div>
        </div>

        <PartyFinancialSummary party={party} onOrders={openOrders} onStatement={() => setTab("statement")} />
        {canSettle && D(liveShortfall ?? 0).gt(0) && (party.branchId ?? me.data?.branchId) != null && (
          <ShortfallSettlementCard
            party={party}
            branchId={Number(party.branchId ?? me.data?.branchId)}
            cashierName={me.data?.name ?? null}
            onSettled={onChanged}
          />
        )}

        <div
          role="tablist"
          aria-label="أقسام ملف جهة التوصيل"
          className="mb-4 inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "consignments"}
            onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            className={tabBtn(tab === "consignments")}
            onClick={() => setTab("consignments")}
          >
            الإرساليات والفواتير
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "remittances"}
            onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            className={tabBtn(tab === "remittances")}
            onClick={() => setTab("remittances")}
          >
            سجل التوريدات
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "statement"}
            onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            className={tabBtn(tab === "statement")}
            onClick={() => setTab("statement")}
          >
            كشف الحساب
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "members"}
            onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            className={tabBtn(tab === "members")}
            onClick={() => setTab("members")}
          >
            حسابات الشركة والمندوبين
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "commission"}
            onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            className={tabBtn(tab === "commission")}
            onClick={() => setTab("commission")}
          >
            قاعدة العمولة
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "settings"}
            onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            className={tabBtn(tab === "settings")}
            onClick={() => setTab("settings")}
          >
            بيانات الجهة
          </button>
        </div>

        <div hidden={tab !== "consignments"}>
          <ConsignmentsTab
            party={party}
            canEdit={canManageParty}
            canSettle={canSettle}
            state={orderState}
            onState={setOrderState}
          />
        </div>
        <div hidden={tab !== "remittances"}>
          <RemittancesTab party={party} active={tab === "remittances"} />
        </div>
        <div hidden={tab !== "statement"}>
          <StatementTab party={party} active={tab === "statement"} />
        </div>
        {tab === "members" && (
          <div className="pb-4 md:pb-6"><PartyMembersTab partyId={party.id} canEdit={canManageParty} /></div>
        )}
        {tab === "commission" && (
          <div className="pb-4 md:pb-6"><CommissionRuleTab partyId={party.id} canEdit={canManageParty} /></div>
        )}
        {tab === "settings" && (
          <div className="pb-4 md:pb-6"><SettingsTab
            party={party}
            canManage={canManageParty}
            canRecover={canRecover}
            onChanged={onChanged}
          /></div>
        )}

        {showCollectModal && (
          <CollectConsignmentDialog
            partyId={party.id}
            partyName={party.name}
            open={showCollectModal}
            onOpenChange={setShowCollectModal}
            onCompleted={() => {
              setShowCollectModal(false);
              onChanged();
            }}
          />
        )}
      </div>
    </div>
  );
}

function PartyMembersTab({ partyId, canEdit }: { partyId: number; canEdit: boolean }) {
  const me = trpc.auth.me.useQuery();
  const canAdd = lifecycleActionAllowed(me.data, "delivery.addPartyMember", canEdit);
  const canRemove = lifecycleActionAllowed(me.data, "delivery.removePartyMember", canEdit);
  const members = trpc.delivery.partyMembers.useQuery({ partyId });
  const accounts = trpc.delivery.courierAccounts.useQuery(undefined, { enabled: canAdd });
  const utils = trpc.useUtils();
  const [userId, setUserId] = useState("");
  const [memberRole, setMemberRole] = useState<"DRIVER" | "MANAGER" | "ACCOUNTANT">("DRIVER");
  const refresh = () => {
    void utils.delivery.partyMembers.invalidate({ partyId });
    void utils.delivery.courierAccounts.invalidate();
  };
  const addM = trpc.delivery.addPartyMember.useMutation({
    onSuccess: () => { notify.ok("تم ربط الحساب بالجهة"); setUserId(""); refresh(); },
    onError: (e) => notify.err(e),
  });
  const removeM = trpc.delivery.removePartyMember.useMutation({
    onSuccess: () => { notify.ok("تم إيقاف العضوية"); refresh(); },
    onError: (e) => notify.err(e),
  });
  return (
    <div className="space-y-3">
      {canAdd && (
        <div className="grid gap-2 rounded-xl border bg-card p-3 sm:grid-cols-[1fr_180px_auto]">
          <AppSelect aria-label="حساب الدخول للعضو" value={userId} onValueChange={(next) => setUserId(next)} className="px-3 py-2 text-sm">
            <option value="">اختر حساب دخول نشطاً</option>
            {(accounts.data ?? []).filter((a) => a.linkedPartyId == null || Number(a.linkedPartyId) === partyId).map((a) => (
              <option key={a.id} value={a.id}>{a.name} {a.username ? `(${a.username})` : ""}</option>
            ))}
          </AppSelect>
          <AppSelect aria-label="دور العضو في الشركة" value={memberRole} onValueChange={(next) => setMemberRole(next as typeof memberRole)} className="px-3 py-2 text-sm">
            <option value="DRIVER">سائق</option>
            <option value="MANAGER">مدير الشركة</option>
            <option value="ACCOUNTANT">محاسب الشركة</option>
          </AppSelect>
          <Button disabled={!userId || addM.isPending} onClick={() => addM.mutate({ partyId, userId: Number(userId), memberRole })}>إضافة الحساب</Button>
        </div>
      )}
      <div className="divide-y rounded-xl border bg-card">
        {(members.data ?? []).map((m) => (
          <div key={m.id} className="flex items-center justify-between gap-3 p-3 text-sm">
            <div>
              <b>{m.name ?? m.username ?? `#${m.userId}`}</b>
              <span className="ms-2 text-xs text-muted-foreground">{m.memberRole === "DRIVER" ? "سائق" : m.memberRole === "MANAGER" ? "مدير" : "محاسب"}</span>
              {!m.isActive && <span className="ms-2 text-xs text-destructive">موقوف</span>}
            </div>
            {canRemove && m.isActive && <Button variant="outline" size="sm" disabled={removeM.isPending} onClick={() => removeM.mutate({ partyId, userId: Number(m.userId) })}>إزالة</Button>}
          </div>
        ))}
        {members.isError && (
          <ErrorState
            message={members.error?.message || "تعذّر تحميل حسابات أعضاء جهة التوصيل."}
            onRetry={() => void members.refetch()}
          />
        )}
        {!members.isLoading && !members.isError && (members.data?.length ?? 0) === 0 && <div className="p-6 text-center text-sm text-muted-foreground">لا توجد حسابات مرتبطة.</div>}
      </div>
    </div>
  );
}

function ShortfallSettlementCard({
  party,
  branchId,
  cashierName,
  onSettled,
}: {
  party: PartyRow;
  branchId: number;
  cashierName: string | null;
  onSettled: () => void;
}) {
  const utils = trpc.useUtils();
  const shortfallStr = D(party.shortfallOwedAmount ?? 0).toFixed(2);
  const [amount, setAmount] = useState(shortfallStr);
  const [notes, setNotes] = useState("");
  const [tender, setTender] = useState<InboundTenderSelection>(DEFAULT_CASH_TENDER);
  const [reqId, setReqId] = useState(() => crypto.randomUUID());
  const winRef = useRef<Window | null>(null);
  const activeShift = trpc.shifts.current.useQuery(
    { branchId },
    { enabled: branchId > 0, staleTime: 30_000, retry: false },
  );
  useEffect(() => {
    setAmount(shortfallStr);
  }, [shortfallStr]);
  const settleMut = trpc.delivery.settle.useMutation({
    onSuccess: () => {
      const win = winRef.current;
      winRef.current = null;
      notify.ok("تم تحصيل عجز الجهة", `قُبض ${fmt(amount)} د.ع وسُوّي العجز`);
      void printShortfallSettlementVoucher(
        {
          kind: "SETTLE_SHORTFALL",
          voucherNumber: `SHF-${party.id}-${reqId.slice(0, 8)}`,
          partyName: party.name,
          amount,
          actionType: "تحصيل عجز جهة توصيل",
          paymentMethod: tender.mode === "SPLIT" ? "MIXED" : tender.mode === "CARD" ? "CARD" : "CASH",
          ...(tender.payments?.length ? { payments: tender.payments } : {}),
          ...(activeShift.data?.id && tender.hasCashLeg ? { shiftId: activeShift.data.id, cashBucket: "DRAWER" } : {}),
          cashierName,
          reason: notes || null,
        },
        win ? { into: win } : undefined,
      );
      setNotes("");
      setTender(DEFAULT_CASH_TENDER);
      setReqId(crypto.randomUUID());
      void utils.delivery.invalidate();
      onSettled();
    },
    onError: (e) => {
      try { winRef.current?.close(); } catch { /* noop */ }
      winRef.current = null;
      notify.err(e);
    },
  });
  const amtDec = D(amount || 0);
  const maxDec = D(shortfallStr);
  return (
    <div className="mb-4 rounded-xl border border-destructive/40 bg-destructive/5 p-3.5 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-extrabold text-destructive">
          تحصيل العجز المستحق على الجهة ({fmt(shortfallStr)} د.ع)
        </span>
        <span className="text-muted-foreground">
          يدعم الاستلام نقداً أو بالبطاقة أو تقسيم المبلغ بينهما
        </span>
      </div>
      <div className="grid gap-2.5 sm:grid-cols-3">
        <MoneyInput
          value={amount}
          onChange={setAmount}
          ariaLabel="مبلغ تسوية العجز"
          className="h-9 text-end tabular-nums bg-background"
        />
        <Input
          aria-label="ملاحظة تسوية العجز"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="ملاحظة تسوية العجز (اختياري)"
          className="h-9 text-xs bg-background sm:col-span-2"
        />
      </div>
      <DeliveryInboundTenderPicker
        branchId={branchId}
        sessionKey={`party-shortfall:${party.id}:${reqId}`}
        due={amtDec.gt(0) ? amtDec.toFixed(2) : "0.00"}
        disabled={settleMut.isPending}
        value={tender}
        onChange={setTender}
      />
      <div className="flex justify-end">
        <Button
          size="sm"
          disabled={
            settleMut.isPending ||
            !tender.ready ||
            amtDec.lte(0) ||
            amtDec.gt(maxDec)
          }
          onClick={() => {
            winRef.current = preopenDocumentWindow();
            const tenderPayload =
              tender.mode === "SPLIT" && tender.payments?.length
                ? { payments: tender.payments }
                : tender.mode === "CARD"
                  ? {
                      paymentMethod: "CARD" as const,
                      ...(tender.reference ? { reference: tender.reference } : {}),
                      ...(tender.externalPaymentAttemptId != null
                        ? { externalPaymentAttemptId: tender.externalPaymentAttemptId }
                        : {}),
                      ...(tender.externalPaymentDeviceId
                        ? { externalPaymentDeviceId: tender.externalPaymentDeviceId }
                        : {}),
                    }
                  : { paymentMethod: "CASH" as const };
            settleMut.mutate({
              partyId: party.id,
              amount: amtDec.toFixed(2),
              ...(activeShift.data?.id && tender.hasCashLeg ? { targetShiftId: activeShift.data.id } : {}),
              notes: notes.trim() || null,
              ...tenderPayload,
              clientRequestId: reqId,
            });
          }}
        >
          {settleMut.isPending ? "جارٍ التسوية…" : `تأكيد تحصيل العجز (${fmt(amtDec.toFixed(2))} د.ع)`}
        </Button>
      </div>
    </div>
  );
}

function StoreInTransitChip({ partyId }: { partyId: number }) {
  const q = trpc.delivery.storeInTransit.useQuery({ partyId }, { staleTime: 30_000 });
  if (!q.data || q.data.count === 0) return null;
  return (
    <div className="rounded-lg border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-1.5 text-sm" title="طلبات متجر مُرسَلة معه لم يؤكَّد تسليمها — قيمتها ليست ضمن «نقد بذمّتها» بعد (تُضاف عند تأكيد التسليم)">
      <span className="text-[var(--sem-warn)] font-bold">طرود متجر بالطريق: {q.data.count}</span>
      <b className="ms-1.5 tabular-nums text-[var(--sem-warn)]" dir="ltr">{fmt(q.data.value)} د.ع</b>
    </div>
  );
}

// ───────────────────────── قاعدة العمولة (Slice G، ٢٩/٨/٢٦) ─────────────────────────
// بلاغ المالك: «محاسبياً لا تتم التسوية على المندوب والشركة يجب أن يكون كل شيء مؤتمتاً تلقائياً».
// هذه الطبقة الأولى: إدخال قاعدةٍ لكلّ جهةٍ ومعاينة العمولة المتوقّعة قبل ربطها بقيدٍ محاسبيّ آليّ
// (يأتي في Slice I بعد إذن المالك على النموذج). القاعدة الافتراضية المُقترَحة FLAT_PER_DELIVERY
// (أكثر النماذج شيوعاً في العراق: مبلغٌ ثابتٌ لكلّ توصيلٍ بصرف النظر عن الأجرة).
const RULE_TYPE_LABEL: Record<string, string> = {
  FLAT_PER_DELIVERY: "ثابت لكل توصيل",
  PERCENT_OF_FEE: "نسبة من أجرة التوصيل",
  PERCENT_OF_ORDER: "نسبة من قيمة الطلب",
  HYBRID: "ثابت + نسبة",
};
function CommissionRuleTab({ partyId, canEdit }: { partyId: number; canEdit: boolean }) {
  const me = trpc.auth.me.useQuery();
  const canUpdateParty = lifecycleActionAllowed(me.data, "delivery.updateParty", canEdit);
  const canSaveRule = lifecycleActionAllowed(me.data, "delivery.saveCommissionRule", canEdit);
  const canDeleteRule = lifecycleActionAllowed(me.data, "delivery.deleteCommissionRule", canEdit);
  const utils = trpc.useUtils();
  const list = trpc.delivery.listCommissionRules.useQuery({ partyId });
  // H2 (٢٩/٨/٢٦): علَم استبدال الأجرة بالعمولة عند التسوية — يُقرأ من getParty، ويُغيَّر بـupdateParty.
  const partyFull = trpc.delivery.getParty.useQuery({ id: partyId });
  const updateParty = trpc.delivery.updateParty.useMutation({
    onSuccess: () => {
      notify.ok("حُدِّث تفعيل استبدال الأجرة بالعمولة");
      utils.delivery.getParty.invalidate({ id: partyId });
    },
    onError: (e) => notify.err(e),
  });
  const useCommissionActive = !!partyFull.data?.useCommissionForSettlement;
  // معاينة حيّة: أدخِل أجرةً وقيمة طلبٍ افتراضيّة ← احسب العمولة التي ستُصرف بحسب القواعد الفعّالة.
  const [previewFee, setPreviewFee] = useState("5000");
  const [previewOrder, setPreviewOrder] = useState("50000");
  const preview = trpc.delivery.previewCommission.useQuery(
    { partyId, deliveryFee: D(previewFee || 0).toNumber(), orderTotal: D(previewOrder || 0).toNumber() },
    { enabled: !!(list.data && list.data.length > 0) },
  );
  const [form, setForm] = useState<{
    id: number | null;
    ruleType: "FLAT_PER_DELIVERY" | "PERCENT_OF_FEE" | "PERCENT_OF_ORDER" | "HYBRID";
    flatAmount: string;
    percentValue: string;
    minGuarantee: string;
    maxCap: string;
    notes: string;
  }>({ id: null, ruleType: "FLAT_PER_DELIVERY", flatAmount: "2000", percentValue: "", minGuarantee: "", maxCap: "", notes: "" });
  const save = trpc.delivery.saveCommissionRule.useMutation({
    onSuccess: () => {
      notify.ok(form.id ? "حُدِّثت قاعدة العمولة" : "أُنشئت قاعدة العمولة");
      utils.delivery.listCommissionRules.invalidate({ partyId });
      setForm({ id: null, ruleType: "FLAT_PER_DELIVERY", flatAmount: "2000", percentValue: "", minGuarantee: "", maxCap: "", notes: "" });
    },
    onError: (e) => notify.err(e),
  });
  const del = trpc.delivery.deleteCommissionRule.useMutation({
    onSuccess: () => { notify.ok("حُذفت القاعدة"); utils.delivery.listCommissionRules.invalidate({ partyId }); },
    onError: (e) => notify.err(e),
  });
  const rows = list.data ?? [];
  const needsFlat = form.ruleType === "FLAT_PER_DELIVERY" || form.ruleType === "HYBRID";
  const needsPercent = form.ruleType !== "FLAT_PER_DELIVERY";
  const submit = () => {
    if (needsFlat && D(form.flatAmount || 0).lte(0)) { notify.err("أدخل مبلغاً ثابتاً موجباً"); return; }
    if (needsPercent && D(form.percentValue || 0).lte(0)) { notify.err("أدخل نسبةً موجبة"); return; }
    save.mutate({
      id: form.id,
      partyId,
      ruleType: form.ruleType,
      flatAmount: needsFlat ? form.flatAmount : null,
      percentValue: needsPercent ? form.percentValue : null,
      minGuarantee: form.minGuarantee || null,
      maxCap: form.maxCap || null,
      notes: form.notes || null,
      isActive: true,
    });
  };
  return (
    <div className="space-y-4">
      {/* H2 (٢٩/٨/٢٦): بطاقة تفعيل الاستبدال المحاسبيّ. تظهر فقط لمن يستطيع التعديل، ولا يُفعَّل
          إلّا حين تكون للجهة قاعدةٌ فعّالة (الخادم يرفض غير ذلك بلا لبس). */}
      {canUpdateParty && (
        <div className={cn(
          "rounded-lg border p-4",
          useCommissionActive
            ? "border-[var(--sem-pos)]/45 bg-[var(--sem-pos-bg)]"
            : "border-dashed bg-muted/30",
        )}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex-1 space-y-1">
              <h4 className="text-sm font-extrabold">
                {useCommissionActive ? "التسوية المحاسبيّة مُفعَّلة" : "تفعيل التسوية بالعمولة"}
              </h4>
              <p className="text-xs text-muted-foreground">
                عند التفعيل: دفعُ أجور هذه الجهة يستبدل الأجرة بمبلغ العمولة (بحسب القاعدة أعلاه)،
                والفارقُ يُقيَّد إيراد توصيلٍ للمكتبة تلقائياً.
                {!useCommissionActive && rows.length === 0 && (
                  <span className="ms-1 font-bold text-[var(--sem-warn)]">أضف قاعدةً فعّالة أولاً.</span>
                )}
              </p>
            </div>
            <Button
              variant={useCommissionActive ? "outline" : "default"}
              disabled={updateParty.isPending || (!useCommissionActive && rows.length === 0)}
              onClick={async () => {
                const ok = await confirm({
                  variant: useCommissionActive ? "warning" : "info",
                  title: useCommissionActive ? "إيقاف الاستبدال المحاسبيّ" : "تفعيل الاستبدال المحاسبيّ",
                  description: useCommissionActive
                    ? "بعد الإيقاف: يعود دفعُ الأجرة كاملةً للمندوب بلا اقتطاعٍ لصالح المكتبة."
                    : "بعد التفعيل: كلّ دفعِ أجرةٍ لاحقٍ سيقيّد الفارق بين الأجرة والعمولة إيراداً للمكتبة. يمكن التراجع لاحقاً بلا أثر على القيود السابقة.",
                  confirmText: useCommissionActive ? "إيقاف" : "تفعيل",
                });
                if (!ok) return;
                updateParty.mutate({ id: partyId, useCommissionForSettlement: !useCommissionActive });
              }}
            >
              {updateParty.isPending ? "جارٍ…" : useCommissionActive ? "إيقاف" : "تفعيل"}
            </Button>
          </div>
        </div>
      )}

      <div className="rounded-lg border bg-[var(--sem-info-bg)] p-3 text-xs text-[var(--sem-info)]">
        قاعدة العمولة تُقيَّم لكلّ إرساليّة عند التسوية. {useCommissionActive
          ? <span className="font-bold">القيد المحاسبيّ التلقائيّ <b>مُفعَّل</b> — الفارقُ إيرادٌ للمكتبة.</span>
          : "التفعيل اختياريّ (بطاقة التفعيل أعلاه)."}
      </div>

      {rows.length > 0 && (
        <div className="rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="text-right">النمط</TableHead>
                <TableHead className="text-left">القيم</TableHead>
                <TableHead className="text-left">الحدود</TableHead>
                <TableHead className="text-center">الحالة</TableHead>
                <TableHead className="text-center">إجراء</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="font-bold">{RULE_TYPE_LABEL[r.ruleType] ?? r.ruleType}</TableCell>
                  <TableCell className="text-left text-xs tabular-nums" dir="ltr">
                    {r.flatAmount ? `ثابت: ${fmt(r.flatAmount)} د.ع` : ""}
                    {r.flatAmount && r.percentValue ? " + " : ""}
                    {r.percentValue ? `${r.percentValue}%` : ""}
                  </TableCell>
                  <TableCell className="text-left text-xs tabular-nums" dir="ltr">
                    {r.minGuarantee ? `≥ ${fmt(r.minGuarantee)}` : ""}
                    {r.minGuarantee && r.maxCap ? " · " : ""}
                    {r.maxCap ? `≤ ${fmt(r.maxCap)}` : ""}
                  </TableCell>
                  <TableCell className="text-center">
                    {r.isActive
                      ? <Badge variant="secondary" className="bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]">فعالة</Badge>
                      : <Badge variant="outline">معطلة</Badge>}
                  </TableCell>
                  <TableCell className="text-center">
                    {(canSaveRule || canDeleteRule) && (
                      <div className="flex justify-center gap-1">
                        <Button size="sm" variant="outline" disabled={!canSaveRule} onClick={() => setForm({
                          id: Number(r.id),
                          ruleType: r.ruleType as never,
                          flatAmount: String(r.flatAmount ?? ""),
                          percentValue: String(r.percentValue ?? ""),
                          minGuarantee: String(r.minGuarantee ?? ""),
                          maxCap: String(r.maxCap ?? ""),
                          notes: r.notes ?? "",
                        })}>تعديل</Button>
                        <Button size="sm" variant="destructive" onClick={() => del.mutate({ id: Number(r.id) })} disabled={!canDeleteRule || del.isPending}>حذف</Button>
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {list.isError && (
        <ErrorState
          message={list.error?.message || "تعذّر تحميل قواعد العمولة."}
          onRetry={() => void list.refetch()}
        />
      )}

      {rows.length === 0 && !list.isLoading && !list.isError && (
        <EmptyState icon={Banknote} title="لا قاعدة عمولة بعد" description="أَضِف قاعدةً كي يحسب النظام العمولة المتوقّعة لكلّ إرساليّة." />
      )}

      {rows.length > 0 && (
        <div className="rounded-lg border p-4">
          <h4 className="mb-3 text-sm font-extrabold">معاينة العمولة</h4>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <label className="text-xs font-bold">أجرة التوصيل (د.ع)</label>
              <MoneyInput value={previewFee} onChange={setPreviewFee} ariaLabel="أجرة التوصيل للمعاينة" />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-bold">قيمة الطلب (الدفع عند الاستلام)</label>
              <MoneyInput value={previewOrder} onChange={setPreviewOrder} ariaLabel="قيمة الطلب للمعاينة" />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-bold">العمولة المحسوبة</label>
              <div className="flex h-9 items-center rounded-md border bg-muted/30 px-3 text-base font-black tabular-nums text-[var(--sem-pos)]" dir="ltr">
                {preview.data ? `${fmt(preview.data.commission)} د.ع` : preview.isLoading ? "…" : "—"}
              </div>
            </div>
          </div>
          {preview.data && (
            <p className="mt-2 text-xs text-muted-foreground">
              {preview.data.breakdown.minApplied ? "طُبِّق الحدّ الأدنى المضمون." : preview.data.breakdown.maxApplied ? "طُبِّق الحدّ الأعلى." : "احتساب مباشر بلا حدود."}
            </p>
          )}
        </div>
      )}

      {canSaveRule && (
        <div className="rounded-lg border p-4">
          <h4 className="mb-3 text-sm font-extrabold">{form.id ? "تعديل القاعدة" : "قاعدة جديدة"}</h4>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor="comm-rule-type" className="text-xs font-bold">النمط</label>
              <AppSelect
                id="comm-rule-type"
                aria-label="نمط قاعدة العمولة"
                value={form.ruleType}
                onValueChange={(v) => setForm((f) => ({ ...f, ruleType: v as never }))}
                placeholder="اختر النمط"
              >
                <option value="FLAT_PER_DELIVERY">ثابت لكل توصيل (الأكثر شيوعاً)</option>
                <option value="PERCENT_OF_FEE">نسبة من أجرة التوصيل</option>
                <option value="PERCENT_OF_ORDER">نسبة من قيمة الطلب</option>
                <option value="HYBRID">ثابت + نسبة</option>
              </AppSelect>
            </div>
            {needsFlat && (
              <div className="space-y-1">
                <label className="text-xs font-bold">المبلغ الثابت (د.ع)</label>
                <MoneyInput value={form.flatAmount} onChange={(v) => setForm((f) => ({ ...f, flatAmount: v }))} ariaLabel="المبلغ الثابت" />
              </div>
            )}
            {needsPercent && (
              <div className="space-y-1">
                <label htmlFor="comm-rule-pct" className="text-xs font-bold">النسبة (%)</label>
                <Input id="comm-rule-pct" aria-label="النسبة المئوية للعمولة" value={form.percentValue} onChange={(e) => setForm((f) => ({ ...f, percentValue: e.target.value }))} placeholder="30" />
              </div>
            )}
            <div className="space-y-1">
              <label className="text-xs font-bold">حدّ أدنى مضمون (اختياري)</label>
              <MoneyInput value={form.minGuarantee} onChange={(v) => setForm((f) => ({ ...f, minGuarantee: v }))} ariaLabel="حدّ أدنى" />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-bold">حدّ أعلى (اختياري)</label>
              <MoneyInput value={form.maxCap} onChange={(v) => setForm((f) => ({ ...f, maxCap: v }))} ariaLabel="حدّ أعلى" />
            </div>
            <div className="space-y-1 sm:col-span-2">
              <label htmlFor="comm-rule-notes" className="text-xs font-bold">ملاحظات</label>
              <Input id="comm-rule-notes" aria-label="ملاحظات قاعدة العمولة" value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} placeholder="اختياريّ — وصفٌ أو استثناء" />
            </div>
          </div>
          <div className="mt-3 flex gap-2">
            <Button onClick={submit} disabled={save.isPending}>{save.isPending ? ACTION_LABELS.saving : (form.id ? "حفظ" : "إضافة قاعدة")}</Button>
            {form.id && (
              <Button variant="outline" onClick={() => setForm({ id: null, ruleType: "FLAT_PER_DELIVERY", flatAmount: "2000", percentValue: "", minGuarantee: "", maxCap: "", notes: "" })}>إلغاء</Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ───────────────────────── بيانات الجهة ─────────────────────────
function SettingsTab({ party, canManage, canRecover, onChanged }: { party: PartyRow; canManage: boolean; canRecover: boolean; onChanged: () => void }) {
  const me = trpc.auth.me.useQuery();
  const canSetActive = lifecycleActionAllowed(me.data, "delivery.setPartyActive", canManage);
  const utils = trpc.useUtils();
  const full = trpc.delivery.getParty.useQuery({ id: party.id });
  const accounts = trpc.delivery.courierAccounts.useQuery(undefined, { enabled: canManage });
  const [form, setForm] = useState<{
    name: string; phone: string; phone2: string; defaultFee: string; floatLimit: string;
    nationalId: string; vehicleInfo: string; notes: string; userId: number | null;
    maxOpenParcelAgeDays: number;
  } | null>(null);
  // تهيئة النموذج من الجلب الكامل مرّة واحدة (getParty يحمل الحقول التي لا تعيدها listParties).
  useEffect(() => {
    if (full.data && form === null) {
      setForm({
        name: full.data.name ?? "",
        phone: full.data.phone ?? "",
        phone2: full.data.phone2 ?? "",
        defaultFee: String(full.data.defaultFee ?? "0"),
        floatLimit: full.data.floatLimit != null ? String(full.data.floatLimit) : "",
        nationalId: full.data.nationalId ?? "",
        vehicleInfo: full.data.vehicleInfo ?? "",
        notes: full.data.notes ?? "",
        userId: full.data.userId != null ? Number(full.data.userId) : null,
        maxOpenParcelAgeDays: (full.data as { maxOpenParcelAgeDays?: number | null }).maxOpenParcelAgeDays != null
          ? Number((full.data as { maxOpenParcelAgeDays?: number | null }).maxOpenParcelAgeDays)
          : 7,
      });
    }
  }, [full.data, form]);
  const update = trpc.delivery.updateParty.useMutation({
    onSuccess: () => { notify.ok("حُفظت بيانات الجهة"); utils.delivery.getParty.invalidate({ id: party.id }); onChanged(); },
    onError: (e) => notify.err(e),
  });
  const setActive = trpc.delivery.setPartyActive.useMutation({
    onSuccess: () => { notify.ok("حُدِّثت حالة الجهة"); onChanged(); },
    onError: (e) => notify.err(e),
  });
  const [recoverAmount, setRecoverAmount] = useState("");
  const [recoverNotes, setRecoverNotes] = useState("");
  // مفتاح idempotency ثابت أثناء المحاولة الواحدة، **يتجدّد بعد كل نجاح** — استردادٌ ثانٍ
  // بنفس المبلغ (دفعتان متساويتان) كان يُبتلع replay صامتاً بتوست نجاحٍ كاذب (مراجعة ٩/٨).
  const [recoverReqId, setRecoverReqId] = useState(() => crypto.randomUUID());
  const recoverWinRef = useRef<Window | null>(null);
  const recover = trpc.delivery.recoverWriteOff.useMutation({
    onSuccess: (r) => {
      const win = recoverWinRef.current;
      recoverWinRef.current = null;
      const recAmt = (r as { recovered?: string }).recovered ?? recoverAmount;
      notify.ok("سُجِّل الاسترداد", `دخل الدرج ${fmt(recAmt)} د.ع وعُكست الخسارة`);
      void printShortfallSettlementVoucher(
        {
          kind: "RECOVER_WRITEOFF",
          voucherNumber: `RWO-${party.id}-${recoverReqId.slice(0, 8)}`,
          partyName: party.name,
          amount: recAmt,
          actionType: "استرداد عجز مشطوب",
          paymentMethod: "CASH",
          cashierName: me.data?.name ?? null,
          reason: recoverNotes || null,
        },
        win ? { into: win } : undefined,
      );
      setRecoverAmount(""); setRecoverNotes(""); setRecoverReqId(crypto.randomUUID()); onChanged();
    },
    onError: (e) => {
      try { recoverWinRef.current?.close(); } catch { /* noop */ }
      recoverWinRef.current = null;
      notify.err(e);
    },
  });

  if (!form) return <div className="p-8 text-center text-muted-foreground">{ACTION_LABELS.loading}</div>;
  const moneyOk = (v: string) => /^\d+(\.\d{1,2})?$/.test(v);

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="rounded-xl border bg-card p-4">
        <h3 className="mb-3 font-extrabold">تعديل البيانات {!canManage && <span className="text-xs font-normal text-muted-foreground">(بحاجة إلى صلاحية إدارة التوصيل)</span>}</h3>
        <fieldset disabled={!canManage} className="space-y-2.5">
          <label className="block text-sm font-bold">الاسم
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="mt-1 h-10" />
          </label>
          <div className="grid gap-2.5 sm:grid-cols-2">
            <label className="block text-sm font-bold">الهاتف
              <IntlPhoneInput value={form.phone} onChange={(v) => setForm({ ...form, phone: v })} ariaLabel="هاتف الجهة" />
            </label>
            <label className="block text-sm font-bold">هاتف ٢
              <IntlPhoneInput value={form.phone2} onChange={(v) => setForm({ ...form, phone2: v })} ariaLabel="هاتف الجهة الثاني" />
            </label>
          </div>
          <div className="grid gap-2.5 sm:grid-cols-2">
            <label className="block text-sm font-bold">أجرة افتراضية (د.ع)
              <MoneyInput value={form.defaultFee} onChange={(v) => setForm({ ...form, defaultFee: v })} className="mt-1 h-10 text-end tabular-nums" ariaLabel="الأجرة الافتراضية" />
            </label>
            <label className="block text-sm font-bold">سقف العهدة (د.ع — فارغ = بلا حدّ)
              <MoneyInput value={form.floatLimit} onChange={(v) => setForm({ ...form, floatLimit: v })} className="mt-1 h-10 text-end tabular-nums" ariaLabel="سقف العهدة" />
            </label>
          </div>
          <label className="block text-sm font-bold">مهلة التوصيل للطرد المفتوح (بالأيام — 0 لإيقاف الحجب)
            <Input
              type="number"
              min={0}
              max={365}
              dir="ltr"
              value={String(form.maxOpenParcelAgeDays)}
              onChange={(e) => {
                const raw = e.target.value.trim();
                const n = raw === "" ? 0 : Math.max(0, Math.min(365, Math.trunc(Number(raw) || 0)));
                setForm({ ...form, maxOpenParcelAgeDays: n });
              }}
              className="mt-1 h-10 tabular-nums"
              aria-label="عتبة تاخير الطرد المفتوح بالايام"
            />
            <span className="mt-1 block text-xs font-normal text-muted-foreground">يرفض الخادم اسناد طرود جديدة للجهة عند تجاوز هذا العمر بلا توريد او ارجاع (اضبط 0 لتجاوز الحجب التلقائي لهذه الجهة).</span>
          </label>
          <div className="grid gap-2.5 sm:grid-cols-2">
            <label className="block text-sm font-bold">رقم الهوية
              <Input value={form.nationalId} onChange={(e) => setForm({ ...form, nationalId: e.target.value })} className="mt-1 h-10" />
            </label>
            <label className="block text-sm font-bold">المركبة
              <Input value={form.vehicleInfo} onChange={(e) => setForm({ ...form, vehicleInfo: e.target.value })} className="mt-1 h-10" placeholder="نوع/لون/رقم اللوحة" />
            </label>
          </div>

          <label className="block text-sm font-bold">ملاحظات
            <Input value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} className="mt-1 h-10" />
          </label>
          <label className="block text-sm font-bold">حساب بوابة الجهة
            <AppSelect
              className="mt-1 h-10 px-3 text-sm"
              value={String(form.userId ?? "")}
              onValueChange={(next) => setForm({ ...form, userId: next ? Number(next) : null })}
            >
              <option value="">بلا حساب دخول</option>
              {(accounts.data ?? [])
                .filter((a) => a.linkedPartyId == null || a.linkedPartyId === party.id)
                .map((a) => <option key={a.id} value={a.id}>{a.name}{a.username ? ` (${a.username})` : ""}</option>)}
            </AppSelect>
            <span className="mt-1 block text-xs font-normal text-muted-foreground">ربط أو تغيير الحساب ممنوع تلقائياً إذا كان سيُخفي إرساليات مفتوحة عن مستخدم قائم.</span>
          </label>
          <div className="flex gap-2 pt-1">
            <Button
              className="flex-1"
              disabled={update.isPending || !form.name.trim() || !moneyOk(form.defaultFee) || (form.floatLimit !== "" && !moneyOk(form.floatLimit))}
              onClick={() => update.mutate({
                id: party.id,
                name: form.name.trim(),
                phone: form.phone || null,
                phone2: form.phone2 || null,
                defaultFee: form.defaultFee,
                floatLimit: form.floatLimit === "" ? null : form.floatLimit,
                nationalId: form.nationalId || null,
                vehicleInfo: form.vehicleInfo || null,
                notes: form.notes || null,
                userId: form.userId,
                maxOpenParcelAgeDays: form.maxOpenParcelAgeDays,
              })}
            >{update.isPending ? ACTION_LABELS.saving : "حفظ"}</Button>

          </div>
        </fieldset>
        {canSetActive && <Button className="mt-3" variant="outline" disabled={setActive.isPending} onClick={() => setActive.mutate({ id: party.id, isActive: !party.isActive })}>{party.isActive ? "تعطيل الجهة" : "تفعيل الجهة"}</Button>}
      </div>

      {canRecover && (
        <div className="rounded-xl border bg-card p-4">
          <h3 className="mb-1 font-extrabold">استرداد عجز مشطوب</h3>
          <p className="mb-3 text-xs text-muted-foreground">
            المندوب أعاد نقداً سبق شطبُه خسارةً: يدخل النقد الدرج وتُعكس الخسارة من الأرباح.
            السقف = صافي الخسارة المشطوبة تاريخياً لهذه الجهة (لا يشمل تصفية العهدة الزائدة عن الفاتورة).
          </p>
          <label className="block text-sm font-bold">المبلغ المسترَدّ (د.ع)
            <MoneyInput value={recoverAmount} onChange={setRecoverAmount} className="mt-1 h-10 text-end tabular-nums" ariaLabel="مبلغ الاسترداد" />
          </label>
          <label className="mt-2.5 block text-sm font-bold">ملاحظة
            <Input value={recoverNotes} onChange={(e) => setRecoverNotes(e.target.value)} className="mt-1 h-10" placeholder="اختياري" />
          </label>
          <Button
            className="mt-3 w-full"
            disabled={recover.isPending || !moneyOk(recoverAmount) || D(recoverAmount || 0).lte(0)}
            onClick={() => { recoverWinRef.current = preopenDocumentWindow(); recover.mutate({ partyId: party.id, amount: recoverAmount, notes: recoverNotes || null, clientRequestId: recoverReqId }); }}
          >{recover.isPending ? "جارٍ…" : "تسجيل الاسترداد"}</Button>
        </div>
      )}
    </div>
  );
}
