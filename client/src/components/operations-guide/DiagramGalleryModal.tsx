import { useState } from "react";
import { Image as ImageIcon, Maximize2, ZoomIn, ZoomOut } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { GuideDiagramAsset } from "@shared/operationsGuideTypes";

type Props = {
  diagrams: GuideDiagramAsset[];
};

export function DiagramGalleryModal({ diagrams }: Props) {
  const [openDiagram, setOpenDiagram] = useState<GuideDiagramAsset | null>(null);
  const [zoom, setZoom] = useState<number>(100);

  if (!diagrams.length) return null;

  return (
    <>
      <Card className="border-border shadow-sm">
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <ImageIcon className="h-5 w-5 text-primary" />
            <div>
              <CardTitle className="text-base">الرسومات التوضيحية عالية الدقة (اضغط للتكبير الفوري)</CardTitle>
              <p className="text-xs text-muted-foreground mt-0.5">
                مخططات بصرية مصممة لترسيخ المسار والخطوات بنظرة واحدة بدون تشتت
              </p>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <div className="grid gap-4 md:grid-cols-3">
            {diagrams.map((diagram) => (
              <button
                key={diagram.id}
                type="button"
                onClick={() => {
                  setZoom(100);
                  setOpenDiagram(diagram);
                }}
                className="group text-start rounded-xl border border-border overflow-hidden bg-background hover:border-primary transition-all cursor-pointer flex flex-col"
              >
                <div className="relative aspect-video bg-muted/30 overflow-hidden">
                  {diagram.src ? (
                    <img
                      src={diagram.src}
                      alt={diagram.title}
                      loading="lazy"
                      className="h-full w-full object-contain group-hover:scale-[1.02] transition-transform"
                    />
                  ) : (
                    <div className="h-full w-full flex items-center justify-center text-xs text-muted-foreground">
                      لا تتوفر معاينة
                    </div>
                  )}
                  <span className="absolute top-2 left-2 inline-flex items-center gap-1 rounded-md bg-foreground/80 text-background px-2 py-1 text-[11px] font-medium">
                    <Maximize2 className="h-3 w-3" />
                    تكبير
                  </span>
                </div>
                <div className="p-3">
                  <div className="font-bold text-sm leading-snug">{diagram.title}</div>
                  <p className="text-xs text-muted-foreground mt-1 leading-relaxed">{diagram.caption}</p>
                </div>
              </button>
            ))}
          </div>
        </CardContent>
      </Card>

      <Dialog open={openDiagram !== null} onOpenChange={(v) => !v && setOpenDiagram(null)}>
        <DialogContent className="sm:max-w-5xl max-h-[90vh] flex flex-col">
          <DialogHeader>
            <div className="flex flex-wrap items-center justify-between gap-2 pe-6">
              <DialogTitle className="text-base">{openDiagram?.title}</DialogTitle>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={zoom <= 100}
                  onClick={() => setZoom((z) => Math.max(100, z - 25))}
                >
                  <ZoomOut className="h-4 w-4" />
                </Button>
                <span className="text-xs font-mono tabular-nums min-w-[44px] text-center">{zoom}%</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={zoom >= 200}
                  onClick={() => setZoom((z) => Math.min(200, z + 25))}
                >
                  <ZoomIn className="h-4 w-4" />
                </Button>
              </div>
            </div>
          </DialogHeader>
          <div className="overflow-auto rounded-lg border border-border bg-muted/20 p-3 flex-1">
            {openDiagram?.src && (
              <img
                src={openDiagram.src}
                alt={openDiagram.title}
                style={{ width: `${zoom}%` }}
                className="mx-auto max-w-none rounded"
              />
            )}
          </div>
          {openDiagram?.caption && (
            <p className="text-xs text-muted-foreground text-center">{openDiagram.caption}</p>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
