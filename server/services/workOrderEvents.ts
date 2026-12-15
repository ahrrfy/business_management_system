/**
 * recordWorkOrderEvent — الكاتبُ الوحيد لسجلّ `workOrderEvents`.
 *
 * الاستعمال (Slice 6، ٢٨/٨/٢٦): يُستدعى داخل `withTx` بجانب `logAuditTx` — dual-write أثناء
 * الفترة الانتقاليّة. المسارات الحرِجة (start/markReady/deliver/cancel) تنادي كلتيهما فيبقى
 * `workOrderRouter.timeline` القائم (يقرأ auditLogs) صادقاً، ويبدأ `workOrderRouter.eventTimeline`
 * الجديد بجمع بياناتٍ منظَّمة قابلة للفلترة والفهرسة.
 *
 * الحماية على مستوى القاعدة: `eventKey` UNIQUE يرفض الازدواج — استدعاء مرّتين بنفس المفتاح
 * لنفس أمر الشغل يرمي (الخدمة تُبطل المعاملة كسائر أخطاء الإدراج). الأحداث الأحاديّة
 * (STARTED/MARKED_READY) لا تحتاج `seq` — المفتاح ثابتٌ للحدث الواحد.
 */
import { workOrderEvents } from "../../drizzle/schema";
import type { Tx } from "../db";
import { and, eq, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import {
  buildWorkOrderEventKey,
  type WorkOrderEventType,
} from "@shared/workOrderEventType";
import { logger } from "../logger";
import { idempotencyHash } from "./idempotency";

export interface RecordWorkOrderEventInput {
  workOrderId: number;
  eventType: WorkOrderEventType;
  fromStatus?: string | null;
  toStatus?: string | null;
  payload?: unknown;
  actorUserId?: number | null;
  branchId?: number | null;
  /**
   * seq لِبناء eventKey للأحداث المتكرّرة (ASSIGNED/MATERIALS_UPDATED/…). الأحداث الأحاديّة
   * (STARTED/MARKED_READY/DELIVERED/CANCELLED) تتركه undefined — المفتاح ثابتٌ فيمنع
   * التكرار على مستوى القاعدة.
   */
  seq?: string | number | null;
}

export async function recordWorkOrderEvent(
  tx: Tx,
  input: RecordWorkOrderEventInput,
): Promise<void> {
  const eventKey = buildWorkOrderEventKey(input.workOrderId, input.eventType, input.seq);
  try {
    await tx.insert(workOrderEvents).values({
      eventKey,
      workOrderId: input.workOrderId,
      eventType: input.eventType,
      fromStatus: input.fromStatus ?? null,
      toStatus: input.toStatus ?? null,
      payload: (input.payload as never) ?? null,
      actorUserId: input.actorUserId ?? null,
      branchId: input.branchId ?? null,
    });
  } catch (err) {
    // ازدواجُ الـeventKey (ER_DUP_ENTRY) للأحداث الأحاديّة سيناريو مقبول أثناء retry تعاملي أو
    // إعادة claim بعد release (مسار «التحرّر الذاتيّ» في lifecycle): الاستدعاء الثاني يعني
    // أنّ الأوّل نجح فعلاً. نُسجّل تنبيهاً ولا نرمي — نفس معنى `checkIdempotency` في البيع.
    //
    // ⚠️ Drizzle يلفّ خطأ mysql2 في `DrizzleQueryError` — الشيفرة الأصليّة تظهر في `.cause`
    // لا في `.code` مباشرةً. كِلا الموضعين يُفحصان (fixed CI shard-2 fail على PR #854).
    const raw = err as { code?: string; cause?: { code?: string } } | null;
    const code = raw?.code ?? raw?.cause?.code;
    if (code === "ER_DUP_ENTRY") {
      const existing = (
        await tx
          .select()
          .from(workOrderEvents)
          .where(eq(workOrderEvents.eventKey, eventKey))
          .for("share")
          .limit(1)
      )[0];
      const exactReplay = existing != null
        && Number(existing.workOrderId) === input.workOrderId
        && existing.eventType === input.eventType
        && (existing.fromStatus ?? null) === (input.fromStatus ?? null)
        && (existing.toStatus ?? null) === (input.toStatus ?? null)
        && Number(existing.actorUserId ?? 0) === Number(input.actorUserId ?? 0)
        && (existing.branchId == null ? null : Number(existing.branchId))
          === (input.branchId == null ? null : Number(input.branchId))
        && idempotencyHash(existing.payload ?? null) === idempotencyHash(input.payload ?? null);
      if (!exactReplay) {
        if (
          input.seq == null &&
          (input.eventType === "CLAIMED" ||
            input.eventType === "MARKED_READY" ||
            input.eventType === "STARTED" ||
            input.eventType === "DELIVERED" ||
            input.eventType === "DISPATCHED")
        ) {
          const [cntRow] = await tx
            .select({ n: sql<number>`COUNT(*)` })
            .from(workOrderEvents)
            .where(
              and(
                eq(workOrderEvents.workOrderId, input.workOrderId),
                eq(workOrderEvents.eventType, input.eventType),
              ),
            );
          const nextSeq = Number(cntRow?.n ?? 1) + 1;
          const nextKey = buildWorkOrderEventKey(
            input.workOrderId,
            input.eventType,
            nextSeq,
          );
          await tx.insert(workOrderEvents).values({
            eventKey: nextKey,
            workOrderId: input.workOrderId,
            eventType: input.eventType,
            fromStatus: input.fromStatus ?? null,
            toStatus: input.toStatus ?? null,
            payload: (input.payload as never) ?? null,
            actorUserId: input.actorUserId ?? null,
            branchId: input.branchId ?? null,
          });
          return;
        }
        throw new TRPCError({
          code: "CONFLICT",
          message: "مفتاح حدث أمر الشغل مستخدم لحمولة مختلفة — حدّث الطلب واستعمل مفتاحاً جديداً",
        });
      }
      logger.debug(
        { workOrderId: input.workOrderId, eventKey, eventType: input.eventType },
        "workOrderEvents: eventKey مكرَّرٌ (idempotent replay) — تُجوهل",
      );
      return;
    }
    throw err;
  }
}
