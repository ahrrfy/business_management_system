import { lifecycleActionAllowed } from "@/lib/lifecycleActionPermission";
import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { preopenDocumentWindow } from "@/lib/printing/print";
import { printShortfallSettlementVoucher } from "@/lib/printing/cashierLifecycleReceipts";
import { AppSelect } from "@/components/ui/AppSelect";
import { ArrowLeftRight, ShieldCheck, Truck, XCircle } from "lucide-react";
import { ErrorState } from "@/components/PageState";
import { ConvertShortfallToAdvanceDialog } from "@/components/delivery/ConvertShortfallToAdvanceDialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { Badge } from "@/components/ui/badge";
import { confirm } from "@/lib/confirm";
import { notify } from "@/lib/notify";
import { fmt } from "@/lib/money";
import { hasOpenBalance, balanceDirection } from "@shared/predicates";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ListToolbar } from "@/components/list";
import { useUrlFilters } from "@/hooks/useUrlFilters";
import { buildOperationalContactMessage } from "@/lib/whatsapp";
import DeliveryPartyDetail from "@/pages/DeliveryPartyDetail";
import { PartyBoardSection } from "@/components/delivery/PartyBoardSection";
import { ACTION_LABELS } from "@shared/actionLabels";
import { moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { statementQueueRemaining } from "@/components/delivery/companyStatementQueue";

type Party = RouterOutputs["delivery"]["listParties"][number];

function ageDays(iso: string | null): number | null {
  if (!iso) return null;
  const ms = Date.now() - new Date(iso).getTime();
  return Math.max(0, Math.floor(ms / 86400000));
}
export default function DeliveryParties() {
  const me = trpc.auth.me.useQuery();
  const role = me.data?.role as RoleKey | undefined;
  const override = (me.data?.permissionsOverride ?? null) as PermissionMap | null;
  const isManager = lifecycleActionAllowed(me.data, "delivery.createParty", !!role && moduleAccessAllowed(role, override, "store", "FULL", ["manager"]));
  const canRequestWriteOff = lifecycleActionAllowed(me.data, "delivery.writeOff", !!role && moduleAccessAllowed(role, override, "store", "FULL", ["manager"]));
  const canReviewWriteOff = lifecycleActionAllowed(me.data, "delivery.listWriteOffRequests", !!role && moduleAccessAllowed(
    role,
    override,
    "store",
    "FULL",
    ["manager"],
  ));
  // مرآة deliveryCashierProcedure بما فيها المنح الصريح.
  const canSettle = lifecycleActionAllowed(me.data, "delivery.settle", !!role && moduleAccessAllowed(role, override, "store", "FULL", ["cashier", "manager"]));
  const canConvertShortfall = lifecycleActionAllowed(me.data, "delivery.convertShortfallToAdvance", !!role && moduleAccessAllowed(role, override, "store", "FULL", ["manager"]));
  const utils = trpc.useUtils();
  const [showCreate, setShowCreate] = useState(false);
  const [settleFor, setSettleFor] = useState<Party | null>(null);
  const [convertFor, setConvertFor] = useState<Party | null>(null);
  const [writeOffFor, setWriteOffFor] = useState<Party | null>(null);
  // «ذمة قائمة» (م١ PR-C): نقدٌ بيد الجهة أو طرودٌ مفتوحة أو أجورٌ لها — فلتر اللوحة (filterOutstanding)، محفوظ في querystring.
  // detail: لوحة تفاصيل الجهة (٩/٨) — في الرابط كي تفتحها روابط الفواتير مباشرة.
  const [f, setF, resetF] = useUrlFilters({ outstandingOnly: "", detail: "", branchId: "" });
  const parsedBranchId = f.branchId ? Number(f.branchId) : undefined;
  const list = trpc.delivery.listParties.useQuery({
    branchId: parsedBranchId && Number.isFinite(parsedBranchId) && parsedBranchId > 0 ? parsedBranchId : undefined,
  });
  // ٩/٨: الكشف المطبوع السريع استُبدل بلوحة التفاصيل (كشف حيّ يشمل أمانات الأجرة التي كان
  // الكشف القديم يُسقطها صامتاً + جمع Decimal بدل Number العائم + المرجع = رقم الفاتورة الفعلي).
  const detailFor = f.detail ? (list.data ?? []).find((p) => String(p.id) === f.detail) ?? null : null;

  if (list.isError) return <div className="p-6"><ErrorState onRetry={() => list.refetch()} /></div>;
  const allRows = list.data ?? [];
  const outstandingOnly = f.outstandingOnly === "1";
  const activeFilterCount = outstandingOnly ? 1 : 0;
  // Codex #1012 P2 — التصدير والعدّاد يتبعان الفلتر: «ذمّة قائمة فقط» يُصدّر ما تعرضه اللوحة لا كلّ الجهات.
  // نفس معيار `filterOutstanding`: طرودٌ مفتوحة أو عهدةٌ مخزَّنة (نقد+عجز) أو أجورٌ مستحقّة له.
  const isPartyOutstanding = (p: Party): boolean =>
    p.openConsignments > 0
    || hasOpenBalance(p)
    || Number((p as { feesOwedAmount?: string }).feesOwedAmount ?? "0") > 0;
  const boardMatchingRows = allRows.filter((p) => p.isActive || isPartyOutstanding(p));
  const visibleRows = outstandingOnly ? boardMatchingRows.filter(isPartyOutstanding) : boardMatchingRows;

  return (
    <div className="space-y-5 p-4 md:p-6" dir="rtl">
      {canReviewWriteOff && (
        <WriteOffApprovalQueue
          userId={Number(me.data?.id ?? 0)}
          isOwner={me.data?.isOwner === true}
          onChanged={() => {
            void utils.delivery.listParties.invalidate();
            void utils.delivery.listWriteOffRequests.invalidate();
          }}
        />
      )}

      <ListToolbar
        title="جهات التوصيل وذممها"
        pageTitle
        add={isManager ? { onClick: () => setShowCreate(true), label: "جهة جديدة" } : undefined}
        count={visibleRows.length}
        loading={list.isLoading}
        activeFilterCount={activeFilterCount}
        onResetFilters={resetF}
        onRefresh={() => void list.refetch()}
        refreshing={list.isFetching}
        exportSpec={{
          filename: "جهات-التوصيل",
          sheetName: "الجهات",
          rows: visibleRows,
          formats: ["xlsx", "csv"],
          columns: [
            { key: "name", header: "الجهة" },
            { key: "phone", header: "الهاتف", map: (r) => r.phone ?? "" },
            { key: "partyType", header: "النوع", map: (r) => (r.partyType === "COMPANY" ? "شركة" : "مندوب") },
            // Slice DFP1 (٣٠/٨/٢٦) — ٤ أعمدة منفصلة (partyExposure) بدل «نقد بذمّتها» الملتبس.
            { key: "currentBalance", header: "بذمته (نقد+عجز مقبول)", money: true },
            { key: "parcelsInTransitAmount", header: "طرود بالطريق", money: true, map: (r) => (r as { parcelsInTransitAmount?: string }).parcelsInTransitAmount ?? "0" },
            { key: "deliveredUncollectedAmount", header: "سلم لم يحصل", money: true, map: (r) => (r as { deliveredUncollectedAmount?: string }).deliveredUncollectedAmount ?? "0" },
            { key: "feesOwedAmount", header: "أجور مستحقّة له", money: true, map: (r) => (r as { feesOwedAmount?: string }).feesOwedAmount ?? "0" },
            { key: "openConsignments", header: "شحنات مفتوحة" },
            { key: "oldestOutstanding", header: "أقدم مستحق (يوم)", map: (r) => ageDays(r.oldestOutstanding) ?? "" },
            { key: "isActive", header: "الحالة", map: (r) => (r.isActive ? "نشط" : "معطّل") },
          ],
        }}
        filters={
          <label className="inline-flex h-9 items-center gap-1.5 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={f.outstandingOnly === "1"}
              onChange={(e) => setF({ outstandingOnly: e.target.checked ? "1" : "" })}
            />
            ذمّة قائمة فقط (نقد بيده أو طرود مفتوحة أو أجور له)
          </label>
        }
      />

      {/* م١ PR-C: لوحة الخمسة أعمدة (delivery.partyBoard) بدل الجدول القديم — التسوية اليوميّة بتأكيدٍ واحد من الصفّ،
          وأفعال الجهات القائمة (العهدة السائبة · الشطب · واتساب) تبقى لمن يملكها؛ رأس اللوحة يُشتقّ من صفوفها المعروضة. */}
      <PartyBoardSection
        outstandingOnly={outstandingOnly}
        onOpenDetail={(row) => setF({ detail: String(row.partyId) })}
        // حوارا العهدة السائبة/الشطب يتطلّبان رصيداً مخزَّناً مفتوحاً — المسند المشترك (D2) لا فحصُ إشارةٍ بيد.
        onSettleLoose={canSettle ? (row) => { const p = allRows.find((x) => Number(x.id) === row.partyId); if (p && hasOpenBalance(p)) setSettleFor(p); } : undefined}
        onWriteOff={canRequestWriteOff ? (row) => { const p = allRows.find((x) => Number(x.id) === row.partyId); if (p && hasOpenBalance(p)) setWriteOffFor(p); } : undefined}
        contactFor={(row) => {
          const p = allRows.find((x) => Number(x.id) === row.partyId);
          if (!p) return null;
          return {
            phone: p.phone,
            alternativePhones: [(p as { phone2?: string | null }).phone2],
            label: "واتساب " + p.name,
            message: buildOperationalContactMessage({
              partyName: p.name,
              entityLabel: p.partyType === "COMPANY" ? "شركة التوصيل" : "المندوب",
              status: p.openConsignments > 0 ? p.openConsignments + " شحنة مفتوحة" : "لا شحنات مفتوحة",
              nextAction: balanceDirection(p, "deliveryParty") === "receivable" ? "توجد عهدة قيد التسوية بقيمة " + fmt(p.currentBalance) + " د.ع." : null,
            }),
            gate: { module: "store", level: "READ" },
          };
        }}
      />

      {showCreate && <CreatePartyDialog onClose={() => setShowCreate(false)} onDone={() => { setShowCreate(false); utils.delivery.listParties.invalidate(); }} />}
      {settleFor && (
        <SettleDialog
          party={settleFor}
          defaultBranchId={parsedBranchId && Number.isFinite(parsedBranchId) && parsedBranchId > 0 ? parsedBranchId : undefined}
          onClose={() => setSettleFor(null)}
          onDone={() => { setSettleFor(null); utils.delivery.listParties.invalidate(); }}
          onConvertToAdvance={
            canConvertShortfall &&
            settleFor.partyType === "INDIVIDUAL" &&
            (settleFor.hasLinkedDriverUser || settleFor.userId != null)
              ? () => {
                  const target = settleFor;
                  setSettleFor(null);
                  setConvertFor(target);
                }
              : undefined
          }
        />
      )}
      {convertFor && (
        <ConvertShortfallToAdvanceDialog
          party={convertFor}
          defaultBranchId={parsedBranchId && Number.isFinite(parsedBranchId) && parsedBranchId > 0 ? parsedBranchId : undefined}
          onClose={() => setConvertFor(null)}
          onDone={() => {
            setConvertFor(null);
            void utils.delivery.listParties.invalidate();
            void utils.delivery.partyBoard.invalidate();
            void utils.delivery.partyStatement.invalidate();
          }}
        />
      )}
      {writeOffFor && <WriteOffDialog party={writeOffFor} defaultBranchId={parsedBranchId && Number.isFinite(parsedBranchId) && parsedBranchId > 0 ? parsedBranchId : undefined} onClose={() => setWriteOffFor(null)} onDone={() => { setWriteOffFor(null); utils.delivery.listParties.invalidate(); void utils.delivery.listWriteOffRequests.invalidate(); }} />}
      {detailFor && (
        <DeliveryPartyDetail
          party={detailFor}
          onClose={() => setF({ detail: "" })}
          onChanged={() => { utils.delivery.listParties.invalidate(); utils.delivery.getParty.invalidate({ id: detailFor.id }); utils.delivery.partyStatement.invalidate(); }}
        />
      )}
    </div>
  );
}

function Modal({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--pos-overlay)] backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label={title} dir="rtl" onClick={onClose}>
      <div className="w-full max-w-md rounded-2xl bg-card p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <h3 className="mb-4 text-lg font-extrabold">{title}</h3>
        {children}
      </div>
    </div>
  );
}

function CreatePartyDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [partyType, setPartyType] = useState<"INDIVIDUAL" | "COMPANY">("INDIVIDUAL");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [defaultFee, setDefaultFee] = useState("0");
  const [userId, setUserId] = useState<number | null>(null);
  // الحساب الأول سائق للفرد أو مدير للشركة؛ بقية عضويات الشركة تُدار بعد إنشاء الجهة.
  const accounts = trpc.delivery.courierAccounts.useQuery();
  const available = (accounts.data ?? []).filter((a) => a.linkedPartyId == null);
  const m = trpc.delivery.createParty.useMutation({ onSuccess: () => { notify.ok("أُضيفت الجهة"); onDone(); }, onError: (e) => notify.err(e) });
  return (
    <Modal title="جهة توصيل جديدة" onClose={onClose}>
      <label htmlFor="create-party-type" className="mb-1.5 block text-sm font-bold">النوع</label>
      <AppSelect id="create-party-type" aria-label="النوع" className="mb-3 h-11 px-3 text-sm" value={partyType} onValueChange={(next) => setPartyType(next as typeof partyType)}>
        <option value="INDIVIDUAL">مندوب فرد</option>
        <option value="COMPANY">شركة توصيل</option>
      </AppSelect>
      <label htmlFor="create-party-name" className="mb-1.5 block text-sm font-bold">الاسم</label>
      <Input id="create-party-name" aria-label="اسم جهة التوصيل" value={name} onChange={(e) => setName(e.target.value)} className="mb-3 h-11" />
      <label className="mb-1.5 block text-sm font-bold">الهاتف</label>
      <IntlPhoneInput value={phone} onChange={setPhone} className="mb-3" ariaLabel="هاتف جهة التوصيل" />
      <label className="mb-1.5 block text-sm font-bold">أجرة توصيل افتراضية (د.ع)</label>
      <MoneyInput value={defaultFee} onChange={setDefaultFee} className="mb-3 h-11 text-end tabular-nums" ariaLabel="الأجرة الافتراضية" />
      <label htmlFor="create-party-user" className="mb-1.5 block text-sm font-bold">حساب بوابة الجهة (اختياري)</label>
      <AppSelect id="create-party-user" aria-label="حساب بوابة الجهة" className="mb-1 h-11 px-3 text-sm" value={String(userId ?? "")} onValueChange={(next) => setUserId(next ? Number(next) : null)}>
        <option value="">بلا حساب دخول</option>
        {available.map((a) => (
          <option key={a.id} value={a.id}>{a.name}{a.username ? ` (${a.username})` : ""}</option>
        ))}
      </AppSelect>
      <p className="mb-4 text-xs text-muted-foreground">
        {partyType === "COMPANY"
          ? "الحساب الأول يصبح مديراً للشركة؛ وبعد الإنشاء يمكن إضافة عدة سائقين ومديرين ومحاسبين من صفحة الجهة."
          : "الحساب المختار يصبح سائق الجهة ويرى الطلبات المسندة إليه في «توصيلاتي»."}
      </p>
      <div className="flex gap-2.5">
        <Button variant="outline" className="flex-1" onClick={onClose}>إلغاء</Button>
        <Button className="flex-1" disabled={m.isPending || !name.trim()} onClick={() => m.mutate({ partyType, name: name.trim(), phone: phone || null, userId: userId ?? undefined, defaultFee: /^\d+(\.\d{1,2})?$/.test(defaultFee) ? defaultFee : "0" })}>{m.isPending ? ACTION_LABELS.saving : "إضافة"}</Button>
      </div>
    </Modal>
  );
}

