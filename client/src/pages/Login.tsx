import { PasswordInput } from "@/components/form/PasswordInput";
import { ThemeToggle } from "@/components/ThemeToggle";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { translateLoginError } from "@/lib/loginErrors";
import { saveOfflineProfile } from "@/lib/offline/pinLock";
import { studioOfflineProfileInput } from "@/lib/productStudio/coldOfflinePolicy";
import { saveStudioDraftIdentity } from "@/lib/productStudio/studioDrafts";
import { resetSessionForLogin } from "@/lib/offline/sessionBoundary";
import { PASSWORD_MIN_LEN, isStrongPassword } from "@shared/const";
import { ACTION_LABELS } from "@shared/actionLabels";
import { trpc } from "@/lib/trpc";
import { useQueryClient } from "@tanstack/react-query";
import { INTERNAL_ORIGIN, isPublicHost } from "@/lib/siteHosts";
import { TurnstileWidget } from "@/components/storefront/TurnstileWidget";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { useEffect, useState, Suspense } from "react";
import { lazyWithRetry as lazy } from "@/lib/lazyWithRetry";
import { useLocation } from "wouter";
import { AlertCircle, ArrowRight, CheckCircle2, KeyRound, Loader2, X } from "lucide-react";

const TwoFactorForm = lazy(() => import("@/components/auth/TwoFactorForm"));

const REMEMBER_ME_KEY = "erp.rememberMe";
const SAVED_IDENTIFIER_KEY = "erp.savedIdentifier";

const APPLE_EASE = [0.22, 1, 0.36, 1] as const;
const APPLE_CARD_SPRING = {
  type: "spring" as const,
  stiffness: 360,
  damping: 32,
  mass: 0.85,
};
const APPLE_MICRO_SPRING = {
  type: "spring" as const,
  stiffness: 460,
  damping: 30,
};

