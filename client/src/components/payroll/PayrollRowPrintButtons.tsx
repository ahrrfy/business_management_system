import { Printer } from "lucide-react";
import { notify } from "@/lib/notify";
import {
  printPayslip,
  printPayslipThermal,
  type PrintablePayslipInput,
} from "@/lib/printing/printPayslip";

export function PayrollRowPrintButtons({
  employeeName,
  getData,
}: {
  employeeName?: string | null;
  getData: () => PrintablePayslipInput | null;
}) {
  const name = employeeName ?? "";
  return (
    <>
      <button
        type="button"
        onClick={() => {
          const data = getData();
          if (data && !printPayslip(data)) {
            notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
          }
        }}
        className="text-xs text-muted-foreground hover:text-foreground inline-flex items-center gap-0.5"
        aria-label={`طباعة قسيمة راتب A4 ${name}`.trim()}
        title="طباعة قسيمة راتب A4"
      >
        <Printer aria-hidden className="size-3.5" />
        <span>A4</span>
      </button>
      <button
        type="button"
        onClick={() => {
          const data = getData();
          if (!data) return;
          void printPayslipThermal(data)
            .then((res) => {
              if (!res.ok) notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
            })
            .catch((err) => notify.err(err));
        }}
        className="text-xs text-muted-foreground hover:text-foreground inline-flex items-center gap-0.5"
        aria-label={`إيصال راتب 80مم ${name}`.trim()}
        title="طباعة إيصال راتب حراري 80مم"
      >
        <span>80مم</span>
      </button>
    </>
  );
}
