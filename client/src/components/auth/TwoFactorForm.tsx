import { useContext, useEffect, useState } from "react";
import { motion, AnimatePresence, useReducedMotion } from "framer-motion";
import { InputOTP, InputOTPGroup } from "@/components/ui/input-otp";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { OTPInputContext, REGEXP_ONLY_DIGITS } from "input-otp";
import { trpc } from "@/lib/trpc";
import { translateLoginError } from "@/lib/loginErrors";
import { cn } from "@/lib/utils";
import { CheckCircle2, KeyRound, Loader2, Lock, LockOpen, ShieldCheck } from "lucide-react";

export interface TwoFactorFormProps {
  ticket: string | null;
  onSuccess: (data: {
    mustChangePassword: boolean;
    recoveryCodesRemaining?: number | null;
  }) => Promise<void> | void;
  onError: (errorMessage: string) => void;
  onBack: () => void;
  onExpired: () => void;
}

const APPLE_SPRING = {
  type: "spring" as const,
  stiffness: 440,
  damping: 26,
};

const GAZE_SPRING = {
  type: "spring" as const,
  stiffness: 360,
  damping: 24,
};

const UNLOCK_SPRING = {
  type: "spring" as const,
  stiffness: 500,
  damping: 20,
};

/**
 * أفاتار أبل التفاعلي للمصادقة الثنائية:
 * - يتتبّع بعينيه ونظارته وميلان رأسه الخانة النشطة من اليسار لليمين (1..6) مع رمشة طبيعية هادئة.
 * - يرفع يديه ليغطّي عينيه بأدب ومرح عند إدخال رمز الاسترداد السري (Peek-a-Boo Privacy).
 * - يبتسم بعينين فرحتَين (^ ^) وتنفتح شارة القفل الزمردية عند نجاح الرمز.
 * - يتفاجأ بلطف ويهزّ رأسه أفقياً عند إدخال رمز خاطئ، ويغمز بودّ عند تمرير المؤشر عليه.
 */
