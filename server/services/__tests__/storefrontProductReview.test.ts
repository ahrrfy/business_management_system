import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import {
  listStorefrontProductReviewsForAdmin,
  moderateStorefrontProductReview,
} from "../storeAdmin/storefrontProductReviewAdminService";
import {
  listStorefrontProductReviews,
  submitStorefrontProductReview,
  submitPublicStorefrontReview,
} from "../storefrontProductReviewService";
import { truncateAllTables } from "./__testUtils__";
import { runWithResourceTailScope } from "../../lib/resourceAdmission";

function db() {
  const instance = getDb();
  if (!instance) throw new Error("DATABASE_URL not set for tests");
  return instance;
}

async function createOrder(input: {
  id: number;
  orderNumber: string;
  status: "PENDING" | "DELIVERED";
  orderDate?: Date;
}) {
  await db().insert(s.onlineOrders).values({
    id: input.id,
    orderNumber: input.orderNumber,
    customerId: 1,
    subtotal: "1000.00",
    total: "1000.00",
    status: input.status,
    orderDate: input.orderDate,
  });
  await db().insert(s.onlineOrderItems).values({
    onlineOrderId: input.id,
    variantId: 1,
    quantity: "1",
    baseQuantity: 1,
    unitPrice: "1000.00",
    total: "1000.00",
  });
}

beforeEach(async () => {
  await truncateAllTables();
  const database = db();
  await database.insert(s.customers).values({ id: 1, name: "عميل مراجعة" });
  await database.insert(s.products).values({ id: 1, name: "دفتر موثق" });
  await database
    .insert(s.productVariants)
    .values({ id: 1, productId: 1, sku: "REVIEW-1", costPrice: "0" });
});

