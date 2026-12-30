import { useDigitalGiftOperationAccess } from "@/lib/digitalGiftOperationAccess";
// سلة مزوّد واحدة؛ مرجع واحد وفق سياسة المزوّد مع بقاء كل بطاقة مثيلاً مستقلاً.
import { MoneyInput } from "@/components/form/MoneyInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { D, fmtAr, moneyInput } from "@/lib/money";
import { formatQuantity } from "@shared/quantityFormat";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  canonicalizeTrackingRef,
  hasArabicScannerLayoutOutput,
  unwrapBarcodeScanEnvelope,
} from "@shared/barcodeScanner";
import { decodeScannerKeyCode } from "@shared/barcodeKeyDecode";
import { digitalOfferingDescription, normalizeDigitalSaleReference } from "@shared/digitalSale";
import { normalizeSearchText } from "@shared/searchNormalize";
import { ScanBurstDetector } from "@/lib/barcodeScanTiming";
import { CreditCard, Star, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  StudentDetailsDialog,
  type SelectedCustomerQuickFill,
  type StudentSnapshot,
} from "./StudentDetailsDialog";
import type { DigitalBasketCapture as CapturedDigitalBasket } from "./digitalBasket";
import { DigitalCardThumbnail } from "@/components/digitalCards/DigitalCardImage";

export type PosCard = RouterOutputs["digitalCards"]["pos"]["listCards"][number];
export type ConfirmedCard = RouterOutputs["digitalCards"]["pos"]["confirmCard"];
export type DigitalBasketCapture = CapturedDigitalBasket<ConfirmedCard>;
export type PickerCardCategory =
  | "ALL"
  | "FAVORITES"
  | "TELECOM"
  | "GLOBAL"
  | "EDUCATIONAL"
  | "OTHER";
export type DigitalReferencePolicy = "REQUIRED" | "OPTIONAL" | "NONE";

export type PosCardRuntime = PosCard & {
  referencePolicy?: DigitalReferencePolicy | string | null;
  available?: boolean | null;
  walletAvailable?: boolean | null;
  unavailableReason?: string | null;
};

type DraftLine = { key: string; card: PosCard; quantity: number; student?: StudentSnapshot };
const C = {
  bg: "var(--pos-bg)", card: "var(--pos-card)", border: "var(--pos-border)",
  muted: "var(--pos-muted)", mutedFg: "var(--pos-muted-fg)", fg: "var(--pos-fg)",
  primary: "var(--pos-primary)", primaryFg: "var(--pos-primary-fg)", overlay: "var(--pos-overlay)",
} as const;
const field: CSSProperties = { minHeight: 42, border: `1px solid ${C.border}`, borderRadius: 6, padding: "8px 10px", background: C.card, color: C.fg, fontFamily: "inherit" };
const button: CSSProperties = { ...field, cursor: "pointer", fontWeight: 700 };
const primary: CSSProperties = { ...button, background: C.primary, color: C.primaryFg, borderColor: C.primary };
const cell: CSSProperties = { padding: "8px 10px", borderBottom: `1px solid ${C.border}`, textAlign: "start" };

const BASE_CATEGORIES: readonly { key: PickerCardCategory; label: string }[] = [
  { key: "ALL", label: "الكل" },
  { key: "FAVORITES", label: "المفضلة" },
  { key: "TELECOM", label: "اتصالات" },
  { key: "GLOBAL", label: "بطاقات عالمية" },
  { key: "EDUCATIONAL", label: "اشتراكات تعليمية" },
];

/** تطبيع عربي موحّد للبحث: أ/إ/آ/ٱ → ا، ة → ه، ى → ي، ؤ → و، ئ → ي، ٠-٩/۰-۹ → 0-9، وإزالة التشكيل. */
export function normalizeDigitalCardSearch(value: string): string {
  return normalizeSearchText(value ?? "");
}

