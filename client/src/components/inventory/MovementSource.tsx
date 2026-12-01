import { fmtDateTime } from "@/lib/date";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import { formatQuantity } from "@/lib/money";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { Link } from "wouter";

type Source = NonNullable<
  RouterOutputs["inventory"]["movementsRich"]["rows"][number]["stocktakeSource"]
>;

function fmtSigned(n: number): string {
  if (n > 0) return `+${formatQuantity(n)}`;
  if (n < 0) return `−${formatQuantity(Math.abs(n))}`;
  return formatQuantity(0);
}

export function movementSourceLabel(source: Source): string {
  return source.sessionType === "OPENING"
    ? "رصيد آلي من اعتماد الجرد الافتتاحي"
    : "تسوية آلية من اعتماد الجرد";
}

export function movementDecisionLabel(source: Source): string {
  return source.autoApplied === true
    ? "تلقائي"
    : (source.decidedByName ?? "غير مسجّل");
}

export function movementEquationParts(source: Source): string[] {
  const parts: string[] = [];
  if (source.countedQty != null) {
    const atStr = source.countedAt ? ` (${fmtDateTime(source.countedAt)})` : "";
    parts.push(`العد الفعلي: ${formatQuantity(source.countedQty)}${atStr}`);
  }
  if (source.netAfterCount != null && source.netAfterCount !== 0) {
    parts.push(`حركات بين العد والاعتماد: ${fmtSigned(source.netAfterCount)}`);
  }
  if (source.bookBeforeAdjust != null && source.finalQty != null) {
    parts.push(
      `التسوية الدفترية: من ${formatQuantity(source.bookBeforeAdjust)} إلى ${formatQuantity(source.finalQty)}`,
    );
  }
  return parts;
}

/** One description for the screen, copied value, Excel and printed report. */
export function movementSourceText(source: Source): string {
  const eqParts = movementEquationParts(source);
  const eqSuffix = eqParts.length ? ` · ${eqParts.join(" · ")}` : "";
  return `${movementSourceLabel(source)} ${source.code}${eqSuffix} · المعتمد النهائي: ${source.approvedByName ?? "غير مسجّل"} · العادّ: ${source.countedByName ?? "غير مسجّل"} · قرار الفرق: ${movementDecisionLabel(source)}`;
}

export function MovementSource({ source }: { source: Source }) {
  const me = trpc.auth.me.useQuery();
  const legacyAllowed =
    me.data?.isOwner === true ||
    ["admin", "manager", "warehouse"].includes(me.data?.role ?? "");
  const canOpen = canLifecycleOperation(
    me.data,
    "stocktakes.get",
    legacyAllowed,
  );
  return (
    <div className="space-y-0.5 text-xs">
      <div>{movementSourceLabel(source)}</div>
      {canOpen ? (
        <Link
          href={`/inventory?tab=stocktakes&focus=${source.sessionId}`}
          className="text-primary underline underline-offset-2"
        >
          {source.code}
        </Link>
      ) : (
        <span>{source.code}</span>
      )}
      {source.countedQty != null && (
        <div className="text-foreground">
          العد الفعلي:{" "}
          <span className="font-semibold tabular-nums" dir="ltr">
            {formatQuantity(source.countedQty)}
          </span>
          {source.countedAt && (
            <span className="text-muted-foreground">
              {" "}
              ({fmtDateTime(source.countedAt)})
            </span>
          )}
        </div>
      )}
      {source.netAfterCount != null && source.netAfterCount !== 0 && (
        <div className="font-medium text-[var(--sem-info)]">
          حركات بين العد والاعتماد:{" "}
          <span className="tabular-nums" dir="ltr">
            {fmtSigned(source.netAfterCount)}
          </span>
        </div>
      )}
      {source.bookBeforeAdjust != null && source.finalQty != null && (
        <div className="text-muted-foreground">
          التسوية الدفترية: من{" "}
          <span className="font-medium tabular-nums" dir="ltr">
            {formatQuantity(source.bookBeforeAdjust)}
          </span>{" "}
          إلى{" "}
          <span className="font-medium tabular-nums" dir="ltr">
            {formatQuantity(source.finalQty)}
          </span>
        </div>
      )}
      <div className="text-muted-foreground">
        المعتمد النهائي: {source.approvedByName ?? "غير مسجّل"}
      </div>
      <div className="text-muted-foreground">
        العادّ: {source.countedByName ?? "غير مسجّل"}
      </div>
      <div className="text-muted-foreground">
        قرار الفرق: {movementDecisionLabel(source)}
      </div>
    </div>
  );
}
