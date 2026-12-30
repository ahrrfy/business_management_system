import React, { useState, useEffect, useMemo, useRef } from "react";
import { useSearch } from "wouter";
import {
  Camera,
  CheckCircle2,
  ClipboardList,
  ImageOff,
  Library,
  Download,
  Loader2,
} from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { StudioContinuousWorkflow } from "@/components/product-studio/StudioContinuousWorkflow";
import { StudioMissingImagesQueue } from "@/components/product-studio/StudioMissingImagesQueue";
import { StudioMySubmissionsTab } from "@/components/product-studio/StudioMySubmissionsTab";
import { StudioAdminReviewPanel } from "@/components/product-studio/StudioAdminReviewPanel";
import { StudioPhotographersCard } from "@/components/product-studio/StudioPhotographersCard";
import { StudioStandaloneImageManagerCard } from "@/components/product-studio/StudioStandaloneImageManagerCard";
import { StudioStorageHygieneCard } from "@/components/product-studio/StudioStorageHygieneCard";
import { StudioImageExportPanel } from "@/components/product-studio/StudioImageExportPanel";
import { trpc } from "@/lib/trpc";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import {
  OPERATION_PERMISSIONS,
  hasOperationPolicy,
  operationDecision,
  type OperationUser,
} from "@shared/operationPermissions";
import { ACTION_LABELS } from "@shared/actionLabels";

export const STUDIO_STORAGE_DISABLED_MESSAGE =
  "خدمة التخزين السحابي غير متصلة حاليا؛ لا يمكن رفع صور جديدة حتى استعادة الاتصال بالخادم.";

export interface ProductImageStudioProps {
  mockUserRole?: string;
  mockCanManage?: boolean;
  initialTab?: string;
  initialBarcode?: string;
  initialProductId?: number;
  initialVariantId?: number;
}