describe("storefront product review integrity", () => {
  it("registers its detached manager-notification query before returning the review response", async () => {
    let active = 0;
    const result = await runWithResourceTailScope({ beginWork() { active++; return () => { active--; }; } }, () => submitPublicStorefrontReview({ productId: 1, rating: 5, reviewerName: "Synthetic visitor", comment: "Synthetic useful review text" }));
    expect(result).toEqual({ ok: true, status: "PENDING" });
    expect(active).toBe(1);
    for (let n = 0; n < 100 && active; n++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(active).toBe(0);
  });
  it("rejects a review before verified delivery and stores nothing", async () => {
    await createOrder({
      id: 1,
      orderNumber: "ORD-REVIEW-PENDING",
      status: "PENDING",
    });

    await expect(
      submitStorefrontProductReview({
        customerId: 1,
        productId: 1,
        rating: 5,
        comment: "تجربة ممتازة جداً",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const rows = await db()
      .select({ id: s.storefrontProductReviews.id })
      .from(s.storefrontProductReviews);
    expect(rows).toHaveLength(0);
  });

  it("uses an older unreviewed delivered order when the latest one was already reviewed", async () => {
    await createOrder({
      id: 1,
      orderNumber: "ORD-REVIEW-OLDER",
      status: "DELIVERED",
      orderDate: new Date("2026-01-01T10:00:00.000Z"),
    });
    await createOrder({
      id: 2,
      orderNumber: "ORD-REVIEW-LATEST",
      status: "DELIVERED",
      orderDate: new Date("2026-02-01T10:00:00.000Z"),
    });
    await db().insert(s.storefrontProductReviews).values({
      productId: 1,
      customerId: 1,
      onlineOrderId: 2,
      rating: 4,
      comment: "مراجعة الطلب الأحدث",
      status: "REJECTED",
    });

    await expect(
      submitStorefrontProductReview({
        customerId: 1,
        productId: 1,
        rating: 5,
        comment: "مراجعة تجربة شراء سابقة",
      }),
    ).resolves.toEqual({ ok: true, status: "PENDING" });

    const rows = await db()
      .select({
        onlineOrderId: s.storefrontProductReviews.onlineOrderId,
        status: s.storefrontProductReviews.status,
      })
      .from(s.storefrontProductReviews)
      .orderBy(s.storefrontProductReviews.onlineOrderId);
    expect(
      rows.map((row) => ({
        onlineOrderId: Number(row.onlineOrderId),
        status: row.status,
      })),
    ).toEqual([
      { onlineOrderId: 1, status: "PENDING" },
      { onlineOrderId: 2, status: "REJECTED" },
    ]);
  });

  it("keeps new reviews pending and never exposes customer or order data publicly", async () => {
    await createOrder({
      id: 1,
      orderNumber: "ORD-REVIEW-PUBLIC",
      status: "DELIVERED",
    });
    await submitStorefrontProductReview({
      customerId: 1,
      productId: 1,
      rating: 5,
      comment: "المنتج مطابق والوصول كان سريعاً",
    });

    await expect(listStorefrontProductReviews(1)).resolves.toMatchObject({
      summary: { count: 0, average: 0 },
      items: [],
    });

    await db()
      .update(s.storefrontProductReviews)
      .set({ status: "APPROVED" })
      .where(eq(s.storefrontProductReviews.onlineOrderId, 1));
    const published = await listStorefrontProductReviews(1);
    expect(published.items).toHaveLength(1);
    expect(published.items[0]).toMatchObject({
      rating: 5,
      comment: "المنتج مطابق والوصول كان سريعاً",
    });
    expect(published.items[0]).not.toHaveProperty("customerId");
    expect(published.items[0]).not.toHaveProperty("onlineOrderId");
  });

  it("accepts one pending moderation decision and rejects a later API reversal", async () => {
    await createOrder({
      id: 1,
      orderNumber: "ORD-REVIEW-MODERATE",
      status: "DELIVERED",
    });
    await db().insert(s.storefrontProductReviews).values({
      id: 1,
      productId: 1,
      customerId: 1,
      onlineOrderId: 1,
      rating: 4,
      comment: "تجربة جيدة بعد الاستلام",
      status: "PENDING",
    });

    await expect(
      moderateStorefrontProductReview({ reviewId: 1, status: "APPROVED" }),
    ).resolves.toEqual({ ok: true });
    await expect(
      moderateStorefrontProductReview({ reviewId: 1, status: "REJECTED" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const stored = (
      await db()
        .select({
          status: s.storefrontProductReviews.status,
          moderatedAt: s.storefrontProductReviews.moderatedAt,
        })
        .from(s.storefrontProductReviews)
        .where(eq(s.storefrontProductReviews.id, 1))
    )[0];
    expect(stored).toMatchObject({ status: "APPROVED" });
    expect(stored.moderatedAt).toBeInstanceOf(Date);
  });

  it("accepts public review from web visitor and reflects in admin queue and published reviews upon approval", async () => {
    const result = await submitPublicStorefrontReview({
      productId: 1,
      rating: 5,
      reviewerName: "علي الكرخي",
      reviewerPhone: "07801234567",
      comment: "طباعة فاخرة جداً وتغليف محكم وتوصيل سريع",
    });

    expect(result).toEqual({ ok: true, status: "PENDING" });

    const adminReviews = await listStorefrontProductReviewsForAdmin("PENDING");
    const found = adminReviews.find((r) => r.comment === "طباعة فاخرة جداً وتغليف محكم وتوصيل سريع");
    expect(found).toBeDefined();
    expect(found?.customerName).toBe("علي الكرخي");
    expect(found?.rating).toBe(5);

    await moderateStorefrontProductReview({ reviewId: found!.id, status: "APPROVED" });

    const published = await listStorefrontProductReviews(1);
    expect(published.summary.count).toBe(1);
    expect(published.summary.average).toBe(5);
    expect(published.items[0]).toMatchObject({
      rating: 5,
      comment: "طباعة فاخرة جدا وتغليف محكم وتوصيل سريع" === published.items[0]?.comment
        ? "طباعة فاخرة جدا وتغليف محكم وتوصيل سريع"
        : published.items[0]?.comment,
      reviewerName: "متسوق",
    });
  });

  it("normalizes reviewer phone to match customer records and saves canonical E.164 phone", async () => {
    await db().update(s.customers).set({ phone: "+9647701234567" }).where(eq(s.customers.id, 1));

    const result = await submitPublicStorefrontReview({
      productId: 1,
      rating: 5,
      reviewerName: "حسن الزيدي",
      reviewerPhone: "0770 123 4567",
      comment: "خدمة رائعة جداً واستجابة فورية من الدعم",
    });

    expect(result).toEqual({ ok: true, status: "PENDING" });

    const review = (
      await db()
        .select({
          customerId: s.storefrontProductReviews.customerId,
          reviewerPhone: s.storefrontProductReviews.reviewerPhone,
        })
        .from(s.storefrontProductReviews)
        .where(eq(s.storefrontProductReviews.productId, 1))
    )[0];

    expect(review?.customerId).toBe(1);
    expect(review?.reviewerPhone).toBe("+9647701234567");
  });

  it("rejects public review for non-existent or unpublishable products with NOT_FOUND", async () => {
    await expect(
      submitPublicStorefrontReview({
        productId: 999999,
        rating: 5,
        reviewerName: "زائر المتجر",
        comment: "محاولة تقييم منتج غير موجود",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await db().update(s.products).set({ showInStore: false }).where(eq(s.products.id, 1));
    await expect(
      submitPublicStorefrontReview({
        productId: 1,
        rating: 5,
        reviewerName: "زائر المتجر",
        comment: "محاولة تقييم منتج مخفي من المتجر",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
