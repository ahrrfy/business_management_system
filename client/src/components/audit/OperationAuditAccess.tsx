import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { trpc } from "@/lib/trpc";
import { AUDIT_LOGS_GATE, canSeeGate } from "@/lib/navVisibility";
import type { OperationPolicy } from "@shared/operationPermissions";
import { History } from "lucide-react";
import { Link, useLocation } from "wouter";

/**
 * مدخل مباشر لسجلّ حركات الشاشة الحالية — يُحقَن في شريط رأس الشريط الجانبي والعلوي
 * بدلاً من الزر العائم السفلي الذي كان يتصادم مع أزرار ترقيم الصفحات والتذييل.
 */
export function OperationAuditAccess() {
  const me = trpc.auth.me.useQuery();
  const [location] = useLocation();
  const [slots, setSlots] = useState<HTMLElement[]>([]);
  const screenPath = location.split("?", 1)[0] || "/";

  const operationPolicy =
    !me.data?.isOwner &&
    (me.data as { operationPolicyEnabled?: boolean })?.operationPolicyEnabled
      ? (me.data as { resolvedOperationPolicy?: OperationPolicy })
          .resolvedOperationPolicy
      : null;
  const allowed =
    !!me.data &&
    (me.data.isOwner === true ||
      canSeeGate(AUDIT_LOGS_GATE, me.data.role, null, operationPolicy));

  useEffect(() => {
    if (typeof document === "undefined" || !allowed || screenPath === "/audit") return;
    const syncSlots = () => {
      const found = Array.from(
        document.querySelectorAll<HTMLElement>("[data-audit-header-slot]"),
      );
      setSlots((prev) =>
        prev.length === found.length && prev.every((el, i) => el === found[i])
          ? prev
          : found,
      );
    };
    syncSlots();
    const obs = new MutationObserver(syncSlots);
    obs.observe(document.body, { childList: true, subtree: true });
    return () => obs.disconnect();
  }, [screenPath, allowed]);

  if (!allowed || screenPath === "/audit") return null;

  const btn = (
    <Link
      href={`/audit?screenPath=${encodeURIComponent(screenPath)}`}
      aria-label="عرض سجل حركات الشاشة الحالية"
      title="سجلّ حركات الشاشة الحالية"
      className="inline-flex size-7 items-center justify-center rounded-md text-current opacity-80 transition-colors hover:bg-black/10 dark:hover:bg-white/10 hover:opacity-100"
    >
      <History aria-hidden className="size-4" />
    </Link>
  );

  if (slots.length === 0) return null;
  return (
    <>
      {slots.map((slot, i) => createPortal(<span key={i}>{btn}</span>, slot))}
    </>
  );
}
