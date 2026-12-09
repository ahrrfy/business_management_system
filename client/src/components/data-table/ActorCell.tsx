import { cn } from "@/lib/utils";
import { Bot, Cpu, Globe, UserRound } from "lucide-react";
import * as React from "react";

export type OperationActor = {
  userId?: number | null;
  name?: string | null;
  at?: string | Date | null;
  source?: "user" | "system" | "external" | "device" | "platform" | "legacy";
};

export function actorLabel(actor: OperationActor | null | undefined): string {
  if (!actor) return "غير موثّق";
  if (actor.name?.trim()) return actor.name.trim();
  if (actor.source === "system") return "النظام";
  if (actor.source === "external") return "جهة خارجية";
  if (actor.source === "device") return "جهاز";
  if (actor.source === "platform") return "مدير المنصّة";
  if (actor.userId != null) return `مستخدم #${actor.userId}`;
  return actor.source === "legacy" ? "بيانات قديمة" : "غير موثّق";
}

/** عرض موحّد لمن قام بالعملية؛ لا يخفي السجلات القديمة خلف شرطة مبهمة ويعزل اتجاه النص عند الاقتطاع. */
export function ActorCell({ actor, className }: { actor: OperationActor | null | undefined; className?: string }) {
  const label = actorLabel(actor);
  const Icon =
    actor?.source === "system"
      ? Bot
      : actor?.source === "external"
        ? Globe
        : actor?.source === "device"
          ? Cpu
          : UserRound;
  return (
    <span className={cn("inline-flex max-w-44 items-center gap-1.5 text-start", className)} title={label}>
      <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <bdi className="truncate">{label}</bdi>
    </span>
  );
}