function SettleDialog({
  party,
  defaultBranchId,
  onClose,
  onDone,
  onConvertToAdvance,
}: {
  party: Party;
  defaultBranchId?: number;
  onClose: () => void;
  onDone: () => void;
  onConvertToAdvance?: () => void;
}) {
  const me = trpc.auth.me.useQuery();
  const [amount, setAmount] = useState(String(Number(party.currentBalance ?? 0)));
  // IDEMPOTENCY (تدقيق ٢/٧): مفتاح ثابت لكل جلسة حوار (لا UUID جديد لكل نقرة) ⇒ النقر المزدوج
  // يُعاد كـreplay على الخادم بدل تسجيل تسويتين نقديّتين.
  const [reqId] = useState(() => crypto.randomUUID());
  const winRef = useRef<Window | null>(null);
  const m = trpc.delivery.settle.useMutation({
    onSuccess: () => {
      const win = winRef.current;
      winRef.current = null;
      notify.ok("سُجِّلت التسوية");
      void printShortfallSettlementVoucher(
        {
          kind: "SETTLE_SHORTFALL",
          voucherNumber: `SET-${party.id}-${reqId.slice(0, 8)}`,
          partyName: party.name,
          amount,
          actionType: "تسوية عهدة سائبة",
          paymentMethod: "CASH",
          cashierName: me.data?.name ?? null,
        },
        win ? { into: win } : undefined,
      );
      onDone();
    },
    onError: (e) => {
      try { winRef.current?.close(); } catch { /* noop */ }
      winRef.current = null;
      notify.err(e);
    },
  });
  return (
    <Modal title={`تسوية عهدة «${party.name}»`} onClose={onClose}>
      <p className="mb-2 text-sm text-muted-foreground">العهدة الحالية: <span dir="ltr" className="font-bold tabular-nums">{fmt(party.currentBalance)} د.ع</span>. يدفع المندوب نقداً (يدخل درج وردية مفتوحة).</p>
      {/* ٩/٨: الخادم يقصر هذا المسار على العهدة السائبة — نقد الإرساليات المفتوحة يُورَّد من
          شاشة «تسوية المناديب» كي تُقيَّد فواتيره وتُخفَّض ذمم عملائه (لا فاتورة تبقى معلّقة). */}
      {party.openConsignments > 0 && (
        <div className="mb-3 space-y-1.5 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2.5 py-2 text-xs font-bold text-[var(--sem-warn)]">
          <p>
            لهذه الجهة {party.openConsignments} إرسالية مفتوحة — نقدُها يُستلم من «إدارة التوصيل ← تصفية المناديب والشركات» (توريد بالإرسالية)، وهذا الحوار للعهدة السائبة فقط (عجوزات سابقة/تحصيلات متجر).
          </p>
          <Link
            href={`/delivery?tab=settlement&party=${party.id}`}
            className="inline-block underline hover:opacity-80"
          >
            الانتقال لتصفية الإرساليات المفتوحة ←
          </Link>
        </div>
      )}
      <label className="mb-1.5 block text-sm font-bold">المبلغ المُسدَّد (د.ع)</label>
      <MoneyInput value={amount} onChange={setAmount} className="mb-4 h-11 text-end text-lg font-bold tabular-nums" ariaLabel="مبلغ التسديد" />
      {onConvertToAdvance && (
        <Button
          type="button"
          variant="secondary"
          className="mb-3 w-full gap-1.5 text-xs"
          onClick={onConvertToAdvance}
        >
          <ArrowLeftRight aria-hidden className="size-3.5" />
          تحويل العجز المصنّف إلى سلفة راتب (للمندوب الموظف)
        </Button>
      )}
      <div className="flex gap-2.5">
        <Button variant="outline" className="flex-1" onClick={onClose}>إلغاء</Button>
        <Button
          className="flex-1"
          disabled={m.isPending || !/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0}
          onClick={() => {
            const resolvedBranchId = party.branchId ?? defaultBranchId ?? me.data?.branchId ?? undefined;
            winRef.current = preopenDocumentWindow();
            m.mutate({
              partyId: party.id,
              ...(resolvedBranchId != null && Number(resolvedBranchId) > 0 ? { branchId: Number(resolvedBranchId) } : {}),
              amount,
              clientRequestId: reqId,
            });
          }}
        >
          {m.isPending ? ACTION_LABELS.saving : "تسجيل التسوية"}
        </Button>
      </div>
    </Modal>
  );
}

