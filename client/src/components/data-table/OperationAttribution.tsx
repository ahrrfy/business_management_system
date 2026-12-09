import {
  ActorCell,
  actorLabel,
  type OperationActor,
} from "@/components/data-table/ActorCell";
import { fmtDateTime } from "@/lib/date";
import { cn } from "@/lib/utils";
import { Clock3, ExternalLink, FilePenLine } from "lucide-react";
import * as React from "react";
import { Link } from "wouter";

export type OperationSubject = {
  type?: string | null;
  label?: string | null;
  id?: string | number | null;
  displayId?: string | null;
  fullLabel?: string | null;
  href?: string | null;
};

/** العقد البصري الموحد: من قام، ماذا فعل، على ماذا، ومتى. */
export type OperationAttribution = {
  actor: OperationActor | null | undefined;
  action: {
    code?: string | null;
    label: string;
    category?: string | null;
  };
  subject?: OperationSubject | null;
  at?: string | Date | null;
  atFormatted?: string | null;
};

export function operationActionLabel(operation: OperationAttribution): string {
  return (
    operation.action.label.trim() ||
    operation.action.code?.trim() ||
    "عملية غير مسمّاة"
  );
}

export function operationSubjectLabel(
  subject: OperationSubject | null | undefined,
): string {
  if (!subject) return "هدف غير محدد";
  if (subject.fullLabel?.trim()) return subject.fullLabel.trim();
  const label = subject.label?.trim() || subject.type?.trim() || "سجل";
  return subject.id == null || String(subject.id).trim() === ""
    ? label
    : `${label} #${String(subject.id).trim()}`;
}

export function operationTimeLabel(
  at: OperationAttribution["at"],
  atFormatted?: string | null,
): string {
  if (atFormatted?.trim()) return atFormatted.trim();
  return at ? fmtDateTime(at) : "وقت غير موثّق";
}

export function OperationActionCell({
  operation,
}: {
  operation: OperationAttribution;
}) {
  const label = operationActionLabel(operation);
  const category = operation.action.category?.trim();
  return (
    <div
      className="flex max-w-56 items-start gap-1.5 text-start"
      title={label}
    >
      <FilePenLine
        aria-hidden
        className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
      />
      <div className="min-w-0">
        <span className="block whitespace-normal leading-snug font-medium text-foreground [overflow-wrap:anywhere]">
          {label}
        </span>
        {category && (
          <span className="mt-0.5 block text-[11px] leading-tight text-muted-foreground">
            {category}
          </span>
        )}
      </div>
    </div>
  );
}

export function OperationSubjectCell({
  subject,
}: {
  subject: OperationSubject | null | undefined;
}) {
  const fullTitle = operationSubjectLabel(subject);
  const typeLabel =
    subject?.label?.trim() || subject?.type?.trim() || "هدف غير محدد";
  const hasStructuredDisplay =
    subject != null &&
    (subject.fullLabel !== undefined || subject.displayId !== undefined);
  const displayRef = hasStructuredDisplay
    ? subject?.displayId?.trim() || null
    : subject?.id != null && String(subject.id).trim() !== ""
      ? String(subject.id).trim()
      : null;
  const isPureNumericRef = displayRef != null && /^\d+$/.test(displayRef);
  const primaryText =
    displayRef == null && subject?.fullLabel?.trim()
      ? subject.fullLabel.trim()
      : typeLabel;

  const inner = (
    <span className="block min-w-0 whitespace-normal leading-snug [overflow-wrap:anywhere]">
      <span>{primaryText}</span>
      {displayRef && (
        <>
          {" "}
          {isPureNumericRef ? (
            <bdi
              dir="ltr"
              className="font-mono text-xs font-medium text-muted-foreground"
            >
              #{displayRef}
            </bdi>
          ) : (
            <bdi className="text-xs font-medium text-muted-foreground">
              ({displayRef})
            </bdi>
          )}
        </>
      )}
    </span>
  );

  if (subject?.href) {
    return (
      <Link
        href={subject.href}
        onClick={(e) => e.stopPropagation()}
        title={`فتح السجل: ${fullTitle}`}
        className="group/subj inline-flex max-w-56 items-start gap-1 text-start text-primary underline-offset-2 hover:underline"
      >
        {inner}
        <ExternalLink
          aria-hidden
          className="mt-0.5 size-3 shrink-0 opacity-70 transition-opacity group-hover/subj:opacity-100"
        />
      </Link>
    );
  }

  return (
    <div className="max-w-56 text-start" title={fullTitle}>
      {inner}
    </div>
  );
}

export function OperationTimeCell({
  at,
  atFormatted,
}: {
  at: OperationAttribution["at"];
  atFormatted?: string | null;
}) {
  const label = operationTimeLabel(at, atFormatted);
  return (
    <span
      className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium tabular-nums"
      title={label}
    >
      <Clock3 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <bdi dir="ltr">{label}</bdi>
    </span>
  );
}

/** عرض مدمج للجداول التشغيلية العريضة؛ يحافظ على ترابط المعلومات داخل خلية واحدة بسطرين مضغوطين. */
export function OperationAttributionCell({
  operation,
  className,
}: {
  operation: OperationAttribution;
  className?: string;
}) {
  const action = operationActionLabel(operation);
  const subject = operationSubjectLabel(operation.subject);
  const time = operationTimeLabel(operation.at, operation.atFormatted);
  const title = `من قام: ${actorLabel(operation.actor)}\nماذا فعل: ${action}\nعلى ماذا: ${subject}\nمتى: ${time}`;
  return (
    <div
      className={cn("min-w-44 space-y-0.5 text-start", className)}
      title={title}
      aria-label={title.replaceAll("\n", "، ")}
    >
      <div className="flex min-w-0 items-center justify-between gap-1.5">
        <ActorCell actor={operation.actor} className="max-w-40 font-semibold text-xs" />
        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
          <Clock3 aria-hidden className="size-3 shrink-0" />
          <bdi dir="ltr">{time}</bdi>
        </span>
      </div>
      <div className="flex min-w-0 items-center gap-1 text-xs leading-tight text-muted-foreground">
        <FilePenLine aria-hidden className="size-3 shrink-0" />
        <bdi className="truncate">{action}</bdi>
        <span aria-hidden>·</span>
        <bdi className="truncate">{subject}</bdi>
      </div>
    </div>
  );
}
