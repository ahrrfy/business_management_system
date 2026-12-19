import { Tag } from "lucide-react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import {
  seedReceivedPurchaseLabels,
  type ReceivedPurchaseLabelSourceItem,
} from "@/lib/labelQueueSeed";
import { notify } from "@/lib/notify";

export function PrintReceivedBarcodeLabelsButton({
  items,
  poNumber,
  status,
  size = "sm",
  variant = "outline",
}: {
  items: readonly ReceivedPurchaseLabelSourceItem[];
  poNumber: string;
  status?: string;
  size?: "sm" | "default";
  variant?: "outline" | "default" | "secondary";
}) {
  const [, navigate] = useLocation();
  if (status != null && status !== "RECEIVED" && status !== "SHORT_CLOSED") {
    return null;
  }

  function handleOpenLabels() {
    const count = seedReceivedPurchaseLabels(items, `أمر الشراء ${poNumber}`);
    if (count <= 0) {
      notify.warn("لا توجد أصناف مستلمة قابلة لطباعة الملصقات في هذا المستند");
      return;
    }
    navigate("/barcode-labels");
  }

  return (
    <Button
      type="button"
      size={size}
      variant={variant}
      onClick={handleOpenLabels}
      className="gap-1.5"
    >
      <Tag aria-hidden className="size-4" />
      طباعة ملصقات باركود البضاعة المستلمة
    </Button>
  );
}
