/**
 * «العميل بالهاتف» — القسمان اللذان كانا مضمَّنين في شاشة الاستقبال (رقم الهاتف + هوية العميل)
 * مكوّناً قابلاً لإعادة الاستعمال (م١ PR-B): الهاتف مفتاح الهوية، عميلٌ موجود يُربط فوراً، ورقمٌ جديد
 * يفتح الاسم وحده والإنشاءُ تلقائيّ عند «حفظ وربط» (أو Enter) بلا خطوةٍ منفصلة.
 *
 * كلّ الحالة عند الخطّاف `useCustomerByPhone` (يمرَّر كاملاً في `api`) — هذا الملفّ عرضٌ محض.
 */
import type { ReactNode } from "react";
import { BadgeCheck, LoaderCircle, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PhoneDigitsInput } from "@/components/form/PhoneDigitsInput";
import { fmt } from "@/lib/money";
import { cn } from "@/lib/utils";
import { ACTION_LABELS } from "@shared/actionLabels";
import { canSubmitNewCustomer, resolutionNotice } from "./customerByPhoneMachine";
import type { CustomerByPhoneApi } from "./useCustomerByPhone";

const TONE_CLS = {
  muted: "text-muted-foreground",
  warn: "text-[var(--sem-warn)]",
  info: "text-[var(--sem-info)]",
  positive: "text-money-positive",
  destructive: "text-destructive",
} as const;

export interface CustomerByPhoneProps {
  api: CustomerByPhoneApi;
  /** مرآة بوّابة `customers.receptionResolveByPhone` الخادمية — بلاها لا إنشاء. */
  canCreate: boolean;
  /** أرقام الخطوات في رأسَي القسمين (الاستقبال: «٢» و«٣»)؛ يُهمَل حين يغيب. */
  steps?: { phone: string; identity: string } | null;
  /** عنصرٌ إضافيّ في رأس قسم الهاتف (مثل زرّ اختيار عميل / بحث في السجل). */
  phoneHeaderExtra?: ReactNode;
  /** عنصرٌ إضافيّ في رأس قسم الهوية (الاستقبال: منتقي فئة السعر). */
  identityHeaderExtra?: ReactNode;
  /** يفتح نافذة منتقي العملاء عند الرغبة في التغيير. */
  onOpenPicker?: () => void;
  /** يظهر زرّ «الملف» حين يملك القارئ سياق العميل. */
  onOpenProfile?: (customerId: number) => void;
  /** رصيد العميل المربوط إن كان متاحاً للقارئ (الكاشير يعرضه؛ الاستقبال لا يكشف الأرصدة). */
  balance?: string | null;
  /** بادئة معرّفات العناوين (aria-labelledby) — تبقى «reception» في الاستقبال. */
  idPrefix?: string;
  /** وضع مضغوط لصف واحد في هيدر كاشير الاستقبال. */
  compact?: boolean;
}

