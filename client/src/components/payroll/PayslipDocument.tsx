import { CheckCircle2, Clock, Info, ShieldCheck } from "lucide-react";
import { CASH_BUCKET_LABELS, type PayslipDto } from "@shared/hr";
import { paymentMethodProse } from "@shared/terms";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fmtDate } from "@/lib/date";
import { iqd } from "@/lib/hr/ui";
import { D } from "@/lib/money";
import { buildVisiblePayslipSections } from "@/lib/payrollPayslipBreakdown";

export interface PayslipDocumentProps {
  dto: PayslipDto;
}

function formatPayoutRailLabel(dto: PayslipDto): string | null {
  if (!dto.paymentMethod) return null;
  if (dto.paymentMethod === "CASH") {
    return dto.cashBucket === "TREASURY"
      ? `نقداً — ${CASH_BUCKET_LABELS.TREASURY}`
      : dto.cashBucket === "DRAWER"
        ? `نقداً — ${CASH_BUCKET_LABELS.DRAWER}`
        : "نقداً";
  }
  return paymentMethodProse(dto.paymentMethod);
}

export function PayslipDocument({ dto }: PayslipDocumentProps) {
  const vm = buildVisiblePayslipSections(dto);
  const railLabel = formatPayoutRailLabel(dto);
  const isSettledOrPaid = dto.statusKey === "paid" || dto.statusKey === "settled_zero_net";

  const statusBadgeCls =
    dto.statusKey === "paid" || dto.statusKey === "settled_zero_net"
      ? "badge-status-active"
      : dto.statusKey === "cancelled" || dto.statusKey === "reversed"
        ? "badge-status-cancelled"
        : dto.statusKey === "approved"
          ? "bg-primary/10 text-primary"
          : "badge-status-pending";

  return (
    <div className="space-y-3 text-sm" data-testid="payslip-document">
      <Card>
        <CardContent className="p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2.5">
            <div className="flex items-center gap-2.5">
              <img
                src="/logo.png"
                alt="شعار مكتبة ومطبعة العربية"
                className="h-9 w-auto shrink-0 object-contain"
              />
              <div>
                <div className="text-sm font-bold text-foreground">
                  مكتبة ومطبعة العربية — ورقة دفع راتب الموظف لشهر:{" "}
                  <span dir="ltr" className="tabular-nums">{dto.period}</span>
                </div>
                <div className="text-xs text-muted-foreground mt-0.5">
                  رقم المسيّر: <span dir="ltr" className="font-mono">PR-{dto.runId}</span>
                  {dto.accrualDate ? (
                    <>
                      {" · "}تاريخ الاستحقاق:{" "}
                      <span dir="ltr" className="tabular-nums">{fmtDate(dto.accrualDate)}</span>
                    </>
                  ) : null}
                </div>
              </div>
            </div>
            <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ${statusBadgeCls}`}>
              {isSettledOrPaid ? <CheckCircle2 aria-hidden className="size-3.5" /> : <Clock aria-hidden className="size-3.5" />}
              <span>{dto.statusLabel}</span>
            </span>
          </div>

          {vm.showZeroNetGreenBadge && (
            <div
              role="status"
              className="flex items-center gap-2 rounded-md border border-[var(--status-done,#059669)]/40 bg-[var(--status-done,#059669)]/10 px-3 py-2 text-xs font-semibold text-money-positive"
            >
              <ShieldCheck aria-hidden className="size-4 shrink-0" />
              <span>{vm.zeroNetBadgeLabel}</span>
              {dto.settledZeroNetAt && (
                <span className="ms-auto text-[11px] font-normal text-muted-foreground" dir="ltr">
                  {fmtDate(dto.settledZeroNetAt)}
                </span>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <div>
              <span className="text-muted-foreground block mb-0.5">الموظف</span>
              <span className="font-bold text-sm text-foreground">{dto.employeeName}</span>
            </div>
            <div>
              <span className="text-muted-foreground block mb-0.5">الفرع</span>
              <span className="font-medium">{dto.branchName || "—"}</span>
            </div>
            <div>
              <span className="text-muted-foreground block mb-0.5">الوظيفة / القسم</span>
              <span className="font-medium">{[dto.jobTitle, dto.department].filter(Boolean).join(" · ") || "—"}</span>
            </div>
            <div>
              <span className="text-muted-foreground block mb-0.5">التعاقد والدوام</span>
              <span className="font-medium">
                {dto.payType === "monthly" ? (
                  <>
                    راتب تعاقدي: <bdi dir="ltr" className="tabular-nums">{iqd(dto.contractSalary)}</bdi>
                    {D(dto.contractAllowances).gt(0) ? (
                      <>
                        {" · "}بدلات: <bdi dir="ltr" className="tabular-nums">{iqd(dto.contractAllowances)}</bdi>
                      </>
                    ) : null}
                  </>
                ) : (
                  <>
                    {dto.payTypeLabel}
                    {dto.workedHours && D(dto.workedHours).gt(0) ? ` (${dto.workedHours} ساعة)` : ""}
                  </>
                )}
                {dto.workedDays != null && dto.scheduledDays != null ? (
                  <span className="block text-[11px] text-muted-foreground">
                    الدوام: {dto.workedDays}/{dto.scheduledDays} يوم
                  </span>
                ) : null}
              </span>
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <Card>
          <CardContent className="p-4 space-y-2 text-xs">
            <div className="font-bold text-sm text-money-positive border-b pb-1.5">
              الاستحقاقات والإضافات (+)
            </div>
            {vm.earningRows.map((row) => (
              <div key={row.key} className="flex items-start justify-between gap-2 py-1 border-b border-dashed">
                <span className="text-foreground">{row.label}</span>
                <span className="font-semibold tabular-nums shrink-0" dir="ltr">{iqd(row.amount)} د.ع</span>
              </div>
            ))}
            <div className="flex items-center justify-between pt-2 border-t font-bold text-sm">
              <span>إجمالي الاستحقاقات</span>
              <span dir="ltr" className="tabular-nums">{iqd(dto.grossEarnedTotal)} د.ع</span>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4 space-y-2 text-xs">
            <div className="font-bold text-sm text-money-negative border-b pb-1.5">
              الاستقطاعات وتسوية السلف (−)
            </div>

            {vm.deductionRows.map((row) => (
              <div key={row.key} className="py-1 border-b border-dashed space-y-0.5">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-foreground">{row.label}</span>
                  <span className="font-semibold text-money-negative tabular-nums shrink-0" dir="ltr">
                    -{iqd(row.amount)} د.ع
                  </span>
                </div>
                {row.subNote && <div className="text-[11px] text-muted-foreground">{row.subNote}</div>}
              </div>
            ))}

            {!dto.penaltyDeductionKnown && (
              <p className="text-[11px] text-muted-foreground">تفصيل العقوبات لهذا المسير غير موثّق.</p>
            )}

            {vm.showAdvanceTable && (
              <div className="space-y-1.5 pt-1">
                <div className="font-semibold text-foreground">تسوية السلف والأقساط:</div>
                <div className="rounded-md border overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="text-xs">البيان ورقم السند</TableHead>
                        <TableHead className="text-xs text-end">الرصيد السابق</TableHead>
                        <TableHead className="text-xs text-end">المستقطع الآن</TableHead>
                        <TableHead className="text-xs text-end">المتبقي بذمتك</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {vm.advanceRows.map((adv) => (
                        <TableRow key={adv.advanceId}>
                          <TableCell className="text-xs py-1.5">
                            <span className="font-medium">{adv.label}</span>
                            {adv.voucherNumber ? (
                              <span className="ms-1 font-mono text-[11px] text-muted-foreground" dir="ltr">
                                ({adv.voucherNumber})
                              </span>
                            ) : null}
                            {adv.carryoverNote ? (
                              <div className="text-[11px] text-muted-foreground mt-0.5">
                                ترحيل متبقٍ: {adv.carryoverNote}
                              </div>
                            ) : null}
                          </TableCell>
                          <TableCell className="text-xs text-end tabular-nums py-1.5" dir="ltr">
                            {iqd(adv.previousBalance)}
                          </TableCell>
                          <TableCell className="text-xs text-end tabular-nums text-money-negative font-semibold py-1.5" dir="ltr">
                            -{iqd(adv.deductedNow)}
                          </TableCell>
                          <TableCell className="text-xs text-end tabular-nums py-1.5" dir="ltr">
                            {iqd(adv.remainingBalance)}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>
            )}

            {vm.deductionRows.length === 0 && !vm.showAdvanceTable && (
              <div className="py-4 text-center text-muted-foreground">
                لا توجد استقطاعات أو سلف على هذا الراتب.
              </div>
            )}

            {D(dto.totalDeductionsAndAdvances).gt(0) && (
              <div className="flex items-center justify-between pt-2 border-t font-bold text-sm">
                <span>إجمالي الاستقطاعات والسلف</span>
                <span className="text-money-negative tabular-nums" dir="ltr">
                  -{iqd(dto.totalDeductionsAndAdvances)} د.ع
                </span>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <Card className="bg-primary/5 border-primary/20">
        <CardContent className="p-4 space-y-3">
          {vm.showRoundingRow && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground border-b border-primary/15 pb-2">
              <span>
                صافي الاستحقاق الحسابي:{" "}
                <strong dir="ltr" className="tabular-nums text-foreground">{iqd(dto.accountingNet)} د.ع</strong>
              </span>
              <span>
                تدوير الفئة النقدية (250):{" "}
                <strong dir="ltr" className="tabular-nums text-foreground">
                  {D(dto.cashRoundingDiff).gt(0) ? "+" : ""}{iqd(dto.cashRoundingDiff)} د.ع
                </strong>
              </span>
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <span className="text-xs text-muted-foreground block mb-0.5">
                {dto.paidAt ? "المبلغ الصافي المسلّم" : "صافي الراتب المستحق للصرف"}
              </span>
              <div className="text-2xl font-extrabold tracking-tight text-primary tabular-nums" dir="ltr">
                {iqd(dto.netPaidAmount)} د.ع
              </div>
              <div className="text-xs font-medium text-foreground mt-1">{dto.tafqitWords}.</div>
            </div>

            <div className="text-xs text-muted-foreground space-y-0.5 sm:text-end">
              {railLabel && (
                <div>طريقة الصرف: <span className="font-semibold text-foreground">{railLabel}</span></div>
              )}
              {dto.paymentReference && (
                <div>مرجع الصرف: <span className="font-mono text-foreground" dir="ltr">{dto.paymentReference}</span></div>
              )}
              {dto.paidAt && (
                <div>تاريخ الصرف الفعلي: <span className="font-medium text-foreground" dir="ltr">{fmtDate(dto.paidAt)}</span></div>
              )}
            </div>
          </div>

          {dto.note && (
            <div className="rounded border bg-background/70 px-3 py-2 text-xs text-muted-foreground">
              <span className="font-semibold text-foreground">ملاحظة الاحتساب: </span>
              <span>{dto.note}</span>
            </div>
          )}

          <div className="border-t border-primary/15 pt-3 space-y-3 text-xs">
            <p className="text-muted-foreground">{vm.legalReceiptClause}</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 pt-3">
              <div className="border-t border-border pt-1.5 text-center font-semibold text-foreground">
                أمين الصندوق / المحاسب
              </div>
              <div className="border-t border-border pt-1.5 text-center font-semibold text-foreground">
                توقيع الموظف المستلم
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {vm.showPriorDirectPayouts && (
        <Card className="border-dashed bg-muted/20">
          <CardContent className="p-3 space-y-1.5 text-xs">
            <div className="flex items-center gap-1.5 font-semibold text-foreground">
              <Info aria-hidden className="size-3.5 text-primary shrink-0" />
              <span>معلومة للعلم (خارج الصافي أعلاه):</span>
            </div>
            <ul className="space-y-1 ps-5 text-muted-foreground list-disc">
              {dto.priorDirectPayouts.map((p, idx) => (
                <li key={`${p.kind}:${p.voucherNumber ?? idx}`}>
                  استلمتَ {p.kind === "SPOT_BONUS" ? "مكافأة فورية مباشرة" : "بدل تعويض إجازات مباشر"}
                  {p.voucherNumber ? (
                    <> بسند <span dir="ltr" className="font-mono text-foreground">{p.voucherNumber}</span></>
                  ) : null}{" "}
                  بتاريخ <span dir="ltr" className="tabular-nums">{fmtDate(p.paidAt)}</span> بمبلغ{" "}
                  <strong dir="ltr" className="tabular-nums text-foreground">{iqd(p.amount)} د.ع</strong> ({p.reason}).
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
