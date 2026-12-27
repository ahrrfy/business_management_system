/**
 * **حوارُ إلغاء أمر الشغل** — سببٌ صريح ومصيرُ خامةٍ صادق (ش٤، ١٩/٨).
 *
 * كان الإلغاء نافذةَ تأكيدٍ نصّية تَعِد بأنّ «المواد تُعاد للمخزون» — وتعيدها **كاملةً دائماً**
 * ولو أُتلف نصفُها فعلاً. فيدخل المخزونَ ورقٌ محروقٌ ما زال يُحسَب أصلاً بقيمته، ويظهر ربحٌ
 * لم يقع. والسببُ كان يذوب: لا عمود يحمله ولا تقرير يُظهره.
 *
 * فهنا سطرٌ لكلّ خامة: **راجع** و**تالف**، مجموعُهما = المستهلَك (يفرضه الخادم أيضاً)، وقيمةُ
 * الهدر تظهر **قبل** التأكيد — لا امتصاصَ خفيّ (§٥).
 *
 * م٢ ذيل (ق١٠): ردُّ المال عبر `<RefundRailPicker>` الموحَّد بدل رقائقَ ومنتقي درجٍ محلّيَّين —
 * المسارُ المباشر يستفتي `refundRails.preflight`، ومسارُ الاعتماد يمرّر تمهيدَ `controlPreflight`
 * للمنتقي نفسه (`RefundRailPickerView`) فيبقى السلوكُ واحداً.
 */
