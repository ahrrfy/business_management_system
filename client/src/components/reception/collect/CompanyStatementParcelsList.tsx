import type { Dispatch, SetStateAction } from "react";
import { CheckSquare, MapPin, Phone, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { D, fmt } from "@/lib/money";
import {
  shipmentStatementCandidates,
  statementClaimSnapshot,
  statementQueueRemaining,
  type CompanyStatementQueueCandidate,
  type StatementDecision,
} from "@/components/delivery/companyStatementQueue";
import { mergeDisplayedSelection } from "@/lib/deliveryOperations";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { deliverySourceView } from "@shared/deliverySource";
import type { OpenConsignmentRow } from "./collectTypesAndHelpers";

export interface CompanyStatementParcelsListProps {
  statementRows: OpenConsignmentRow[];
  displayedStatementRows: OpenConsignmentRow[];
  displayedStatementGroups: CompanyStatementQueueCandidate[];
  openConsStillLoading: boolean;
  statementBusy: boolean;
  parcelFilter: string;
  setParcelFilter: Dispatch<SetStateAction<string>>;
  selectedStatementLines: Record<number, boolean>;
  setSelectedStatementLines: Dispatch<SetStateAction<Record<number, boolean>>>;
  setStatementAmounts: Dispatch<SetStateAction<Record<number, string>>>;
  setClaimSnapshots: Dispatch<SetStateAction<Record<number, string>>>;
  setStatementDecisions: Dispatch<SetStateAction<Record<number, StatementDecision>>>;
  setStatementQueueIds: Dispatch<SetStateAction<number[]>>;
  releaseStatementGroupKeys: (
    rowsToRelease: ReadonlyArray<{ id: number; shipmentLeaderConsignmentId?: number | null }>,
  ) => void;
}

export function CompanyStatementParcelsList({
  statementRows,
  displayedStatementRows,
  displayedStatementGroups,
  openConsStillLoading,
  statementBusy,
  parcelFilter,
  setParcelFilter,
  selectedStatementLines,
  setSelectedStatementLines,
  setStatementAmounts,
  setClaimSnapshots,
  setStatementDecisions,
  setStatementQueueIds,
  releaseStatementGroupKeys,
}: CompanyStatementParcelsListProps) {
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-bold text-muted-foreground">
          الطرود المفتوحة للشركة ({statementRows.length})
        </h3>
        <div className="flex gap-2">
          <Button
            variant="ghost"
            size="sm"
            className="text-xs h-7 font-bold"
            disabled={openConsStillLoading || statementBusy || displayedStatementRows.length === 0}
            onClick={() => {
              setClaimSnapshots((cur) => ({
                ...cur,
                ...Object.fromEntries(
                  displayedStatementGroups
                    .filter((row) => !selectedStatementLines[row.id])
                    .map((row) => [row.id, statementClaimSnapshot(row)]),
                ),
              }));
              setSelectedStatementLines((cur) =>
                mergeDisplayedSelection(cur, displayedStatementGroups, () => true),
              );
              setStatementAmounts((cur) =>
                mergeDisplayedSelection(
                  cur,
                  displayedStatementGroups,
                  (id) =>
                    cur[id] ??
                    statementQueueRemaining(
                      statementRows.find((row) => row.id === id) as CompanyStatementQueueCandidate,
                    ).toFixed(2),
                ),
              );
              setStatementQueueIds((cur) =>
                Array.from(new Set([...cur, ...displayedStatementGroups.map((row) => row.id)])),
              );
            }}
          >
            تحديد النتائج المعروضة ({displayedStatementRows.length})
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="text-xs h-7 font-bold text-muted-foreground"
            disabled={statementBusy}
            onClick={() => {
              releaseStatementGroupKeys(displayedStatementGroups);
              const visible = new Set(displayedStatementGroups.map((row) => row.id));
              setStatementDecisions((cur) =>
                Object.fromEntries(Object.entries(cur).filter(([id]) => !visible.has(Number(id)))),
              );
              setSelectedStatementLines((cur) =>
                mergeDisplayedSelection(cur, displayedStatementGroups, () => false),
              );
              setStatementQueueIds((cur) => cur.filter((id) => !visible.has(id)));
            }}
          >
            إلغاء تحديد المعروض
          </Button>
        </div>
      </div>

      {statementRows.length > 0 && (
        <div className="relative">
          <UnifiedSearchInput
            value={parcelFilter}
            onChange={setParcelFilter}
            placeholder="بحث برقم الهاتف، اسم الزبون، رقم الفاتورة أو الإرسالية…"
            aria-label="تصفية طرود كشف الشركة"
            size="compact"
          />
          <p className="mt-1 text-xs text-muted-foreground">
            المعروض: {displayedStatementRows.length} من {statementRows.length} · التحديد خارج نتائج البحث محفوظ ويشمله تأكيد الكشف.
          </p>
        </div>
      )}

      {statementRows.length === 0 ? (
        <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
          لا توجد طرود مفتوحة لهذه الشركة
        </div>
      ) : displayedStatementRows.length === 0 ? (
        <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
          لا توجد نتائج مطابقة للبحث &ldquo;{parcelFilter}&rdquo;
        </div>
      ) : (
        <div className="space-y-2">
          {displayedStatementRows.map((row) => {
            const cod = statementQueueRemaining(row as CompanyStatementQueueCandidate);
            const isSelected = !!selectedStatementLines[row.id];
            const r = row as {
              customerPhone?: string | null;
              recipientPhone?: string | null;
              address?: string | null;
              deliveryAddress?: string | null;
            };
            const phone = r.customerPhone ?? r.recipientPhone;
            const address = r.address ?? r.deliveryAddress;
            const extraTotal = (row as { extraTotal?: string | number | null }).extraTotal;
            return (
              <div
                key={row.id}
                onClick={() => {
                  if (statementBusy) return;
                  const members = shipmentStatementCandidates(statementRows, row.id);
                  const memberIds = new Set(members.map((member) => member.id));
                  if (isSelected) {
                    releaseStatementGroupKeys(members);
                    setStatementDecisions((cur) =>
                      Object.fromEntries(Object.entries(cur).filter(([id]) => !memberIds.has(Number(id)))),
                    );
                    setSelectedStatementLines((cur) => ({
                      ...cur,
                      ...Object.fromEntries(members.map((member) => [member.id, false])),
                    }));
                    setStatementQueueIds((ids) => ids.filter((id) => !memberIds.has(id)));
                    return;
                  }
                  setClaimSnapshots((cur) => ({
                    ...cur,
                    ...Object.fromEntries(
                      members
                        .filter((member) => !selectedStatementLines[member.id])
                        .map((member) => [member.id, statementClaimSnapshot(member)]),
                    ),
                  }));
                  setSelectedStatementLines((cur) => ({
                    ...cur,
                    ...Object.fromEntries(members.map((member) => [member.id, true])),
                  }));
                  setStatementAmounts((cur) => ({
                    ...cur,
                    ...Object.fromEntries(
                      members
                        .filter((member) => !selectedStatementLines[member.id])
                        .map((member) => [member.id, statementQueueRemaining(member).toFixed(2)]),
                    ),
                  }));
                  setStatementQueueIds((ids) => Array.from(new Set([...ids, ...Array.from(memberIds)])));
                }}
                className={cn(
                  "flex items-center justify-between gap-3 rounded-xl border p-3 cursor-pointer transition-colors shadow-xs",
                  isSelected ? "border-primary bg-primary/5" : "bg-background hover:bg-muted/20",
                )}
              >
                <div className="flex items-center gap-3">
                  <div className="shrink-0 text-primary">
                    {isSelected ? (
                      <CheckSquare className="size-5" />
                    ) : (
                      <Square className="size-5 text-muted-foreground" />
                    )}
                  </div>
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-extrabold text-sm">{deliverySourceView(row).reference}</span>
                      <span className="text-xs text-muted-foreground font-mono">{row.consignmentNumber}</span>
                      {(row.shipmentInvoiceCount ?? 0) > 1 && (
                        <Badge variant="outline" className="text-[11px] font-bold tabular-nums">
                          شحنة · {row.shipmentInvoiceCount} فواتير
                        </Badge>
                      )}
                      {D(extraTotal ?? 0).gt(0) && (
                        <Badge variant="secondary" className="text-[11px] font-bold tabular-nums">
                          أجور إضافية: {fmt(String(extraTotal ?? 0))} د.ع
                        </Badge>
                      )}
                      {(row.externalTrackingRef ?? row.shipmentTrackingRef) && (
                        <span className="text-xs font-bold text-primary font-mono" dir="ltr">
                          {row.externalTrackingRef ?? row.shipmentTrackingRef}
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1">
                      {row.customerName && (
                        <span>
                          الزبون: <strong className="text-foreground">{row.customerName}</strong>
                        </span>
                      )}
                      {phone && (
                        <span className="inline-flex items-center gap-1 font-mono" dir="ltr">
                          <Phone className="size-3 text-muted-foreground" />
                          <span className="text-foreground font-semibold">{phone}</span>
                        </span>
                      )}
                      {address && (
                        <span className="inline-flex items-center gap-1">
                          <MapPin className="size-3 text-muted-foreground shrink-0" />
                          <span className="text-foreground truncate max-w-[200px]" title={address}>
                            {address}
                          </span>
                        </span>
                      )}
                      {row.orderTotal != null && (
                        <span>
                          قيمة الفاتورة:{" "}
                          <strong className="text-foreground tabular-nums">
                            {fmt(String(row.orderTotal))} د.ع
                          </strong>
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <div className="text-end">
                  <span className="text-xs text-muted-foreground block">المتبقي للتوريد (الدفع عند الاستلام)</span>
                  <span className="font-extrabold text-sm tabular-nums text-foreground">
                    {fmt(cod.toFixed(2))} د.ع
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
