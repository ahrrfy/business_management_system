import React, { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  Camera,
  Check,
  CheckCircle2,
  Loader2,
  Plus,
  RotateCcw,
  ScanLine,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { createProductDisplayThumbnail } from "@/lib/productImageThumbnail";
import { normalizeAiStudioImage } from "@/lib/imageStudio/aiStudio";
import { dataUrlSizeKB } from "@/components/form/imageCompression";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { catalogPeopleOperationAllowed } from "@/lib/catalogPeopleOperationAccess";
import { CameraScanner } from "@/components/scan/CameraScanner";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { barcodesEquivalent } from "@shared/barcodeNormalize";
import { normalizeBarcodeScannerInput, unwrapBarcodeScanEnvelope } from "@shared/barcodeScanner";
import type { OperationUser } from "@shared/operationPermissions";
import {
  StudioProductCardStatus,
  type StudioActiveJob,
  type StudioLookupError,
  type StudioProductDetails,
  type StudioProductImage,
  type StudioProductLock,
} from "./StudioProductCardStatus";
import {
  StudioCameraCapture,
  type CapturedImageData,
} from "./StudioCameraCapture";
import { StudioPreviewSubmitBar } from "./StudioPreviewSubmitBar";
import {
  StudioVariantColorStrip,
  findNextUnphotographedVariantId,
  formatStudioVariantDisplayLabel,
  type StudioVariantChipItem,
} from "./StudioVariantColorStrip";
import {
  clearCaptureDraftQueue,
  loadCaptureDraftQueue,
  saveCaptureDraftQueue,
  useStudioScreenWakeLock,
  type PersistedStudioCaptureDraft,
} from "@/lib/productStudio/studioCaptureDraftStore";

export type WorkflowStep = "SCAN" | "CAPTURE" | "PREVIEW";

export interface StudioContinuousWorkflowProps {
  initialBarcode?: string | null;
  initialProductId?: number | null;
  initialVariantId?: number | null;
  onProductHandled?: (productId: number) => void;
  /** تجاوز بيانات الاستعلام للاختبارات الآلية أو الحالات المعزولة */
  mockLookupData?: {
    product?: StudioProductDetails | null;
    images?: StudioProductImage[];
    activeJob?: StudioActiveJob | null;
    lock?: StudioProductLock | null;
    canAutoApprove?: boolean;
    canAttachBarcode?: boolean;
    proAvailable?: boolean;
    isLoading?: boolean;
    isUnregistered?: boolean;
    lookupError?: StudioLookupError | null;
  } | null;
  /** تجاوز ربط الباركود للاختبارات الآلية */
  mockOnAttachBarcode?: (data: {
    productUnitId: number;
    barcode: string;
    mode: "PRIMARY" | "ALIAS";
  }) => Promise<unknown>;
  /** تجاوز عملية الحفظ للاختبارات الآلية */
  mockOnSave?: (data: any) => Promise<any>;
  /** تجاوز عملية معالجة الذكاء الاصطناعي للاختبارات الآلية */
  mockOnAiTransform?: (data: any) => Promise<any>;
  /** وضع تشغيل الذكاء الاصطناعي: عند الطلب افتراضياً في الإنتاج لحماية الرصيد وسرعة الالتقاط */
  aiTriggerMode?: "ON_DEMAND" | "AUTO";
  /** معرف المستخدم الحالي لعزل مسودة اللقطات غير المرسلة محلياً */
  currentUserId?: number | null;
  /** بدائل المنتج المحاكاة للاختبارات المعزولة */
  mockVariants?: StudioVariantChipItem[];
  className?: string;
}

export function StudioContinuousWorkflow({
  initialBarcode = null,
  initialProductId = null,
  initialVariantId = null,
  onProductHandled,
  mockLookupData = null,
  mockOnSave,
  mockOnAiTransform,
  mockOnAttachBarcode,
  aiTriggerMode = "AUTO",
  currentUserId = null,
  mockVariants,
  className = "",
}: StudioContinuousWorkflowProps) {
  const utils = trpc.useUtils?.();

  // الحالة الرئيسية لمسار الخطوات الثلاث المتصل
  const [step, setStep] = useState<WorkflowStep>("SCAN");
  const [barcodeInput, setBarcodeInput] = useState<string>(initialBarcode || "");
  const [submittedBarcode, setSubmittedBarcode] = useState<string | null>(
    initialBarcode || null,
  );
  const [pendingBarcodeToLink, setPendingBarcodeToLink] = useState<string | null>(
    null,
  );
  const [isAttachingBarcode, setIsAttachingBarcode] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [selectedAction, setSelectedAction] = useState<"ADD" | "REPLACE" | null>(
    null,
  );
  const [replaceTargetImageId, setReplaceTargetImageId] = useState<number | null>(
    null,
  );
  const [manualSearchOpen, setManualSearchOpen] = useState(false);
  const [manualQuery, setManualQuery] = useState("");
  const debouncedManualQuery = useDebouncedValue(manualQuery, 220);
  type QueuedCaptureItem = {
    id: string;
    captured: CapturedImageData;
    capturedVariantId: number | null;
    capturedBarcode: string | null;
    aiEnhancedDataUrl: string | null;
    aiEnhancedSizeKB: number | null;
    removebgDataUrl: string | null;
    removebgSizeKB: number | null;
    isAiEnhancing: boolean;
    fallbackApplied: boolean;
    previewMode: "AI" | "REMOVEBG" | "ORIGINAL";
  };

  const [capturedQueue, setCapturedQueue] = useState<QueuedCaptureItem[]>([]);
  const [activeQueueIndex, setActiveQueueIndex] = useState<number>(0);
  const [isSaving, setIsSaving] = useState(false);
  const [isRemovebgPreview, setIsRemovebgPreview] = useState(false);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);
  const [restorableDraft, setRestorableDraft] = useState<PersistedStudioCaptureDraft | null>(null);

  useStudioScreenWakeLock(step === "CAPTURE" || step === "PREVIEW");

  const activeItem = capturedQueue[activeQueueIndex] ?? null;
  const capturedImage = activeItem?.captured ?? null;
  const aiEnhancedDataUrl = activeItem?.aiEnhancedDataUrl ?? null;
  const aiEnhancedSizeKB = activeItem?.aiEnhancedSizeKB ?? null;
  const removebgDataUrl = activeItem?.removebgDataUrl ?? null;
  const removebgSizeKB = activeItem?.removebgSizeKB ?? null;
  const previewMode = activeItem?.previewMode ?? "AI";
  const isAiEnhancing = capturedQueue.some((it) => it.isAiEnhancing);
  const fallbackApplied = activeItem?.fallbackApplied ?? false;

  const [targetProductId, setTargetProductId] = useState<number | null | undefined>(
    initialProductId,
  );
  const [targetVariantId, setTargetVariantId] = useState<number | null | undefined>(
    initialVariantId,
  );

  const searchInputRef = useRef<HTMLInputElement>(null);
  const manualSearchInputRef = useRef<HTMLInputElement>(null);
  const savingRef = useRef(false);
  const captureGenRef = useRef(0);
  const lockedTargetRef = useRef<{ productId: number; variantId?: number | null } | null>(null);
  const hadPersistedDraftRef = useRef(false);
  const skipHistoryPushRef = useRef(false);

  useEffect(() => {
    setTargetProductId(initialProductId);
    setTargetVariantId(initialVariantId);
    if (initialBarcode != null) {
      setBarcodeInput(initialBarcode);
      setSubmittedBarcode(initialBarcode || null);
    } else if (initialProductId != null && initialProductId > 0) {
      setSubmittedBarcode(null);
      setBarcodeInput("");
    }
  }, [initialBarcode, initialProductId, initialVariantId]);

  // استعلام المنتج بالباركود أو المعرف
  const hasLookupInput = Boolean(
    submittedBarcode?.trim() ||
      (targetProductId != null && Number(targetProductId) > 0),
  );

  const manualSearchQuery = trpc.productStudio?.quickBarcodeLookup?.useQuery?.(
    { search: debouncedManualQuery.trim() },
    {
      enabled:
        manualSearchOpen &&
        debouncedManualQuery.trim().length >= 2 &&
        mockLookupData === null,
      retry: false,
    },
  );
  const manualSearchResults =
    ((manualSearchQuery?.data as {
      searchResults?: Array<{
        productId: number;
        productName: string;
        variantId?: number | null;
        variantName?: string | null;
        sku?: string | null;
        barcode?: string | null;
      }>;
    } | undefined)?.searchResults) ?? [];

  // tRPC query الحقيقي (يتعطل عند توفر mockLookupData لتسريع الاختبارات أو العزل)
  const realLookupQuery = trpc.productStudio.quickBarcodeLookup.useQuery(
    {
      barcode: submittedBarcode?.trim() || undefined,
      productId: targetProductId ?? undefined,
      variantId: targetVariantId ?? undefined,
    },
    {
      enabled: hasLookupInput && mockLookupData === null,
      retry: false,
    },
  );

  // دمج بيانات الاستعلام الحقيقية أو المحاكاة للاختبارات
  const isQueryLoading = mockLookupData
    ? Boolean(mockLookupData.isLoading)
    : Boolean(hasLookupInput && (realLookupQuery.isLoading || realLookupQuery.isFetching));
  const productData = mockLookupData
    ? mockLookupData.product
    : realLookupQuery.data?.product;
  const imagesData = mockLookupData
    ? mockLookupData.images || []
    : realLookupQuery.data?.images || [];
  const activeJobData = mockLookupData
    ? mockLookupData.activeJob
    : realLookupQuery.data?.activeJob;
  const lockData = mockLookupData
    ? mockLookupData.lock
    : realLookupQuery.data?.lock;
  const aiConfigQuery = trpc.imageStudio?.aiConfig?.useQuery?.(undefined, {
    enabled: mockLookupData === null,
  });
  const meQuery = trpc.auth?.me?.useQuery?.(undefined, {
    enabled: mockLookupData === null,
  });
  const currentUser = meQuery?.data as OperationUser | undefined;
  const effectiveUserId =
    currentUserId ?? ((currentUser as { id?: number } | undefined)?.id ?? null);

  const variantMatrixQuery = trpc.productStudio?.variantMatrix?.useQuery?.(
    { productId: Number(productData?.id ?? 0) },
    {
      enabled: mockLookupData === null && mockVariants === undefined && Boolean(productData?.id),
      staleTime: 15_000,
    },
  );
  const variantMatrixItems: StudioVariantChipItem[] =
    mockVariants ??
    ((variantMatrixQuery?.data as { items?: StudioVariantChipItem[] } | undefined)?.items ?? []);

  useEffect(() => {
    if (!effectiveUserId || capturedQueue.length > 0) return;
    let active = true;
    void loadCaptureDraftQueue(effectiveUserId).then((draft) => {
      if (active && draft && draft.items.length > 0) {
        setRestorableDraft(draft);
      }
    });
    return () => {
      active = false;
    };
  }, [effectiveUserId]);

  useEffect(() => {
    if (!effectiveUserId) return;
    if (capturedQueue.length === 0) {
      if (hadPersistedDraftRef.current) {
        hadPersistedDraftRef.current = false;
        void clearCaptureDraftQueue(effectiveUserId);
      }
      return;
    }
    if (!productData?.id) return;
    hadPersistedDraftRef.current = true;
    void saveCaptureDraftQueue(effectiveUserId, {
      productId: productData.id,
      productName: productData.name,
      variantId: targetVariantId ?? productData.variantId ?? null,
      barcode: submittedBarcode || productData.barcode || null,
      selectedAction,
      replaceTargetImageId,
      activeQueueIndex,
      items: capturedQueue.map((it) => ({
        id: it.id,
        processedDataUrl: it.captured.processedDataUrl,
        ...(it.captured.originalDataUrl ? { originalDataUrl: it.captured.originalDataUrl } : {}),
        sizeKB: it.captured.sizeKB,
        capturedVariantId: it.capturedVariantId,
        capturedBarcode: it.capturedBarcode,
        aiEnhancedDataUrl: it.aiEnhancedDataUrl,
        aiEnhancedSizeKB: it.aiEnhancedSizeKB,
        removebgDataUrl: it.removebgDataUrl,
        removebgSizeKB: it.removebgSizeKB,
        fallbackApplied: it.fallbackApplied,
        previewMode: it.previewMode,
      })),
    });
  }, [
    effectiveUserId,
    productData?.id,
    productData?.name,
    productData?.variantId,
    productData?.barcode,
    targetVariantId,
    submittedBarcode,
    selectedAction,
    replaceTargetImageId,
    activeQueueIndex,
    capturedQueue,
  ]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (step !== "CAPTURE" && step !== "PREVIEW") {
      skipHistoryPushRef.current = false;
      return;
    }
    const handlePopState = () => {
      skipHistoryPushRef.current = true;
      if (step === "PREVIEW") {
        setStep("CAPTURE");
      } else if (step === "CAPTURE") {
        setStep("SCAN");
      }
    };
    if (skipHistoryPushRef.current) {
      skipHistoryPushRef.current = false;
    } else {
      try {
        window.history.pushState({ studioStepGuard: step }, "");
      } catch {
        // ignore history errors in sandboxed frames
      }
    }
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, [step]);
  const proAvailable = mockLookupData?.proAvailable != null
    ? Boolean(mockLookupData.proAvailable)
    : Boolean(aiConfigQuery?.data?.proAvailable);
  const canAutoApprove = mockLookupData
    ? Boolean(mockLookupData.canAutoApprove)
    : Boolean(realLookupQuery.data?.canAutoApprove);
  const canAttachBarcode = mockLookupData
    ? (mockLookupData.canAttachBarcode ?? Boolean(mockLookupData.canAutoApprove))
    : Boolean(
        productData?.barcode
          ? catalogPeopleOperationAllowed(currentUser, "catalog.addUnitBarcodeAlias")
          : catalogPeopleOperationAllowed(currentUser, "catalog.assignBarcode"),
      );

  // فصل خطأ الباركود غير المسجل فعلاً عن أخطاء الصلاحية/التعطيل/التضارب/الشبكة
  const rawLookupError = !mockLookupData && realLookupQuery.isError ? realLookupQuery.error : null;
  const rawLookupErrorCode = (rawLookupError as { data?: { code?: string } } | null)?.data?.code;
  const rawLookupErrorMessage = rawLookupError?.message?.trim() || "";
  const isTrulyUnregisteredError =
    rawLookupErrorCode === "NOT_FOUND" &&
    (!rawLookupErrorMessage || rawLookupErrorMessage.includes("لا يطابق باركود"));

  const lookupError: StudioLookupError | null = mockLookupData
    ? (mockLookupData.lookupError ?? null)
    : rawLookupError && !isTrulyUnregisteredError
      ? {
          code: rawLookupErrorCode,
          message:
            rawLookupErrorMessage ||
            "تعذّر الاستعلام عن الباركود حالياً، يرجى المحاولة مرة أخرى.",
        }
      : null;

  // فحص الباركود غير المسجل (لا يُفعّل عند الاستعلام المباشر بمعرّف المنتج من البحث اليدوي)
  const isUnregistered = mockLookupData
    ? Boolean(mockLookupData.isUnregistered)
    : Boolean(
        submittedBarcode &&
          (targetProductId == null || Number(targetProductId) <= 0) &&
          !isQueryLoading &&
          !lookupError &&
          (isTrulyUnregisteredError || !realLookupQuery.data?.product),
      );

  // طفرات ربط الباركود بالمنتج عند اكتشاف باركود مصنعي غير مسجل
  const assignBarcodeMutation = trpc.catalog?.assignBarcode?.useMutation?.();
  const addBarcodeAliasMutation = trpc.catalog?.addUnitBarcodeAlias?.useMutation?.();

  // طفرة الحفظ الفوري
  const saveMutation =
    trpc.productStudio.quickSaveBarcodeProductImage.useMutation?.();

  // طفرة المعالجة الذكية بالذكاء الاصطناعي
  const aiTransformMutation =
    trpc.productStudio.quickAiTransform?.useMutation?.();

  // طفرات قفل التصوير التعاوني
  const acquireLockMutation =
    trpc.productStudio.acquireOrCheckLock?.useMutation?.();
  const heartbeatLockMutation =
    trpc.productStudio.heartbeatLock?.useMutation?.();
  const releaseLockMutation =
    trpc.productStudio.releaseLock?.useMutation?.();

  const releaseActiveLock = () => {
    const locked = lockedTargetRef.current;
    if (locked && releaseLockMutation) {
      lockedTargetRef.current = null;
      releaseLockMutation.mutate({
        productId: locked.productId,
        ...(locked.variantId != null ? { variantId: locked.variantId } : {}),
      });
    } else {
      lockedTargetRef.current = null;
    }
  };

  useEffect(() => {
    if (step !== "CAPTURE" && step !== "PREVIEW") return;
    const locked = lockedTargetRef.current;
    if (!locked || !heartbeatLockMutation) return;
    const timer = window.setInterval(() => {
      heartbeatLockMutation.mutate({
        productId: locked.productId,
        ...(locked.variantId != null ? { variantId: locked.variantId } : {}),
      });
    }, 45_000);
    return () => window.clearInterval(timer);
  }, [step, heartbeatLockMutation]);

  useEffect(() => {
    return () => {
      releaseActiveLock();
    };
  }, []);

  const normalizeIfBrowserCanvasReady = async (
    rawDataUrl: string,
    enhance: boolean,
    fallbackSizeKB?: number,
  ): Promise<{ dataUrl: string; sizeKB: number }> => {
    const isJsdom =
      typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent || "");
    if (!isJsdom && typeof document !== "undefined") {
      try {
        const normalized = await normalizeAiStudioImage(rawDataUrl, { enhance });
        return { dataUrl: normalized.dataUrl, sizeKB: normalized.sizeKB };
      } catch {
        /* في حال تعذر فك الترميز على المتصفح نحتفظ بالناتج الأصلي إن كان ضمن الحد */
      }
    }
    return {
      dataUrl: rawDataUrl,
      sizeKB: fallbackSizeKB || dataUrlSizeKB(rawDataUrl),
    };
  };

  const triggerAiEnhancement = async (
    itemId: string,
    sourceDataUrl: string,
    productId?: number,
    barcode?: string | null,
    targetMode: "AI" | "REMOVEBG" = "AI",
    previewFlag: boolean = isRemovebgPreview,
  ) => {
    const gen = captureGenRef.current;
    const patchItem = (patch: Partial<QueuedCaptureItem>) => {
      setCapturedQueue((prev) =>
        prev.map((it) => (it.id === itemId ? { ...it, ...patch } : it)),
      );
    };

    patchItem({ isAiEnhancing: true, fallbackApplied: false });

    try {
      const transformInput = {
        imageDataUrl: sourceDataUrl,
        mode: targetMode,
        ...(targetMode === "REMOVEBG" ? { isPreview: previewFlag } : {}),
        productId,
        barcode: barcode || undefined,
      };
      if (mockOnAiTransform || aiTransformMutation) {
        const res = mockOnAiTransform
          ? await mockOnAiTransform({
              imageDataUrl: sourceDataUrl,
              mode: targetMode,
              ...(targetMode === "REMOVEBG" ? { isPreview: previewFlag } : {}),
              productId,
              barcode,
            })
          : await aiTransformMutation!.mutateAsync(transformInput);
        if (captureGenRef.current !== gen) return;
        const didFallback = Boolean(res?.fallbackApplied);
        const rawUrl = res?.imageDataUrl || sourceDataUrl;
        const normalized = didFallback
          ? { dataUrl: sourceDataUrl, sizeKB: dataUrlSizeKB(sourceDataUrl) }
          : await normalizeIfBrowserCanvasReady(rawUrl, targetMode === "AI", res?.sizeKB);
        if (captureGenRef.current !== gen) return;
        if (didFallback) {
          patchItem({
            aiEnhancedDataUrl: null,
            aiEnhancedSizeKB: null,
            fallbackApplied: true,
            previewMode: "ORIGINAL",
          });
        } else if (targetMode === "REMOVEBG") {
          patchItem({
            removebgDataUrl: normalized.dataUrl,
            removebgSizeKB: normalized.sizeKB,
            fallbackApplied: false,
          });
        } else {
          patchItem({
            aiEnhancedDataUrl: normalized.dataUrl,
            aiEnhancedSizeKB: normalized.sizeKB,
            fallbackApplied: false,
          });
        }
      } else {
        if (captureGenRef.current !== gen) return;
        patchItem({
          aiEnhancedDataUrl: null,
          aiEnhancedSizeKB: null,
          fallbackApplied: true,
          previewMode: "ORIGINAL",
        });
      }
    } catch (err: unknown) {
      if (captureGenRef.current !== gen) return;
      console.warn("AI studio enhancement fallback applied:", err);
      patchItem({
        ...(targetMode === "REMOVEBG"
          ? { removebgDataUrl: null, removebgSizeKB: null }
          : { aiEnhancedDataUrl: null, aiEnhancedSizeKB: null }),
        fallbackApplied: true,
        previewMode: "ORIGINAL",
      });
    } finally {
      if (captureGenRef.current === gen) {
        patchItem({ isAiEnhancing: false });
      }
    }
  };

  // معالجة بدء البحث بالباركود (مع تنظيف بادئات الماسح مثل ]E0 وأغلفة روابط التحقق)
  const handleStartSearch = (code: string) => {
    const cleaned = (normalizeBarcodeScannerInput(unwrapBarcodeScanEnvelope(code)) || code).trim();
    if (!cleaned) return;
    captureGenRef.current += 1;
    releaseActiveLock();
    setTargetProductId(null);
    setTargetVariantId(null);
    setPendingBarcodeToLink(null);
    setIsAttachingBarcode(false);
    setSuccessBanner(null);
    setSubmittedBarcode(cleaned);
    setBarcodeInput(cleaned);
    setManualSearchOpen(false);
    setSelectedAction(null);
    setReplaceTargetImageId(null);
    setCapturedQueue([]);
    setActiveQueueIndex(0);
    setStep("SCAN");
  };

  const handleSelectManualProduct = (item: {
    productId: number;
    variantId?: number | null;
    barcode?: string | null;
  }) => {
    captureGenRef.current += 1;
    releaseActiveLock();
    setIsAttachingBarcode(false);
    setSuccessBanner(null);
    setTargetProductId(item.productId);
    setTargetVariantId(item.variantId ?? null);
    setSubmittedBarcode(item.barcode ?? null);
    setBarcodeInput(item.barcode ?? "");
    if (
      item.barcode &&
      pendingBarcodeToLink &&
      barcodesEquivalent(item.barcode, pendingBarcodeToLink)
    ) {
      setPendingBarcodeToLink(null);
    }
    setManualSearchOpen(false);
    setManualQuery("");
    setSelectedAction(null);
    setReplaceTargetImageId(null);
    setCapturedQueue([]);
    setActiveQueueIndex(0);
    setStep("SCAN");
  };

  const handleAttachScannedBarcode = async () => {
    if (!pendingBarcodeToLink || !productData?.unitId || isAttachingBarcode) return;
    const gen = captureGenRef.current;
    const barcodeToAttach = pendingBarcodeToLink;
    const mode: "PRIMARY" | "ALIAS" = productData.barcode ? "ALIAS" : "PRIMARY";
    setIsAttachingBarcode(true);
    try {
      if (mockOnAttachBarcode) {
        await mockOnAttachBarcode({
          productUnitId: productData.unitId,
          barcode: barcodeToAttach,
          mode,
        });
      } else if (mode === "PRIMARY" && assignBarcodeMutation) {
        await assignBarcodeMutation.mutateAsync({
          productUnitId: productData.unitId,
          barcode: barcodeToAttach,
        });
      } else if (mode === "ALIAS" && addBarcodeAliasMutation) {
        await addBarcodeAliasMutation.mutateAsync({
          productUnitId: productData.unitId,
          barcode: barcodeToAttach,
          note: "ربط من استوديو صور المنتجات",
        });
      } else {
        throw new Error("عملية ربط الباركود غير متاحة حاليا");
      }

      if (utils) {
        void utils.productStudio?.invalidate?.();
        void utils.catalog?.adminList?.invalidate?.();
        void utils.catalog?.posList?.invalidate?.();
      }
      if (captureGenRef.current !== gen) return;

      setPendingBarcodeToLink(null);
      setSubmittedBarcode(barcodeToAttach);
      setBarcodeInput(barcodeToAttach);
      if (!mockLookupData && realLookupQuery.refetch) {
        void realLookupQuery.refetch();
      }
      toast.success("تم ربط الباركود بالمنتج بنجاح");
    } catch (err: unknown) {
      if (captureGenRef.current !== gen) return;
      const msg = err instanceof Error ? err.message : "تعذر ربط الباركود بالمنتج";
      toast.error(msg);
    } finally {
      if (captureGenRef.current === gen) {
        setIsAttachingBarcode(false);
      }
    }
  };

  // معالجة كشف الباركود عبر الكاميرا
  const handleBarcodeDetected = (code: string) => {
    setScannerOpen(false);
    handleStartSearch(code);
  };

  // الانتقال إلى خطوة التصوير
  const handleStartCapture = async () => {
    captureGenRef.current += 1;
    if (productData?.id && !mockLookupData && acquireLockMutation) {
      try {
        const lockRes = await acquireLockMutation.mutateAsync({
          productId: productData.id,
          variantId: productData.variantId ?? undefined,
        });
        if (lockRes && lockRes.acquired === false) {
          toast.error(
            lockRes.activePhotographerName
              ? `المنتج قيد التصوير حالياً من قبل ${lockRes.activePhotographerName}`
              : "المنتج قيد التصوير حالياً من قبل مصوّر آخر",
          );
          return;
        }
        lockedTargetRef.current = {
          productId: productData.id,
          variantId: productData.variantId ?? null,
        };
      } catch (err: unknown) {
        const msg =
          err instanceof Error ? err.message : "تعذّر حجز قفل التصوير للمنتج";
        toast.error(msg);
        return;
      }
    }
    setSuccessBanner(null);
    setCapturedQueue([]);
    setActiveQueueIndex(0);
    setStep("CAPTURE");
  };

  const enqueueCapturedImages = (items: CapturedImageData[]) => {
    if (items.length === 0) return;
    const autoEnhance = aiTriggerMode === "AUTO";
    const boundVariantId = targetVariantId ?? productData?.variantId ?? null;
    const boundBarcode = submittedBarcode || productData?.barcode || null;
    const created: QueuedCaptureItem[] = items.map((data, idx) => ({
      id: `cap-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
      captured: data,
      capturedVariantId: boundVariantId,
      capturedBarcode: boundBarcode,
      aiEnhancedDataUrl: null,
      aiEnhancedSizeKB: null,
      removebgDataUrl: null,
      removebgSizeKB: null,
      isAiEnhancing: autoEnhance,
      fallbackApplied: false,
      previewMode: autoEnhance ? "AI" : "ORIGINAL",
    }));

    setRestorableDraft(null);
    setCapturedQueue((prev) => {
      const next = [...prev, ...created];
      setActiveQueueIndex(prev.length);
      return next;
    });
    setStep("PREVIEW");

    if (autoEnhance) {
      const barcode = submittedBarcode || productData?.barcode;
      void (async () => {
        for (const item of created) {
          await triggerAiEnhancement(
            item.id,
            item.captured.processedDataUrl,
            productData?.id,
            barcode,
          );
        }
      })();
    }
  };

  // اكتمال تجهيز الصورة من الكاميرا
  const handleImageCaptured = (data: CapturedImageData) => {
    enqueueCapturedImages([data]);
  };

  // اكتمال تجهيز عدة صور من المعرض دفعة واحدة
  const handleImagesCaptured = (items: CapturedImageData[]) => {
    enqueueCapturedImages(items);
  };

  // التبديل بين وضع الذكاء الاصطناعي والصورة الأصلية للصورة النشطة
  const handleTogglePreviewMode = (mode: "AI" | "REMOVEBG" | "ORIGINAL") => {
    if (!activeItem) return;
    setCapturedQueue((prev) =>
      prev.map((it) =>
        it.id === activeItem.id ? { ...it, previewMode: mode } : it,
      ),
    );
    if (mode === "AI" && !activeItem.aiEnhancedDataUrl && !activeItem.isAiEnhancing) {
      void triggerAiEnhancement(
        activeItem.id,
        activeItem.captured.processedDataUrl,
        productData?.id,
        submittedBarcode || productData?.barcode,
        "AI",
      );
    } else if (mode === "REMOVEBG" && !activeItem.removebgDataUrl && !activeItem.isAiEnhancing) {
      void triggerAiEnhancement(
        activeItem.id,
        activeItem.captured.processedDataUrl,
        productData?.id,
        submittedBarcode || productData?.barcode,
        "REMOVEBG",
        isRemovebgPreview,
      );
    }
  };

  const handleToggleRemovebgPreview = (nextPreview: boolean) => {
    setIsRemovebgPreview(nextPreview);
    if (activeItem && activeItem.previewMode === "REMOVEBG" && !activeItem.isAiEnhancing) {
      void triggerAiEnhancement(
        activeItem.id,
        activeItem.captured.processedDataUrl,
        productData?.id,
        submittedBarcode || productData?.barcode,
        "REMOVEBG",
        nextPreview,
      );
    }
  };

  // حذف صورة من الدفعة قبل الإرسال
  const handleRemoveQueuedItem = (indexToRemove: number) => {
    setCapturedQueue((prev) => {
      const next = prev.filter((_, idx) => idx !== indexToRemove);
      if (next.length === 0) {
        setActiveQueueIndex(0);
        setStep("CAPTURE");
      } else if (activeQueueIndex >= next.length) {
        setActiveQueueIndex(next.length - 1);
      } else if (indexToRemove < activeQueueIndex) {
        setActiveQueueIndex((idx) => Math.max(0, idx - 1));
      }
      return next;
    });
  };

  // إعادة التصوير
  const handleRetake = () => {
    captureGenRef.current += 1;
    setCapturedQueue((prev) => {
      const next = prev.filter((_, idx) => idx !== activeQueueIndex);
      setActiveQueueIndex(Math.max(0, next.length - 1));
      return next;
    });
    setStep("CAPTURE");
  };

  // الإرسال والاعتماد بنقرة واحدة (يدعم صورة واحدة أو عدة صور متتالية لنفس المنتج)
  const handleSubmitImage = async () => {
    if (savingRef.current || isSaving || capturedQueue.length === 0 || !productData?.id) {
      return;
    }
    savingRef.current = true;
    setIsSaving(true);
    let savedCount = 0;

    try {
      for (let i = 0; i < capturedQueue.length; i++) {
        const item = capturedQueue[i];
        const effectiveMode: "AI" | "PRO" | "ORIGINAL" =
          item.previewMode === "AI" && !item.fallbackApplied && item.aiEnhancedDataUrl
            ? "AI"
            : item.previewMode === "REMOVEBG" && !item.fallbackApplied && item.removebgDataUrl
              ? "PRO"
              : "ORIGINAL";
        const rawSelectedUrl =
          effectiveMode === "AI"
            ? item.aiEnhancedDataUrl!
            : effectiveMode === "PRO"
              ? item.removebgDataUrl!
              : item.captured.processedDataUrl;
        const normalizedSelected =
          rawSelectedUrl.length > 1_250_000
            ? (await normalizeIfBrowserCanvasReady(rawSelectedUrl, effectiveMode === "AI")).dataUrl
            : rawSelectedUrl;
        const finalProcessedUrl = normalizedSelected;

        // توليد مصغرة خفيفة
        let thumbnailDataUrl: string;
        try {
          thumbnailDataUrl = await createProductDisplayThumbnail(finalProcessedUrl);
        } catch {
          thumbnailDataUrl = finalProcessedUrl;
        }

        const clientRequestId = `studio-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 9)}`;

        const effectiveReplaceId =
          i === 0 && selectedAction === "REPLACE"
            ? (replaceTargetImageId ??
               imagesData.find((img) => img.isPrimary)?.id ??
               imagesData[0]?.id ??
               undefined)
            : undefined;

        const itemVariantId =
          item.capturedVariantId !== undefined
            ? (item.capturedVariantId ?? undefined)
            : (targetVariantId ?? productData.variantId ?? undefined);
        const itemBarcode =
          item.capturedBarcode !== undefined
            ? (item.capturedBarcode || undefined)
            : (submittedBarcode || productData.barcode || undefined);
        const payload = {
          productId: productData.id,
          variantId: itemVariantId,
          barcode: itemBarcode,
          processedDataUrl: finalProcessedUrl,
          thumbnailDataUrl,
          mode: effectiveMode,
          setAsPrimary:
            i === 0 && (selectedAction === "REPLACE" || imagesData.length === 0),
          ...(effectiveReplaceId != null ? { replaceImageId: effectiveReplaceId } : {}),
          clientRequestId,
        };

        if (mockOnSave) {
          await mockOnSave(payload);
        } else if (saveMutation) {
          await saveMutation.mutateAsync(payload);
        }
        savedCount += 1;
      }

      // إبطال كاش المنتجات والاستوديو لتنعكس الصور فورياً
      if (utils) {
        void utils.productStudio.invalidate();
        void utils.catalog.adminList.invalidate();
        void utils.catalog.posList.invalidate();
        void utils.storeAdmin?.catalog?.list?.invalidate?.();
        void utils.catalog?.getForVariantEdit?.invalidate?.();
      }

      if (effectiveUserId) {
        hadPersistedDraftRef.current = false;
        void clearCaptureDraftQueue(effectiveUserId);
      }
      setRestorableDraft(null);

      const handledVariantId =
        capturedQueue[capturedQueue.length - 1]?.capturedVariantId ??
        targetVariantId ??
        productData.variantId ??
        null;
      const nextMissingVariantId = findNextUnphotographedVariantId(
        variantMatrixItems,
        handledVariantId,
      );
      const nextVariantObj =
        nextMissingVariantId != null
          ? variantMatrixItems.find((v) => v.variantId === nextMissingVariantId) ?? null
          : null;

      onProductHandled?.(productData.id);

      const totalCount = capturedQueue.length;
      const nextColorHint = nextVariantObj
        ? ` تم الانتقال تلقائياً إلى اللون التالي (${formatStudioVariantDisplayLabel(nextVariantObj)}).`
        : "";
      setSuccessBanner(
        (canAutoApprove
          ? totalCount > 1
            ? `تم اعتماد ونشر ${totalCount} صور لـ «${productData.name}» بنجاح في الكتالوج ونقاط البيع.`
            : `تم اعتماد ونشر صورة «${productData.name}» بنجاح في الكتالوج ونقاط البيع.`
          : totalCount > 1
            ? `تم إرسال ${totalCount} صور لـ «${productData.name}» بنجاح إلى طابور الاعتماد الإداري.`
            : `تم إرسال صورة «${productData.name}» بنجاح إلى طابور الاعتماد الإداري.`) +
          nextColorHint,
      );
      lockedTargetRef.current = null;
      setCapturedQueue([]);
      setActiveQueueIndex(0);
      setSelectedAction(null);
      setReplaceTargetImageId(null);
      if (nextVariantObj) {
        setTargetProductId(productData.id);
        setTargetVariantId(nextVariantObj.variantId);
        if (nextVariantObj.primaryBarcode) {
          setBarcodeInput(nextVariantObj.primaryBarcode);
          setSubmittedBarcode(nextVariantObj.primaryBarcode);
        } else {
          setSubmittedBarcode(null);
        }
      }
      setStep("SCAN");

      // إعادة الاستعلام لتحديث معرض الصور المعتمدة
      if (!mockLookupData && realLookupQuery.refetch) {
        void realLookupQuery.refetch();
      }
    } catch (err: unknown) {
      if (savedCount > 0) {
        setCapturedQueue((prev) => prev.slice(savedCount));
        setActiveQueueIndex(0);
      }
      const msg = err instanceof Error ? err.message : "تعذر حفظ واعتماد الصورة";
      toast.error(msg);
      throw err;
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  };

  return (
    <div
      dir="rtl"
      data-testid="studio-continuous-workflow"
      className={`w-full max-w-xl mx-auto space-y-4 px-2 sm:px-4 py-3 sm:py-5 transition-all ${className}`}
    >
      {restorableDraft && capturedQueue.length === 0 && (
        <div
          data-testid="studio-restorable-draft-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/35 bg-primary/5 p-3 text-xs sm:text-sm"
        >
          <span className="font-semibold text-foreground">
            لديك مسودة لقطة غير مرسلة لمنتج «{restorableDraft.productName}» ({restorableDraft.items.length})
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                if (effectiveUserId) void clearCaptureDraftQueue(effectiveUserId);
                setRestorableDraft(null);
              }}
              className="h-8 text-xs"
            >
              تجاهل
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                setTargetProductId(restorableDraft.productId);
                setTargetVariantId(restorableDraft.variantId);
                if (restorableDraft.barcode) {
                  setBarcodeInput(restorableDraft.barcode);
                  setSubmittedBarcode(restorableDraft.barcode);
                } else {
                  setSubmittedBarcode(null);
                }
                setSelectedAction(restorableDraft.selectedAction);
                setReplaceTargetImageId(restorableDraft.replaceTargetImageId);
                hadPersistedDraftRef.current = true;
                setCapturedQueue(
                  restorableDraft.items.map((it) => ({
                    id: it.id,
                    captured: {
                      processedDataUrl: it.processedDataUrl,
                      ...(it.originalDataUrl ? { originalDataUrl: it.originalDataUrl } : {}),
                      sizeKB: it.sizeKB,
                    },
                    capturedVariantId:
                      it.capturedVariantId !== undefined
                        ? it.capturedVariantId
                        : restorableDraft.variantId,
                    capturedBarcode:
                      it.capturedBarcode !== undefined
                        ? it.capturedBarcode
                        : restorableDraft.barcode,
                    aiEnhancedDataUrl: it.aiEnhancedDataUrl,
                    aiEnhancedSizeKB: it.aiEnhancedSizeKB,
                    removebgDataUrl: it.removebgDataUrl,
                    removebgSizeKB: it.removebgSizeKB,
                    isAiEnhancing: false,
                    fallbackApplied: it.fallbackApplied,
                    previewMode: it.previewMode,
                  })),
                );
                setActiveQueueIndex(
                  Math.min(restorableDraft.activeQueueIndex, restorableDraft.items.length - 1),
                );
                setRestorableDraft(null);
                setStep("PREVIEW");
              }}
              data-testid="btn-restore-studio-draft"
              className="h-8 text-xs font-semibold"
            >
              استئناف اللقطة
            </Button>
          </div>
        </div>
      )}

      {/* 1. مؤشر خطوات التدفق المتصل الثلاث (Single-screen 3-step breadcrumb) */}
      <div
        data-testid="workflow-step-indicator"
        className="rounded-xl border border-border bg-card p-2.5 sm:p-3 shadow-sm"
      >
        <div className="flex items-center justify-between text-xs sm:text-sm font-semibold">
          {/* الخطوة 1: مسح المنتج */}
          <button
            type="button"
            onClick={() => {
              if (step !== "SCAN") releaseActiveLock();
              setStep("SCAN");
            }}
            className={`flex items-center gap-1.5 transition-colors ${
              step === "SCAN"
                ? "text-primary font-bold"
                : productData
                ? "text-foreground hover:text-primary"
                : "text-muted-foreground"
            }`}
          >
            <span
              className={`flex size-6 items-center justify-center rounded-full text-xs font-bold ${
                step === "SCAN"
                  ? "bg-primary text-primary-foreground"
                  : productData
                  ? "bg-emerald-500/20 text-emerald-600 dark:text-emerald-400"
                  : "bg-muted text-muted-foreground"
              }`}
            >
              1
            </span>
            <span>مسح المنتج</span>
          </button>

          <span className="text-muted-foreground/40">/</span>

          {/* الخطوة 2: التقاط الصورة */}
          <button
            type="button"
            disabled={!productData}
            onClick={() => productData && setStep("CAPTURE")}
            className={`flex items-center gap-1.5 transition-colors ${
              step === "CAPTURE"
                ? "text-primary font-bold"
                : capturedImage
                ? "text-foreground hover:text-primary"
                : "text-muted-foreground"
            }`}
          >
            <span
              className={`flex size-6 items-center justify-center rounded-full text-xs font-bold ${
                step === "CAPTURE"
                  ? "bg-primary text-primary-foreground"
                  : capturedImage
                  ? "bg-emerald-500/20 text-emerald-600 dark:text-emerald-400"
                  : "bg-muted text-muted-foreground"
              }`}
            >
              2
            </span>
            <span>التقاط الكاميرا</span>
          </button>

          <span className="text-muted-foreground/40">/</span>

          {/* الخطوة 3: المعاينة والإرسال */}
          <div
            className={`flex items-center gap-1.5 ${
              step === "PREVIEW"
                ? "text-primary font-bold"
                : "text-muted-foreground"
            }`}
          >
            <span
              className={`flex size-6 items-center justify-center rounded-full text-xs font-bold ${
                step === "PREVIEW"
                  ? "bg-primary text-primary-foreground"
                  : "bg-muted text-muted-foreground"
              }`}
            >
              3
            </span>
            <span>معاينة وإرسال</span>
          </div>
        </div>
      </div>

      {/* راية نجاح العملية السابقة لمتابعة التدفق المستمر */}
      {successBanner && (
        <div
          data-testid="studio-success-banner"
          className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 sm:p-4 text-emerald-700 dark:text-emerald-300 flex items-start gap-2.5 animate-in fade-in"
        >
          <CheckCircle2 aria-hidden className="size-5 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
          <div className="text-xs sm:text-sm space-y-0.5 flex-1">
            <p className="font-bold">عاشت إيدك!</p>
            <p className="text-emerald-800/90 dark:text-emerald-200/90 leading-relaxed">
              {successBanner}
            </p>
          </div>
        </div>
      )}

      {/* ==================== الخطوة 1: مسح واستعلام المنتج ==================== */}
      {step === "SCAN" && (
        <div className="space-y-4" data-testid="workflow-step-scan">
          {/* شريط المسح والبحث السريع */}
          <Card className="border-border bg-card shadow-sm">
            <CardContent className="p-3 sm:p-4 space-y-3">
              <div className="flex items-center justify-between gap-2 border-b border-border/70 pb-2">
                <span className="text-xs sm:text-sm font-bold text-foreground flex items-center gap-1.5">
                  <ScanLine aria-hidden className="size-4 text-primary" />
                  <span>مسح واستعلام الباركود</span>
                </span>
                <Button
                  type="button"
                  variant={manualSearchOpen ? "secondary" : "ghost"}
                  size="sm"
                  data-testid="btn-toggle-manual-search"
                  onClick={() => {
                    if (!manualSearchOpen && isUnregistered && submittedBarcode) {
                      setPendingBarcodeToLink(submittedBarcode);
                    }
                    setManualSearchOpen((prev) => {
                      const next = !prev;
                      if (next) {
                        setTimeout(() => manualSearchInputRef.current?.focus(), 0);
                      }
                      return next;
                    });
                  }}
                  className="h-7 px-2 text-xs gap-1"
                >
                  <Search aria-hidden className="size-3.5" />
                  <span>بحث بالاسم / الباركود</span>
                </Button>
              </div>

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                <div className="flex-1">
                  <UnifiedSearchInput
                    ref={searchInputRef}
                    value={barcodeInput}
                    onChange={(val) => {
                      setBarcodeInput(val);
                      if (!val.trim() && !targetProductId) {
                        setSubmittedBarcode(null);
                      }
                    }}
                    onScan={(scanned) => handleStartSearch(scanned)}
                    onSubmit={(val) => handleStartSearch(val || barcodeInput)}
                    barcode={true}
                    disabled={isQueryLoading}
                    placeholder="امسح الباركود أو اكتبه ثم اضغط Enter..."
                    className="w-full min-h-11"
                  />
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <Button
                    type="button"
                    variant="outline"
                    size="default"
                    onClick={() => setScannerOpen(true)}
                    data-testid="btn-open-barcode-scanner"
                    className="min-h-11 flex-1 sm:flex-initial gap-1.5 font-semibold text-xs sm:text-sm"
                    title="مسح باركود المنتج بكاميرا الهاتف"
                  >
                    <Camera aria-hidden className="size-4 text-primary" />
                    <span>كاميرا الباركود</span>
                  </Button>

                  <Button
                    type="button"
                    variant="default"
                    size="default"
                    disabled={!barcodeInput.trim() || isQueryLoading}
                    onClick={() => handleStartSearch(barcodeInput)}
                    data-testid="btn-query-barcode"
                    className="min-h-11 px-4 font-semibold text-xs sm:text-sm"
                  >
                    {isQueryLoading ? (
                      <Loader2 aria-hidden className="size-4 animate-spin" />
                    ) : (
                      "استعلام"
                    )}
                  </Button>
                </div>
              </div>
              {manualSearchOpen && (
                <div className="space-y-2 border-t border-border/70 pt-3" data-testid="studio-manual-search-panel">
                  {pendingBarcodeToLink && (
                    <div
                      data-testid="pending-barcode-manual-hint"
                      className="flex items-center justify-between gap-2 rounded-lg border border-primary/25 bg-primary/5 px-3 py-2 text-xs"
                    >
                      <span className="text-foreground">
                        الباركود الممسوح:{" "}
                        <span className="font-mono font-bold dir-ltr inline-block px-1.5 py-0.5 bg-muted rounded">
                          {pendingBarcodeToLink}
                        </span>{" "}
                        {canAttachBarcode
                          ? "اختر المنتج المطابق لتصويره وربط الباركود به"
                          : "اختر المنتج المطابق بالاسم لمتابعة التصوير فقط"}
                      </span>
                      <button
                        type="button"
                        onClick={() => setPendingBarcodeToLink(null)}
                        aria-label="إلغاء الاحتفاظ بالباركود الممسوح"
                        className="text-muted-foreground hover:text-foreground p-0.5 rounded"
                      >
                        <X aria-hidden className="size-3.5" />
                      </button>
                    </div>
                  )}
                  <UnifiedSearchInput
                    ref={manualSearchInputRef}
                    value={manualQuery}
                    onChange={setManualQuery}
                    barcode={false}
                    debounceMs={0}
                    placeholder="ابحث باسم المنتج أو الموديل أو الباركود..."
                    className="w-full min-h-10"
                  />
                  {debouncedManualQuery.trim().length >= 2 && (
                    <div className="max-h-56 overflow-y-auto rounded-lg border bg-background divide-y">
                      {manualSearchQuery?.isLoading ? (
                        <div className="p-3 text-center text-xs text-muted-foreground flex items-center justify-center gap-1.5">
                          <Loader2 aria-hidden className="size-3.5 animate-spin" />
                          <span>بحث في المنتجات...</span>
                        </div>
                      ) : manualSearchResults.length > 0 ? (
                        manualSearchResults.map((row) => (
                          <button
                            key={`${row.productId}-${row.variantId ?? 0}`}
                            type="button"
                            onClick={() => handleSelectManualProduct(row)}
                            className="flex w-full items-center justify-between gap-2 px-3 py-2 text-right text-xs hover:bg-muted transition-colors"
                          >
                            <div className="min-w-0">
                              <div className="font-semibold text-foreground truncate">
                                {row.productName}
                                {row.variantName ? ` — ${row.variantName}` : ""}
                              </div>
                              <div className="text-[11px] text-muted-foreground font-mono" dir="ltr">
                                {[row.sku, row.barcode].filter(Boolean).join(" · ") || `#${row.productId}`}
                              </div>
                            </div>
                            <span className="shrink-0 text-primary font-semibold">اختيار</span>
                          </button>
                        ))
                      ) : (
                        <p className="p-3 text-center text-xs text-muted-foreground">
                          لا توجد منتجات مطابقة للبحث.
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}
            </CardContent>
          </Card>

          {/* ماسح كاميرا الباركود الحي */}
          {scannerOpen && (
            <CameraScanner
              open={scannerOpen}
              onClose={() => setScannerOpen(false)}
              onDetect={handleBarcodeDetected}
            />
          )}

          {/* شريط اختيار اللون أو البديل النشط للمنتجات متعددة الألوان */}
          {productData?.id && (
            <StudioVariantColorStrip
              productId={productData.id}
              activeVariantId={targetVariantId ?? productData.variantId ?? null}
              mockVariants={mockVariants}
              onSelectVariant={(variant) => {
                setTargetProductId(productData.id);
                setTargetVariantId(variant.variantId);
                if (variant.primaryBarcode) {
                  setBarcodeInput(variant.primaryBarcode);
                  setSubmittedBarcode(variant.primaryBarcode);
                } else {
                  setSubmittedBarcode(null);
                }
              }}
            />
          )}

          {/* بطاقة تفاصيل المنتج وشارات الحالة الثلاث */}
          <StudioProductCardStatus
            product={productData}
            barcode={submittedBarcode || productData?.barcode || undefined}
            isLoading={isQueryLoading}
            isUnregistered={isUnregistered}
            lookupError={lookupError}
            pendingBarcodeToLink={pendingBarcodeToLink}
            canAttachBarcode={canAttachBarcode}
            isAttachingBarcode={isAttachingBarcode}
            onAttachBarcode={() => {
              void handleAttachScannedBarcode();
            }}
            images={imagesData}
            activeJob={activeJobData}
            lock={lockData}
            selectedAction={selectedAction}
            selectedReplaceImageId={replaceTargetImageId}
            onSelectReplaceImage={setReplaceTargetImageId}
            onSelectAction={(action) => {
              setSelectedAction(action);
              if (action === "ADD") setReplaceTargetImageId(null);
            }}
            onStartCapture={handleStartCapture}
            onManualSearch={() => {
              releaseActiveLock();
              if (submittedBarcode) {
                setPendingBarcodeToLink(submittedBarcode);
              }
              setSubmittedBarcode(null);
              setBarcodeInput("");
              setManualSearchOpen(true);
              setTimeout(() => manualSearchInputRef.current?.focus(), 0);
            }}
          />
        </div>
      )}

      {/* ==================== الخطوة 2: التقاط صورة الكاميرا ==================== */}
      {step === "CAPTURE" && productData && (
        <div className="space-y-4" data-testid="workflow-step-capture">
          {/* شريط معلومات المنتج المختصر للرجوع */}
          <div className="flex items-center justify-between rounded-xl border border-border bg-card p-3 shadow-sm">
            <div className="text-right">
              <p className="text-xs text-muted-foreground">المنتج المحدد:</p>
              <h4 className="text-sm font-bold text-foreground truncate max-w-[240px] sm:max-w-md">
                {productData.name}
              </h4>
            </div>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                releaseActiveLock();
                setStep("SCAN");
              }}
              data-testid="btn-back-to-scan"
              className="min-h-10 text-xs text-muted-foreground gap-1.5"
            >
              <span>تغيير المنتج</span>
              <ArrowRight aria-hidden className="size-3.5" />
            </Button>
          </div>

          {productData.id && (
            <StudioVariantColorStrip
              productId={productData.id}
              activeVariantId={targetVariantId ?? productData.variantId ?? null}
              mockVariants={mockVariants}
              onSelectVariant={(variant) => {
                setTargetProductId(productData.id);
                setTargetVariantId(variant.variantId);
                if (variant.primaryBarcode) {
                  setBarcodeInput(variant.primaryBarcode);
                  setSubmittedBarcode(variant.primaryBarcode);
                } else {
                  setSubmittedBarcode(null);
                }
              }}
            />
          )}

          {/* مكون التقاط الكاميرا المباشر وتصحيح EXIF والضغط المحلي */}
          <StudioCameraCapture
            onImageCaptured={handleImageCaptured}
            onImagesCaptured={handleImagesCaptured}
            isProcessing={isSaving}
          />
        </div>
      )}

      {/* ==================== الخطوة 3: المعاينة والإرسال بنقرة واحدة ==================== */}
      {step === "PREVIEW" && productData && capturedImage && (
        <div className="space-y-4" data-testid="workflow-step-preview">
          {/* تفاصيل المنتج المحدد */}
          <div className="flex items-center justify-between rounded-xl border border-border bg-card p-3 shadow-sm">
            <div className="text-right">
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">معاينة لقطة:</span>
                <span className="text-sm font-bold text-foreground truncate max-w-[220px] sm:max-w-sm">
                  {productData.name}
                </span>
                {capturedQueue.length > 1 && (
                  <Badge variant="secondary" className="text-[11px] font-bold">
                    {capturedQueue.length} صور
                  </Badge>
                )}
              </div>
              {selectedAction && (
                <Badge variant="outline" className="mt-1 text-[11px]">
                  {selectedAction === "ADD" ? "إضافة كصورة إضافية" : "استبدال الصورة الحالية"}
                </Badge>
              )}
            </div>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleRetake}
              data-testid="btn-back-to-capture"
              className="min-h-10 text-xs text-muted-foreground gap-1"
            >
              <RotateCcw aria-hidden className="size-3.5" />
              <span>إعادة اللقطة</span>
            </Button>
          </div>

          {/* شريط الصور الملتقطة + زر إضافة صورة أخرى لنفس المنتج */}
          <div
            data-testid="captured-queue-strip"
            className="flex items-center gap-2 overflow-x-auto rounded-xl border border-border bg-card/70 p-2.5 shadow-xs"
          >
            {capturedQueue.map((item, idx) => {
              const thumbSrc =
                item.previewMode === "AI"
                  ? item.aiEnhancedDataUrl || item.captured.processedDataUrl
                  : item.previewMode === "REMOVEBG"
                    ? item.removebgDataUrl || item.captured.processedDataUrl
                    : item.captured.processedDataUrl;
              const isSelected = idx === activeQueueIndex;
              return (
                <div
                  key={item.id}
                  className={`relative shrink-0 rounded-lg border-2 transition-all ${
                    isSelected
                      ? "border-primary ring-2 ring-primary/25"
                      : "border-border opacity-80 hover:opacity-100"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setActiveQueueIndex(idx)}
                    data-testid={`queue-thumb-${idx}`}
                    className="block w-14 h-14 overflow-hidden rounded-md bg-muted"
                    title={`معاينة الصورة ${idx + 1}`}
                  >
                    <img
                      src={thumbSrc}
                      alt={`${productData.name} - ${idx + 1}`}
                      className="w-full h-full object-cover"
                    />
                  </button>
                  <span className="absolute bottom-0.5 right-0.5 rounded bg-background/85 px-1 text-[10px] font-bold text-foreground">
                    {idx + 1}
                  </span>
                  {capturedQueue.length > 1 && !isSaving && (
                    <button
                      type="button"
                      onClick={() => handleRemoveQueuedItem(idx)}
                      data-testid={`queue-remove-${idx}`}
                      className="absolute -top-1.5 -left-1.5 rounded-full bg-destructive text-destructive-foreground p-0.5 shadow"
                      title="إزالة هذه الصورة"
                    >
                      <X aria-hidden className="size-3" />
                    </button>
                  )}
                </div>
              );
            })}

            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isSaving}
              onClick={() => setStep("CAPTURE")}
              data-testid="btn-add-another-capture"
              className="h-14 shrink-0 px-3 text-xs font-bold gap-1.5 border-dashed"
            >
              <Plus aria-hidden className="size-4 text-primary" />
              <span>إضافة صورة أخرى</span>
            </Button>
          </div>

          {productData.id && (
            <StudioVariantColorStrip
              productId={productData.id}
              activeVariantId={
                activeItem
                  ? activeItem.capturedVariantId
                  : (targetVariantId ?? productData.variantId ?? null)
              }
              mockVariants={mockVariants}
              disabled={isSaving}
              onSelectVariant={(variant) => {
                setTargetProductId(productData.id);
                setTargetVariantId(variant.variantId);
                if (variant.primaryBarcode) {
                  setBarcodeInput(variant.primaryBarcode);
                  setSubmittedBarcode(variant.primaryBarcode);
                } else {
                  setSubmittedBarcode(null);
                }
                setCapturedQueue((prev) =>
                  prev.map((it, idx) =>
                    idx === activeQueueIndex
                      ? {
                          ...it,
                          capturedVariantId: variant.variantId,
                          capturedBarcode: variant.primaryBarcode || null,
                        }
                      : it,
                  ),
                );
              }}
            />
          )}

          {/* شريط المعاينة والتبديل وزر الإرسال بنقرة واحدة */}
          <StudioPreviewSubmitBar
            previewUrl={
              previewMode === "AI"
                ? aiEnhancedDataUrl || capturedImage.processedDataUrl
                : previewMode === "REMOVEBG"
                  ? removebgDataUrl || capturedImage.processedDataUrl
                  : capturedImage.processedDataUrl
            }
            sizeKB={
              previewMode === "AI"
                ? aiEnhancedSizeKB || capturedImage.sizeKB
                : previewMode === "REMOVEBG"
                  ? removebgSizeKB || capturedImage.sizeKB
                  : capturedImage.sizeKB
            }
            originalUrl={capturedImage.originalDataUrl}
            originalSizeKB={capturedImage.sizeKB}
            isSaving={isSaving}
            isAiEnhancing={isAiEnhancing}
            fallbackApplied={fallbackApplied}
            previewMode={previewMode}
            onTogglePreviewMode={handleTogglePreviewMode}
            proAvailable={proAvailable}
            isRemovebgPreview={isRemovebgPreview}
            onToggleRemovebgPreview={handleToggleRemovebgPreview}
            canAutoApprove={canAutoApprove}
            submitLabel={
              capturedQueue.length > 1
                ? canAutoApprove
                  ? `اعتماد ونشر ${capturedQueue.length} صور فوراً`
                  : `إرسال ${capturedQueue.length} صور للاعتماد`
                : undefined
            }
            onRetake={handleRetake}
            onSubmit={handleSubmitImage}
            praiseMessage="عاشت إيدك!"
          />
        </div>
      )}
    </div>
  );
}
