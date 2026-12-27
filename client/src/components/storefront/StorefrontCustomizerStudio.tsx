import React, {
  useState,
  useRef,
  useEffect,
  useCallback,
  useImperativeHandle,
} from "react";
import {
  Image as ImageIcon,
  Download,
  SlidersHorizontal,
  RefreshCw,
  Eye,
  CheckCircle2,
  AlertCircle,
  Loader2,
  RotateCcw,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { trpc } from "@/lib/trpc";
import { TurnstileWidget } from "./TurnstileWidget";
import {
  MAX_CUSTOMIZATION_ASSET_BYTES,
  estimateBase64ByteLength,
  exportStudioCanvasPayload,
  formatCustomizationUploadError,
  getCachedCustomizationLogoDataUrl,
  loadStudioImage,
  readFileAsDataUrl,
  rememberCustomizationLogoDataUrl,
  stripDataUrlBase64,
  validateCustomizationAssetFile,
  validateCustomizationImageDimensions,
  type CustomizationAssetMime,
  type CustomizationStudioUploadState,
} from "./storefrontCustomizationUpload";
import type { StorefrontCustomizerStudioInitialState } from "./storefrontCustomizationModel";

export interface StorefrontCustomizerStudioHandle {
  invalidateSavedPreview: (syncPrimaryText?: string) => void;
}

interface StorefrontCustomizerStudioProps {
  productName: string;
  baseImageUrl?: string | null;
  studioRef?: React.Ref<StorefrontCustomizerStudioHandle>;
  initialState?: StorefrontCustomizerStudioInitialState | null;
  onApplyCustomization?: (data: {
    customText: string;
    secondaryText?: string;
    fontFamily: string;
    fontLabel?: string;
    textColor: string;
    colorLabel?: string;
    hasLogo: boolean;
    logoFileName?: string;
    previewDataUrl?: string;
    logoAssetKey?: string;
    previewAssetKey?: string;
  }) => void;
  onAssetsChange?: (assets: {
    logoAssetKey?: string;
    previewAssetKey?: string;
  }) => void;
  onUploadStateChange?: (state: CustomizationStudioUploadState) => void;
  onPendingApprovalChange?: (hasUnappliedStudioChanges: boolean) => void;
  turnstileSiteKey?: string | null;
  className?: string;
}

const ARABIC_FONTS = [
  { id: "cairo", name: "خط كايرو المعاصر", css: "'Cairo', 'Segoe UI', Tahoma, sans-serif" },
  { id: "tajawal", name: "خط تجوال الأنيق", css: "'Tajawal', 'Segoe UI', Tahoma, sans-serif" },
  { id: "amiri", name: "خط أميري الكلاسيكي", css: "'Amiri', serif" },
  { id: "scheherazade", name: "خط النسخ الشريف", css: "'Scheherazade New', 'Amiri', serif" },
];

const PRESET_COLORS = [
  { id: "gold", name: "ذهبي ملكي", hex: "#D4AF37" },
  { id: "silver", name: "فضي مصقول", hex: "#E2E8F0" },
  { id: "black", name: "أسود داكن", hex: "#0F172A" },
  { id: "white", name: "أبيض ناصع", hex: "#FFFFFF" },
  { id: "navy", name: "كحلي فاخر", hex: "#1E3A8A" },
  { id: "emerald", name: "أخضر زمردي", hex: "#0E806A" },
];

type PendingLogoPayload = {
  fileName: string;
  mimeType: CustomizationAssetMime;
  dataBase64: string;
  dataUrl: string;
  uploadedAssetKey?: string;
};

export function StorefrontCustomizerStudio({
  productName,
  baseImageUrl,
  studioRef,
  initialState,
  onApplyCustomization,
  onAssetsChange,
  onUploadStateChange,
  onPendingApprovalChange,
  turnstileSiteKey: turnstileSiteKeyProp,
  className = "",
}: StorefrontCustomizerStudioProps) {
  const uploadAssetM = trpc.storefront.uploadCustomizationAsset.useMutation();
  const settingsQ = (
    trpc.storefront as {
      settings?: {
        useQuery?: (
          input: undefined,
          opts: { staleTime: number; enabled?: boolean },
        ) => { data?: { turnstileSiteKey?: string | null } };
      };
    }
  ).settings?.useQuery?.(undefined, {
    staleTime: 5 * 60 * 1000,
    enabled: turnstileSiteKeyProp === undefined,
  });
  const turnstileSiteKey =
    turnstileSiteKeyProp !== undefined
      ? turnstileSiteKeyProp
      : (settingsQ?.data?.turnstileSiteKey ?? null);
  const [turnstileResetKey, setTurnstileResetKey] = useState(0);
  const turnstileTokenRef = useRef<string | null>(null);
  const tokenWaitersRef = useRef<Array<(token: string | null) => void>>([]);

  const handleTurnstileTokenChange = useCallback((token: string | null) => {
    turnstileTokenRef.current = token;
    if (token && tokenWaitersRef.current.length > 0) {
      const nextWaiter = tokenWaitersRef.current.shift();
      nextWaiter?.(token);
    }
  }, []);

  const consumeTurnstileToken = useCallback(async (): Promise<string | undefined> => {
    if (!turnstileSiteKey) return undefined;
    if (turnstileTokenRef.current) {
      const readyToken = turnstileTokenRef.current;
      turnstileTokenRef.current = null;
      setTurnstileResetKey((k) => k + 1);
      return readyToken;
    }
    const awaited = await new Promise<string | null>((resolve) => {
      let settled = false;
      const waiter = (token: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(token);
      };
      const timer = setTimeout(() => {
        const idx = tokenWaitersRef.current.indexOf(waiter);
        if (idx >= 0) tokenWaitersRef.current.splice(idx, 1);
        waiter(null);
      }, 8_000);
      tokenWaitersRef.current.push(waiter);
    });
    if (!awaited) {
      throw new Error("يرجى إكمال التحقق الأمني للمتابعة ثم المحاولة مجددا.");
    }
    if (turnstileTokenRef.current === awaited) {
      turnstileTokenRef.current = null;
    }
    setTurnstileResetKey((k) => k + 1);
    return awaited;
  }, [turnstileSiteKey]);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const mountedRef = useRef(true);
  const uploadEpochRef = useRef(0);
  const activeUploadKindRef = useRef<"LOGO" | "APPLY" | null>(null);
  const drawSeqRef = useRef(0);

  const [customText, setCustomText] = useState(
    () => initialState?.customText ?? "",
  );
  const [secondaryText, setSecondaryText] = useState(
    () => initialState?.secondaryText ?? "",
  );
  const [selectedFont, setSelectedFont] = useState(() => {
    const candidate = initialState?.fontFamily;
    return candidate && ARABIC_FONTS.some((f) => f.id === candidate)
      ? candidate
      : ARABIC_FONTS[0].id;
  });
  const [selectedColor, setSelectedColor] = useState(
    () => initialState?.textColor || PRESET_COLORS[0].hex,
  );
  const [fontSize] = useState(36);
  const [verticalPosition] = useState(55);
  const initialHydratedLogoUrl = initialState?.logoAssetKey
    ? (initialState.logoDataUrl ??
        getCachedCustomizationLogoDataUrl(initialState.logoAssetKey) ??
        null)
    : null;
  const [logoImage, setLogoImage] = useState<HTMLImageElement | null>(null);
  const [logoPreviewUrl, setLogoPreviewUrl] = useState<string | null>(
    () => initialHydratedLogoUrl,
  );
  const [hasSavedLogoKey, setHasSavedLogoKey] = useState(() =>
    Boolean(initialState?.logoAssetKey),
  );
  const [savedLogoStatus, setSavedLogoStatus] = useState<
    "idle" | "loading" | "ready" | "missing"
  >(() =>
    !initialState?.logoAssetKey
      ? "idle"
      : initialHydratedLogoUrl
        ? "loading"
        : "missing",
  );
  const hydratingLogoPromiseRef = useRef<Promise<HTMLImageElement | null> | null>(
    null,
  );
  const [applied, setApplied] = useState(() => Boolean(initialState?.applied));

  const [uploadState, setUploadState] =
    useState<CustomizationStudioUploadState>(() =>
      initialState?.logoAssetKey || initialState?.previewAssetKey
        ? "uploaded"
        : "idle",
    );
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [failedAction, setFailedAction] = useState<"LOGO" | "PREVIEW" | null>(
    null,
  );
  const pendingLogoRef = useRef<PendingLogoPayload | null>(null);
  const logoAssetKeyRef = useRef<string | undefined>(
    initialState?.logoAssetKey || undefined,
  );
  const previewAssetKeyRef = useRef<string | undefined>(
    initialState?.previewAssetKey || undefined,
  );
  const savedLogoFileNameRef = useRef<string | undefined>(
    initialState?.logoFileName || undefined,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      while (tokenWaitersRef.current.length > 0) {
        tokenWaitersRef.current.shift()?.(null);
      }
    };
  }, []);

  useEffect(() => {
    const savedKey = initialState?.logoAssetKey;
    if (!savedKey) return;
    const src =
      initialState?.logoDataUrl ??
      getCachedCustomizationLogoDataUrl(savedKey) ??
      null;
    if (!src) {
      setSavedLogoStatus("missing");
      return;
    }
    let cancelled = false;
    setSavedLogoStatus("loading");
    const promise = loadStudioImage(src)
      .then((loadedImg) => {
        if (cancelled || !mountedRef.current || logoAssetKeyRef.current !== savedKey) {
          return null;
        }
        rememberCustomizationLogoDataUrl(savedKey, src);
        setLogoImage(loadedImg);
        setLogoPreviewUrl(src);
        setSavedLogoStatus("ready");
        return loadedImg;
      })
      .catch(() => {
        if (!cancelled && mountedRef.current && logoAssetKeyRef.current === savedKey) {
          setLogoImage(null);
          setSavedLogoStatus("missing");
        }
        return null;
      })
      .finally(() => {
        if (hydratingLogoPromiseRef.current === promise) {
          hydratingLogoPromiseRef.current = null;
        }
      });
    hydratingLogoPromiseRef.current = promise;
    return () => {
      cancelled = true;
    };
    // Hydrates once per studio mount (keyed by productId:studioSessionKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const hasStudioInputs = Boolean(
    customText.trim() ||
      secondaryText.trim() ||
      logoImage ||
      logoPreviewUrl ||
      hasSavedLogoKey ||
      selectedFont !== ARABIC_FONTS[0].id ||
      selectedColor !== PRESET_COLORS[0].hex,
  );

  useEffect(() => {
    onPendingApprovalChange?.(hasStudioInputs && !applied);
  }, [hasStudioInputs, applied, onPendingApprovalChange]);

  const reportUploadState = useCallback(
    (next: CustomizationStudioUploadState) => {
      setUploadState(next);
      onUploadStateChange?.(next);
    },
    [onUploadStateChange],
  );

  const emitAssets = useCallback(
    (nextLogoKey?: string, nextPreviewKey?: string) => {
      logoAssetKeyRef.current = nextLogoKey || undefined;
      previewAssetKeyRef.current = nextPreviewKey || undefined;
      setHasSavedLogoKey(Boolean(logoAssetKeyRef.current));
      onAssetsChange?.({
        logoAssetKey: logoAssetKeyRef.current,
        previewAssetKey: previewAssetKeyRef.current,
      });
    },
    [onAssetsChange],
  );

  const invalidatePreviewIfStale = useCallback(() => {
    setApplied(false);
    if (activeUploadKindRef.current === "APPLY") {
      uploadEpochRef.current += 1;
      activeUploadKindRef.current = null;
      const validLogoKey =
        pendingLogoRef.current?.uploadedAssetKey ?? logoAssetKeyRef.current;
      emitAssets(validLogoKey, undefined);
      if (pendingLogoRef.current && !validLogoKey) {
        setFailedAction("LOGO");
        setUploadError(
          "تعذّر رفع الشعار المحدد سابقاً. أعد المحاولة أو اضغط اعتماد التخصيص مجدداً.",
        );
        reportUploadState("error");
      } else {
        setUploadError(null);
        setFailedAction(null);
        reportUploadState(validLogoKey ? "uploaded" : "idle");
      }
      return;
    }
    if (previewAssetKeyRef.current) {
      emitAssets(logoAssetKeyRef.current, undefined);
      reportUploadState(logoAssetKeyRef.current ? "uploaded" : "idle");
    }
  }, [emitAssets, reportUploadState]);

  const prevBasePropsRef = useRef({ baseImageUrl, productName });
  useEffect(() => {
    const prev = prevBasePropsRef.current;
    if (prev.baseImageUrl === baseImageUrl && prev.productName === productName) {
      return;
    }
    prevBasePropsRef.current = { baseImageUrl, productName };
    invalidatePreviewIfStale();
  }, [baseImageUrl, productName, invalidatePreviewIfStale]);

  useImperativeHandle(
    studioRef,
    () => ({
      invalidateSavedPreview: (syncPrimaryText?: string) => {
        if (syncPrimaryText !== undefined) {
          setCustomText(syncPrimaryText);
        }
        invalidatePreviewIfStale();
      },
    }),
    [invalidatePreviewIfStale],
  );

  const paintStudioMockup = useCallback(
    (
      targetCanvas: HTMLCanvasElement,
      bgImg?: HTMLImageElement,
      overrideLogo?: HTMLImageElement | null,
    ) => {
      const ctx = targetCanvas.getContext("2d");
      if (!ctx) return;

      const width = 600;
      const height = 480;
      targetCanvas.width = width;
      targetCanvas.height = height;
      ctx.clearRect(0, 0, width, height);

      if (bgImg && bgImg.width > 0 && bgImg.height > 0) {
        const hRatio = width / bgImg.width;
        const vRatio = height / bgImg.height;
        const ratio = Math.min(hRatio, vRatio);
        const centerShiftX = (width - bgImg.width * ratio) / 2;
        const centerShiftY = (height - bgImg.height * ratio) / 2;
        ctx.fillStyle = "#F8FAFC";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(
          bgImg,
          0,
          0,
          bgImg.width,
          bgImg.height,
          centerShiftX,
          centerShiftY,
          bgImg.width * ratio,
          bgImg.height * ratio,
        );
      } else {
        const gradient = ctx.createLinearGradient(0, 0, width, height);
        gradient.addColorStop(0, "#1E293B");
        gradient.addColorStop(0.5, "#0F172A");
        gradient.addColorStop(1, "#020617");
        ctx.fillStyle = gradient;
        ctx.fillRect(0, 0, width, height);

        ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
        ctx.lineWidth = 1;
        ctx.strokeRect(20, 20, width - 40, height - 40);

        ctx.strokeStyle = "rgba(212, 175, 55, 0.35)";
        ctx.lineWidth = 2;
        ctx.strokeRect(35, 35, width - 70, height - 70);

        ctx.font = "bold 14px 'Cairo', sans-serif";
        ctx.fillStyle = "rgba(255, 255, 255, 0.25)";
        ctx.textAlign = "center";
        ctx.fillText(productName, width / 2, 60);
      }

      const posY = (height * verticalPosition) / 100;
      const activeLogo = overrideLogo !== undefined ? overrideLogo : logoImage;

      if (activeLogo && activeLogo.width > 0 && activeLogo.height > 0) {
        const logoMaxDim = 80;
        const logoScale = Math.min(
          logoMaxDim / activeLogo.width,
          logoMaxDim / activeLogo.height,
        );
        const logoW = activeLogo.width * logoScale;
        const logoH = activeLogo.height * logoScale;
        const logoX = width / 2 - logoW / 2;
        const logoY = posY - 70 - logoH / 2;

        ctx.save();
        ctx.shadowColor = "rgba(0,0,0,0.35)";
        ctx.shadowBlur = 8;
        ctx.drawImage(activeLogo, logoX, logoY, logoW, logoH);
        ctx.restore();
      }

      const fontObj =
        ARABIC_FONTS.find((f) => f.id === selectedFont) ?? ARABIC_FONTS[0];

      if (customText.trim()) {
        ctx.save();
        ctx.font = `bold ${fontSize}px ${fontObj.css}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.shadowColor = "rgba(0, 0, 0, 0.4)";
        ctx.shadowBlur = 6;
        ctx.shadowOffsetX = 1;
        ctx.shadowOffsetY = 2;
        ctx.fillStyle = selectedColor;
        ctx.fillText(customText.trim(), width / 2, posY);
        ctx.restore();
      } else {
        ctx.save();
        ctx.font = `italic 24px ${fontObj.css}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = "rgba(255, 255, 255, 0.4)";
        ctx.fillText("اكتب اسمك أو عبارة التخصيص هنا للمعاينة", width / 2, posY);
        ctx.restore();
      }

      if (secondaryText.trim()) {
        ctx.save();
        ctx.font = `bold ${Math.round(fontSize * 0.55)}px ${fontObj.css}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.shadowColor = "rgba(0, 0, 0, 0.3)";
        ctx.shadowBlur = 4;
        ctx.fillStyle = selectedColor === "#FFFFFF" ? "#CBD5E1" : selectedColor;
        ctx.fillText(secondaryText.trim(), width / 2, posY + fontSize * 0.9);
        ctx.restore();
      }

      ctx.font = "bold 11px sans-serif";
      ctx.textAlign = "right";
      ctx.fillStyle = "rgba(255, 255, 255, 0.5)";
      ctx.fillText(
        "معاينة حية — مكتبة ومطبعة العربية",
        width - 25,
        height - 20,
      );
    },
    [
      customText,
      secondaryText,
      selectedFont,
      selectedColor,
      fontSize,
      verticalPosition,
      logoImage,
      productName,
    ],
  );

  const renderCanvasAsync = useCallback(
    async (overrideLogo?: HTMLImageElement | null): Promise<boolean> => {
      const seq = ++drawSeqRef.current;
      let bgImg: HTMLImageElement | undefined;
      if (baseImageUrl) {
        try {
          bgImg = await loadStudioImage(baseImageUrl, { crossOrigin: "anonymous" });
        } catch {
          bgImg = undefined;
        }
      }
      if (!mountedRef.current || seq !== drawSeqRef.current) return false;
      const canvas = canvasRef.current;
      if (!canvas) return false;
      paintStudioMockup(canvas, bgImg, overrideLogo);
      return true;
    },
    [baseImageUrl, paintStudioMockup],
  );

  /**
   * يرسم لقطة التصدير/الاعتماد في لوحة معزولة غير خاضعة لسباقات drawSeqRef من الأزرار الأخرى،
   * مع مزامنة اللوحة المرئية إن لم يسبقها رسم أحدث.
   */
  const renderDedicatedExportCanvasAsync = useCallback(
    async (
      overrideLogo?: HTMLImageElement | null,
    ): Promise<HTMLCanvasElement | null> => {
      const seq = ++drawSeqRef.current;
      let bgImg: HTMLImageElement | undefined;
      if (baseImageUrl) {
        try {
          bgImg = await loadStudioImage(baseImageUrl, { crossOrigin: "anonymous" });
        } catch {
          bgImg = undefined;
        }
      }
      if (!mountedRef.current) return null;
      const exportCanvas = document.createElement("canvas");
      paintStudioMockup(exportCanvas, bgImg, overrideLogo);
      if (seq === drawSeqRef.current && canvasRef.current) {
        paintStudioMockup(canvasRef.current, bgImg, overrideLogo);
      }
      return exportCanvas;
    },
    [baseImageUrl, paintStudioMockup],
  );

  const redrawCanvas = useCallback(() => {
    if (activeUploadKindRef.current === "APPLY") return;
    void renderCanvasAsync();
  }, [renderCanvasAsync]);

  useEffect(() => {
    void renderCanvasAsync();
  }, [renderCanvasAsync]);

  const uploadLogoPayload = useCallback(
    async (
      payload: PendingLogoPayload,
      existingEpoch?: number,
    ): Promise<string | null> => {
      const epoch = existingEpoch ?? ++uploadEpochRef.current;
      activeUploadKindRef.current = "LOGO";
      setUploadError(null);
      setFailedAction(null);
      reportUploadState("uploading");
      try {
        const turnstileToken = await consumeTurnstileToken();
        const uploaded = await uploadAssetM.mutateAsync({
          kind: "LOGO",
          mimeType: payload.mimeType,
          dataBase64: payload.dataBase64,
          ...(turnstileToken ? { turnstileToken } : {}),
        });
        if (!mountedRef.current || epoch !== uploadEpochRef.current) return null;
        if (pendingLogoRef.current === payload) {
          payload.uploadedAssetKey = uploaded.assetKey;
        }
        rememberCustomizationLogoDataUrl(uploaded.assetKey, payload.dataUrl);
        setSavedLogoStatus("ready");
        emitAssets(uploaded.assetKey, undefined);
        reportUploadState("uploaded");
        return uploaded.assetKey;
      } catch (error) {
        if (turnstileSiteKey) {
          turnstileTokenRef.current = null;
          setTurnstileResetKey((k) => k + 1);
        }
        if (!mountedRef.current || epoch !== uploadEpochRef.current) return null;
        setFailedAction("LOGO");
        setUploadError(formatCustomizationUploadError(error));
        reportUploadState("error");
        return null;
      } finally {
        if (epoch === uploadEpochRef.current) {
          activeUploadKindRef.current = null;
        }
      }
    },
    [consumeTurnstileToken, emitAssets, reportUploadState, turnstileSiteKey, uploadAssetM],
  );

  const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    const epoch = ++uploadEpochRef.current;
    activeUploadKindRef.current = "LOGO";
    hydratingLogoPromiseRef.current = null;
    pendingLogoRef.current = null;
    savedLogoFileNameRef.current = undefined;
    setSavedLogoStatus("idle");
    setLogoImage(null);
    setLogoPreviewUrl(null);
    setApplied(false);
    emitAssets(undefined, undefined);

    const validation = validateCustomizationAssetFile(file);
    if (!validation.ok) {
      activeUploadKindRef.current = null;
      setFailedAction(null);
      setUploadError(validation.error);
      reportUploadState("error");
      return;
    }

    setUploadError(null);
    setFailedAction(null);
    reportUploadState("uploading");

    try {
      const dataUrl = await readFileAsDataUrl(file);
      if (!mountedRef.current || epoch !== uploadEpochRef.current) return;

      const pureBase64 = stripDataUrlBase64(dataUrl);
      if (
        !pureBase64 ||
        estimateBase64ByteLength(pureBase64) > MAX_CUSTOMIZATION_ASSET_BYTES
      ) {
        activeUploadKindRef.current = null;
        setFailedAction(null);
        setUploadError(
          "حجم الصورة يتجاوز الحد الأقصى المسموح (2 ميجابايت). يرجى اختيار صورة أصغر.",
        );
        reportUploadState("error");
        return;
      }

      const loadedImg = await loadStudioImage(dataUrl);
      if (!mountedRef.current || epoch !== uploadEpochRef.current) return;

      const dimCheck = validateCustomizationImageDimensions(
        loadedImg.naturalWidth || loadedImg.width,
        loadedImg.naturalHeight || loadedImg.height,
      );
      if (!dimCheck.ok) {
        activeUploadKindRef.current = null;
        setFailedAction(null);
        setUploadError(dimCheck.error);
        reportUploadState("error");
        return;
      }

      setLogoImage(loadedImg);
      setLogoPreviewUrl(dataUrl);
      setApplied(false);

      const payload: PendingLogoPayload = {
        fileName: file.name,
        mimeType: validation.mimeType,
        dataBase64: pureBase64,
        dataUrl,
      };
      pendingLogoRef.current = payload;
      await uploadLogoPayload(payload, epoch);
    } catch (error) {
      if (turnstileSiteKey) {
        turnstileTokenRef.current = null;
        setTurnstileResetKey((k) => k + 1);
      }
      if (!mountedRef.current || epoch !== uploadEpochRef.current) return;
      activeUploadKindRef.current = null;
      setFailedAction(null);
      setUploadError(formatCustomizationUploadError(error));
      reportUploadState("error");
    }
  };

  const removeLogo = () => {
    uploadEpochRef.current += 1;
    activeUploadKindRef.current = null;
    hydratingLogoPromiseRef.current = null;
    pendingLogoRef.current = null;
    savedLogoFileNameRef.current = undefined;
    setSavedLogoStatus("idle");
    setLogoImage(null);
    setLogoPreviewUrl(null);
    setApplied(false);
    setUploadError(null);
    setFailedAction(null);
    emitAssets(undefined, undefined);
    reportUploadState("idle");
  };

  const buildUntaintedFallbackCanvas = useCallback(() => {
    const offscreen = document.createElement("canvas");
    paintStudioMockup(offscreen, undefined);
    return offscreen;
  }, [paintStudioMockup]);

  const downloadProof = async () => {
    if (activeUploadKindRef.current === "APPLY") return;
    const exportCanvas = await renderDedicatedExportCanvasAsync();
    if (!exportCanvas) return;
    const exported = exportStudioCanvasPayload(
      exportCanvas,
      buildUntaintedFallbackCanvas,
    );
    if (!exported.ok) return;
    const link = document.createElement("a");
    link.download = `proof-${productName.replace(/\s+/g, "_")}.png`;
    link.href = exported.dataUrl;
    link.click();
  };

  const handleApply = async () => {
    let resolvedLogoImage: HTMLImageElement | null = logoImage;
    if (hasSavedLogoKey && !resolvedLogoImage && hydratingLogoPromiseRef.current) {
      resolvedLogoImage = await hydratingLogoPromiseRef.current;
    }
    if (hasSavedLogoKey && !resolvedLogoImage) {
      setFailedAction(null);
      setUploadError(
        "لإعادة توليد المعاينة مع الشعار المحفوظ، يرجى إعادة اختيار ملف الشعار أولاً أو إزالته.",
      );
      reportUploadState("error");
      return;
    }
    const epoch = ++uploadEpochRef.current;
    activeUploadKindRef.current = "APPLY";
    setUploadError(null);
    setFailedAction(null);
    reportUploadState("uploading");
    try {
      const exportCanvas = await renderDedicatedExportCanvasAsync(
        resolvedLogoImage ?? undefined,
      );
      if (!mountedRef.current || epoch !== uploadEpochRef.current || !exportCanvas) return;

      const exported = exportStudioCanvasPayload(
        exportCanvas,
        buildUntaintedFallbackCanvas,
      );
      if (!exported.ok) {
        setFailedAction("PREVIEW");
        setUploadError(exported.error);
        reportUploadState("error");
        return;
      }

      const activeLogoPayload = pendingLogoRef.current;
      let currentLogoKey = activeLogoPayload
        ? activeLogoPayload.uploadedAssetKey
        : logoAssetKeyRef.current;
      if (activeLogoPayload && !currentLogoKey) {
        const logoTurnstileToken = await consumeTurnstileToken();
        const logoUploaded = await uploadAssetM.mutateAsync({
          kind: "LOGO",
          mimeType: activeLogoPayload.mimeType,
          dataBase64: activeLogoPayload.dataBase64,
          ...(logoTurnstileToken ? { turnstileToken: logoTurnstileToken } : {}),
        });
        if (!mountedRef.current || epoch !== uploadEpochRef.current) return;
        activeLogoPayload.uploadedAssetKey = logoUploaded.assetKey;
        currentLogoKey = logoUploaded.assetKey;
        rememberCustomizationLogoDataUrl(currentLogoKey, activeLogoPayload.dataUrl);
        setSavedLogoStatus("ready");
        emitAssets(currentLogoKey, undefined);
      }

      const previewTurnstileToken = await consumeTurnstileToken();
      const previewUploaded = await uploadAssetM.mutateAsync({
        kind: "PREVIEW",
        mimeType: exported.mimeType,
        dataBase64: exported.dataBase64,
        ...(previewTurnstileToken ? { turnstileToken: previewTurnstileToken } : {}),
      });
      if (!mountedRef.current || epoch !== uploadEpochRef.current) return;

      emitAssets(currentLogoKey, previewUploaded.assetKey);
      reportUploadState("uploaded");
      const fontLabel = ARABIC_FONTS.find((f) => f.id === selectedFont)?.name ?? selectedFont;
      const colorLabel = PRESET_COLORS.find((c) => c.hex === selectedColor)?.name ?? selectedColor;
      onApplyCustomization?.({
        customText,
        secondaryText,
        fontFamily: selectedFont,
        fontLabel,
        textColor: selectedColor,
        colorLabel,
        hasLogo: Boolean(currentLogoKey || logoImage),
        logoFileName:
          activeLogoPayload?.fileName ??
          (currentLogoKey ? savedLogoFileNameRef.current : undefined),
        previewDataUrl: exported.dataUrl,
        logoAssetKey: currentLogoKey,
        previewAssetKey: previewUploaded.assetKey,
      });
      setApplied(true);
    } catch (error) {
      if (turnstileSiteKey) {
        turnstileTokenRef.current = null;
        setTurnstileResetKey((k) => k + 1);
      }
      if (!mountedRef.current || epoch !== uploadEpochRef.current) return;
      const pendingLogoMissingKey = Boolean(
        pendingLogoRef.current && !pendingLogoRef.current.uploadedAssetKey,
      );
      setFailedAction(pendingLogoMissingKey ? "LOGO" : "PREVIEW");
      setUploadError(formatCustomizationUploadError(error));
      reportUploadState("error");
    } finally {
      if (epoch === uploadEpochRef.current) {
        activeUploadKindRef.current = null;
      }
    }
  };

  const retryUpload = async () => {
    if (failedAction === "LOGO" && pendingLogoRef.current) {
      await uploadLogoPayload(pendingLogoRef.current);
      return;
    }
    if (failedAction === "PREVIEW") {
      await handleApply();
    }
  };

  return (
    <div
      className={`rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900 ${className}`}
    >
      <div className="mb-4 flex flex-col gap-1 border-b border-slate-100 pb-3 sm:flex-row sm:items-center sm:justify-between dark:border-slate-800">
        <div className="flex items-center gap-2">
          <div className="flex size-7 items-center justify-center rounded-lg bg-amber-500/10 text-amber-600 dark:bg-amber-500/20 dark:text-amber-400">
            <SlidersHorizontal aria-hidden className="size-4" />
          </div>
          <div>
            <h4 className="text-xs font-black text-slate-900 dark:text-slate-100">
              استوديو المعاينة الحية للطباعة والتخصيص
            </h4>
            <p className="text-2xs font-bold text-slate-500 dark:text-slate-400">
              شاهد اسمك وشعارك فورياً واحفظ المعاينة والشعار مباشرة مع طلبك
            </p>
          </div>
        </div>

        <Badge variant="outline" className="self-start text-2xs font-black">
          حفظ مباشر مع الطلب
        </Badge>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="flex flex-col items-center justify-center lg:col-span-7">
          <div className="relative w-full overflow-hidden rounded-xl border border-slate-200 bg-slate-950 shadow-inner dark:border-slate-800">
            <canvas
              ref={canvasRef}
              className="mx-auto block h-auto max-h-[360px] w-full object-contain"
            />
          </div>

          <div className="mt-3 flex w-full items-center justify-between gap-2">
            <button
              type="button"
              disabled={uploadState === "uploading"}
              onClick={() => void downloadProof()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-black text-slate-700 hover:bg-slate-100 disabled:pointer-events-none disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <Download className="size-3.5" />
              <span>تنزيل بروفة التصميم (PNG)</span>
            </button>

            <button
              type="button"
              disabled={uploadState === "uploading"}
              onClick={redrawCanvas}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-100 disabled:pointer-events-none disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
              title="إعادة تحديث المعاينة"
              aria-label="إعادة تحديث المعاينة"
            >
              <RefreshCw aria-hidden className="size-3.5" />
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-3.5 text-right lg:col-span-5">
          <div>
            <Label
              htmlFor="custom-text-input"
              className="text-xs font-black text-slate-700 dark:text-slate-300"
            >
              نص التخصيص أو الاسم الرئيسي
            </Label>
            <Input
              id="custom-text-input"
              value={customText}
              onChange={(e) => {
                setCustomText(e.target.value);
                invalidatePreviewIfStale();
              }}
              placeholder="مثال: د. أحمد الهاشمي أو مكتبة ومطبعة العربية"
              maxLength={60}
              className="mt-1 text-xs font-bold"
            />
          </div>

          <div>
            <Label
              htmlFor="secondary-text-input"
              className="text-xs font-bold text-slate-600 dark:text-slate-400"
            >
              السطر الثانوي أو الصفة (اختياري)
            </Label>
            <Input
              id="secondary-text-input"
              value={secondaryText}
              onChange={(e) => {
                setSecondaryText(e.target.value);
                invalidatePreviewIfStale();
              }}
              placeholder="مثال: المدير التنفيذي / بغداد"
              maxLength={60}
              className="mt-1 text-xs"
            />
          </div>

          <div>
            <Label className="text-xs font-bold text-slate-700 dark:text-slate-300">
              نوع الخط العربي
            </Label>
            <div className="mt-1.5 grid grid-cols-2 gap-1.5">
              {ARABIC_FONTS.map((font) => (
                <button
                  key={font.id}
                  type="button"
                  onClick={() => {
                    setSelectedFont(font.id);
                    invalidatePreviewIfStale();
                  }}
                  className={`rounded-lg border px-2 py-1.5 text-right text-2xs font-black transition ${
                    selectedFont === font.id
                      ? "border-[#0A6B53] bg-[#0A6B53]/10 text-[#0A6B53] dark:border-[#34D399] dark:bg-[#118264]/20 dark:text-[#6EE7B7]"
                      : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                  }`}
                >
                  {font.name}
                </button>
              ))}
            </div>
          </div>

          <div>
            <Label className="text-xs font-bold text-slate-700 dark:text-slate-300">
              لون الطباعة / النقش
            </Label>
            <div className="mt-1.5 flex items-center gap-2">
              {PRESET_COLORS.map((color) => (
                <button
                  key={color.id}
                  type="button"
                  onClick={() => {
                    setSelectedColor(color.hex);
                    invalidatePreviewIfStale();
                  }}
                  title={color.name}
                  aria-label={color.name}
                  className={`size-7 rounded-full border-2 transition ${
                    selectedColor === color.hex
                      ? "scale-110 ring-2 ring-[#0A6B53] dark:ring-[#34D399] ring-offset-2"
                      : "hover:scale-105"
                  } ${color.id === "white" ? "border-slate-300" : "border-transparent"}`}
                  style={{ backgroundColor: color.hex }}
                />
              ))}
            </div>
          </div>

          <div>
            <Label className="text-xs font-bold text-slate-700 dark:text-slate-300">
              رفع شعار الشركة (PNG / JPEG / WebP حتى 2 ميجابايت)
            </Label>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-100 focus-within:ring-2 focus-within:ring-[var(--store-brand)] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
                <ImageIcon className="size-3.5" />
                <span>اختر ملف الشعار</span>
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={handleLogoUpload}
                  disabled={uploadState === "uploading"}
                  className="sr-only"
                />
              </label>

              {hasSavedLogoKey && savedLogoStatus === "loading" && (
                <span className="text-2xs font-bold text-[var(--sem-info)]">
                  جارٍ تحميل الشعار المحفوظ...
                </span>
              )}

              {hasSavedLogoKey &&
                savedLogoStatus !== "loading" &&
                (logoImage != null || applied) && (
                  <span className="text-2xs font-bold text-[var(--sem-pos)]">
                    شعار محفوظ مع الطلب
                  </span>
                )}

              {hasSavedLogoKey &&
                savedLogoStatus === "missing" &&
                !logoImage &&
                !applied && (
                  <span className="text-2xs font-bold text-[var(--sem-warn)]">
                    أعد اختيار ملف الشعار لتضمينه في المعاينة المحدّثة أو أزله
                  </span>
                )}

              {(hasSavedLogoKey ||
                logoPreviewUrl ||
                uploadState === "error" ||
                (uploadState === "uploading" &&
                  activeUploadKindRef.current === "LOGO")) && (
                <button
                  type="button"
                  onClick={removeLogo}
                  disabled={
                    uploadState === "uploading" &&
                    activeUploadKindRef.current === "APPLY"
                  }
                  className="rounded-lg text-xs font-bold text-[var(--sem-neg)] hover:underline disabled:opacity-50"
                >
                  إزالة الشعار
                </button>
              )}
            </div>
          </div>

          <div className="mt-2 space-y-2.5 border-t border-slate-100 pt-3 dark:border-slate-800">
            {uploadState === "uploading" && (
              <div
                role="status"
                className="flex items-center gap-2 rounded-xl border border-[var(--sem-info)]/30 bg-[var(--sem-info-bg)] px-3 py-2 text-xs font-bold text-[var(--sem-info)]"
              >
                <Loader2 className="size-3.5 shrink-0 animate-spin" />
                <span>جارٍ رفع وحفظ مرفقات التخصيص بأمان...</span>
              </div>
            )}

            {uploadState === "uploaded" && (
              <div
                role="status"
                className="flex items-center gap-2 rounded-xl border border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)] px-3 py-2 text-xs font-bold text-[var(--sem-pos)]"
              >
                <CheckCircle2 className="size-3.5 shrink-0" />
                <span>تم رفع وحفظ مرفقات التخصيص لربطها بالطلب</span>
              </div>
            )}

            {uploadState === "error" && uploadError && (
              <div
                role="alert"
                className="space-y-2 rounded-xl border border-[var(--sem-neg)]/30 bg-[var(--sem-neg-bg)] px-3 py-2.5 text-xs font-bold text-[var(--sem-neg)]"
              >
                <div className="flex items-start gap-2">
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                  <div className="space-y-0.5">
                    <div>{uploadError}</div>
                    <div className="text-2xs font-semibold opacity-90">
                      المرفقات التي تعذّر رفعها لا ترسل مع الطلب حتى تعيد المحاولة أو تزيل الشعار.
                    </div>
                  </div>
                </div>
                {failedAction && (
                  <button
                    type="button"
                    onClick={retryUpload}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--sem-neg)]/40 bg-white px-2.5 py-1 text-xs font-black text-[var(--sem-neg)] hover:bg-slate-50 dark:bg-slate-900 dark:hover:bg-slate-800"
                  >
                    <RotateCcw className="size-3" />
                    <span>إعادة المحاولة</span>
                  </button>
                )}
              </div>
            )}

            {uploadState === "idle" && (
              <p className="text-2xs font-bold text-slate-500 dark:text-slate-400">
                اضغط «اعتماد التخصيص والمعاينة» لحفظ صورة المعاينة والشعار مباشرة مع طلبك.
              </p>
            )}

            {turnstileSiteKey && (
              <div className="pt-1">
                <TurnstileWidget
                  siteKey={turnstileSiteKey}
                  resetKey={turnstileResetKey}
                  onTokenChange={handleTurnstileTokenChange}
                />
              </div>
            )}

            <Button
              type="button"
              onClick={handleApply}
              disabled={
                uploadState === "uploading" ||
                savedLogoStatus === "loading" ||
                (hasSavedLogoKey && !logoImage)
              }
              className="w-full gap-2 bg-[#0A6B53] text-xs font-black text-white hover:bg-[#085743] dark:bg-[#118264] dark:hover:bg-[#159A77]"
            >
              {uploadState === "uploading" ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>جارٍ الحفظ والرفع...</span>
                </>
              ) : applied ? (
                <>
                  <CheckCircle2 className="size-4" />
                  <span>تم اعتماد وحفظ التخصيص في الطلب</span>
                </>
              ) : (
                <>
                  <Eye className="size-4" />
                  <span>اعتماد التخصيص والمعاينة</span>
                </>
              )}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