function InteractiveTwoFactorAvatar({
  activeIndex,
  filledCount,
  status,
  useRecovery,
  recoveryLength,
  reduceMotion,
}: {
  activeIndex: number;
  filledCount: number;
  status: "idle" | "verifying" | "success" | "error";
  useRecovery: boolean;
  recoveryLength: number;
  reduceMotion: boolean;
}) {
  const [blinking, setBlinking] = useState(false);
  const [winking, setWinking] = useState(false);

  // رمشة عين طبيعية كل ~3.6 ثوانٍ في وضع الانتظار
  useEffect(() => {
    if (reduceMotion || status !== "idle" || useRecovery) return;
    const id = setInterval(() => {
      setBlinking(true);
      setTimeout(() => setBlinking(false), 140);
    }, 3600);
    return () => clearInterval(id);
  }, [reduceMotion, status, useRecovery]);

  const progress = useRecovery
    ? recoveryLength >= 6
      ? 6
      : Math.min(5, Math.floor(recoveryLength))
    : Math.min(6, Math.max(0, filledCount));

  // حساب موضع النظر الأفقي والعمودي نحو الخانة النشطة (0..5 من اليسار لليمين)
  const clampedSlot = Math.min(5, Math.max(0, activeIndex));
  const normalizedX = (clampedSlot - 2.5) / 2.5; // -1 (أقصى اليسار) إلى +1 (أقصى اليمين)

  const isTrackingOtp = !useRecovery && status === "idle" && filledCount > 0;
  const isFocusingFirst = !useRecovery && status === "idle" && filledCount === 0;

  const gazeX = reduceMotion
    ? 0
    : status === "verifying"
    ? 0
    : status === "success" || status === "error"
    ? 0
    : useRecovery
    ? 0
    : isTrackingOtp
    ? normalizedX * 3.8
    : isFocusingFirst
    ? -1.6
    : 0;

  const gazeY = reduceMotion
    ? 0
    : status === "verifying"
    ? -2.6 // ينظر للأعلى نحو حلقة التحقق الدوّارة
    : status === "success" || status === "error"
    ? 0
    : !useRecovery && status === "idle"
    ? 2.2 // ينظر للأسفل باهتمام نحو خانات الأرقام
    : 0;

  const headTilt = reduceMotion
    ? 0
    : status === "success"
    ? -3
    : useRecovery
    ? 0
    : isTrackingOtp
    ? normalizedX * 3.4
    : winking
    ? -4
    : 0;

  const coveringEyes = useRecovery && status !== "success" && status !== "error";
  const peekingSlightly = coveringEyes && recoveryLength === 0;

  // حلقة التقدّم السداسية المحيطة بالأفاتار (r = 41 => 2 * pi * 41 ≈ 257.61)
  const radius = 41;
  const circumference = 2 * Math.PI * radius;
  const dashOffset =
    status === "success" ? 0 : circumference * (1 - progress / 6);

  const ringStroke =
    status === "error"
      ? "var(--sem-neg)"
      : status === "success"
      ? "#10B981"
      : "#0A6B53";

  return (
    <div
      className="relative size-[92px] flex items-center justify-center select-none cursor-pointer"
      onMouseEnter={() => {
        if (!reduceMotion && status === "idle" && !coveringEyes) setWinking(true);
      }}
      onMouseLeave={() => setWinking(false)}
      onClick={() => {
        if (!reduceMotion && status === "idle" && !coveringEyes) {
          setWinking(true);
          setTimeout(() => setWinking(false), 380);
        }
      }}
    >
      {/* حلقة التقدّم الدائرية التفاعلية */}
      <svg
        viewBox="0 0 92 92"
        className="absolute inset-0 size-full -rotate-90 pointer-events-none"
        aria-hidden
      >
        <circle
          cx="46"
          cy="46"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth="2.75"
          className="text-[#E4E0D6] dark:text-[#232C3A]"
        />
        <motion.circle
          cx="46"
          cy="46"
          r={radius}
          fill="none"
          stroke={ringStroke}
          strokeWidth="3"
          strokeLinecap="round"
          strokeDasharray={circumference}
          animate={{
            strokeDashoffset:
              status === "verifying" ? circumference * 0.28 : dashOffset,
            rotate: status === "verifying" && !reduceMotion ? 360 : 0,
          }}
          transition={
            status === "verifying" && !reduceMotion
              ? {
                  rotate: { repeat: Infinity, duration: 1.05, ease: "linear" },
                  strokeDashoffset: { duration: 0.2 },
                }
              : { type: "spring", stiffness: 320, damping: 28 }
          }
          style={{ transformOrigin: "46px 46px" }}
          className={cn(
            status === "error"
              ? ""
              : status === "success"
              ? "dark:stroke-[#34D399]"
              : "dark:stroke-[#3FB950]"
          )}
        />
      </svg>

      {/* إطار صورة الأفاتار الدائري */}
      <motion.div
        animate={
          status === "error" && !reduceMotion
            ? {
                x: [0, -8, 8, -5, 5, -2.5, 2.5, 0],
                rotate: [0, -6, 6, -4, 4, 0],
                scale: 1,
              }
            : status === "success" && !reduceMotion
            ? {
                y: [0, -5, 0],
                scale: [1, 1.06, 1.02],
                rotate: 0,
              }
            : {
                y: progress > 0 && !reduceMotion ? -1 : 0,
                scale: 1,
                rotate: 0,
              }
        }
        transition={
          status === "error"
            ? { duration: 0.42, ease: [0.36, 0.07, 0.19, 0.97] }
            : status === "success"
            ? UNLOCK_SPRING
            : APPLE_SPRING
        }
        className={cn(
          "relative size-[74px] rounded-full overflow-hidden border transition-colors duration-200 shadow-xs",
          status === "success"
            ? "bg-gradient-to-b from-[#E6F7F0] to-[#CCF0E1] dark:from-[#123528] dark:to-[#0D261D] border-[#10B981]/50"
            : status === "error"
            ? "bg-gradient-to-b from-[#FDECEC] to-[#FADADA] dark:from-[#31171B] dark:to-[#231114] border-[var(--sem-neg)]/45"
            : "bg-gradient-to-b from-[#F5F2EA] to-[#EAE5D9] dark:from-[#1A2230] dark:to-[#131924] border-[#DCD7CC] dark:border-[#2B3545]"
        )}
      >
        <svg
          viewBox="0 0 80 80"
          className="size-full"
          aria-hidden
        >
          {/* القميص / الأكتاف بألوان الهوية الزمردية الهادئة */}
          <path
            d="M16 78C17.5 64.5 27 59 40 59C53 59 62.5 64.5 64 78Z"
            fill="#0A6B53"
          />
          <path
            d="M33 59.5L40 66L47 59.5"
            fill="#FCFBF8"
            opacity="0.92"
          />

          {/* الرقبة */}
          <rect x="35" y="51" width="10" height="10" rx="4.5" fill="#EAC09E" />
          <path
            d="M35 53.5C36.8 55.2 43.2 55.2 45 53.5V56.5C42.5 58 37.5 58 35 56.5Z"
            fill="#D5A682"
            opacity="0.55"
          />

          {/* مجموعة الرأس والملامح المتحركة */}
          <motion.g
            key={`nod-${filledCount}`}
            initial={
              !reduceMotion && filledCount > 0 && status === "idle"
                ? { y: 1.6 }
                : false
            }
            animate={{
              rotate: headTilt,
              x: gazeX * 0.35,
              y: status === "verifying" && !reduceMotion ? -1 : 0,
            }}
            transition={GAZE_SPRING}
            style={{ transformOrigin: "40px 44px" }}
          >
            {/* الأذنان */}
            <circle cx="21.5" cy="39.5" r="4.2" fill="#E8BC98" />
            <circle cx="58.5" cy="39.5" r="4.2" fill="#E8BC98" />

            {/* الوجه */}
            <rect
              x="22.5"
              y="19.5"
              width="35"
              height="36.5"
              rx="16.5"
              fill="#F4CCA8"
            />
            {/* تورّد خفيف دافئ على الخدّين يزداد عند النجاح */}
            <ellipse
              cx="28.5"
              cy="43"
              rx="3.4"
              ry="2"
              fill="#E98B7E"
              opacity={status === "success" ? 0.42 : 0.2}
            />
            <ellipse
              cx="51.5"
              cy="43"
              rx="3.4"
              ry="2"
              fill="#E98B7E"
              opacity={status === "success" ? 0.42 : 0.2}
            />

            {/* الشعر الأنيق بنمط أبل */}
            <path
              d="M21.5 34.5C21.2 22 28.5 14.5 40 14.5C51.5 14.5 58.8 22 58.5 34.5C57.2 28.2 53.6 24.5 48.2 23.2C44.2 25.4 36.8 25.8 31.2 23.4C25.8 25 22.8 28.8 21.5 34.5Z"
              fill="#232B38"
            />
            <path
              d="M30.5 16.8C35.2 14.8 43.8 14.8 48.8 17.4C45.2 19.6 35.8 19.8 30.5 16.8Z"
              fill="#354154"
              opacity="0.65"
            />

            {/* ملامح الوجه الداخلية (تتحرك مع اتجاه النظر بعمق Parallax خفيف) */}
            <motion.g
              animate={{ x: gazeX, y: gazeY }}
              transition={GAZE_SPRING}
            >
              {/* الحاجبان التعبيريان */}
              <motion.path
                d={
                  status === "error"
                    ? "M28.5 30.5L34.5 32.2"
                    : status === "success"
                    ? "M28.2 29.8C30.2 28.2 32.8 28.2 34.8 29.6"
                    : "M28.5 30.6C30.4 29.5 32.8 29.5 34.6 30.4"
                }
                stroke="#232B38"
                strokeWidth="1.85"
                strokeLinecap="round"
                fill="none"
                animate={{
                  y:
                    status === "success"
                      ? -1.4
                      : progress >= 4 && status === "idle"
                      ? -0.8
                      : 0,
                }}
              />
              <motion.path
                d={
                  status === "error"
                    ? "M51.5 30.5L45.5 32.2"
                    : status === "success"
                    ? "M45.2 29.6C47.2 28.2 49.8 28.2 51.8 29.8"
                    : "M45.4 30.4C47.2 29.5 49.6 29.5 51.5 30.6"
                }
                stroke="#232B38"
                strokeWidth="1.85"
                strokeLinecap="round"
                fill="none"
                animate={{
                  y:
                    status === "success"
                      ? -1.4
                      : progress >= 4 && status === "idle"
                      ? -0.8
                      : 0,
                }}
              />

              {/* العينان */}
              {status === "success" ? (
                <>
                  {/* عينا الفرح الهلاليتان (^ ^) */}
                  <path
                    d="M29 36.8C30.4 34.3 33.2 34.3 34.6 36.8"
                    stroke="#1E2530"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    fill="none"
                  />
                  <path
                    d="M45.4 36.8C46.8 34.3 49.6 34.3 51 36.8"
                    stroke="#1E2530"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    fill="none"
                  />
                </>
              ) : (
                <>
                  {/* العين اليسرى */}
                  <motion.g
                    animate={{ scaleY: blinking ? 0.1 : 1 }}
                    transition={{ duration: 0.09 }}
                    style={{ transformOrigin: "31.8px 36.2px" }}
                  >
                    <circle cx="31.8" cy="36.2" r="2.35" fill="#1E2530" />
                    <circle cx="32.6" cy="35.3" r="0.8" fill="#FFFFFF" />
                  </motion.g>

                  {/* العين اليمنى (تغمز بودّ عند التمرير) */}
                  {winking ? (
                    <path
                      d="M45.6 36.5C47 34.8 49.4 34.8 50.8 36.5"
                      stroke="#1E2530"
                      strokeWidth="2.1"
                      strokeLinecap="round"
                      fill="none"
                    />
                  ) : (
                    <motion.g
                      animate={{ scaleY: blinking ? 0.1 : 1 }}
                      transition={{ duration: 0.09 }}
                      style={{ transformOrigin: "48.2px 36.2px" }}
                    >
                      <circle cx="48.2" cy="36.2" r="2.35" fill="#1E2530" />
                      <circle cx="49" cy="35.3" r="0.8" fill="#FFFFFF" />
                    </motion.g>
                  )}
                </>
              )}

              {/* نظارة المكتبة الرفيعة الأنيقة */}
              <g
                stroke="#8A6520"
                strokeWidth="1.25"
                fill="rgba(255,255,255,0.10)"
              >
                <rect x="26.2" y="31.8" width="11.2" height="8.8" rx="4.2" />
                <rect x="42.6" y="31.8" width="11.2" height="8.8" rx="4.2" />
                <path
                  d="M37.4 35.8C38.8 35 41.2 35 42.6 35.8"
                  fill="none"
                />
              </g>

              {/* الأنف البسيط */}
              <path
                d="M40 38.2V41.2C40 41.9 39.2 42.3 38.6 42.1"
                stroke="#CFA07C"
                strokeWidth="1.5"
                strokeLinecap="round"
                fill="none"
              />

              {/* الفم المتفاعل مع الحالة وعدد الأرقام */}
              {status === "success" ? (
                <path
                  d="M34.2 45.8C35.8 50.2 44.2 50.2 45.8 45.8Z"
                  fill="#1E2530"
                />
              ) : status === "error" ? (
                <ellipse
                  cx="40"
                  cy="47.5"
                  rx="2.5"
                  ry="2.1"
                  fill="#1E2530"
                />
              ) : status === "verifying" ? (
                <circle cx="40" cy="47.2" r="1.7" fill="#1E2530" />
              ) : progress >= 4 ? (
                <path
                  d="M35.2 46.2C37.4 49.4 42.6 49.4 44.8 46.2"
                  stroke="#1E2530"
                  strokeWidth="2"
                  strokeLinecap="round"
                  fill="none"
                />
              ) : (
                <path
                  d="M36.4 46.6C38.2 48.4 41.8 48.4 43.6 46.6"
                  stroke="#1E2530"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  fill="none"
                />
              )}
            </motion.g>
          </motion.g>

          {/* اليدان التفاعليتان: ترتفعان لتغطية العينين بأدب عند كتابة رمز الاسترداد السري */}
          <motion.g
            initial={false}
            animate={
              coveringEyes
                ? {
                    y: peekingSlightly ? 3 : 0,
                    opacity: 1,
                  }
                : {
                    y: 34,
                    opacity: 0,
                  }
            }
            transition={APPLE_SPRING}
          >
            {/* اليد اليسرى */}
            <g transform="translate(0, 0)">
              <path
                d="M21 62L25.5 36.5C26.2 33 29.4 31.4 32.8 32.4L36.5 33.6C38.4 34.2 39.2 36.4 38.2 38.4L32 58Z"
                fill="#F0C39E"
                stroke="#D4A37E"
                strokeWidth="1"
              />
            </g>
            {/* اليد اليمنى (تفتح زاوية نظر صغيرة جداً قبل بدء الكتابة ثم تغلق تماماً عند كتابة السر) */}
            <motion.g
              animate={
                peekingSlightly && !reduceMotion
                  ? { x: 3.5, y: 2.5, rotate: 8 }
                  : { x: 0, y: 0, rotate: 0 }
              }
              transition={APPLE_SPRING}
              style={{ transformOrigin: "54px 52px" }}
            >
              <path
                d="M59 62L54.5 36.5C53.8 33 50.6 31.4 47.2 32.4L43.5 33.6C41.6 34.2 40.8 36.4 41.8 38.4L48 58Z"
                fill="#F0C39E"
                stroke="#D4A37E"
                strokeWidth="1"
              />
            </motion.g>
          </motion.g>
        </svg>
      </motion.div>

      {/* شارة القفل الصغيرة العائمة أسفل يسار الأفاتار (تنفتح وتتحول لعلامة صح عند النجاح) */}
      <motion.div
        animate={
          status === "success" && !reduceMotion
            ? { scale: [0.85, 1.18, 1], rotate: [0, -10, 0] }
            : { scale: 1, rotate: 0 }
        }
        transition={UNLOCK_SPRING}
        className={cn(
          "absolute bottom-0.5 left-0.5 size-7 rounded-full flex items-center justify-center border-2 border-[#FCFBF8] dark:border-[#11161F] shadow-sm transition-colors duration-200",
          status === "success"
            ? "bg-[#10B981] text-white"
            : status === "error"
            ? "bg-[var(--sem-neg)] text-background"
            : useRecovery
            ? "bg-[#C8940A] text-white"
            : "bg-[#0A6B53] dark:bg-[#15803D] text-white"
        )}
      >
        <AnimatePresence mode="wait" initial={false}>
          {status === "success" ? (
            <motion.span
              key="unlocked-icon"
              initial={{ scale: 0.5, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.5, opacity: 0 }}
              transition={APPLE_SPRING}
            >
              <LockOpen className="size-3.5" aria-hidden />
            </motion.span>
          ) : useRecovery ? (
            <motion.span
              key="key-icon"
              initial={{ scale: 0.5, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.5, opacity: 0 }}
              transition={APPLE_SPRING}
            >
              <KeyRound className="size-3.5" aria-hidden />
            </motion.span>
          ) : (
            <motion.span
              key="lock-icon"
              initial={{ scale: 0.5, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.5, opacity: 0 }}
              transition={APPLE_SPRING}
            >
              <Lock className="size-3.5" aria-hidden />
            </motion.span>
          )}
        </AnimatePresence>
      </motion.div>
    </div>
  );
}