export function CustomerByPhone({
  api,
  canCreate,
  steps,
  phoneHeaderExtra,
  identityHeaderExtra,
  onOpenPicker,
  onOpenProfile,
  balance,
  idPrefix = "customer-by-phone",
  compact = false,
}: CustomerByPhoneProps) {
  const notice = resolutionNotice(api);
  const canSubmit = canSubmitNewCustomer(api, { canCreate, pending: api.isPending });
  const submitNewCustomer = () => { void api.resolve(api.customer.name, true); };
  const stepBubble = (n: string) => (
    <span className={cn("grid place-items-center rounded-full bg-primary font-black text-primary-foreground", compact ? "size-4 text-[9px]" : "size-5 text-[10px]")}>{n}</span>
  );
  const showNoticeLine = api.resolution !== "CHECKING" && (!compact || api.resolution !== "EMPTY");

  return (
    <>
      {/* الهاتف هو مفتاح الهوية في كل القنوات، لا حقل تابع لواتساب وحده. */}
      <section className={cn("rounded-lg border bg-card", compact ? "px-2 py-1" : "p-2")} aria-labelledby={`${idPrefix}-phone-title`}>
        <div className={cn("flex items-center justify-between gap-2", compact ? "mb-0.5" : "mb-1.5")}>
          <div className="flex items-center gap-1.5">
            {steps && stepBubble(steps.phone)}
            <h2 id={`${idPrefix}-phone-title`} className={cn("font-black", compact ? "text-2xs" : "text-xs")}>رقم هاتف العميل</h2>
            <span className="rounded bg-muted px-1.5 py-0.5 text-[9px] font-bold text-muted-foreground">اختياري للنقدي</span>
          </div>
          <div className="flex items-center gap-1">
            {phoneHeaderExtra}
            {api.resolution === "CHECKING" && (
              <span className="inline-flex items-center gap-1 text-[10px] font-bold text-muted-foreground">
                <LoaderCircle aria-hidden className="size-3 animate-spin" /> {ACTION_LABELS.verifying}
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2" title={compact && api.resolution === "EMPTY" ? notice.text : undefined}>
          <PhoneDigitsInput
            value={api.phone}
            onChange={api.setPhone}
            ariaLabel="رقم هاتف العميل العراقي"
            compact={compact}
            className="max-w-full shrink-0"
          />
          {compact && showNoticeLine && (
            <span className={cn("truncate text-[10px] font-semibold", TONE_CLS[notice.tone])}>{notice.text}</span>
          )}
        </div>
        {!compact && (
          <div className="mt-1.5 min-h-4 text-[10px] font-semibold">
            {api.resolution !== "CHECKING" && <span className={TONE_CLS[notice.tone]}>{notice.text}</span>}
          </div>
        )}
      </section>

      {/* نتيجة واحدة: بطاقة عميل مرتبطة أو حقل الاسم للرقم الجديد. لا قوائم عائمة فوق البحث. */}
      <section className={cn("rounded-lg border bg-card", compact ? "px-2 py-1" : "p-2")} aria-labelledby={`${idPrefix}-customer-title`}>
        <div className={cn("flex items-center justify-between gap-2", compact ? "mb-0.5" : "mb-1.5")}>
          <div className="flex items-center gap-1.5">
            {steps && stepBubble(steps.identity)}
            <h2 id={`${idPrefix}-customer-title`} className={cn("font-black", compact ? "text-2xs" : "text-xs")}>هوية العميل</h2>
          </div>
          {identityHeaderExtra}
        </div>

        {api.customer.customerId ? (
          <div className={cn("flex items-center gap-2 rounded-md border border-money-positive/40 bg-money-positive/10 px-2", compact ? "min-h-8 py-1" : "min-h-12 py-1.5")}>
            <span className={cn("grid shrink-0 place-items-center rounded-full bg-money-positive/15 text-money-positive", compact ? "size-6" : "size-8")}>
              <UserRound aria-hidden className={compact ? "size-3.5" : "size-4"} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-xs font-black">{api.customer.name}</span>
                <BadgeCheck aria-label="عميل موثوق" className="size-3.5 shrink-0 text-money-positive" />
                {compact && (
                  <span className="shrink-0 text-[10px] font-semibold text-muted-foreground" dir="ltr">
                    {api.phone || api.customer.phone || "—"}
                  </span>
                )}
              </div>
              {!compact && (
                <>
                  <div className="text-[10px] font-semibold text-muted-foreground" dir="ltr">{api.phone || api.customer.phone || "—"}</div>
                  <div className="text-[9px] font-bold text-money-positive">
                    مرتبط · جاهز للربط والبيع
                  </div>
                </>
              )}
              {balance != null && (
                <div className="text-[10px] font-bold text-muted-foreground">
                  الرصيد: <span dir="ltr" className="tabular-nums">{fmt(balance)}</span> د.ع
                </div>
              )}
              {(api as { creditHeadroom?: string | null }).creditHeadroom != null && (
                <div className="mt-0.5 inline-flex items-center rounded bg-[var(--sem-pos-bg)] px-1.5 py-0.5 text-[10px] font-extrabold text-[var(--sem-pos)]">
                  المتاح بالآجل:{" "}
                  <span dir="ltr" className="mx-0.5 tabular-nums">
                    {fmt((api as { creditHeadroom?: string | null }).creditHeadroom!)}
                  </span>{" "}
                  د.ع
                </div>
              )}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {onOpenPicker && (
                <Button size="sm" variant="ghost" data-compact-control="" className="h-6 px-2 text-[10px]" onClick={onOpenPicker} title="اختيار عميل آخر أو تعديل الربط">
                  تغيير
                </Button>
              )}
              {onOpenProfile && (
                <Button size="sm" variant="ghost" data-compact-control="" className="h-6 px-2 text-[10px]" onClick={() => onOpenProfile(api.customer.customerId!)}>
                  الملف
                </Button>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-1">
            <div className={cn("flex items-center gap-1.5", compact ? "min-h-8" : "min-h-12")}>
              <Input
                value={api.customer.name}
                data-compact-control={compact ? "" : undefined}
                onChange={(event) => api.setCustomerName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && canSubmit) {
                    event.preventDefault();
                    submitNewCustomer();
                  }
                }}
                disabled={!api.isValidPhone || api.resolution === "CHECKING"}
                placeholder={api.isValidPhone ? "اسم العميل الجديد" : "أكمل الهاتف أولاً"}
                aria-label="اسم العميل"
                className={cn("min-w-0 flex-1 text-xs font-bold", compact ? "h-8" : "h-9")}
              />
              <Button
                type="button"
                size="sm"
                data-compact-control={compact ? "" : undefined}
                disabled={!canSubmit}
                onClick={submitNewCustomer}
                className={cn("shrink-0 px-3 text-[11px] font-black", compact ? "h-8" : "h-9")}
              >
                حفظ وربط
              </Button>
            </div>
          </div>
        )}
        {!canCreate && (
          <p className="mt-1 text-[10px] font-bold text-destructive">صلاحية ربط عميل الاستقبال غير مفعّلة لهذا الدور.</p>
        )}
      </section>
    </>
  );
}
