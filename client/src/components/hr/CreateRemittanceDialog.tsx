import { useRef, useState } from "react";
import { ImageUploader, type ImageItem } from "@/components/form/ImageUploader";
import { MoneyInput } from "@/components/form/MoneyInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { newClientRequestId } from "@/lib/countQueue";
import { iqd } from "@/lib/hr/ui";
import { D, moneyInput, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";

type StatutorySummary = RouterOutputs["payroll"]["statutoryObligationSummary"][number];

export function CreateRemittanceDialog({
  open,
  onClose,
  branches,
  obligations,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  branches: RouterOutputs["branches"]["list"];
  obligations: StatutorySummary[];
  onDone: () => Promise<void> | void;
}) {
  const { can } = useCatalogPeopleOperationAccess();
  const me = trpc.auth.me.useQuery(undefined, { enabled: open });
  const [kind, setKind] = useState<"INCOME_TAX" | "SOCIAL_SECURITY">("INCOME_TAX");
  const [branchId, setBranchId] = useState("");
  const [amount, setAmount] = useState("");
  const [authority, setAuthority] = useState("");
  const [reference, setReference] = useState("");
  const [documents, setDocuments] = useState<ImageItem[]>([]);
  const isOwner = me.data?.isOwner === true;
  const requestId = useRef(newClientRequestId());

  const create = trpc.payroll.createRemittance.useMutation({
    onSuccess: async (result) => {
      const autoApproved = (result as { status?: string }).status === "APPROVED" || isOwner;
      notify.ok(
        result.replayed
          ? "الطلب موجود مسبقا ولم يتكرر"
          : autoApproved
            ? "تم انشاء طلب التحويل واعتماده تلقائيا للمالك؛ جاهز للدفع"
            : "تم انشاء طلب التحويل بانتظار اعتماد مالك نشط",
      );
      requestId.current = newClientRequestId();
      setAmount("");
      setAuthority("");
      setReference("");
      setDocuments([]);
      onClose();
      await onDone();
    },
    onError: (error) => notify.err(error),
  });

  const selectedBranch = branchId || String(me.data?.branchId ?? branches[0]?.id ?? "");
  const available =
    obligations.find(
      (row) => row.kind === kind && Number(row.branchIdSnapshot) === Number(selectedBranch),
    )?.remainingAmount ?? "0";
  const parsedAmount = moneyInput(amount);
  const valid =
    !!selectedBranch &&
    !/[.,-]$/.test(amount.trim()) &&
    parsedAmount.gt(0) &&
    parsedAmount.lte(D(available)) &&
    !!authority.trim() &&
    !!reference.trim() &&
    !!documents[0]?.dataUrl;

  return (
    <Dialog open={open} onOpenChange={(value) => !value && onClose()}>
      <DialogContent className="sm:max-w-lg max-h-[90dvh] overflow-y-auto">
        <DialogHeader><DialogTitle>طلب تحويل استقطاعات قانونية</DialogTitle></DialogHeader>
        <div className="space-y-3 py-1">
          <div>
            <Label htmlFor="remit-kind">نوع الالتزام</Label>
            <AppSelect id="remit-kind" value={kind} onValueChange={(value) => setKind(value as typeof kind)} className="w-full">
              <option value="INCOME_TAX">ضريبة الدخل</option>
              <option value="SOCIAL_SECURITY">الضمان الاجتماعي</option>
            </AppSelect>
            <p className="mt-1 text-xs text-muted-foreground">المتاح للتخصيص: {iqd(available)} د.ع</p>
          </div>
          <div>
            <Label htmlFor="remit-branch">فرع الدفع</Label>
            <AppSelect id="remit-branch" value={selectedBranch} onValueChange={setBranchId} className="w-full">
              {branches.map((branch) => <option key={branch.id} value={String(branch.id)}>{branch.name}</option>)}
            </AppSelect>
          </div>
          <div>
            <Label htmlFor="remit-amount">المبلغ (د.ع)</Label>
            <MoneyInput id="remit-amount" value={amount} onChange={setAmount} decimals={2} placeholder="0" ariaLabel="مبلغ التحويل" />
          </div>
          <div>
            <Label htmlFor="remit-authority">الجهة المستلمة</Label>
            <Input id="remit-authority" value={authority} onChange={(event) => setAuthority(event.target.value)} maxLength={200} placeholder="الجهة الضريبية أو دائرة الضمان" />
          </div>
          <div>
            <Label htmlFor="remit-ref">رقم الكتاب/المطالبة</Label>
            <Input id="remit-ref" value={reference} onChange={(event) => setReference(event.target.value)} maxLength={100} dir="ltr" />
          </div>
          <div>
            <Label>المستند المؤيد (إلزامي)</Label>
            <ImageUploader value={documents} onChange={setDocuments} maxItems={1} maxSizeMB={2} singlePrimary={false} hint="صورة كتاب الجهة أو المطالبة الرسمية." />
          </div>
          <p className="rounded-md border bg-muted/30 p-2 text-xs text-muted-foreground">
            {isOwner
              ? "بصفتك المالك النشط يعتمد طلب التحويل تلقائيا فور الحفظ بلا خروج نقدي حتى تنفذ الدفع."
              : "انشاء الطلب لا يخرج نقدا. يلزم مالك نشط للاعتماد ثم الدفع."}
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>إلغاء</Button>
          <Button
            disabled={!can("payroll.createRemittance") || !valid || create.isPending}
            onClick={() =>
              create.mutate({
                kind,
                payingBranchId: Number(selectedBranch),
                amount: round2(moneyInput(amount)).toFixed(2),
                authorityName: authority.trim(),
                referenceNumber: reference.trim(),
                supportingDocumentUrl: documents[0]!.dataUrl!,
                clientRequestId: requestId.current,
              })
            }
          >
            {create.isPending ? "جارٍ الإنشاء…" : "إنشاء الطلب"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
