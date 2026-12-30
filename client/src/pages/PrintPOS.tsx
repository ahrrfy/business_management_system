/**
 * نقطة بيع قسم الطباعة والاستنساخ — شاشة خدمات باللمسة الواحدة.
 * تصميم Claude Design المعتمد: السلة فوق ← الدفع/لوحة الأرقام تحتها (عمود واحد يمين) ← الخدمات بطاقات يسار.
 * تُباع الخدمات بنقرة (بلا باركود)، السعر قابل للتعديل، والمواد (ورق/حبر) تُخصم بصمت خلف الكواليس
 * (الكلفة شأن إداري لا يراه الكاشير). إيصال حراري ٨٠mm + وردية + تقريب نقدي IQD — كنظامك تماماً.
 */
import { confirm } from "@/lib/confirm";
import { AppSelect } from "@/components/ui/AppSelect";
import { fmtDate, fmtDateTime, fmtTime } from "@/lib/date";
import { D, round2, roundCashIQD, formatIqd } from "@/lib/money";
import { printShiftOpen, openCashDrawer, isPaired, isWebUsbSupported, pairPrinter, tryReconnectPrinter, getServerBridgeStatus, serverPrintTest } from "@/lib/printing/print";
import { reservePrintWindow, releaseReservedPrintWindow } from "@/lib/printing/brand";
import { isCustomPriceSku } from "@/lib/printServices";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { isDisconnected, useConnectivity } from "@/lib/offline/connectivity";
import { useOfflineCatalogSync } from "@/lib/offline/catalogSync";
import {
  cachePrintServices,
  readCachedPrintServices,
} from "@/lib/offline/printServicesCache";
import { RecipeVariantPickerDialog } from "@/components/recipe/RecipeVariantPickerDialog";
import {
  buildOfflinePrintPayloadAndReceipt,
  toPrintSaleLines,
  triggerPrintPosShippingLabel,
  usePrintCustomizableLines,
} from "@/components/recipe/usePrintCustomizableLines";
import {
  serializeRecipeSelectionsKey,
  type RecipeLineSelectionWithMeta,
} from "@shared/recipeVariantSelection";
import { allocateOfflineReceiptNumber, assertCanCapture, enqueueOfflineItem, getDeviceCode, isOfflineSaleEnabled } from "@/lib/offline/outbox";
import { OfflineSyncChip } from "@/components/offline/OfflineSyncChip";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import { Printer, Search, Sun, Moon, Power, Globe, Check, X, Receipt as ReceiptIcon, Banknote, CreditCard, RefreshCw, Zap, AlertTriangle, Pencil, Vault, Clock, Undo2 } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { normalizeNumberInput } from "@shared/numberNormalize";
import { CopyButton } from "@/components/CopyButton";
import { notify } from "@/lib/notify";
import { PaymentReferenceField } from "@/components/pos/PaymentReferenceField";
import { loadPosTabsDraft, posTabsDraftKey, savePosTabsDraft, type PosDraftScope } from "@/lib/cartDraft";
import { METHOD_LABEL } from "@/lib/paymentMethod";
import { normalizeSearchText } from "@shared/searchNormalize";
import { POS_EXTERNAL_PAYMENT_PROOF_HINT } from "@shared/posPaymentPolicy";
import { ReceiptOverlay } from "@/components/pos/ReceiptOverlay";
import { CreditApprovalDialog } from "@/components/pos/CreditApprovalDialog";
import type { ManagerApprovalInput } from "@shared/managerApproval";
import { type Receipt, type PosPaymentLegDraft, POS_COLORS } from "@/components/pos/posShared";
import { SplitPaymentSection } from "@/components/pos/SplitPaymentSection";
import { computeSplitLegFingerprint, parsePosLegAmountD } from "@/components/pos/posTotals";
import {
  appendPrintSplitLeg,
  buildInitialPrintSplitLegs,
  buildPrintSplitSubmitPayload,
  computePrintPosSplitMetrics,
  patchPrintSplitLeg,
} from "@/components/print-pos/printPosSplitPayment";
import { ShiftCloseDialog } from "@/components/pos/ShiftCloseDialog";
import { PrintCartLine as CartLine } from "@/components/print-pos/PrintCartList";
import { PrintServiceGrid } from "@/components/print-pos/PrintServiceGrid";
import { type OrderChannel } from "@/components/print-pos/PrintPosHeader";
import { HeldOrdersDrawer, type HeldSaleOrder } from "@/components/print-pos/HeldOrdersDrawer";
import { PrintPosHeader, PrintPosHeaderActions } from "@/components/print-pos/PrintPosHeader";
import { useLastPosReceipt } from "@/components/pos/useLastPosReceipt";
import {buildPrintPosReceipt,type PrintReceiptSnapshot} from "@/components/print-pos/printPosReceipt";
import { buildCorrectedPrintReceipt, CheckoutColumn, computePrintEditFinancials, computePrintPosTotals, mapHeldOrderToPrintTabPatch, preparePrintSingleSubmit, resolveHeldPrintEditOverpay, type PaymentMethod, type EditingInvoiceInfo, type PrintEditOverpayMode } from "@/components/print-pos/PrintPosCheckout";
import { useCashierExtraCharges, savedCheckout } from "@/components/pos/useCashierExtraCharges";
import {checkoutExtraTotal,checkoutExtraPayload,clearedChargeOnlyTender,resolvePosCheckoutSplit,splitCombinedCashierPaid,validateCheckoutExtraCharges,UNDERPAID_EXTRA_CHARGES_ERROR} from "@/components/pos/checkoutExtraAmounts";
import { lifecycleActionAllowed } from "@/lib/lifecycleActionPermission";
import type {CheckoutChargesInput,CheckoutChargesResult} from "@shared/checkoutCharges";
import { PrintBottomToolbar } from "@/components/print-pos/PrintBottomToolbar";
import { useBarcodeScanner } from "@/hooks/useBarcodeScanner";
import { useInvoiceReceiptPrinter } from "@/hooks/useInvoiceReceiptPrinter";
import { broadcastRealtimeEvent } from "@/lib/realtime";
import { REALTIME_EVENT_TYPES } from "@shared/realtimeEvents";
import { createPortal } from "react-dom";

// ─── Types ──────────────────────────────────────────────────────────────────
type Svc = RouterOutputs["printPos"]["services"][number];
type ShiftData = RouterOutputs["shifts"]["current"];

type ExternalPaymentDraft = {
  attemptId: number | null;
  requestId: string;
  fingerprint: string;
  state: "INITIATED" | "CONFIRMED";
  deviceId?: string;
};

type Tab = {
  extraCharges?: CheckoutChargesInput;
  checkoutRequestId?:string;
  lastCheckout?: { result: CheckoutChargesResult; recoveryToken: string };
  id: number;
  label: string;
  cart: CartLine[];
  payInput: string;
  method: PaymentMethod;
  customerId: number | null;
  contactName: string;
  contactPhone: string;
  channel: OrderChannel;
  editingInvoice: EditingInvoiceInfo | null;
  editOverpayMode?: PrintEditOverpayMode;
  selUid: number | null;
  /** مرجع ومحاولة الدفع غير النقدي المؤكدة خادمياً. */
  paymentRef: string;
  externalPayment: ExternalPaymentDraft | null;
  splitMode?: boolean;
  splitLegs?: PosPaymentLegDraft[];
  invoiceDiscountType?: "percent" | "amount";
  invoiceDiscountValue?: string;
};

// ─── Dark mode (يتبع الوضع العام للنظام عبر صنف <html>) ──────────────────────
function useDarkMode() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  useEffect(() => {
    const obs = new MutationObserver(() => setDark(document.documentElement.classList.contains("dark")));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => obs.disconnect();
  }, []);
  return dark;
}

// ─── رموز الألوان — موحَّدة مع ثيم النظام (بلاغ المالك «الثيم مختلفٌ عن بقيّة النظام») ─────
//
// ٢٤/٨: كانت `LIGHT/DARK` قيماً `oklch` مثبَّتة بحُوَيْة زرقاء (٢٤٧-٢٦٤) بينما بقيّة النظام
// دافئة (٧٨-٨٢). النتيجة: هذه الشاشة تبدو باردةً غريبةً بجوار الفواتير والتقارير. الحلّ:
// إشارات مباشرة إلى CSS variables (`var(--background)` إلخ) — نفس المتغيّرات المستعملة في
// Tailwind (`bg-card`, `text-foreground`…). التبديل الحيّ Light↔Dark محكومٌ بـ`data-theme` /
// `.dark` على `<html>` كما كان.
const LIGHT = {
  bg: "var(--background)", card: "var(--card)", border: "var(--border)",
  muted: "var(--muted)", mutedFg: "var(--muted-foreground)", fg: "var(--foreground)",
  primary: "var(--primary)", primaryFg: "var(--primary-foreground)", primarySoft: "color-mix(in oklch, var(--primary) 14%, transparent)",
  success: "var(--sem-pos)", amber: "var(--sem-warn)", danger: "var(--destructive)",
  numKey: "var(--muted)", delKey: "color-mix(in oklch, var(--destructive) 12%, var(--card))", delFg: "var(--destructive)",
  overlay: "color-mix(in oklch, var(--foreground) 78%, transparent)",
};
// نفس التوكنات — DARK يعمل تلقائياً حين يحمل `<html>` صنف `.dark` أو `data-theme="dark"` (توكنات
// index.css تعيد تعريف نفسها). نُبقي DARK رمزياً للـtype لكن قيمته هي LIGHT نفسه.
const DARK = LIGHT;
type C = typeof LIGHT;

const SHOP = "مكتبة ومطبعة العربية";
const DEPT = "قسم الطباعة والاستنساخ";
const fmt = (n: number) => Number(n || 0).toLocaleString("en-US");
const riqd = (n: number) => roundCashIQD(n).toNumber();

let TAB_SEQ = 2;
let UID = 1;
const newTab = (id: number, label?: string): Tab => ({
  id,
  label: label ?? `طلب ${id}`,
  cart: [],
  payInput: "",
  method: "CASH",
  customerId: null,
  contactName: "",
  contactPhone: "",
  channel: "WALK_IN",
  editingInvoice: null,
  selUid: null,
  paymentRef: "",
  externalPayment: null,
  splitMode: false,
  splitLegs: [],
});

