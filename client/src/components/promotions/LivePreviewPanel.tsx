import { useState, useEffect } from "react";
import { CreditCard, MessageSquare, Receipt, RefreshCw, Zap } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { LiveCardPreview } from "./LiveCardPreview";
import { LiveReceiptPreview } from "./LiveReceiptPreview";
import { LiveWhatsAppPreview } from "./LiveWhatsAppPreview";
import type { PromotionFormData } from "./promotionBuilderTypes";

interface LivePreviewPanelProps {
  data: PromotionFormData;
}

type PreviewTab = "card" | "receipt" | "whatsapp";

export function LivePreviewPanel({ data }: LivePreviewPanelProps) {
  const [activeTab, setActiveTab] = useState<PreviewTab>(() =>
    data.archetype === "DIRECT_PROMO" || data.archetype === "BOUNCE_BACK" ? "receipt" : "card",
  );

  // تحديث التبويب النشط عند تغيير النمط الترويجي
  useEffect(() => {
    if (data.archetype === "DIRECT_PROMO") {
      setActiveTab("receipt");
    } else if (data.archetype === "BOUNCE_BACK") {
      setActiveTab("receipt");
    } else if (data.archetype === "AFFILIATE") {
      setActiveTab("card");
    }
  }, [data.archetype]);

  const isDirectPromo = data.archetype === "DIRECT_PROMO";

  return (
    <Card className="h-full border shadow-sm flex flex-col bg-muted/10">
      <CardHeader className="pb-3 border-b space-y-2">
        <div className="flex items-center justify-between">
          <CardTitle className="text-base font-bold flex items-center gap-2">
            <span>لوحة المعاينة التفاعلية الحية</span>
            <Badge variant="outline" className="text-2xs font-normal gap-1 text-primary border-primary/30">
              <RefreshCw className="size-2.5" />
              <span>متزامن لحظياً</span>
            </Badge>
          </CardTitle>
          <span className="text-xs text-muted-foreground font-mono" dir="ltr">
            {isDirectPromo ? "DIRECT-AUTO" : data.sampleCode || `${data.codePrefix}-SAMPLE`}
          </span>
        </div>

        {/* أزرار التبديل بين التبويبات الثلاثة — كبسولة macOS Sequoia */}
        <div
          role="tablist"
          aria-label="وضع المعاينة الحية"
          onKeyDown={(e) => {
            const order: PreviewTab[] = ["card", "receipt", "whatsapp"];
            const idx = order.indexOf(activeTab);
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              const delta = e.key === "ArrowLeft" ? 1 : -1;
              const nextIdx = (idx + delta + order.length) % order.length;
              setActiveTab(order[nextIdx]!);
              const tabs = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
              tabs[nextIdx]?.focus();
            }
          }}
          className="flex flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 text-xs shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "card"}
            onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            className={`flex flex-1 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border py-1.5 px-2 font-semibold transition-all duration-150 outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] ${
              activeTab === "card"
                ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => setActiveTab("card")}
          >
            <CreditCard className="size-3.5" aria-hidden />
            <span>بطاقة 54×84</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "receipt"}
            onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            className={`flex flex-1 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border py-1.5 px-2 font-semibold transition-all duration-150 outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] ${
              activeTab === "receipt"
                ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => setActiveTab("receipt")}
          >
            <Receipt className="size-3.5" aria-hidden />
            <span>إيصال 80 مم</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "whatsapp"}
            onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            className={`flex flex-1 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border py-1.5 px-2 font-semibold transition-all duration-150 outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] ${
              activeTab === "whatsapp"
                ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => setActiveTab("whatsapp")}
          >
            <MessageSquare className="size-3.5" aria-hidden />
            <span>واتساب</span>
          </button>
        </div>
      </CardHeader>

      <CardContent className="p-4 flex-1 flex flex-col justify-start items-center overflow-y-auto">
        {activeTab === "card" && (
          isDirectPromo ? (
            <div className="flex flex-col items-center justify-center py-12 px-4 text-center space-y-3">
              <div className="p-3 rounded-full bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]">
                <Zap className="size-6" />
              </div>
              <div className="font-bold text-sm">عرض خصم مباشر تلقائي (بدون بطاقة كود)</div>
              <p className="text-xs text-muted-foreground max-w-xs leading-relaxed">
                هذا العرض لا يتطلب بطاقة كوبون ورقية، بل ينطبق آلياً على فاتورة الكاشير أو المتجر الإلكتروني. انتقل لتبويب الإيصال لمعاينة الخصم المباشر.
              </p>
              <button
                type="button"
                onClick={() => setActiveTab("receipt")}
                className="text-xs text-primary hover:underline font-bold"
              >
                معاينة الإيصال الحراري ←
              </button>
            </div>
          ) : (
            <LiveCardPreview data={data} />
          )
        )}
        {activeTab === "receipt" && <LiveReceiptPreview data={data} />}
        {activeTab === "whatsapp" && <LiveWhatsAppPreview data={data} />}
      </CardContent>
    </Card>
  );
}
