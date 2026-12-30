import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { conversationMessages, conversations, customers, users, workOrders } from "../../drizzle/schema";
import { getDb } from "../db";
import type { Tx } from "../db";
import { phoneMatchSuffix } from "../lib/similarMatch";
import { logger } from "../logger";
import { hasActiveInstagramIntegration, sendInstagramDirectMessage } from "./integrationService";
import { withTx, type Actor } from "./tx";
import {
  baghdadYmdCompact,
  checkAutomationGate,
  enqueueAndDispatch,
} from "./whatsapp";

/**
 * صَندوق الوارد المُوحَّد — شَريحة #5.
 *
 * المَنطق:
 *   - upsertConversation: webhook أو إدخال يَدوي ⇒ نُحدّث المحادثة القائمة (channel + handle + branch)
 *     أو نُنشئ جَديدة. ذَرّي عبر UNIQUE قَيد يَمنع التَكَرار حَتى مع طَلَبات مُتزامنة.
 *   - addMessage: تَزيد unreadCount لِـIN فَقط (مُوظَّفنا لا يَزيد عَدّاد عَلى نَفسه).
 *     تُحدّث lastMessageAt/lastMessagePreview ⇒ الـinbox يَفرز بَلا scan.
 *   - markRead: تُصَفّر العَدّاد. مُوظَّف فَتح المحادثة ⇒ قَرَأ.
 *
 * عَزل الفُروع: كل العَمليات تَتطلَّب branchId. الـbranchScopedProcedure يَفرضه على tRPC.
 */

export type ChannelKind = "WHATSAPP" | "INSTAGRAM" | "TIKTOK" | "STORE" | "PHONE" | "WALK_IN" | "OTHER";
export type Direction = "IN" | "OUT" | "NOTE";

export interface UpsertConversationInput {
  branchId: number;
  channel: ChannelKind;
  channelHandle: string;
  customerId?: number | null;
  displayName?: string | null;
}

export interface AddMessageInput {
  conversationId: number;
  direction: Direction;
  body?: string | null;
  mediaUrl?: string | null;
  mediaType?: string | null;
  externalId?: string | null;
  authorUserId?: number | null;
  deliveryStatus?: "PENDING" | "SENT" | "DELIVERED" | "READ" | "FAILED" | null;
}

/** preview نَصّ مَختصَر للـlist — قَطع آمن على مَنتصف كَلمة. */
function previewOf(body: string | null | undefined, mediaType: string | null | undefined): string {
  if (body && body.trim()) {
    const t = body.trim().replace(/\s+/g, " ");
    return t.length > 280 ? t.slice(0, 277) + "…" : t;
  }
  if (mediaType?.startsWith("image/")) return "🖼 صورة";
  if (mediaType?.startsWith("audio/")) return "🎤 صوت";
  if (mediaType === "application/pdf") return "📄 ملف PDF";
  if (mediaType) return "📎 مَلف وَسائط";
  return "(رِسالة فارِغة)";
}

/** يُنشئ مُحادثة جَديدة أو يُعيد القائمة (channel + handle + branch) بَلا duplicate.
 *  الذَرّية: INSERT ... ON DUPLICATE KEY UPDATE id=id لا تَعمل على MySQL مع AUTO_INCREMENT id
 *  (يُهدر id-pool). نَستعمل SELECT ثم INSERT داخل TX، والـUNIQUE قَيد يَحمي السُباق:
 *  لو فاز INSERT آخر بَيننا ⇒ يَفشل INSERT الثاني بـER_DUP_ENTRY ⇒ نُعيد SELECT. */