/**
 * خانة رقم مفردة بنابض ميكانيكي ناعم (Apple Keycap Pop):
 * يقفز الرقم داخل الخانة بنابض رشيق لحظة كتابته، وتتموّج الخانات الست معاً عند النجاح.
 */
function AnimatedOtpSlot({
  index,
  status,
  reduceMotion,
}: {
  index: number;
  status: "idle" | "verifying" | "success" | "error";
  reduceMotion: boolean;
}) {
  const inputOTPContext = useContext(OTPInputContext);
  const slot = inputOTPContext?.slots[index];
  const char = slot?.char ?? null;
  const isActive = Boolean(slot?.isActive);
  const hasFakeCaret = Boolean(slot?.hasFakeCaret);

  return (
    <motion.div
      initial={reduceMotion ? false : { opacity: 0, y: 8, scale: 0.92 }}
      animate={
        status === "success" && !reduceMotion
          ? {
              opacity: 1,
              y: [0, -7, 0],
              scale: [1, 1.07, 1],
            }
          : {
              opacity: 1,
              y: isActive && !reduceMotion ? -2 : 0,
              scale: char && status === "idle" ? 1.02 : 1,
            }
      }
      transition={
        status === "success" && !reduceMotion
          ? {
              duration: 0.36,
              delay: index * 0.035,
              ease: [0.22, 1, 0.36, 1],
            }
          : {
              ...APPLE_SPRING,
              delay: char ? 0 : index * 0.022,
            }
      }
      className={cn(
        "relative flex h-12 w-11 items-center justify-center rounded-xl font-mono text-lg font-extrabold transition-[border-color,box-shadow,background-color] duration-150 ease-out bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] text-foreground border select-none",
        status === "error"
          ? "border-[var(--sem-neg)] bg-[var(--sem-neg-bg)] text-[var(--sem-neg)] ring-2 ring-[var(--sem-neg)]/20"
          : status === "success"
          ? "border-[#10B981] bg-[#0A6B53]/10 dark:bg-[#3FB950]/15 text-[#0A6B53] dark:text-[#3FB950] shadow-[0_4px_12px_-4px_rgba(16,185,129,0.35)]"
          : isActive
          ? "border-[#0A6B53] dark:border-[#3FB950] ring-[3px] ring-[#0A6B53]/16 dark:ring-[#3FB950]/22 shadow-xs z-10"
          : char
          ? "border-[#0A6B53]/50 dark:border-[#3FB950]/45"
          : "border-input text-muted-foreground"
      )}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        {char ? (
          <motion.span
            key={`char-${index}-${char}`}
            initial={
              reduceMotion
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.5, y: 5 }
            }
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={
              reduceMotion
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.6, y: -3 }
            }
            transition={APPLE_SPRING}
            className="inline-block"
          >
            {char}
          </motion.span>
        ) : null}
      </AnimatePresence>

      {hasFakeCaret && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="h-5 w-[2px] rounded-full bg-[#0A6B53] dark:bg-[#3FB950] animate-caret-blink duration-1000" />
        </div>
      )}
    </motion.div>
  );
}