function WriteOffDialog({ party, defaultBranchId, onClose, onDone }: { party: Party; defaultBranchId?: number; onClose: () => void; onDone: () => void }) {
  const [amount, setAmount] = useState(String(Number(party.currentBalance ?? 0)));
  const [reason, setReason] = useState("");
  const [evidenceNote, setEvidenceNote] = useState("");
  const [attachmentUrl, setAttachmentUrl] = useState("");
  // ٩/٨ — الشطب الموجَّه: عجز إرساليةٍ بعينها يُشطَب باختيارها فتُقفَل (WRITTEN_OFF) وتُقيَّد
  // فاتورتُها وتُبرَّأ ذمّة عميلها (المندوب حصّل وضيّع — الزبون بريء). بدونه كانت الإرسالية
  // تبقى «زومبي» في شاشة التوريد تقبل توريداً لاحقاً يقلب الرصيد سالباً. «عهدة سائبة» تبقى
  // للعجوزات غير المرتبطة بإرسالية (الخادم يحرس الحالتين).
  const [consignmentId, setConsignmentId] = useState<string>("");
  /**
   * Codex P1 (٢٥/٨): قائمةُ الشطب لا نقبل أن تُخفي الترقيمُ إرساليةً — الموظّف يحتاج أن يجدها
   * ليختارها. نجلب كلّ الصفحات تلقائياً (٥٠٠ لكل نداء).
   */
  const open = trpc.delivery.openConsignments.useInfiniteQuery(
    { partyId: party.id, limit: 500 },
    { getNextPageParam: (last) => last.nextCursor ?? undefined },
  );
  useEffect(() => {
    if (open.hasNextPage && !open.isFetchingNextPage) void open.fetchNextPage();
  }, [open.hasNextPage, open.isFetchingNextPage, open.fetchNextPage]);
  const openRows = (open.data?.pages ?? [])
    .flatMap((p) => p.rows)
    .filter((c) => c.parcelStatus === "DELIVERED" && c.moneyStatus !== "SETTLED");
  const chosen = openRows.find((c) => String(c.id) === consignmentId) ?? null;
  const chosenRemaining = chosen ? statementQueueRemaining(chosen) : null;
  // IDEMPOTENCY (تدقيق ٢/٧): مفتاح ثابت لكل جلسة حوار — النقر المزدوج لا يشطب العجز مرّتين.
  const [reqId] = useState(() => crypto.randomUUID());
  const m = trpc.delivery.writeOff.useMutation({ onSuccess: () => { notify.ok("أُرسل طلب الشطب بانتظار اعتماد مستقل"); onDone(); }, onError: (e) => notify.err(e) });
  const effAmount = chosenRemaining != null ? chosenRemaining.toFixed(2) : amount;
  const submit = async () => {
    const ok = await confirm({
      variant: "danger",
      title: "إرسال طلب شطب عجز",
      description: chosen
        ? `سيُنشأ طلب لمراجعة شطب الإرسالية ${chosen.consignmentNumber} بقيمة ${fmt(effAmount)} د.ع. لن تُغلق الإرسالية ولن يتغير أي رصيد أو قيد قبل اعتماد مراجع توصيل مستقل ومخوّل.`
        : `سيُنشأ طلب لمراجعة شطب ${fmt(effAmount)} د.ع من العهدة السائبة لـ«${party.name}». لا أثر مالي قبل الاعتماد المستقل.`,
      confirmText: "إرسال الطلب",
      requireText: party.name,
    });
    const resolvedBranchId =
      (chosen as { branchId?: number | null } | null)?.branchId ??
      party.branchId ??
      defaultBranchId ??
      undefined;
    if (ok) m.mutate({
      partyId: party.id,
      ...(resolvedBranchId != null && Number(resolvedBranchId) > 0 ? { branchId: Number(resolvedBranchId) } : {}),
      amount: effAmount,
      reason: reason.trim(),
      evidenceNote: evidenceNote.trim() || undefined,
      attachmentUrl: attachmentUrl.trim() || undefined,
      consignmentId: chosen ? chosen.id : undefined,
      clientRequestId: reqId,
    });
  };
  return (
    <Modal title={`طلب شطب عجز «${party.name}»`} onClose={onClose}>
      <p className="mb-3 text-sm text-destructive">هذا مستند طلب فقط؛ لا يتغير الرصيد ولا الإرسالية قبل اعتماد مراجع توصيل مستقل ومخوّل.</p>
      <label htmlFor="writeoff-consignment" className="mb-1.5 block text-sm font-bold">ما الذي يُشطب؟</label>
      <AppSelect
        id="writeoff-consignment"
        aria-label="ما الذي يُشطب"
        className="mb-3 h-11 px-3 text-sm"
        value={consignmentId}
        onValueChange={(next) => setConsignmentId(next)}
      >
        <option value="">عهدة سائبة (غير مرتبطة بإرسالية مفتوحة)</option>
        {openRows.map((c) => (
          <option key={c.id} value={String(c.id)}>
            إرسالية {c.consignmentNumber} — {c.invoiceNumber ?? ""} — متبقٍّ {fmt(statementQueueRemaining(c).toFixed(2))} د.ع
          </option>
        ))}
      </AppSelect>
      <label className="mb-1.5 block text-sm font-bold">المبلغ المشطوب (د.ع)</label>
      <MoneyInput
        value={effAmount}
        onChange={setAmount}
        disabled={chosenRemaining != null}
        className="mb-1 h-11 text-end text-lg font-bold tabular-nums"
        ariaLabel="مبلغ التعديل"
      />
      {chosenRemaining != null && (
        <p className="mb-2 text-xs text-muted-foreground">شطب الإرسالية يكون بكامل متبقّيها — تُقفل وتُقيَّد فاتورتها مسدَّدة وتُبرَّأ ذمّة العميل.</p>
      )}
      <label htmlFor="writeoff-reason" className="mb-1.5 block text-sm font-bold">السبب</label>
      <Input id="writeoff-reason" aria-label="سبب الشطب" value={reason} onChange={(e) => setReason(e.target.value)} className="mb-3 h-11" placeholder="سبب الشطب (3 أحرف فأكثر)" />
      <label htmlFor="writeoff-evidence" className="mb-1.5 block text-sm font-bold">وصف الإثبات</label>
      <Input id="writeoff-evidence" aria-label="وصف الإثبات" value={evidenceNote} onChange={(e) => setEvidenceNote(e.target.value)} className="mb-3 h-11" placeholder="محضر فقد/مطابقة أو مرجع المراجعة" />
      <label htmlFor="writeoff-attachment" className="mb-1.5 block text-sm font-bold">رابط المرفق (بديل عن الوصف)</label>
      <Input id="writeoff-attachment" aria-label="رابط المرفق" value={attachmentUrl} onChange={(e) => setAttachmentUrl(e.target.value)} className="mb-4 h-11" placeholder="https://..." dir="ltr" />
      <div className="flex gap-2.5">
        <Button variant="outline" className="flex-1" onClick={onClose}>إلغاء</Button>
        <Button className="flex-1 bg-destructive text-destructive-foreground hover:bg-destructive/90" disabled={m.isPending || !/^\d+(\.\d{1,2})?$/.test(effAmount) || Number(effAmount) <= 0 || reason.trim().length < 3 || (!evidenceNote.trim() && !attachmentUrl.trim())} onClick={submit}>{m.isPending ? ACTION_LABELS.sending : "إرسال طلب الشطب"}</Button>
      </div>
    </Modal>
  );
}

