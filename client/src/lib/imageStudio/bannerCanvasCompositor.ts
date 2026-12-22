/**
 * bannerCanvasCompositor — محرك الإخراج الإعلاني متعدّد الطبقات بأسلوب الوكالات العالمية وApple.
 *
 * المزايا الجوهرية وحراسة الأمانة:
 * 1. حراسة بكسلات المنتج وكتابته 100% (Pixel-True Product Cutout Layering):
 *    في وضعَي الاستوديو الفوري (LOCAL_STUDIO) والمشهد الهجين السينمائي (HYBRID_STAGE)، تُرسم بكسلات
 *    صور المنتجات الأصلية المعتمدة كما هي دون أي إعادة رسم توليدي قد يحرّف شكل المنتج أو كتابة الغلاف.
 * 2. دمج وتكتيل حتى 5 منتجات متداخلة ثلاثية الأبعاد (Hero Ensemble / Podium / Cascade / Grid)
 *    مع تفريغ الحواف الخارجية البيضاء وظلال عمق متبادلة وهالة فصل حواف.
 * 3. ضبط الإضاءة والتدرج اللوني (Softbox · Spotlight · Golden Sunbeam · Rim Glow) وتلاشي لوني
 *    ناعم (Smooth S-Curve Color-Graded Scrim) يمنع الضباب الأبيض القاسي الذي يبهت البنر.
 * 4. فعاليات تصميمية تسويقية قابلة للتفعيل (منصة عرض 3D، أشعة وبوكيه، ختم السعر/العرض الدائري، وبطاقة نص زجاجية).
 */

import {
  AL_ARABIYA_BANNER_CONTACT_LINE,
  BANNER_PLACEMENT_SPECS,
  BANNER_STUDIO_PRESETS,
  sanitizeBannerCopyText,
  type BannerCompositionStyle,
  type BannerCopyVariant,
  type BannerCreativeEffect,
  type BannerLightingMode,
  type BannerStudioPalette,
  type BannerStudioPresetId,
  type StudioBannerPlacement,
} from "@shared/imageStudio/bannerStudioContract";
import {
  draw3DPodiumStage,
  drawLightingAndAtmosphere,
  drawMergedProductEnsemble,
  drawPromoSealBadge,
  extractCutoutProductSprite,
  type CutoutProductSprite,
} from "./bannerStageEffects";

export type StudioVisualRenderMode = "LOCAL_STUDIO" | "HYBRID_STAGE" | "AI_FULL_SCENE";

export interface ComposeBannerInput {
  presetId: BannerStudioPresetId;
  placement: StudioBannerPlacement;
  sceneDataUrl?: string | null;
  visualMode?: StudioVisualRenderMode;
  productImageUrls?: string[];
  lightingMode?: BannerLightingMode;
  compositionStyle?: BannerCompositionStyle;
  productScale?: number;
  effects?: BannerCreativeEffect[];
  showContactStrip?: boolean;
  showBrandLogo?: boolean;
  logoImageUrl?: string | null;
  copy: BannerCopyVariant;
}

export interface BannerQualityCheck {
  contrastRatio: number;
  passesContrast: boolean;
  pixelFidelityGuaranteed: boolean;
  mergedProductCount: number;
  copyTruncated: boolean;
  desktopBytes: number;
  mobileBytes: number;
  desktopDimensions: { width: number; height: number };
  mobileDimensions: { width: number; height: number };
}

export interface ComposedBannerPair {
  desktopDataUrl: string;
  mobileDataUrl: string;
  quality: BannerQualityCheck;
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").trim();
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean;
  const num = Number.parseInt(full, 16);
  if (!Number.isFinite(num)) return [29, 29, 31];
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const chan = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
}

/** يحسب نسبة التباين القياسية WCAG 2.1 بين لون النص ولون الخلفية الفعلي. */
export function computeHexContrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(parseHexRgb(hexA));
  const l2 = relativeLuminance(parseHexRgb(hexB));
  const bright = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return Math.round(((bright + 0.05) / (dark + 0.05)) * 100) / 100;
}

function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return 0;
  return Math.floor(((dataUrl.length - comma - 1) * 3) / 4);
}

async function waitForFontsBounded(fontFamily?: string): Promise<void> {
  if (typeof document === "undefined" || !document.fonts?.ready) return;
  const tasks: Promise<unknown>[] = [document.fonts.ready.catch(() => undefined)];
  if (fontFamily && typeof document.fonts.load === "function") {
    // نمرّر عيّنة عربية ولاتينية معاً لتحميل نطاقَي unicode-range قبل الرسم على الـ Canvas من أول مرة
    const sampleText = "المكتبة العربية 0123";
    tasks.push(
      document.fonts.load(`400 32px "${fontFamily}"`, sampleText).catch(() => undefined),
      document.fonts.load(`700 48px "${fontFamily}"`, sampleText).catch(() => undefined),
    );
  }
  await Promise.race([
    Promise.all(tasks),
    new Promise<void>((resolve) => window.setTimeout(resolve, 1500)),
  ]);
}

const MAX_HTML_IMG_CACHE = 48;
const htmlImgCache = new Map<string, HTMLImageElement>();

function loadHtmlImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    if (!src || typeof Image === "undefined") {
      resolve(null);
      return;
    }
    if (!src.startsWith("data:")) {
      const cached = htmlImgCache.get(src);
      if (cached && cached.complete && cached.naturalWidth > 0) {
        resolve(cached);
        return;
      }
    }
    const img = new Image();
    const isExternalHttp =
      /^https?:\/\//i.test(src) &&
      (typeof window === "undefined" ||
        !window.location?.origin ||
        window.location.origin === "null" ||
        !src.startsWith(window.location.origin));
    if (isExternalHttp) {
      img.crossOrigin = "anonymous";
    }
    const timer = window.setTimeout(() => resolve(null), 6000);
    img.onload = () => {
      window.clearTimeout(timer);
      if (!src.startsWith("data:")) {
        if (htmlImgCache.size >= MAX_HTML_IMG_CACHE) {
          const oldest = htmlImgCache.keys().next().value;
          if (oldest) htmlImgCache.delete(oldest);
        }
        htmlImgCache.set(src, img);
      }
      resolve(img);
    };
    img.onerror = () => {
      window.clearTimeout(timer);
      resolve(null);
    };
    img.src = src;
  });
}

