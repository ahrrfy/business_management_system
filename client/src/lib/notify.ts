// مغلّف تنبيهات موحّد فوق sonner — بديل عن رسائل inline المتناثرة في كل صفحة.
// الاستعمال:
//   import { notify, errMsg } from "@/lib/notify";
//   notify.ok("تم الحفظ");
//   create.mutate(data, { onError: (e) => notify.err(e) });   // يستخرج رسالة عربية تلقائياً
//   await notify.promise(p, { loading: "جارٍ…", success: "تم", error: "فشل" });
import { toast } from "sonner";
import { TRPCClientError } from "@trpc/client";
import { playAudioFeedback } from "@/lib/audioFeedback";

const notifiedErrors = new WeakSet<object>();

/** يوسم كائن الخطأ كـ«عُرض للمستخدم بالفعل» لمنع تكرار التنبيه من MutationCache العام (H4). */
export function markErrorNotified(error: unknown): void {
  if (error && typeof error === "object") {
    notifiedErrors.add(error);
  }
}

export function wasErrorNotified(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && notifiedErrors.has(error));
}

/** رسالة موحّدة عند نجاح حفظ العملية في الخادم وتعذّر الطباعة فقط (H6). */
export function notifyPrintFailure(_error?: unknown): void {
  notify.warn(
    "حُفظت العملية بنجاح ولكن تعذّرت الطباعة",
    "يمكنك إعادة الطباعة من السجل أو التحقق من اتصال الطابعة.",
  );
}

/** يستخرج رسالة عربية مفهومة من أي خطأ (tRPC / Error / نص). */
export function errMsg(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof TRPCClientError) {
    // رسائل الخادم عربية أصلاً (server/services/*). نأخذها كما هي إن وُجدت.
    const zod = e.data?.zodError?.fieldErrors;
    if (zod) {
      const first = Object.values(zod).flat().filter(Boolean)[0];
      if (first) return String(first);
    }
    return e.message || "حدث خطأ غير متوقّع.";
  }
  if (e instanceof Error) return e.message || "حدث خطأ غير متوقّع.";
  return "حدث خطأ غير متوقّع.";
}

export const notify = {
  /**
   * نجاح — مدّة قصيرة (٣ث).
   * إن مُرِّرت `action`، تظهر بجانب النصّ (مدّة أطول ٨ث كي يراها المستعمل).
   * الاستعمال: `notify.ok("أُرسل", "الإرسالية #123", { label: "أرسل واتساب", onClick: () => openWhatsApp(...) })`.
   */
  ok(
    message: string,
    description?: string,
    action?: { label: string; onClick: () => void },
  ) {
    playAudioFeedback("success");
    return toast.success(message, {
      description,
      duration: action ? 8000 : 3000,
      action: action ? { label: action.label, onClick: action.onClick } : undefined,
    });
  },
  /** خطأ — مدّة أطول (٦ث) ويقبل أي شكل خطأ. */
  err(error: unknown, description?: string) {
    markErrorNotified(error);
    playAudioFeedback("error");
    return toast.error(errMsg(error), { description, duration: 6000 });
  },
  /**
   * خطأ بارز — أكبر وأوضح، لأخطاء البيع الحرجة (نقص المخزون/رفض الدفع) حيث يجب أن
   * يلتقطها الكاشير فوراً وسط ضغط الشغل. خطّ أكبر + حشوة أوسع + مدّة ٨ث. الصنف
   * notify-err-big في index.css يُكبّر العنوان والوصف والأيقونة معاً.
   */
  errBig(error: unknown, description?: string) {
    markErrorNotified(error);
    playAudioFeedback("error");
    return toast.error(errMsg(error), {
      description,
      duration: 8000,
      className: "notify-err-big",
      style: { fontSize: "17px", fontWeight: 800, padding: "18px 20px", minWidth: "min(440px, 92vw)" },
    });
  },
  /** معلومة محايدة. */
  info(message: string, description?: string) {
    playAudioFeedback("notification");
    return toast(message, { description, duration: 4000 });
  },
  /** تحذير. */
  warn(message: string, description?: string) {
    playAudioFeedback("warning");
    return toast.warning(message, { description, duration: 5000 });
  },
  /** يربط دورة حياة وعد (loading → success/error) بتنبيه واحد. */
  promise<T>(
    promise: Promise<T>,
    msgs: { loading: string; success: string | ((data: T) => string); error?: string | ((e: unknown) => string) }
  ) {
    void promise.then(
      () => playAudioFeedback("success"),
      () => playAudioFeedback("error"),
    );
    return toast.promise(promise, {
      loading: msgs.loading,
      success: msgs.success,
      error: (e) => {
        markErrorNotified(e);
        return typeof msgs.error === "function" ? msgs.error(e) : msgs.error ?? errMsg(e);
      },
    });
  },
};
