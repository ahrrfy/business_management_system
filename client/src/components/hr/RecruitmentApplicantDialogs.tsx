/** حوارات المتقدّمين في شاشة التوظيف — حوار تفاصيل المتقدّم + حوار إدخال الاستمارة الورقية الشامل. */
import { Badge } from "@/components/ui/badge";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { InfoField, InfoGrid } from "@/components/data-display/InfoGrid";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { MoneyInput } from "@/components/form/MoneyInput";
import { LoadingState } from "@/components/PageState";
import { Input } from "@/components/ui/input";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { EmpAvatar } from "@/lib/hr/ui";
import { downloadApplicantCv } from "@/lib/applicantCvDownload";
import { fmtDate } from "@/lib/date";
import { formatIqd } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import {
  APPLICANT_AVAILABILITY_STATUSES, APPLICANT_EXPERIENCE_LEVELS,
  APPLICANT_SHIFT_PREFERENCES, APPLICANT_STAGES, DEGREES, EMPLOYMENT_TYPES, GENDERS,
  HR_DEPARTMENTS, IRAQ_GOVERNORATES, MARITAL_STATUSES, applicantAvailabilityLabel,
  applicantShiftLabel, applicantSourceLabel, applicantStageLabel, employmentTypeLabel, type ApplicantStage,
} from "@shared/hr";
import { Briefcase, Download, ExternalLink, GraduationCap, MapPin, Phone, Star, UserPlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { selectClsSm } from "@/lib/ui/formStyles";
import { ACTION_LABELS } from "@shared/actionLabels";

const MAX_CV_BYTES = 2 * 1024 * 1024;
const PDF_MIME = "application/pdf" as const;
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document" as const;
const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Baghdad" }).format(new Date());

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(offset, offset + 0x8000)));
  }
  return btoa(binary);
}

export const STAGE_COLOR: Record<string, string> = {
  new: "var(--status-pending)", review: "var(--stock-low)", interview: "var(--chart-check)",
  accepted: "var(--money-positive)", rejected: "var(--money-negative)", archived: "var(--muted-foreground)",
};

export type Applicant = {
  id: number; name: string; jobTitle: string | null; branchId: number | null; vacancyId: number | null;
  source: string; stage: ApplicantStage; appliedDate: string | null; phone: string | null;
  whatsappPhone: string | null; email: string | null; birthDate: string | null; gender: string | null;
  maritalStatus: string | null; governorate: string | null; district: string | null; degree: string | null;
  major: string | null; availabilityStatus: string | null; experience: string | null;
  previousEmployer: string | null; education: string | null; skills: string | null;
  residentialAddress: string | null; department: string | null; preferredBranch: string | null;
  employmentType: string | null; shiftPreference: string | null; expectedSalary: string | null;
  availableFrom: string | null; portfolioUrl: string | null; rating: number | null;
  interviewDate: string | null; rejectionReason: string | null; notes: string | null; hrNotes: string | null; cvFileKey: string | null;
  convertedEmployeeId: number | null;
};

export function Stars({ rating }: { rating: number | null }) {
  const r = rating ?? 0;
  if (r <= 0) return <span className="text-muted-foreground text-2xs">—</span>;
  return (
    <span role="img" className="inline-flex items-center text-[var(--sem-warn)]" aria-label={`${r} نجوم`}>
      {Array.from({ length: r }, (_, k) => <Star key={k} aria-hidden className="size-3" style={{ fill: "currentColor" }} />)}
    </span>
  );
}

