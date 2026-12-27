// شاشة التحويل بين الفروع — تبويبان: إنشاء سند (بتجربة جدول الفاتورة المتقدمة) وسجلّ السندات.
//
// سلة الأصناف (طلب المالك ١٤/٧): TransferCart تعيد استخدام ProductSearchBar وBulkPicker من طقم
// الفاتورة ⇒ بحث حيّ بالأسهم/Enter + ماسح باركود + «إضافة متعددة» بتحديد جماعي + سطر لكل
// **وحدة** (قطعة/درزن/كرتون) بكميّة ± ومعادلها بالأساس. الأسعار/الخصومات مستبعَدة (لا معنى
// لها في نقل مخزني بلا قيد).
//
// التجميع قبل الإرسال: الخادم يقبل سطراً واحداً لكل متغيّر بالوحدة الأساس ⇒ نجمع أسطر الوحدات
// المختلفة لنفس المتغيّر (درزن ١٢ + قطعة ٣ = ١٥ أساس) في بندٍ واحد.
import { EmbeddedPageHeaderProvider, PageHeader } from "@/components/PageHeader";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { TransferCart, computeLineStates, type TransferCartLine } from "@/components/transfer/TransferCart";
import { InferredBranchField, InferredField } from "@/components/form/InferredField";
import { useSessionContext } from "@/hooks/useSessionContext";
import { confirm } from "@/lib/confirm";
import { fmtInt, formatQuantity } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import { ArrowRightLeft, Inbox, PackagePlus, UserRound } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { addQuantities, isQuantity, multiplyQuantities } from "@shared/quantity";
import { variantDisplayName } from "@shared/variantDisplay";
import { useSearch } from "wouter";
import TransfersLog from "@/pages/TransfersLog";
import { selectClsFull } from "@/lib/ui/formStyles";


const REASONS = [
  { value: "REBALANCE", label: "إعادة توزيع المخزون" },
  { value: "STOCKOUT", label: "نفاد في الفرع المستلم" },
  { value: "BRANCH_REQ", label: "طلب من الفرع" },
  { value: "SEASONAL", label: "تجهيز موسمي" },
  { value: "RETURN_HQ", label: "إرجاع للمخزن الرئيسي" },
  { value: "OTHER", label: "أخرى" },
] as const;

function genTrf(): string {
  const d = new Date();
  const y = String(d.getFullYear()).slice(-2);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  return `TRF-${y}${m}-${String(Math.floor(Math.random() * 9000) + 1000)}`;
}

/** يجمع أسطر السلة (وحدات مختلفة) في بندٍ واحد لكل متغيّر بالوحدة الأساس. */
export function aggregateByVariant(lines: TransferCartLine[]): Array<{ variantId: number; baseQuantity: number; name: string; stockBase: number; availableBase: number }> {
  const byVariant = new Map<number, { variantId: number; baseQuantity: number; name: string; stockBase: number; availableBase: number }>();
  for (const l of lines) {
    const factor = Number(l.conversionFactor) || 1;
    let base = Number.NaN;
    try { if (isQuantity(l.qty) && l.qty > 0) base = multiplyQuantities(l.qty, factor); } catch { /* Invalid drafts are shown by computeLineStates. */ }
    const availableBase = Number(l.availableBase ?? l.stockBase) || 0;
    const cur = byVariant.get(l.variantId);
    if (cur) {
      try { cur.baseQuantity = addQuantities(cur.baseQuantity, base); } catch { cur.baseQuantity = Number.NaN; }
      cur.availableBase = Math.min(cur.availableBase, availableBase);
    } else {
      byVariant.set(l.variantId, { variantId: l.variantId, baseQuantity: base, name: l.name, stockBase: Number(l.stockBase) || 0, availableBase });
    }
  }
  return Array.from(byVariant.values());
}

