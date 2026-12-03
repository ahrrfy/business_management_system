import { useState } from "react";
import { Plus, RotateCcw } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { MoneyInput } from "@/components/form/MoneyInput";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { confirm } from "@/lib/confirm";
import { fmt, moneyInput } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { SpotBonusReturnDialog } from "./SpotBonusReturnDialog";

type SpotBonusRow = RouterOutputs["hrEnterprise"]["spotBonuses"]["list"][number];

function iqd(v: string | number | null | undefined): string {
  return fmt(v ?? 0);
}

export function EmployeeSpotBonusesPanel({
  employeeId,
  isOwner,
  can,
}: {
  employeeId: number;
  isOwner: boolean;
  can: (path: string) => boolean;
}) {
  const utils = trpc.useUtils();
  const [openCreate, setOpenCreate] = useState(false);
  const [returnTarget, setReturnTarget] = useState<SpotBonusRow | null>(null);
  const [bonusAmount, setBonusAmount] = useState("");
  const [bonusReason, setBonusReason] = useState("");
  const [bonusDecisionNo, setBonusDecisionNo] = useState("");
  const [bonusDisbursementType, setBonusDisbursementType] = useState<
    "CASH_TREASURY" | "PAYROLL_ADDITION"
  >("CASH_TREASURY");

  const spotBonusesQ = trpc.hrEnterprise.spotBonuses.list.useQuery(
    { employeeId },
    { enabled: can("hrEnterprise.spotBonuses.list") },
  );

  const createBonusMut = trpc.hrEnterprise.spotBonuses.create.useMutation({
    onSuccess: async () => {
      notify.ok("تم تسجيل المكافأة الفورية بنجاح");
      setOpenCreate(false);
      setBonusAmount("");
      setBonusReason("");
      setBonusDecisionNo("");
      await utils.hrEnterprise.spotBonuses.list.invalidate({ employeeId });
    },
    onError: (err) => notify.err(err),
  });

  const approveBonusMut = trpc.hrEnterprise.spotBonuses.approve.useMutation({
    onSuccess: async () => {
      notify.ok("تم اعتماد المكافأة الفورية");
      await utils.hrEnterprise.spotBonuses.list.invalidate({ employeeId });
    },
    onError: (err) => notify.err(err),
  });

  const payCashBonusMut = trpc.hrEnterprise.spotBonuses.payCash.useMutation({
    onSuccess: async (res) => {
      if ((res as { status?: string })?.status === "PENDING_APPROVAL") {
        notify.ok(
          "تم تسجيل سند صرف المكافأة بانتظار اعتماد المالك لتجاوز سقف الصرف",
        );
      } else {
        notify.ok("تم صرف المكافأة الفورية وإنشاء سند الصرف والقيد المحاسبي");
      }
      await utils.hrEnterprise.spotBonuses.list.invalidate({ employeeId });
    },
    onError: (err) => notify.err(err),
  });

  const cancelBonusMut = trpc.hrEnterprise.spotBonuses.cancel.useMutation({
    onSuccess: async () => {
      notify.ok("تم إلغاء المكافأة الفورية");
      await utils.hrEnterprise.spotBonuses.list.invalidate({ employeeId });
    },
    onError: (err) => notify.err(err),
  });

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-xs text-muted-foreground">
          المكافآت الفورية الاستثنائية للتميز أو الإنجازات الخاصة.
        </span>
        <Button
          size="sm"
          onClick={() => setOpenCreate(true)}
          className="gap-1"
          disabled={!can("hrEnterprise.spotBonuses.create")}
        >
          <Plus aria-hidden className="h-3.5 w-3.5" />
          منح مكافأة فورية
        </Button>
      </div>

      {spotBonusesQ.isLoading ? (
        <div className="p-6 text-center text-xs text-muted-foreground">
          {ACTION_LABELS.loading}
        </div>
      ) : !spotBonusesQ.data || spotBonusesQ.data.length === 0 ? (
        <div className="p-6 text-center text-xs text-muted-foreground">
          لا توجد مكافآت مسجلة.
        </div>
      ) : (
        <ScrollTableShell>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>المبلغ</TableHead>
                <TableHead>سبب المكافأة</TableHead>
                <TableHead>طريقة الصرف</TableHead>
                <TableHead>الحالة</TableHead>
                <TableHead className="w-32">إجراء</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {spotBonusesQ.data.map((b) => (
                <TableRow key={b.id}>
                  <TableCell
                    dir="ltr"
                    className="text-start tabular-nums font-medium text-xs"
                  >
                    {iqd(b.amount)}
                  </TableCell>
                  <TableCell className="text-xs">{b.reason}</TableCell>
                  <TableCell className="text-xs">
                    {b.disbursementType === "CASH_TREASURY"
                      ? "سند صرف خزينة"
                      : "إضافة لمسير الراتب"}
                  </TableCell>
                  <TableCell>
                    <span className="text-xs">{b.status}</span>
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      {b.status === "DRAFT" && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs text-primary"
                          disabled={
                            !can("hrEnterprise.spotBonuses.approve") ||
                            approveBonusMut.isPending
                          }
                          onClick={() => approveBonusMut.mutate({ id: b.id })}
                        >
                          اعتماد
                        </Button>
                      )}
                      {b.status === "APPROVED" &&
                        b.disbursementType === "CASH_TREASURY" && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-7 text-xs text-primary"
                            disabled={
                              !can("hrEnterprise.spotBonuses.payCash") ||
                              payCashBonusMut.isPending
                            }
                            onClick={async () => {
                              const cashBucket = isOwner ? "TREASURY" : "DRAWER";
                              const ok = await confirm({
                                title: "صرف مكافأة استثنائية",
                                description: `هل أنت متأكد من صرف المكافأة #${b.id} (${cashBucket === "TREASURY" ? "من الخزينة" : "من الدرج"}) بمبلغ ${iqd(b.amount)} د.ع؟`,
                                confirmText:
                                  cashBucket === "TREASURY"
                                    ? "صرف من الخزينة"
                                    : "صرف من الدرج",
                              });
                              if (ok) {
                                payCashBonusMut.mutate({
                                  id: b.id,
                                  cashBucket,
                                });
                              }
                            }}
                          >
                            {isOwner ? "صرف من الخزينة" : "صرف من الدرج"}
                          </Button>
                        )}
                      {b.status === "PAID" &&
                        b.disbursementType === "CASH_TREASURY" && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-7 gap-1 text-xs"
                            disabled={
                              !can("hrEnterprise.spotBonuses.returnCash")
                            }
                            onClick={() => setReturnTarget(b)}
                          >
                            <RotateCcw aria-hidden className="size-3" />
                            استرداد
                          </Button>
                        )}
                      {(b.status === "DRAFT" || b.status === "APPROVED") && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs text-destructive hover:text-destructive"
                          disabled={
                            !can("hrEnterprise.spotBonuses.cancel") ||
                            cancelBonusMut.isPending
                          }
                          onClick={async () => {
                            const ok = await confirm({
                              title: "إلغاء المكافأة الفورية",
                              description: `هل أنت متأكد من إلغاء المكافأة #${b.id}؟`,
                              confirmText: "إلغاء المكافأة",
                              variant: "danger",
                            });
                            if (ok) cancelBonusMut.mutate({ id: b.id });
                          }}
                        >
                          إلغاء
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </ScrollTableShell>
      )}

      <Dialog open={openCreate} onOpenChange={setOpenCreate}>
        <DialogContent className="sm:max-w-md">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (
                !bonusAmount.trim() ||
                moneyInput(bonusAmount).lte(0) ||
                !bonusReason.trim()
              ) {
                notify.err("يرجى إدخال مبلغ وسبب المكافأة");
                return;
              }
              createBonusMut.mutate({
                employeeId,
                amount: bonusAmount,
                reason: bonusReason.trim(),
                decisionNumber: bonusDecisionNo.trim() || undefined,
                disbursementType: bonusDisbursementType,
              });
            }}
          >
            <DialogHeader>
              <DialogTitle>منح مكافأة فورية استثنائية</DialogTitle>
            </DialogHeader>
            <div className="space-y-3 py-4 text-sm">
              <div className="space-y-1.5">
                <Label htmlFor="bonus-amt">مبلغ المكافأة (د.ع)</Label>
                <MoneyInput
                  id="bonus-amt"
                  placeholder="150,000"
                  value={bonusAmount}
                  onChange={setBonusAmount}
                  decimals={0}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="bonus-disb">قناة الصرف</Label>
                <AppSelect
                  id="bonus-disb"
                  value={bonusDisbursementType}
                  onValueChange={(v) =>
                    setBonusDisbursementType(
                      v as "CASH_TREASURY" | "PAYROLL_ADDITION",
                    )
                  }
                >
                  <option value="CASH_TREASURY">
                    صرف نقدي مباشر (درج الوردية أو الخزينة)
                  </option>
                  <option value="PAYROLL_ADDITION">
                    إضافة لبند مكافآت مسير الرواتب الشهري
                  </option>
                </AppSelect>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="bonus-dec">
                  رقم كتاب الشكر والتقدير / القرار
                </Label>
                <Input
                  id="bonus-dec"
                  placeholder="مثال: APP-2026-11"
                  value={bonusDecisionNo}
                  onChange={(e) => setBonusDecisionNo(e.target.value)}
                  dir="ltr"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="bonus-rsn">سبب الاستحقاق والإنجاز</Label>
                <Textarea
                  id="bonus-rsn"
                  placeholder="جهود استثنائية في إتمام الجرد، تحقيق مستهدف قياسي..."
                  value={bonusReason}
                  onChange={(e) => setBonusReason(e.target.value)}
                  rows={2}
                  required
                />
              </div>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setOpenCreate(false)}
              >
                إلغاء
              </Button>
              <Button
                type="submit"
                disabled={
                  !can("hrEnterprise.spotBonuses.create") ||
                  createBonusMut.isPending
                }
              >
                {createBonusMut.isPending
                  ? ACTION_LABELS.saving
                  : "تسجيل المكافأة"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {returnTarget && (
        <SpotBonusReturnDialog
          bonus={returnTarget}
          employeeId={employeeId}
          isOwner={isOwner}
          onClose={() => setReturnTarget(null)}
        />
      )}
    </div>
  );
}
