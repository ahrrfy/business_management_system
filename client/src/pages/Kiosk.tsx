/**
 * /kiosk — مدخل **جهاز الكشك الخارجي** (شاشة قارئ أسعار مستقلّة).
 *
 * ليست خلف <Protected>: الهوية كوكي **جهاز** (لا مستخدم نظام). التسلسل:
 *  ① المُشغّل يفتح /kiosk#t=<token> ⇒ نقرأ الرمز من الـfragment أو localStorage، نبادله بكوكي جهاز (deviceLogin).
 *     لا نُزيل الرمز من العنوان (stripHash) إلا بعد نجاح التوثيق، ونحتفظ بنسخة في localStorage للحصانة ضد انقطاع الشبكة.
 *  ② إن وُجد كوكي صالح من إقلاع سابق ⇒ deviceMe ينجح بلا رمز.
 *  ③ انقطاع شبكي أو إقلاع بطيء للراوتر ⇒ إعادة محاولة ذكية متكررة واستماع فوري لعودة الاتصال (online event).
 *  ④ غير مُصرَّح بعد استنفاذ المحاولات ⇒ شاشة واضحة + حقل تفعيل يدوي للموظّف (لصق الرمز).
 *
 * البيانات آمنة للزبون (kioskRouter): بلا تكلفة ولا مخزون. الرمز نطاقه قراءة الأسعار فقط.
 */
import { useEffect, useRef, useState } from "react";
import { Lock, RefreshCw, WifiOff } from "lucide-react";
import { trpc } from "@/lib/trpc";
import KioskView from "@/components/kiosk/KioskView";
import { useScreenWakeLock } from "@/lib/screenWakeLock";

const KIOSK_DEVICE_TOKEN_KEY = "alroya_kiosk_device_token_v1";

function readHashToken(): string | null {
  try {
    const h = window.location.hash.replace(/^#/, "");
    const p = new URLSearchParams(h);
    const t = p.get("t");
    return t && t.trim() ? t.trim() : null;
  } catch {
    return null;
  }
}

function getStoredToken(): string | null {
  try {
    // تنظيف أي نسخة قديمة كانت محفوظة في localStorage (EDGE-12)؛ الاعتماد على كوكي HttpOnly بعد الإقران.
    localStorage.removeItem(KIOSK_DEVICE_TOKEN_KEY);
    const val = sessionStorage.getItem(KIOSK_DEVICE_TOKEN_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

function setStoredToken(t: string) {
  try {
    localStorage.removeItem(KIOSK_DEVICE_TOKEN_KEY);
    sessionStorage.setItem(KIOSK_DEVICE_TOKEN_KEY, t.trim());
  } catch {/* ignore */}
}

function clearStoredToken() {
  try {
    localStorage.removeItem(KIOSK_DEVICE_TOKEN_KEY);
    sessionStorage.removeItem(KIOSK_DEVICE_TOKEN_KEY);
  } catch {/* ignore */}
}

function stripHash() {
  try {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  } catch {/* ignore */}
}

const wrap: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  background: "radial-gradient(ellipse 80% 55% at 50% 0%, rgba(10, 107, 83, 0.22), transparent 68%), #090D0C",
  color: "#F3F6F5",
  fontFamily: '"Cairo", system-ui, sans-serif',
  direction: "rtl",
  padding: 24,
};
const card: React.CSSProperties = {
  position: "relative",
  width: "min(480px, 92vw)",
  background: "rgba(18, 25, 23, 0.84)",
  backdropFilter: "blur(24px)",
  WebkitBackdropFilter: "blur(24px)",
  border: "1px solid rgba(255, 255, 255, 0.10)",
  borderRadius: 24,
  padding: "30px 28px",
  textAlign: "center",
  boxShadow: "0 32px 80px -28px rgba(0, 0, 0, 0.78), inset 0 1px 0 rgba(200, 148, 10, 0.28)",
};

function KioskBrandHeader() {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        paddingBottom: 18,
        marginBottom: 22,
        borderBottom: "1px solid rgba(255, 255, 255, 0.08)",
        textAlign: "right",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
        <div
          style={{
            height: 52,
            padding: "5px 10px",
            borderRadius: 13,
            background: "#FFFFFF",
            border: "1px solid rgba(255, 255, 255, 0.22)",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
            boxShadow: "0 10px 24px -12px rgba(0, 0, 0, 0.55)",
          }}
        >
          <img
            src="/logo.png"
            alt="شعار مكتبة ومطبعة العربية"
            style={{ height: "100%", width: "auto", objectFit: "contain", display: "block" }}
            draggable={false}
          />
        </div>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 16, fontWeight: 800, color: "#FFFFFF", lineHeight: 1.3 }}>
            مكتبة ومطبعة العربية
          </div>
          <div style={{ fontSize: 12, color: "rgba(243, 246, 245, 0.66)", marginTop: 2 }}>
            مكتبة العربية للطباعة والقرطاسية
          </div>
        </div>
      </div>
      <span
        style={{
          fontSize: 12,
          fontWeight: 800,
          color: "#F3C969",
          background: "rgba(200, 148, 10, 0.14)",
          border: "1px solid rgba(200, 148, 10, 0.34)",
          padding: "5px 11px",
          borderRadius: 999,
          whiteSpace: "nowrap",
          flexShrink: 0,
        }}
      >
        قارئ الأسعار
      </span>
    </div>
  );
}

