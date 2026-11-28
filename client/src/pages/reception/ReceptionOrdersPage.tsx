/**
 * **شاشة «طلبات محطّتي»** — شاشةٌ قائمةٌ بذاتها (١٩/٨، طلب المالك).
 *
 * طابورُ التسليم والإسناد: ما وصل إلى «جاهز» بانتظار صاحبه، وما يُسنَد لمندوبٍ أو شركة.
 * وهي **ليست** لوحة الإنتاج (`/work-orders`): تلك كانبانُ المراحل لمن ينفّذ، وهذه طابورُ
 * المخرَج لمن يسلّم. اسمان مختلفان لأنّهما عملان مختلفان — وخلطُهما كان أصل «التكرار».
 */
import { useMemo } from "react";
import { useSearch } from "wouter";
import { ClipboardList } from "lucide-react";
import { trpc } from "@/lib/trpc";
import ReceptionOrderQueue from "@/components/reception/ReceptionOrderQueue";
import { useReceptionBranchId } from "@/components/reception/ReceptionBranchGate";
import { canUserCrossBranches } from "@/components/form/ScopedBranchSelect";
import StationPageHeader from "@/components/StationPageHeader";

export default function ReceptionOrdersPage() {
  const me = trpc.auth.me.useQuery();
  const searchStr = useSearch();
  const params = useMemo(() => new URLSearchParams(searchStr), [searchStr]);
  const shelfAudit = params.get("shelfAudit") === "1";
  const urlBranchRaw = Number(params.get("branchId"));
  const gatedBranchId = useReceptionBranchId(me.data?.branchId);
  const adminBranchId =
    canUserCrossBranches(me.data) && Number.isSafeInteger(urlBranchRaw) && urlBranchRaw > 0
      ? urlBranchRaw
      : null;
  const branchId = adminBranchId ?? gatedBranchId;
  // Polling كل ٢٠ث لبقاء الشارة عند العنوان مطابقةً للطابور — مرآةً لـReceptionOrderQueue (١٥ث)
  // مع تخفيفٍ للتقليل من ازدواج الاستعلامات. refetchOnWindowFocus لاصطياد الفنيّ الذي عاد للتبويب.
  const counts = trpc.workOrders.counts.useQuery(
    { branchId: branchId ?? 0, branchQueue: true },
    { enabled: branchId != null, staleTime: 30_000, refetchInterval: 20_000, refetchOnWindowFocus: true },
  );

  return (
    <div className="mx-auto w-full max-w-[1180px] px-4 py-5">
      <StationPageHeader
        title="طلبات محطّتي"
        description="طابور التسليم والإسناد: ما صار جاهزاً بانتظار صاحبه، وما يُسنَد لمندوب أو شركة توصيل. مراحل التنفيذ نفسها في «لوحة الإنتاج»."
        Icon={ClipboardList}
        count={counts.data?.ready ?? 0}
        countLabel="جاهز بانتظار العميل"
      />
      {branchId == null ? (
        <NoBranchNotice />
      ) : (
        <ReceptionOrderQueue branchId={branchId} initialShelfAuditMode={shelfAudit} />
      )}
    </div>
  );
}

/**
 * ⛔ **لا `?? 1`** (حارس `check:branch`): الفرع الافتراضيّ الصامت بابُ IDOR تاريخيّ — مديرٌ بلا
 * فرعٍ مُسنَد كان سيرى بيانات الفرع الأوّل ظانّاً أنّها فرعُه. الغيابُ يُعلَن ولا يُسقَط عليه.
 */
function NoBranchNotice() {
  return (
    <div className="rounded-xl border border-dashed p-8 text-center">
      <p className="text-sm font-bold">لا فرع مُسنَد لحسابك</p>
      <p className="mt-1 text-xs text-muted-foreground">
        هذه الشاشة تعرض عمل فرعٍ بعينه — راجع المدير لإسناد فرعك، أو افتح الشاشة من محطّة الفرع.
      </p>
    </div>
  );
}