export async function upsertConversation(input: UpsertConversationInput): Promise<{ id: number; isNew: boolean }> {
  if (!input.channelHandle.trim()) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "channelHandle مَطلوب" });
  }
  const handle = input.channelHandle.trim().slice(0, 120);
  return withTx(async (tx) => {
    const existing = (
      await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(
          eq(conversations.channel, input.channel),
          eq(conversations.channelHandle, handle),
          eq(conversations.branchId, input.branchId),
        ))
        .limit(1)
    )[0];
    if (existing) {
      // حَدّث customerId/displayName لو كانت فارِغة (تَعرّفنا على الزَبون لاحقاً).
      if (input.customerId != null || input.displayName != null) {
        const updates: Record<string, unknown> = {};
        if (input.customerId != null) updates.customerId = input.customerId;
        if (input.displayName != null) updates.displayName = input.displayName.slice(0, 200);
        if (Object.keys(updates).length > 0) {
          await tx.update(conversations).set(updates).where(eq(conversations.id, Number(existing.id)));
        }
      }
      return { id: Number(existing.id), isNew: false };
    }
    try {
      const res = await tx.insert(conversations).values({
        branchId: input.branchId,
        channel: input.channel,
        channelHandle: handle,
        customerId: input.customerId ?? null,
        displayName: input.displayName?.slice(0, 200) ?? null,
      });
      const id = Number((res as any)?.[0]?.insertId ?? (res as any)?.insertId);
      return { id, isNew: true };
    } catch (e: any) {
      // سُباق مع كاتب آخر فاز بـINSERT ⇒ اِسترجع السجلّ الفائز.
      if (String(e?.code ?? "").includes("DUP")) {
        const r = (
          await tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(and(
              eq(conversations.channel, input.channel),
              eq(conversations.channelHandle, handle),
              eq(conversations.branchId, input.branchId),
            ))
            .limit(1)
        )[0];
        if (r) return { id: Number(r.id), isNew: false };
      }
      throw e;
    }
  });
}

/** يُضيف رِسالة، يُحدّث lastMessage*، يَزيد unread لِـIN فَقط. */
export async function addMessage(input: AddMessageInput): Promise<{ messageId: number; deduped: boolean }> {
  return withTx(async (tx) => {
    // dedup webhook retries بِـexternalId UNIQUE.
    if (input.externalId) {
      const dup = (
        await tx
          .select({ id: conversationMessages.id })
          .from(conversationMessages)
          .where(eq(conversationMessages.externalId, input.externalId))
          .limit(1)
      )[0];
      if (dup) return { messageId: Number(dup.id), deduped: true };
    }
    // تَحقَّق أن المحادثة مَوجودة (FK سَيَفشل تِلقائياً، لكن نُرسل رِسالة أَوضح).
    const conv = (
      await tx
        .select({ id: conversations.id, branchId: conversations.branchId })
        .from(conversations)
        .where(eq(conversations.id, input.conversationId))
        .limit(1)
    )[0];
    if (!conv) throw new TRPCError({ code: "NOT_FOUND", message: "المحادثة غَير مَوجودة" });

    const insRes = await tx.insert(conversationMessages).values({
      conversationId: input.conversationId,
      direction: input.direction,
      body: input.body?.slice(0, 65500) ?? null,
      mediaUrl: input.mediaUrl ?? null,
      mediaType: input.mediaType?.slice(0, 40) ?? null,
      externalId: input.externalId ?? null,
      authorUserId: input.authorUserId ?? null,
      // #25 (تدقيق التثبيت): OUT كان يُوسَم "PENDING" افتراضياً بانتظار webhook تكامل قناة لن يصل
      // (webhooks معطَّلة/غير مُهيَّأة على أغلب البيئات) ⇒ الشارة تبقى «PENDING» أبداً وتُضلّل الموظفين.
      // نمرّر deliveryStatus صريحاً فقط حين يستلمه مسار متكامل مع قناة حيّة — الافتراضي null (لا شارة
      // مضلّلة). عند تفعيل webhooks لاحقاً يمرّر مسار الإرسال المتكامل PENDING صراحةً فتُظهره الواجهة.
      deliveryStatus: input.deliveryStatus ?? null,
    });
    const messageId = Number((insRes as any)?.[0]?.insertId ?? (insRes as any)?.insertId);

    // تَحديث المحادثة: lastMessageAt = NOW()، preview = خَلاصة، وunread + 1 لِـIN فَقط.
    // NOTE = مُلاحظة داخِلية لا تَلمس preview/unread (يَختار المُوظَّف ذلك).
    const preview = previewOf(input.body, input.mediaType);
    if (input.direction === "IN") {
      await tx
        .update(conversations)
        .set({
          lastMessageAt: sql`NOW()`,
          lastMessagePreview: preview,
          unreadCount: sql`${conversations.unreadCount} + 1`,
          // إعادة فَتح مُحادثة مُؤرشَفة لو وَصَل رَدّ جَديد.
          status: sql`CASE WHEN ${conversations.status} = 'CLOSED' THEN 'CLOSED' ELSE 'OPEN' END`,
        })
        .where(eq(conversations.id, input.conversationId));
    } else if (input.direction === "OUT") {
      await tx
        .update(conversations)
        .set({ lastMessageAt: sql`NOW()`, lastMessagePreview: preview })
        .where(eq(conversations.id, input.conversationId));
    }
    return { messageId, deduped: false };
  });
}

