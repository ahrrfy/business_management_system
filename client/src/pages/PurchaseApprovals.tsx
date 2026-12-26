import { PageHeader } from "@/components/PageHeader";
import { PurchaseApprovalQueue } from "@/components/purchases/PurchaseApprovalQueue";
import { trpc } from "@/lib/trpc";

export default function PurchaseApprovals() {
  const me = trpc.auth.me.useQuery();
  return (
    <div className="space-y-4">
      <PageHeader
        title="اعتمادات المشتريات"
        description="طلبات مراجعة أوامر الشراء والإلغاء والاستثناءات بانتظار قرار مستقل."
        backHref="/purchases"
      />
      <PurchaseApprovalQueue
        operationUser={me.data}
        currentUserId={me.data?.id}
        isOwner={me.data?.isOwner === true}
      />
    </div>
  );
}