/* ====================== حوار تفاصيل المتقدّم ====================== */
export function ApplicantDetailDialog({
  id, onClose, vacancies, onConvertToEmployee, onOpenEmployee, canSetRating = true, canConvertEmployee = true,
}: {
  id: number | null; onClose: () => void; vacancies: { id: number; title: string }[];
  onConvertToEmployee: (applicantId: number) => void; onOpenEmployee?: (employeeId: number) => void;
  canSetRating?: boolean; canConvertEmployee?: boolean;
}) {
  const utils = trpc.useUtils();
  const q = trpc.recruitment.get.useQuery({ id: id ?? 0 }, { enabled: id != null });
  const [isDownloading, setIsDownloading] = useState(false);
  const a = q.data as Applicant | null | undefined;
  const [rating, setRating] = useState(0);
  const [stage, setStage] = useState<ApplicantStage>("new");
  const [interviewDate, setInterviewDate] = useState("");
  const [rejectionReason, setRejectionReason] = useState("");
  const [hrNotes, setHrNotes] = useState("");

  const syncedIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (id == null) { syncedIdRef.current = null; return; }
    if (!a || syncedIdRef.current === a.id) return;
    syncedIdRef.current = a.id;
    setStage(a.stage); setInterviewDate(a.interviewDate ?? "");
    setRejectionReason(a.rejectionReason ?? ""); setHrNotes(a.hrNotes ?? "");
  }, [id, a]);

  useEffect(() => { if (a) setRating(a.rating ?? 0); }, [a?.id, a?.rating]);

  const saveReview = trpc.recruitment.setRating.useMutation({
    onSuccess: () => {
      notify.ok("حُفظت بيانات التقييم والمراجعة");
      void utils.recruitment.get.invalidate({ id: id ?? 0 });
      void utils.recruitment.list.invalidate();
    },
    onError: (e) => { setRating(a?.rating ?? 0); notify.err(e); },
  });

  const vacancyTitle = a?.vacancyId != null ? (vacancies.find((v) => v.id === a.vacancyId)?.title ?? null) : null;
  const positionTitle = vacancyTitle || a?.jobTitle || "تقديم عام";

  async function handleCvDownload() {
    if (!a?.cvFileKey || isDownloading) return;
    setIsDownloading(true);
    try { await downloadApplicantCv(a.cvFileKey, a.name); notify.ok("بدأ تنزيل السيرة الذاتية"); }
    catch (error) { notify.err(error); }
    finally { setIsDownloading(false); }
  }

  function handleQuickRating(nextRating: number) {
    if (!a) return;
    const r = rating === nextRating ? 0 : nextRating;
    setRating(r); saveReview.mutate({ id: a.id, rating: r });
  }

  return (
    <Dialog open={id != null} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl" dir="rtl">
        <DialogHeader><DialogTitle>تفاصيل المتقدّم</DialogTitle></DialogHeader>
        {q.isLoading ? <LoadingState /> : !a ? (
          <p className="text-sm text-muted-foreground py-4 text-center">تعذّر تحميل بيانات المتقدّم.</p>
        ) : (
          <div className="space-y-5">
            <header className="flex flex-col gap-3 rounded-lg border bg-muted/20 p-4 sm:flex-row sm:items-center">
              <EmpAvatar name={a.name} sizePx={52} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-lg font-bold">{a.name}</div>
                <div className="mt-0.5 text-sm text-muted-foreground">{positionTitle}</div>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Badge variant="outline" className="gap-1.5"><span className="size-2 rounded-full" style={{ background: STAGE_COLOR[a.stage] }} />{applicantStageLabel(a.stage)}</Badge>
                  <Badge variant="secondary">{applicantSourceLabel(a.source)}</Badge>
                  {a.department && <Badge variant="outline">{a.department}</Badge>}
                </div>
              </div>
              {a.convertedEmployeeId != null ? (
                <Button size="sm" variant="secondary" onClick={() => onOpenEmployee?.(a.convertedEmployeeId!)}><UserPlus className="size-4" /> عين كموظف (#{a.convertedEmployeeId})</Button>
              ) : canConvertEmployee ? (
                <Button size="sm" variant="default" onClick={() => onConvertToEmployee(a.id)}><UserPlus className="size-4" /> تعيين كموظف</Button>
              ) : null}
            </header>
            <section className="space-y-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold"><Phone aria-hidden className="size-4 text-muted-foreground" /> البيانات الشخصية والتواصل</h3>
              <InfoGrid density="wide">
                <InfoField label="رقم الهاتف الأساسي" kind="phone" value={a.phone ? <a href={`tel:${a.phone}`} className="hover:text-primary hover:underline">{a.phone}</a> : "غير مسجل"} />
                <InfoField label="واتساب / هاتف بديل" kind="phone" value={a.whatsappPhone ? <a href={`tel:${a.whatsappPhone}`} className="hover:text-primary hover:underline">{a.whatsappPhone}</a> : "غير مسجل"} />
                <InfoField label="البريد الإلكتروني" value={a.email ? <a href={`mailto:${a.email}`} className="break-all hover:text-primary hover:underline" dir="ltr">{a.email}</a> : "غير مسجل"} />
                <InfoField label="تاريخ الميلاد" kind="date" value={a.birthDate ? fmtDate(a.birthDate) : "غير مذكور"} />
                <InfoField label="الجنس" value={a.gender || "غير مذكور"} />
                <InfoField label="الحالة الاجتماعية" value={a.maritalStatus || "غير مذكورة"} />
                <InfoField label="المحافظة" value={a.governorate || "غير مذكورة"} />
                <InfoField label="القضاء / المنطقة" value={a.district || "غير مذكور"} />
                <InfoField label={<span className="inline-flex items-center gap-1.5"><MapPin aria-hidden className="size-3.5" /> عنوان السكن التفصيلي</span>} value={a.residentialAddress || "غير مذكور"} span={2} />
              </InfoGrid>
            </section>
            <section className="space-y-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold"><GraduationCap aria-hidden className="size-4 text-muted-foreground" /> المؤهل العلمي والخبرة والمهارات</h3>
              <InfoGrid density="wide">
                <InfoField label="التحصيل الدراسي" value={a.degree || "غير مذكور"} />
                <InfoField label="التخصص الدراسي" value={a.major || "غير مذكور"} />
                <InfoField label="الجامعة / المعهد وسنة التخرج" value={a.education || "غير مذكور"} />
                <InfoField label="حالة التفرّغ الحالية" value={a.availabilityStatus ? applicantAvailabilityLabel(a.availabilityStatus) : "غير مذكورة"} />
                <InfoField label="سنوات الخبرة" value={a.experience || "غير مذكورة"} />
                <InfoField label="آخر جهة عمل / مسمى سابق" value={a.previousEmployer || "غير مذكور"} />
                <InfoField label="المهارات والبرامج المتقنة" value={a.skills || "غير مذكورة"} span={2} />
                <InfoField label="الأعمال النموذجية" span={2} value={a.portfolioUrl ? <a href={a.portfolioUrl} target="_blank" rel="noopener noreferrer" className="inline-flex max-w-full items-center gap-1.5 text-primary hover:underline" dir="ltr"><span className="truncate">{a.portfolioUrl}</span><ExternalLink aria-hidden className="size-3.5 shrink-0" /></a> : "غير مرفقة"} />
              </InfoGrid>
            </section>
            <section className="space-y-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold"><Briefcase aria-hidden className="size-4 text-muted-foreground" /> تفضيلات الوظيفة والدوام</h3>
              <InfoGrid density="wide">
                <InfoField label="الوظيفة المتقدّم لها" value={positionTitle} />
                <InfoField label="القسم المفضّل" value={a.department || "غير محدد"} />
                <InfoField label="الفرع المفضّل للعمل" value={a.preferredBranch || "أي فرع متاح"} />
                <InfoField label="نوع الدوام" value={a.employmentType ? employmentTypeLabel(a.employmentType) : "غير محدد"} />
                <InfoField label="الشفت المفضّل" value={a.shiftPreference ? applicantShiftLabel(a.shiftPreference) : "غير محدد"} />
                <InfoField label="الراتب الشهري المتوقع" value={a.expectedSalary ? formatIqd(a.expectedSalary) : "غير محدد"} />
                <InfoField label="تاريخ الجاهزية للمباشرة" kind="date" value={a.availableFrom ? fmtDate(a.availableFrom) : "فوراً / غير محدد"} />
                <InfoField label="تاريخ التقديم" value={a.appliedDate ? fmtDate(a.appliedDate) : "غير مسجل"} kind="date" />
                <InfoField label="نبذة وملاحظات المتقدّم" value={a.notes || "غير مذكورة"} span={2} />
              </InfoGrid>
            </section>
            <section className="space-y-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold"><Star aria-hidden className="size-4 text-muted-foreground" /> التقييم والمراجعة الإدارية</h3>
              <div className="rounded-lg border bg-muted/15 p-3 space-y-3">
                <div className="flex items-center justify-between gap-3 border-b pb-3">
                  <span className="text-xs font-medium text-muted-foreground">التقييم الأولي (اضغط للتعديل)</span>
                  <div className="flex items-center gap-1">
                    {[1, 2, 3, 4, 5].map((n) => (
                      <button key={n} type="button" onClick={() => canSetRating && handleQuickRating(n)} disabled={!canSetRating || saveReview.isPending} className="p-0.5 text-[var(--sem-warn)] hover:scale-110 transition-transform disabled:opacity-60" aria-label={`${n} نجوم`}>
                        <Star className="size-4" style={{ fill: n <= rating ? "currentColor" : "transparent" }} />
                      </button>
                    ))}
                  </div>
                </div>
                <div className="grid sm:grid-cols-3 gap-3">
                  <div className="space-y-1"><Label htmlFor="rec-rev-stage" className="text-xs">المرحلة الحالية</Label><AppSelect id="rec-rev-stage" aria-label="المرحلة الحالية" className={selectClsSm + " w-full"} value={stage} onValueChange={(next) => setStage(next as ApplicantStage)} disabled={!canSetRating || a.convertedEmployeeId != null}>{APPLICANT_STAGES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}</AppSelect></div>
                  <div className="space-y-1"><Label htmlFor="rec-rev-date" className="text-xs">موعد المقابلة</Label><Input id="rec-rev-date" aria-label="موعد المقابلة" type="date" value={interviewDate} onChange={(e) => setInterviewDate(e.target.value)} disabled={!canSetRating} /></div>
                  <div className="space-y-1"><Label htmlFor="rec-rev-reject" className="text-xs">سبب الرفض / الاعتذار (عند الرفض)</Label><Input id="rec-rev-reject" aria-label="سبب الرفض أو الاعتذار" value={rejectionReason} onChange={(e) => setRejectionReason(e.target.value)} placeholder="اختياري — يحفظ في سجل المتقدم" maxLength={500} disabled={!canSetRating} /></div>
                </div>
                <div className="space-y-1"><Label htmlFor="rec-rev-notes" className="text-xs">ملاحظات الموارد البشرية والمقابلة</Label><Textarea id="rec-rev-notes" aria-label="ملاحظات الموارد البشرية والمقابلة" value={hrNotes} onChange={(e) => setHrNotes(e.target.value)} rows={3} placeholder="ملاحظات المقابلة، التقييم الفني، أو توصيات التوظيف…" disabled={!canSetRating} /></div>
                {canSetRating && (
                  <div className="flex justify-end">
                    <Button size="sm" onClick={() => saveReview.mutate({ id: a.id, rating, stage, hrNotes: hrNotes.trim() || null, interviewDate: interviewDate.trim() || null, rejectionReason: rejectionReason.trim() || null })} disabled={saveReview.isPending}>
                      {saveReview.isPending ? ACTION_LABELS.saving : "حفظ التقييم والملاحظات"}
                    </Button>
                  </div>
                )}
              </div>
            </section>
          </div>
        )}
        <DialogFooter className="gap-2 sm:justify-between">
          {a?.cvFileKey ? (
            <Button type="button" onClick={() => void handleCvDownload()} disabled={isDownloading}>
              <Download aria-hidden className="size-4" /> {isDownloading ? ACTION_LABELS.downloading : "تنزيل السيرة الذاتية"}
            </Button>
          ) : <span />}
          <Button variant="outline" onClick={onClose}>إغلاق</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ====================== استمارة ورقية (إدخال الموظف) ====================== */
export function PaperDialog({
  open, onClose, onSaved, vacancies, branches, canChooseCompanyWide = false,
}: {
  open: boolean; onClose: () => void; onSaved: () => void;
  vacancies: { id: number; title: string; department: string | null; employmentType: string; branchId?: number | null }[];
  branches: { id: number; name: string }[]; canChooseCompanyWide?: boolean;
}) {
  const defaultBranchId = !canChooseCompanyWide && branches[0]?.id ? String(branches[0].id) : "";
  const [name, setName] = useState(""); const [vacancyId, setVacancyId] = useState("");
  const [branchId, setBranchId] = useState(defaultBranchId); const [jobTitle, setJobTitle] = useState("");
  const [department, setDepartment] = useState(""); const [appliedDate, setAppliedDate] = useState(() => todayIso());
  const [phone, setPhone] = useState(""); const [whatsappPhone, setWhatsappPhone] = useState("");
  const [email, setEmail] = useState(""); const [birthDate, setBirthDate] = useState("");
  const [gender, setGender] = useState(""); const [maritalStatus, setMaritalStatus] = useState("");
  const [governorate, setGovernorate] = useState(""); const [district, setDistrict] = useState("");
  const [residentialAddress, setResidentialAddress] = useState(""); const [degree, setDegree] = useState("");
  const [major, setMajor] = useState(""); const [education, setEducation] = useState("");
  const [availabilityStatus, setAvailabilityStatus] = useState(""); const [experience, setExperience] = useState("");
  const [previousEmployer, setPreviousEmployer] = useState(""); const [skills, setSkills] = useState("");
  const [preferredBranch, setPreferredBranch] = useState(""); const [employmentType, setEmploymentType] = useState("");
  const [shiftPreference, setShiftPreference] = useState(""); const [expectedSalary, setExpectedSalary] = useState("");
  const [availableFrom, setAvailableFrom] = useState(""); const [portfolioUrl, setPortfolioUrl] = useState("");
  const [source, setSource] = useState<"paper" | "archive">("paper"); const [stage, setStage] = useState<string>("new");
  const [rating, setRating] = useState(0); const [interviewDate, setInterviewDate] = useState("");
  const [notes, setNotes] = useState(""); const [cvFile, setCvFile] = useState<File | null>(null);
  const [encodingCv, setEncodingCv] = useState(false); const submitSeqRef = useRef(0);

  useEffect(() => {
    if (!canChooseCompanyWide) {
      const locked = branches[0]?.id ? String(branches[0].id) : "";
      if (branchId !== locked) setBranchId(locked);
    } else if (!open && branchId !== "") {
      setBranchId("");
    }
  }, [canChooseCompanyWide, branches, branchId, open]);

  const create = trpc.recruitment.create.useMutation({
    onSuccess: () => { notify.ok("حُفظ المتقدّم في مسار التوظيف"); reset(); onSaved(); onClose(); },
    onError: (e) => notify.err(e),
  });

  function reset() {
    submitSeqRef.current += 1;
    setName(""); setVacancyId(""); setBranchId(defaultBranchId); setJobTitle(""); setDepartment("");
    setAppliedDate(todayIso()); setPhone(""); setWhatsappPhone(""); setEmail(""); setBirthDate("");
    setGender(""); setMaritalStatus(""); setGovernorate(""); setDistrict(""); setResidentialAddress("");
    setDegree(""); setMajor(""); setEducation(""); setAvailabilityStatus(""); setExperience("");
    setPreviousEmployer(""); setSkills(""); setPreferredBranch(""); setEmploymentType("");
    setShiftPreference(""); setExpectedSalary(""); setAvailableFrom(""); setPortfolioUrl("");
    setSource("paper"); setStage("new"); setRating(0); setInterviewDate(""); setNotes(""); setCvFile(null);
  }

  function selectCv(file: File | undefined, input: HTMLInputElement) {
    if (!file) { setCvFile(null); return; }
    const lower = file.name.toLowerCase();
    if (!lower.endsWith(".pdf") && !lower.endsWith(".docx")) {
      setCvFile(null); input.value = ""; notify.err("يسمح بإرفاق PDF أو DOCX فقط"); return;
    }
    if (file.size < 1 || file.size > MAX_CV_BYTES) {
      setCvFile(null); input.value = ""; notify.err("يجب ألا يتجاوز حجم السيرة الذاتية 2MB"); return;
    }
    setCvFile(file);
  }

  async function submit() {
    if (!name.trim()) return notify.err("اسم المتقدّم مطلوب");
    const seq = ++submitSeqRef.current;
    let cv: { fileName: string; mimeType: typeof PDF_MIME | typeof DOCX_MIME; base64: string } | undefined;
    if (cvFile) {
      setEncodingCv(true);
      try {
        const isDocx = cvFile.name.toLowerCase().endsWith(".docx");
        cv = { fileName: cvFile.name, mimeType: isDocx ? DOCX_MIME : PDF_MIME, base64: await fileToBase64(cvFile) };
      } catch {
        notify.err("تعذّرت قراءة ملف السيرة الذاتية"); return;
      } finally {
        setEncodingCv(false);
      }
      if (submitSeqRef.current !== seq) return;
    }
    create.mutate({
      name: name.trim(), vacancyId: vacancyId ? Number(vacancyId) : undefined,
      branchId: branchId ? Number(branchId) : undefined, jobTitle: vacancyId ? undefined : jobTitle.trim() || undefined,
      department: department.trim() || undefined, appliedDate: appliedDate.trim() || undefined,
      phone: phone.trim() || undefined, whatsappPhone: whatsappPhone.trim() || undefined,
      email: email.trim() || undefined, birthDate: birthDate.trim() || undefined,
      gender: (gender || undefined) as never, maritalStatus: (maritalStatus || undefined) as never,
      governorate: governorate.trim() || undefined, district: district.trim() || undefined,
      residentialAddress: residentialAddress.trim() || undefined, degree: (degree || undefined) as never,
      major: major.trim() || undefined, education: education.trim() || undefined,
      availabilityStatus: (availabilityStatus || undefined) as never, experience: experience.trim() || undefined,
      previousEmployer: previousEmployer.trim() || undefined, skills: skills.trim() || undefined,
      preferredBranch: preferredBranch.trim() || undefined, employmentType: (employmentType || undefined) as never,
      shiftPreference: (shiftPreference || undefined) as never, expectedSalary: expectedSalary.trim() || undefined,
      availableFrom: availableFrom.trim() || undefined, portfolioUrl: portfolioUrl.trim() || undefined,
      interviewDate: interviewDate.trim() || undefined, notes: notes.trim() || undefined, hrNotes: notes.trim() || undefined,
      source, stage: stage as never, rating, cv,
    });
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o && !create.isPending && !encodingCv) { reset(); onClose(); } }}>
      <DialogContent className="sm:max-w-4xl max-h-[90vh] overflow-y-auto" dir="rtl">
        <DialogHeader><DialogTitle>إدخال استمارة ورقية إلى النظام</DialogTitle></DialogHeader>
        <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
          <div className="space-y-1.5"><Label htmlFor="rec-paper-name">اسم المتقدّم الرباعي <span className="text-destructive">*</span></Label><Input id="rec-paper-name" aria-label="اسم المتقدّم الرباعي" value={name} onChange={(e) => setName(e.target.value)} placeholder="الاسم الكامل" /></div>
          <div className="space-y-1.5"><Label>الهاتف الأساسي</Label><IntlPhoneInput value={phone} onChange={setPhone} ariaLabel="هاتف المرشح" /></div>
          <div className="space-y-1.5"><Label>رقم واتساب / هاتف بديل</Label><IntlPhoneInput value={whatsappPhone} onChange={setWhatsappPhone} ariaLabel="واتساب المرشح" /></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-email">البريد الإلكتروني</Label><Input id="rec-paper-email" aria-label="البريد الإلكتروني" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={100} dir="ltr" type="email" placeholder="name@example.com" /></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-birth">تاريخ الميلاد</Label><Input id="rec-paper-birth" aria-label="تاريخ الميلاد" type="date" value={birthDate} onChange={(e) => setBirthDate(e.target.value)} /></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-gender">الجنس</Label><AppSelect id="rec-paper-gender" aria-label="الجنس" className={selectClsSm + " w-full"} value={gender} onValueChange={setGender}><option value="">— اختر —</option>{GENDERS.map((g) => <option key={g} value={g}>{g}</option>)}</AppSelect></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-marital">الحالة الاجتماعية</Label><AppSelect id="rec-paper-marital" aria-label="الحالة الاجتماعية" className={selectClsSm + " w-full"} value={maritalStatus} onValueChange={setMaritalStatus}><option value="">— اختر —</option>{MARITAL_STATUSES.map((m) => <option key={m} value={m}>{m}</option>)}</AppSelect></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-gov">المحافظة</Label><AppSelect id="rec-paper-gov" aria-label="المحافظة" className={selectClsSm + " w-full"} value={governorate} onValueChange={setGovernorate}><option value="">— اختر المحافظة —</option>{IRAQ_GOVERNORATES.map((g) => <option key={g} value={g}>{g}</option>)}</AppSelect></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-district">القضاء / المنطقة</Label><Input id="rec-paper-district" aria-label="القضاء أو المنطقة" value={district} onChange={(e) => setDistrict(e.target.value)} maxLength={120} placeholder="مثال: الكرادة، الدورة" /></div>
          <div className="space-y-1.5 sm:col-span-2 lg:col-span-3"><Label htmlFor="rec-paper-addr">عنوان السكن التفصيلي / أقرب نقطة دالة</Label><Input id="rec-paper-addr" aria-label="عنوان السكن التفصيلي" value={residentialAddress} onChange={(e) => setResidentialAddress(e.target.value)} maxLength={255} placeholder="مثال: بغداد — الكرادة — قرب ساحة كهرمانة" autoComplete="street-address" /></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-degree">التحصيل الدراسي</Label><AppSelect id="rec-paper-degree" aria-label="التحصيل الدراسي" className={selectClsSm + " w-full"} value={degree} onValueChange={setDegree}><option value="">— اختر المؤهل —</option>{DEGREES.map((d) => <option key={d} value={d}>{d}</option>)}</AppSelect></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-major">التخصص الدراسي</Label><Input id="rec-paper-major" aria-label="التخصص الدراسي" value={major} onChange={(e) => setMajor(e.target.value)} placeholder="مثال: تصميم كرافيك، محاسبة" /></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-edu">الجامعة / المعهد وسنة التخرج</Label><Input id="rec-paper-edu" aria-label="الجامعة أو المعهد وسنة التخرج" value={education} onChange={(e) => setEducation(e.target.value)} placeholder="مثال: جامعة بغداد — ٢٠٢٢" /></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-avail">حالة التفرّغ الحالية</Label><AppSelect id="rec-paper-avail" aria-label="حالة التفرّغ الحالية" className={selectClsSm + " w-full"} value={availabilityStatus} onValueChange={setAvailabilityStatus}><option value="">— اختر حالة التفرّغ —</option>{APPLICANT_AVAILABILITY_STATUSES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}</AppSelect></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-exp">سنوات الخبرة</Label><Input id="rec-paper-exp" aria-label="سنوات الخبرة" value={experience} onChange={(e) => setExperience(e.target.value)} list="rec-exp-levels" placeholder="مثال: ٣ – ٥ سنوات" /><datalist id="rec-exp-levels">{APPLICANT_EXPERIENCE_LEVELS.map((lvl) => <option key={lvl} value={lvl} />)}</datalist></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-emp">آخر جهة عمل / مسمى سابق</Label><Input id="rec-paper-emp" aria-label="آخر جهة عمل أو مسمى سابق" value={previousEmployer} onChange={(e) => setPreviousEmployer(e.target.value)} placeholder="اسم الشركة أو المطبعة السابقة" /></div>
          <div className="space-y-1.5 sm:col-span-2 lg:col-span-3"><Label htmlFor="rec-paper-skills">المهارات والبرامج المتقنة</Label><Input id="rec-paper-skills" aria-label="المهارات والبرامج المتقنة" value={skills} onChange={(e) => setSkills(e.target.value)} placeholder="مثال: Photoshop, Illustrator, Excel، مبيعات، كاشير" /></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-vac">ربط بوظيفة شاغرة (اختياري)</Label><AppSelect id="rec-paper-vac" aria-label="ربط بوظيفة شاغرة" className={selectClsSm + " w-full"} value={vacancyId} onValueChange={(next) => { setVacancyId(next); const found = vacancies.find((v) => String(v.id) === next); setJobTitle(found ? found.title : ""); setDepartment(found?.department ?? ""); setEmploymentType(found?.employmentType ?? ""); if (canChooseCompanyWide) setBranchId(found?.branchId != null ? String(found.branchId) : ""); }}><option value="">— تقديم عام (بدون شاغر محدد) —</option>{vacancies.map((v) => <option key={v.id} value={String(v.id)}>{v.title}</option>)}</AppSelect></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-job">الوظيفة المتقدّم لها</Label><Input id="rec-paper-job" aria-label="الوظيفة المتقدّم لها" value={jobTitle} onChange={(e) => setJobTitle(e.target.value)} maxLength={vacancyId ? 200 : 100} disabled={Boolean(vacancyId)} placeholder="مثال: مصمم جرافيك" list="rec-jobs" /><datalist id="rec-jobs">{HR_DEPARTMENTS.map((d) => <option key={d} value={d} />)}</datalist></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-dept">القسم المفضّل</Label><AppSelect id="rec-paper-dept" aria-label="القسم المفضّل" className={selectClsSm + " w-full"} value={department} onValueChange={setDepartment} disabled={Boolean(vacancyId && vacancies.find((v) => String(v.id) === vacancyId)?.department)}><option value="">— اختر القسم —</option>{department && !(HR_DEPARTMENTS as readonly string[]).includes(department) && <option value={department}>{department}</option>}{HR_DEPARTMENTS.map((d) => <option key={d} value={d}>{d}</option>)}</AppSelect></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-branch">فرع المتابعة الإدارية</Label><AppSelect id="rec-paper-branch" aria-label="فرع المتابعة الإدارية" className={selectClsSm + " w-full"} value={branchId} onValueChange={setBranchId} disabled={!canChooseCompanyWide || Boolean(vacancyId && vacancies.find((v) => String(v.id) === vacancyId)?.branchId != null)}>{canChooseCompanyWide && <option value="">— عام للشركة —</option>}{branches.map((b) => <option key={b.id} value={String(b.id)}>{b.name}</option>)}</AppSelect></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-pref-branch">الفرع المفضّل للمتقدّم</Label><AppSelect id="rec-paper-pref-branch" aria-label="الفرع المفضّل للمتقدّم" className={selectClsSm + " w-full"} value={preferredBranch} onValueChange={setPreferredBranch}><option value="">— أي فرع متاح —</option>{branches.map((b) => <option key={b.id} value={b.name}>{b.name}</option>)}</AppSelect></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-emptype">نوع الدوام</Label><AppSelect id="rec-paper-emptype" aria-label="نوع الدوام" className={selectClsSm + " w-full"} value={employmentType} onValueChange={setEmploymentType}><option value="">— اختر نوع الدوام —</option>{EMPLOYMENT_TYPES.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}</AppSelect></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-shift">الشفت المفضّل</Label><AppSelect id="rec-paper-shift" aria-label="الشفت المفضّل" className={selectClsSm + " w-full"} value={shiftPreference} onValueChange={setShiftPreference}><option value="">— اختر الشفت —</option>{APPLICANT_SHIFT_PREFERENCES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}</AppSelect></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-salary">الراتب الشهري المتوقع (د.ع)</Label><MoneyInput id="rec-paper-salary" ariaLabel="الراتب الشهري المتوقع" value={expectedSalary} onChange={setExpectedSalary} decimals={0} placeholder="مثال: 600,000" /></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-avail-from">تاريخ الجاهزية للمباشرة</Label><Input id="rec-paper-avail-from" aria-label="تاريخ الجاهزية للمباشرة" type="date" value={availableFrom} onChange={(e) => setAvailableFrom(e.target.value)} /></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-applied">تاريخ التقديم الورقي</Label><Input id="rec-paper-applied" aria-label="تاريخ التقديم الورقي" type="date" value={appliedDate} onChange={(e) => setAppliedDate(e.target.value)} /></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-source">المصدر</Label><AppSelect id="rec-paper-source" aria-label="المصدر" className={selectClsSm + " w-full"} value={source} onValueChange={(next) => setSource(next as "paper" | "archive")}><option value="paper">استمارة ورقية</option><option value="archive">أرشيف</option></AppSelect></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-stage">المرحلة</Label><AppSelect id="rec-paper-stage" aria-label="المرحلة" className={selectClsSm + " w-full"} value={stage} onValueChange={(next) => setStage(next)}>{APPLICANT_STAGES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}</AppSelect></div>
          <div className="space-y-1.5"><Label htmlFor="rec-paper-interview">موعد المقابلة (اختياري)</Label><Input id="rec-paper-interview" aria-label="موعد المقابلة" type="date" value={interviewDate} onChange={(e) => setInterviewDate(e.target.value)} /></div>
          <div className="space-y-1.5 sm:col-span-2"><Label htmlFor="rec-paper-portfolio">الأعمال النموذجية (Portfolio)</Label><Input id="rec-paper-portfolio" aria-label="رابط الأعمال النموذجية" value={portfolioUrl} onChange={(e) => setPortfolioUrl(e.target.value)} maxLength={500} type="url" dir="ltr" placeholder="https://portfolio.example.com" autoComplete="url" /></div>
          <div className="space-y-1.5 sm:col-span-2"><Label htmlFor="rec-paper-cv">مرفق السيرة الذاتية / الاستمارة الممسوحة (PDF أو DOCX حتى 2MB)</Label><Input id="rec-paper-cv" aria-label="مرفق السيرة الذاتية أو الاستمارة الممسوحة" type="file" accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" onChange={(event) => selectCv(event.currentTarget.files?.[0], event.currentTarget)} /></div>
          <div className="space-y-1.5">
            <Label>التقييم المبدئي</Label>
            <div className="flex items-center gap-1 pt-1">
              {[1, 2, 3, 4, 5].map((n) => (
                <button key={n} type="button" onClick={() => setRating(rating === n ? 0 : n)} className="p-0.5 text-[var(--sem-warn)]" aria-label={`${n} نجوم`}>
                  <Star className="size-5" style={{ fill: n <= rating ? "currentColor" : "transparent" }} />
                </button>
              ))}
              {rating > 0 && <button type="button" className="text-xs text-muted-foreground ms-2" onClick={() => setRating(0)}>مسح</button>}
            </div>
          </div>
          <div className="space-y-1.5 sm:col-span-2 lg:col-span-3"><Label htmlFor="rec-paper-notes">ملاحظات الموظف المختص</Label><Textarea id="rec-paper-notes" aria-label="ملاحظات الموظف المختص" value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} placeholder="خبرات سابقة، مهارات، انطباع أولي…" /></div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => { reset(); onClose(); }} disabled={create.isPending || encodingCv}>إلغاء</Button>
          <Button onClick={() => void submit()} disabled={create.isPending || encodingCv}>{create.isPending || encodingCv ? ACTION_LABELS.saving : "حفظ في مسار التوظيف"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
