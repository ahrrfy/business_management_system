// حالة فارغة بنّاءة — بديل عن «لا بيانات» العدائية (§٢.٥).
// تعرض مشهد Nano Banana ثلاثي الأبعاد + عنوان + وصف + زرّ إجراء اختياري («أضف أوّل…»).
import * as React from "react";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Link } from "wouter";
import type { LucideIcon } from "lucide-react";

type EmptyStateProps = {
  icon?: LucideIcon;
  visualSrc?: string;
  title: string;
  description?: string;
  /** زرّ إجراء — إمّا رابط (href) أو نقرة (onClick). */
  actionLabel?: string;
  actionHref?: string;
  onAction?: () => void;
};

const FILTER_MISMATCH_RE = /لا نتائج|مطابق|لبحثك|فلتر|لم يُعثَر|غير موجود/;
const CART_OR_CATALOG_RE = /سلة|منتج|أصناف|فواتير/;

function pickEmptyVisual(title: string, description?: string): string {
  const combined = `${title} ${description ?? ""}`;
  if (FILTER_MISMATCH_RE.test(combined)) return "/visuals/route-compass.webp";
  if (CART_OR_CATALOG_RE.test(combined)) return "/visuals/empty-cart.webp";
  return "/visuals/all-clear.webp";
}

export function EmptyState({ visualSrc, title, description, actionLabel, actionHref, onAction }: EmptyStateProps) {
  const action = actionLabel ? (
    actionHref ? (
      <Link href={actionHref}><Button>{actionLabel}</Button></Link>
    ) : (
      <Button onClick={onAction}>{actionLabel}</Button>
    )
  ) : null;
  const resolvedVisualSrc = visualSrc ?? pickEmptyVisual(title, description);

  return (
    <Empty role="status" aria-live="polite" className="py-10">
      <EmptyHeader>
        <EmptyMedia>
          <img
            src={resolvedVisualSrc}
            alt=""
            aria-hidden
            width={80}
            height={80}
            decoding="async"
            draggable={false}
            className="size-20 object-contain mx-auto drop-shadow-sm"
          />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        {description && <EmptyDescription>{description}</EmptyDescription>}
      </EmptyHeader>
      {action && <EmptyContent>{action}</EmptyContent>}
    </Empty>
  );
}