interface VisibleAlphaBounds {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

const alphaBoundsCache = new WeakMap<HTMLImageElement, VisibleAlphaBounds>();

/** يحسب الحدود المرئية الفعالة للشعار (Bounding Box) لتوسيطه بصرياً دون انزياح الهوامش الشفافة (style-rules.md / pitfalls.md). */
function getVisibleLogoBounds(img: HTMLImageElement): VisibleAlphaBounds {
  const cached = alphaBoundsCache.get(img);
  if (cached) return cached;
  const nw = img.naturalWidth || 1;
  const nh = img.naturalHeight || 1;
  const fallback = { sx: 0, sy: 0, sw: nw, sh: nh };
  if (typeof document === "undefined") return fallback;
  try {
    const c = document.createElement("canvas");
    c.width = nw;
    c.height = nh;
    const octx = c.getContext("2d", { willReadFrequently: true });
    if (!octx) return fallback;
    octx.drawImage(img, 0, 0);
    const { data } = octx.getImageData(0, 0, nw, nh);
    let minX = nw;
    let minY = nh;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < nh; y += 1) {
      for (let x = 0; x < nw; x += 1) {
        if (data[(y * nw + x) * 4 + 3]! > 16) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    const res =
      maxX >= minX && maxY >= minY
        ? { sx: minX, sy: minY, sw: Math.max(1, maxX - minX + 1), sh: Math.max(1, maxY - minY + 1) }
        : fallback;
    alphaBoundsCache.set(img, res);
    return res;
  } catch {
    return fallback;
  }
}

/** يرسم فاصل الورق الممزق العمودي بين منطقة الكولاج ومنطقة النص التحريري (صفر تدرجات لونية). */
function drawTornPaperVerticalEdge(
  ctx: CanvasRenderingContext2D,
  splitX: number,
  height: number,
  leftPaperHex: string,
  hardOffset: number,
) {
  const step = Math.max(10, Math.round(height / 36));
  const jag = Math.max(5, Math.round(height * 0.011));
  const pts: Array<[number, number]> = [[splitX, 0]];
  let seed = 41729;
  for (let y = step; y < height; y += step) {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    const dx = ((seed % 100) / 100 - 0.5) * 2 * jag;
    pts.push([splitX + dx, y]);
  }
  pts.push([splitX, height]);

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(0, 0);
  for (const [px, py] of pts) ctx.lineTo(px + Math.max(2, Math.round(hardOffset * 0.75)), py);
  ctx.lineTo(0, height);
  ctx.closePath();
  ctx.fillStyle = "#121212";
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(0, 0);
  for (const [px, py] of pts) ctx.lineTo(px, py);
  ctx.lineTo(0, height);
  ctx.closePath();
  ctx.fillStyle = leftPaperHex;
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(pts[0]![0], pts[0]![1]);
  for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i]![0], pts[i]![1]);
  ctx.lineWidth = Math.max(2, Math.round(height * 0.0038));
  ctx.strokeStyle = "#121212";
  ctx.stroke();
  ctx.restore();
}