function KioskScannerCapsule({ badge }: { badge?: React.ReactNode }) {
  return (
    <div style={{ position: "relative", width: 84, height: 84, margin: "0 auto 18px" }}>
      <div
        style={{
          width: "100%",
          height: "100%",
          borderRadius: 22,
          background: "linear-gradient(180deg, rgba(255,255,255,0.09) 0%, rgba(255,255,255,0.03) 100%)",
          border: "1px solid rgba(255, 255, 255, 0.12)",
          padding: 10,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          boxShadow: "0 18px 36px -16px rgba(0, 0, 0, 0.65)",
        }}
      >
        <img
          src="/icons/home/priceChecker.webp"
          alt=""
          aria-hidden="true"
          style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }}
          draggable={false}
        />
      </div>
      {badge && (
        <div
          style={{
            position: "absolute",
            bottom: -6,
            left: -6,
            width: 30,
            height: 30,
            borderRadius: 10,
            background: "#121917",
            border: "1px solid rgba(200, 148, 10, 0.45)",
            color: "#F3C969",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            boxShadow: "0 8px 18px -6px rgba(0,0,0,0.7)",
          }}
        >
          {badge}
        </div>
      )}
    </div>
  );
}

export default function Kiosk() {
  const utils = trpc.useUtils();
  const tokenRef = useRef<string | null>(null);
  const [booted, setBooted] = useState(false);
  const [manual, setManual] = useState("");
  const [isOnline, setIsOnline] = useState(typeof navigator !== "undefined" ? navigator.onLine : true);

  const deviceMe = trpc.kiosk.deviceMe.useQuery(undefined, {
    retry: (failureCount, error) => {
      // إن كان الخطأ صريحاً بأن الرمز ملغى فلا فائدة من إعادة المحاولة
      if ((error as any)?.data?.code === "UNAUTHORIZED") return false;
      return failureCount < 5;
    },
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 8000),
    refetchInterval: 12 * 60 * 60 * 1000, // تجديد دوري تلقائي للكوكي كل ١٢ ساعة
    refetchOnWindowFocus: false,
  });

  const [retryAttempt, setRetryAttempt] = useState(0);

  const login = trpc.kiosk.deviceLogin.useMutation({
    onSuccess: () => {
      setRetryAttempt(0);
      // بعد إصدار كوكي الجهاز HttpOnly نمسح الرمز الخام من التخزين المتاح لـ JS (EDGE-12).
      clearStoredToken();
      tokenRef.current = null;
      stripHash();
      void utils.kiosk.deviceMe.invalidate();
    },
    onError: (err) => {
      // إذا كان الرمز غير صالح أو مرفوضاً من الخادم فلا نكرر الطلب
      if (err.data?.code === "UNAUTHORIZED" || err.data?.httpStatus === 401) {
        clearStoredToken();
        tokenRef.current = null;
        setRetryAttempt(0);
        return;
      }
      setRetryAttempt((prev) => Math.min(prev + 1, 6));
    },
  });

  const logout = trpc.kiosk.deviceLogout.useMutation({
    onSuccess: () => {
      clearStoredToken();
      tokenRef.current = null;
      setRetryAttempt(0);
      void utils.kiosk.deviceMe.invalidate();
    },
  });

  // إقلاع: قراءة الرمز من الـfragment أو من التخزين المحلي الآمن.
  useEffect(() => {
    const hashToken = readHashToken();
    const storedToken = getStoredToken();
    const t = hashToken || storedToken;

    if (t) {
      tokenRef.current = t;
      if (hashToken) {
        setStoredToken(hashToken);
      }
      login.mutate({ token: t });
    }
    setBooted(true);

    const handleOnline = () => {
      setIsOnline(true);
      void utils.kiosk.deviceMe.invalidate();
      const currentToken = tokenRef.current || getStoredToken();
      if (currentToken && !deviceMe.data) {
        login.mutate({ token: currentToken });
      }
    };
    const handleOffline = () => setIsOnline(false);

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [utils]);

  // إبقاء الشاشة مستيقظة 24/7 طوال وقت عمل الكشك
  useScreenWakeLock(true);

  // استعادة الجلسة تلقائياً في الخلفية في حال سقوط الكوكي بعد أيام تشغيل طويلة
  // يعالج كلاً من حالة الخطأ (isError) وحالة انتهاء الجلسة (deviceMe.data === null)
  // مع تراجع أسي محدد (Bounded Exponential Backoff) لا يتجاوز سقف معدل الطلبات (30/15min)
  useEffect(() => {
    const isUnauthenticated = !deviceMe.isLoading && (deviceMe.isError || deviceMe.data === null);
    if (booted && isUnauthenticated && !login.isPending && !logout.isPending) {
      const t = tokenRef.current || getStoredToken();
      if (t && retryAttempt < 6) {
        const delay = Math.min(2000 * Math.pow(2, retryAttempt), 60000);
        const id = setTimeout(() => {
          login.mutate({ token: t });
        }, delay);
        return () => clearTimeout(id);
      }
    }
  }, [booted, deviceMe.isLoading, deviceMe.isError, deviceMe.data, login, logout.isPending, retryAttempt]);

  const authed = !!deviceMe.data;

  if (authed) {
    return (
      <KioskView
        mode="device"
        deviceBranchName={deviceMe.data?.branchName ?? undefined}
        onDeviceLogout={() => logout.mutate()}
      />
    );
  }

  // ما زلنا نحاول (تحميل الحالة أو تبادل الرمز).
  const working = !booted || deviceMe.isLoading || login.isPending || logout.isPending;
  if (working) {
    return (
      <div style={wrap}>
        <div style={card}>
          <KioskBrandHeader />
          <KioskScannerCapsule
            badge={<RefreshCw className="motion-safe:animate-spin" size={16} aria-hidden />}
          />
          <div style={{ fontSize: 19, fontWeight: 800, color: "#FFFFFF" }}>جارٍ تجهيز شاشة قارئ الأسعار…</div>
          <div style={{ fontSize: 13.5, color: "rgba(243, 246, 245, 0.72)", marginTop: 8 }}>
            لحظات للتحقق والاتصال بالخادم
          </div>
        </div>
      </div>
    );
  }

  // في حال انقطاع الشبكة أثناء الإقلاع
  if (!isOnline) {
    return (
      <div style={wrap}>
        <div style={card}>
          <KioskBrandHeader />
          <KioskScannerCapsule
            badge={<WifiOff aria-hidden size={16} style={{ color: "#FCA5A5" }} />}
          />
          <div style={{ fontSize: 19, fontWeight: 800, color: "#FFFFFF" }}>في انتظار الاتصال بالشبكة</div>
          <p style={{ fontSize: 13.5, color: "rgba(243, 246, 245, 0.76)", lineHeight: 1.85, margin: "10px 0 20px" }}>
            تعذّر الوصول إلى شبكة المتجر حالياً. سيعيد القارئ الاتصال تلقائياً فور توفر الشبكة.
          </p>
          <button
            type="button"
            onClick={() => {
              const t = tokenRef.current || getStoredToken();
              if (t) login.mutate({ token: t });
              else void utils.kiosk.deviceMe.invalidate();
            }}
            style={{
              padding: "11px 22px",
              borderRadius: 12,
              border: "1px solid rgba(255, 255, 255, 0.12)",
              background: "#0A6B53",
              color: "#FFFFFF",
              fontFamily: "inherit",
              fontWeight: 800,
              fontSize: 14,
              cursor: "pointer",
              boxShadow: "0 12px 26px -12px rgba(10, 107, 83, 0.85)",
            }}
          >
            إعادة فحص الشبكة
          </button>
        </div>
      </div>
    );
  }

  // غير مُصرَّح: شاشة واضحة + تفعيل يدوي للموظّف.
  const failed = login.isError;
  const hasTokenText = manual.length > 0;
  const submitManualToken = () => {
    const t = manual.trim();
    if (t) {
      tokenRef.current = t;
      setStoredToken(t);
      login.mutate({ token: t });
    }
  };

  return (
    <div style={wrap}>
      <div style={card}>
        <KioskBrandHeader />
        <KioskScannerCapsule badge={<Lock aria-hidden size={15} />} />
        <div style={{ fontSize: 20, fontWeight: 800, color: "#FFFFFF" }}>هذه الشاشة بحاجة إلى تفعيل</div>
        <p style={{ fontSize: 13.5, color: "rgba(243, 246, 245, 0.76)", lineHeight: 1.9, margin: "10px 0 20px" }}>
          {failed
            ? "رمز التفعيل غير صحيح أو منتهي الصلاحية."
            : "لم تُربط هذه الشاشة بالفرع بعد."}
          {" "}راجع مسؤول النظام أو الصق رمز تفعيل الشاشة هنا:
        </p>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            submitManualToken();
          }}
          style={{ display: "flex", gap: 8 }}
        >
          <input
            aria-label="رمز تفعيل الشاشة"
            value={manual}
            onChange={(e) => setManual(e.target.value)}
            placeholder="رمز تفعيل الشاشة"
            dir="auto"
            className={hasTokenText ? "font-mono" : undefined}
            style={{
              flex: 1,
              padding: "11px 14px",
              borderRadius: 12,
              border: "1px solid rgba(255, 255, 255, 0.16)",
              background: "rgba(9, 13, 12, 0.85)",
              color: "#F3F6F5",
              fontFamily: hasTokenText
                ? 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace'
                : "inherit",
              fontSize: 13.5,
              outline: "none",
            }}
          />
          <button
            type="submit"
            disabled={!manual.trim() || login.isPending}
            style={{
              padding: "11px 22px",
              borderRadius: 12,
              border: "1px solid rgba(255, 255, 255, 0.12)",
              background: !manual.trim() || login.isPending ? "rgba(10, 107, 83, 0.45)" : "#0A6B53",
              color: "#FFFFFF",
              fontFamily: "inherit",
              fontWeight: 800,
              fontSize: 14,
              cursor: !manual.trim() || login.isPending ? "not-allowed" : "pointer",
              boxShadow: !manual.trim() || login.isPending ? "none" : "0 12px 26px -12px rgba(10, 107, 83, 0.85)",
            }}
          >
            تفعيل
          </button>
        </form>
        {(tokenRef.current || getStoredToken()) && failed && (
          <button
            type="button"
            onClick={() => {
              const t = tokenRef.current || getStoredToken();
              if (t) login.mutate({ token: t });
            }}
            style={{
              marginTop: 14,
              border: "none",
              background: "transparent",
              color: "#F3C969",
              fontFamily: "inherit",
              fontSize: 13,
              fontWeight: 700,
              cursor: "pointer",
            }}
          >
            إعادة المحاولة بالرمز السابق
          </button>
        )}
      </div>
    </div>
  );
}
