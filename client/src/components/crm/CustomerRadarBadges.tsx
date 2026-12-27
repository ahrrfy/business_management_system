/**
 * رادار الكاشير والعملاء — شارات فورية مميزة (Customer Radar Badges)
 * يُظهر الشارات التشغيلية للزبائن في الكاشير والاستقبال والملف الشامل للزبون.
 *
 * صفر إيموجي — يعتمد أيقونات lucide-react حصراً (حارس check:emoji).
 */

import {
  Crown,
  AlertTriangle,
  AlertCircle,
  History,
  Star,
  Award,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { trpc } from "@/lib/trpc";

export interface CustomerRadarBadgesProps {
  customerId?: number | null;
  badges?: {
    isVip?: boolean;
    frequentCustomer?: boolean;
    isNearCreditLimit?: boolean;
    isOverCreditLimit?: boolean;
    hasOpenComplaint?: boolean;
    hasPreviousComplaint?: boolean;
    eligibleForGoogleReview?: boolean;
  } | null;
  className?: string;
  size?: "sm" | "default";
  compact?: boolean;
  onClick?: () => void;
}

export function CustomerRadarBadges({
  customerId,
  badges: badgesProp,
  className = "flex flex-wrap items-center gap-1.5",
  size = "default",
  compact,
  onClick,
}: CustomerRadarBadgesProps) {
  const dossierQuery = trpc.customers.dossier360.useQuery(
    { customerId: customerId! },
    {
      enabled: !badgesProp && customerId != null && customerId > 0,
      staleTime: 60_000,
    },
  );

  const badges = badgesProp ?? dossierQuery.data?.metrics?.badges;
  if (!badges) return null;

  const effectiveSize = compact ? "sm" : size;
  const iconSize = effectiveSize === "sm" ? "size-3" : "size-3.5";
  const badgeCls =
    effectiveSize === "sm" ? "px-1.5 py-0.5 text-2xs" : "px-2 py-0.5 text-xs";
  const interactiveCls = onClick
    ? "cursor-pointer hover:opacity-85 transition-opacity"
    : "";

  return (
    <div
      className={`${className} ${interactiveCls}`}
      onClick={onClick}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={onClick ? (e) => e.key === "Enter" && onClick() : undefined}
    >
      {badges.isVip && (
        <Badge
          variant="secondary"
          className={`${badgeCls} bg-[var(--sem-warn-bg)] text-[var(--sem-warn)] border-[var(--sem-warn)]/40 font-semibold gap-1 inline-flex items-center`}
        >
          <Crown
            aria-hidden
            className={`${iconSize} text-[var(--sem-warn)] shrink-0`}
          />
          <span>زبون VIP مميز</span>
        </Badge>
      )}

      {badges.isOverCreditLimit && (
        <Badge
          variant="destructive"
          className={`${badgeCls} gap-1 inline-flex items-center font-medium`}
        >
          <AlertTriangle aria-hidden className={`${iconSize} shrink-0`} />
          <span>تجاوز سقف الدين</span>
        </Badge>
      )}

      {!badges.isOverCreditLimit && badges.isNearCreditLimit && (
        <Badge
          variant="secondary"
          className={`${badgeCls} bg-[var(--sem-warn-bg)] text-[var(--sem-warn)] border-[var(--sem-warn)]/40 gap-1 inline-flex items-center`}
        >
          <AlertCircle aria-hidden className={`${iconSize} shrink-0`} />
          <span>قارب سقف الائتمان</span>
        </Badge>
      )}

      {badges.hasOpenComplaint && (
        <Badge
          variant="destructive"
          className={`${badgeCls} gap-1 inline-flex items-center font-medium`}
        >
          <AlertCircle aria-hidden className={`${iconSize} shrink-0`} />
          <span>شكوى جودة مفتوحة</span>
        </Badge>
      )}

      {!badges.hasOpenComplaint && badges.hasPreviousComplaint && (
        <Badge
          variant="outline"
          className={`${badgeCls} text-muted-foreground border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/50 gap-1 inline-flex items-center`}
        >
          <History
            aria-hidden
            className={`${iconSize} text-[var(--sem-warn)] shrink-0`}
          />
          <span>عتب سابق مسجل</span>
        </Badge>
      )}

      {badges.eligibleForGoogleReview && (
        <Badge
          variant="secondary"
          className={`${badgeCls} bg-[var(--sem-pos-bg)] text-[var(--sem-pos)] border-[var(--sem-pos)]/40 gap-1 inline-flex items-center`}
        >
          <Star
            aria-hidden
            className={`${iconSize} text-[var(--sem-pos)] fill-[var(--sem-pos)] shrink-0`}
          />
          <span>مرشح لتقييم خرائط Google</span>
        </Badge>
      )}

      {!badges.isVip && badges.frequentCustomer && (
        <Badge
          variant="outline"
          className={`${badgeCls} text-[var(--sem-info)] border-[var(--sem-info)]/40 bg-[var(--sem-info-bg)]/50 gap-1 inline-flex items-center`}
        >
          <Award aria-hidden className={`${iconSize} text-[var(--sem-info)] shrink-0`} />
          <span>زبون متكرر</span>
        </Badge>
      )}
    </div>
  );
}
