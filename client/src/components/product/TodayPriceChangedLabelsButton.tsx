import { useState } from "react";
import { Tag } from "lucide-react";
import { Button } from "@/components/ui/button";
import { trpc, type RouterOutputs } from "@/lib/trpc";

type LabelRow = RouterOutputs["catalog"]["labelsByUnitIds"][number];
type LabelTier = "RETAIL" | "WHOLESALE" | "GOVERNMENT";

export function TodayPriceChangedLabelsButton({
  branchId,
  tier,
  onAddRows,
  onInfo,
  onError,
}: {
  branchId: number | null;
  tier: LabelTier;
  onAddRows: (rows: LabelRow[]) => number;
  onInfo: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const utils = trpc.useUtils();
  const [loading, setLoading] = useState(false);

  async function handleLoadToday() {
    if (branchId == null) {
      onError("اختر الفرع أولاً لتحميل ملصقات المواد المتغيرة أسعارها اليوم.");
      return;
    }
    setLoading(true);
    try {
      const allUnitIds: number[] = [];
      const seenUnitIds = new Set<number>();
      const pageLimit = 300;
      let offset = 0;
      for (let pageIdx = 0; pageIdx < 100; pageIdx++) {
        const page = await utils.catalog.priceChangedUnitsToday.fetch({
          limit: pageLimit,
          offset,
        });
        for (const uid of page.unitIds) {
          if (!seenUnitIds.has(uid)) {
            seenUnitIds.add(uid);
            allUnitIds.push(uid);
          }
        }
        if (!page.hasMore || page.unitIds.length === 0) break;
        offset += page.unitIds.length;
      }
      if (!allUnitIds.length) {
        onInfo("لا توجد أصناف تغيّرت أسعارها اليوم بتوقيت بغداد.");
        return;
      }
      let added = 0;
      for (let i = 0; i < allUnitIds.length; i += 200) {
        const part = allUnitIds.slice(i, i + 200);
        const rows = await utils.catalog.labelsByUnitIds.fetch({
          branchId,
          tier,
          productUnitIds: part,
        });
        added += onAddRows(rows);
      }
      onInfo(
        added > 0
          ? `أُضيفت ${added.toLocaleString("en-US")} مادة تغيّرت أسعارها اليوم لطباعة ملصقات الرف.`
          : "جميع المواد المتغيرة أسعارها اليوم مضافة مسبقاً في قائمة الطباعة.",
      );
    } catch {
      onError("تعذّر تحميل المواد المتغيرة أسعارها اليوم — حاول مجدداً.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      className="h-8 gap-1.5 text-xs"
      disabled={loading || branchId == null}
      onClick={() => void handleLoadToday()}
    >
      <Tag className="size-3.5 text-primary" />
      <span>{loading ? "جارٍ الجلب…" : "ملصقات المواد المتغيرة أسعارها اليوم"}</span>
    </Button>
  );
}