/** يرسم قصاصات المنتجات الأصلية داخل إطار الكولاج الورقي بحد حبري رفيع وظل صلب بلا أي انعكاس زجاجي أو خروج عن الإطار. */
function drawFlatCollageProductCutouts(opts: {
  ctx: CanvasRenderingContext2D;
  sprites: CutoutProductSprite[];
  frameX: number;
  frameY: number;
  frameW: number;
  frameH: number;
  productScale: number;
  hardOffset: number;
  useCollageBw: boolean;
  reserveTopRightSeal: boolean;
}) {
  const {
    ctx,
    sprites,
    frameX,
    frameY,
    frameW,
    frameH,
    productScale,
    hardOffset,
    useCollageBw,
    reserveTopRightSeal,
  } = opts;
  const count = Math.min(sprites.length, 5);
  if (count === 0) return;

  const safeTop = frameY + Math.round(frameH * 0.095);
  const safeH = Math.round(frameH * 0.825);
  const safeBottom = safeTop + safeH;
  const usableW = Math.round(frameW * (reserveTopRightSeal ? 0.80 : 0.88));
  const usableX0 = frameX + Math.round(frameW * 0.06);
  const scaleClamp = Math.max(0.88, Math.min(1.12, productScale));
  const cutShadow = Math.max(3, Math.round(hardOffset * 0.75));

  interface CollageSlot {
    sprite: CutoutProductSprite;
    cx: number;
    bottomY: number;
    maxW: number;
    maxH: number;
    tiltRad: number;
    z: number;
  }

  const layouts: Record<number, Array<{ xFrac: number; hFrac: number; wFrac: number; tilt: number; z: number }>> = {
    1: [{ xFrac: 0.50, hFrac: 0.94, wFrac: 0.74, tilt: -0.02, z: 10 }],
    2: [
      { xFrac: 0.34, hFrac: 0.84, wFrac: 0.50, tilt: -0.055, z: 4 },
      { xFrac: 0.64, hFrac: 0.91, wFrac: 0.54, tilt: 0.015, z: 10 },
    ],
    3: [
      { xFrac: 0.24, hFrac: 0.78, wFrac: 0.42, tilt: -0.065, z: 3 },
      { xFrac: 0.76, hFrac: 0.78, wFrac: 0.42, tilt: 0.055, z: 4 },
      { xFrac: 0.50, hFrac: 0.90, wFrac: 0.48, tilt: 0, z: 10 },
    ],
    4: [
      { xFrac: 0.20, hFrac: 0.72, wFrac: 0.36, tilt: -0.07, z: 2 },
      { xFrac: 0.80, hFrac: 0.72, wFrac: 0.36, tilt: 0.06, z: 3 },
      { xFrac: 0.38, hFrac: 0.83, wFrac: 0.42, tilt: -0.025, z: 6 },
      { xFrac: 0.62, hFrac: 0.89, wFrac: 0.45, tilt: 0.015, z: 10 },
    ],
    5: [
      { xFrac: 0.17, hFrac: 0.68, wFrac: 0.32, tilt: -0.075, z: 1 },
      { xFrac: 0.83, hFrac: 0.68, wFrac: 0.32, tilt: 0.07, z: 2 },
      { xFrac: 0.33, hFrac: 0.78, wFrac: 0.36, tilt: -0.035, z: 5 },
      { xFrac: 0.68, hFrac: 0.78, wFrac: 0.36, tilt: 0.035, z: 6 },
      { xFrac: 0.50, hFrac: 0.88, wFrac: 0.42, tilt: 0, z: 10 },
    ],
  };

  const chosen = layouts[count] ?? layouts[1]!;
  // المنتج الأول (index 0) هو البطل في المقدمة دائماً
  const orderedSprites =
    count === 1
      ? [sprites[0]!]
      : [...sprites.slice(1, count), sprites[0]!];

  const slots: CollageSlot[] = chosen
    .map((slot, idx) => ({
      sprite: orderedSprites[idx]!,
      cx: usableX0 + Math.round(usableW * slot.xFrac),
      bottomY: safeBottom - Math.round((1 - slot.hFrac) * safeH * 0.18),
      maxW: Math.round(usableW * slot.wFrac * scaleClamp),
      maxH: Math.round(safeH * slot.hFrac * scaleClamp),
      tiltRad: slot.tilt,
      z: slot.z,
    }))
    .sort((a, b) => a.z - b.z);

  ctx.save();
  ctx.beginPath();
  ctx.rect(frameX + 2, frameY + 2, frameW - 4, frameH - 4);
  ctx.clip();

  for (const s of slots) {
    const fit = Math.min(s.maxW / Math.max(1, s.sprite.sw), s.maxH / Math.max(1, s.sprite.sh));
    const dw = Math.max(16, Math.round(s.sprite.sw * fit));
    const dh = Math.max(16, Math.round(s.sprite.sh * fit));
    const centerY = s.bottomY - dh / 2;

    ctx.save();
    ctx.translate(s.cx, centerY);
    if (s.tiltRad) ctx.rotate(s.tiltRad);
    ctx.filter = `${useCollageBw ? "grayscale(100%) contrast(118%) " : ""}drop-shadow(1px 0 0 #121212) drop-shadow(-1px 0 0 #121212) drop-shadow(0 1px 0 #121212) drop-shadow(0 -1px 0 #121212) drop-shadow(${cutShadow}px ${cutShadow}px 0px #121212)`;
    ctx.drawImage(
      s.sprite.source,
      s.sprite.sx,
      s.sprite.sy,
      s.sprite.sw,
      s.sprite.sh,
      Math.round(-dw / 2),
      Math.round(-dh / 2),
      dw,
      dh,
    );
    ctx.restore();
  }

  ctx.restore();
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function wrapRtlLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = words[0]!;
  for (let i = 1; i < words.length; i += 1) {
    const candidate = `${current} ${words[i]}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = words[i]!;
      if (lines.length === maxLines - 1) {
        for (let j = i + 1; j < words.length; j += 1) {
          const nextTry = `${current} ${words[j]}`;
          if (ctx.measureText(nextTry).width <= maxWidth) current = nextTry;
          else break;
        }
        break;
      }
    }
  }
  if (lines.length < maxLines && current) lines.push(current);
  return lines.slice(0, maxLines);
}

function drawCoverImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  width: number,
  height: number,
) {
  const scale = Math.max(width / img.naturalWidth, height / img.naturalHeight);
  const drawW = img.naturalWidth * scale;
  const drawH = img.naturalHeight * scale;
  const offsetX = (width - drawW) * 0.3;
  const offsetY = (height - drawH) * 0.5;
  ctx.drawImage(img, offsetX, offsetY, drawW, drawH);
}

let cachedGrainCanvas: HTMLCanvasElement | null = null;
function getStudioFilmGrainPattern(ctx: CanvasRenderingContext2D): CanvasPattern | null {
  if (typeof document === "undefined") return null;
  if (!cachedGrainCanvas) {
    const tile = document.createElement("canvas");
    tile.width = 72;
    tile.height = 72;
    const tctx = tile.getContext("2d");
    if (tctx) {
      const imgData = tctx.createImageData(72, 72);
      let seed = 918273;
      for (let i = 0; i < imgData.data.length; i += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const v = (seed >>> 24) & 255;
        imgData.data[i] = v;
        imgData.data[i + 1] = v;
        imgData.data[i + 2] = v;
        imgData.data[i + 3] = 5;
      }
      tctx.putImageData(imgData, 0, 0);
    }
    cachedGrainCanvas = tile;
  }
  return ctx.createPattern(cachedGrainCanvas, "repeat");
}

function drawAgencyStudioStage(opts: {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  isMobile: boolean;
  palette: BannerStudioPalette;
  isDarkTheme: boolean;
  lightingMode: BannerLightingMode;
  compositionStyle: BannerCompositionStyle;
  productScale: number;
  effects: Set<BannerCreativeEffect>;
  productSprites: CutoutProductSprite[];
}) {
  const {
    ctx,
    width,
    height,
    isMobile,
    palette,
    isDarkTheme,
    lightingMode,
    compositionStyle,
    productScale,
    effects,
    productSprites,
  } = opts;

  // 1. سيكلوراما استوديو ثلاثية الأبعاد (3-Zone Commercial Camera Cyclorama + Perspective Horizon Plane)
  const horizonY = Math.round(height * 0.785);
  const wallGrad = ctx.createLinearGradient(width, 0, 0, horizonY);
  wallGrad.addColorStop(0, palette.bgStart);
  wallGrad.addColorStop(0.55, palette.bgMid);
  wallGrad.addColorStop(1, palette.bgEnd);
  ctx.fillStyle = wallGrad;
  ctx.fillRect(0, 0, width, horizonY);

  // 2. سطح أرضية الاستوديو المصقول الممتد نحو عدسة الكاميرا (Polished Perspective Studio Floor)
  const floorGrad = ctx.createLinearGradient(0, horizonY, 0, height);
  floorGrad.addColorStop(0, palette.bgEnd);
  floorGrad.addColorStop(0.32, palette.bgMid);
  floorGrad.addColorStop(1, palette.bgStart);
  ctx.fillStyle = floorGrad;
  ctx.fillRect(0, horizonY, width, height - horizonY);

  // إضاءة بؤرية خلفية للكاميرا (Camera Key Backlight) تفصل المجسّمات عن جدار السيكلوراما بعمق سينمائي
  const keySpot = ctx.createRadialGradient(
    width * 0.268,
    height * 0.46,
    height * 0.04,
    width * 0.268,
    height * 0.48,
    width * 0.30,
  );
  keySpot.addColorStop(0, isDarkTheme ? "rgba(255,255,255,0.10)" : "rgba(255,255,255,0.75)");
  keySpot.addColorStop(0.6, isDarkTheme ? "rgba(255,255,255,0.03)" : "rgba(255,255,255,0.22)");
  keySpot.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = keySpot;
  ctx.fillRect(0, 0, width * 0.62, height);

  const horizonLine = ctx.createLinearGradient(0, horizonY, width * 0.64, horizonY);
  horizonLine.addColorStop(0, isDarkTheme ? "rgba(255,255,255,0.13)" : "rgba(15,23,42,0.07)");
  horizonLine.addColorStop(0.68, isDarkTheme ? "rgba(255,255,255,0.04)" : "rgba(15,23,42,0.025)");
  horizonLine.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = horizonLine;
  ctx.fillRect(0, horizonY, width * 0.64, 1.2);

  // 3. الإضاءة السينمائية المختارة + الهالة المستخلصة من لون المنتج
  const dominantVibrant = productSprites.find((s) => s.vibrantRgb)?.vibrantRgb ?? null;
  drawLightingAndAtmosphere({
    ctx,
    width,
    height,
    palette,
    isDarkTheme,
    lightingMode,
    withLightRays: effects.has("LIGHT_RAYS"),
    heroCenterX: width * 0.268,
    heroCenterY: height * 0.48,
    vibrantRgb: dominantVibrant,
  });

  // 4. منصة العرض المعمارية الموحّدة (عند تفعيل خيار المنصة الموحّدة خارج وضع المنصات الفردية المتدرجة)
  const showPodium =
    effects.has("PODIUM_3D") &&
    compositionStyle !== "PODIUM_SHOWCASE" &&
    compositionStyle !== "CLEAN_GRID" &&
    productSprites.length > 0;

  const podiumRadiusFrac =
    productSprites.length >= 4
      ? 0.242
      : productSprites.length === 3
        ? 0.22
        : productSprites.length === 2
          ? 0.195
          : 0.16;

  if (showPodium) {
    draw3DPodiumStage({
      ctx,
      centerX: width * 0.27,
      topY: height * 0.79,
      radiusX: width * podiumRadiusFrac,
      radiusY: height * 0.048,
      podiumHeight: height * 0.105,
      palette,
      isDarkTheme,
    });
  }

  // 5. دمج المنتجات الأصلية (1 إلى 5 منتجات) مع الحفاظ التام 100% على ملامحها وكتابتها
  drawMergedProductEnsemble({
    ctx,
    sprites: productSprites,
    width,
    height,
    isMobile,
    isDarkTheme,
    compositionStyle,
    productScaleBoost: productScale,
    hasPodium: showPodium,
  });
}

function renderSingleBannerCanvas(opts: {
  width: number;
  height: number;
  isMobile: boolean;
  palette: BannerStudioPalette;
  isDarkTheme: boolean;
  isFlatCollage: boolean;
  fontFamily?: string;
  showContactStrip: boolean;
  showBrandLogo: boolean;
  logoImg: HTMLImageElement | null;
  visualMode: StudioVisualRenderMode;
  sceneImg: HTMLImageElement | null;
  lightingMode: BannerLightingMode;
  compositionStyle: BannerCompositionStyle;
  productScale: number;
  effects: Set<BannerCreativeEffect>;
  productSprites: CutoutProductSprite[];
  copy: BannerCopyVariant;
}): { dataUrl: string; copyTruncated: boolean } {
  const canvas = document.createElement("canvas");
  canvas.width = opts.width;
  canvas.height = opts.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return { dataUrl: "", copyTruncated: false };

  const {
    width,
    height,
    isMobile,
    palette,
    isDarkTheme,
    isFlatCollage,
    fontFamily,
    showContactStrip,
    showBrandLogo,
    logoImg,
    visualMode,
    sceneImg,
    lightingMode,
    compositionStyle,
    productScale,
    effects,
    productSprites,
    copy,
  } = opts;
  const fontStack = fontFamily && fontFamily !== "Cairo" ? `"${fontFamily}", Cairo, system-ui, sans-serif` : "Cairo, system-ui, sans-serif";
  const weightBold = fontFamily === "IBM Plex Sans Arabic" ? 700 : 800;
  const weightRegular = fontFamily === "IBM Plex Sans Arabic" ? 400 : 500;
  // مضاعفة إزاحة الظل الصلب (4px 4px 0px #121212) بمعامل دقة الرسم (pitfalls.md)
  const hardOffset = Math.max(3, Math.round(4 * (height / 500)));
  const contactStripH = showContactStrip ? Math.round(height * (isMobile ? 0.078 : 0.072)) : 0;
  const contentAreaH = height - contactStripH;

  if (isFlatCollage) {
    // كولاج ورقي تحريري: خلفية ورقية دافئة (#F6F4EE) + فاصل ورق ممزق (#F7F5F0) + إطار منتج بشريط لاصق بلا أي تدرج
    ctx.fillStyle = palette.bgStart;
    ctx.fillRect(0, 0, width, height);
    drawTornPaperVerticalEdge(ctx, Math.round(width * (isMobile ? 0.448 : 0.462)), contentAreaH, palette.bgMid, hardOffset);
    const grain = getStudioFilmGrainPattern(ctx);
    if (grain) {
      ctx.save();
      ctx.globalAlpha = 2.6;
      ctx.fillStyle = grain;
      ctx.fillRect(0, 0, width, height);
      ctx.restore();
    }

    const frameX = Math.round(width * (isMobile ? 0.036 : 0.042));
    const frameY = Math.round(contentAreaH * 0.115);
    const frameW = Math.round(width * (isMobile ? 0.375 : 0.388));
    const frameH = Math.round(contentAreaH * 0.77);
    const borderPx = Math.max(3, Math.round(height * 0.0052));
    const useCollageBw = effects.has("COLLAGE_BW");

    ctx.save();
    ctx.fillStyle = "#121212";
    ctx.fillRect(frameX + hardOffset, frameY + hardOffset, frameW, frameH);
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(frameX, frameY, frameW, frameH);

    // إذا وُلّد مشهد AI (HYBRID_STAGE أو AI_FULL_SCENE)، نعرضه مقصوصاً داخل إطار الكولاج الورقي بلا تدرج
    if (sceneImg && (visualMode === "HYBRID_STAGE" || visualMode === "AI_FULL_SCENE")) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(frameX, frameY, frameW, frameH);
      ctx.clip();
      if (useCollageBw) ctx.filter = "grayscale(100%) contrast(118%)";
      const sScale = Math.max(frameW / sceneImg.naturalWidth, frameH / sceneImg.naturalHeight);
      const sw = sceneImg.naturalWidth * sScale;
      const sh = sceneImg.naturalHeight * sScale;
      ctx.drawImage(sceneImg, frameX + (frameW - sw) * 0.25, frameY + (frameH - sh) * 0.5, sw, sh);
      ctx.restore();
    }

    ctx.lineWidth = borderPx;
    ctx.strokeStyle = "#121212";
    ctx.strokeRect(frameX, frameY, frameW, frameH);

    // شريط لاصق ورقي مسطّح أعلى إطار المنتج (Masking Tape Accent — صفر تدرجات)
    const tapeW = Math.round(frameW * 0.34);
    const tapeH = Math.round(height * 0.038);
    ctx.save();
    ctx.translate(frameX + frameW / 2, frameY);
    ctx.rotate(-0.055);
    ctx.fillStyle = "#EFE8D5";
    ctx.fillRect(-tapeW / 2, -tapeH / 2, tapeW, tapeH);
    ctx.lineWidth = Math.max(2, Math.round(height * 0.0035));
    ctx.strokeStyle = "#121212";
    ctx.strokeRect(-tapeW / 2, -tapeH / 2, tapeW, tapeH);
    ctx.restore();
    ctx.restore();

    if (productSprites.length > 0 && visualMode !== "AI_FULL_SCENE") {
      drawFlatCollageProductCutouts({
        ctx,
        sprites: productSprites,
        frameX,
        frameY,
        frameW,
        frameH,
        productScale,
        hardOffset,
        useCollageBw,
        reserveTopRightSeal: effects.has("PROMO_SEAL") && Boolean(copy.priceBadge),
      });
    }

    ctx.save();
    ctx.strokeStyle = "#121212";
    ctx.lineWidth = Math.max(4, Math.round(height * 0.01));
    ctx.strokeRect(ctx.lineWidth / 2, ctx.lineWidth / 2, width - ctx.lineWidth, height - ctx.lineWidth);
    ctx.restore();
  } else if (sceneImg && (visualMode === "HYBRID_STAGE" || visualMode === "AI_FULL_SCENE")) {
    // 1. رسم خلفية المشهد الفوتوغرافي بدون تغبيش أو بهتان أبيض على منطقة المنتجات اليسرى
    drawCoverImage(ctx, sceneImg, width, height);

    // 2. تلاشي لوني متدرج ناعم (Smooth S-Curve Color-Graded Scrim) في النصف الأيمن فقط لقراءة النص
    const scrim = ctx.createLinearGradient(width, 0, width * 0.42, 0);
    scrim.addColorStop(0, palette.scrimStartRgba);
    scrim.addColorStop(0.52, palette.scrimMidRgba);
    scrim.addColorStop(0.84, isDarkTheme ? "rgba(15, 23, 42, 0.24)" : "rgba(255, 255, 255, 0.22)");
    scrim.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = scrim;
    ctx.fillRect(0, 0, width, height);

    // 3. ربط ضوئي متجانس فوق المشهد (Light-Wrap & Rays)
    const dominantVibrant = productSprites.find((s) => s.vibrantRgb)?.vibrantRgb ?? null;
    drawLightingAndAtmosphere({
      ctx,
      width,
      height,
      palette,
      isDarkTheme,
      lightingMode,
      withLightRays: effects.has("LIGHT_RAYS"),
      heroCenterX: width * 0.235,
      heroCenterY: height * 0.49,
      vibrantRgb: dominantVibrant,
    });

    // 4. في الوضع الهجين (HYBRID_STAGE — الافتراضي لحارس الأمانة): نركّب بكسلات المنتجات الأصلية 100% فوق المشهد
    if (visualMode === "HYBRID_STAGE" && productSprites.length > 0) {
      const showPodium =
        effects.has("PODIUM_3D") && compositionStyle !== "CLEAN_GRID";
      const hybridRadiusFrac =
        productSprites.length >= 4
          ? 0.242
          : productSprites.length === 3
            ? 0.22
            : productSprites.length === 2
              ? 0.195
              : 0.16;
      if (showPodium) {
        draw3DPodiumStage({
          ctx,
          centerX: width * 0.27,
          topY: height * 0.79,
          radiusX: width * hybridRadiusFrac,
          radiusY: height * 0.048,
          podiumHeight: height * 0.105,
          palette,
          isDarkTheme,
        });
      }
      drawMergedProductEnsemble({
        ctx,
        sprites: productSprites,
        width,
        height,
        isMobile,
        isDarkTheme,
        compositionStyle,
        productScaleBoost: productScale,
        hasPodium: showPodium,
      });
    }
  } else {
    drawAgencyStudioStage({
      ctx,
      width,
      height,
      isMobile,
      palette,
      isDarkTheme,
      lightingMode,
      compositionStyle,
      productScale,
      effects,
      productSprites,
    });
  }

  // ملمس فوتوغرافي حبيبي خفيف جداً يمنح التدرجات طابع استوديو تصوير حقيقي غير رقمي
  if (!isFlatCollage) {
    const grain = getStudioFilmGrainPattern(ctx);
    if (grain) {
      ctx.save();
      ctx.fillStyle = grain;
      ctx.fillRect(0, 0, width, height);
      ctx.restore();
    }
  }

  const eyebrow = sanitizeBannerCopyText(copy.eyebrow, 28);
  const headline = sanitizeBannerCopyText(copy.headline, 52) || "متجر المكتبة العربية";
  const subtitle = sanitizeBannerCopyText(copy.subtitle, 95);
  const ctaLabel = sanitizeBannerCopyText(copy.ctaLabel, 24);
  const priceBadge = copy.priceBadge ? sanitizeBannerCopyText(copy.priceBadge, 32) : null;

  // ختم السعر/العرض الدائري البارز بجوار منطقة المنتجات (أو ختم ملصق مسطّح على زاوية إطار الكولاج دون حجب عنوان الكتاب)
  const showPromoSeal = effects.has("PROMO_SEAL") && Boolean(priceBadge);
  if (showPromoSeal && priceBadge) {
    const sr = Math.round(height * (isMobile ? 0.096 : 0.102));
    const sx = isFlatCollage
      ? Math.round(width * (isMobile ? 0.392 : 0.412))
      : Math.round(width * (isMobile ? 0.41 : 0.405));
    const sy = isFlatCollage
      ? Math.round(contentAreaH * 0.195)
      : Math.round(contentAreaH * 0.24);
    if (isFlatCollage) {
      // في الكولاج الورقي يبقى #FFD600 لون تمييز وحيد لزر الشراء، لذا يُرسم ختم السعر كملصق ورقي أبيض بحد حبري حاد
      const sealFill = ctaLabel ? "#FFFFFF" : "#FFD600";
      ctx.save();
      ctx.beginPath();
      ctx.arc(sx + hardOffset, sy + hardOffset, sr, 0, Math.PI * 2);
      ctx.fillStyle = "#121212";
      ctx.fill();
      ctx.beginPath();
      ctx.arc(sx, sy, sr, 0, Math.PI * 2);
      ctx.fillStyle = sealFill;
      ctx.fill();
      ctx.lineWidth = Math.max(2, Math.round(height * 0.005));
      ctx.strokeStyle = "#121212";
      ctx.stroke();
      ctx.direction = "rtl";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const sealFontPx = Math.round(sr * 0.28);
      ctx.font = `700 ${sealFontPx}px ${fontStack}`;
      ctx.fillStyle = "#121212";
      const sealLines = wrapRtlLines(ctx, priceBadge, sr * 1.62, 2);
      const sealStartY = sy - ((sealLines.length - 1) * sealFontPx * 1.2) / 2;
      sealLines.forEach((ln, idx) => ctx.fillText(ln, sx, sealStartY + idx * sealFontPx * 1.2));
      ctx.restore();
    } else {
      drawPromoSealBadge({
        ctx,
        x: sx,
        y: sy,
        radius: sr,
        badgeText: priceBadge,
        palette,
        isDarkTheme,
      });
    }
  }

  // منطقة الكتابة التحريرية في اليمين (RTL Editorial Safe Zone — بمقاس خط مكبّر وواضح جداً لشاشات الهواتف)
  const padRight = Math.round(width * (isMobile ? 0.044 : 0.052));
  const rightEdge = width - padRight;
  const copyMaxWidth = Math.round(width * (isMobile ? 0.475 : 0.435));

  ctx.direction = "rtl";
  ctx.textAlign = "right";
  ctx.textBaseline = "top";

  const badgeFontPx = Math.round(height * (isMobile ? 0.044 : 0.036));
  let headlineFontPx = Math.round(height * (isMobile ? 0.092 : 0.082));
  let subtitleFontPx = Math.round(height * (isMobile ? 0.046 : 0.039));
  const ctaFontPx = Math.round(height * (isMobile ? 0.050 : 0.042));

  ctx.font = `${weightBold} ${headlineFontPx}px ${fontStack}`;
  let headlineLines = wrapRtlLines(ctx, headline, copyMaxWidth, 2);
  if (headlineLines.length > 1 && headline.length > 28) {
    headlineFontPx = Math.round(headlineFontPx * 0.87);
    ctx.font = `${weightBold} ${headlineFontPx}px ${fontStack}`;
    headlineLines = wrapRtlLines(ctx, headline, copyMaxWidth, 2);
  }

  ctx.font = `${weightRegular} ${subtitleFontPx}px ${fontStack}`;
  let subtitleLines = subtitle ? wrapRtlLines(ctx, subtitle, copyMaxWidth, 3) : [];
  if (subtitleLines.length > 2) {
    subtitleFontPx = Math.round(subtitleFontPx * 0.86);
    ctx.font = `${weightRegular} ${subtitleFontPx}px ${fontStack}`;
    subtitleLines = wrapRtlLines(ctx, subtitle, copyMaxWidth, 2);
  }

  const inlinePriceBadge = showPromoSeal ? null : priceBadge;
  const hasBrandRow = showBrandLogo || Boolean(eyebrow) || Boolean(inlinePriceBadge);
  const badgeH = hasBrandRow ? Math.round(badgeFontPx * (showBrandLogo ? 2.15 : 1.9)) : 0;
  const headlineLineH = Math.round(headlineFontPx * 1.24);
  const subtitleLineH = Math.round(subtitleFontPx * 1.46);
  const ctaH = ctaLabel ? Math.round(ctaFontPx * 2.15) : 0;

  const gapBadge = badgeH ? Math.round(height * 0.030) : 0;
  const gapSub = subtitleLines.length ? Math.round(height * 0.026) : 0;
  const gapCta = ctaH ? Math.round(height * 0.048) : 0;

  const totalBlockH =
    badgeH +
    gapBadge +
    headlineLines.length * headlineLineH +
    gapSub +
    subtitleLines.length * subtitleLineH +
    gapCta +
    ctaH;

  const headWordCount = headline.split(/\s+/).filter(Boolean).length;
  const subWordCount = subtitle ? subtitle.split(/\s+/).filter(Boolean).length : 0;
  const renderedHeadWords = headlineLines.join(" ").split(/\s+/).filter(Boolean).length;
  const renderedSubWords = subtitleLines.join(" ").split(/\s+/).filter(Boolean).length;
  const copyTruncated =
    renderedHeadWords < headWordCount ||
    renderedSubWords < subWordCount ||
    (copy.headline ?? "").trim().length > 52 ||
    (copy.subtitle ?? "").trim().length > 95;

  let cursorY = Math.max(Math.round(height * 0.06), Math.round((contentAreaH - totalBlockH) / 2));

  // بطاقة النص الزجاجية التحريرية الاختيارية (أو بطاقة ورقية بحد أسود حاد وظل صلب في نمط الكولاج)
  if (effects.has("GLASS_CARD")) {
    const padX = Math.round(width * 0.026);
    const padY = Math.round(height * 0.048);
    const cardW = copyMaxWidth + padX * 2;
    const cardH = Math.min(contentAreaH - Math.round(height * 0.08), totalBlockH + padY * 2);
    const cardX = rightEdge - copyMaxWidth - padX;
    const cardY = Math.max(Math.round(height * 0.04), cursorY - padY);

    ctx.save();
    if (isFlatCollage) {
      ctx.fillStyle = "#121212";
      ctx.fillRect(cardX + hardOffset, cardY + hardOffset, cardW, cardH);
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(cardX, cardY, cardW, cardH);
      ctx.lineWidth = Math.max(2, Math.round(height * 0.005));
      ctx.strokeStyle = "#121212";
      ctx.strokeRect(cardX, cardY, cardW, cardH);
    } else {
      ctx.shadowColor = isDarkTheme ? "rgba(0, 0, 0, 0.38)" : "rgba(15, 23, 42, 0.08)";
      ctx.shadowBlur = 24;
      ctx.shadowOffsetY = 8;
      ctx.fillStyle = isDarkTheme ? "rgba(15, 23, 42, 0.56)" : "rgba(255, 255, 255, 0.76)";
      drawRoundedRect(ctx, cardX, cardY, cardW, cardH, Math.round(height * 0.045));
      ctx.fill();
      ctx.shadowColor = "transparent";
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = isDarkTheme ? "rgba(255, 255, 255, 0.16)" : "rgba(255, 255, 255, 0.92)";
      ctx.stroke();
    }
    ctx.restore();
  }

  // 1. سطر الهوية الرسمية والشارة التحريرية (Official Brand Logo Lockup + Eyebrow + Price Tag)
  if (badgeH > 0) {
    let pillRight = rightEdge;
    if (showBrandLogo) {
      const brandMain = "مكتبة العربية";
      const brandSub = "للطباعة والقرطاسية";
      const mainPx = Math.round(badgeFontPx * 0.86);
      const subPx = Math.round(badgeFontPx * 0.58);
      ctx.save();
      ctx.font = `800 ${mainPx}px Cairo, system-ui, sans-serif`;
      const mainW = ctx.measureText(brandMain).width;
      ctx.font = `700 ${subPx}px Cairo, system-ui, sans-serif`;
      const subW = ctx.measureText(brandSub).width;
      const textColW = Math.ceil(Math.max(mainW, subW));
      const padX = Math.round(badgeFontPx * 0.55);
      let iconDrawW = 0;
      let iconDrawH = 0;
      let bounds: VisibleAlphaBounds | null = null;
      if (logoImg && logoImg.naturalWidth > 0) {
        bounds = getVisibleLogoBounds(logoImg);
        iconDrawH = Math.round(badgeH * 0.72);
        iconDrawW = Math.max(10, Math.round(iconDrawH * (bounds.sw / bounds.sh)));
      }
      const gapIcon = iconDrawW > 0 ? Math.round(badgeFontPx * 0.42) : 0;
      const lockupW = padX * 2 + iconDrawW + gapIcon + textColW;
      const lockupX = pillRight - lockupW;

      if (isFlatCollage) {
        ctx.fillStyle = "#121212";
        ctx.fillRect(lockupX + hardOffset, cursorY + hardOffset, lockupW, badgeH);
        ctx.fillStyle = "#FFFFFF";
        ctx.fillRect(lockupX, cursorY, lockupW, badgeH);
        ctx.lineWidth = Math.max(2, Math.round(height * 0.004));
        ctx.strokeStyle = "#121212";
        ctx.strokeRect(lockupX, cursorY, lockupW, badgeH);
      } else {
        ctx.shadowColor = "rgba(0, 0, 0, 0.16)";
        ctx.shadowBlur = 10;
        ctx.shadowOffsetY = 3;
        ctx.fillStyle = "rgba(255, 255, 255, 0.96)";
        drawRoundedRect(ctx, lockupX, cursorY, lockupW, badgeH, Math.round(badgeH * 0.28));
        ctx.fill();
        ctx.shadowColor = "transparent";
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = "rgba(10, 107, 83, 0.36)";
        ctx.stroke();
      }

      // رسم الشعار الرسمي الأصلي دون تحريف وموازنته على حدوده المرئية (Bounding Box)
      let innerRight = pillRight - padX;
      if (logoImg && bounds && iconDrawW > 0) {
        const iconX = innerRight - iconDrawW;
        const iconY = Math.round(cursorY + (badgeH - iconDrawH) / 2);
        ctx.drawImage(logoImg, bounds.sx, bounds.sy, bounds.sw, bounds.sh, iconX, iconY, iconDrawW, iconDrawH);
        innerRight = iconX - gapIcon;
      }
      ctx.direction = "rtl";
      ctx.textAlign = "right";
      ctx.textBaseline = "top";
      const textTopY = cursorY + Math.max(2, Math.round((badgeH - (mainPx + subPx + 2)) / 2));
      ctx.font = `800 ${mainPx}px Cairo, system-ui, sans-serif`;
      ctx.fillStyle = "#0A6B53";
      ctx.fillText(brandMain, innerRight, textTopY);
      ctx.font = `700 ${subPx}px Cairo, system-ui, sans-serif`;
      ctx.fillStyle = "#C86D1F";
      ctx.fillText(brandSub, innerRight, textTopY + mainPx + 1);
      ctx.restore();

      pillRight -= lockupW + Math.round(badgeFontPx * 0.5);
    }
    if (eyebrow) {
      ctx.font = `700 ${badgeFontPx}px ${fontStack}`;
      const textW = ctx.measureText(eyebrow).width;
      const pillW = Math.round(textW + badgeFontPx * 1.7);
      if (pillRight - pillW > width * (isFlatCollage ? 0.45 : 0.38)) {
        const pillY = cursorY + Math.round((badgeH - Math.round(badgeFontPx * 1.9)) / 2);
        const pillH = Math.round(badgeFontPx * 1.9);
        if (isFlatCollage) {
          ctx.fillStyle = "#121212";
          ctx.fillRect(pillRight - pillW + hardOffset, pillY + hardOffset, pillW, pillH);
          ctx.fillStyle = palette.badgeBgRgba;
          ctx.fillRect(pillRight - pillW, pillY, pillW, pillH);
          ctx.lineWidth = Math.max(2, Math.round(height * 0.004));
          ctx.strokeStyle = "#121212";
          ctx.strokeRect(pillRight - pillW, pillY, pillW, pillH);
        } else {
          ctx.fillStyle = palette.badgeBgRgba;
          drawRoundedRect(ctx, pillRight - pillW, pillY, pillW, pillH, pillH / 2);
          ctx.fill();
        }
        ctx.fillStyle = palette.badgeTextHex;
        ctx.fillText(eyebrow, pillRight - Math.round(badgeFontPx * 0.85), pillY + Math.round(badgeFontPx * 0.36));
        pillRight -= pillW + Math.round(badgeFontPx * 0.5);
      }
    }
    if (inlinePriceBadge) {
      ctx.font = `${weightBold} ${badgeFontPx}px ${fontStack}`;
      const pTextW = ctx.measureText(inlinePriceBadge).width;
      const pPillW = Math.round(pTextW + badgeFontPx * 1.65);
      const pillH = Math.round(badgeFontPx * 1.9);
      const pillY = cursorY + Math.round((badgeH - pillH) / 2);
      if (pillRight - pPillW > width * (isFlatCollage ? 0.45 : 0.38)) {
        if (isFlatCollage) {
          ctx.fillStyle = "#121212";
          ctx.fillRect(pillRight - pPillW + hardOffset, pillY + hardOffset, pPillW, pillH);
          ctx.fillStyle = "#121212";
          ctx.fillRect(pillRight - pPillW, pillY, pPillW, pillH);
          ctx.fillStyle = "#F6F4EE";
        } else {
          ctx.fillStyle = palette.accentHex;
          drawRoundedRect(ctx, pillRight - pPillW, pillY, pPillW, pillH, pillH / 2);
          ctx.fill();
          ctx.fillStyle = palette.accentTextHex;
        }
        ctx.fillText(
          inlinePriceBadge,
          pillRight - Math.round(badgeFontPx * 0.82),
          pillY + Math.round(badgeFontPx * 0.36),
        );
      }
    }
    cursorY += badgeH + gapBadge;
  }

  // 2. العنوان الرئيسي بطباعة حادة عالية التباين
  ctx.font = `${weightBold} ${headlineFontPx}px ${fontStack}`;
  ctx.fillStyle = palette.textPrimaryHex;
  for (const line of headlineLines) {
    ctx.fillText(line, rightEdge, cursorY);
    cursorY += headlineLineH;
  }

  // 3. سطر القيمة التسويقية
  if (subtitleLines.length > 0) {
    cursorY += gapSub;
    ctx.font = `${weightRegular} ${subtitleFontPx}px ${fontStack}`;
    ctx.fillStyle = palette.textSecondaryHex;
    for (const line of subtitleLines) {
      ctx.fillText(line, rightEdge, cursorY);
      cursorY += subtitleLineH;
    }
  }

  // 4. كبسولة الدعوة للشراء (Agency Capsule CTA أو زر كولاج بحد أسود وظل صلب)
  if (ctaH > 0) {
    cursorY += gapCta;
    const labelWithArrow = `${ctaLabel}  ←`;
    ctx.font = `${weightBold} ${ctaFontPx}px ${fontStack}`;
    const btnTextW = ctx.measureText(labelWithArrow).width;
    const btnW = Math.round(btnTextW + ctaFontPx * 2.25);

    ctx.save();
    if (isFlatCollage) {
      ctx.fillStyle = "#121212";
      ctx.fillRect(rightEdge - btnW + hardOffset, cursorY + hardOffset, btnW, ctaH);
      ctx.fillStyle = palette.accentHex;
      ctx.fillRect(rightEdge - btnW, cursorY, btnW, ctaH);
      ctx.lineWidth = Math.max(2, Math.round(height * 0.0045));
      ctx.strokeStyle = "#121212";
      ctx.strokeRect(rightEdge - btnW, cursorY, btnW, ctaH);
    } else {
      ctx.shadowColor = isDarkTheme ? "rgba(0, 0, 0, 0.38)" : "rgba(15, 23, 42, 0.16)";
      ctx.shadowBlur = 14;
      ctx.shadowOffsetY = 4;
      ctx.fillStyle = palette.accentHex;
      drawRoundedRect(ctx, rightEdge - btnW, cursorY, btnW, ctaH, ctaH / 2);
      ctx.fill();
    }
    ctx.restore();

    ctx.fillStyle = palette.accentTextHex;
    ctx.fillText(labelWithArrow, rightEdge - Math.round(ctaFontPx * 1.12), cursorY + Math.round(ctaFontPx * 0.48));
  }

  if (showContactStrip && contactStripH > 0) {
    const stripY = height - contactStripH;
    const borderOffset = isFlatCollage ? Math.max(4, Math.round(height * 0.01)) : 0;
    ctx.save();
    ctx.fillStyle = isFlatCollage ? "#121212" : "rgba(4, 38, 29, 0.88)";
    ctx.fillRect(borderOffset, stripY - borderOffset, width - borderOffset * 2, contactStripH);
    ctx.direction = "rtl";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    let contactFontPx = Math.round(height * (isMobile ? 0.028 : 0.026));
    ctx.font = `700 ${contactFontPx}px ${fontStack}`;
    const maxContactW = width - Math.round(width * 0.08);
    if (ctx.measureText(AL_ARABIYA_BANNER_CONTACT_LINE).width > maxContactW) {
      contactFontPx = Math.max(12, Math.floor((contactFontPx * maxContactW) / ctx.measureText(AL_ARABIYA_BANNER_CONTACT_LINE).width));
      ctx.font = `700 ${contactFontPx}px ${fontStack}`;
    }
    ctx.fillStyle = isFlatCollage ? "#F6F4EE" : "#FFFFFF";
    ctx.fillText(AL_ARABIYA_BANNER_CONTACT_LINE, width / 2, stripY - borderOffset + contactStripH / 2);
    ctx.restore();
  }

  return { dataUrl: canvas.toDataURL("image/webp", 0.91), copyTruncated };
}

/** يولّد نسختَي سطح المكتب والهاتف مع تقرير فحص التباين وحارس أمانة البكسلات بضغطة واحدة. */
export async function composeStudioBannerPair(input: ComposeBannerInput): Promise<ComposedBannerPair> {
  const preset = BANNER_STUDIO_PRESETS[input.presetId] ?? BANNER_STUDIO_PRESETS.CLEAN_MINIMAL_APPLE;
  await waitForFontsBounded(preset.fontFamily);
  const spec = BANNER_PLACEMENT_SPECS[input.placement];
  const visualMode: StudioVisualRenderMode =
    input.visualMode ?? (input.sceneDataUrl ? "HYBRID_STAGE" : "LOCAL_STUDIO");
  const lightingMode: BannerLightingMode = input.lightingMode ?? "STUDIO_SOFTBOX";
  const compositionStyle: BannerCompositionStyle = input.compositionStyle ?? "HERO_ENSEMBLE";
  const productScale = Math.max(0.88, Math.min(1.24, input.productScale ?? 1.04));
  const effects = new Set<BannerCreativeEffect>(input.effects ?? []);
  const isFlatCollage = Boolean(preset.isFlatCollage);
  const showContactStrip =
    input.showContactStrip ??
    (effects.has("CONTACT_STRIP") ||
      input.presetId === "AL_ARABIYA_SIGNATURE" ||
      input.presetId === "EDITORIAL_COLLAGE");
  const showBrandLogo =
    input.showBrandLogo ?? (effects.has("BRAND_LOGO") || input.presetId === "AL_ARABIYA_SIGNATURE");
  const resolvedLogoUrl = showBrandLogo ? (input.logoImageUrl ?? "/logo.png") : null;

  const [sceneImg, logoImg, ...loadedProducts] = await Promise.all([
    input.sceneDataUrl ? loadHtmlImage(input.sceneDataUrl) : Promise.resolve(null),
    resolvedLogoUrl ? loadHtmlImage(resolvedLogoUrl) : Promise.resolve(null),
    ...(input.productImageUrls ?? []).slice(0, 5).map((url) => loadHtmlImage(url)),
  ]);
  const productSprites = loadedProducts
    .filter((img): img is HTMLImageElement => img != null)
    .map((img) => extractCutoutProductSprite(img));

  const desktopRendered = renderSingleBannerCanvas({
    width: spec.desktopWidth,
    height: spec.desktopHeight,
    isMobile: false,
    palette: preset.palette,
    isDarkTheme: preset.isDarkTheme,
    isFlatCollage,
    fontFamily: preset.fontFamily,
    showContactStrip,
    showBrandLogo,
    logoImg,
    visualMode,
    sceneImg,
    lightingMode,
    compositionStyle,
    productScale,
    effects,
    productSprites,
    copy: input.copy,
  });

  const mobileRendered = renderSingleBannerCanvas({
    width: spec.mobileWidth,
    height: spec.mobileHeight,
    isMobile: true,
    palette: preset.palette,
    isDarkTheme: preset.isDarkTheme,
    isFlatCollage,
    fontFamily: preset.fontFamily,
    showContactStrip,
    showBrandLogo,
    logoImg,
    visualMode,
    sceneImg,
    lightingMode,
    compositionStyle,
    productScale,
    effects,
    productSprites,
    copy: input.copy,
  });

  const desktopDataUrl = desktopRendered.dataUrl;
  const mobileDataUrl = mobileRendered.dataUrl;
  const contrastRatio = computeHexContrastRatio(preset.palette.bgStart, preset.palette.textPrimaryHex);
  const pixelFidelityGuaranteed = visualMode !== "AI_FULL_SCENE" || !sceneImg;

  return {
    desktopDataUrl,
    mobileDataUrl,
    quality: {
      contrastRatio,
      passesContrast: contrastRatio >= 4.5,
      pixelFidelityGuaranteed,
      mergedProductCount: productSprites.length,
      copyTruncated: desktopRendered.copyTruncated || mobileRendered.copyTruncated,
      desktopBytes: estimateDataUrlBytes(desktopDataUrl),
      mobileBytes: estimateDataUrlBytes(mobileDataUrl),
      desktopDimensions: { width: spec.desktopWidth, height: spec.desktopHeight },
      mobileDimensions: { width: spec.mobileWidth, height: spec.mobileHeight },
    },
  };
}
