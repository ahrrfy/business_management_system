import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { AppSelect } from "@/components/ui/AppSelect";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fmtDate } from "@/lib/date";
import { moneyInput, round2 } from "@/lib/money";
import { ACTION_LABELS } from "@shared/actionLabels";
import { baghdadTodayYmd } from "@shared/hr";
import { notify } from "@/lib/notify";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { printCustodyHandoverThermal } from "@/lib/printing/thermalAdminReceipts";
import { trpc } from "@/lib/trpc";
import { Package, Plus, Printer, Receipt, RotateCcw, ShieldAlert } from "lucide-react";

const CUSTODY_TYPE_LABELS: Record<string, string> = {
  TOOL: "أداة / عدد",
  DEVICE: "جهاز إلكتروني",
  VEHICLE: "مركبة / وسيلة نقل",
  KEY: "مفتاح / بطاقة وصول",
  DOCUMENT: "ملف / مستند رسمي",
  UNIFORM: "زي موحد / وقاية",
  OTHER: "عهدة أخرى",
};

export function EmployeeCustodyTab({ employeeId, branchId }: { employeeId: number; branchId?: number }) {
  const { can } = useCatalogPeopleOperationAccess();
  const utils = trpc.useUtils();
  const q = trpc.hrEnterprise.custody.list.useQuery({ employeeId }, { enabled: can("hrEnterprise.custody.list") });
  const [openHandover, setOpenHandover] = useState(false);
  const [returnItem, setReturnItem] = useState<{ id: number; name: string } | null>(null);

  // Handover state
  const [itemType, setItemType] = useState<string>("TOOL");
  const [itemName, setItemName] = useState("");
  const [itemCode, setItemCode] = useState("");
  const [serialNumber, setSerialNumber] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [conditionAtHandover, setConditionAtHandover] = useState("جيد جداً — بحالة المصنع");
  const [handoverDate, setHandoverDate] = useState(() => baghdadTodayYmd());
  const [expectedReturnDate, setExpectedReturnDate] = useState("");
  const [notes, setNotes] = useState("");

  // Return state
  const [returnCondition, setReturnCondition] = useState("جيد وسليم");
  const [returnStatus, setReturnStatus] = useState<"RETURNED" | "DAMAGED" | "LOST">("RETURNED");
  const [damageAmount, setDamageAmount] = useState("");
  const [returnNotes, setReturnNotes] = useState("");

  const assignMut = trpc.hrEnterprise.custody.assign.useMutation({
    onSuccess: async () => {
      notify.ok("تم تسليم العهدة بنجاح وتوثيق الاستلام");
      setOpenHandover(false);
      setItemName("");
      setItemCode("");
      setSerialNumber("");
      setExpectedReturnDate("");
      setNotes("");
      await Promise.all([
        utils.hrEnterprise.custody.list.invalidate({ employeeId }),
        utils.employees.clearance.invalidate({ employeeId }),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const returnMut = trpc.hrEnterprise.custody.return.useMutation({
    onSuccess: async () => {
      notify.ok("تم استرجاع وتصفية العهدة بنجاح");
      setReturnItem(null);
      setDamageAmount("");
      setReturnNotes("");
      await Promise.all([
        utils.hrEnterprise.custody.list.invalidate({ employeeId }),
        utils.employees.clearance.invalidate({ employeeId }),
        utils.payroll.advancesList.invalidate(),
        utils.payroll.advanceBalance.invalidate({ employeeId }),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const handleHandoverSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!itemName.trim()) {
      notify.err("يرجى كتابة اسم العهدة أو المعدة");
      return;
    }
    assignMut.mutate({
      employeeId,
      itemType: itemType as any,
      itemName: itemName.trim(),
      itemCode: itemCode.trim() || undefined,
      serialNumber: serialNumber.trim() || undefined,
      quantity: Number(quantity) || 1,
      conditionAtHandover: conditionAtHandover.trim() || undefined,
      handoverDate,
      expectedReturnDate: expectedReturnDate || undefined,
      notes: notes.trim() || undefined,
    });
  };

  const handleReturnSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!returnItem) return;
    const needsCompensation = returnStatus === "DAMAGED" || returnStatus === "LOST";
    if (needsCompensation && /[.,-]$/.test(damageAmount.trim())) {
      notify.err("يرجى ادخال مبلغ تعويض صالح");
      return;
    }
    if (needsCompensation && !moneyInput(damageAmount).gt(0)) {
      notify.err("يرجى تحديد مبلغ التعويض المالي عند تلف العهدة او فقدانها");
      return;
    }
    returnMut.mutate({
      id: returnItem.id,
      actualReturnDate: baghdadTodayYmd(),
      conditionAtReturn: returnCondition.trim() || undefined,
      status: returnStatus,
      damageAmount: needsCompensation ? round2(moneyInput(damageAmount)).toFixed(2) : undefined,
      returnNotes: returnNotes.trim() || undefined,
    });
  };

  const heldCount = q.data?.filter((c) => c.status === "HELD").length ?? 0;

  const getStatusBadge = (status: string) => {
    switch (status) {
      case "HELD":
        return <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-[var(--sem-warn)]/10 text-[var(--sem-warn)] border border-[var(--sem-warn)]/30">في ذمة الموظف</span>;
      case "RETURNED":
        return <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium badge-status-active">مسترجعة بالكامل</span>;
      case "DAMAGED":
        return <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium badge-status-cancelled">تالفة</span>;
      case "LOST":
        return <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium badge-status-cancelled">مفقودة</span>;
      default:
        return <span>{status}</span>;
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-3">
        <div>
          <CardTitle className="text-base flex items-center gap-2">
            <Package className="h-4 w-4 text-primary" />
            سجل العهد العينية والأدوات
          </CardTitle>
          <p className="text-xs text-muted-foreground mt-1">
            حوكمة تسليم واسترجاع العهد والمعدات، وقفل براءة الذمة قبل إنهاء الخدمة لمنع التسريب.
          </p>
        </div>
        <Button size="sm" onClick={() => setOpenHandover(true)} className="gap-1.5" disabled={!can("hrEnterprise.custody.assign")}>
          <Plus className="h-4 w-4" />
          تسليم عهدة جديدة
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {heldCount > 0 && (
          <div className="flex items-center gap-2 p-3 rounded-md bg-[var(--sem-warn)]/10 border border-[var(--sem-warn)]/30 text-xs text-[var(--sem-warn)]">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            <span>
              يوجد في ذمة الموظف حالياً ({heldCount}) عهدة معلقة. يمنع النظام منحه براءة ذمة نهائية عند إنهاء الخدمة حتى استرجاعها.
            </span>
          </div>
        )}

        {q.isLoading ? (
          <div className="p-6 text-center text-sm text-muted-foreground">{ACTION_LABELS.loading}</div>
        ) : !q.data || q.data.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground">
            لا توجد عهد عينية مسجلة لهذا الموظف.
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>نوع العهدة</TableHead>
                <TableHead>اسم المادة / المعدة</TableHead>
                <TableHead>الرقم التسلسلي</TableHead>
                <TableHead>العدد</TableHead>
                <TableHead>تاريخ التسليم</TableHead>
                <TableHead>الحالة</TableHead>
                <TableHead className="w-44">إجراء</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {q.data.map((item) => (
                <TableRow key={item.id}>
                  <TableCell className="font-medium text-xs">
                    {CUSTODY_TYPE_LABELS[item.itemType] ?? item.itemType}
                  </TableCell>
                  <TableCell>{item.itemName}</TableCell>
                  <TableCell dir="ltr" className="text-start font-mono text-xs">
                    {item.serialNumber || item.itemCode || "—"}
                  </TableCell>
                  <TableCell className="tabular-nums text-xs">{item.quantity}</TableCell>
                  <TableCell dir="ltr" className="text-start text-xs">
                    {fmtDate(item.handoverDate)}
                  </TableCell>
                  <TableCell>{getStatusBadge(item.status)}</TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 px-2 text-xs gap-1"
                        title="طباعة إيصال عهدة حراري 80مم"
                        onClick={() =>
                          void printCustodyHandoverThermal({
                            reference: `CUST-${item.id}`,
                            actionLabel: item.status === "HELD" ? "إيصال تسليم عهدة موظف" : "إيصال إرجاع / تصفية عهدة",
                            employeeName: `موظف #${employeeId}`,
                            date: fmtDate(item.handoverDate),
                            items: [
                              {
                                name: item.itemName,
                                code: item.itemCode,
                                serial: item.serialNumber,
                                condition: item.conditionAtHandover ?? (CUSTODY_TYPE_LABELS[item.itemType] ?? item.itemType),
                              },
                            ],
                            notes: item.notes,
                          })
                        }
                      >
                        <Receipt className="h-3 w-3" aria-hidden /> 80مم
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        aria-label="طباعة إقرار عهدة A4"
                        title="طباعة إقرار عهدة A4"
                        onClick={() =>
                          printReportDoc({
                            title: "إقرار تسليم / استرجاع عهدة موظف",
                            docNum: `CUST-${item.id}`,
                            barcode: `CUST-${item.id}`,
                            docDate: fmtDate(item.handoverDate),
                            headerExtra: [
                              { label: "الرقم الوظيفي", value: `EMP-${employeeId}` },
                              { label: "نوع العهدة", value: CUSTODY_TYPE_LABELS[item.itemType] ?? item.itemType },
                              { label: "الحالة", value: item.status === "HELD" ? "في ذمة الموظف" : item.status === "RETURNED" ? "مسترجعة" : item.status },
                            ],
                            columns: [
                              { key: "name", label: "المادة / المعدة" },
                              { key: "serial", label: "الكود / التسلسلي" },
                              { key: "qty", label: "العدد" },
                              { key: "cond", label: "الحالة عند التسليم" },
                            ],
                            rows: [
                              {
                                name: item.itemName,
                                serial: item.serialNumber || item.itemCode || "—",
                                qty: String(item.quantity),
                                cond: item.conditionAtHandover || "—",
                              },
                            ],
                            showIndex: false,
                            note: item.notes || "أقرّ باستلام العهدة المبيّنة أعلاه بحالة سليمة وأتحمّل مسؤولية حفظها وإعادتها عند الطلب أو إنهاء الخدمة.",
                            signatures: [
                              { label: "المسؤول المسلّم / الموارد البشرية" },
                              { label: "توقيع الموظف المستلم" },
                            ],
                          })
                        }
                      >
                        <Printer className="h-3.5 w-3.5" aria-hidden />
                      </Button>
                      {item.status === "HELD" && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs gap-1"
                          onClick={() => setReturnItem({ id: item.id, name: item.itemName })} disabled={!can("hrEnterprise.custody.return")}
                        >
                          <RotateCcw className="h-3 w-3" />
                          استرجاع
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>

      {/* Handover Dialog */}
      <Dialog open={openHandover} onOpenChange={setOpenHandover}>
        <DialogContent className="sm:max-w-md">
          <form onSubmit={handleHandoverSubmit}>
            <DialogHeader>
              <DialogTitle>تسليم عهدة عينية جديدة للموظف</DialogTitle>
            </DialogHeader>
            <div className="space-y-3 py-4 text-sm">
              <div className="space-y-1.5">
                <Label htmlFor="custody-type">نوع العهدة</Label>
                <AppSelect id="custody-type" value={itemType} onValueChange={setItemType}>
                  <option value="TOOL">أداة / عدد ورش أو تركيب</option>
                  <option value="DEVICE">لابتوب / حاسوب / جهاز ذكي</option>
                  <option value="VEHICLE">سيارة / دراجة نارية للشركة</option>
                  <option value="KEY">مفاتيح مقر / مستودع / بطاقة دخول</option>
                  <option value="DOCUMENT">ملفات رسمية / أختام معتمدة</option>
                  <option value="UNIFORM">زي الشركة / معدات السلامة المهنية</option>
                  <option value="OTHER">عهدة أخرى</option>
                </AppSelect>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="custody-name">اسم المادة / المعدة</Label>
                <Input
                  id="custody-name"
                  placeholder="مثال: لابتوب ديل للأعمال Dell Latitude"
                  value={itemName}
                  onChange={(e) => setItemName(e.target.value)}
                  required
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="custody-code">كود المادة الداخلي</Label>
                  <Input
                    id="custody-code"
                    placeholder="مثال: AST-092"
                    value={itemCode}
                    onChange={(e) => setItemCode(e.target.value)}
                    dir="ltr"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="custody-serial">الرقم التسلسلي (S/N)</Label>
                  <Input
                    id="custody-serial"
                    placeholder="الرقم التسلسلي للجهاز"
                    value={serialNumber}
                    onChange={(e) => setSerialNumber(e.target.value)}
                    dir="ltr"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="custody-qty">الكمية المسلمة</Label>
                  <Input
                    id="custody-qty"
                    type="number"
                    min="1"
                    value={quantity}
                    onChange={(e) => setQuantity(e.target.value)}
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="custody-date">تاريخ التسليم</Label>
                  <Input
                    id="custody-date"
                    type="date"
                    value={handoverDate}
                    onChange={(e) => setHandoverDate(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="custody-exp-return">تاريخ الارجاع المتوقع (اختياري)</Label>
                <Input
                  id="custody-exp-return"
                  type="date"
                  value={expectedReturnDate}
                  min={handoverDate}
                  onChange={(e) => setExpectedReturnDate(e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="custody-condition">حالة المادة عند التسليم</Label>
                <Input
                  id="custody-condition"
                  value={conditionAtHandover}
                  onChange={(e) => setConditionAtHandover(e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="custody-notes">ملاحظات إضافية</Label>
                <Textarea
                  id="custody-notes"
                  placeholder="تفاصيل الملحقات أو الكابلات المسلمة مع الجهاز"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={2}
                />
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpenHandover(false)}>
                إلغاء
              </Button>
              <Button type="submit" disabled={!can("hrEnterprise.custody.assign") || (assignMut.isPending)}>
                {assignMut.isPending ? ACTION_LABELS.saving : "تسجيل وتثبيت العهدة"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Return Dialog */}
      <Dialog open={!!returnItem} onOpenChange={(o) => !o && setReturnItem(null)}>
        <DialogContent className="sm:max-w-md">
          <form onSubmit={handleReturnSubmit}>
            <DialogHeader>
              <DialogTitle>استرجاع وتصفية عهدة: {returnItem?.name}</DialogTitle>
            </DialogHeader>
            <div className="space-y-3 py-4 text-sm">
              <div className="space-y-1.5">
                <Label htmlFor="return-status">حالة الاسترجاع</Label>
                <AppSelect id="return-status" value={returnStatus} onValueChange={(v: any) => setReturnStatus(v)}>
                  <option value="RETURNED">تم الاسترجاع بحالة سليمة</option>
                  <option value="DAMAGED">مسترجعة بحالة تالفة</option>
                  <option value="LOST">مفقودة / غير قابلة للاسترداد</option>
                </AppSelect>
              </div>

              {(returnStatus === "DAMAGED" || returnStatus === "LOST") && (
                <div className="space-y-1.5">
                  <Label htmlFor="return-damage-amount">مبلغ التعويض المالي المستحق (د.ع)</Label>
                  <MoneyInput
                    id="return-damage-amount"
                    value={damageAmount}
                    onChange={setDamageAmount}
                    decimals={2}
                    placeholder="0"
                    ariaLabel="مبلغ التعويض المالي"
                  />
                  <p className="text-xs text-muted-foreground">
                    يسجل قيد تعويض محاسبي ويضاف تلقائيا كذمة استقطاع على الموظف.
                  </p>
                </div>
              )}

              <div className="space-y-1.5">
                <Label htmlFor="return-condition">فحص الحالة عند الاسترجاع</Label>
                <Input
                  id="return-condition"
                  placeholder="سليمة، تحتاج صيانة، الخ..."
                  value={returnCondition}
                  onChange={(e) => setReturnCondition(e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="return-notes">ملاحظات الفحص والاستلام</Label>
                <Textarea
                  id="return-notes"
                  placeholder="ملاحظات أمين المخزن أو المشرف عند استلام العهدة"
                  value={returnNotes}
                  onChange={(e) => setReturnNotes(e.target.value)}
                  rows={2}
                />
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setReturnItem(null)}>
                إلغاء
              </Button>
              <Button type="submit" disabled={!can("hrEnterprise.custody.return") || (returnMut.isPending)}>
                {returnMut.isPending ? ACTION_LABELS.saving : "تاكيد الاسترجاع وبراءة الذمة"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