export default function Login() {
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const utils = trpc.useUtils();
  const shouldReduceMotion = Boolean(useReducedMotion());

  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState("");
  const [errorShakeKey, setErrorShakeKey] = useState(0);
  const [capsLockActive, setCapsLockActive] = useState(false);

  const [step, setStep] = useState<"credentials" | "otp" | "reset">("credentials");
  const [stepDirection, setStepDirection] = useState<1 | -1>(1);
  const [ticket, setTicket] = useState<string | null>(null);
  const [resetIdentifier, setResetIdentifier] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [resetDone, setResetDone] = useState(false);
  const isSixDigitResetCode = /^\d{6}$/.test(resetToken.trim());
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileResetKey, setTurnstileResetKey] = useState(0);

  const challengeQ = trpc.storefront.authChallenge.useQuery(undefined, {
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
  const turnstileSiteKey = challengeQ.data?.turnstileSiteKey ?? null;

  useEffect(() => {
    document.title = "مكتبة ومطبعة العربية";
    try {
      const wasRemembered = localStorage.getItem(REMEMBER_ME_KEY) === "1";
      const savedId = localStorage.getItem(SAVED_IDENTIFIER_KEY)?.trim() ?? "";
      if (wasRemembered && savedId) {
        setRemember(true);
        setIdentifier((curr) => curr || savedId);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (typeof e.getModifierState === "function") {
        setCapsLockActive(e.getModifierState("CapsLock"));
      }
    };
    window.addEventListener("keydown", handleKey);
    window.addEventListener("keyup", handleKey);
    return () => {
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener("keyup", handleKey);
    };
  }, []);

  function triggerError(msg: string) {
    setError(msg);
    setErrorShakeKey((k) => k + 1);
  }

  async function finishLogin(data: { mustChangePassword: boolean }) {
    const freshMe = await utils.client.auth.me.query();
    if (freshMe?.id) {
      await resetSessionForLogin(queryClient, {
        companyId: freshMe.companyId ?? null,
        userId: Number(freshMe.id),
      });
    }
    utils.auth.me.setData(undefined, freshMe);
    if (freshMe?.id && (typeof navigator === "undefined" || navigator.onLine)) {
      await saveStudioDraftIdentity({
        companyId: freshMe.companyId ?? null,
        userId: Number(freshMe.id),
      }).catch(() => undefined);
      await saveOfflineProfile(studioOfflineProfileInput(freshMe)).catch(
        () => undefined,
      );
    }
    const role = freshMe?.role;
    if (
      role !== "courier" &&
      typeof window !== "undefined" &&
      isPublicHost(window.location.hostname)
    ) {
      window.location.replace(`${INTERNAL_ORIGIN}/login`);
      return;
    }
    const studioShellOnly = Boolean(freshMe?.studioShellOnly && !freshMe?.isOwner);
    if (data.mustChangePassword) {
      navigate("/account?mustChange=1");
    } else if (role === "courier") {
      navigate("/my-deliveries");
    } else if (studioShellOnly) {
      navigate("/catalog/image-studio");
    } else {
      navigate("/");
    }
  }

  const login = trpc.auth.login.useMutation({
    onSuccess: async (data) => {
      try {
        if (remember && identifier.trim()) {
          localStorage.setItem(REMEMBER_ME_KEY, "1");
          localStorage.setItem(SAVED_IDENTIFIER_KEY, identifier.trim());
        } else {
          localStorage.removeItem(REMEMBER_ME_KEY);
          localStorage.removeItem(SAVED_IDENTIFIER_KEY);
        }
      } catch {
        // ignore
      }
      setPassword("");
      if (data.requiresTwoFactor) {
        setTicket(data.ticket);
        setStepDirection(1);
        setStep("otp");
        return;
      }
      await finishLogin(data);
    },
    onError: (e) => {
      setPassword("");
      setTurnstileToken(null);
      setTurnstileResetKey((k) => k + 1);
      triggerError(translateLoginError(e.message));
    },
  });

  const resetPassword = trpc.auth.resetPasswordWithToken.useMutation({
    onSuccess: () => {
      setResetDone(true);
      setResetIdentifier("");
      setResetToken("");
      setNewPassword("");
      setConfirmPassword("");
      setError("");
    },
    onError: (e) => triggerError(translateLoginError(e.message)),
  });

  function backToCredentials() {
    setStepDirection(-1);
    setStep("credentials");
    setTicket(null);
    setPassword("");
    setResetIdentifier("");
    setResetToken("");
    setNewPassword("");
    setConfirmPassword("");
    setResetDone(false);
    setError("");
  }

  const stepHeading =
    step === "credentials"
      ? "مكتبة ومطبعة العربية"
      : step === "otp"
      ? "رمز التحقق"
      : "تعيين كلمة المرور";

  const stepVariants = {
    enter: (dir: number) =>
      shouldReduceMotion
        ? { opacity: 0 }
        : { opacity: 0, x: dir > 0 ? -18 : 18 },
    center: { opacity: 1, x: 0 },
    exit: (dir: number) =>
      shouldReduceMotion
        ? { opacity: 0 }
        : { opacity: 0, x: dir > 0 ? 18 : -18 },
  };

  return (
    <main
      dir="rtl"
      className="min-h-screen w-full flex flex-col items-center justify-center p-4 bg-[#F4F2EC] dark:bg-[#0B0F15] text-foreground relative select-none overflow-hidden transition-colors duration-300"
    >
      <div className="fixed top-4 left-4 z-20 flex items-center gap-2">
        <AnimatePresence initial={false}>
          {step !== "credentials" && (
            <motion.button
              key="back-pill"
              type="button"
              onClick={backToCredentials}
              initial={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, x: -8, scale: 0.96 }}
              animate={{ opacity: 1, x: 0, scale: 1 }}
              exit={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, x: -6, scale: 0.96 }}
              transition={{ duration: 0.18, ease: APPLE_EASE }}
              whileTap={shouldReduceMotion ? undefined : { scale: 0.96 }}
              className="h-9 px-3 rounded-lg border border-border bg-card/90 backdrop-blur-md hover:bg-accent text-xs font-bold text-foreground inline-flex items-center gap-1.5 transition-colors"
            >
              <span>رجوع</span>
              <ArrowRight className="size-3.5" aria-hidden />
            </motion.button>
          )}
        </AnimatePresence>
        <div className="rounded-lg border border-border bg-card/90 backdrop-blur-md p-0.5 transition-colors">
          <ThemeToggle />
        </div>
      </div>

      <motion.div
        layout={shouldReduceMotion ? false : "position"}
        initial={
          shouldReduceMotion
            ? { opacity: 0 }
            : { opacity: 0, y: 14, scale: 0.985 }
        }
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={APPLE_CARD_SPRING}
        className="w-full max-w-[380px] rounded-2xl border border-[#DEDAD0] dark:border-[#212834] bg-[#FCFBF8] dark:bg-[#11161F] px-7 py-8 shadow-[0_16px_40px_-14px_rgba(15,23,42,0.11),0_2px_6px_-1px_rgba(15,23,42,0.04)] dark:shadow-[0_22px_52px_-16px_rgba(0,0,0,0.68)] overflow-hidden transition-colors duration-300"
      >
        <motion.div
          layout={shouldReduceMotion ? false : "position"}
          className="flex flex-col items-center text-center mb-6"
        >
          <motion.img
            src="/logo.png"
            alt="مكتبة ومطبعة العربية"
            draggable={false}
            initial={
              shouldReduceMotion
                ? false
                : { opacity: 0, scale: 0.92, y: 4 }
            }
            animate={{ opacity: 1, scale: 1, y: 0 }}
            whileHover={
              shouldReduceMotion
                ? undefined
                : { scale: 1.03, y: -1.5, transition: APPLE_MICRO_SPRING }
            }
            transition={{ ...APPLE_MICRO_SPRING, delay: 0.035 }}
            className="h-16 w-auto object-contain block mb-3 will-change-transform"
          />
          <div className="min-h-[28px] flex items-center justify-center">
            <AnimatePresence mode="wait" initial={false}>
              <motion.h1
                key={stepHeading}
                initial={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, y: -4 }}
                transition={{ duration: 0.16, ease: APPLE_EASE }}
                className="text-lg font-extrabold text-foreground leading-snug"
              >
                {stepHeading}
              </motion.h1>
            </AnimatePresence>
          </div>
        </motion.div>

        <AnimatePresence initial={false}>
          {capsLockActive && (
            <motion.div
              key="capslock-banner"
              role="status"
              initial={
                shouldReduceMotion
                  ? { opacity: 0 }
                  : { opacity: 0, height: 0, marginBottom: 0, y: -4 }
              }
              animate={{ opacity: 1, height: "auto", marginBottom: 14, y: 0 }}
              exit={
                shouldReduceMotion
                  ? { opacity: 0 }
                  : { opacity: 0, height: 0, marginBottom: 0, y: -4 }
              }
              transition={{ duration: 0.2, ease: APPLE_EASE }}
              className="overflow-hidden"
            >
              <div className="px-3 py-2 rounded-xl bg-[var(--sem-warn-bg)] border border-[var(--sem-warn)]/30 text-xs text-[var(--sem-warn)] flex items-center gap-2 font-bold">
                <KeyRound className="size-3.5 shrink-0" aria-hidden />
                <span>Caps Lock مفعّل</span>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence initial={false}>
          {error && (
            <motion.div
              key="error-banner"
              role="alert"
              initial={
                shouldReduceMotion
                  ? { opacity: 0 }
                  : { opacity: 0, height: 0, marginBottom: 0, y: -4 }
              }
              animate={{ opacity: 1, height: "auto", marginBottom: 14, y: 0 }}
              exit={
                shouldReduceMotion
                  ? { opacity: 0 }
                  : { opacity: 0, height: 0, marginBottom: 0, y: -4 }
              }
              transition={{ duration: 0.22, ease: APPLE_EASE }}
              className="overflow-hidden"
            >
              <div className="px-3 py-2.5 rounded-xl bg-[var(--sem-neg-bg)] border border-[var(--sem-neg)]/30 text-[var(--sem-neg)] text-xs flex items-start gap-2 font-bold leading-relaxed">
                <AlertCircle className="size-4 shrink-0 mt-0.5" aria-hidden />
                <span>{error}</span>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <motion.div
          key={`shake-${errorShakeKey}`}
          animate={
            errorShakeKey > 0 && !shouldReduceMotion
              ? { x: [0, -10, 10, -7, 7, -3.5, 3.5, 0] }
              : { x: 0 }
          }
          transition={{ duration: 0.38, ease: [0.36, 0.07, 0.19, 0.97] }}
        >
          <AnimatePresence mode="wait" initial={false} custom={stepDirection}>
            {step === "credentials" ? (
              <motion.form
                key="step-credentials"
                custom={stepDirection}
                variants={stepVariants}
                initial="enter"
                animate="center"
                exit="exit"
                transition={{ duration: 0.22, ease: APPLE_EASE }}
                onSubmit={(e) => {
                  e.preventDefault();
                  setError("");
                  if (turnstileSiteKey && !turnstileToken) {
                    triggerError("أكمل التحقق أولاً.");
                    return;
                  }
                  login.mutate({
                    identifier: identifier.trim(),
                    password,
                    remember,
                    ...(turnstileSiteKey && turnstileToken ? { turnstileToken } : {}),
                  });
                }}
                className="space-y-4"
              >
                <div className="space-y-1.5">
                  <Label htmlFor="identifier" className="text-xs font-bold text-foreground block">
                    اسم المستخدم أو البريد الإلكتروني
                  </Label>
                  <div className="relative">
                    <Input
                      id="identifier"
                      name="username"
                      type="text"
                      dir="ltr"
                      autoComplete="username"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      value={identifier}
                      onChange={(e) => setIdentifier(e.target.value)}
                      className="pe-3.5 ps-9 h-11 text-sm font-semibold bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] border-input focus-visible:border-[#0A6B53] dark:focus-visible:border-[#3FB950] focus-visible:ring-[3px] focus-visible:ring-[#0A6B53]/15 dark:focus-visible:ring-[#3FB950]/20 rounded-xl text-foreground transition-[border-color,box-shadow,background-color] duration-200 ease-out"
                      required
                    />
                    <AnimatePresence>
                      {identifier && (
                        <motion.button
                          key="clear-identifier"
                          type="button"
                          onClick={() => setIdentifier("")}
                          initial={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.72 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.72 }}
                          transition={APPLE_MICRO_SPRING}
                          whileTap={shouldReduceMotion ? undefined : { scale: 0.88 }}
                          className="absolute left-2.5 top-1/2 -translate-y-1/2 p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
                          aria-label="مسح"
                        >
                          <X className="size-3.5" aria-hidden />
                        </motion.button>
                      )}
                    </AnimatePresence>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="password" className="text-xs font-bold text-foreground">
                      كلمة المرور
                    </Label>
                    <button
                      type="button"
                      className="text-xs font-bold text-[#0A6B53] hover:text-[#085441] dark:text-[#3FB950] transition-colors active:opacity-75"
                      onClick={() => {
                        setPassword("");
                        setResetIdentifier(identifier.trim());
                        setResetToken("");
                        setNewPassword("");
                        setConfirmPassword("");
                        setStepDirection(1);
                        setStep("reset");
                        setResetDone(false);
                        setError("");
                      }}
                    >
                      رمز استعادة؟
                    </button>
                  </div>
                  <PasswordInput
                    id="password"
                    name="password"
                    autoComplete="current-password"
                    placeholder=""
                    value={password}
                    onChange={setPassword}
                    required
                    className="h-11 [&_input]:h-11 [&_input]:rounded-xl [&_input]:bg-[var(--macos-well-bg,var(--card))] [&_input]:shadow-[var(--macos-well-shadow)] [&_input]:border-input [&_input]:focus-visible:border-[#0A6B53] dark:[&_input]:focus-visible:border-[#3FB950] [&_input]:focus-visible:ring-[3px] [&_input]:focus-visible:ring-[#0A6B53]/15 dark:[&_input]:focus-visible:ring-[#3FB950]/20 [&_input]:text-foreground [&_input]:transition-[border-color,box-shadow,background-color] [&_input]:duration-200 [&_input]:ease-out"
                  />
                </div>

                <div className="flex items-center gap-2 pt-0.5">
                  <Checkbox
                    id="remember"
                    aria-label="تذكّرني"
                    checked={remember}
                    onCheckedChange={(v) => setRemember(v === true)}
                    className="rounded-[5px] border-input data-[state=checked]:bg-[#0A6B53] data-[state=checked]:border-[#0A6B53] transition-colors duration-150"
                  />
                  <Label
                    htmlFor="remember"
                    className="text-xs font-semibold cursor-pointer text-muted-foreground hover:text-foreground transition-colors"
                  >
                    تذكّرني
                  </Label>
                </div>

                {turnstileSiteKey && (
                  <div className="pt-1">
                    <TurnstileWidget
                      siteKey={turnstileSiteKey}
                      resetKey={turnstileResetKey}
                      onTokenChange={setTurnstileToken}
                    />
                  </div>
                )}

                <Button
                  type="submit"
                  className="w-full h-11 rounded-xl font-extrabold text-sm bg-[#0A6B53] hover:bg-[#085743] dark:bg-[#15803D] dark:hover:bg-[#166534] text-white shadow-[0_1px_2px_rgba(10,107,83,0.22)] active:scale-[0.985] transition-all duration-150 ease-out"
                  disabled={login.isPending || Boolean(turnstileSiteKey && !turnstileToken)}
                >
                  <AnimatePresence mode="wait" initial={false}>
                    {login.isPending ? (
                      <motion.span
                        key="pending"
                        initial={{ opacity: 0, y: 3 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -3 }}
                        transition={{ duration: 0.14 }}
                        className="inline-flex items-center gap-2"
                      >
                        <Loader2 className="size-4 animate-spin" aria-hidden />
                        <span>{ACTION_LABELS.verifying}</span>
                      </motion.span>
                    ) : (
                      <motion.span
                        key="idle"
                        initial={{ opacity: 0, y: 3 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -3 }}
                        transition={{ duration: 0.14 }}
                      >
                        دخول
                      </motion.span>
                    )}
                  </AnimatePresence>
                </Button>
              </motion.form>
            ) : step === "reset" ? (
              <motion.form
                key="step-reset"
                custom={stepDirection}
                variants={stepVariants}
                initial="enter"
                animate="center"
                exit="exit"
                transition={{ duration: 0.22, ease: APPLE_EASE }}
                onSubmit={(e) => {
                  e.preventDefault();
                  setError("");
                  const trimmedToken = resetToken.trim();
                  const trimmedResetIdentifier = resetIdentifier.trim();
                  if (/^\d{6}$/.test(trimmedToken) && !trimmedResetIdentifier) {
                    triggerError("أدخل اسم المستخدم أو البريد الإلكتروني مع رمز الاستعادة المكون من 6 أرقام.");
                    return;
                  }
                  if (newPassword !== confirmPassword) {
                    triggerError("كلمتا المرور غير متطابقتين.");
                    return;
                  }
                  if (newPassword.length < PASSWORD_MIN_LEN || !isStrongPassword(newPassword)) {
                    triggerError("8 خانات على الأقل مع حرف كبير (A-Z) أو رمز خاص.");
                    return;
                  }
                  resetPassword.mutate({
                    token: trimmedToken,
                    ...(trimmedResetIdentifier ? { identifier: trimmedResetIdentifier } : {}),
                    newPassword,
                  });
                }}
                className="space-y-4"
              >
                {resetDone ? (
                  <motion.div
                    initial={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
                    animate={{ opacity: 1, scale: 1 }}
                    transition={APPLE_MICRO_SPRING}
                    className="space-y-4 text-center py-2"
                  >
                    <div className="inline-flex size-11 items-center justify-center rounded-xl bg-[#0A6B53]/12 text-[#0A6B53] dark:text-[#3FB950]">
                      <CheckCircle2 className="size-6" aria-hidden />
                    </div>
                    <p role="status" className="text-sm font-bold text-foreground">
                      تم تحديث كلمة المرور.
                    </p>
                    <Button
                      type="button"
                      className="w-full h-11 rounded-xl font-bold text-sm bg-[#0A6B53] hover:bg-[#085743] dark:bg-[#15803D] text-white active:scale-[0.985] transition-all duration-150"
                      onClick={backToCredentials}
                    >
                      تسجيل الدخول
                    </Button>
                  </motion.div>
                ) : (
                  <>
                    <div className="space-y-1.5">
                      <Label htmlFor="resetIdentifier" className="text-xs font-bold text-foreground block">
                        {isSixDigitResetCode
                          ? "اسم المستخدم أو البريد الإلكتروني (مطلوب لرمز 6 أرقام)"
                          : "اسم المستخدم أو البريد الإلكتروني"}
                      </Label>
                      <Input
                        id="resetIdentifier"
                        name="reset-identifier"
                        type="text"
                        dir="ltr"
                        autoComplete="username"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        value={resetIdentifier}
                        onChange={(e) => setResetIdentifier(e.target.value)}
                        className="px-3.5 h-11 text-sm font-semibold bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] border-input focus-visible:border-[#0A6B53] dark:focus-visible:border-[#3FB950] focus-visible:ring-[3px] focus-visible:ring-[#0A6B53]/15 rounded-xl text-foreground transition-[border-color,box-shadow] duration-200"
                        required={isSixDigitResetCode}
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="resetToken" className="text-xs font-bold text-foreground block">
                        رمز الاستعادة
                      </Label>
                      <Input
                        id="resetToken"
                        type="text"
                        dir="ltr"
                        autoComplete="off"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        value={resetToken}
                        onChange={(e) => setResetToken(e.target.value)}
                        className="px-3.5 h-11 text-sm font-mono bg-[var(--macos-well-bg,var(--card))] shadow-[var(--macos-well-shadow)] border-input focus-visible:border-[#0A6B53] dark:focus-visible:border-[#3FB950] focus-visible:ring-[3px] focus-visible:ring-[#0A6B53]/15 rounded-xl text-foreground transition-[border-color,box-shadow] duration-200"
                        required
                        autoFocus
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="newPassword" className="text-xs font-bold text-foreground block">
                        كلمة المرور الجديدة
                      </Label>
                      <PasswordInput
                        id="newPassword"
                        name="new-password"
                        autoComplete="new-password"
                        placeholder=""
                        value={newPassword}
                        onChange={setNewPassword}
                        required
                        className="h-11 [&_input]:h-11 [&_input]:rounded-xl [&_input]:bg-[var(--macos-well-bg,var(--card))] [&_input]:shadow-[var(--macos-well-shadow)] [&_input]:border-input [&_input]:focus-visible:border-[#0A6B53] dark:[&_input]:focus-visible:border-[#3FB950] [&_input]:focus-visible:ring-[3px] [&_input]:focus-visible:ring-[#0A6B53]/15 [&_input]:text-foreground [&_input]:transition-[border-color,box-shadow] [&_input]:duration-200"
                      />
                      <p className="text-xs text-muted-foreground">
                        8 خانات على الأقل مع حرف كبير (A-Z) أو رمز خاص. صلاحية الرمز 15 دقيقة لمرة واحدة.
                      </p>
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="confirmPassword" className="text-xs font-bold text-foreground block">
                        تأكيد كلمة المرور
                      </Label>
                      <PasswordInput
                        id="confirmPassword"
                        name="confirm-password"
                        autoComplete="new-password"
                        placeholder=""
                        value={confirmPassword}
                        onChange={setConfirmPassword}
                        required
                        className="h-11 [&_input]:h-11 [&_input]:rounded-xl [&_input]:bg-[var(--macos-well-bg,var(--card))] [&_input]:shadow-[var(--macos-well-shadow)] [&_input]:border-input [&_input]:focus-visible:border-[#0A6B53] dark:[&_input]:focus-visible:border-[#3FB950] [&_input]:focus-visible:ring-[3px] [&_input]:focus-visible:ring-[#0A6B53]/15 [&_input]:text-foreground [&_input]:transition-[border-color,box-shadow] [&_input]:duration-200"
                      />
                    </div>

                    <Button
                      type="submit"
                      className="w-full h-11 rounded-xl font-extrabold text-sm bg-[#0A6B53] hover:bg-[#085743] dark:bg-[#15803D] text-white active:scale-[0.985] transition-all duration-150"
                      disabled={resetPassword.isPending}
                    >
                      {resetPassword.isPending ? ACTION_LABELS.saving : ACTION_LABELS.save}
                    </Button>
                  </>
                )}
              </motion.form>
            ) : (
              <motion.div
                key="step-otp"
                custom={stepDirection}
                variants={stepVariants}
                initial="enter"
                animate="center"
                exit="exit"
                transition={{ duration: 0.22, ease: APPLE_EASE }}
              >
                <Suspense
                  fallback={
                    <div className="flex items-center justify-center p-6">
                      <span className="size-5 border-2 border-muted border-t-[#0A6B53] rounded-full animate-spin" />
                    </div>
                  }
                >
                  <TwoFactorForm
                    ticket={ticket}
                    onSuccess={async (data) => {
                      await finishLogin(data);
                    }}
                    onError={(err) => setError(err)}
                    onBack={backToCredentials}
                    onExpired={() => {
                      backToCredentials();
                    }}
                  />
                </Suspense>
              </motion.div>
            )}
          </AnimatePresence>
        </motion.div>
      </motion.div>
    </main>
  );
}