const ARABIC_101_SHIFTED_BRACKET_RE = /[{}[\]]/;
const AIM_SCANNER_PREFIX_RE = /^\][A-Za-z][A-Za-z0-9]/;
const INVISIBLE_SCAN_MARKS_RE =
  /[\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const EASTERN_OR_INVISIBLE_SCAN_RE =
  /[\u0660-\u0669\u06f0-\u06f9\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;

/**
 * يفك ترميز قارئ الباركود الفيزيائي (HID) تحت تخطيط لوحة المفاتيح العربية (101)،
 * وبادئات AIM، وأغلفة QR، والأرقام الشرقية، دون المساس بالرموز اللاتينية المشروعة (مثل `/` و`.`).
 */
export function decodeDigitalProviderReference(
  raw: string | null | undefined,
  options?: {
    forcePhysicalBurstLayout?: boolean;
    fromPhysicalKeyCodes?: boolean;
  },
): string {
  if (!raw) return "";
  const cleaned = raw.replace(INVISIBLE_SCAN_MARKS_RE, "").trim();
  if (!cleaned) return "";
  if (options?.fromPhysicalKeyCodes) {
    const withoutAim = cleaned.replace(AIM_SCANNER_PREFIX_RE, "").trim();
    const unwrapped = unwrapBarcodeScanEnvelope(withoutAim).trim();
    return canonicalizeTrackingRef(unwrapped, { normalizeScanner: false });
  }
  const withoutAim = cleaned.replace(AIM_SCANNER_PREFIX_RE, "").trim();
  const hasShiftedArabicBrackets =
    !/^https?:\/\//i.test(withoutAim) &&
    ARABIC_101_SHIFTED_BRACKET_RE.test(withoutAim);
  const forceLayout =
    Boolean(options?.forcePhysicalBurstLayout) || hasShiftedArabicBrackets;
  if (
    forceLayout ||
    hasArabicScannerLayoutOutput(cleaned) ||
    AIM_SCANNER_PREFIX_RE.test(cleaned) ||
    EASTERN_OR_INVISIBLE_SCAN_RE.test(raw) ||
    unwrapBarcodeScanEnvelope(cleaned) !== cleaned
  ) {
    return canonicalizeTrackingRef(cleaned, {
      forcePhysicalBurstLayout: forceLayout,
    });
  }
  return cleaned;
}

export function resolveCardReferencePolicy(
  card: Pick<PosCardRuntime, "referencePolicy"> | null | undefined,
): DigitalReferencePolicy {
  const raw = card?.referencePolicy;
  if (raw === "OPTIONAL") return "OPTIONAL";
  if (raw === "NONE") return "NONE";
  return "REQUIRED";
}

export function isPosCardAvailable(
  card: Pick<PosCardRuntime, "availability" | "available"> &
    Partial<Pick<PosCardRuntime, "walletAvailable">>,
): boolean {
  if (card.available === false || card.walletAvailable === false) return false;
  return String(card.availability) === "READY";
}

export function posCardActionLabel(
  card: Pick<PosCardRuntime, "availability" | "available"> &
    Partial<Pick<PosCardRuntime, "walletAvailable" | "unavailableReason">>,
): string {
  const availability = String(card.availability);
  if (availability === "NO_PRICE") return "لا سعر منشور";
  if (availability === "STALE_PRICE") return "السعر يحتاج تحديثاً";
  if (availability === "NO_WALLET") return "لا توجد محفظة مهيّأة للفرع";
  if (availability === "INSUFFICIENT_BALANCE") return "رصيد المحفظة غير كافٍ";
  if (card.available === false || card.walletAvailable === false || availability === "WALLET_UNAVAILABLE") {
    return card.unavailableReason?.trim() || "المحفظة غير متاحة";
  }
  if (availability !== "READY") {
    return card.unavailableReason?.trim() || "غير متاحة حالياً";
  }
  return "إضافة";
}

export function filterDigitalPickerCards<
  T extends Pick<
    PosCardRuntime,
    | "offeringId"
    | "providerId"
    | "providerName"
    | "name"
    | "offeringType"
    | "faceValue"
    | "subscriptionDurationDays"
    | "isFavorite"
    | "displayOrder"
  >,
>(
  allCards: readonly T[],
  opts: {
    providerId: number | null;
    category: PickerCardCategory;
    search: string;
  },
): T[] {
  const tokens = normalizeDigitalCardSearch(opts.search)
    .split(" ")
    .filter(Boolean);

  return allCards
    .filter((card) => {
      if (opts.providerId != null && card.providerId !== opts.providerId) {
        return false;
      }
      if (opts.category === "FAVORITES" && !card.isFavorite) return false;
      if (opts.category === "TELECOM" && card.offeringType !== "TELECOM_CARD") {
        return false;
      }
      if (opts.category === "GLOBAL" && card.offeringType !== "GLOBAL_CARD") {
        return false;
      }
      if (
        opts.category === "EDUCATIONAL" &&
        card.offeringType !== "EDUCATIONAL_SUBSCRIPTION"
      ) {
        return false;
      }
      if (opts.category === "OTHER" && card.offeringType !== "OTHER") {
        return false;
      }
      if (tokens.length > 0) {
        const sellPrice = (card as { sellPrice?: string | null }).sellPrice ?? "";
        const rawText = [
          card.name,
          card.providerName,
          digitalOfferingDescription(card),
          sellPrice,
        ].join(" ");
        const normalizedBase = normalizeDigitalCardSearch(rawText);
        const deGroupedDigits = normalizedBase.replace(/(\d)[,٬](\d)/g, "$1$2");
        const haystack = `${normalizedBase} ${deGroupedDigits}`;
        if (!tokens.every((token) => haystack.includes(token.replace(/(\d)[,٬](\d)/g, "$1$2")))) {
          return false;
        }
      }
      return true;
    })
    .sort((a, b) => {
      if (a.isFavorite !== b.isFavorite) return a.isFavorite ? -1 : 1;
      if (a.displayOrder !== b.displayOrder) {
        return a.displayOrder - b.displayOrder;
      }
      return a.offeringId - b.offeringId;
    });
}

export function DigitalCardsPickerDialog({ open, branchId, offline, onClose, onPickBasket, existingReferences = [], existingCardCount = 0, selectedCustomer = null }: {
  open: boolean; branchId: number; offline: boolean; onClose: () => void;
  onPickBasket: (basket: DigitalBasketCapture) => void;
  existingReferences?: { providerId: number; providerReference: string }[];
  existingCardCount?: number;
  selectedCustomer?: SelectedCustomerQuickFill | null;
}) {
  const digitalAccess = useDigitalGiftOperationAccess();
  const [providerId, setProviderId] = useState<number | null>(null);
  const [category, setCategory] = useState<PickerCardCategory>("ALL");
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState<DraftLine[]>([]);
  const [providerReference, setProviderReference] = useState("");
  const providerReferenceRef = useRef("");
  const updateProviderReference = useCallback((next: string) => {
    const clipped = next.slice(0, 120);
    providerReferenceRef.current = clipped;
    setProviderReference(clipped);
  }, []);
  const [awaitingStudent, setAwaitingStudent] = useState<PosCard | null>(null);
  const [picking, setPicking] = useState(false);
  const [reporting, setReporting] = useState<PosCard | null>(null);
  const [reportShare, setReportShare] = useState("");
  const [reportNotes, setReportNotes] = useState("");
  const [referenceBurstActive, setReferenceBurstActive] = useState(false);
  const referenceBurstDetector = useMemo(
    () => new ScanBurstDetector({ minLength: 2, intraGapMs: 120 }),
    [],
  );
  const referenceBurstTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const referenceBurstSliceRef = useRef<{ prefix: string; suffix: string }>({
    prefix: "",
    suffix: "",
  });
  const referenceBurstMissingCodeRef = useRef(false);
  const resetReferenceScan = useCallback(() => {
    clearTimeout(referenceBurstTimerRef.current);
    referenceBurstTimerRef.current = undefined;
    referenceBurstDetector.reset();
    referenceBurstSliceRef.current = { prefix: "", suffix: "" };
    referenceBurstMissingCodeRef.current = false;
    setReferenceBurstActive(false);
  }, [referenceBurstDetector]);
  useEffect(() => resetReferenceScan, [resetReferenceScan]);

  const flushPendingReferenceBurst = useCallback((): {
    value: string;
    fromPhysicalKeyCodes: boolean;
  } => {
    clearTimeout(referenceBurstTimerRef.current);
    referenceBurstTimerRef.current = undefined;
    if (!referenceBurstDetector.isActive) {
      referenceBurstDetector.reset();
      referenceBurstMissingCodeRef.current = false;
      setReferenceBurstActive(false);
      return { value: providerReferenceRef.current, fromPhysicalKeyCodes: false };
    }
    const { prefix, suffix } = referenceBurstSliceRef.current;
    const missingCode = referenceBurstMissingCodeRef.current;
    const flushed = referenceBurstDetector.flush();
    referenceBurstSliceRef.current = { prefix: "", suffix: "" };
    referenceBurstMissingCodeRef.current = false;
    setReferenceBurstActive(false);
    const decodedSegment = missingCode
      ? decodeDigitalProviderReference(flushed.text, {
          forcePhysicalBurstLayout: true,
        })
      : decodeDigitalProviderReference(flushed.code, {
          fromPhysicalKeyCodes: true,
        });
    const merged = `${decodeDigitalProviderReference(prefix)}${decodedSegment}${decodeDigitalProviderReference(suffix)}`;
    updateProviderReference(merged);
    return { value: merged, fromPhysicalKeyCodes: !missingCode };
  }, [referenceBurstDetector, updateProviderReference]);
  // الإغلاق وتبديل الفرع والانقطاع تُبطل الرد المتأخر؛ لا إضافة جزئية.
  const requestRef = useRef(0);
  const busyRef = useRef(false);
  const utils = trpc.useUtils();
  useEffect(() => {
    requestRef.current += 1; busyRef.current = false; setPicking(false);
    resetReferenceScan();
    if (open) {
      setProviderId(null); setCategory("ALL"); setSearch(""); setDraft([]);
      providerReferenceRef.current = ""; setProviderReference("");
      setAwaitingStudent(null); setReporting(null); setReportShare(""); setReportNotes("");
    }
    return () => { requestRef.current += 1; };
  }, [open, branchId, resetReferenceScan]);
  useEffect(() => {
    if (offline) { requestRef.current += 1; busyRef.current = false; setPicking(false); setAwaitingStudent(null); }
  }, [offline]);
  const list = digitalAccess.query("digitalCards.pos.listCards", trpc.digitalCards.pos.listCards.useQuery({ branchId, category: "ALL" },
    { enabled: digitalAccess.can("digitalCards.pos.listCards") && (open && !offline), staleTime: 0, refetchOnMount: "always", refetchOnWindowFocus: true }));
  const allCards = useMemo(() => list.data ?? [], [list.data]);
  const providers = useMemo(() => {
    const seen = new Map<number, string>();
    for (const card of allCards) seen.set(card.providerId, card.providerName);
    return Array.from(seen, ([id, name]) => ({ id, name }));
  }, [allCards]);
  const hasOtherCategory = useMemo(
    () => allCards.some((card) => card.offeringType === "OTHER"),
    [allCards],
  );
  const categories = useMemo(
    () =>
      hasOtherCategory
        ? [...BASE_CATEGORIES, { key: "OTHER" as const, label: "أخرى" }]
        : BASE_CATEGORIES,
    [hasOtherCategory],
  );

  const lockedProviderId = draft[0]?.card.providerId ?? null;
  const effectiveProviderId = lockedProviderId ?? providerId;
  const cards = useMemo(
    () =>
      filterDigitalPickerCards(allCards, {
        providerId: effectiveProviderId,
        category,
        search,
      }),
    [allCards, effectiveProviderId, category, search],
  );
  const crossProviderMatchCount = useMemo(() => {
    if (
      lockedProviderId != null ||
      effectiveProviderId == null ||
      cards.length > 0 ||
      !search.trim()
    ) {
      return 0;
    }
    return filterDigitalPickerCards(allCards, {
      providerId: null,
      category,
      search,
    }).length;
  }, [allCards, lockedProviderId, effectiveProviderId, cards.length, category, search]);

  const policySourceCard = useMemo(
    () =>
      (draft[0]?.card ??
        (effectiveProviderId != null
          ? allCards.find((c) => c.providerId === effectiveProviderId)
          : null)) as PosCardRuntime | null,
    [draft, effectiveProviderId, allCards],
  );
  const referencePolicy = resolveCardReferencePolicy(policySourceCard);
  const requiresReference = referencePolicy === "REQUIRED";

  const quantity = draft.reduce((n, line) => n + line.quantity, 0);
  const total = draft.reduce((sum, line) => sum.plus(D(line.card.sellPrice ?? 0).times(line.quantity)), D(0));
  const reportMut = trpc.digitalCards.pricing.reportMismatch.useMutation({
    onSuccess: () => { setReporting(null); notify.ok("أُرسل البلاغ للمدير", "السعر الحاليّ لم يتغيّر حتى يُعتمد."); },
    onError: (error) => notify.err(error),
  });
  function close() {
    requestRef.current += 1; busyRef.current = false; setPicking(false); setAwaitingStudent(null); onClose();
  }
  function add(card: PosCard, student?: StudentSnapshot) {
    if (!digitalAccess.can("digitalCards.pos.listCards")) return;
    if (
      busyRef.current ||
      offline ||
      quantity + existingCardCount >= 50 ||
      (lockedProviderId != null && card.providerId !== lockedProviderId) ||
      !isPosCardAvailable(card as PosCardRuntime)
    ) {
      return;
    }
    if (card.requiresStudentData && !student) { setAwaitingStudent(card); return; }
    setDraft((previous) => {
      if (previous.length > 0 && previous[0]!.card.providerId !== card.providerId) {
        return previous;
      }
      if (previous.reduce((count, line) => count + line.quantity, existingCardCount) >= 50) return previous;
      const existing = !student && previous.find((line) => line.card.offeringId === card.offeringId && !line.student);
      return existing ? previous.map((line) => line.key === existing.key ? { ...line, quantity: line.quantity + 1 } : line)
        : [...previous, { key: crypto.randomUUID(), card, quantity: 1, student }];
    });
  }
  async function addBasket(overrideReference?: string) {
    const targetProviderId = draft[0]?.card.providerId ?? providerId;
    if (!digitalAccess.can("digitalCards.pos.confirmCard")) return;
    if (busyRef.current || offline || !draft.length || targetProviderId == null) return;
    const flushed = flushPendingReferenceBurst();
    const candidateReference = overrideReference ?? flushed.value;
    const decodedReference =
      referencePolicy === "NONE"
        ? ""
        : overrideReference !== undefined || flushed.fromPhysicalKeyCodes
          ? candidateReference
          : decodeDigitalProviderReference(candidateReference);
    if (referencePolicy !== "NONE" && decodedReference !== providerReferenceRef.current) {
      updateProviderReference(decodedReference);
    }
    const rawReference =
      referencePolicy === "NONE" ? "" : normalizeDigitalSaleReference(decodedReference);
    if (requiresReference && !rawReference) {
      return notify.err("رقم عملية المزوّد مطلوب قبل إضافة السلة");
    }
    if (rawReference && !digitalAccess.can("digitalCards.pos.validateReference")) {
      return;
    }
    if (
      rawReference &&
      existingReferences.some(
        (r) =>
          r.providerId === targetProviderId &&
          normalizeDigitalSaleReference(r.providerReference).toLocaleLowerCase("en") ===
            rawReference.toLocaleLowerCase("en"),
      )
    ) {
      return notify.err("رقم العملية موجود في سلة أخرى للمزوّد نفسه");
    }
    busyRef.current = true; setPicking(true);
    const request = ++requestRef.current;
    try {
      const fresh = new Map<number, ConfirmedCard>();
      for (const line of draft) {
        if (!fresh.has(line.card.offeringId)) fresh.set(line.card.offeringId, await utils.client.digitalCards.pos.confirmCard.query({ branchId, offeringId: line.card.offeringId }));
        if (request !== requestRef.current) return;
      }
      if (
        draft.some(
          (line) =>
            !isPosCardAvailable(fresh.get(line.card.offeringId)! as PosCardRuntime),
        )
      ) {
        notify.err("رصيد محفظة المزوّد أو البطاقة لم تعد متاحة؛ راجع السلة والمحفظة.");
        return;
      }
      if (draft.some((line) => !D(line.card.sellPrice ?? 0).eq(fresh.get(line.card.offeringId)!.sellPrice))) {
        setDraft((previous) => previous.map((line) => ({ ...line, card: fresh.get(line.card.offeringId)! })));
        notify.warn("تغيّرت أسعار بعض البطاقات", "راجِع الأسعار والإجمالي المحدّثين ثم أضف السلة مجدداً."); return;
      }
      if (draft.some((line) => fresh.get(line.card.offeringId)!.providerId !== targetProviderId || (fresh.get(line.card.offeringId)!.requiresStudentData && !line.student))) {
        notify.err("تغيّرت بيانات البطاقة؛ احذفها من السلة وأعد إضافتها ببياناتها الحالية."); return;
      }
      const freshPolicy = resolveCardReferencePolicy(
        fresh.get(draft[0]!.card.offeringId) as PosCardRuntime,
      );
      if (freshPolicy === "REQUIRED" && !rawReference) {
        notify.err("هذا المزوّد يتطلّب رقم عملية خارجية قبل إضافة السلة");
        return;
      }
      let verifiedReference = "";
      if (freshPolicy !== "NONE" && rawReference) {
        const checked = await utils.client.digitalCards.pos.validateReference.query({
          branchId,
          offeringId: draft[0]!.card.offeringId,
          providerReference: rawReference,
        });
        if (request !== requestRef.current) return;
        verifiedReference = checked.providerReference;
      }
      onPickBasket({ providerBasketKey: crypto.randomUUID(), providerReference: verifiedReference,
        lines: draft.flatMap((line) => Array.from({ length: line.quantity }, () => ({ card: fresh.get(line.card.offeringId)!, student: line.student }))) });
      close();
    } catch (error) { if (request === requestRef.current) notify.err(error); }
    finally { if (request === requestRef.current) { busyRef.current = false; setPicking(false); } }
  }
  if (!open) return null;
  const hasReferenceOrBurst =
    Boolean(providerReference.trim()) || referenceBurstActive;
  const canValidateWhenNeeded =
    referencePolicy === "NONE" ||
    (!requiresReference && !hasReferenceOrBurst) ||
    digitalAccess.can("digitalCards.pos.validateReference");
  return <div role="dialog" aria-modal="true" aria-label="الكروت والاشتراكات" dir="rtl"
    onKeyDownCapture={(event) => { if (["F2", "F3", "F4", "F9", "F12"].includes(event.key)) { event.preventDefault(); event.stopPropagation(); event.nativeEvent.stopImmediatePropagation(); } }}
    onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); if (reporting) setReporting(null); else if (awaitingStudent) setAwaitingStudent(null); else close(); } }}
    style={{ position: "fixed", inset: 0, zIndex: 60, background: C.overlay, display: "grid", placeItems: "center", padding: 16 }}>
    <div style={{ width: "min(1100px, 100%)", maxHeight: "92vh", overflowY: "auto", background: C.bg, color: C.fg, border: `1px solid ${C.border}`, borderRadius: 8 }}>
      <header style={{ display: "flex", alignItems: "center", gap: 10, padding: 16, borderBottom: `1px solid ${C.border}` }}><CreditCard aria-hidden size={20} /><strong style={{ flex: 1 }}>الكروت والاشتراكات — سلة المزوّد</strong><button style={button} aria-label="إغلاق" onClick={close}><X aria-hidden size={18} /></button></header>
      {offline ? <p style={{ padding: 24 }}>البيع الرقميّ يحتاج اتصالاً بالخادم — أعد الاتصال لإكمال السلة.</p> : <div style={{ padding: 16, display: "grid", gap: 14 }}>
        <div style={{ display: "grid", gridTemplateColumns: "minmax(200px, 280px) minmax(0, 1fr)", gap: 10, alignItems: "end" }}>
          <label style={{ display: "grid", gap: 6 }}>المزوّد
            <AppSelect value={effectiveProviderId == null ? "" : String(effectiveProviderId)} onValueChange={(value) => setProviderId(value ? Number(value) : null)} disabled={draft.length > 0 || picking} style={field}>
              <option value="">كل المزوّدين (بحث شامل)</option>{providers.map((provider) => <option key={provider.id} value={String(provider.id)}>{provider.name}</option>)}
            </AppSelect>
          </label>
          <UnifiedSearchInput barcode={false} debounceMs={0} aria-label="بحث في الكروت" placeholder="ابحث باسم الكرت أو الاشتراك أو المزوّد…" value={search} onChange={setSearch} className="w-full" />
        </div>
        {draft.length > 0 && <small style={{ color: C.mutedFg }}>السلة الحالية مقفولة على المزوّد «{draft[0]!.card.providerName}». أضف هذه السلة ثم افتح سلة جديدة لمزوّد آخر.</small>}
        <div role="tablist" aria-label="تصنيفات البطاقات" style={{ display: "flex", gap: 6, overflowX: "auto", paddingBottom: 2 }}>
          {categories.map((cat) => {
            const active = category === cat.key;
            return (
              <button
                key={cat.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setCategory(cat.key)}
                style={{
                  ...(active ? primary : button),
                  minHeight: 34,
                  padding: "4px 12px",
                  fontSize: 13,
                  whiteSpace: "nowrap",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                }}
              >
                {cat.key === "FAVORITES" && <Star aria-hidden size={14} />}
                {cat.label}
              </button>
            );
          })}
        </div>
        {list.isLoading && <p>{ACTION_LABELS.loading}</p>}
        {list.isError && <div role="alert">تعذّر تحميل البطاقات. تحقّق من الاتصال والصلاحية. <button style={button} onClick={() => void list.refetch()}>إعادة المحاولة</button></div>}
        {!list.isLoading && !list.isError && <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 8, maxHeight: 320, overflowY: "auto" }}>
          {cards.map((card) => {
            const runtimeCard = card as PosCardRuntime;
            const selectable = isPosCardAvailable(runtimeCard);
            const actionLabel = posCardActionLabel(runtimeCard);
            return (
              <div key={card.offeringId} style={{ border: `1px solid ${C.border}`, borderRadius: 6, padding: 12, display: "grid", gap: 6, background: C.card, opacity: selectable ? 1 : 0.72 }}>
                <DigitalCardThumbnail
                  src={card.imageUrl}
                  alt={card.name}
                  fallback="card"
                  iconSize={28}
                  style={{ height: 88, borderRadius: 6, border: `1px solid ${C.border}`, background: C.muted }}
                  iconStyle={{ color: C.mutedFg }}
                />
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
                  <small style={{ color: C.mutedFg, fontWeight: 700 }}>{card.providerName}</small>
                  {card.isFavorite && <Star aria-label="مفضلة" size={14} color={C.primary} fill={C.primary} />}
                </div>
                <strong>{card.name}</strong><small>{digitalOfferingDescription(card)}</small>
                <span>{card.sellPrice == null ? "لا سعر منشور" : `${fmtAr(card.sellPrice)} د.ع`}</span>
                <button style={primary} disabled={picking || quantity + existingCardCount >= 50 || !selectable || (lockedProviderId != null && card.providerId !== lockedProviderId)} onClick={() => add(card)}>{actionLabel}</button>
                <button style={{ ...button, minHeight: 30, padding: 4, fontSize: 12 }} disabled={!digitalAccess.can("digitalCards.pricing.reportMismatch")} onClick={() => { setReporting(card); setReportShare(""); setReportNotes(""); }}>سعر الجهاز مختلف؟</button>
              </div>
            );
          })}
          {!cards.length && (
            <div style={{ gridColumn: "1 / -1", color: C.mutedFg, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              <span>لا توجد بطاقات مطابقة للبحث أو التصنيف المحدد.</span>
              {crossProviderMatchCount > 0 && (
                <button type="button" style={{ ...button, minHeight: 32, padding: "4px 10px", fontSize: 12 }} onClick={() => setProviderId(null)}>
                  عرض النتائج في كل المزوّدين ({formatQuantity(crossProviderMatchCount)})
                </button>
              )}
            </div>
          )}
        </div>}
        <section aria-label="البطاقات المختارة" style={{ border: `1px solid ${C.border}`, borderRadius: 6, overflow: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 14 }}>
            <thead style={{ background: C.muted }}><tr><th style={cell}>البطاقة / الاشتراك</th><th style={cell}>الكمية</th><th style={cell}>سعر البيع</th><th style={cell}>الإجمالي</th><th style={cell}></th></tr></thead>
            <tbody>{draft.map((line) => <tr key={line.key}>
              <td style={cell}><strong>{line.card.name}</strong><small style={{ display: "block" }}>{digitalOfferingDescription(line.card)}</small>{line.student && <small style={{ display: "block" }}>{line.student.studentName} · <span dir="ltr">{line.student.studentPhone}</span></small>}</td>
              <td style={cell}>{line.student ? <span title="أضف اشتراكاً آخر لإدخال بيانات طالب آخر">1</span> : <input aria-label={`كمية ${line.card.name}`} type="number" min={1} max={50 - existingCardCount} value={line.quantity} disabled={picking} onChange={(event) => {
                const value = Number(event.target.value);
                if (Number.isInteger(value) && value > 0 && quantity - line.quantity + value + existingCardCount <= 50) setDraft((previous) => previous.map((item) => item.key === line.key ? { ...item, quantity: value } : item));
              }} style={{ ...field, width: 76 }} />}</td>
              <td style={cell}>{fmtAr(line.card.sellPrice ?? 0)}</td><td style={cell}>{fmtAr(D(line.card.sellPrice ?? 0).times(line.quantity).toFixed(2))}</td>
              <td style={cell}><button style={button} disabled={picking} aria-label={`حذف ${line.card.name}`} onClick={() => setDraft((previous) => previous.filter((item) => item.key !== line.key))}><X aria-hidden size={16} /></button></td>
            </tr>)}{!draft.length && <tr><td colSpan={5} style={cell}>أضف البطاقات وحدّد الكميات؛ كل سلة تخص مزوّداً واحداً.</td></tr>}</tbody>
          </table>
        </section>
        {referencePolicy === "NONE" ? (
          <small style={{ color: C.mutedFg }}>هذا المزوّد لا يتطلّب إدخال رقم عملية خارجية لهذه السلة.</small>
        ) : (
          <label style={{ display: "grid", gap: 5 }}>
            {referencePolicy === "OPTIONAL"
              ? "رقم عملية المزوّد لهذه السلة (اختياري)"
              : "رقم عملية المزوّد لهذه السلة"}
            <input
              value={providerReference}
              disabled={picking}
              onChange={(event) => {
                const rawVal = event.target.value;
                const prevLen = providerReferenceRef.current.length;
                if (rawVal.length - prevLen >= 3) {
                  updateProviderReference(decodeDigitalProviderReference(rawVal));
                  return;
                }
                updateProviderReference(rawVal);
              }}
              onPaste={(event) => {
                const pasted = event.clipboardData?.getData("text") ?? "";
                if (!pasted) return;
                const target = event.currentTarget;
                const start = target.selectionStart ?? providerReferenceRef.current.length;
                const end = target.selectionEnd ?? providerReferenceRef.current.length;
                const rawMerged = `${providerReferenceRef.current.slice(0, start)}${pasted}${providerReferenceRef.current.slice(end)}`;
                const decodedMerged = decodeDigitalProviderReference(rawMerged);
                if (decodedMerged !== rawMerged) {
                  event.preventDefault();
                  updateProviderReference(decodedMerged);
                }
              }}
              onBlur={(event) => {
                if (referenceBurstDetector.isActive) {
                  flushPendingReferenceBurst();
                  return;
                }
                resetReferenceScan();
                const clean = decodeDigitalProviderReference(event.currentTarget.value);
                if (clean !== providerReferenceRef.current) {
                  updateProviderReference(clean);
                }
              }}
              maxLength={120}
              placeholder={referencePolicy === "OPTIONAL" ? "اختياري — امسح أو اكتب رقم العملية الخارجية إن وُجد" : "امسح أو اكتب رقم العملية الخارجية"}
              dir="ltr"
              style={field}
              onKeyDown={(event) => {
                if (picking) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  const flushed = flushPendingReferenceBurst();
                  const clean = flushed.fromPhysicalKeyCodes
                    ? flushed.value
                    : decodeDigitalProviderReference(flushed.value);
                  if (clean !== providerReferenceRef.current) {
                    updateProviderReference(clean);
                  }
                  void addBasket(clean);
                  return;
                }
                if (event.key === "Escape") {
                  resetReferenceScan();
                  return;
                }
                if (event.key === "Backspace" || event.key === "Delete") {
                  if (referenceBurstDetector.isActive) {
                    event.preventDefault();
                    const flushed = flushPendingReferenceBurst().value;
                    const nextVal =
                      event.key === "Backspace"
                        ? Array.from(flushed).slice(0, -1).join("")
                        : flushed;
                    updateProviderReference(nextVal);
                  } else {
                    resetReferenceScan();
                  }
                  return;
                }
                if (
                  event.ctrlKey ||
                  event.altKey ||
                  event.metaKey ||
                  event.key.length < 1 ||
                  event.key.length > 2
                ) {
                  return;
                }
                const missingPhysicalCode =
                  !event.code ||
                  decodeScannerKeyCode(event.code, event.shiftKey) == null;
                const currentVal = providerReferenceRef.current;
                const selStart =
                  event.currentTarget.selectionStart ?? currentVal.length;
                const selEnd =
                  event.currentTarget.selectionEnd ?? currentVal.length;
                const action = referenceBurstDetector.feed(
                  {
                    code: event.code,
                    key: event.key,
                    shiftKey: event.shiftKey,
                  },
                  Date.now(),
                );
                if (action === "pass") {
                  referenceBurstSliceRef.current = {
                    prefix: currentVal.slice(0, selStart),
                    suffix: currentVal.slice(selEnd),
                  };
                  referenceBurstMissingCodeRef.current = missingPhysicalCode;
                  return;
                }
                event.preventDefault();
                if (missingPhysicalCode) {
                  referenceBurstMissingCodeRef.current = true;
                }
                if (action === "startBurst") {
                  setReferenceBurstActive(true);
                  const { prefix, suffix } = referenceBurstSliceRef.current;
                  updateProviderReference(`${prefix}${suffix}`);
                }
                clearTimeout(referenceBurstTimerRef.current);
                referenceBurstTimerRef.current = setTimeout(() => {
                  flushPendingReferenceBurst();
                }, 320);
              }}
            />
            <small style={{ color: C.mutedFg }}>مرجع واحد لجميع بطاقات السلة، للمطابقة مع جهاز المزوّد. لا يوجد تحقق من منصته.</small>
          </label>
        )}
        <small style={{ color: C.mutedFg }}>الحد الأقصى 50 بطاقة في الفاتورة؛ المضاف سابقاً: {formatQuantity(existingCardCount)}.</small>
        <footer style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center" }}><strong style={{ flex: 1 }}>{formatQuantity(quantity)} بطاقة · الإجمالي {fmtAr(total.toFixed(2))} د.ع</strong><button style={button} onClick={close}>إلغاء</button><button style={primary} disabled={!digitalAccess.can("digitalCards.pos.confirmCard") || !canValidateWhenNeeded || picking || !draft.length || (requiresReference && !hasReferenceOrBurst)} onClick={() => void addBasket()}>{picking ? ACTION_LABELS.verifying : "إضافة السلة إلى الفاتورة"}</button></footer>
      </div>}
    </div>
    {reporting && <div role="dialog" aria-modal="true" aria-label="بلاغ تغيّر سعر المزوّد" style={{ position: "fixed", inset: 0, zIndex: 62, background: C.overlay, display: "grid", placeItems: "center", padding: 16 }}>
      <div style={{ width: "min(440px, 100%)", maxHeight: "calc(100dvh - 2rem)", overflowY: "auto", background: C.bg, color: C.fg, padding: 20, borderRadius: 8, display: "grid", gap: 12 }}>
        <strong>بلاغ تغيّر سعر المزوّد — {reporting.name}</strong><p>أدخل المبلغ الذي يخصمه جهاز المزوّد. البلاغ لا يغيّر سعر البيع حتى يعتمد المدير السعر.</p>
        <label>حصة المزوّد على الجهاز<MoneyInput value={reportShare} onChange={setReportShare} style={field} /></label><label>ملاحظة (اختياري)<input value={reportNotes} onChange={(event) => setReportNotes(event.target.value)} style={{ ...field, width: "100%" }} /></label>
        <div style={{ display: "flex", gap: 8 }}><button style={button} onClick={() => setReporting(null)}>إلغاء</button><button style={primary} disabled={!digitalAccess.can("digitalCards.pricing.reportMismatch") || (reportMut.isPending)} onClick={() => {
          if (!moneyInput(reportShare).gt(0)) return notify.err("أدخل المبلغ الظاهر على الجهاز");
          reportMut.mutate({ branchId, offeringId: reporting.offeringId, reportedProviderShare: reportShare, notes: reportNotes.trim() || null });
        }}>{reportMut.isPending ? ACTION_LABELS.sending : "إرسال البلاغ"}</button></div>
      </div>
    </div>}
    <StudentDetailsDialog open={awaitingStudent != null} cardName={awaitingStudent?.name ?? ""} selectedCustomer={selectedCustomer} onCancel={() => setAwaitingStudent(null)} onConfirm={(student) => { if (awaitingStudent) add(awaitingStudent, student); setAwaitingStudent(null); }} />
  </div>;
}
