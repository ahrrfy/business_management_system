import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { sanitizeAttachmentHref } from "@shared/attachmentUrl";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { AppSelect } from "@/components/ui/AppSelect";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { confirm } from "@/lib/confirm";
import { fmtDate } from "@/lib/date";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import { AlertTriangle, Eye, FileText, Paperclip, Pencil, Plus, Trash2 } from "lucide-react";

const DOC_TYPE_LABELS: Record<string, string> = {
  PASSPORT: "جواز سفر",
  RESIDENCY_VISA: "إقامة عمالة",
  WORK_PERMIT: "إجازة عمل",
  NATIONAL_ID: "بطاقة وطنية",
  HEALTH_CERTIFICATE: "شهادة صحية",
  EDUCATION_CERTIFICATE: "وثيقة دراسية",
  CONTRACT_SCAN: "نسخة عقد",
  OTHER: "مستند آخر",
};

export function EmployeeDocumentsTab({ employeeId }: { employeeId: number }) {
  const { can } = useCatalogPeopleOperationAccess();
  const utils = trpc.useUtils();
  const q = trpc.hrEnterprise.documents.list.useQuery({ employeeId }, { enabled: can("hrEnterprise.documents.list") });
  const expiryAlertsQ = trpc.hrEnterprise.documents.expiryAlerts.useQuery(
    { withinDays: 30 },
    { enabled: can("hrEnterprise.documents.expiryAlerts") },
  );
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);

  const [docType, setDocType] = useState<string>("RESIDENCY_VISA");
  const [title, setTitle] = useState("");
  const [documentNumber, setDocumentNumber] = useState("");
  const [issueDate, setIssueDate] = useState("");
  const [expiryDate, setExpiryDate] = useState("");
  const [alertDaysBefore, setAlertDaysBefore] = useState("30");
  const [notes, setNotes] = useState("");
  const [fileUrl, setFileUrl] = useState<string | null>(null);
  const [fileSize, setFileSize] = useState<number | null>(null);
  const [mimeType, setMimeType] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string>("");
  const [previewDoc, setPreviewDoc] = useState<{ title: string; fileUrl: string; mimeType?: string | null } | null>(null);

  const resetForm = () => {
    setEditingId(null);
    setDocType("RESIDENCY_VISA");
    setTitle("");
    setDocumentNumber("");
    setIssueDate("");
    setExpiryDate("");
    setAlertDaysBefore("30");
    setNotes("");
    setFileUrl(null);
    setFileSize(null);
    setMimeType(null);
    setFileName("");
  };

  const openCreateDialog = () => {
    resetForm();
    setOpen(true);
  };

  const openEditDialog = (doc: NonNullable<typeof q.data>[number]) => {
    setEditingId(doc.id);
    setDocType(doc.documentType || "RESIDENCY_VISA");
    setTitle(doc.title || "");
    setDocumentNumber(doc.documentNumber || "");
    setIssueDate(doc.issueDate ? String(doc.issueDate).slice(0, 10) : "");
    setExpiryDate(doc.expiryDate ? String(doc.expiryDate).slice(0, 10) : "");
    setAlertDaysBefore(String(doc.alertDaysBefore ?? 30));
    setNotes(doc.notes || "");
    setFileUrl(doc.fileUrl ?? null);
    setFileSize(doc.fileSize ?? null);
    setMimeType(doc.mimeType ?? null);
    setFileName("");
    setOpen(true);
  };

  const invalidateAll = async () => {
    await Promise.all([
      utils.hrEnterprise.documents.list.invalidate({ employeeId }),
      utils.hrEnterprise.documents.expiryAlerts.invalidate(),
    ]);
  };

  const createMut = trpc.hrEnterprise.documents.add.useMutation({
    onSuccess: async () => {
      notify.ok("تمت إضافة المستند بنجاح");
      setOpen(false);
      resetForm();
      await invalidateAll();
    },
    onError: (err) => notify.err(err),
  });

  const updateMut = trpc.hrEnterprise.documents.update.useMutation({
    onSuccess: async () => {
      notify.ok("تم تحديث بيانات المستند بنجاح");
      setOpen(false);
      resetForm();
      await invalidateAll();
    },
    onError: (err) => notify.err(err),
  });

  const delMut = trpc.hrEnterprise.documents.delete.useMutation({
    onSuccess: async () => {
      notify.ok("تم حذف المستند بنجاح");
      await invalidateAll();
    },
    onError: (err) => notify.err(err),
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      notify.err("يرجى إدخال عنوان المستند");
      return;
    }
    if (editingId != null) {
      updateMut.mutate({
        id: editingId,
        documentType: docType as any,
        title: title.trim(),
        documentNumber: documentNumber.trim() || null,
        issueDate: issueDate || null,
        expiryDate: expiryDate || null,
        fileUrl: fileUrl || null,
        fileSize: fileSize ?? null,
        mimeType: mimeType || null,
        alertDaysBefore: Number(alertDaysBefore) || 30,
        notes: notes.trim() || null,
      });
      return;
    }
    createMut.mutate({
      employeeId,
      documentType: docType as any,
      title: title.trim(),
      documentNumber: documentNumber.trim() || undefined,
      issueDate: issueDate || undefined,
      expiryDate: expiryDate || undefined,
      fileUrl: fileUrl || undefined,
      fileSize: fileSize ?? undefined,
      mimeType: mimeType || undefined,
      alertDaysBefore: Number(alertDaysBefore) || 30,
      notes: notes.trim() || undefined,
    });
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) {
      if (editingId == null) {
        setFileUrl(null);
        setFileSize(null);
        setMimeType(null);
      }
      setFileName("");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      notify.err("حجم المرفق يتجاوز الحد المسموح (5 ميغابايت)");
      e.target.value = "";
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setFileUrl(String(reader.result || ""));
      setFileSize(file.size);
      setMimeType(file.type || "application/octet-stream");
      setFileName(file.name);
    };
    reader.onerror = () => notify.err("تعذرت قراءة ملف المستند");
    reader.readAsDataURL(file);
  };

  const getStatusBadge = (status: string) => {
    switch (status) {
      case "ACTIVE":
        return <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium badge-status-active">ساري</span>;
      case "EXPIRING_SOON":
        return <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-[var(--sem-warn)]/10 text-[var(--sem-warn)] border border-[var(--sem-warn)]/30">ينتهي قريبا</span>;
      case "EXPIRED":
        return <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium badge-status-cancelled">منتهي الصلاحية</span>;
      default:
        return <span>{status}</span>;
    }
  };

  const employeeAlerts = (expiryAlertsQ.data ?? []).filter(
    (a) => Number(a.employeeId) === Number(employeeId),
  );
  const isSaving = createMut.isPending || updateMut.isPending;
  const canSaveCurrent =
    editingId != null
      ? can("hrEnterprise.documents.update")
      : can("hrEnterprise.documents.add");

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-3">
        <div>
          <CardTitle className="text-base flex items-center gap-2">
            <FileText className="h-4 w-4 text-primary" />
            المستندات والوثائق الرسمية
          </CardTitle>
          <p className="text-xs text-muted-foreground mt-1">
            إدارة الجوازات والإقامات وإجازات العمل والفحوصات مع تنبيهات الصلاحية التلقائية.
          </p>
        </div>
        <Button size="sm" onClick={openCreateDialog} className="gap-1.5" disabled={!can("hrEnterprise.documents.add")}>
          <Plus className="h-4 w-4" />
          إضافة مستند
        </Button>
      </CardHeader>
      <CardContent className="p-0">
        {employeeAlerts.length > 0 && (
          <div className="mx-4 mb-3 flex items-center gap-2 rounded-lg border border-[var(--sem-warn)]/30 bg-[var(--sem-warn)]/10 px-3 py-2 text-xs text-[var(--sem-warn)]">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              يوجد {employeeAlerts.length} مستند لهذا الموظف منتهي الصلاحية أو ضمن نافذة التنبيه المسبق.
            </span>
          </div>
        )}
        {q.isLoading ? (
          <div className="p-6 text-center text-sm text-muted-foreground">{ACTION_LABELS.loading}</div>
        ) : !q.data || q.data.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground">
            لا توجد مستندات مسجلة لهذا الموظف حتى الآن.
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>نوع المستند</TableHead>
                <TableHead>العنوان</TableHead>
                <TableHead>رقم المستند</TableHead>
                <TableHead>تاريخ الإصدار</TableHead>
                <TableHead>تاريخ الانتهاء</TableHead>
                <TableHead>الحالة</TableHead>
                <TableHead>المرفق</TableHead>
                <TableHead>ملاحظات</TableHead>
                <TableHead className="w-24">إجراء</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {q.data.map((doc) => (
                <TableRow key={doc.id}>
                  <TableCell className="font-medium text-xs">
                    {DOC_TYPE_LABELS[doc.documentType] ?? doc.documentType}
                  </TableCell>
                  <TableCell>{doc.title}</TableCell>
                  <TableCell dir="ltr" className="text-start font-mono text-xs tabular-nums">
                    {doc.documentNumber || "—"}
                  </TableCell>
                  <TableCell dir="ltr" className="text-start text-xs tabular-nums">
                    {fmtDate(doc.issueDate)}
                  </TableCell>
                  <TableCell dir="ltr" className="text-start text-xs tabular-nums">
                    {fmtDate(doc.expiryDate)}
                  </TableCell>
                  <TableCell>{getStatusBadge(doc.calculatedStatus ?? doc.status)}</TableCell>
                  <TableCell className="text-xs">
                    {doc.fileUrl ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 gap-1 px-2 text-xs text-primary hover:bg-primary/10"
                        onClick={() =>
                          setPreviewDoc({
                            title: doc.title,
                            fileUrl: doc.fileUrl!,
                            mimeType: doc.mimeType,
                          })
                        }
                      >
                        <Eye className="h-3.5 w-3.5" />
                        <span>معاينة</span>
                      </Button>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground max-w-[200px] truncate">
                    {doc.notes || "—"}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label="تعديل المستند"
                        className="h-8 w-8 p-0 text-muted-foreground hover:text-foreground"
                        disabled={!can("hrEnterprise.documents.update") || updateMut.isPending}
                        onClick={() => openEditDialog(doc)}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label="حذف المستند"
                        className="h-8 w-8 p-0 text-destructive hover:bg-destructive/10"
                        disabled={!can("hrEnterprise.documents.delete") || delMut.isPending}
                        onClick={async () => {
                          const ok = await confirm({
                            variant: "danger",
                            title: "حذف المستند",
                            description: `هل أنت متأكد من حذف المستند «${doc.title}»؟`,
                            confirmText: "حذف",
                          });
                          if (ok) delMut.mutate({ id: doc.id });
                        }}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>

      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) resetForm();
        }}
      >
        <DialogContent className="sm:max-w-md">
          <form onSubmit={handleSubmit}>
            <DialogHeader>
              <DialogTitle>
                {editingId != null ? "تعديل بيانات المستند الرسمي" : "إضافة مستند رسمي جديد"}
              </DialogTitle>
            </DialogHeader>
            <div className="space-y-3 py-4 text-sm">
              <div className="space-y-1.5">
                <Label htmlFor="doc-type">نوع المستند</Label>
                <AppSelect id="doc-type" value={docType} onValueChange={setDocType}>
                  <option value="RESIDENCY_VISA">إقامة عمالة أجنبية</option>
                  <option value="PASSPORT">جواز سفر</option>
                  <option value="WORK_PERMIT">إجازة عمل رسمية</option>
                  <option value="NATIONAL_ID">بطاقة وطنية / هوية</option>
                  <option value="HEALTH_CERTIFICATE">شهادة فحص طبي</option>
                  <option value="EDUCATION_CERTIFICATE">وثيقة تخرج / مؤهل</option>
                  <option value="CONTRACT_SCAN">نسخة العقد الورقي الموقعة</option>
                  <option value="OTHER">مستند رسمي آخر</option>
                </AppSelect>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="doc-title">عنوان المستند</Label>
                <Input
                  id="doc-title"
                  placeholder="مثال: إقامة العمل لسنة 2026"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  required
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="doc-no">رقم المستند / المعاملة</Label>
                <Input
                  id="doc-no"
                  placeholder="رقم الجواز أو المعاملة"
                  value={documentNumber}
                  onChange={(e) => setDocumentNumber(e.target.value)}
                  dir="ltr"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="doc-issue">تاريخ الإصدار</Label>
                  <Input
                    id="doc-issue"
                    type="date"
                    value={issueDate}
                    onChange={(e) => setIssueDate(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="doc-expiry">تاريخ الانتهاء</Label>
                  <Input
                    id="doc-expiry"
                    type="date"
                    value={expiryDate}
                    onChange={(e) => setExpiryDate(e.target.value)}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="doc-alert-days">أيام التنبيه المسبق قبل الانتهاء</Label>
                <Input
                  id="doc-alert-days"
                  type="number"
                  min="1"
                  max="365"
                  value={alertDaysBefore}
                  onChange={(e) => setAlertDaysBefore(e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="doc-file">نسخة المستند المرفقة (صورة أو PDF، حد 5MB)</Label>
                <Input
                  id="doc-file"
                  type="file"
                  accept="image/*,application/pdf"
                  onChange={handleFileChange}
                />
                {(fileName || (editingId != null && fileUrl)) && (
                  <p className="flex items-center gap-1 text-xs text-muted-foreground">
                    <Paperclip className="h-3 w-3" />
                    <span>{fileName || "مرفق محفوظ حالياً (اختر ملفاً لاستبداله)"}</span>
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="doc-notes">ملاحظات إضافية</Label>
                <Textarea
                  id="doc-notes"
                  placeholder="ملاحظات حول جهة الإصدار أو جهة الحفظ"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={2}
                />
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                إلغاء
              </Button>
              <Button type="submit" disabled={!canSaveCurrent || isSaving}>
                {isSaving
                  ? ACTION_LABELS.saving
                  : editingId != null
                    ? "تحديث المستند"
                    : "حفظ المستند"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={previewDoc != null} onOpenChange={(next) => { if (!next) setPreviewDoc(null); }}>
        <DialogContent className="sm:max-w-2xl" dir="rtl">
          <DialogHeader>
            <DialogTitle>معاينة المستند — {previewDoc?.title}</DialogTitle>
          </DialogHeader>
          {previewDoc && (() => {
            const safeUrl = sanitizeAttachmentHref(previewDoc.fileUrl, { allowPdf: true });
            return (
            <div className="space-y-3">
              {!safeUrl ? (
                <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-4 text-xs font-medium text-destructive">
                  تعذّر عرض هذا الرابط لأنه بصيغة غير آمنة.
                </p>
              ) : previewDoc.mimeType?.startsWith("image/") || safeUrl.startsWith("data:image/") ? (
                <div className="max-h-[65vh] overflow-auto rounded-md border bg-muted/20 p-2 text-center">
                  <img src={safeUrl} alt={previewDoc.title} className="mx-auto max-h-[60vh] object-contain" />
                </div>
              ) : (
                <iframe
                  src={safeUrl}
                  title={previewDoc.title}
                  sandbox="allow-same-origin"
                  className="h-[60vh] w-full rounded-md border"
                />
              )}
              <DialogFooter className="flex items-center justify-between sm:justify-between">
                {safeUrl ? (
                  <a
                    href={safeUrl}
                    download={previewDoc.title}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs font-semibold text-primary underline"
                  >
                    تنزيل / فتح الملف الأصلي
                  </a>
                ) : <span />}
                <Button type="button" variant="outline" onClick={() => setPreviewDoc(null)}>
                  إغلاق
                </Button>
              </DialogFooter>
            </div>
            );
          })()}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
