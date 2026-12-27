import { motion, AnimatePresence, useReducedMotion } from "framer-motion";
import { CheckCircle2, ShieldCheck } from "lucide-react";
import { useEffect } from "react";
import { fmtDate, fmtTime } from "@/lib/date";

export interface DigitalStampOverlayProps {
  isOpen: boolean;
  onClose: () => void;
  title?: string;
  subtitle?: string;
  referenceNumber?: string;
  actorName?: string;
  variant?: "approved" | "completed" | "audited";
  durationMs?: number;
}

export function DigitalStampOverlay({
  isOpen,
  onClose,
  title = "مُعتمَد رسمياً",
  subtitle = "مكتبة ومطبعة العربية",
  referenceNumber,
  actorName,
  variant = "approved",
  durationMs = 2400,
}: DigitalStampOverlayProps) {
  const reduceMotion = Boolean(useReducedMotion());

  useEffect(() => {
    if (!isOpen) return;
    const timer = setTimeout(() => {
      onClose();
    }, durationMs);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isOpen, durationMs, onClose]);

  const isGreen = variant === "approved" || variant === "completed";
  const primaryColor = isGreen ? "var(--sem-pos)" : "var(--sem-info)";
  const bgBadge = isGreen
    ? "color-mix(in oklch, var(--card) 92%, var(--sem-pos-bg))"
    : "color-mix(in oklch, var(--card) 92%, var(--sem-info-bg))";
  const borderColor = isGreen ? "var(--sem-pos)" : "var(--sem-info)";

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          role="status"
          aria-live="polite"
          aria-label={`${title} — ${subtitle}`}
          initial={reduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={reduceMotion ? { opacity: 1 } : { opacity: 0 }}
          onClick={onClose}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 9999,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "var(--pos-overlay, rgba(15, 23, 42, 0.45))",
            backdropFilter: "blur(4px)",
            cursor: "pointer",
            direction: "rtl",
            fontFamily: "'Cairo', system-ui, sans-serif",
          }}
        >
          {/* الختم الرقمي الدائري المنطبع بقوة */}
          <motion.div
            initial={reduceMotion ? false : { scale: 2.5, rotate: -25, opacity: 0 }}
            animate={{ scale: 1, rotate: -8, opacity: 1 }}
            exit={reduceMotion ? { opacity: 0 } : { scale: 0.85, opacity: 0 }}
            transition={
              reduceMotion
                ? { duration: 0 }
                : {
                    type: "spring",
                    stiffness: 440,
                    damping: 35,
                    mass: 0.85,
                  }
            }
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "relative",
              width: 264,
              height: 264,
              borderRadius: "50%",
              border: `5px double ${borderColor}`,
              boxShadow: `0 0 0 4px color-mix(in oklch, ${borderColor} 18%, transparent), 0 20px 40px rgba(0, 0, 0, 0.35)`,
              background: bgBadge,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              padding: 16,
              textAlign: "center",
              color: primaryColor,
              userSelect: "none",
            }}
          >
            {/* الحلقة الداخلية المنقطة */}
            <div
              style={{
                position: "absolute",
                inset: 8,
                borderRadius: "50%",
                border: `1.5px dashed ${borderColor}`,
                pointerEvents: "none",
              }}
            />

            <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 4 }}>
              {isGreen ? (
                <CheckCircle2 aria-hidden size={22} strokeWidth={2.5} />
              ) : (
                <ShieldCheck aria-hidden size={22} strokeWidth={2.5} />
              )}
              <span style={{ fontSize: 12, fontWeight: 800, letterSpacing: "0.02em" }}>
                {subtitle}
              </span>
            </div>

            <div
              style={{
                fontSize: 22,
                fontWeight: 900,
                lineHeight: 1.1,
                letterSpacing: "0.04em",
                margin: "4px 0",
                textTransform: "uppercase",
                borderTop: `2px solid ${borderColor}`,
                borderBottom: `2px solid ${borderColor}`,
                padding: "4px 16px",
                width: "90%",
              }}
            >
              {title}
            </div>

            {referenceNumber && (
              <div
                style={{
                  fontSize: 12,
                  fontFamily: "monospace",
                  fontWeight: 800,
                  marginTop: 6,
                  color: "var(--foreground)",
                  direction: "ltr",
                }}
              >
                {referenceNumber}
              </div>
            )}

            {actorName && (
              <div style={{ fontSize: 12, fontWeight: 700, color: "var(--muted-foreground)", marginTop: 4 }}>
                المعتمِد: {actorName}
              </div>
            )}

            <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 2 }} className="tabular-nums">
              {fmtDate(new Date())} • {fmtTime(new Date())}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