export default function ProductImageStudio({
  mockUserRole,
  mockCanManage,
  initialTab: propInitialTab,
  initialBarcode: propInitialBarcode,
  initialProductId: propInitialProductId,
  initialVariantId: propInitialVariantId,
}: ProductImageStudioProps = {}) {
  // جلب بيانات المستخدم الحالي وصلاحياته
  const me = trpc.auth.me.useQuery(undefined, {
    enabled: mockCanManage === undefined && mockUserRole === undefined,
  });

  // جلب الفئات لقسم التصدير
  const categoriesQ = trpc.catalog.categories.useQuery(undefined, {
    staleTime: 60_000,
  });

  const urlSearch = useSearch();
  // تحليل معلمات الاستعلام من URL
  const { urlTab, urlBarcode, urlProductId, urlVariantId } = useMemo(() => {
    if (typeof window === "undefined") {
      return { urlTab: null, urlBarcode: null, urlProductId: null, urlVariantId: null };
    }
    const params = new URLSearchParams(urlSearch || window.location.search);
    const explicitTab = params.get("tab") ?? params.get("view") ?? (params.get("task") ? "review" : null);
    return {
      urlTab: explicitTab,
      urlBarcode: params.get("barcode"),
      urlProductId: params.get("productId") ? Number(params.get("productId")) : null,
      urlVariantId: params.get("variantId") ? Number(params.get("variantId")) : null,
    };
  }, [urlSearch]);

  const barcodeParam = propInitialBarcode ?? urlBarcode ?? null;
  const productIdParam = propInitialProductId ?? urlProductId ?? null;
  const variantIdParam = propInitialVariantId ?? urlVariantId ?? null;

  // التحقق من الصلاحيات الإدارية وصلاحية التصدير بدقة (لا تعتمد على productStudio.tasks المتاح لجميع الموظفين)
  const user = me.data as OperationUser | undefined;
  const userRole = mockUserRole ?? user?.role;
  const canManage = useMemo(() => {
    if (mockCanManage !== undefined) return mockCanManage;
    if (user?.isOwner === true || userRole === "admin" || userRole === "manager") return true;
    if (user && hasOperationPolicy(user)) {
      return OPERATION_PERMISSIONS.some(
        (operation) =>
          operation.domain === "productStudio" &&
          [
            "productStudio.approve",
            "productStudio.bulkApproveStudioTasks",
            "productStudio.managerImages",
            "productStudio.listTemporaryStudioPhotographers",
            "productStudio.storageHygieneStatus",
            "productStudio.purgeLegacyOriginals",
          ].includes(operation.path) &&
          operationDecision(user, operation.path).allowed,
      );
    }
    return false;
  }, [mockCanManage, userRole, user]);

  const exportPerm = useOperationPermission("productStudio.authorizeExport");
  const autoPublishPerm = useOperationPermission("productStudio.autoPublishOwnCapture");
  const canExport = mockCanManage !== undefined ? mockCanManage : (canManage && exportPerm.allowed);
  const autoPublishStatusQ = trpc.productStudio.autoPublishOwnCapture.useQuery(undefined, {
    enabled: mockCanManage === undefined && !canManage && Boolean(me.data) && autoPublishPerm.allowed,
    staleTime: 30_000,
  });

  const [selectedTarget, setSelectedTarget] = useState<{
    barcode: string | null;
    productId: number | null;
    variantId: number | null;
  }>({
    barcode: barcodeParam,
    productId: productIdParam,
    variantId: variantIdParam,
  });

  // تحديد التبويب الابتدائي وفق الصلاحيات الفعلية
  const requestedTab = propInitialTab ?? urlTab ?? "workflow";
  const [activeTab, setActiveTab] = useState<string>(() => {
    if (requestedTab === "missing" || requestedTab === "mine") return requestedTab;
    if (requestedTab === "review" && canManage) return "review";
    if (requestedTab === "library" && canManage) return "library";
    if (requestedTab === "export" && canExport) return "export";
    return "workflow";
  });
  const syncedInitialUrlTabRef = useRef(false);

  useEffect(() => {
    if (propInitialTab) {
      if (propInitialTab === "missing" || propInitialTab === "mine") {
        setActiveTab(propInitialTab);
      } else if (propInitialTab === "review" && canManage) {
        setActiveTab("review");
      } else if (propInitialTab === "library" && canManage) {
        setActiveTab("library");
      } else if (propInitialTab === "export" && canExport) {
        setActiveTab("export");
      } else {
        setActiveTab("workflow");
      }
      return;
    }
    if (!me.isLoading && !syncedInitialUrlTabRef.current) {
      syncedInitialUrlTabRef.current = true;
      if (urlTab === "missing" || urlTab === "mine") {
        setActiveTab(urlTab);
        return;
      }
      if (urlTab === "review" && canManage) {
        setActiveTab("review");
        return;
      }
      if (urlTab === "library" && canManage) {
        setActiveTab("library");
        return;
      }
      if (urlTab === "export" && canExport) {
        setActiveTab("export");
        return;
      }
    }
    if (
      (activeTab === "review" && !canManage) ||
      (activeTab === "library" && !canManage) ||
      (activeTab === "export" && !canExport)
    ) {
      setActiveTab("workflow");
    }
  }, [propInitialTab, urlTab, me.isLoading, activeTab, canManage, canExport]);

  if (me.isLoading && mockCanManage === undefined) {
    return (
      <div className="flex h-screen items-center justify-center">
        <div className="flex flex-col items-center gap-4">
          <Loader2 className="size-10 animate-spin text-primary" />
          <p className="text-muted-foreground animate-pulse text-sm">
            {ACTION_LABELS.loading}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="min-w-0 space-y-4 overflow-x-hidden p-4 md:p-6"
      data-testid="product-image-studio-page"
    >
      <PageHeader
        title="استوديو صور المنتجات"
        description={
          autoPublishStatusQ.data?.enabled
            ? "حسابك مخوّل بالنشر الفوري للقطاتك المعتمدة في الكتالوج ونقاط البيع"
            : "تصوير وتجهيز ومراجعة صور المنتجات للكتالوج ونقاط البيع"
        }
        icon={<Camera aria-hidden className="size-6 text-primary" />}
      />

      {/* التبويبات المتجاوبة */}
      <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
        <div className="overflow-x-auto pb-1">
          <TabsList className="w-auto min-w-full sm:min-w-0">
            <TabsTrigger
              value="workflow"
              data-testid="tab-trigger-workflow"
              className="flex items-center gap-2 px-3 py-1.5 text-xs sm:text-sm"
            >
              <Camera className="size-4" />
              <span>استوديو التصوير السريع</span>
            </TabsTrigger>

            <TabsTrigger
              value="missing"
              data-testid="tab-trigger-missing"
              className="flex items-center gap-2 px-3 py-1.5 text-xs sm:text-sm"
            >
              <ImageOff className="size-4" />
              <span>منتجات بلا صور</span>
            </TabsTrigger>

            <TabsTrigger
              value="mine"
              data-testid="tab-trigger-mine"
              className="flex items-center gap-2 px-3 py-1.5 text-xs sm:text-sm"
            >
              <ClipboardList className="size-4" />
              <span>صوري ومراجعتها</span>
            </TabsTrigger>

            {canManage && (
              <TabsTrigger
                value="review"
                data-testid="tab-trigger-review"
                className="flex items-center gap-2 px-3 py-1.5 text-xs sm:text-sm"
              >
                <CheckCircle2 className="size-4" />
                <span>طابور الاعتماد والمراجعة</span>
              </TabsTrigger>
            )}

            {canManage && (
              <TabsTrigger
                value="library"
                data-testid="tab-trigger-library"
                className="flex items-center gap-2 px-3 py-1.5 text-xs sm:text-sm"
              >
                <Library className="size-4" />
                <span>مكتبة الصور</span>
              </TabsTrigger>
            )}

            {canExport && (
              <TabsTrigger
                value="export"
                data-testid="tab-trigger-export"
                className="flex items-center gap-2 px-3 py-1.5 text-xs sm:text-sm"
              >
                <Download className="size-4" />
                <span>تصدير الصور</span>
              </TabsTrigger>
            )}
          </TabsList>
        </div>

        {/* التبويب الأول: مسار التصوير السريع المستمر */}
        <TabsContent
          value="workflow"
          data-testid="tab-content-workflow"
          className="space-y-4"
        >
          <StudioContinuousWorkflow
            initialBarcode={selectedTarget.barcode}
            initialProductId={selectedTarget.productId}
            initialVariantId={selectedTarget.variantId}
            aiTriggerMode="ON_DEMAND"
            currentUserId={(me.data as { id?: number } | undefined)?.id ?? null}
          />
        </TabsContent>

        {/* تبويب المنتجات الناقصة الجاهزة للتصوير */}
        <TabsContent
          value="missing"
          data-testid="tab-content-missing"
          className="space-y-4"
        >
          <StudioMissingImagesQueue
            categories={categoriesQ.data ?? []}
            onSelectTarget={(target) => {
              setSelectedTarget({
                productId: target.productId,
                variantId: target.variantId ?? null,
                barcode: target.barcode ?? null,
              });
              setActiveTab("workflow");
            }}
          />
        </TabsContent>

        {/* تبويب صوري وحالة مراجعتها للمصور */}
        <TabsContent
          value="mine"
          data-testid="tab-content-mine"
          className="space-y-4"
        >
          <StudioMySubmissionsTab
            onRetakeTarget={(target) => {
              setSelectedTarget({
                productId: target.productId,
                variantId: target.variantId ?? null,
                barcode: null,
              });
              setActiveTab("workflow");
            }}
          />
        </TabsContent>

        {/* التبويب الثاني: طابور الاعتماد والمراجعة (خاص بالإدارة) */}
        {canManage && (
          <TabsContent
            value="review"
            data-testid="tab-content-review"
            className="space-y-4"
          >
            <StudioAdminReviewPanel />
            <StudioPhotographersCard />
          </TabsContent>
        )}

        {/* التبويب الثالث: مكتبة الصور (خاص بالإدارة) */}
        {canManage && (
          <TabsContent
            value="library"
            data-testid="tab-content-library"
            className="space-y-4"
          >
            <StudioStorageHygieneCard />
            <StudioStandaloneImageManagerCard />
          </TabsContent>
        )}

        {/* التبويب الرابع: تصدير الصور (خاص بالمخولين بالتصدير) */}
        {canExport && (
          <TabsContent
            value="export"
            data-testid="tab-content-export"
            className="space-y-4"
          >
            <StudioImageExportPanel categories={categoriesQ.data ?? []} />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