/** يُصَفّر العَدّاد — مُوظَّف فَتح المحادثة. */
export async function markConversationRead(conversationId: number, _actor: Actor) {
  return withTx(async (tx) => {
    await tx.update(conversations).set({ unreadCount: 0 }).where(eq(conversations.id, conversationId));
    return { conversationId, ok: true };
  });
}

/**
 * يَربط محادثة بأَمر شَغل — **داخل معاملةٍ قائمة** (ش١، ١٩/٨).
 *
 * الحارس الذي كان ناقصاً: الدالّة كانت تتحقّق من **وجود** أمر الشغل وحده ولا تسأل عن فرعه
 * ⇒ محادثةُ فرعٍ تُربَط بأمر فرعٍ آخر، فتُسرَّب بيانات الطلب (عنوانه وعميله) عبر الخيط إلى
 * موظّفٍ لا يملك رؤيتها — خرقُ قرار «عزل مدير الفرع». والرفضُ **NOT_FOUND لا FORBIDDEN**:
 * «ممنوع» يؤكّد للسائل أنّ الرقم موجود، فيُعَدّ كاشفَ وجود.
 *
 * `actor.branchId` هو المرجع، ويُستثنى عابرُ الفروع (admin/isOwner) عبر `scopedBranchId=null`.
 */
export async function linkConversationToWorkOrderTx(
  tx: Tx,
  conversationId: number,
  workOrderId: number | null,
  actor: { branchId?: number | null; scopedBranchId?: number | null },
) {
  const scoped = actor.scopedBranchId !== undefined ? actor.scopedBranchId : actor.branchId ?? null;

  const conv = (
    await tx
      .select({ id: conversations.id, branchId: conversations.branchId })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1)
  )[0];
  if (!conv) throw new TRPCError({ code: "NOT_FOUND", message: "المحادثة غَير مَوجودة" });
  if (scoped != null && Number(conv.branchId) !== Number(scoped)) {
    throw new TRPCError({ code: "NOT_FOUND", message: "المحادثة غَير مَوجودة" });
  }

  if (workOrderId != null) {
    const wo = (
      await tx
        .select({ id: workOrders.id, branchId: workOrders.branchId })
        .from(workOrders)
        .where(eq(workOrders.id, workOrderId))
        .limit(1)
    )[0];
    if (!wo) throw new TRPCError({ code: "NOT_FOUND", message: "أَمر الشَغل غَير مَوجود" });
    // ولا يُربَط أمرُ فرعٍ بمحادثة فرعٍ آخر ولو ملك الفاعلُ عبور الفروع: الخيط يعيش في فرعه.
    if (Number(wo.branchId) !== Number(conv.branchId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "أمر الشغل يخصّ فرعاً آخر — لا يُربَط بمحادثة هذا الفرع",
      });
    }
  }

  await tx.update(conversations).set({ linkedWorkOrderId: workOrderId }).where(eq(conversations.id, conversationId));
  return { conversationId, linkedWorkOrderId: workOrderId };
}

/** يَربط محادثة بأَمر شَغل (الكاشير اختار «أمر شَغل» مِن الـinbox drawer). */
export async function linkConversationToWorkOrder(
  conversationId: number,
  workOrderId: number | null,
  actor: { branchId?: number | null; scopedBranchId?: number | null },
) {
  return withTx((tx) => linkConversationToWorkOrderTx(tx, conversationId, workOrderId, actor));
}

/** قائمة الـinbox — مَفروزة بـlastMessageAt تَنازُلياً، غَير مُؤرشَفة افتراضياً. */
export interface ListConversationsInput {
  branchId: number;
  /** فَلتر العَدّاد: 'unread' = فَقط ما لِم يُقرَأ بَعد. */
  filter?: "all" | "unread" | "archived" | "closed";
  /** فَلتر قَناة (اختياري). */
  channel?: ChannelKind | null;
  limit?: number;
}