import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Loader2, PackageX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { D, fmtAr, formatQuantity } from "@/lib/money";
import { addQuantities, quantityNumber, subtractQuantities } from "@shared/quantity";
import { splitWorkOrderMaterialValue } from "@shared/workOrderMaterialCost";
import { trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import type { RefundPreflight } from "@shared/refundPreflight";
import { refundRailNeedsReference, type RefundRail } from "@shared/refundRail";
import { RefundRailPicker, RefundRailPickerView, type RefundRailPickerState } from "@/components/ui/RefundRailPicker";

export interface CancelMaterialRow {
  id: number;
  name: string;
  baseQuantity: number;
  unitCost: string | null;
  lineCost?: string | null;
}

/**
 * **غلافٌ يجلب التفاصيل بالمعرّف** — للشاشات التي تملك المعرّف وحده (لوحة الطلبات).
 *
 * كانت اللوحة تُلغي بـ`confirm()` نصّية: بلا سببٍ يُكتب (والعمود موجودٌ منذ 0237)، وبلا
 * قرارِ هدرٍ للخامة (فتعود محروقةً أصلاً صالحة)، وبلا درجِ ردٍّ — **ثلاثةُ حوائطَ في نافذةٍ
 * واحدة**. توحيدُها على الحوار نفسه يُغلقها معاً ويجعل سلوكَ الإلغاء واحداً في الشاشتين.
 */
export function CancelWorkOrderDialogById({
  workOrderId,
  onOpenChange,
  pending,
  onConfirm,
}: {
  /** `null` ⇒ مغلق. */
  workOrderId: number | null;
  onOpenChange: (v: boolean) => void;
  pending?: boolean;
  onConfirm: (d: CancelDecision) => void;
}) {
  const q = trpc.workOrders.get.useQuery(
    { workOrderId: workOrderId ?? 0 },
    { enabled: workOrderId != null },
  );
  const d = q.data;
  if (workOrderId == null) return null;
  /**
   * **نقرةٌ لا تُنتج شيئاً ليست خياراً.** كان الغلافُ يُرجع `null` ريثما تصل التفاصيل، فالضغط
   * على «إلغاء الأمر» في اللوحة يبدو بلا أثرٍ إطلاقاً على أوّل فتحٍ (قبل تخبئة الاستعلام) —
   * فيُعيد الموظّف الضغطَ ظانّاً أنّ الزرّ معطوب. نُظهر قشرةَ الحوار بحالتها الصادقة بدلاً منها.
   */
  if (!d) {
    return (
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <PackageX aria-hidden className="size-4" /> إلغاء طلب الخدمة
            </DialogTitle>
            <DialogDescription>
              {q.isError ? "تعذّر تحميل تفاصيل الطلب — أغلِق الحوار وأعد المحاولة." : ACTION_LABELS.loading}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => onOpenChange(false)}>إغلاق</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <CancelWorkOrderDialog
      open
      onOpenChange={onOpenChange}
      workOrderId={workOrderId}
      orderNumber={d.orderNumber}
      title={d.title}
      // نفسُ شرط شاشة التفاصيل: الخامة تُعرَض بعد البدء فقط — قبله لا استهلاك.
      materials={
        d.status === "IN_PROGRESS" || d.status === "READY"
          ? (d.materials ?? []).map((m) => ({
              id: Number(m.id),
              name: [m.productName, m.variantName].filter(Boolean).join(" — ") || m.sku || `#${m.variantId}`,
              baseQuantity: Number(m.baseQuantity),
              unitCost: m.unitCost ?? null,
              lineCost: m.lineCost ?? null,
            }))
          : []
      }
      pending={pending}
      onConfirm={onConfirm}
    />
  );
}

export interface CancelDecision {
  reason: string;
  materials: Array<{ workOrderMaterialId: number; returnBase: number; wasteBase: number }> | undefined;
  /** إقرار الموظف بأن جميع الخامات المستهلَكة عادت صالحة فعلياً. */
  confirmAllMaterialsReturnedUsable: boolean | undefined;
  /** درجُ الاسترداد النقديّ — يُرسَل فقط حين يخرج نقدٌ فعلاً من **درج**. */
  refundShiftId: number | undefined;
  /** رافدُ الردّ — `undefined` ⇒ لا نقدَ يخرج (فلا رافد). */
  refundRail: RefundRail | undefined;
  /** مرجعُ التنفيذ الخارجيّ — لرافد البطاقة وحده. */
  refundReference: string | undefined;
}

/** أسبابٌ جاهزة — نقرةٌ بدل كتابة، والحقلُ الحرّ يبقى لما لا يُحصى. */
const REASONS = [
  "لم يحضر العميل لاستلام الطلب",
  "العميل ألغى الطلب",
  "خطأ في إدخال الطلب",
  "تعذّر التنفيذ فنّياً",
  "الخامة غير متوفّرة",
];

export default function CancelWorkOrderDialog({
  open,
  onOpenChange,
  workOrderId,
  orderNumber,
  title,
  /** أسطر الخامة المستهلَكة — فارغةٌ إن لم يبدأ التنفيذ (فلا جدولَ ولا هدر). */
  materials,
  requiresApproval = false,
  refundPreflight,
  refundPreflightPending = false,
  refundPreflightError = false,
  onRetryRefundPreflight,
  pending,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  workOrderId: number;
  orderNumber: string;
  title: string;
  materials: CancelMaterialRow[];
  requiresApproval?: boolean;
  /**
   * مسارُ الموافقة يملك تمهيداً من `controlPreflight` المتاح للكاشير. غيابُ الخاصية فقط
   * يعني أنّ الإلغاء مباشر، وعندها يستفتي المنتقي الموحَّد `refundRails.preflight` بنفسه.
   */
  refundPreflight?: RefundPreflight | null;
  refundPreflightPending?: boolean;
  refundPreflightError?: boolean;
  onRetryRefundPreflight?: () => void;
  pending?: boolean;
  onConfirm: (d: CancelDecision) => void;
}) {
  const [reason, setReason] = useState("");
  const [wasteDrafts, setWasteDrafts] = useState<Record<number, string>>({});
  const [allReturnedConfirmed, setAllReturnedConfirmed] = useState(false);
  /** حالةُ المنتقي الموحَّد — الاختيارُ وسببُ الحجب والتحميل، كلُّها من الخادم لا من تخمين. */
  const [rail, setRail] = useState<RefundRailPickerState | null>(null);

  // فتحٌ جديد ⇒ حالةٌ نظيفة: سببٌ قديم أو قرارُ هدرٍ من محاولةٍ سابقة يُنتجان تأكيداً يكذب.
  // (المنتقي يُعاد تركيبُه مع الحوار فتُصفَّر الرافدُ والدرجُ والمرجعُ معه — Codex: مرجعُ بطاقةٍ
  //  بقي من محاولةٍ أُغلقت بلا تأكيد كان يُرسَل مع محاولةٍ جديدة ⇒ إثباتٌ ماليٌّ كاذب.)
  useEffect(() => {
    if (!open) return;
    setReason("");
    setWasteDrafts({});
    setAllReturnedConfirmed(false);
    setRail(null);
  }, [open]);

  const needsCashDrawer = rail?.needsCash === true;
  const preflightPending = rail == null ? true : rail.loading;
  const preflightFailed = rail?.error != null;
  const railBlockReason = !needsCashDrawer ? null : rail?.blockReason ?? null;
  const effectiveRail: RefundRail | undefined = needsCashDrawer ? rail?.selection?.rail : undefined;
  /**
   * الدرجُ المُرسَل — **لرافد الدرج وحده**. الخزينةُ والبطاقةُ لا وردية لهما، وإرسالُ درجٍ معهما
   * يخلط مصدرَ المال في البصمة والتدقيق. (المنتقي لا يضع `refundShiftId` إلّا للدرج.)
   */
  const refundShiftId = needsCashDrawer ? rail?.selection?.refundShiftId : undefined;
  const refundReference = needsCashDrawer && effectiveRail && refundRailNeedsReference(effectiveRail)
    ? rail?.selection?.cardReference
    : undefined;

  const hasMaterials = materials.length > 0;
  const { waste, wasteIssue } = useMemo(() => {
    const values: Record<number, number> = {};
    let issue: string | null = null;
    for (const material of materials) {
      try {
        const amount = quantityNumber(wasteDrafts[material.id] ?? "0");
        if (amount < 0 || amount > material.baseQuantity) {
          issue ??= "كمية التالف يجب أن تكون بين صفر والكمية المستهلكة.";
        } else values[material.id] = amount;
      } catch {
        issue ??= "أدخل كمية تالف صحيحة بأربع منازل عشرية أو أقل ضمن الحد المسموح، دون تقريب.";
      }
    }
    return { waste: values, wasteIssue: issue };
  }, [materials, wasteDrafts]);
  const anyWaste = materials.some((m) => (waste[m.id] ?? 0) > 0);
  /**
   * **الكلفة محجوبةٌ عن بعض الأدوار** (`redactPosCost` — الكاشير يرى الكمّيات لا الأسعار)
   * فتصل `unitCost = null`. و`Number(null ?? 0)` كان يُنتج **صفراً يُعرَض رقماً حقيقياً**:
   * «يُسجَّل هدرٌ بقيمة ٠» على أربع قطعٍ تالفة — كذبةٌ تُطمئن الموظّف إلى أنّ إتلافه بلا ثمن.
   * فحين تُحجَب كلفةُ **أيّ** سطرٍ مُهدَر لا نَدّعي قيمةً إطلاقاً: نُظهر الكمّية ونقول إنّ
   * القيمة غير مرئيّة لهذا الدور. والخادم يحسبها من كلفته الحقيقيّة في كلّ الأحوال.
   */
  const wastedLines = materials.filter((m) => (waste[m.id] ?? 0) > 0);
  const { wastedValues, costIssue } = useMemo(() => {
    const values = new Map<number, string>();
    let issue: string | null = null;
    for (const material of materials) {
      if (material.unitCost == null && material.lineCost == null) continue; // Costs redacted for this role.
      try {
        const returnedBase = subtractQuantities(material.baseQuantity, waste[material.id] ?? 0);
        values.set(material.id, splitWorkOrderMaterialValue(material, returnedBase).remainingValue.toFixed(2));
      } catch { issue = "تعذّر تحديد كلفة الخامة من اللقطة المحفوظة؛ راجع بيانات أمر الشغل قبل الإلغاء."; }
    }
    return { wastedValues: values, costIssue: issue };
  }, [materials, waste]);
  const materialDecisionReady = !wasteIssue && !costIssue && (!hasMaterials || anyWaste || allReturnedConfirmed);
  const costVisible = wastedLines.length > 0 && wastedLines.every((material) => wastedValues.has(material.id));
  const wastedValue = wastedLines.reduce((sum, material) => sum.plus(D(wastedValues.get(material.id) ?? "0")), D(0));
  const wastedPieces = addQuantities(...wastedLines.map((m) => waste[m.id] ?? 0));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <PackageX aria-hidden className="size-4" /> إلغاء طلب الخدمة
          </DialogTitle>
          <DialogDescription>
            «{title}» — <span dir="ltr" className="font-mono">{orderNumber}</span>
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div>
            <Label className="text-xs font-bold">سبب الإلغاء</Label>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {REASONS.map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => setReason(r)}
                  className={`rounded-full border px-2.5 py-1 text-xs font-bold transition-colors ${
                    reason === r ? "border-transparent bg-primary text-primary-foreground" : "hover:bg-muted"
                  }`}
                >
                  {r}
                </button>
              ))}
            </div>
            <Input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              aria-label="سبب إلغاء طلب العمل"
              placeholder="أو اكتب السبب…"
              className="mt-2"
              maxLength={500}
            />
          </div>

          {hasMaterials ? (
            <div>
              <Label className="text-xs font-bold">مصير الخامة المستهلَكة</Label>
              <p className="mt-1 text-2xs text-muted-foreground">
                سجّل التالف فعلاً. إن لم يوجد هدر، أكّد صراحةً أن جميع الكميات عادت صالحة قبل الإلغاء.
              </p>
              <div className="mt-2 overflow-x-auto rounded-md border">
                <table className="w-full text-2xs">
                  <thead className="bg-muted/60 text-muted-foreground">
                    <tr>
                      <th className="p-2 text-start font-bold">الخامة</th>
                      <th className="p-2 text-center font-bold">مستهلَك</th>
                      <th className="p-2 text-center font-bold">تالف</th>
                      <th className="p-2 text-center font-bold">يعود للمخزون</th>
                      <th className="p-2 text-end font-bold">قيمة الهدر</th>
                    </tr>
                  </thead>
                  <tbody>
                    {materials.map((m) => {
                      const w = waste[m.id] ?? 0;
                      return (
                        <tr key={m.id} className="border-t">
                          <td className="p-2">{m.name}</td>
                          <td className="p-2 text-center tabular-nums">{formatQuantity(m.baseQuantity)}</td>
                          <td className="p-2 text-center">
                            <Input
                              inputMode="decimal"
                              aria-label={`كمية التالف من ${m.name}`}
                              value={wasteDrafts[m.id] ?? "0"}
                              onChange={(e) => setWasteDrafts((prev) => ({ ...prev, [m.id]: e.target.value }))}
                              disabled={pending}
                              className="mx-auto h-7 w-20 text-center"
                            />
                          </td>
                          <td className="p-2 text-center font-bold tabular-nums">{wasteIssue ? "—" : formatQuantity(subtractQuantities(m.baseQuantity, w))}</td>
                          <td className="p-2 text-end tabular-nums" dir="ltr">
                            {w > 0 ? fmtAr(wastedValues.get(m.id)) : "—"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {wasteIssue && <p role="alert" className="mt-2 text-xs text-destructive">{wasteIssue}</p>}
              {costIssue && <p role="alert" className="mt-2 text-xs text-destructive">{costIssue}</p>}
              {anyWaste && (
                <p className="mt-2 flex items-center gap-1.5 rounded-md bg-[var(--sem-warn-bg)] p-2 text-2xs font-bold text-[var(--sem-warn)]">
                  <AlertTriangle aria-hidden className="size-3.5 shrink-0" />
                  {costVisible ? (
                    <span>
                      يُسجَّل هدرٌ بقيمة <span dir="ltr" className="tabular-nums">{fmtAr(String(wastedValue))}</span> خسارةً على المكتبة — ولا يعود للمخزون.
                    </span>
                  ) : (
                    <span>
                      يُسجَّل إتلافُ <span dir="ltr" className="tabular-nums">{wastedPieces}</span> وحدة خسارةً على المكتبة — ولا تعود للمخزون.
                      قيمتُها لا تظهر لدورك، ويحسبها النظام بكلفة الشراء المختومة.
                    </span>
                  )}
                </p>
              )}
              {!anyWaste && (
                <label className="mt-2 flex cursor-pointer items-start gap-2 rounded-md border bg-muted/20 p-2 text-xs font-bold">
                  <Checkbox
                    checked={allReturnedConfirmed}
                    onCheckedChange={(checked) => setAllReturnedConfirmed(checked === true)}
                    aria-label="تأكيد رجوع جميع الخامات صالحة"
                  />
                  <span>
                    تحققتُ فعلياً: جميع الخامات المستهلَكة أعلاه عادت صالحة ويمكن إعادتها إلى المخزون المتاح.
                  </span>
                </label>
              )}
            </div>
          ) : (
            <p className="rounded-md bg-muted/50 p-2 text-2xs text-muted-foreground">
              لم يبدأ التنفيذ — لا خامة مستهلَكة، ولا أثر على المخزون.
            </p>
          )}

          {preflightFailed ? (
            <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
              <p>تعذّر التحقق من وردية ردّ المبلغ؛ أُوقف الإلغاء حتى نجاح التحقق.</p>
            </div>
          ) : null}

          <p className="text-2xs text-muted-foreground">
            {requiresApproval
              ? "الإرسال هنا ينشئ طلباً معلّقاً بلا أثر مالي أو مخزني؛ مدير مستقل يراجعه ويعتمده أو يرفضه."
              : "العربون المقبوض (إن وُجد) يُردّ بطريقة قبضه، وأمانة أجرة التوصيل تُردّ كذلك."}
          </p>

          {/*
            درجُ الردّ — الحقلُ الذي كانت رسالةُ الخادم تطلبه ولا وجودَ له، فيصير أمرٌ بعربونٍ
            نقديّ غيرَ قابلٍ للإلغاء كلّما فُتحت ورديتان. ويظهر خصوصاً في الإلغاء **بعد أيّام**:
            وردية القبض مُغلقةٌ يقيناً، فالنقد يخرج من درج اليوم. ثلاثةُ روافد لأنّ الدرجَ وحده
            بابٌ مسدودٌ واقعيّ: بلاغُ المالك (١/٩) كان عربوناً ٧٠٬٠٠٠ وأوسعُ درجٍ مفتوح ٥٦٬٠٠٠.
            المنتقي الموحَّد يعرضها كما يفرضها الخادم — والبطاقةُ تُعلَن غيرَ متاحةٍ بسببها حين
            يوجد جزءٌ نقديٌّ لا يقبلها (Codex P2 على #930).
          */}
          {open ? (
            refundPreflight === undefined ? (
              <RefundRailPicker
                context={{ sourceDocType: "WORKORDER_CANCEL", sourceDocId: workOrderId }}
                mode="embedded"
                onStateChange={setRail}
                drawerLabel="درج ردّ النقد"
                drawerHint="وردية قبض العربون قد تكون أُغلقت — النقد يخرج من درجٍ مفتوحٍ الآن."
                submitting={pending}
              />
            ) : (
              <RefundRailPickerView
                context={{ sourceDocType: "WORKORDER_CANCEL", sourceDocId: workOrderId }}
                preflight={refundPreflight}
                loading={refundPreflightPending}
                error={refundPreflightError ? "تعذّر التحقق من وردية ردّ المبلغ" : null}
                onRetry={onRetryRefundPreflight}
                mode="embedded"
                onStateChange={setRail}
                drawerLabel="درج ردّ النقد"
                drawerHint="وردية قبض العربون قد تكون أُغلقت — النقد يخرج من درجٍ مفتوحٍ الآن."
                submitting={pending}
              />
            )
          ) : null}
        </div>

        <DialogFooter>
          <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center sm:justify-end">
            {/* سببُ التعطيل مقروءٌ دائماً — زرٌّ معطَّلٌ بلا سبب هو نصفُ البابِ المسدود. */}
            {(preflightPending || preflightFailed || railBlockReason || reason.trim().length < 3 || !materialDecisionReady) && (
              <span className="text-2xs font-bold text-[var(--sem-warn)] sm:me-auto">
                {preflightPending
                  ? "جارٍ التحقق من النقد والورديات المفتوحة…"
                  : preflightFailed
                    ? "تعذّر التحقق من وردية ردّ المبلغ."
                    : reason.trim().length < 3
                      ? "اكتب سبب الإلغاء (٣ أحرف على الأقل)."
                      : !materialDecisionReady
                        ? "أكّد رجوع جميع الخامات صالحة، أو سجّل الهدر الفعلي."
                      : railBlockReason}
              </span>
            )}
            <div className="flex items-center justify-end gap-2">
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={pending}>تراجع</Button>
              <Button
                variant="destructive"
                disabled={pending || preflightPending || preflightFailed || reason.trim().length < 3 || railBlockReason != null || !materialDecisionReady}
                onClick={() =>
                  onConfirm({
                    reason: reason.trim(),
                    materials: anyWaste
                      ? materials.map((m) => ({
                          workOrderMaterialId: m.id,
                          wasteBase: waste[m.id] ?? 0,
                          returnBase: subtractQuantities(m.baseQuantity, waste[m.id] ?? 0),
                        }))
                      : undefined,
                    confirmAllMaterialsReturnedUsable: hasMaterials && !anyWaste && allReturnedConfirmed
                      ? true
                      : undefined,
                    // الدرجُ يُرسَل لرافد الدرج وحده — الخزينةُ والبطاقةُ لا وردية لهما.
                    refundShiftId: refundShiftId ?? undefined,
                    refundRail: effectiveRail,
                    refundReference: refundReference?.trim() || undefined,
                  })
                }
              >
                {pending
                  ? (<><Loader2 aria-hidden className="size-3.5 me-1 animate-spin" /> جارٍ…</>)
                  : requiresApproval ? "إرسال طلب الإلغاء" : "أكّد الإلغاء"}
              </Button>
            </div>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
