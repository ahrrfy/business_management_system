/**
 * bannerService — بنرات المتجر الترويجية (يديرها الموظف من لوحة hPanel).
 * القراءة العلنية (listActiveBanners) آمنة: حقول عرض فقط، ضمن النافذة الزمنية + الفرع + مفعّلة.
 * مستقلّة عن بنرات «عروض اليوم» المشتقّة من promotions (تُعرَض بجانبها في المتجر).
 */
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  branchStock,
  products,
  productUnits,
  productVariants,
  promotions,
  promotionTargets,
  storeBanners,
} from "../../../drizzle/schema";
import { getDb } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { withTx } from "../tx";
import { resolveStorefrontBranchId } from "../storefrontService";
import { normalizeInternalBannerUrl } from "../../lib/bannerSafety";
import { bannerImageUrl, decodeDataUrl } from "../../imageRoute";
import { isPromotionActiveOnDay } from "../../../shared/promotionScheduling";

function todayYmdBaghdad(): string {
  return new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export type BannerPlacement = "HERO" | "SIDE" | "INLINE";
export type BannerRenderMode = "SMART_CROP" | "PRESERVE_FULL" | "LAYERED";

export interface BannerInput {
  title: string;
  subtitle?: string | null;
  imageUrl?: string | null;
  images?: BannerImageInput[];
  mobileImageUrl?: string | null;
  renderMode?: BannerRenderMode;
  focusX?: number;
  focusY?: number;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
  sortOrder?: number;
  isActive?: boolean;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
  branchId?: number | null;
  /** موضع العرض في المتجر — HERO (كاروسيل، الافتراضي) / SIDE (جانبي طولي) / INLINE (فاصل بين المنتجات). */
  placement?: BannerPlacement;
}

export interface BannerImageInput {
  url: string;
  mobileUrl?: string | null;
  title?: string | null;
  subtitle?: string | null;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
  isActive?: boolean;
  sortOrder?: number;
}

function normalizeImages(input: Partial<BannerInput>): BannerImageInput[] {
  if (input.images?.length) {
    return input.images.map((image, index) => ({
      ...image,
      mobileUrl: image.mobileUrl || null,
      title: image.title?.trim() || null,
      subtitle: image.subtitle?.trim() || null,
      ctaLabel: image.ctaLabel?.trim() || null,
      ctaUrl: normalizeInternalBannerUrl(image.ctaUrl),
      isActive: image.isActive ?? true,
      sortOrder: image.sortOrder ?? index,
    }));
  }
  return input.imageUrl ? [{ url: input.imageUrl, isActive: true, sortOrder: 0 }] : [];
}

function extractLinkedPromoId(ctaUrl: string | null | undefined): number | null {
  if (!ctaUrl) return null;
  const match = ctaUrl.match(/[?&]promo=(\d+)\b/);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

async function resolveLivePromoIds(
  promoIds: number[],
  today: string,
  branchIdInput?: number,
): Promise<Set<number>> {
  const db = getDb();
  const unique = Array.from(new Set(promoIds.filter((n) => n > 0)));
  if (!db || unique.length === 0) return new Set();
  const branchId = await resolveStorefrontBranchId(branchIdInput);
  const rows = await db
    .select({
      id: promotions.id,
      scope: promotions.scope,
      activeDays: promotions.activeDays,
    })
    .from(promotions)
    .where(
      and(
        inArray(promotions.id, unique),
        eq(promotions.isActive, true),
        eq(promotions.applicationMode, "AUTO"),
        inArray(promotions.channel, ["ALL", "STORE_ONLY"]),
        sql`${promotions.effectiveFrom} <= DATE(${today})`,
        or(isNull(promotions.effectiveTo), sql`${promotions.effectiveTo} >= DATE(${today})`)!,
        or(isNull(promotions.branchId), eq(promotions.branchId, branchId))!,
        or(isNull(promotions.customerTier), eq(promotions.customerTier, "RETAIL"))!,
      ),
    );
  const dayEligible = rows.filter((r) =>
    isPromotionActiveOnDay(Array.isArray(r.activeDays) ? r.activeDays : null, today),
  );
  if (dayEligible.length === 0) return new Set();

  const scopedIds = dayEligible
    .filter((r) => r.scope !== "ALL")
    .map((r) => Number(r.id));
  const targetRows =
    scopedIds.length > 0
      ? await db
          .select({
            promotionId: promotionTargets.promotionId,
            categoryId: promotionTargets.categoryId,
            productId: promotionTargets.productId,
            variantId: promotionTargets.variantId,
            productUnitId: promotionTargets.productUnitId,
          })
          .from(promotionTargets)
          .where(inArray(promotionTargets.promotionId, scopedIds))
      : [];

  const targetVariantIds = Array.from(
    new Set(targetRows.map((t) => Number(t.variantId ?? 0)).filter((n) => n > 0)),
  );
  const targetUnitIds = Array.from(
    new Set(targetRows.map((t) => Number(t.productUnitId ?? 0)).filter((n) => n > 0)),
  );

  const liveVariantIds = new Set<number>();
  if (targetVariantIds.length > 0) {
    const vRows = await db
      .select({
        variantId: productVariants.id,
        isService: products.isService,
        stockQty: branchStock.quantity,
      })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .leftJoin(
        branchStock,
        and(eq(branchStock.variantId, productVariants.id), eq(branchStock.branchId, branchId)),
      )
      .where(
        and(
          inArray(productVariants.id, targetVariantIds),
          eq(productVariants.isActive, true),
          eq(products.isActive, true),
          eq(products.showInStore, true),
        ),
      );
    for (const v of vRows) {
      if (v.isService || v.stockQty == null || Number(v.stockQty) > 0) {
        liveVariantIds.add(Number(v.variantId));
      }
    }
  }

  const liveUnitIds = new Set<number>();
  if (targetUnitIds.length > 0) {
    const uRows = await db
      .select({
        unitId: productUnits.id,
        factor: productUnits.conversionFactor,
        isService: products.isService,
        stockQty: branchStock.quantity,
      })
      .from(productUnits)
      .innerJoin(productVariants, eq(productVariants.id, productUnits.variantId))
      .innerJoin(products, eq(products.id, productVariants.productId))
      .leftJoin(
        branchStock,
        and(eq(branchStock.variantId, productVariants.id), eq(branchStock.branchId, branchId)),
      )
      .where(
        and(
          inArray(productUnits.id, targetUnitIds),
          eq(productUnits.isActive, true),
          eq(productVariants.isActive, true),
          eq(products.isActive, true),
          eq(products.showInStore, true),
        ),
      );
    for (const u of uRows) {
      const reqQty = Math.max(1, Number(u.factor ?? 1));
      if (u.isService || u.stockQty == null || Number(u.stockQty) >= reqQty) {
        liveUnitIds.add(Number(u.unitId));
      }
    }
  }

  const hasValidTarget = new Set<number>();
  for (const r of dayEligible) {
    const id = Number(r.id);
    if (r.scope === "ALL") {
      hasValidTarget.add(id);
      continue;
    }
    const matching = targetRows.filter((t) => Number(t.promotionId) === id);
    if (r.scope === "CATEGORIES" && matching.some((t) => Number(t.categoryId ?? 0) > 0)) {
      hasValidTarget.add(id);
    } else if (
      r.scope !== "CATEGORIES" &&
      matching.some(
        (t) =>
          Number(t.productId ?? 0) > 0 ||
          liveVariantIds.has(Number(t.variantId ?? 0)) ||
          liveUnitIds.has(Number(t.productUnitId ?? 0)),
      )
    ) {
      hasValidTarget.add(id);
    }
  }
  return hasValidTarget;
}

/** كل البنرات (لوحة الإدارة) — مرتّبة بالترتيب ثم الأحدث، مع كشف ارتباط البنر أو أيٍّ من شرائحه بعرض متوقف أو منتهٍ. */
export async function listBanners() {
  const db = getDb();
  if (!db) return [];
  const today = todayYmdBaghdad();
  const rows = await db.select().from(storeBanners).orderBy(asc(storeBanners.sortOrder), desc(storeBanners.id));
  const collectBannerPromoIds = (row: (typeof rows)[number]): number[] => {
    const ids = new Set<number>();
    const topId = extractLinkedPromoId(row.ctaUrl);
    if (topId != null) ids.add(topId);
    if (Array.isArray(row.images)) {
      for (const slide of row.images as Array<{ ctaUrl?: string | null }>) {
        const slideId = extractLinkedPromoId(slide?.ctaUrl ?? null);
        if (slideId != null) ids.add(slideId);
      }
    }
    return Array.from(ids);
  };
  const promoIds = rows.flatMap(collectBannerPromoIds);
  const liveSet = await resolveLivePromoIds(promoIds, today);
  return rows.map((r) => {
    const linkedIds = collectBannerPromoIds(r);
    return {
      ...r,
      linkedPromoInactive: linkedIds.some((id) => !liveSet.has(id)),
    };
  });
}

export interface PublicBanner {
  id: number;
  title: string;
  subtitle: string | null;
  imageUrl: string | null;
  mobileImageUrl: string | null;
  renderMode: BannerRenderMode;
  focusX: number;
  focusY: number;
  ctaLabel: string | null;
  ctaUrl: string | null;
  placement: BannerPlacement;
  imageIndex?: number;
}

/**
 * يحوّل صورة البنر المخزَّنة إلى ما يُرسَل للمتجر. ثلاث حالات **متمايزة عمداً**:
 *   • data URL صورة صالحة ⇒ **رابط النقطة** (`/api/img/...`) — هذا هو التوفير.
 *   • قيمة ليست data URL (مسار/رابط خارجيّ من صفٍّ قديم أو مستورَد) ⇒ **تُمرَّر كما هي**:
 *     هي رابطٌ يعمل في المتصفّح أصلاً. تحويلها إلى null كان **انحداراً**: صورةٌ تختفي من
 *     المتجر بصمت (أمسكه اختبار #207 القائم — نفس صنف علّة #203 التي عالجناها اليوم).
 *   • `null` (بنر نصّي — قرار المالك) أو data URL **ليست صورةً صالحة** ⇒ `null`: الأخيرة نفايةٌ
 *     لا تُعرَض، وشحنها base64 داخل JSON يُبطل الغرض كلّه.
 */
function toPublicImage(bannerId: number, slot: string, value: string | null | undefined): string | null {
  if (!value) return null;
  const isDataUrl = /^data:/i.test(value.trim());
  if (!isDataUrl) return value;
  return decodeDataUrl(value) ? bannerImageUrl(bannerId, slot, value) : null;
}

function activeBannerImages(value: unknown, today: string): BannerImageInput[] {
  if (!Array.isArray(value)) return [];
  return value.filter((image): image is BannerImageInput => {
    if (!image || typeof image !== "object" || typeof (image as BannerImageInput).url !== "string") return false;
    const item = image as BannerImageInput;
    return item.isActive !== false && (!item.effectiveFrom || item.effectiveFrom <= today) && (!item.effectiveTo || item.effectiveTo >= today);
  }).sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
}

/** البنرات الفعّالة للمتجر (علني، آمن): مفعّلة + ضمن النافذة الزمنية + الفرع — بكل المواضع،
 *  والعميل يوزّعها (HERO كاروسيل / SIDE جوانب / INLINE فواصل). السقف 24 يتّسع للمواضع الثلاثة. */
export async function listActiveBanners(branchIdInput?: number): Promise<PublicBanner[]> {
  const db = getDb();
  if (!db) return [];
  const branchId = await resolveStorefrontBranchId(branchIdInput);
  const today = todayYmdBaghdad();
  const rows = await db
    .select({
      id: storeBanners.id,
      title: storeBanners.title,
      subtitle: storeBanners.subtitle,
      imageUrl: storeBanners.imageUrl,
      images: storeBanners.images,
      mobileImageUrl: storeBanners.mobileImageUrl,
      renderMode: storeBanners.renderMode,
      focusX: storeBanners.focusX,
      focusY: storeBanners.focusY,
      ctaLabel: storeBanners.ctaLabel,
      ctaUrl: storeBanners.ctaUrl,
      placement: storeBanners.placement,
    })
    .from(storeBanners)
    .where(
      and(
        eq(storeBanners.isActive, true),
        or(isNull(storeBanners.effectiveFrom), sql`${storeBanners.effectiveFrom} <= ${today}`)!,
        or(isNull(storeBanners.effectiveTo), sql`${storeBanners.effectiveTo} >= ${today}`)!,
        or(isNull(storeBanners.branchId), eq(storeBanners.branchId, branchId))!
      )
    )
    .orderBy(asc(storeBanners.sortOrder), desc(storeBanners.id))
    .limit(24);
  const candidatePromoIds: number[] = [];
  for (const r of rows) {
    const rootPromo = extractLinkedPromoId(r.ctaUrl);
    if (rootPromo) candidatePromoIds.push(rootPromo);
    for (const img of activeBannerImages(r.images, today)) {
      const slidePromo = extractLinkedPromoId(img.ctaUrl);
      if (slidePromo) candidatePromoIds.push(slidePromo);
    }
  }
  const livePromoIds = await resolveLivePromoIds(candidatePromoIds, today, branchId);

  return rows.flatMap((r) => {
    const images = activeBannerImages(r.images, today);
    const sources: Array<Omit<Partial<BannerImageInput>, "url"> & { url: string | null }> = images.length
      ? images
      : [{ url: r.imageUrl ?? null }];
    return sources.flatMap((image, imageIndex) => {
      const resolvedCtaUrl = normalizeInternalBannerUrl(image.ctaUrl) ?? normalizeInternalBannerUrl(r.ctaUrl);
      const linkedPromoId = extractLinkedPromoId(resolvedCtaUrl);
      // أتمتة دورة الحياة: إذا كان البنر أو الشريحة يروّج لعرض ترويجي انتهى أو عُطّل، يُحجب آلياً من المتجر
      if (linkedPromoId != null && !livePromoIds.has(linkedPromoId)) {
        return [];
      }
      const resolvedMobile = image.mobileUrl
        ? toPublicImage(Number(r.id), `mobile-${imageIndex}`, image.mobileUrl)
        : sources.length === 1
          ? toPublicImage(Number(r.id), "mobile", r.mobileImageUrl)
          : null;
      return [{
        id: Number(r.id),
        title: image.title?.trim() || r.title,
        subtitle: image.subtitle?.trim() || r.subtitle || null,
        imageUrl: toPublicImage(Number(r.id), `main-${imageIndex}`, image.url),
        mobileImageUrl: resolvedMobile,
        renderMode: (r.renderMode as BannerRenderMode) ?? "PRESERVE_FULL",
        focusX: Math.min(100, Math.max(0, r.focusX ?? 50)),
        focusY: Math.min(100, Math.max(0, r.focusY ?? 50)),
        ctaLabel: image.ctaLabel?.trim() || r.ctaLabel || null,
        ctaUrl: resolvedCtaUrl,
        placement: (r.placement as BannerPlacement) ?? "HERO",
        imageIndex,
      }];
    });
  });
}

export async function createBanner(input: BannerInput, userId: number): Promise<{ id: number }> {
  return withTx(async (tx) => {
    const res = await tx.insert(storeBanners).values({
      title: input.title.trim(),
      subtitle: input.subtitle ?? null,
      imageUrl: input.imageUrl ?? null,
      images: normalizeImages(input),
      mobileImageUrl: input.mobileImageUrl ?? null,
      renderMode: input.renderMode ?? "PRESERVE_FULL",
      focusX: input.focusX ?? 50,
      focusY: input.focusY ?? 50,
      ctaLabel: input.ctaLabel ?? null,
      ctaUrl: normalizeInternalBannerUrl(input.ctaUrl),
      sortOrder: input.sortOrder ?? 0,
      isActive: input.isActive ?? true,
      effectiveFrom: input.effectiveFrom || null,
      effectiveTo: input.effectiveTo || null,
      branchId: input.branchId ?? null,
      placement: input.placement ?? "HERO",
      createdBy: userId,
    });
    return { id: extractInsertId(res) };
  });
}

export async function updateBanner(id: number, input: Partial<BannerInput>): Promise<{ id: number }> {
  return withTx(async (tx) => {
    if (input.effectiveFrom !== undefined || input.effectiveTo !== undefined) {
      const existing = (
        await tx
          .select({
            effectiveFrom: storeBanners.effectiveFrom,
            effectiveTo: storeBanners.effectiveTo,
          })
          .from(storeBanners)
          .where(eq(storeBanners.id, id))
          .limit(1)
      )[0];
      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "البنر المطلوب تعديله غير موجود",
            why: `لم يُعثر على بنر بالمعرّف #${id}`,
            doThis: "حدّث قائمة البنرات ثم أعد المحاولة",
          }),
        });
      }
      const nextFrom =
        input.effectiveFrom !== undefined
          ? input.effectiveFrom || null
          : existing.effectiveFrom
            ? String(existing.effectiveFrom).slice(0, 10)
            : null;
      const nextTo =
        input.effectiveTo !== undefined
          ? input.effectiveTo || null
          : existing.effectiveTo
            ? String(existing.effectiveTo).slice(0, 10)
            : null;
      if (nextFrom && nextTo && nextFrom > nextTo) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تاريخ انتهاء البنر أقدم من تاريخ بدايته",
            why: `تاريخ البداية (${nextFrom}) يتجاوز تاريخ الانتهاء (${nextTo})`,
            doThis: "اختر تاريخ انتهاء يساوي أو يلي تاريخ البداية ثم أعد الحفظ",
          }),
        });
      }
    }
    const patch: Record<string, unknown> = {};
    if (input.title !== undefined) patch.title = input.title.trim();
    if (input.subtitle !== undefined) patch.subtitle = input.subtitle ?? null;
    if (input.imageUrl !== undefined) patch.imageUrl = input.imageUrl ?? null;
    if (input.images !== undefined) patch.images = normalizeImages(input);
    if (input.mobileImageUrl !== undefined) patch.mobileImageUrl = input.mobileImageUrl ?? null;
    if (input.renderMode !== undefined) patch.renderMode = input.renderMode;
    if (input.focusX !== undefined) patch.focusX = input.focusX;
    if (input.focusY !== undefined) patch.focusY = input.focusY;
    if (input.ctaLabel !== undefined) patch.ctaLabel = input.ctaLabel ?? null;
    if (input.ctaUrl !== undefined) patch.ctaUrl = normalizeInternalBannerUrl(input.ctaUrl);
    if (input.sortOrder !== undefined) patch.sortOrder = input.sortOrder;
    if (input.isActive !== undefined) patch.isActive = input.isActive;
    if (input.effectiveFrom !== undefined) patch.effectiveFrom = input.effectiveFrom || null;
    if (input.effectiveTo !== undefined) patch.effectiveTo = input.effectiveTo || null;
    if (input.branchId !== undefined) patch.branchId = input.branchId ?? null;
    if (input.placement !== undefined) patch.placement = input.placement;
    if (Object.keys(patch).length) await tx.update(storeBanners).set(patch).where(eq(storeBanners.id, id));
    return { id };
  });
}

export async function deleteBanner(id: number): Promise<{ id: number }> {
  return withTx(async (tx) => {
    await tx.delete(storeBanners).where(eq(storeBanners.id, id));
    return { id };
  });
}