export async function listConversations(input: ListConversationsInput) {
  const db = getDb();
  if (!db) return [];
  const filter = input.filter ?? "all";
  // فَلتر الحالة: archived/closed صَريحَين، unread يَضيف unreadCount>0، all يَستثني archived/closed.
  const baseWhere = [eq(conversations.branchId, input.branchId)];
  if (filter === "archived") baseWhere.push(eq(conversations.status, "ARCHIVED"));
  else if (filter === "closed") baseWhere.push(eq(conversations.status, "CLOSED"));
  else baseWhere.push(eq(conversations.status, "OPEN"));
  if (filter === "unread") baseWhere.push(sql`${conversations.unreadCount} > 0`);
  if (input.channel) baseWhere.push(eq(conversations.channel, input.channel));

  return db
    .select({
      id: conversations.id,
      branchId: conversations.branchId,
      channel: conversations.channel,
      channelHandle: conversations.channelHandle,
      customerId: conversations.customerId,
      customerName: customers.name,
      displayName: conversations.displayName,
      linkedWorkOrderId: conversations.linkedWorkOrderId,
      unreadCount: conversations.unreadCount,
      lastMessageAt: conversations.lastMessageAt,
      lastMessagePreview: conversations.lastMessagePreview,
      status: conversations.status,
      createdAt: conversations.createdAt,
    })
    .from(conversations)
    .leftJoin(customers, eq(conversations.customerId, customers.id))
    .where(and(...baseWhere))
    .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
    .limit(input.limit ?? 100);
}

/** رَسائل مُحادثة — مَفروزة زَمنياً. */
export async function getConversationMessages(conversationId: number) {
  const db = getDb();
  if (!db) return [];
  return db
    .select({
      id: conversationMessages.id,
      direction: conversationMessages.direction,
      body: conversationMessages.body,
      mediaUrl: conversationMessages.mediaUrl,
      mediaType: conversationMessages.mediaType,
      authorUserId: conversationMessages.authorUserId,
      authorName: users.name,
      deliveryStatus: conversationMessages.deliveryStatus,
      createdAt: conversationMessages.createdAt,
    })
    .from(conversationMessages)
    .leftJoin(users, eq(conversationMessages.authorUserId, users.id))
    .where(eq(conversationMessages.conversationId, conversationId))
    .orderBy(conversationMessages.createdAt);
}

/** تَأرشيف/فَتح/إغلاق مُحادثة. */
export async function setConversationStatus(conversationId: number, status: "OPEN" | "ARCHIVED" | "CLOSED") {
  return withTx(async (tx) => {
    await tx.update(conversations).set({ status }).where(eq(conversations.id, conversationId));
    return { conversationId, status };
  });
}

export async function assertConversationCustomerNotOptedOut(
  customerId: number | null | undefined,
  channelHandle: string,
): Promise<void> {
  const db = getDb();
  if (!db) return;
  if (customerId != null) {
    const [cust] = await db
      .select({ waConsent: customers.waConsent })
      .from(customers)
      .where(eq(customers.id, Number(customerId)))
      .limit(1);
    if (cust?.waConsent === "OPTED_OUT") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن مراسلة هذا العميل عبر واتساب",
          why: "العميل مسجل كرافض لاستلام رسائل واتساب (OPTED_OUT)",
          doThis: "استخدم وسيلة تواصل اخرى او انتظر اعادة اشتراك العميل صراحة",
        }),
      });
    }
  }
  const suffix = phoneMatchSuffix(channelHandle);
  if (suffix) {
    const [byPhone] = await db
      .select({ waConsent: customers.waConsent })
      .from(customers)
      .where(
        and(
          eq(customers.waConsent, "OPTED_OUT"),
          or(
            sql`RIGHT(REGEXP_REPLACE(COALESCE(${customers.whatsapp}, ''), '[^0-9]', ''), 10) = ${suffix}`,
            sql`RIGHT(REGEXP_REPLACE(COALESCE(${customers.phone}, ''), '[^0-9]', ''), 10) = ${suffix}`,
          ),
        ),
      )
      .limit(1);
    if (byPhone?.waConsent === "OPTED_OUT") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن مراسلة هذا الرقم عبر واتساب",
          why: "صاحب الرقم مسجل كرافض لاستلام رسائل واتساب (OPTED_OUT)",
          doThis: "تجنب مراسلة المنسحبين لحماية حساب واتساب الرسمي للشركة",
        }),
      });
    }
  }
}