export default function Transfers() {
  const me = trpc.auth.me.useQuery();
  const utils = trpc.useUtils();
  const branches = trpc.branches.list.useQuery();
  const search = useSearch();
  const { initialFocusId, prefillVariantId, prefillFromBranchId } = useMemo(() => {
    const params = new URLSearchParams(search);
    const parsePosInt = (raw: string | null) => {
      const n = raw ? Number(raw) : NaN;
      return Number.isInteger(n) && n > 0 ? n : null;
    };
    return {
      initialFocusId: parsePosInt(params.get("focus")),
      prefillVariantId: parsePosInt(params.get("variantId")),
      prefillFromBranchId: parsePosInt(params.get("fromBranchId")),
    };
  }, [search]);
  const [tab, setTab] = useState<"new" | "log">(() =>
    initialFocusId != null ? "log" : "new",
  );
  const pending = trpc.inventory.transfersPendingIncoming.useQuery(undefined, { refetchInterval: 60_000 });

  // المصدرُ استنتاجٌ خادميّ عبر `<InferredBranchField>` (م٤ ق١) — تبدأ `null` عمداً: كان يسقط
  // على «فرع المستخدم أو الأوّل في القائمة» صامتاً، والأدمن/المالك يتجاوزه بقصدٍ من قائمةٍ خادميّة.
  const [fromBranchId, setFromBranchId] = useState<number | null>(null);
  const [toBranchId, setToBranchId] = useState<number | "">("");
  const session = useSessionContext();
  const canCrossBranches = session.context?.canCrossBranches === true;
  const [reason, setReason] = useState<string>("REBALANCE");
  const [notes, setNotes] = useState("");
  const [cart, setCart] = useState<TransferCartLine[]>([]);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [trf, setTrf] = useState(() => genTrf());
  // IDEMPOTENCY (تدقيق ٢/٧): مفتاح ثابت للسند الحالي (يُجدَّد بعد النجاح) ⇒ النقر المزدوج/إعادة
  // الشبكة يُعاد كـreplay على الخادم بدل نقل المخزون بين الفروع مرّتين.
  const [reqId, setReqId] = useState(() => crypto.randomUUID());

  // المصدرُ لا يُفترَض (لا «فرع المستخدم أو الأوّل في القائمة»)؛ الوجهةُ وحدها تُقترَح: أوّلُ فرعٍ
  // مختلفٍ عنه — قرارٌ للمستخدم لا للجلسة، ومع فرعَين يكون محسوماً.
  const effectiveFrom: number | null = fromBranchId;
  const effectiveTo =
    toBranchId ||
    (effectiveFrom != null && branches.data?.find((b) => Number(b.id) !== effectiveFrom)
      ? Number(branches.data.find((b) => Number(b.id) !== effectiveFrom)!.id)
      : 0);

  const appliedBranchKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (prefillFromBranchId == null) return;
    const key = String(prefillFromBranchId);
    if (appliedBranchKeyRef.current === key) return;
    if (canCrossBranches || Number(me.data?.branchId) === prefillFromBranchId) {
      appliedBranchKeyRef.current = key;
      setFromBranchId(prefillFromBranchId);
    }
  }, [prefillFromBranchId, canCrossBranches, me.data?.branchId]);

  const appliedVariantKeyRef = useRef<string | null>(null);
  const prefillCatalogQ = trpc.catalog.warehouseList.useQuery(
    {
      branchId: effectiveFrom ?? -1,
      tier: "RETAIL",
      variantId: prefillVariantId ?? undefined,
      limit: 50,
      includeBundles: true,
    },
    { enabled: tab === "new" && prefillVariantId != null && effectiveFrom != null },
  );
  useEffect(() => {
    if (prefillVariantId == null || effectiveFrom == null || !prefillCatalogQ.data) return;
    const key = `${effectiveFrom}:${prefillVariantId}`;
    if (appliedVariantKeyRef.current === key) return;
    const candidates = prefillCatalogQ.data.filter((r) => Number(r.variantId) === prefillVariantId);
    const picked =
      candidates.find((r) => r.isBaseUnit || Number(r.conversionFactor) === 1) ?? candidates[0];
    appliedVariantKeyRef.current = key;
    if (!picked) return;
    setCart((prev) => {
      if (prev.some((l) => l.variantId === prefillVariantId)) return prev;
      return [
        ...prev,
        {
          productId: picked.productId,
          variantId: picked.variantId,
          productUnitId: picked.productUnitId,
          name: variantDisplayName(picked),
          sku: picked.sku,
          barcode: picked.barcode ?? null,
          unit: picked.unitName,
          qty: 1,
          conversionFactor: picked.conversionFactor,
          stockBase: Number(picked.stockBase ?? 0),
          availableBase: Number(picked.availableBase ?? picked.stockBase ?? 0),
          isBundle: picked.isBundle === true,
        },
      ];
    });
  }, [prefillVariantId, effectiveFrom, prefillCatalogQ.data]);

  // F2 يركّز حقل بحث السلة (اختصار الكاشير — ProductSearchBar يعرض الشارة ويترك التركيز للأب).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "F2" || tab !== "new") return;
      e.preventDefault();
      document.querySelector<HTMLInputElement>('input[aria-label="بحث المنتجات"]')?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tab]);

  // تبديل فرع المصدر يُفرغ السلة (الأرصدة والمتاح بعد الحجوزات يختلفان بين الفروع ⇒ اللقطة المخزَّنة تصير كاذبة).
  function changeFrom(v: number | null) { setFromBranchId(v); setCart([]); }
  // العكسُ يجعل المصدرَ فرعاً غيرَ المستنتَج ⇒ يظهر في `<InferredBranchField>` منتقًى صريحاً (لا
  // يُغطّيه عرضُ الفرع المستنتَج)، ويُتاح لعابر الفروع وحده — غيرُه لا يُرسِل مصدراً غيرَ فرعه.
  function swap() {
    if (effectiveFrom == null || !effectiveTo) return;
    const f = effectiveFrom, t = Number(effectiveTo);
    setFromBranchId(t); setToBranchId(f); setCart([]);
  }

  const transfer = trpc.inventory.transferBatch.useMutation({
    onSuccess: async (res) => {
      setDone(`أُرسل السند ${res.transferNumber} (${res.lines} منتج) من ${fromName} إلى ${toName} — بالطريق حتى يستلمه الفرع الوجهة بالمطابقة.`);
      setError("");
      setCart([]); setNotes(""); setTrf(genTrf()); setReqId(crypto.randomUUID());
      await Promise.all([
        utils.catalog.forPurchase.invalidate(),
        utils.catalog.posList.invalidate(),
        utils.inventory.movements.invalidate(),
        utils.inventory.movementsRich?.invalidate?.(),
        utils.inventory.transfersList.invalidate(),
        utils.inventory.transfersPendingIncoming.invalidate(),
      ]);
    },
    onError: (e) => { setError(e.message); setDone(""); },
  });

  const fromName = branches.data?.find((b) => Number(b.id) === Number(effectiveFrom))?.name ?? "—";
  const toName = branches.data?.find((b) => Number(b.id) === Number(effectiveTo))?.name ?? "—";

  const aggregated = useMemo(() => aggregateByVariant(cart), [cart]);
  const lineStates = useMemo(() => computeLineStates(cart), [cart]);
  let totalBase = 0;
  let quantityOverflow = false;
  try { totalBase = aggregated.reduce((a, x) => addQuantities(a, x.baseQuantity), 0); } catch { quantityOverflow = true; }

  /** أول خطأ يمنع الإرسال (الرسالة تسمّي الصنف) — بالتجميع لا بالسطر (الرصيد مشترك بين الوحدات). */
  const blocking = useMemo(() => {
    const frac = cart.findIndex((_, i) => lineStates[i]?.fractional);
    if (frac >= 0) return `المنتج «${cart[frac].name}»: أدخل كمية موجبة بأربع منازل عشرية أو أقل ومعامل وحدة صحيح؛ البكج يُنقل كاملاً.`;
    if (quantityOverflow) return "إجمالي كمية سند التحويل يتجاوز الحد المسموح؛ قلّل الكمية أو قسّم السند.";
    const over = aggregated.find((x) => x.baseQuantity > x.availableBase);
    if (over) return `المنتج «${over.name}»: الكمية المطلوبة ${formatQuantity(over.baseQuantity)} تتجاوز المتاح في ${fromName} (${formatQuantity(over.availableBase)}).`;
    return "";
  }, [cart, lineStates, aggregated, fromName, quantityOverflow]);

  const valid = cart.length > 0 && !blocking && !!effectiveFrom && !!effectiveTo && effectiveFrom !== effectiveTo;

  async function submit() {
    setError(""); setDone("");
    if (!effectiveFrom || !effectiveTo) return setError("اختر فرعَي المصدر والوجهة.");
    if (effectiveFrom === effectiveTo) return setError("لا يمكن التحويل لنفس الفرع.");
    if (cart.length === 0) return setError("أضِف منتجاً واحداً على الأقل للسند.");
    if (blocking) return setError(blocking);
    if (
      !(await confirm({
        variant: "danger",
        title: `سند تحويل ${trf}: من ${fromName} إلى ${toName}`,
        description: `إرسال السند (${fmtInt(aggregated.length)} منتج، ${formatQuantity(totalBase)} وحدة تشغيلية) يخصم السلع أو مكوّنات البكج من رصيد ${fromName} فوراً ويضعها «بالطريق» حتى يستلمها ${toName} بالمطابقة. متابعة؟`,
        confirmText: "إرسال السند",
      }))
    )
      return;
    transfer.mutate({
      fromBranchId: Number(effectiveFrom),
      toBranchId: Number(effectiveTo),
      reason: reason as (typeof REASONS)[number]["value"],
      notes: notes.trim() || undefined,
      clientRequestId: reqId,
      items: aggregated.map((x) => ({ variantId: x.variantId, baseQuantity: x.baseQuantity })),
    });
  }

  const branchOption = (b: { id: number | string; name: string; code?: string | null }) => (
    <option key={b.id} value={b.id}>{b.name}{b.code ? ` (${b.code})` : ""}</option>
  );

  return (
    <div className="space-y-2">
      <PageHeader
        title="تحويل بين الفروع"
        description="إرسال البضاعة «بالطريق» واستلامها في الفرع الوجهة بمطابقة فعلية."
      />

      {/* تبويبا الشاشة: إنشاء سند | سجلّ السندات (مع شارة الوارد بالطريق) */}
      <div
        role="tablist"
        aria-label="أقسام التحويلات بين الفروع"
        className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "new"}
          onClick={() => setTab("new")}
          className={`inline-flex min-h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 py-1.5 text-xs font-medium transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] ${
            tab === "new"
              ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] font-semibold text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
              : "border-transparent text-muted-foreground hover:text-foreground"
          }`}
        >
          <PackagePlus aria-hidden className="size-3.5" /> إنشاء تحويل
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "log"}
          onClick={() => setTab("log")}
          className={`inline-flex min-h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 py-1.5 text-xs font-medium transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] ${
            tab === "log"
              ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] font-semibold text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
              : "border-transparent text-muted-foreground hover:text-foreground"
          }`}
        >
          <Inbox aria-hidden className="size-3.5" /> سجلّ التحويلات
          {(pending.data ?? 0) > 0 && (
            <span className="rounded-full bg-[var(--sem-warn-bg)] text-[var(--sem-warn)] text-2xs px-1.5 py-0.5 tabular-nums">
              {fmtInt(pending.data ?? 0)} بانتظار الاستلام
            </span>
          )}
        </button>
      </div>

      {tab === "log" && (
        <EmbeddedPageHeaderProvider>
          <TransfersLog initialFocusId={initialFocusId} />
        </EmbeddedPageHeaderProvider>
      )}

      {tab === "new" && (
      <>
      {/* الفروع: من → إلى + عكس */}
      <Card className="gap-1.5 py-2.5">
        <CardHeader className="px-3.5 pb-0"><CardTitle className="text-xs font-bold text-muted-foreground">الفروع</CardTitle></CardHeader>
        <CardContent className="px-3.5">
          <div className="grid grid-cols-1 md:grid-cols-[1fr_auto_1fr] gap-2 items-end">
            {/* المصدرُ استنتاجٌ خادميّ (م٤ ق١): «فرعك المسند» للمخزن قراءةً (الخادم يُلزمه به)،
                وزرُّ «تغيير» للأدمن/المالك — ولا «الفرع الأوّل في القائمة» صامتاً. */}
            <InferredBranchField
              id="transfer-from-branch"
              label="من فرع *"
              value={fromBranchId}
              onChange={changeFrom}
              disabled={transfer.isPending}
            />
            <div className="flex justify-center pb-0.5">
              {canCrossBranches && (
                <Button type="button" variant="outline" size="icon" aria-label="عكس الاتجاه" title="عكس الاتجاه" onClick={swap} className="size-8 rounded-full">
                  <ArrowRightLeft aria-hidden className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
            <div className="space-y-1">
              <Label htmlFor="transfer-to-branch">إلى فرع *</Label>
              <AppSelect id="transfer-to-branch" aria-label="إلى فرع" className="h-8" value={String(effectiveTo || "")} onValueChange={(next) => setToBranchId(next ? Number(next) : "")}>
                <option value="">— اختر —</option>
                {(branches.data ?? []).filter((b) => Number(b.id) !== Number(effectiveFrom)).map(branchOption)}
              </AppSelect>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* رأس السند: رقم/سبب/مسؤول/ملاحظات */}
      <Card className="gap-1.5 py-2.5">
        <CardHeader className="px-3.5 pb-0">
          <CardTitle className="text-xs font-bold flex items-center justify-between">
            <span>سند تحويل مخزني</span>
            <span className="text-xs font-mono text-muted-foreground" dir="ltr">{trf}</span>
          </CardTitle>
        </CardHeader>
        <CardContent className="px-3.5 grid grid-cols-1 md:grid-cols-3 gap-2.5">
          <div className="space-y-1">
            <Label htmlFor="trf-reason">سبب التحويل</Label>
            <AppSelect id="trf-reason" className="h-8" value={reason} onValueChange={(next) => setReason(next)}>
              {REASONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
            </AppSelect>
          </div>
          {/* الفاعلُ يعرفه الخادم من الجلسة — يُعرَض لا يُدخَل (كان `readOnly` يوهم بحقل إدخال). */}
          <InferredField
            id="trf-owner"
            label="المسؤول عن التحويل"
            value={me.data?.name ?? "—"}
            sourceLabel="حسابك المسجل"
            icon={<UserRound aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
          />
          <div className="space-y-1">
            <Label htmlFor="trf-notes">ملاحظات</Label>
            <Input id="trf-notes" className="h-8" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="اختياري" />
          </div>
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_300px] gap-3 items-start">
        {/* سلة الأصناف — جدول الفاتورة المتقدمة (بحث حيّ + ماسح + إضافة متعددة) */}
        {effectiveFrom != null ? (
          <TransferCart
            lines={cart}
            setLines={setCart}
            branchId={effectiveFrom}
            bulkOpen={bulkOpen}
            setBulkOpen={setBulkOpen}
            onNotify={(msg, kind) => (kind === "error" ? notify.err(msg) : notify.ok(msg))}
          />
        ) : (
          // لا سلّةَ بلا مصدر: البحثُ والأرصدة تُقرأ بفرعٍ محدَّد، ولا فرعَ يُخترَع.
          <Card>
            <CardContent className="p-4 text-center text-sm text-muted-foreground">
              يُحدَّد فرعُ المصدر أوّلاً — تُفتَح سلّةُ الأصناف بعده.
            </CardContent>
          </Card>
        )}

        {/* ملخّص التحويل (لاصق) */}
        <Card className="lg:sticky lg:top-3">
          <CardHeader className="pb-2"><CardTitle className="text-sm font-bold">ملخّص التحويل</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-xs">
            <div className="flex justify-between"><span className="text-muted-foreground">من</span><span className="font-medium">{fromName}</span></div>
            <div className="flex justify-between"><span className="text-muted-foreground">إلى</span><span className="font-medium">{toName}</span></div>
            <div className="flex justify-between"><span className="text-muted-foreground">أسطر السلة</span><span className="font-semibold tabular-nums" dir="ltr">{fmtInt(cart.length)}</span></div>
            <div className="flex justify-between"><span className="text-muted-foreground">أصناف السند</span><span className="font-semibold tabular-nums" dir="ltr">{fmtInt(aggregated.length)}</span></div>
            <div className="flex justify-between"><span className="text-muted-foreground">إجمالي وحدات السند</span><span className="font-semibold tabular-nums" dir="ltr">{formatQuantity(totalBase)}</span></div>
            {cart.length > aggregated.length && (
              <p className="text-2xs text-muted-foreground">وحدات متعددة لنفس المنتج تُدمَج في بندٍ واحد بالوحدة الأساس.</p>
            )}
            {blocking && <p className="text-xs text-destructive" role="alert">{blocking}</p>}
            {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
            {done && <p className="text-xs text-money-positive">{done}</p>}
            <Button size="sm" className="w-full" onClick={submit} disabled={transfer.isPending || !valid}>
              {transfer.isPending ? ACTION_LABELS.sending : "إرسال السند (بالطريق)"}
            </Button>
            <Button size="sm" variant="ghost" className="w-full" onClick={() => { setCart([]); setNotes(""); setError(""); setDone(""); }}>تفريغ السند</Button>
          </CardContent>
        </Card>
      </div>
      </>
      )}
    </div>
  );
}
