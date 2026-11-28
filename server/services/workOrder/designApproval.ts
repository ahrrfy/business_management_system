import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import {
  workOrderDesignRevisions,
  workOrderImages,
  workOrders,
} from "../../../drizzle/schema";
import { getDb, type Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { idempotencyHash } from "../idempotency";

export interface DesignContentImage {
  url: string;
  caption?: string | null;
  sortOrder?: number | null;
}

function normalizedOptionalText(
  value: string | null | undefined,
): string | null {
  return value?.trim() || null;
}

function normalizedRequiredText(
  value: string,
  label: string,
  max = 500,
): string {
  const normalized = value?.trim();
  if (!normalized || normalized.length < 3 || normalized.length > max) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `${label} مطلوب (3-${max} محرف)`,
    });
  }
  return normalized;
}

/** الترتيب والصورة والعنوان كلّها جزء من مستند نسخة التصميم. */
export function normalizeDesignContentImages(images: DesignContentImage[]) {
  return images
    .map((image, index) => ({
      url: image.url.trim(),
      caption: normalizedOptionalText(image.caption),
      sortOrder: image.sortOrder ?? index,
      ordinal: index,
    }))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.ordinal - b.ordinal)
    .map(({ ordinal: _ordinal, ...image }) => image);
}

/** بصمة قانونية ثابتة لنسخة التصميم، وتشمل النسخة النصية حتى حين يكون عدد الصور صفرا. */
export function workOrderDesignContentHash(
  customizationSnapshot: string | null,
  images: DesignContentImage[],
): string {
  return idempotencyHash({
    customizationSnapshot,
    images: normalizeDesignContentImages(images),
  });
}

export async function getWorkOrderPinnedDesignRevision(workOrderId: number): Promise<number | null> {
  const db = getDb();
  if (!db) return null;
  const head = (
    await db
      .select({ revision: workOrderDesignRevisions.revision })
      .from(workOrderDesignRevisions)
      .where(eq(workOrderDesignRevisions.workOrderId, workOrderId))
      .orderBy(desc(workOrderDesignRevisions.revision))
      .limit(1)
  )[0];
  return head?.revision != null ? Number(head.revision) : null;
}

async function currentRevisionHead(tx: Tx, workOrderId: number, lock = false) {
  let query = tx
    .select()
    .from(workOrderDesignRevisions)
    .where(eq(workOrderDesignRevisions.workOrderId, workOrderId))
    .orderBy(desc(workOrderDesignRevisions.revision))
    .limit(1);
  if (lock) query = query.for("update") as typeof query;
  return (await query)[0] ?? null;
}

async function revisionImages(
  tx: Tx,
  workOrderId: number,
  revision: number,
  lock = false,
) {
  let query = tx
    .select({
      url: workOrderImages.url,
      caption: workOrderImages.caption,
      sortOrder: workOrderImages.sortOrder,
    })
    .from(workOrderImages)
    .where(
      and(
        eq(workOrderImages.workOrderId, workOrderId),
        eq(workOrderImages.revision, revision),
      ),
    )
    .orderBy(asc(workOrderImages.sortOrder), asc(workOrderImages.id));
  if (lock) query = query.for("update") as typeof query;
  return query;
}

export async function createWorkOrderDesignRevisionTx(
  tx: Tx,
  input: {
    workOrderId: number;
    branchId: number;
    revision: number;
    customizationSnapshot: string | null;
    images: DesignContentImage[];
    reason: string;
    createdBy: number;
  },
) {
  const normalizedImages = normalizeDesignContentImages(input.images);
  const contentHash = workOrderDesignContentHash(
    input.customizationSnapshot,
    normalizedImages,
  );
  const result = await tx.insert(workOrderDesignRevisions).values({
    workOrderId: input.workOrderId,
    branchId: input.branchId,
    revision: input.revision,
    customizationSnapshot: input.customizationSnapshot,
    contentHash,
    reason: normalizedRequiredText(input.reason, "سبب إنشاء نسخة التصميم"),
    createdBy: input.createdBy,
  });
  return {
    id: extractInsertId(result),
    revision: input.revision,
    customizationSnapshot: input.customizationSnapshot,
    contentHash,
    createdBy: input.createdBy,
  };
}

/**
 * تهيئة انتقالية للأوامر السابقة للهجرة 0299 داخل مسار كتابة مقفول.
 */
export async function ensureCurrentDesignRevisionTx(
  tx: Tx,
  wo: typeof workOrders.$inferSelect,
  fallbackActorUserId: number,
) {
  const existing = await currentRevisionHead(tx, Number(wo.id), true);
  if (existing) return existing;

  const maxRow = (
    await tx
      .select({
        value: sql<number>`COALESCE(MAX(${workOrderImages.revision}), 0)`,
      })
      .from(workOrderImages)
      .where(eq(workOrderImages.workOrderId, Number(wo.id)))
  )[0];
  const revision = Math.max(1, Number(maxRow?.value ?? 0));
  const images = await revisionImages(tx, Number(wo.id), revision, true);
  const created = await createWorkOrderDesignRevisionTx(tx, {
    workOrderId: Number(wo.id),
    branchId: Number(wo.branchId),
    revision,
    customizationSnapshot: wo.customizationText ?? null,
    images,
    reason: "تهيئة نسخة التصميم الحالية",
    createdBy:
      wo.createdBy == null ? fallbackActorUserId : Number(wo.createdBy),
  });
  return {
    ...created,
    workOrderId: Number(wo.id),
    branchId: Number(wo.branchId),
    reason: "تهيئة نسخة التصميم الحالية",
    createdAt: new Date(),
  } as typeof workOrderDesignRevisions.$inferSelect;
}