const WRITEOFF_STATUS_LABEL: Record<string, string> = {
  PENDING: "معلق",
  APPROVED: "معتمد",
  REJECTED: "مرفوض / مسحوب",
  STALE: "منتهي الصلاحية",
};

function WriteOffApprovalQueue({
  userId,
  isOwner,
  onChanged,
}: {
  userId: number;
  isOwner: boolean;
  onChanged: () => void;
}) {
  const me = trpc.auth.me.useQuery();
  const canApprove = lifecycleActionAllowed(me.data, "delivery.approveWriteOffRequest", true);
  const canReject = lifecycleActionAllowed(me.data, "delivery.rejectWriteOffRequest", true);
  const [statusFilter, setStatusFilter] = useState<"PENDING" | "APPROVED" | "REJECTED" | "STALE" | "ALL">("PENDING");
  const pending = trpc.delivery.listWriteOffRequests.useQuery(
    statusFilter === "ALL" ? undefined : { status: statusFilter },
  );
  const [rejectReasons, setRejectReasons] = useState<Record<number, string>>({});
  const approveSnapRef = useRef<{ win: Window | null; row: { id: number | string; partyName: string; amount: string; reason: string } } | null>(null);
  const approve = trpc.delivery.approveWriteOffRequest.useMutation({
    onSuccess: () => {
      const snap = approveSnapRef.current;
      approveSnapRef.current = null;
      notify.ok("اعتُمد طلب الشطب وطُبّق الأثر ذرّياً");
      if (snap) {
        void printShortfallSettlementVoucher(
          {
            kind: "SETTLE_SHORTFALL",
            voucherNumber: `WO-${snap.row.id}`,
            partyName: snap.row.partyName,
            amount: snap.row.amount,
            actionType: "اعتماد شطب عجز",
            cashierName: me.data?.name ?? null,
            reason: snap.row.reason,
          },
          snap.win ? { into: snap.win } : undefined,
        );
      }
      onChanged();
    },
    onError: (e) => {
      try { approveSnapRef.current?.win?.close(); } catch { /* noop */ }
      approveSnapRef.current = null;
      notify.err(e);
    },
  });
  const reject = trpc.delivery.rejectWriteOffRequest.useMutation({
    onSuccess: () => { notify.ok("رُفض طلب الشطب بلا أثر مالي"); onChanged(); },
    onError: (e) => notify.err(e),
  });
  const cancelReq = trpc.delivery.cancelWriteOffRequest.useMutation({
    onSuccess: () => { notify.ok("تم سحب طلب الشطب وفك الحجز بلا أثر مالي"); onChanged(); },
    onError: (e) => notify.err(e),
  });
  const rows = pending.data ?? [];
  const busy = approve.isPending || reject.isPending || cancelReq.isPending;
  return (
    <section className="rounded-xl border bg-card p-4" aria-label="طلبات شطب عهدة COD">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 font-bold"><ShieldCheck className="size-4" aria-hidden /> مراجعة طلبات الشطب</h2>
          <p className="text-xs text-muted-foreground">الطالب لا يعتمد طلبه (باستثناء المالك)، ويمكن لمقدّم الطلب أو المالك سحب الطلب المعلّق.</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {(["PENDING", "APPROVED", "REJECTED", "STALE", "ALL"] as const).map((st) => (
            <Button
              key={st}
              type="button"
              size="sm"
              variant={statusFilter === st ? "default" : "outline"}
              className="h-7 px-2.5 text-xs"
              onClick={() => setStatusFilter(st)}
            >
              {st === "ALL" ? "الكل" : WRITEOFF_STATUS_LABEL[st]}
            </Button>
          ))}
          {!pending.isError ? <Badge variant="outline">{rows.length}</Badge> : null}
        </div>
      </div>
      {pending.isLoading ? (
        <p className="text-sm text-muted-foreground">{ACTION_LABELS.loading}</p>
      ) : pending.isError ? (
        <ErrorState onRetry={() => void pending.refetch()} />
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">لا طلبات شطب في هذا التصنيف.</p>
      ) : (
        <div className="space-y-3">
          {rows.map((row) => {
            const own = Number(row.requestedBy) === userId;
            const blockedBySod = own && !isOwner;
            const isPendingRow = row.status === "PENDING";
            const reason = rejectReasons[Number(row.id)] ?? "";
            return (
              <article key={row.id} className="rounded-lg border p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <p className="font-bold">#{row.id} — {row.partyName} — {fmt(row.amount)} د.ع</p>
                    <p className="text-xs text-muted-foreground">{row.consignmentNumber ? `إرسالية ${row.consignmentNumber}` : "عهدة سائبة"} · الطالب: {row.requesterName}</p>
                    <p className="mt-1 text-sm">{row.reason}</p>
                    <p className="text-xs text-muted-foreground">الإثبات: {row.evidenceNote ?? row.attachmentUrl ?? "—"}</p>
                    {row.reviewNote && (
                      <p className="mt-1 text-xs text-muted-foreground">ملاحظة القرار: {row.reviewNote}</p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline">{WRITEOFF_STATUS_LABEL[row.status] ?? row.status}</Badge>
                    {isPendingRow && blockedBySod && <Badge variant="outline">طلبك — يلزم مراجع آخر</Badge>}
                  </div>
                </div>
                {isPendingRow && (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <Input
                      className="min-w-48 flex-1"
                      aria-label={`سبب رفض أو سحب طلب الشطب رقم ${row.id}`}
                      value={reason}
                      onChange={(e) => setRejectReasons((old) => ({ ...old, [Number(row.id)]: e.target.value }))}
                      placeholder="سبب الرفض أو السحب (3 أحرف فأكثر)"
                    />
                    <Button
                      size="sm"
                      disabled={!canApprove || blockedBySod || busy}
                      onClick={async () => {
                        const ok = await confirm({
                          variant: "danger",
                          title: `اعتماد طلب الشطب #${row.id}`,
                          description: `سيُطبّق الشطب بقيمة ${fmt(row.amount)} د.ع الآن داخل معاملة واحدة بعد إعادة مطابقة النسخة وفصل المهام.`,
                          confirmText: "اعتماد وتطبيق",
                        });
                        if (ok) {
                          approveSnapRef.current = {
                            win: preopenDocumentWindow(),
                            row: { id: row.id, partyName: row.partyName, amount: row.amount, reason: row.reason },
                          };
                          approve.mutate({
                            id: Number(row.id),
                            expectedVersion: Number(row.basePartyVersion),
                            decisionKey: `writeoff-approve-${row.id}-${userId}`,
                          });
                        }
                      }}
                    >
                      <ShieldCheck className="size-4" aria-hidden /> اعتماد
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="text-destructive"
                      disabled={!canReject || blockedBySod || reason.trim().length < 3 || busy}
                      onClick={() => reject.mutate({
                        id: Number(row.id),
                        expectedVersion: Number(row.basePartyVersion),
                        decisionKey: `writeoff-reject-${row.id}-${userId}`,
                        reason: reason.trim(),
                      })}
                    >
                      <XCircle className="size-4" aria-hidden /> رفض
                    </Button>
                    {(own || isOwner) && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={reason.trim().length < 3 || busy}
                        onClick={() => cancelReq.mutate({
                          id: Number(row.id),
                          expectedVersion: Number(row.basePartyVersion),
                          decisionKey: `writeoff-cancel-${row.id}-${userId}`,
                          reason: reason.trim(),
                        })}
                      >
                        سحب الطلب
                      </Button>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