// ═══════════════════════════════════════════════════════════════════════════
export default function PrintPOS() {
  const dark = useDarkMode();
  const C: C = dark ? DARK : LIGHT;

  const me = trpc.auth.me.useQuery();
  const { printAuthorizedReceipt, printAuthorizedDocument, deferFirstPrint } = useInvoiceReceiptPrinter(me.data, me.data?.id);
  const branches = trpc.branches.list.useQuery();
  // الأدمن/المدير بلا فرع مُسنَد: اختيار الفرع صريحاً قبل فتح الوردية بدل الإسناد الصامت للفرع ١
  // (نظريّ — الأدمن المبذور مُسنَد لفرع). لا يمسّ مستخدماً له فرع (الشرط يسقط فيبقى branchId=فرعه).
  const [pickedBranch, setPickedBranch] = useState<number | null>(null);
  const resolvedBranchId = me.data?.branchId ?? pickedBranch ?? null;
  const branchId = resolvedBranchId ?? 0;
  const isElevatedRole = me.data?.role === "admin" || me.data?.role === "manager";
  const noAssignedBranch = me.data != null && me.data.branchId == null;
  const needsBranchChoice = noAssignedBranch && isElevatedRole && pickedBranch == null;
  const utils = trpc.useUtils();

  // قسم الطباعة: درج/وردية مستقلّة (PRINT_SERVICES) — فصلٌ كامل عن كاشير التجزئة (قرار المالك ٢٣/٧/٢٦).
  // كان يبيع سابقاً عبر درج التجزئة نفسه (RETAIL) ⇒ لا محاسبة نقدية منفصلة.
  const shiftQ = trpc.shifts.current.useQuery(
    { branchId, shiftType: "PRINT_SERVICES" },
    { enabled: resolvedBranchId != null },
  );
  const shift = shiftQ.data;

  // ── طبقة القراءة المحليّة (تعميم الأوفلاين على كاشير الطباعة) ───────────────
  // البلاطات كانت تأتي من الخادم مباشرةً، فالشاشة تُظلم تماماً عند الانقطاع قبل أن يصل
  // الموظّف إلى زرّ الدفع أصلاً. الآن: تُحفَظ آخر قائمةٍ وصلت، وتُقدَّم كما هي عند الانقطاع.
  const connState = useConnectivity();
  const offline = isDisconnected(connState);
  // نبض مزامنة الكتالوج: يُبقي ختم `lastSyncAt` حيّاً — وهو صمّام صلاحية الأسعار الذي
  // يستعمله `assertCanCapture` (أسعارٌ أقدم من ٤٨ ساعة ⇒ لا التقاط).
  useOfflineCatalogSync(me.data ? resolvedBranchId : null);

  const servicesQ = trpc.printPos.services.useQuery({ tier: "RETAIL" }, { enabled: !offline });
  const [cachedServices, setCachedServices] = useState<typeof servicesQ.data>(undefined);
  useEffect(() => {
    if (servicesQ.data?.length) void cachePrintServices("RETAIL", servicesQ.data);
  }, [servicesQ.data]);
  useEffect(() => {
    if (!offline) return;
    let cancelled = false;
    void readCachedPrintServices<NonNullable<typeof servicesQ.data>[number]>("RETAIL").then((snap) => {
      if (!cancelled) setCachedServices(snap?.items);
    });
    return () => { cancelled = true; };
  }, [offline]);
  const services = useMemo(
    () => (offline ? (cachedServices ?? []) : (servicesQ.data ?? [])),
    [offline, cachedServices, servicesQ.data],
  );

  const {
    customizableLinesByVariantId,
    customizableVariantIds,
    variantPicker,
    setVariantPicker,
    openForCartLine,
  } = usePrintCustomizableLines<Svc>({ branchId, offline });

  // الفئات (تبويبات) مشتقّة من الخدمات مع حفظ ترتيب أول ظهور.
  // print-catalog: تبويب «أخرى» (id=0) للخدمات بلا فئة — وإلا تُحجَب من الشبكة كُلّياً
  // (الفئة اختيارية في شاشة تعريف الخدمة، فلا يجوز أن تختفي خدمة صالحة).
  const cats = useMemo(() => {
    const seen = new Map<number, string>();
    let hasUncategorized = false;
    for (const s of services) {
      if (s.categoryId != null) {
        if (!seen.has(s.categoryId)) seen.set(s.categoryId, s.categoryName ?? "خدمات");
      } else hasUncategorized = true;
    }
    const out = Array.from(seen, ([id, name]) => ({ id, name }));
    if (hasUncategorized) out.push({ id: 0, name: "أخرى" });
    return out;
  }, [services]);

  // ── حالة ──
  const [tabs, setTabs] = useState<Tab[]>([newTab(1, "طلب 1")]);
  const [activeId, setActiveId] = useState(1);
  // ٢٤/٨ (تدقيق ذاتيّ، مرآة POS/Reception): عدّاد إضافةٍ صريح — يزيد فقط عند فعل الإضافة (شامل
  // رفعَ الكمية على السطر الأصل). لا يزيد عند حذفٍ/تعديل كمية/تبديل تبويب ⇒ الجدول يتّبع السطر
  // المُضاف/المزاد فوراً بلا قفزاتٍ من حذفٍ آخر (Codex P2 على PR #721).
  const [addTick, setAddTick] = useState(0);
  const tab = tabs.find((t) => t.id === activeId) ?? tabs[0];
  const cart = tab.cart;
  const { rawTotal, invoiceDiscountAmountD, invoiceDiscountAmount, total } = computePrintPosTotals(cart, tab.editingInvoice, tab.invoiceDiscountType, tab.invoiceDiscountValue);
  const {
    splitLegs,
    isSplitPayment,
    splitTotalPaidD,
    splitNonCashOverpay,
    splitLegsValid,
  } = computePrintPosSplitMetrics({
    splitMode: tab.splitMode,
    splitLegs: tab.splitLegs,
    editingInvoice: tab.editingInvoice,
    total,
    extraAmount: checkoutExtraTotal(tab.extraCharges).toFixed(2),chargeOnly:cart.length===0,
  });
  const [confirmingLegId, setConfirmingLegId] = useState<string | null>(null);
  const { effectiveExtraD: extraChargeD, editRemainingDueD } = computePrintEditFinancials(
    tab.editingInvoice,
    total,
    tab.editingInvoice?.extraCharges,
    checkoutExtraTotal(tab.extraCharges),
  );
  const combinedDue = round2(D(total).plus(extraChargeD)).toNumber();
  const printSplitGoodsDue =
    tab.method === "CASH" &&
    (tab.payInput.trim() === "" ||
      (/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(tab.payInput.trim()) &&
        D(tab.payInput.trim()).gte(D(riqd(total)).plus(extraChargeD))))
      ? riqd(total)
      : total;
  const printSplit = resolvePosCheckoutSplit({
    payInput: tab.payInput,
    extraCharges: tab.editingInvoice ? undefined : tab.extraCharges,
    goodsDue: printSplitGoodsDue,
    codMode: false, isSplitPayment, splitLegs, method: tab.method,
  });
  const externalPaymentAmount = tab.editingInvoice
    ? (tab.payInput.trim() !== "" ? D(Math.max(0, Number(tab.payInput || 0))) : editRemainingDueD).toFixed(2)
    : printSplit.externalAmount;
  const externalPaymentFingerprint = `${tab.method}|${externalPaymentAmount}|${(tab.paymentRef ?? "").trim().toUpperCase()}`;
  const externalFullPaymentFingerprint = `${tab.method}|${D(total).plus(extraChargeD).toFixed(2)}|${(tab.paymentRef ?? "").trim().toUpperCase()}`;
  const externalPaymentConfirmed = tab.method === "CASH"
    || (tab.externalPayment?.state === "CONFIRMED" && tab.externalPayment.fingerprint === externalPaymentFingerprint && tab.externalPayment.attemptId != null);
  const externalFullPaymentConfirmed = tab.method === "CASH"
    || (tab.externalPayment?.state === "CONFIRMED" && tab.externalPayment.fingerprint === externalFullPaymentFingerprint && tab.externalPayment.attemptId != null);

  const [catId, setCatId] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const { lastInv, setLastInv, lastReceipt, canReprintLast, reprintLast } = useLastPosReceipt({
    storageKey: `printPos.lastReceipt.${branchId ?? 0}`,
    receipt,
    onReprint: (rec) => { reservePrintWindow(); void printAuthorizedReceipt(rec, true).catch((e) => notify.err(e)); },
  });
  const [shifting, setShifting] = useState(false);
  const [opening, setOpening] = useState("0");
  const [editPriceUid, setEditPriceUid] = useState<number | null>(null);
  const [creditPrompt, setCreditPrompt] = useState<string | null>(null); const pendingSubmitIntentRef = useRef<{ forceFullPayment: boolean; isReservation: boolean; skipPrint?: boolean }>({ forceFullPayment: false, isReservation: false, skipPrint: false });
  const [mgrEmail, setMgrEmail] = useState("");
  const [mgrPwd, setMgrPwd] = useState("");
  const [message, setMessage] = useState<{ kind: "ok" | "warn" | "err"; text: string;
  } | null>(null);
  const [clientRequestId, setClientRequestId] = useState(() => crypto.randomUUID());
  const [printerReady, setPrinterReady] = useState(isPaired());
  const [bridge, setBridge] = useState<{ enabled: boolean; description: string;
  }>({ enabled: false, description: "" });
  const [headerActionsNode, setHeaderActionsNode] = useState<HTMLElement | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const [heldDrawerOpen, setHeldDrawerOpen] = useState(false);
  const heldSalesQ = trpc.printPos.listHeldSales.useQuery(
    { branchId },
    { enabled: resolvedBranchId != null, refetchInterval: false },
  );
  const heldCount = heldSalesQ.data?.length ?? 0;

  useEffect(() => {
    setHeaderActionsNode(document.getElementById("pos-header-actions"));
  }, []);
  // لقطة الإيصال تُلتقط لحظة الإرسال بقيم متّسقة مع ما يسجّله الخادم (نقد مقرّب) ⇒ لا إعادة حساب
  // من حالة لاحقة/سلة مُفرَّغة، ولا «باقي/آجل» وهميّ من فرق التقريب.
  const pendingRef=useRef<PrintReceiptSnapshot|null>(null);

  const effectiveCatId = catId ?? cats[0]?.id ?? null;
  // اسم العميل للإيصال — بـid مباشرةً لا بحثاً في قائمةٍ مقصوصة عند ٥٠٠: العميل ٥٠١ كان يُطبَع
  // إيصاله **بلا اسم** بصمت. (لا خطر «وميض تسعير» هنا بخلاف الكاشير الرئيسي: هذه الشاشة تُثبّت
  // priceTier="RETAIL" ولا تشتقّ فئة السعر من العميل.)
  const selectedCustomerQ = trpc.customers.get.useQuery(
    { customerId: tab.customerId ?? 0 },
    { enabled: tab.customerId != null, staleTime: 60_000 },
  );
  const selectedCustomer = tab.customerId == null ? null : (selectedCustomerQ.data ?? null);

  // ── مسوّدة التبويبات (localStorage) — نفس نمط كاشير التجزئة (cartDraft) بنطاق فرع+مستخدم+وردية ──
  // وردية الطباعة PRINT_SERVICES صفٌّ مستقلّ في جدول الورديات (id فريد عبر الأنواع) ⇒ لا تصادم
  // مفتاح مع مسوّدة كاشير التجزئة على نفس الجهاز.
  const draftScope: PosDraftScope | null = shift?.id && me.data?.id
    ? { branchId, userId: me.data.id, shiftId: shift.id }
    : null;
  const DRAFT_KEY = draftScope ? posTabsDraftKey(draftScope) : null;
  const [restoredDraftKey, setRestoredDraftKey] = useState<string | null>(null);

  useEffect(() => {
    if (!draftScope || !DRAFT_KEY) {
      // إغلاق الوردية/تبديل الهوية يزيل الفاتورة من الذاكرة فوراً (لا انتظار للوردية التالية).
      if (restoredDraftKey !== null) {
        setTabs([newTab(1, "طلب 1")]);
        setActiveId(1);
        setRestoredDraftKey(null);
      }
      return;
    }
    if (restoredDraftKey === DRAFT_KEY) return;
    const saved = loadPosTabsDraft<Tab>(localStorage, draftScope);
    if (saved) {
      // عدّادا الوحدة (TAB_SEQ/UID) يُصفَّران عند إعادة التحميل — يُقدَّمان فوق أقصى معرّف
      // مستعاد كي لا تتصادم مفاتيح التبويبات/الأسطر الجديدة مع المستعادة.
      const maxTab = Math.max(0, ...saved.tabs.map((t) => t.id));
      const maxUid = Math.max(0, ...saved.tabs.flatMap((t) => t.cart.map((c) => c.uid)));
      if (TAB_SEQ <= maxTab) TAB_SEQ = maxTab + 1;
      if (UID <= maxUid) UID = maxUid + 1;
      // المسوّدات الأقدم لا تحمل حالة المحاولة — تُستكمل بلا ادّعاء تأكيد.
      setTabs(saved.tabs.map((t) => ({
        ...t,
        // لا نُعيد إحياء طريقة/محاولة خارجية قديمة من localStorage بعد إغلاق السطح.
        method: t.extraCharges ? t.method : ("CASH" as PaymentMethod),
          paymentRef: t.extraCharges ? t.paymentRef: "",
        externalPayment: t.extraCharges ? t.externalPayment : null,
        splitMode: t.extraCharges ? t.splitMode : false,
          splitLegs: t.extraCharges ? t.splitLegs: [],
      })));
      setActiveId(saved.tabs.some((t) => t.id === saved.activeId) ? saved.activeId : saved.tabs[0].id);
    } else {
      setTabs([newTab(1, "طلب 1")]);
      setActiveId(1);
    }
    setRestoredDraftKey(DRAFT_KEY);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [DRAFT_KEY]);

  useEffect(() => {
    // لا تحفظ حالة وردية سابقة تحت مفتاح الوردية الجديدة أثناء رسم الانتقال.
    if (!draftScope || !DRAFT_KEY || restoredDraftKey !== DRAFT_KEY) return;
    savePosTabsDraft(localStorage, draftScope, tabs, activeId);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, activeId, DRAFT_KEY, restoredDraftKey]);

  // ── تبويبات ──
  const patch = useCallback((p: Partial<Tab>) => {
    setTabs((prev) => {
      const current = prev.find((t) => t.id === activeId);
      if (!current) return prev;
      const hasChange = Object.keys(p).some((k) => (current as Record<string, unknown>)[k] !== (p as Record<string, unknown>)[k]);
      if (!hasChange) return prev;
      return prev.map((t) => (t.id === activeId ? { ...t, ...p } : t));
    });
  }, [activeId]);
  const patchTab = useCallback((id: number, p: Partial<Tab>) => {
    setTabs((prev) => {
      const current = prev.find((t) => t.id === id);
      if (!current) return prev;
      const hasChange = Object.keys(p).some((k) => (current as Record<string, unknown>)[k] !== (p as Record<string, unknown>)[k]);
      if (!hasChange) return prev;
      return prev.map((t) => (t.id === id ? { ...t, ...p } : t));
    });
  }, []);
  const setCart = (u: CartLine[] | ((c: CartLine[]) => CartLine[])) =>
    setTabs((prev) => prev.map((t) => (t.id !== activeId ? t : { ...t, cart: typeof u === "function" ? u(t.cart) : u })));
  const setPayInput = (u: string | ((s: string) => string)) =>
    setTabs((prev) => prev.map((t) => (t.id !== activeId ? t : { ...t, payInput: typeof u === "function" ? u(t.payInput) : u })));

  function toggleSplitMode() {
    if (tab.splitMode) {
      const first = tab.splitLegs?.[0];
      patch({
        splitMode: false, splitLegs: [],
        ...(first ? { method: first.method as PaymentMethod, payInput: first.amount, paymentRef: first.paymentRef, externalPayment: first.externalPayment } : {}),
      });
      return;
    }
    patch({ splitMode: true, splitLegs: buildInitialPrintSplitLegs({ payInput: tab.payInput, total: cart.length ? combinedDue : checkoutExtraTotal(tab.extraCharges).toNumber(), method: tab.method, paymentRef: tab.paymentRef }) });
  }
  const addSplitLeg = () => patch({ splitLegs: appendPrintSplitLeg(tab.splitLegs ?? [], cart.length ? combinedDue : extraChargeD.toNumber(), splitTotalPaidD.toNumber()) });
  const updateSplitLeg = (legId: string, legPatch: Partial<Pick<PosPaymentLegDraft, "method" | "amount" | "paymentRef">>) =>
    patch({ splitLegs: patchPrintSplitLeg(tab.splitLegs ?? [], legId, legPatch, cart.length ? combinedDue : extraChargeD.toNumber()) });
  function removeSplitLeg(legId: string) {
    const remaining = (tab.splitLegs ?? []).filter((l) => l.id !== legId);
    if (remaining.length <= 1) {
      const sole = remaining[0];
      patch({
        splitMode: false, splitLegs: [],
        ...(sole ? { method: sole.method as PaymentMethod, payInput: sole.amount, paymentRef: sole.paymentRef, externalPayment: sole.externalPayment } : {}),
      });
      return;
    }
    patch({ splitLegs: remaining });
  }
  const patchSplitLegExternalPayment = (tabId: number, legId: string, externalPayment: PosPaymentLegDraft["externalPayment"]) =>
    setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, splitLegs: (t.splitLegs ?? []).map((l) => (l.id === legId ? { ...l, externalPayment } : l)) } : t)));

  const releaseHeldOrderLock = useCallback((heldOrderId: number | null | undefined) => {
    if (heldOrderId == null || !Number.isFinite(branchId)) return;
    broadcastRealtimeEvent(REALTIME_EVENT_TYPES.HELD_ORDER_UPDATED, { heldOrderId, branchId, action: "RELEASED", lockedByUserId: null }, { branchId });
  }, [branchId]);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  useEffect(() => () => { tabsRef.current.forEach((t) => releaseHeldOrderLock(t.editingInvoice?.id)); }, [releaseHeldOrderLock]);
  function addTab() { const id = TAB_SEQ++; setTabs((p) => [...p, newTab(id)]); setActiveId(id); }
  function closeTab(id: number) {
    if (tabs.length <= 1) return;
    releaseHeldOrderLock(tabs.find((t) => t.id === id)?.editingInvoice?.id);
    setTabs((p) => { const n = p.filter((t) => t.id !== id); if (activeId === id) setActiveId(n[n.length - 1].id); return n; });
  }

  // ٢٥/٨ (بلاغ المالك «ميّز الخدمات الأكثر استعمالاً»): تتبّعُ آخر ١٠ خدماتٍ فريدة أُضيفت — بمفتاحٍ
  // لكاشير+فرع (`printpos.recentSKUs.<userId>.<branchId>`)، وتُعرض في شريطٍ لونيٍّ أعلى شبكة الخدمات
  // مع بروزٍ بصريّ (لون + أيقونة لهب). محلّية لا خادميّة (بيانات استعمال ⇒ لا معنى لمزامنتها).
  //
  // المفتاح يُبنى فقط حين تتوفّر الهوّية كاملةً (userId + branchId) — بلا `?? 0` (حارس check:branch)،
  // وفي غيابها يبقى `null` فيتخطّى الحفظ/القراءة (لا معنى لسجلّ استعمالٍ عائمٍ بلا كاشيرٍ محدَّد).
  const recentKey = useMemo(() => {
    const uid = me.data?.id;
    if (uid == null || !Number.isFinite(branchId)) return null;
    return `printpos.recentSKUs.${uid}.${branchId}`;
  }, [me.data?.id, branchId]);
  const [recentIds, setRecentIds] = useState<number[]>([]);
  useEffect(() => {
    if (!recentKey) { setRecentIds([]); return; }
    try {
      if (typeof window === "undefined") return;
      const stored = window.localStorage.getItem(recentKey);
      const parsed = stored ? JSON.parse(stored) : [];
      setRecentIds(Array.isArray(parsed) ? parsed.filter((n) => Number.isFinite(n)).slice(0, 10) : []);
    } catch { /* ignore */ }
  }, [recentKey]);
  function bumpRecent(productUnitId: number) {
    if (!recentKey) return;
    setRecentIds((prev) => {
      const next = [productUnitId, ...prev.filter((id) => id !== productUnitId)].slice(0, 10);
      try { window.localStorage.setItem(recentKey, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }

  // ── عمليات السلة ──
  function addService(svc: Svc, recipeSelections?: RecipeLineSelectionWithMeta[]) {
    if (receipt) setReceipt(null);
    setMessage(null);
    if (!recipeSelections) {
      const customLines = customizableLinesByVariantId.get(Number(svc.variantId));
      if (customLines?.length) {
        setVariantPicker({ svc, lines: customLines });
        return;
      }
    }
    bumpRecent(svc.productUnitId);
    const custom = isCustomPriceSku(svc.sku);
    const selKey = serializeRecipeSelectionsKey(recipeSelections);
    setCart((prev) => {
      const i = prev.findIndex(
        (c) =>
          c.svc.productUnitId === svc.productUnitId &&
          serializeRecipeSelectionsKey(c.recipeSelections) === selKey,
      );
      if (i >= 0 && !custom) {
        const n = [...prev];
        n[i] = { ...n[i], qty: n[i].qty + 1 };
        // ٢٤/٨: نُبرز السطرَ المزادَ كمّية أيضاً — الكاشير يرى ما تأثّر بنقرته الآن.
        patch({ selUid: n[i].uid });
        return n;
      }
      const uid = UID++;
      if (custom) setTimeout(() => setEditPriceUid(uid), 30);
      patch({ selUid: uid });
      return [
        ...prev,
        {
          uid,
          svc,
          qty: 1,
          price: Number(svc.price ?? 0),
          ...(recipeSelections?.length ? { recipeSelections } : {}),
        },
      ];
    });
    // ٢٤/٨: أشِر إلى الجدول أنّ إضافةً حدثت — يشمل حالة رفع الكمية على السطر الأصل.
    setAddTick((t) => t + 1);
  }
  function updateLineRecipeSelections(uid: number, nextSelections: RecipeLineSelectionWithMeta[]) {
    setCart((p) => p.map((c) => (c.uid === uid ? { ...c, recipeSelections: nextSelections } : c)));
  }
  function changeQty(uid: number, q: number) {
    if (q <= 0) { setCart((p) => p.filter((c) => c.uid !== uid)); if (tab.selUid === uid) patch({ selUid: null }); }
    else setCart((p) => p.map((c) => (c.uid === uid ? { ...c, qty: q } : c)));
  }
  function removeRow(uid: number) { setCart((p) => p.filter((c) => c.uid !== uid)); if (tab.selUid === uid) patch({ selUid: null }); }
  function setPrice(uid: number, price: number) { setCart((p) => p.map((c) => (c.uid === uid ? { ...c, price } : c))); }
  async function clearCart() {
    if (!cart.length) return;
    if (!(await confirm({ variant: "warning", title: "تفريغ الفاتورة", description: "ستُفقد كل الخدمات المُضافة. هل تتابع؟", confirmText: "تفريغ" }))) return;
    setCart([]); setPayInput(""); patch({ selUid: null, splitMode: false, splitLegs: [], extraCharges: undefined, invoiceDiscountType: "percent", invoiceDiscountValue: "" });
  }

  // ── الدفع ──
  const numPress = (k: string) => setPayInput((prev) => (k === "⌫" ? prev.slice(0, -1) : prev + k));

  const sale = trpc.printPos.createSale.useMutation({
    onSuccess: async (r, submitted) => {
      // الإيصال من اللقطة الملتقطة لحظة الإرسال (متّسقة مع الخادم) لا من إعادة حساب على حالة لاحقة.
      const p = pendingRef.current;
      const completedCheckout=savedCheckout(r,submitted.clientRequestId??" ",p?.extraChargesSnapshot);
      if(completedCheckout)patchTab(p?.tabId??tab.id,{lastCheckout:completedCheckout});
      const rec=buildPrintPosReceipt(r,p,me.data?.name??undefined,shift?.id??null,completedCheckout);
      const wasSkipPrint = Boolean(pendingSubmitIntentRef.current.skipPrint);
      setLastInv({ num: r.invoiceNumber, total: round2(D(p?.cashTotal ?? 0).plus(checkoutExtraTotal(p?.extraChargesSnapshot))).toNumber() });
      patchTab(p?.tabId??tab.id,{cart:[],payInput:"",extraCharges:undefined,checkoutRequestId:undefined,customerId:null,contactName:"",contactPhone:"",channel:"WALK_IN",selUid:null,paymentRef:"",externalPayment:null,splitMode:false,splitLegs:[],invoiceDiscountType:"percent",invoiceDiscountValue:""});
      setClientRequestId(crypto.randomUUID());
      if (wasSkipPrint) {
        deferFirstPrint(r.invoiceId, "THERMAL");
        setMessage({ kind: "ok", text: `تمّ حفظ الفاتورة (${r.invoiceNumber}) بدون طباعة` });
      } else {
        setReceipt(rec);
        const printed = await printAuthorizedReceipt(rec).catch((error) => { notify.err(error); return { ok: false as const, via: "browser" as const }; });
        setMessage({
          kind: !printed.ok ? "err" : printed.via === "browser" ? "warn" : "ok",
          text: !printed.ok
            ? `تمّ البيع وتعذّرت الطباعة؛ راجع صلاحية الطباعة والطابعة للفاتورة ${r.invoiceNumber}`
            : printed.via === "server"
            ? `تمّ البيع والطباعة المباشرة — فاتورة ${r.invoiceNumber}`
            : printed.via === "thermal"
              ? `تمّ البيع والطباعة على الطابعة الحرارية — فاتورة ${r.invoiceNumber}`
              : `تمّ البيع — افتُتحت نافذة الطباعة لأن الطابعة المباشرة غير متاحة (${r.invoiceNumber})`,
        });
      }
      await Promise.all([utils.printPos.services.invalidate(), shiftQ.refetch()]);
      setCreditPrompt(null); setMgrEmail(""); setMgrPwd(""); pendingSubmitIntentRef.current = { forceFullPayment: false, isReservation: false, skipPrint: false };
    },
    onError: (e) => {
      const code = (e.data as { code?: string } | undefined)?.code;
      // فخّ «النقرة الأولى» بعد قطعٍ صامت: المتصفّح لم يُحدِّث حالة الاتصال بعد، فيفشل النقل
      // بلا كود tRPC. لا التزام جزئيّ هنا (المعاملة ذرّية) ⇒ الالتقاط آمن، وclientRequestId
      // الثابت يجعل الترحيل idempotent لو كان الطلب قد وصل الخادم فعلاً قبل انقطاع الردّ.
      if (code == null) {
        void captureOfflinePrintSale(pendingRef.current?.isCredit === false).then((captured) => {
          if (!captured) { releaseReservedPrintWindow(); setMessage({ kind: "err", text: e.message }); }
        }).catch(() => { releaseReservedPrintWindow(); setMessage({ kind: "err", text: e.message }); });
        return;
      }
      releaseReservedPrintWindow();
      // بوّابات الاعتماد على هذه القناة ترمي FORBIDDEN لا PRECONDITION_FAILED (بيعٌ تحت التكلفة،
      // وانحرافُ السعر اليدويّ H6) ⇒ مطابقةُ الرمز وحدها كانت تُظهر خطأً جامداً بلا حوارِ موافقة،
      // فيعجز كاشير الطباعة عن إتمام بيعٍ مشروعٍ باعتماد مدير. نطابق العبارة الجامعة كما في POS.
      if (code === "PRECONDITION_FAILED" || (e.message && e.message.includes("موافقة مدير"))) setCreditPrompt(e.message);
      else setMessage({ kind: "err", text: e.message });
    },
  });

  const initiateExternalPayment = trpc.printPos.initiateExternalPayment.useMutation();
  const extraCheckout=useCashierExtraCharges({
    channel:"PRINT_POS",branchId,shiftId:shift?.id,token:tab.checkoutRequestId??clientRequestId,tab,splitLegs:isSplitPayment?splitLegs:undefined,
    onSplitChargeOnly:toggleSplitMode,enabled:tab.editingInvoice==null && (!me.data || lifecycleActionAllowed(me.data, "printPos.checkoutCharges", true)),connected:!offline,confirmed:externalPaymentConfirmed,cartLength:cart.length,
    goodsTender:(isSplitPayment?printSplit.upfrontGoodsD.toFixed(2):printSplit.goodsTenderD.toFixed(2))??"0",busy:sale.isPending,
    collectionMode:printSplit.collectionMode,
    upfrontExtraAmount:printSplit.upfrontExtraD.toFixed(2),
    deferredExtraAmount:printSplit.remainingExtraD.toFixed(2),
    firstMethodLabel:isSplitPayment&&splitLegs[0]?METHOD_LABEL[splitLegs[0].method]:METHOD_LABEL[tab.method],
    onChange:extraCharges=>patch({extraCharges,checkoutRequestId:tab.checkoutRequestId??crypto.randomUUID(),externalPayment:null,splitLegs:(tab.splitLegs??[]).map(leg=>({...leg,externalPayment:null}))}),
    onCommitted:(id,lastCheckout)=>{patchTab(id,{extraCharges:undefined,checkoutRequestId:undefined,...clearedChargeOnlyTender("PRINT_POS"),lastCheckout});setClientRequestId(crypto.randomUUID());},
    refresh:()=>void shiftQ.refetch(),
  });
  const {submitChargesOnly}=extraCheckout;
  const confirmExternalPaymentMutation = trpc.printPos.confirmExternalPayment.useMutation();

  async function confirmCurrentExternalPayment(legId?: string) {
    if (!shift || (!cart.length && !extraChargeD.gt(0))) return;
    const tabId = tab.id;
    const leg = legId ? (tab.splitLegs ?? []).find((l) => l.id === legId) : null;
    if (legId && !leg) return;
    const method = leg ? leg.method : tab.method;
    if (method === "CASH") return;
    const reference = (leg ? leg.paymentRef : (tab.paymentRef ?? "")).trim();
    if (!reference) {
      setMessage({ kind: "err", text: "أدخل مرجع الدفع الخارجي أولاً." });
      return;
    }
    const legAmtD = leg ? parsePosLegAmountD(leg.amount) : null;
    if (leg ? legAmtD!.lte(0) : Number(externalPaymentAmount) <= 0) {
      setMessage({ kind: "err", text: "مبلغ الدفع يجب أن يكون موجباً قبل تأكيد العملية الخارجية." });
      return;
    }

    const extra = D(0);
    const amountStr = leg ? legAmtD!.plus(extra).toFixed(2) : externalPaymentAmount;
    if (!leg && Number(amountStr) <= 0) {
      setMessage({ kind: "err", text: "لا يوجد مبلغ إضافي مستحق لتأكيده إلكترونياً." });
      return;
    }
    const extChannel = tab.editingInvoice ? "SALES_COLLECTION" as const : "PRINT_POS" as const;
    const fingerprint = leg ? computeSplitLegFingerprint(leg, extra) : externalPaymentFingerprint;
    const priorExt = leg ? leg.externalPayment : tab.externalPayment;
    const prior = priorExt?.fingerprint === fingerprint ? priorExt : null;
    const requestId = prior?.requestId ?? crypto.randomUUID();
    let deviceId = prior?.deviceId;
    if (!deviceId) {
      try {
        deviceId = await getDeviceCode();
      } catch {
        setMessage({ kind: "err", text: "تعذّر تحديد جهاز الكاشير — لا يمكن تأكيد دفع خارجي بلا هوية جهاز." });
        return;
      }
    }
    const writeExt = (state: "INITIATED" | "CONFIRMED", attemptId: number | null) => {
      const nextExt = { attemptId, requestId, fingerprint, state, deviceId: deviceId! };
      if (legId) patchSplitLegExternalPayment(tabId, legId, nextExt);
      else patchTab(tabId, { externalPayment: nextExt });
    };
    if (legId) setConfirmingLegId(legId);
    writeExt(prior?.state ?? "INITIATED", prior?.attemptId ?? null);

    try {
      let attemptId = prior?.attemptId ?? null;
      if (!attemptId) {
        const initiated = await initiateExternalPayment.mutateAsync({
          branchId,
          channel: extChannel,
          method,
          amount: amountStr,
          reference,
          requestId,
          deviceId,
        });
        attemptId = initiated.attemptId;
        writeExt("INITIATED", attemptId);
      }
      await confirmExternalPaymentMutation.mutateAsync({ branchId, channel: extChannel, attemptId, deviceId });
      writeExt("CONFIRMED", attemptId);
      setMessage({ kind: "ok", text: `تأكّد الدفع الخارجي وثُبّت المرجع ${reference}.` });
    } catch (error) {
      setMessage({ kind: "err", text: error instanceof Error ? error.message : "تعذّر تثبيت تأكيد الدفع الخارجي" });
    } finally {
      if (legId) setConfirmingLegId(null);
    }
  }

  const correctSaleMut = trpc.printPos.correctHeldSale.useMutation({
    onSuccess: async (r) => {
      if ("approvalRequired" in r && r.approvalRequired) {
        releaseReservedPrintWindow();
        releaseHeldOrderLock(tab.editingInvoice?.id);
        patch({ editingInvoice: null, cart: [], payInput: "", customerId: null, contactName: "", contactPhone: "", channel: "WALK_IN", selUid: null, paymentRef: "", externalPayment: null, splitMode: false, splitLegs: [], invoiceDiscountType: "percent", invoiceDiscountValue: "" });
        setClientRequestId(crypto.randomUUID());
        setMessage({ kind: "ok", text: `تم إرسال طلب تعديل الفاتورة لاعتماد المدير (طلب #${r.requestId})` });
        await utils.printPos.listHeldSales.invalidate();
        return;
      }
      const priorExtra = tab.editingInvoice?.extraCharges ?? null;
      const reduced = D(r.total).lt(D(tab.editingInvoice?.preCollected ?? "0"));
      const correctedInv = (priorExtra || reduced) ? await utils.sales.get.fetch({ invoiceId: r.correctedInvoiceId }).catch(() => null) : null;
      const { receipt: rec, grandTotal } = buildCorrectedPrintReceipt({
        correctedInvoiceId: r.correctedInvoiceId, correctedInvoiceNumber: r.correctedInvoiceNumber,
        serverTotal: r.total, serverPaid: correctedInv?.paidAmount ?? r.settlement?.carriedAmount ?? (reduced ? r.total : undefined), serverExtraCharges: correctedInv?.extraCharges,
        priorExtraCharges: priorExtra, preCollected: tab.editingInvoice?.preCollected, additionalPayInput: tab.payInput,
        cart, rawTotal, invoiceDiscountAmount, cashierName: me.data?.name ?? undefined,
        customerName: selectedCustomer?.name ?? (tab.contactName.trim() || undefined),
        customerPhone: tab.contactPhone.trim() || selectedCustomer?.whatsapp || selectedCustomer?.phone || undefined,
        shiftId: shift?.id ?? null, method: tab.method,
      });
      setReceipt(rec);
      setLastInv({ num: r.correctedInvoiceNumber, total: grandTotal });
      patch({ editingInvoice: null, cart: [], payInput: "", customerId: null, contactName: "", contactPhone: "", channel: "WALK_IN", selUid: null, paymentRef: "", externalPayment: null, splitMode: false, splitLegs: [], invoiceDiscountType: "percent", invoiceDiscountValue: "" });
      setClientRequestId(crypto.randomUUID());
      const printed = await printAuthorizedReceipt(rec).catch((error) => { notify.err(error); return { ok: false as const, via: "browser" as const }; });
      setMessage({
        kind: "ok",
        text: `تم تعديل الفاتورة بنجاح وإصدار الفاتورة البديلة ${r.correctedInvoiceNumber}${!printed.ok ? " (فشلت الطباعة المباشرة)" : ""}`,
      });
      await Promise.all([
        utils.printPos.listHeldSales.invalidate(),
        utils.printPos.services.invalidate(),
        shiftQ.refetch(),
      ]);
    },
    onError: (e) => { releaseReservedPrintWindow(); setMessage({ kind: "err", text: e.message || "فشل تعديل الطلب المحجوز" }); },
  });

  function handleEditHeldOrder(order: HeldSaleOrder) {
    const orderPatch = mapHeldOrderToPrintTabPatch(order as any, services as any, () => UID++);
    const targetTabId = tab.id;
    patch(orderPatch);
    setHeldDrawerOpen(false);
    if (!orderPatch.editingInvoice.extraCharges) {
      void utils.sales.get.fetch({ invoiceId: order.id }).then((inv) => {
        if (inv?.extraCharges && D(inv.extraCharges.total || 0).gt(0)) {
          setTabs((prev) =>
            prev.map((t) =>
              t.id === targetTabId && t.editingInvoice?.id === order.id
                ? { ...t, editingInvoice: { ...t.editingInvoice, extraCharges: inv.extraCharges } }
                : t,
            ),
          );
        }
      }).catch(() => undefined);
    }
    notify.ok(`تم تحميل الفاتورة #${order.invoiceNumber} للتعديل`);
  }

  function cancelEditingHeldOrder() {
    releaseHeldOrderLock(tab.editingInvoice?.id);
    patch({
      editingInvoice: null,
      cart: [],
      payInput: "",
      contactName: "",
      contactPhone: "",
      channel: "WALK_IN",
      customerId: null,
      selUid: null,
      invoiceDiscountType: "percent",
      invoiceDiscountValue: "",
      paymentRef: "",
      externalPayment: null,
      splitMode: false,
      splitLegs: [],
      editOverpayMode: "NET_ONLY",
      extraCharges: undefined,
    });
    notify.info("تم إلغاء التعديل وتفريغ السلة");
  }

  useBarcodeScanner(async (code) => {
    const trimmed = code.trim();
    if (!trimmed) return;
    try {
      const found = await utils.printPos.getSaleByNumber.fetch({ orderNumber: trimmed });
      if (found) {
        if (found.status === "PENDING" || found.status === "PARTIALLY_PAID") {
          notify.ok(`تم العثور على الطلب المحجوز #${found.invoiceNumber}`);
          handleEditHeldOrder(found as any);
          return;
        } else {
          notify.info(`الفاتورة #${found.invoiceNumber} مكتملة وليست قيد الحجز`);
          return;
        }
      }
    } catch {
      // ليس رقم فاتورة، تحقق من مطابقة SKU لخدمات الطباعة
    }
    const matchedSvc = services.find((s) => s.sku === trimmed);
    if (matchedSvc) {
      addService(matchedSvc);
    }
  }, { enabled: !shifting && !receipt && !creditPrompt });

  /**
   * التقاط بيع خدمات طباعةٍ دون اتصال.
   *
   * نقديّ كامل فقط: الآجل يحتاج ذمّة العميل وسقفه من الخادم، والبطاقة تحتاج مرجع عمليّةٍ
   * يُتحقَّق منه. المواد تُستهلك عند الترحيل لا عند الالتقاط — وهذا مقبول: `createPrintSale`
   * يخصمها بـallowNegative أصلاً، فالاستهلاك يبقى متعقَّباً حتى لو نفدت المادة دفترياً.
   */
  async function captureOfflinePrintSale(forceFullPayment: boolean): Promise<boolean> {
    let readyToPrint = false;
    try {
    if (checkoutExtraTotal(tab.extraCharges).gt(0)) {
      setMessage({
        kind: "err",
        text: "قبض الأجور يتطلب اتصالاً؛ احتُفظ بالمسودة وإثبات القبض لإعادة المحاولة بنفس المرجع",
      });
      return false;
    }
    if (!shift || !cart.length) return false;
    if (!(await isOfflineSaleEnabled())) {
      setMessage({
        kind: "err",
        text: "البيع دون اتصال مُعطَّل على هذا الجهاز — أعِد تفعيله من «إعدادات الجهاز» في شارة المزامنة (الافتراضي مفعَّل).",
      });
      return false;
    }
    if (tab.method !== "CASH") {
      setMessage({ kind: "err", text: "أثناء انقطاع الاتصال: النقد فقط — البطاقة والتحويل يتطلبان الخادم." });
      return false;
    }
    const cashTotal = riqd(total);
    const paid = forceFullPayment ? cashTotal : Number(tab.payInput || 0);
    if (paid < cashTotal) {
      // كان رقماً خاماً بلا فواصل آلاف (١,٨٩٦,٥٠٠ ← 1896500.00) في شريطٍ ظاهرٍ دائماً أثناء
      // الانقطاع، لا Toast عابر — formatIqd المستوردة أصلاً في هذا الملف تكفي.
      setMessage({ kind: "err", text: `دون اتصال: الدفع الكامل فقط — المطلوب ${formatIqd(cashTotal)}.` });
      return false;
    }
    const gate = await assertCanCapture(cashTotal);
    if (!gate.ok) {
      setMessage({ kind: "err", text: gate.reason });
      return false;
    }

    const receiptNumber = await allocateOfflineReceiptNumber(branchId);
    const { payload, receipt: rec } = buildOfflinePrintPayloadAndReceipt({
      branchId,
      shiftId: shift.id,
      customerId: tab.customerId,
      customerName: selectedCustomer?.name ?? (tab.contactName.trim() || undefined),
      customerPhone: tab.contactPhone.trim() || selectedCustomer?.whatsapp || selectedCustomer?.phone || undefined,
      cashierName: me.data?.name ?? undefined,
      receiptNumber,
      clientRequestId,
      cart,
      total,
      rawTotal,
      cashTotal,
      paid,
      invoiceDiscountAmount,
      hasInvoiceDiscount: invoiceDiscountAmountD.gt(0),
      formattedDiscount: invoiceDiscountAmountD.toFixed(2),
    });
    const currentUserId = me.data?.id != null ? Number(me.data.id) : undefined;
    const stored = await enqueueOfflineItem({
      kind: "PRINT_SALE",
      payload,
      offlineReceiptNumber: receiptNumber,
      total: cashTotal.toFixed(2),
      capturedByUserId: currentUserId,
    });
    if (!stored) {
      setMessage({ kind: "err", text: "تعذّر حفظ العملية محلياً (مساحة المتصفح؟) — لا تُسلّم العمل قبل عودة الاتصال." });
      return false;
    }
    setReceipt(rec);
    setLastInv({ num: receiptNumber, total: cashTotal });
    setCart([]); setPayInput(""); patch({ customerId: null, contactName: "", contactPhone: "", channel: "WALK_IN", selUid: null, paymentRef: "", externalPayment: null, splitMode: false, splitLegs: [], invoiceDiscountType: "percent", invoiceDiscountValue: "" });
    setClientRequestId(crypto.randomUUID());
    setMessage({
      kind: "ok",
      text: `بيع دون اتصال — إيصال مؤقّت ${receiptNumber}. الرقم الرسميّ يصدر تلقائياً عند عودة الاتصال.`,
    });
    readyToPrint = true;
    void printAuthorizedReceipt(rec).then((printed) => {
      if (!printed.ok) setMessage({ kind: "err", text: `حُفظ الإيصال المؤقت ${receiptNumber}، لكن حجب المتصفح نافذة الطباعة` });
    }).catch(() => { releaseReservedPrintWindow(); /* فشل الطابعة لا يُلغي التقاطاً التزم محلياً */ });
    return true;
    } finally { if (!readyToPrint) releaseReservedPrintWindow(); }
  }

  function submit(forceFullPayment: boolean, approval?: ManagerApprovalInput, isReservation?: boolean, skipPrint = false, creditApprovalId?: number) {
    if (!cart.length && extraChargeD.gt(0)) {
      void submitChargesOnly();
      return;
    }
    if (!shift || !cart.length || sale.isPending || correctSaleMut.isPending) return;
    if (!tab.editingInvoice) { const extraErr = validateCheckoutExtraCharges(tab.extraCharges); if (extraErr) { setMessage({ kind: "err", text: extraErr }); return; } }
    pendingSubmitIntentRef.current = { forceFullPayment, isReservation: Boolean(isReservation), skipPrint }; if (!skipPrint) reservePrintWindow(); setMessage(null);

    // إذا كانت هناك فاتورة محجوزة قيد التعديل
    if (tab.editingInvoice) {
      const additionalPaid = tab.payInput.trim() !== ""
        ? Number(tab.payInput || 0)
        : (tab.method !== "CASH" && externalPaymentConfirmed ? Number(externalPaymentAmount) : 0);
      if (additionalPaid > 0 && tab.method !== "CASH" && !externalPaymentConfirmed) {
        releaseReservedPrintWindow();
        setMessage({ kind: "err", text: "أكّد الدفع الخارجي للفرق الإضافي قبل حفظ التعديل." });
        return;
      }
      const additionalAmount = additionalPaid > 0 ? additionalPaid.toFixed(2) : undefined;
      const overpayRes = resolveHeldPrintEditOverpay({ editingInvoice: tab.editingInvoice, total, additionalAmount, editOverpayMode: tab.editOverpayMode, customerId: tab.customerId, shiftId: shift.id });
      if (overpayRes.error) { releaseReservedPrintWindow(); setMessage({ kind: "err", text: overpayRes.error }); return; }
      correctSaleMut.mutate({
        originalInvoiceId: tab.editingInvoice.id,
        customerId: tab.customerId,
        contactName: tab.contactName.trim() || undefined,
        contactPhone: tab.contactPhone.trim() || undefined,
        priceTier: "RETAIL",
        lines: toPrintSaleLines(cart),
        ...(invoiceDiscountAmountD.gt(0) ? { invoiceDiscount: invoiceDiscountAmountD.toFixed(2) } : {}),
        reason: "تعديل بنود الفاتورة المحجوزة من كاشير الطباعة",
        additionalPayment: additionalAmount ? {
          amount: additionalAmount,
          method: tab.method as any,
          reference: tab.paymentRef || undefined,
          shiftId: shift.id,
          externalPaymentAttemptId: tab.externalPayment?.attemptId,
          externalPaymentDeviceId: tab.externalPayment?.deviceId,
        } : null,
        ...overpayRes.patch,
        clientRequestId,
      });
      return;
    }

    const implicitFull = forceFullPayment || (!isReservation && !isSplitPayment && tab.payInput.trim() === "");

    if (offline) {
      if (isReservation || isSplitPayment) { releaseReservedPrintWindow(); setMessage({ kind: "err", text: "الدفع عند الاستلام والبيع الآجل والدفع المقسّم يتطلّب الاتصال بالخادم." }); return; }
      void captureOfflinePrintSale(implicitFull);
      return;
    }

    if (isSplitPayment) {
      if (isReservation) { releaseReservedPrintWindow(); setMessage({ kind: "err", text: "الدفع عند الاستلام غير متاح في وضع تقسيم الدفع." }); return; }
      if (!splitLegsValid) { releaseReservedPrintWindow(); setMessage({ kind: "err", text: splitNonCashOverpay ? "مجموع الدفعات غير النقدية يتجاوز إجمالي الفاتورة." : "أكمل مبالغ الدفعات وثبّت مراجع الدفعات غير النقدية أولاً." }); return; }
      const splitSub = buildPrintSplitSubmitPayload({ cart, splitLegs, extraCharges: tab.extraCharges, total, rawTotal, invoiceDiscount: invoiceDiscountAmount, isReservation: false, customerName: selectedCustomer?.name ?? (tab.contactName.trim() || undefined), customerPhone: tab.contactPhone.trim() || selectedCustomer?.whatsapp || selectedCustomer?.phone || undefined });
      if (splitSub.isCredit && tab.customerId == null) { releaseReservedPrintWindow(); setMessage({ kind: "err", text: "البيع الآجل يتطلّب اختيار عميل مسجّل ذو ذمة وحساب." }); return; }
      pendingRef.current = {...splitSub.pendingSnapshot,tabId:tab.id,extraChargesSnapshot:tab.extraCharges} as typeof pendingRef.current;
      sale.mutate({
        ...checkoutExtraPayload(tab.extraCharges, splitSub.upfrontExtraD, splitSub.chargePayments),
        branchId, shiftId: shift.id, clientRequestId:extraChargeD.gt(0)?tab.checkoutRequestId??clientRequestId:clientRequestId,
        ...(splitSub.splitDeviceId ? { deviceId: splitSub.splitDeviceId } : {}),
        customerId: tab.customerId ?? undefined, contactName: tab.contactName.trim() || undefined, contactPhone: tab.contactPhone.trim() || undefined,
        channel: tab.channel, priceTier: "RETAIL",
        lines: toPrintSaleLines(cart),
        ...(invoiceDiscountAmountD.gt(0) ? { invoiceDiscount: invoiceDiscountAmountD.toFixed(2) } : {}),
        payments: splitSub.paymentsPayload,
        ...(splitSub.cashFull ? { cashRoundIQD: true } : {}),
        ...(creditApprovalId != null ? { creditApprovalId } : {}),
        ...(approval ? { managerApproval: approval } : {}),
      });
      return;
    }

    const prep = preparePrintSingleSubmit({
      tabId: tab.id, payInput: tab.payInput, method: tab.method, extraCharges: tab.extraCharges,
      total, rawTotal, invoiceDiscountAmount, forceFullPayment, implicitFull, isReservation: Boolean(isReservation),
      confirmedForAmount: implicitFull ? externalFullPaymentConfirmed : externalPaymentConfirmed,
      customerId: tab.customerId, contactName: tab.contactName, contactPhone: tab.contactPhone,
      selectedCustomerName: selectedCustomer?.name, selectedCustomerPhone: selectedCustomer?.whatsapp || selectedCustomer?.phone || undefined,
      cart, externalAttemptId: tab.externalPayment?.attemptId,
    });
    if (prep.error) { releaseReservedPrintWindow(); setMessage({ kind: "err", text: prep.error }); return; }
    pendingRef.current = prep.pendingSnapshot;
    sale.mutate({
      ...checkoutExtraPayload(tab.extraCharges, prep.upfrontExtraD),
      branchId, shiftId: shift.id, clientRequestId:extraChargeD.gt(0)?tab.checkoutRequestId??clientRequestId:clientRequestId,
      ...(tab.method !== "CASH" && prep.hasUpfrontPayment && tab.externalPayment?.deviceId ? { deviceId: tab.externalPayment.deviceId } : {}),
      customerId: tab.customerId ?? undefined, contactName: tab.contactName.trim() || undefined, contactPhone: tab.contactPhone.trim() || undefined,
      channel: tab.channel, isReservation: isReservation ? true : undefined, priceTier: "RETAIL", lines: toPrintSaleLines(cart),
      ...(invoiceDiscountAmountD.gt(0) ? { invoiceDiscount: invoiceDiscountAmountD.toFixed(2) } : {}),
      ...(prep.hasUpfrontPayment ? { payment: { amount: prep.goodsPaymentAmount!, method: tab.method, ...(tab.method !== "CASH" && tab.externalPayment?.attemptId ? { externalPaymentAttemptId: tab.externalPayment.attemptId } : {}) } } : {}),
      ...(creditApprovalId != null ? { creditApprovalId } : {}),
      ...(prep.cashFull ? { cashRoundIQD: true } : {}),
      ...(approval ? { managerApproval: approval } : {}),
    });
  }

  const openShift = trpc.shifts.open.useMutation({
    onSuccess: async (res) => {
      await shiftQ.refetch();
      void printShiftOpen({
        shiftId: res.shiftId, openingBalance: Number(opening || 0), cashierName: me.data?.name ?? "كاشير",
        branchName: (branches.data ?? []).find((b) => Number(b.id) === branchId)?.name ?? `فرع #${branchId}`,
        openedAt: new Date(), departmentName: "خدمات طباعة",
      }).finally(() => releaseReservedPrintWindow());
    },
    onError: (e) => { releaseReservedPrintWindow(); setMessage({ kind: "err", text: e.message }); },
  });


  // ── اختصارات (عبر مرجع حي لمنع قراءة حالة عميل/هاتف/سلة قديمة عند F4/F9/F12) ──
  const printShortcutStateRef = useRef({ creditPrompt, receipt, lastReceipt, shifting, heldDrawerOpen, variantPicker, submit, reprintLast, clearCart, printAuthorizedReceipt });
  printShortcutStateRef.current = { creditPrompt, receipt, lastReceipt, shifting, heldDrawerOpen, variantPicker, submit, reprintLast, clearCart, printAuthorizedReceipt };

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const cur = printShortcutStateRef.current;
      if (cur.creditPrompt) { if (e.key === "Escape") { setCreditPrompt(null); pendingSubmitIntentRef.current = { forceFullPayment: false, isReservation: false }; } return; }
      if (cur.receipt) { if (e.key === "F9") { e.preventDefault(); void cur.printAuthorizedReceipt(cur.receipt, true); } else if (e.key === "Escape" || e.key === "Enter") { setReceipt(null); setTimeout(() => searchRef.current?.focus(), 0); } return; }
      if (cur.shifting) { if (e.key === "Escape") setShifting(false); return; }
      if (cur.heldDrawerOpen || cur.variantPicker) return;
      if (typeof document !== "undefined" && document.querySelector('[data-manager-approval-dialog="open"], [role="alertdialog"][data-state="open"]')) return;
      if (e.key === "F2") { e.preventDefault(); searchRef.current?.focus(); }
      else if (e.key === "F4") { e.preventDefault(); cur.submit(false); }
      else if (e.key === "F9" && cur.lastReceipt) { e.preventDefault(); cur.reprintLast(); }
      else if (e.key === "F10") { e.preventDefault(); void openCashDrawer().then((res) => res.ok ? notify.ok("تم فتح درج النقود") : notify.err("تعذّر فتح الدرج", "تأكد من توصيل الطابعة الحرارية وربطها")); }
      else if (e.key === "F12") { e.preventDefault(); void cur.clearCart(); }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ── الطابعة الحرارية (WebUSB) + جسر الخادم ──
  const connectPrinter = async () => {
    try { await pairPrinter(); setPrinterReady(true); }
    catch (e: unknown) { setMessage({ kind: "err", text: (e as Error)?.message ?? "تعذّر ربط الطابعة" }); }
  };

  const testServerPrint = async () => {
    const r = await serverPrintTest();
    setMessage(r.ok
      ? { kind: "ok", text: "أُرسلت تذكرة اختبار للطابعة عبر الخادم" }
      : { kind: "err", text: r.error ?? "فشل اختبار الطباعة" });
  };

  // حالة جسر الطباعة على الخادم (إن ضُبط PRINT_TARGET ⇒ طباعة صامتة لأي طابعة، بلا WebUSB).
  useEffect(() => {
    getServerBridgeStatus().then(setBridge).catch(() => { /* تجاهل */ });
  }, []);

  // ربط تلقائي صامت بالطابعة الافتراضية: إن سبق ربطها (إذن WebUSB محفوظ للأصل) يُعاد
  // الربط بلا نافذة اختيار عند فتح الشاشة، وكذلك عند توصيلها لاحقاً (حدث connect).
  useEffect(() => {
    if (!isWebUsbSupported()) return;
    tryReconnectPrinter().then((ok) => { if (ok) setPrinterReady(true); }).catch(() => { /* تجاهل */ });
    const usb = (navigator as unknown as { usb?: EventTarget }).usb;
    if (!usb) return;
    const onConnect = () => {
      tryReconnectPrinter().then((ok) => { if (ok) setPrinterReady(true); }).catch(() => { /* تجاهل */ });
    };
    usb.addEventListener("connect", onConnect);
    return () => usb.removeEventListener("connect", onConnect);
  }, []);

  const toggleDark = () => document.documentElement.classList.toggle("dark");

  // ── شاشة فتح الوردية ──
  if (shiftQ.isLoading) {
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: C.bg, color: C.mutedFg, fontFamily: "'Cairo', system-ui, sans-serif", direction: "rtl" }}>{ACTION_LABELS.loading}</div>
    );
  }
  if (!shift) {
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: C.bg, direction: "rtl", fontFamily: "'Cairo', system-ui, sans-serif" }}>
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 16, padding: "32px 36px", width: 380, boxShadow: "0 8px 32px rgb(0 0 0/.16)" }}>
          <div style={{ fontWeight: 900, fontSize: 22, marginBottom: 6, color: C.fg }}>افتح وردية للبدء</div>
          <div style={{ fontSize: 13, color: C.mutedFg, marginBottom: 22 }}>{DEPT} — لا يمكن البيع بدون وردية مفتوحة</div>
          {noAssignedBranch && isElevatedRole && (
            <div style={{ marginBottom: 16 }}>
              <div style={{ marginBottom: 8, padding: "8px 12px", background: C.muted, border: `1px solid ${C.amber}`, borderRadius: 9, fontSize: 12, color: C.fg, fontWeight: 700 }}>
                حسابك بلا فرعٍ مُسنَد — اختر الفرع الذي تعمل منه كي لا تُنسَب المبيعات لفرعٍ خاطئ.
              </div>
              <label htmlFor="print-pos-shift-branch" style={{ fontSize: 13.5, fontWeight: 700, display: "block", marginBottom: 6, color: C.fg }}>الفرع</label>
              <AppSelect
                id="print-pos-shift-branch"
                value={String(pickedBranch ?? "")}
                onValueChange={(value) => setPickedBranch(value ? Number(value) : null)}
                style={{ width: "100%", height: 48, border: `1.5px solid ${pickedBranch == null ? C.danger : C.border}`, borderRadius: 10, background: C.muted, color: C.fg, fontFamily: "inherit", fontSize: 15, fontWeight: 700, padding: "0 12px", outline: "none", boxSizing: "border-box", marginBottom: 16 }}
              >
                <option value="">— اختر الفرع —</option>
                {(branches.data ?? []).map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </AppSelect>
            </div>
          )}
          <label htmlFor="print-pos-shift-opening" style={{ fontSize: 13.5, fontWeight: 700, display: "block", marginBottom: 6, color: C.fg }}>الرصيد الافتتاحي للصندوق (د.ع)</label>
          <input id="print-pos-shift-opening" dir="ltr" value={opening} onChange={(e) => setOpening(e.target.value.replace(/[^0-9]/g, ""))}
            style={{ width: "100%", height: 48, border: `1.5px solid ${C.border}`, borderRadius: 10, background: C.muted, color: C.fg, fontFamily: "inherit", fontSize: 18, fontWeight: 800, padding: "0 14px", outline: "none", textAlign: "right", boxSizing: "border-box", marginBottom: 16 }} />
          {message && (
            <div style={{ fontSize: 13, color: message.kind === "ok" ? C.success : message.kind === "warn" ? C.amber : C.danger, marginBottom: 12 }}>{message.text}</div>
          )}
          {/* اربط الطابعة الحرارية هنا **قبل** فتح الوردية كي يُطبَع إيصال الافتتاح صامتاً فوراً
              بدل نافذة طباعة المتصفّح (كانت لا تظهر إلا بعد فتح الوردية داخل رأس الشاشة الرئيسية). */}
          {isWebUsbSupported() && !bridge.enabled && (
            <button
              type="button" onClick={connectPrinter}
              title={printerReady ? "الطابعة الحرارية مربوطة — اضغط لتبديلها" : "اربط طابعة حرارية كي يُطبع إيصال فتح الوردية عليها مباشرة"}
              style={{ width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 6, height: 40, marginBottom: 12, borderRadius: 9, fontFamily: "inherit", fontSize: 12.5, fontWeight: 700, cursor: "pointer", background: "none", border: `1.5px solid ${printerReady ? C.success : C.border}`, color: printerReady ? C.success : C.mutedFg }}
            >
              <Printer size={14} aria-hidden />
              {printerReady
                ? (
                <>الطابعة الحرارية مربوطة{" "}
                  <Check size={13} aria-hidden strokeWidth={3} /></>
              ) : (
                "اربط الطابعة الحرارية لطباعة إيصال الوردية"
              )}
            </button>
          )}
          <button type="button" disabled={openShift.isPending || needsBranchChoice} onClick={() => { reservePrintWindow(); openShift.mutate({ branchId, openingBalance: opening || "0", shiftType: "PRINT_SERVICES" }); }}
            style={{ width: "100%", height: 52, background: openShift.isPending || needsBranchChoice ? C.muted : C.primary, color: openShift.isPending || needsBranchChoice ? C.mutedFg : C.primaryFg, border: "none", borderRadius: 10, fontFamily: "inherit", fontSize: 15, fontWeight: 800, cursor: openShift.isPending || needsBranchChoice ? "not-allowed" : "pointer" }}>
            {openShift.isPending ? "جارٍ الفتح…" : needsBranchChoice ? "اختر الفرع أولاً" : "فتح وردية الآن"}
          </button>
          <Link href="/" style={{ display: "block", textAlign: "center", marginTop: 14, fontSize: 13, color: C.mutedFg }}>← الرئيسية</Link>
        </div>
      </div>
    );
  }

  // ── الشاشة الرئيسية ──
  return (
    <div className="print-pos-surface" style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden", background: C.bg, direction: "rtl", fontFamily: "'Cairo', system-ui, sans-serif", color: C.fg }}>
      <PrintPosHeader
        branchId={branchId} offline={offline}
        tabId={activeId}
        C={C}
        dark={dark}
        toggleDark={toggleDark}
        search={search}
        setSearch={setSearch}
        searchRef={searchRef}
        lastInv={lastInv}
        canReprintLast={canReprintLast}
        onReprintLast={reprintLast}
        channel={tab.channel}
        setChannel={(c) => patch({ channel: c })}
        customerId={tab.customerId}
        setCustomerId={(id) => patch({ customerId: id })}
        contactName={tab.contactName}
        setContactName={(name) => patch({ contactName: name })}
        contactPhone={tab.contactPhone}
        setContactPhone={(phone) => patch({ contactPhone: phone })}
        heldCount={heldCount}
        onOpenHeldDrawer={() => setHeldDrawerOpen(true)}
      />

      {headerActionsNode && createPortal(
        <PrintPosHeaderActions
          C={C}
          shiftId={shift.id}
          userRole={me.data?.role}
          onCloseShift={() => setShifting(true)}
          printerReady={printerReady}
          onConnectPrinter={connectPrinter}
          bridgeEnabled={bridge.enabled}
          bridgeDesc={bridge.description}
          onTestPrint={testServerPrint}
        />,
        headerActionsNode,
      )}

      {/* شريط الطلبات */}
      <div role="tablist" aria-label="تبويبات طلبات الطباعة" className="[scrollbar-width:none] [&::-webkit-scrollbar]:hidden" style={{ display: "flex", flexWrap: "nowrap", alignItems: "center", gap: 5, padding: "5px 11px", background: "var(--macos-trough-bg, " + C.bg + ")", borderBottom: `1px solid ${C.border}`, flexShrink: 0, overflowX: "auto" }}>
        {tabs.map((t) => {
          const tt = computePrintPosTotals(t.cart, t.editingInvoice ?? null, t.invoiceDiscountType, t.invoiceDiscountValue).total;
          const items = t.cart.reduce((s, c) => s + c.qty, 0);
          const active = t.id === activeId;
          return (
            <div key={t.id} role="tab" tabIndex={0} aria-selected={active} onClick={() => setActiveId(t.id)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setActiveId(t.id); } }} style={{ display: "flex", alignItems: "center", gap: 6, minHeight: 40, padding: "7px 12px", borderRadius: 10, background: active ? C.primary : C.card, color: active ? C.primaryFg : C.fg, border: `${active ? 2 : 1.5}px solid ${active ? C.primary : C.border}`, boxShadow: active ? "0 1px 3px rgba(0,0,0,0.14), inset 0 1px 0 rgba(255,255,255,0.18)" : "none", cursor: "pointer", flexShrink: 0, whiteSpace: "nowrap", fontSize: 13, fontWeight: 700, transition: "all .15s cubic-bezier(0.22, 1, 0.36, 1)" }}>
              <span>{t.label}</span>
              {tt > 0 && (
                <span style={{ fontSize: 12, fontWeight: 800, direction: "ltr", fontVariantNumeric: "tabular-nums", opacity: active ? 1 : 0.75 }}>{fmt(tt)} د.ع</span>
              )}
              {items > 0 && (
                <span style={{ background: active ? "rgba(255,255,255,.25)" : C.muted, color: active ? "#fff" : C.mutedFg, borderRadius: 10, padding: "1px 7px", fontSize: "var(--text-2xs)", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{items}</span>
              )}
              {tabs.length > 1 && (
                <button type="button" onClick={(e) => { e.stopPropagation(); closeTab(t.id); }} aria-label={`إغلاق ${t.label}`} style={{ background: "none", border: "none", cursor: "pointer", padding: "2px", color: active ? "rgba(255,255,255,.78)" : C.mutedFg, lineHeight: 1, display: "inline-flex", borderRadius: 4 }}><X aria-hidden size={13} /></button>
              )}
            </div>
          );
        })}
        {tabs.length < 6 && (
          <button type="button" aria-label="طلب طباعة جديد" onClick={addTab} style={{ width: 40, height: 40, borderRadius: 10, background: C.card, border: `1.5px dashed ${C.border}`, cursor: "pointer", fontSize: 18, color: C.mutedFg, flexShrink: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", lineHeight: 1, transition: "all 0.15s ease" }}>+</button>
        )}
      </div>

      {/* ٢٤/٨ (Codex P2 على PR #741): الأرضيّة كانت `oklch(0.95 ...)` مثبَّتة فاتحة، والفَون
          `--sem-pos/--sem-warn/--destructive` صار فاتحاً في Dark ⇒ فاتحٌ على فاتح غير مقروء.
          الآن `--sem-pos-bg/--sem-warn-bg/--sem-neg-bg` (المُقرَّرة في `tokens.css` لكلا الوضعَين). */}
      {message && (
        <div style={{ padding: "4px 16px", background: message.kind === "ok" ? "var(--sem-pos-bg)" : message.kind === "warn" ? "var(--sem-warn-bg)" : "var(--sem-neg-bg)", color: message.kind === "ok" ? C.success : message.kind === "warn" ? C.amber : C.danger, fontSize: 13, display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
          <span>{message.text}</span>
          {message.kind !== "err" && receipt && (
            <Link href={`/invoices/${receipt.invoiceId}`} style={{ color: C.primary, textDecoration: "underline", fontSize: 12 }}>فتح الفاتورة</Link>
          )}
          <button type="button" onClick={() => setMessage(null)} aria-label="إغلاق التنبيه" style={{ marginRight: "auto", background: "none", border: "none", cursor: "pointer", color: C.mutedFg, display: "inline-flex" }}><X aria-hidden="true" size={14} /></button>
        </div>
      )}

      {/* الجسم: عمود الطلب/الدفع (يمين) ← الخدمات (يسار) */}
      <div style={{ flex: 1, display: "flex", overflow: "hidden", padding: 8, gap: 8, minHeight: 0 }}>
        <CheckoutColumn
          extraChargesSlot={extraCheckout.slot}
          C={C} cart={cart} total={total}
          selUid={tab.selUid} setSelUid={(id) => patch({ selUid: id })}
          changeQty={changeQty} removeRow={removeRow} onClear={clearCart}
          setPrice={setPrice} editPriceUid={editPriceUid} setEditPriceUid={setEditPriceUid}
          customerId={tab.customerId} setCustomerId={(id) => patch({ customerId: id })}
          editingInvoice={tab.editingInvoice} editOverpayMode={tab.editOverpayMode ?? "NET_ONLY"} onEditOverpayModeChange={(mode) => patch({ editOverpayMode: mode })} onCancelEdit={cancelEditingHeldOrder} addTick={addTick} subtotal={rawTotal} invoiceDiscountType={tab.invoiceDiscountType} invoiceDiscountValue={tab.invoiceDiscountValue} invoiceDiscountAmount={invoiceDiscountAmount} onInvoiceDiscountChange={(type, value) => patch({ invoiceDiscountType: type, invoiceDiscountValue: value })}
          customizableVariantIds={customizableVariantIds}
          onChangeRecipeSelections={openForCartLine as any}
        />
        <PrintServiceGrid C={C} services={services} loading={servicesQ.isLoading} cats={cats} catId={effectiveCatId} setCatId={setCatId} search={search} onAdd={addService} recentIds={recentIds} />
      </div>

      {tab.splitMode && !tab.editingInvoice && (
        <div style={{ borderTop: `1px solid ${C.border}`, background: C.card, padding: "4px 12px", maxHeight: 240, overflowY: "auto", flexShrink: 0 }}>
          <SplitPaymentSection
            C={POS_COLORS}
            total={cart.length?combinedDue:extraChargeD.toNumber()}
            cartLen={cart.length||(extraChargeD.gt(0)?1:0)}
            paymentLegs={splitLegs}
            onEnableSplit={toggleSplitMode}
            onDisableSplit={toggleSplitMode}
            onAddLeg={addSplitLeg}
            onUpdateLeg={updateSplitLeg}
            onRemoveLeg={removeSplitLeg}
            onConfirmLegExternalPayment={(legId) => { void confirmCurrentExternalPayment(legId); }}
            confirmingLegId={confirmingLegId}
            splitNonCashOverpay={splitNonCashOverpay}
            extraChargeAmount={0}
          />
        </div>
      )}

      {/* مسطرة الدفع والتحصيل أسفل الصفحة */}
      <PrintBottomToolbar
        C={C}
        cart={cart}
        total={total}
        extraChargeAmount={extraChargeD.toNumber()}
        payInput={tab.payInput}
        setPayInput={setPayInput}
        method={tab.method}
        setMethod={(m) => patch({ method: m, externalPayment: null, splitMode: false, splitLegs: [] })}
        paymentRef={tab.paymentRef ?? ""}
        setPaymentRef={(v) => patch({ paymentRef: v, externalPayment: null })}
        externalPaymentConfirmed={externalPaymentConfirmed}
        externalFullPaymentConfirmed={externalFullPaymentConfirmed}
        externalPaymentPending={initiateExternalPayment.isPending || confirmExternalPaymentMutation.isPending}
        onConfirmExternalPayment={() => { void confirmCurrentExternalPayment(); }}
        onPay={() => submit(false)}
        onSaveOnly={() => submit(false, undefined, false, true)}
        saveOnlyDisabled={offline}
        onReserve={() => submit(false, undefined, true)}
        isPending={sale.isPending || correctSaleMut.isPending}
        customerId={tab.customerId}
        contactName={tab.contactName}
        contactPhone={tab.contactPhone}
        editingInvoice={tab.editingInvoice}
        splitMode={Boolean(tab.splitMode)}
        onToggleSplitMode={toggleSplitMode}
        splitTotalPaid={splitTotalPaidD.toNumber()}
        splitTotalPaidExact={splitTotalPaidD.toString()}
        splitLegsValid={splitLegsValid}
      />

      {receipt && (
        <ReceiptOverlay
          C={C}
          receipt={receipt}
          onDismiss={() => {
            // ٢٤/٨ (تدقيق ذاتيّ، مرآة POS.tsx): useModalFocus يعيد التركيز إلى «الزرّ الذي فتح الحوار»
            // = زرّ الدفع. سكانرُ/كيبورد الكاشير التالي يبتلعه الزرّ بلا أثر ⇒ إعادةٌ صريحة للبحث.
            setReceipt(null);
            setTimeout(() => searchRef.current?.focus(), 0);
          }}
          onPrint={() => {
            reservePrintWindow();
            void printAuthorizedReceipt(receipt, true).then((printed) => {
              if (!printed.ok) setMessage({ kind: "err", text: "تم الإصدار ولكن فشلت الطباعة الحرارية." });
            }).catch((error) => setMessage({ kind: "err", text: error instanceof Error ? error.message : "فشلت الطباعة" }));
          }}
          onPrintLabel={() =>
            triggerPrintPosShippingLabel({
              receipt,
              contactName: receipt.customerName || tab.contactName,
              contactPhone: receipt.customerPhone || tab.contactPhone,
              printAuthorizedDocument: printAuthorizedDocument as any,
              onError: (text) => setMessage({ kind: "err", text }),
            })
          }
        />
      )}
      {shifting && (
        <ShiftCloseDialog
          C={POS_COLORS}
          shift={shift}
          branchId={branchId}
          onClose={() => setShifting(false)}
          onClosed={() => {
            setShifting(false);
            void shiftQ.refetch();
          }}
          me={me.data}
          branches={branches.data}
        />

      )}
      {creditPrompt && (
        <CreditApprovalDialog C={C as any} message={creditPrompt} mgrEmail={mgrEmail} setMgrEmail={setMgrEmail} mgrPwd={mgrPwd} setMgrPwd={setMgrPwd}
          isPending={sale.isPending} branchId={branchId} customerId={tab.customerId} currentUserId={me.data?.id} onApprove={(appr, preApprovalId) => submit(pendingSubmitIntentRef.current.forceFullPayment, preApprovalId != null ? undefined : (appr ?? (mgrEmail && mgrPwd ? { email: mgrEmail, password: mgrPwd } : undefined)), pendingSubmitIntentRef.current.isReservation, Boolean(pendingSubmitIntentRef.current.skipPrint), preApprovalId)} onCancel={() => { setCreditPrompt(null); pendingSubmitIntentRef.current = { forceFullPayment: false, isReservation: false, skipPrint: false }; }} />
      )}
      <HeldOrdersDrawer
        open={heldDrawerOpen}
        onClose={() => setHeldDrawerOpen(false)}
        branchId={branchId}
        onEditOrder={handleEditHeldOrder}
        cashierName={me.data?.name ?? undefined}
        shiftId={shift?.id}
      />
      {variantPicker && (
        <RecipeVariantPickerDialog
          open
          title={`اختيار ألوان/متغيرات: ${variantPicker.svc.productName}`}
          lines={variantPicker.lines}
          initialSelections={variantPicker.initialSelections}
          quantity={variantPicker.quantity ?? 1}
          confirmLabel={variantPicker.editingUid != null ? "تحديث اللون" : "إضافة للفاتورة"}
          onCancel={() => setVariantPicker(null)}
          onConfirm={(selections) => {
            if (variantPicker.editingUid != null) {
              updateLineRecipeSelections(variantPicker.editingUid, selections);
            } else {
              addService(variantPicker.svc, selections);
            }
            setVariantPicker(null);
          }}
        />
      )}
    </div>
  );
}