export async function dispatchOutboundChannelMessage(params: {
  branchId: number;
  conversationId: number;
  channel: ChannelKind;
  channelHandle: string;
  body: string | null;
  mediaUrl: string | null;
  mediaType: string | null;
  authorUserId: number;
}) {
  if (
    params.channel === "WHATSAPP" ||
    params.channel === "PHONE" ||
    params.channel === "WALK_IN" ||
    params.channel === "OTHER"
  ) {
    return addMessage({
      conversationId: params.conversationId,
      direction: "OUT",
      body: params.body,
      mediaUrl: params.mediaUrl,
      mediaType: params.mediaType,
      authorUserId: params.authorUserId,
    });
  }
  if (params.channel === "INSTAGRAM") {
    const igActive = await hasActiveInstagramIntegration(params.branchId);
    if (!igActive) {
      return addMessage({
        conversationId: params.conversationId,
        direction: "OUT",
        body: params.body,
        mediaUrl: params.mediaUrl,
        mediaType: params.mediaType,
        authorUserId: params.authorUserId,
      });
    }
    const text = params.body?.trim() ?? "";
    if (!text || params.mediaUrl) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "ارسال الوسائط المباشر غير مدعوم على هذه القناة حاليا",
          why: "يدعم ربط انستغرام ارسال الرسائل النصية المباشرة فقط",
          doThis: "ارسل ردا نصيا للعميل او سجل المرفق كملاحظة داخلية",
        }),
      });
    }
    const sent = await sendInstagramDirectMessage(params.branchId, params.channelHandle, text);
    return addMessage({
      conversationId: params.conversationId,
      direction: "OUT",
      body: text,
      externalId: sent.externalId,
      authorUserId: params.authorUserId,
      deliveryStatus: "SENT",
    });
  }
  if (params.channel === "TIKTOK" || params.channel === "STORE") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "الإرسال الصادر غير مدعوم على هذه القناة",
        why: `قناة (${params.channel}) لا تملك ربط إرسال صادر مباشر للعميل حالياً`,
        doThis: "تواصل مع العميل عبر واتساب أو الهاتف وسجّل المتابعة كملاحظة داخلية",
      }),
    });
  }
  return addMessage({
    conversationId: params.conversationId,
    direction: "OUT",
    body: params.body,
    mediaUrl: params.mediaUrl,
    mediaType: params.mediaType,
    authorUserId: params.authorUserId,
  });
}

export async function maybeTriggerCsatOnResolve(conversationId: number): Promise<void> {
  try {
    const db = getDb();
    if (!db) return;
    const [conv] = await db
      .select({
        id: conversations.id,
        branchId: conversations.branchId,
        channel: conversations.channel,
        channelHandle: conversations.channelHandle,
        customerId: conversations.customerId,
        lastInboundAt: conversations.lastInboundAt,
      })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1);
    if (!conv || conv.channel !== "WHATSAPP") return;
    const gate = await checkAutomationGate("csatOnResolve", Number(conv.branchId));
    if (!gate.ok) return;
    const windowOpen =
      conv.lastInboundAt != null &&
      Date.now() - conv.lastInboundAt.getTime() < 24 * 3600 * 1000;
    if (!windowOpen) return;
    await assertConversationCustomerNotOptedOut(conv.customerId, conv.channelHandle);
    const toPhoneE164 = conv.channelHandle.startsWith("+")
      ? conv.channelHandle
      : `+${conv.channelHandle}`;
    await enqueueAndDispatch({
      dedupeKey: `CSAT:${conversationId}:${baghdadYmdCompact()}`,
      branchId: Number(conv.branchId),
      conversationId,
      toPhoneE164,
      kind: "SESSION_TEXT",
      payloadJson: {
        text: "شكرا لتواصلك معنا. كيف تقيم مستوى الخدمة من 1 (غير راض) الى 5 (ممتاز)؟ ارسل رقما من 1 الى 5.",
      },
    });
  } catch (e) {
    logger.warn(
      { err: e instanceof Error ? e.message : String(e), conversationId },
      "csatOnResolve: تعذر جدولة استبيان الرضا عند ارشفة المحادثة",
    );
  }
}