export function TwoFactorForm({
  ticket,
  onSuccess,
  onError,
  onBack,
  onExpired,
}: TwoFactorFormProps) {
  const [otp, setOtp] = useState("");
  const [useRecovery, setUseRecovery] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState("");
  const [twoFactorStatus, setTwoFactorStatus] = useState<
    "idle" | "verifying" | "success" | "error"
  >("idle");
  const [shakeKey, setShakeKey] = useState(0);
  const shouldReduceMotion = Boolean(useReducedMotion());

  const verify2fa = trpc.auth.twoFactorVerify.useMutation({
    onMutate: () => {
      setTwoFactorStatus("verifying");
    },
    onSuccess: async (data) => {
      setTwoFactorStatus("success");
      await new Promise((r) => setTimeout(r, 620));
      setOtp("");
      setRecoveryCode("");
      await onSuccess(data);
    },
    onError: (e) => {
      setTwoFactorStatus("error");
      setShakeKey((k) => k + 1);
      const translated = translateLoginError(e.message);
      onError(translated);
      if (e.message.includes("انتهت مهلة التحقق")) {
        setTimeout(() => {
          setOtp("");
          setRecoveryCode("");
          onExpired();
        }, 1100);
      } else {
        setTimeout(() => {
          setOtp("");
          setTwoFactorStatus("idle");
        }, 650);
      }
    },
  });

  function submitOtp(code?: string) {
    if (!ticket || verify2fa.isPending || twoFactorStatus === "success") return;
    if (useRecovery) {
      const trimmed = recoveryCode.trim();
      if (!trimmed) return;
      verify2fa.mutate({ ticket, recoveryCode: trimmed });
    } else {
      const c = (code ?? otp).trim();
      if (c.length !== 6) return;
      verify2fa.mutate({ ticket, code: c });
    }
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submitOtp();
      }}
      className="space-y-5 relative z-20"
    >
      <div className="flex flex-col items-center justify-center pt-0.5">
        <InteractiveTwoFactorAvatar
          activeIndex={Math.min(5, otp.length)}
          filledCount={otp.length}
          status={twoFactorStatus}
          useRecovery={useRecovery}
          recoveryLength={recoveryCode.trim().length}
          reduceMotion={shouldReduceMotion}
        />
      </div>

      <AnimatePresence mode="wait" initial={false}>
        {useRecovery ? (
          <motion.div
            key="recovery-mode"
            initial={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, y: -6 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            className="space-y-2"
          >
            <Label
              htmlFor="recoveryCode"
              className="text-xs font-bold text-foreground block text-center"
            >
              رمز الاسترداد الاحتياطي
            </Label>
            <motion.div
              key={`rec-shake-${shakeKey}`}
              animate={
                shakeKey > 0 && !shouldReduceMotion
                  ? { x: [0, -10, 10, -7, 7, -3.5, 3.5, 0] }
                  : {}
              }
              transition={{ duration: 0.38, ease: [0.36, 0.07, 0.19, 0.97] }}
            >
              <Input
                id="recoveryCode"
                type="text"
                dir="ltr"
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder=""
                value={recoveryCode}
                onChange={(e) => {
                  if (twoFactorStatus === "error") setTwoFactorStatus("idle");
                  setRecoveryCode(e.target.value);
                }}
                className="h-12 font-mono text-center tracking-widest bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] border-input focus-visible:border-[#0A6B53] dark:focus-visible:border-[#3FB950] focus-visible:ring-[3px] focus-visible:ring-[#0A6B53]/15 rounded-xl text-foreground transition-[border-color,box-shadow] duration-200"
                autoFocus
                required
              />
            </motion.div>
          </motion.div>
        ) : (
          <motion.div
            key="totp-mode"
            initial={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, y: -6 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            className="flex flex-col items-center gap-3"
          >
            <motion.div
              key={`otp-shake-${shakeKey}`}
              animate={
                shakeKey > 0 && !shouldReduceMotion
                  ? { x: [0, -10, 10, -7, 7, -3.5, 3.5, 0] }
                  : {}
              }
              transition={{ duration: 0.38, ease: [0.36, 0.07, 0.19, 0.97] }}
              dir="ltr"
              className="relative p-1"
            >
              <InputOTP
                maxLength={6}
                pattern={REGEXP_ONLY_DIGITS}
                inputMode="numeric"
                aria-label="رمز التحقق الثنائي المكون من 6 أرقام"
                autoFocus
                value={otp}
                onChange={(val) => {
                  if (twoFactorStatus === "error") setTwoFactorStatus("idle");
                  setOtp(val);
                }}
                onComplete={(v) => submitOtp(v)}
                disabled={verify2fa.isPending || twoFactorStatus === "success"}
              >
                <InputOTPGroup className="gap-2">
                  {[0, 1, 2, 3, 4, 5].map((i) => (
                    <AnimatedOtpSlot
                      key={i}
                      index={i}
                      status={twoFactorStatus}
                      reduceMotion={shouldReduceMotion}
                    />
                  ))}
                </InputOTPGroup>
              </InputOTP>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <Button
        type="submit"
        className={cn(
          "w-full h-11 rounded-xl font-extrabold text-sm transition-all duration-200 flex items-center justify-center gap-2 active:scale-[0.985]",
          twoFactorStatus === "error"
            ? "bg-destructive hover:bg-destructive/90 text-destructive-foreground"
            : twoFactorStatus === "success"
            ? "bg-[#10B981] hover:bg-[#10B981] disabled:opacity-100 text-white shadow-[0_6px_18px_-4px_rgba(16,185,129,0.5)]"
            : "bg-[#0A6B53] hover:bg-[#085743] dark:bg-[#15803D] dark:hover:bg-[#166534] text-white shadow-xs"
        )}
        disabled={verify2fa.isPending || twoFactorStatus === "success"}
      >
        <AnimatePresence mode="wait" initial={false}>
          {twoFactorStatus === "verifying" ? (
            <motion.span
              key="verifying"
              initial={{ opacity: 0, y: 3 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -3 }}
              transition={{ duration: 0.14 }}
              className="inline-flex items-center gap-2"
            >
              <Loader2 className="size-4 animate-spin" />
              <span>جارٍ التحقق…</span>
            </motion.span>
          ) : twoFactorStatus === "success" ? (
            <motion.span
              key="success"
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={APPLE_SPRING}
              className="inline-flex items-center gap-2"
            >
              <CheckCircle2 className="size-4" />
              <span>تم التأكيد</span>
            </motion.span>
          ) : (
            <motion.span
              key="idle"
              initial={{ opacity: 0, y: 3 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -3 }}
              transition={{ duration: 0.14 }}
              className="inline-flex items-center gap-2"
            >
              <ShieldCheck className="size-4" aria-hidden />
              <span>تأكيد الدخول</span>
            </motion.span>
          )}
        </AnimatePresence>
      </Button>

      <div className="flex items-center justify-between text-xs font-semibold pt-0.5">
        <button
          type="button"
          className="text-muted-foreground hover:text-foreground transition-colors"
          onClick={() => {
            setOtp("");
            setRecoveryCode("");
            setTwoFactorStatus("idle");
            setUseRecovery((v) => !v);
          }}
        >
          {useRecovery ? "إدخال رمز الـ 6 أرقام" : "رمز استرداد احتياطي"}
        </button>
        <button
          type="button"
          className="text-muted-foreground hover:text-foreground transition-colors"
          onClick={onBack}
        >
          رجوع
        </button>
      </div>
    </form>
  );
}

export default TwoFactorForm;
