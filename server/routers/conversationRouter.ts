import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { normalizeSearchText } from "@shared/searchNormalize";
import { z } from "zod";
import { and, desc, eq, inArray, isNull, like, lt, or, sql, type SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { escLike } from "../lib/sqlLike";
import { phoneSuffix10 } from "../lib/phone";
import { channelIntegrations, conversationMessages, conversations, customers, users, waOutbox } from "../../drizzle/schema";
import { getDb } from "../db";
import { branchScopedProcedure, cashierProcedure, requireModule, router } from "../trpc";
import { logAudit } from "../services/auditService";
import {
  addMessage,
  assertConversationCustomerNotOptedOut,
  dispatchOutboundChannelMessage,
  linkConversationToWorkOrder,
  markConversationRead,
  maybeTriggerCsatOnResolve,
  setConversationStatus,
  upsertConversation,
} from "../services/conversationService";
// الاستهلاك الخارجي لِمَركَز واتساب الأَعمال يَمُرّ عَبر البِرميل `services/whatsapp` حَصراً (تَعليق
// index.ts) — لا اِستيراد مُباشر مِن outboxService/sendService داخِل هَذا الراوتر.
import {
  scheduleOutboxDispatch,
  enqueueAndDispatch,
  getActiveWaIntegration,
  getUsableTemplate,
  retryOutbox,
  getUnknownOutboxForBranch,
} from "../services/whatsapp";

const channelEnum = z.enum(["WHATSAPP", "INSTAGRAM", "TIKTOK", "STORE", "PHONE", "WALK_IN", "OTHER"]);

/**
 * صَندوق الوارد المُوحَّد — tRPC.
 *
 * الصَلاحيات:
 *   - list/get/messages: branchScopedProcedure (عَزل فُروع تِلقائي عبر ctx.scopedBranchId).
 *   - create/send/mark/link/setStatus: channelsWrite (الكاشير يَتعامل مع الزَبائن مُباشرة).
 *
 * IDOR: نَفحص branchId المحادثة قَبل أَي تَعديل ⇒ مَنع كاشير الفَرع X مِن تَعديل مُحادثات الفَرع Y.
 */

/** يَستخرج scopedBranchId مِن ctx.user (للـcashierProcedure الذي لا يَحقنها). عزل مدير الفرع (قرار
 *  المالك ١٢/٨): المالك/الأدمن ⇒ null (عبور الفروع، owner مُطبَّع ⇒ admin)؛ مدير الفرع وغيره ⇒ فرعهم. */
function deriveScopedBranchId(ctxUser: { role: string; branchId?: number | string | null }): number | null {
  const elevated = ctxUser.role === "admin";
  if (elevated) return null;
  return ctxUser.branchId != null ? Number(ctxUser.branchId) : null;
}

/** يَتحقّق مِن عَزل الفَرع ويُعيد صَفّ المحادثة كامِلاً (channel/channelHandle/lastInboundAt) — مُعظَم
 *  المُستدعين يَستعملونها لِأَثَرها الجانِبي فَقط (الرَمي عِند IDOR) ويُهملون القيمة المُعادة؛
 *  sendMessage يَستهلك الحُقول الإضافِية لِقَرار إعادة التَوصيل عبر الصَندوق الصادِر. */
async function assertConversationBranch(conversationId: number, scopedBranchId: number | null) {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البَيانات غَير مُتاحة" });
  const row = (
    await db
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
      .limit(1)
  )[0];
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "المحادثة غَير مَوجودة" });
  if (scopedBranchId != null && Number(row.branchId) !== scopedBranchId) {
    // لا نَكشف وجود مُحادثة فَرع آخَر ⇒ NOT_FOUND بَدل FORBIDDEN.
    throw new TRPCError({ code: "NOT_FOUND", message: "المحادثة غَير مَوجودة" });
  }
  return { ...row, branchId: Number(row.branchId) };
}

// إنفاذ وحدة «القنوات» (channels) فَوق عَزل الفرع/الدور: قراءة للعرض، FULL للتعديل.
// (admin يَتجاوز requireModule؛ القوالب تُطابق الوصول الحالي ⇒ صفر تَغيير للأدوار المبنية،
//  ودَور مُخصَّص بـchannels=NONE يُحجَب فِعلياً — لا «وهم اكتمال».)
const channelsRead = branchScopedProcedure.use(requireModule("channels", "READ"));
const channelsWrite = cashierProcedure.use(requireModule("channels", "FULL"));

export const conversationRouter = router({
  /** قائمة الـinbox للفَرع الحالي — بِبَحث اختياري (q: اسم/هاتف) وتَحميل تَدريجي (cursor keyset).
   *
   *  الاستعلام مُباشِر هُنا (لا listConversations مِن conversationService، القاصِرة عَن q/cursor —
   *  تَبقى بِلا مَسّ لِمُستهلكيها الآخَرين) بِنَفس شُروط الفَلترة حَرفياً + join العُملاء لِلبَحث بالاسم
   *  والهاتف. التَرتيب lastMessageAt DESC ثُم id DESC (MySQL يَضع NULL آخِراً في DESC ⇒ المُحادثات
   *  بِلا رَسائل بَعد كُلّ ذَوات الرَسائل)، والمُؤشِّر ثُنائي {lastMessageAt|null, id} يُطابِقه. */
  list: channelsRead
    .input(z.object({
      filter: z.enum(["all", "unread", "archived", "closed"]).optional(),
      channel: channelEnum.optional(),
      q: z.string().trim().max(200).optional(),
      limit: z.number().int().positive().max(500).optional(),
      branchId: z.number().int().positive().optional(),
      cursor: z.object({
        lastMessageAt: z.string().max(40).nullable(),
        id: z.number().int().positive(),
      }).nullish(),
    }).optional())
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return { rows: [], nextCursor: null, unresolvedOutbox: null };
      const effectiveBranchId = ctx.scopedBranchId ?? input?.branchId;
      if (effectiveBranchId == null) {
        // أَدمن بَلا فَلتر فَرع ⇒ يَلزمه تَحديد branchId صَراحة.
        throw new TRPCError({ code: "BAD_REQUEST", message: "حَدّد branchId للقائمة" });
      }

      const unresolvedOutbox = input?.cursor ? null : await getUnknownOutboxForBranch(effectiveBranchId);
      const filter = input?.filter ?? "all";
      const conds: (SQL | undefined)[] = [eq(conversations.branchId, effectiveBranchId)];
      if (filter === "archived") conds.push(eq(conversations.status, "ARCHIVED"));
      else if (filter === "closed") conds.push(eq(conversations.status, "CLOSED"));
      else conds.push(eq(conversations.status, "OPEN"));
      if (filter === "unread") conds.push(sql`${conversations.unreadCount} > 0`);
      if (input?.channel) conds.push(eq(conversations.channel, input.channel));
      const q = input?.q?.trim();
      if (q) {
        const pat = `%${escLike(q)}%`;
        const norm = normalizeSearchText(q);
        const suffix = phoneSuffix10(q);
        const qConds: (SQL | undefined)[] = [
          like(conversations.displayName, pat),
          like(conversations.channelHandle, pat),
          like(customers.name, pat),
          like(customers.phone, pat),
          like(customers.phone2, pat),
          like(customers.phone3, pat),
          like(customers.whatsapp, pat),
        ];
        if (norm) qConds.push(like(customers.searchNorm, `%${escLike(norm)}%`));
        if (suffix) {
          qConds.push(
            sql`RIGHT(REGEXP_REPLACE(COALESCE(${conversations.channelHandle}, ''), '[^0-9]', ''), 10) = ${suffix}`,
            sql`RIGHT(REGEXP_REPLACE(COALESCE(${customers.phone}, ''), '[^0-9]', ''), 10) = ${suffix}`,
            sql`RIGHT(REGEXP_REPLACE(COALESCE(${customers.phone2}, ''), '[^0-9]', ''), 10) = ${suffix}`,
            sql`RIGHT(REGEXP_REPLACE(COALESCE(${customers.phone3}, ''), '[^0-9]', ''), 10) = ${suffix}`,
            sql`RIGHT(REGEXP_REPLACE(COALESCE(${customers.whatsapp}, ''), '[^0-9]', ''), 10) = ${suffix}`,
          );
        }
        conds.push(or(...qConds));
      }
      const cursor = input?.cursor;
      if (cursor) {
        if (cursor.lastMessageAt != null) {
          const t = new Date(cursor.lastMessageAt);
          if (Number.isNaN(t.getTime())) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "مؤشر ترقيم غير صالح" });
          }
          conds.push(or(
            lt(conversations.lastMessageAt, t),
            and(eq(conversations.lastMessageAt, t), lt(conversations.id, cursor.id)),
            // NULL تَأتي بَعد كُلّ القِيَم في DESC ⇒ كُلّها «أَبعد» مِن مُؤشِّر غَير NULL.
            isNull(conversations.lastMessageAt),
          ));
        } else {
          conds.push(isNull(conversations.lastMessageAt));
          conds.push(lt(conversations.id, cursor.id));
        }
      }

      const pageSize = Math.min(input?.limit ?? 100, 500);
      const rows = await db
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
          lastInboundAt: conversations.lastInboundAt,
          assignedTo: conversations.assignedTo,
        })
        .from(conversations)
        .leftJoin(customers, eq(conversations.customerId, customers.id))
        .where(and(...conds))
        .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
        .limit(pageSize + 1);
      const hasMore = rows.length > pageSize;
      const page = hasMore ? rows.slice(0, pageSize) : rows;
      const last = page[page.length - 1];
      const nextCursor = hasMore && last
        ? { lastMessageAt: last.lastMessageAt ? last.lastMessageAt.toISOString() : null, id: Number(last.id) }
        : null;
      if (page.length === 0) return { rows: [], nextCursor: null, unresolvedOutbox };

      // apiActive: كل صُفوف القائمة تَتبَع effectiveBranchId نَفسه (فَرع واحِد لِكُلّ نِداء list)
      // ⇒ فَحص واحِد يَكفي بَدل استعلام لِكُلّ مُحادثة.
      const activeIntegrations = await db
        .select({ channel: channelIntegrations.channel })
        .from(channelIntegrations)
        .where(and(
          eq(channelIntegrations.branchId, effectiveBranchId),
          eq(channelIntegrations.status, "ACTIVE"),
        ));
      const activeChannels = new Set(activeIntegrations.map((i) => String(i.channel)));
      const hasActiveWa = activeChannels.has("WHATSAPP");
      const hasActiveIg = activeChannels.has("INSTAGRAM");

      return {
        rows: page.map((r) => {
          const lastInboundAt = r.lastInboundAt ?? null;
          const windowExpiresAt = lastInboundAt ? new Date(lastInboundAt.getTime() + 24 * 3600 * 1000) : null;
          const outboundSupported =
            r.channel === "WHATSAPP"
              ? hasActiveWa
              : r.channel === "INSTAGRAM"
                ? hasActiveIg
                : r.channel === "PHONE" || r.channel === "WALK_IN" || r.channel === "OTHER";
          return {
            ...r,
            lastInboundAt,
            windowExpiresAt,
            assignedTo: r.assignedTo ?? null,
            apiActive: r.channel === "WHATSAPP" && hasActiveWa,
            outboundSupported,
          };
        }),
        nextCursor,
        unresolvedOutbox,
      };
    }),

  /** رَسائل مُحادثة مُحدَّدة (بَعد التَحقّق من عَزل الفُروع) — مُثراة بِحُقول التَسليم/المَصدر (بَند ٤)
   *  ومُلحَقة بِصُفوف الصَندوق الصادِر المُعلَّقة/الفاشِلة كَعَناصر زائفة (pending) — SENT تَظهر
   *  كصَفّ حَقيقي أَصلاً بَعد finalizeSendSuccess، فلا ازدواج. اِستعلام مُباشِر هُنا (لا
   *  getConversationMessages مِن conversationService، القاصِرة عن الحُقول الجَديدة) — نَمط
   *  assertConversationBranch القائم في هَذا المِلَفّ. */
  messages: channelsRead
    .input(z.object({
      conversationId: z.number().int().positive(),
      limit: z.number().int().min(1).max(500).optional(),
    }))
    .query(async ({ input, ctx }) => {
      await assertConversationBranch(input.conversationId, ctx.scopedBranchId);
      const db = getDb();
      if (!db) return [];

      const pageLimit = Math.min(Math.max(input.limit ?? 100, 1), 500);
      const realNewest = await db
        .select({
          id: conversationMessages.id,
          direction: conversationMessages.direction,
          body: conversationMessages.body,
          mediaUrl: conversationMessages.mediaUrl,
          mediaType: conversationMessages.mediaType,
          authorUserId: conversationMessages.authorUserId,
          authorName: users.name,
          deliveryStatus: conversationMessages.deliveryStatus,
          statusUpdatedAt: conversationMessages.statusUpdatedAt,
          errorCode: conversationMessages.errorCode,
          origin: conversationMessages.origin,
          templateName: conversationMessages.templateName,
          createdAt: conversationMessages.createdAt,
        })
        .from(conversationMessages)
        .leftJoin(users, eq(conversationMessages.authorUserId, users.id))
        .where(eq(conversationMessages.conversationId, input.conversationId))
        .orderBy(desc(conversationMessages.createdAt), desc(conversationMessages.id))
        .limit(pageLimit);
      const real = realNewest.reverse();

      // kind IN (SESSION_TEXT, TEMPLATE) — T4.3: مُنتَقي القَوالِب في الوارِد يَجب أَن يَظهر كَصَفّ OUT
      // مُعَلَّق ثُم SENT/FAILED مِثل النَصّ الحُرّ حَرفياً (كان مَقصوراً عَلى SESSION_TEXT فَقط قَبل
      // T4.3 ⇒ إرسال قالِب كان يَختفي بِلا أَثَر بَصَري حَتى النَجاح الفِعلي — اُكتُشِف بِجَولة حَيّة).
      const pendingRows = await db
        .select({
          outboxId: waOutbox.id,
          status: waOutbox.status,
          lastError: waOutbox.lastError,
          payloadJson: waOutbox.payloadJson,
          kind: waOutbox.kind,
          templateName: waOutbox.templateName,
          createdAt: waOutbox.createdAt,
        })
        .from(waOutbox)
        .where(
          and(
            eq(waOutbox.conversationId, input.conversationId),
            inArray(waOutbox.kind, ["SESSION_TEXT", "TEMPLATE", "MEDIA"]),
            inArray(waOutbox.status, [
              "QUEUED",
              "SENDING",
              "FAILED",
              "UNKNOWN",
            ]),
          ),
        )
        .orderBy(waOutbox.createdAt);

      const merged = [
        ...real.map((r) => ({
          ...r,
          pending: null as null | {
            outboxId: number;
            status: string;
            lastError: string | null;
          },
        })),
        ...pendingRows.map((p) => ({
          // مُعَرّف سالِب — لا يَتقاطِع أَبداً مَع bigint autoincrement الحَقيقي (دائماً > 0)، بَديل
          // مِفتاح React مُستقرّ بَلا استعارة نِطاق مُعَرّفات الرَسائل الحَقيقية.
          id: -Number(p.outboxId),
          direction: "OUT" as const,
          // نَمط finalizeSendSuccess (outboxService.ts) حَرفياً — لا يَتغَيَّر نَصّ الفُقاعة بَين
          // المُعَلَّق والنِهائي.
          body:
            p.kind === "TEMPLATE"
              ? `قالب: ${p.templateName ?? ""}`
              : p.kind === "MEDIA"
                ? String(
                    (
                      p.payloadJson as {
                        document?: { caption?: string; filename?: string };
                      } | null
                    )?.document?.caption ??
                      (
                        p.payloadJson as {
                          document?: { filename?: string };
                        } | null
                      )?.document?.filename ??
                      "مستند PDF",
                  )
                : String(
                    (p.payloadJson as { text?: string } | null)?.text ?? "",
                  ),
          mediaUrl: null as string | null,
          mediaType: null as string | null,
          authorUserId: null as number | null,
          authorName: null as string | null,
          deliveryStatus: null as
            | "PENDING"
            | "SENT"
            | "DELIVERED"
            | "READ"
            | "FAILED"
            | null,
          statusUpdatedAt: null as Date | null,
          errorCode: null as string | null,
          origin: null as "API" | "PHONE_APP" | "SYSTEM" | null,
          templateName:
            p.kind === "TEMPLATE" ? p.templateName : (null as string | null),
          createdAt: p.createdAt,
          pending: {
            outboxId: Number(p.outboxId),
            status: p.status,
            lastError: p.lastError,
          },
        })),
      ];

      return merged.sort(
        (a, b) =>
          new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
      );
    }),

  /** إنشاء/upsert مُحادثة (إدخال يَدوي مِن الكاشير: اتصال هاتفي، حُضوري، ...). */
  upsert: channelsWrite
    .input(z.object({
      branchId: z.number().int().positive().optional(),
      channel: channelEnum,
      channelHandle: z.string().min(1).max(120),
      customerId: z.number().int().positive().nullable().optional(),
      displayName: z.string().max(200).nullable().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const scopedBranchId = deriveScopedBranchId(ctx.user);
      const effectiveBranchId = scopedBranchId ?? input.branchId;
      if (effectiveBranchId == null) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "حَدّد branchId" });
      }
      return upsertConversation({
        branchId: effectiveBranchId,
        channel: input.channel,
        channelHandle: input.channelHandle,
        customerId: input.customerId ?? null,
        displayName: input.displayName ?? null,
      });
    }),

  /** إرسال رِسالة OUT، أو تَسجيل IN/NOTE يَدوياً (لاتصال هاتفي/مُلاحظة داخِلية).
   *
   *  إعادة تَوصيل (نَواة Cloud API، شَريحة #١): OUT نَصّي لِمُحادثة WHATSAPP لَها تَكامل WHATSAPP
   *  بِحالة ACTIVE على فَرعِها ⇒ يُسلَك عَبر الصَندوق الصادِر (`enqueueAndDispatch`) بَدل إدراج صَفّ
   *  مُباشِر — الصَفّ الحَقيقي يُدرَج ذَرّياً عِند نَجاح الإرسال الفِعلي (outboxService.finalizeSendSuccess)
   *  لا هُنا. **المَبدأ الحاكِم (صِفر تَغيير سُلوكي بِلا تَكامل مُفعَّل):** IN/NOTE (سِجلّ يَدوي دائماً،
   *  لَيسَ إرسالاً فِعلياً)، قَنوات غَير WHATSAPP، مُحادثات WHATSAPP بِلا تَكامل ACTIVE، ورَسائل
   *  OUT بِلا نَصّ (وَسائط فَقط — الصَندوق الصادِر لا يَدعم إرسال وَسائط صادِرة بَعد، kind=MEDIA
   *  في outboxService لا يَزال طَريقاً مَسدوداً) — كُلّها تَسلُك المَسار القَديم حَرفياً. */
  sendMessage: channelsWrite
    .input(z.object({
      conversationId: z.number().int().positive(),
      direction: z.enum(["IN", "OUT", "NOTE"]),
      body: z.string().max(65500).nullable().optional(),
      mediaUrl: z.string().url().nullable().optional(),
      mediaType: z.string().max(40).nullable().optional(),
      clientRequestId: z.string().max(64).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const conv = await assertConversationBranch(input.conversationId, deriveScopedBranchId(ctx.user));
      if (!input.body?.trim() && !input.mediaUrl) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "رِسالة فارِغة — أَدخل نَصّاً أو مَرفقاً" });
      }

      if (input.direction === "OUT" && conv.channel === "WHATSAPP") {
        await assertConversationCustomerNotOptedOut(conv.customerId, conv.channelHandle);
        const integration = await getActiveWaIntegration(conv.branchId);
        if (integration) {
          if (input.mediaUrl) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "إرسال الوسائط المباشر عبر واتساب غير مدعوم من صندوق الوارد",
                why: "قناة واتساب السحابية تدعم هنا الرسائل النصية والقوالب المعتمدة، بينما تُرسَل ملفات PDF الرسمية عبر أزرار إرسال الفاتورة/عرض السعر",
                doThis: "أرسل رداً نصياً للعميل أو استخدم زر إرسال المستند الرسمي كملف PDF",
              }),
            });
          }
          const windowOpen = conv.lastInboundAt != null && Date.now() - conv.lastInboundAt.getTime() < 24 * 3600 * 1000;
          if (!windowOpen) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "نافذة المحادثة الحرة مغلقة (٢٤ ساعة)",
                why: "مرّت أكثر من ٢٤ ساعة على آخر رسالة واردة من العميل، وسياسة واتساب لا تسمح بنص حر بعد إغلاق النافذة",
                doThis: "استخدم منتقي القوالب المعتمدة في صندوق المحادثة لإرسال رسالة قالب",
              }),
            });
          }
          const dedupeKey = `CHAT:${input.conversationId}:${input.clientRequestId?.trim() || nanoid()}`;
          const toPhoneE164 = conv.channelHandle.startsWith("+") ? conv.channelHandle : `+${conv.channelHandle}`;
          const { id: outboxId } = await enqueueAndDispatch({
            dedupeKey,
            branchId: conv.branchId,
            conversationId: input.conversationId,
            toPhoneE164,
            kind: "SESSION_TEXT",
            payloadJson: { text: (input.body ?? "").trim() },
            createdBy: Number(ctx.user.id),
          });
          return { queued: true as const, outboxId };
        }
        return dispatchOutboundChannelMessage({
          branchId: conv.branchId,
          conversationId: input.conversationId,
          channel: conv.channel,
          channelHandle: conv.channelHandle,
          body: input.body ?? null,
          mediaUrl: input.mediaUrl ?? null,
          mediaType: input.mediaType ?? null,
          authorUserId: Number(ctx.user.id),
        });
      }

      if (input.direction === "OUT") {
        return dispatchOutboundChannelMessage({
          branchId: conv.branchId,
          conversationId: input.conversationId,
          channel: conv.channel,
          channelHandle: conv.channelHandle,
          body: input.body ?? null,
          mediaUrl: input.mediaUrl ?? null,
          mediaType: input.mediaType ?? null,
          authorUserId: Number(ctx.user.id),
        });
      }

      return addMessage({
        conversationId: input.conversationId,
        direction: input.direction,
        body: input.body ?? null,
        mediaUrl: input.mediaUrl ?? null,
        mediaType: input.mediaType ?? null,
        authorUserId: input.direction === "IN" ? null : Number(ctx.user.id),
      });
    }),

  /** إرسال قالِب Meta مُعتَمَد (T4.3) — مُنتَقي القَوالِب في الوارِد يَستَهلكه عِند إغلاق نافِذة الرَدّ
   *  الحُرّ (القَوالِب مُعفاة مِن فَحص النافِذة — هَذا سَبب وُجودها أَصلاً، خِلافاً لِـsendMessage الذي
   *  يَرفض OUT نَصّياً بَعد إغلاقها). idempotent عَبر dedupeKey `CHATTPL:{conversationId}:{...}`. */
  sendTemplate: channelsWrite
    .input(z.object({
      conversationId: z.number().int().positive(),
      templateName: z.string().min(1).max(512),
      templateLang: z.string().min(1).max(10).optional(),
      bodyParams: z.array(z.string().max(1000)).max(20),
      clientRequestId: z.string().max(64).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const conv = await assertConversationBranch(input.conversationId, deriveScopedBranchId(ctx.user));
      if (conv.channel !== "WHATSAPP") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "القَوالِب مُتاحة لِمُحادَثات واتساب فَقط." });
      }
      await assertConversationCustomerNotOptedOut(conv.customerId, conv.channelHandle);
      const lang = input.templateLang?.trim() || "ar";
      const template = await getUsableTemplate(input.templateName, lang);
      if (!template) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "القالِب غَير مُعتَمَد بَعد عِند Meta — زامِن القَوالِب مِن الإعدادات (مَركَز واتساب).",
        });
      }
      if (input.bodyParams.length !== template.variableCount) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `القالِب يَحتاج ${template.variableCount} مُتَغيّر(ات) — أُرسِل ${input.bodyParams.length}.`,
        });
      }
      const dedupeKey = `CHATTPL:${input.conversationId}:${input.clientRequestId?.trim() || nanoid()}`;
      // channelHandle لِـWHATSAPP = wa_id خام (بِلا "+"، نَمط sendMessage أَعلاه).
      const toPhoneE164 = conv.channelHandle.startsWith("+") ? conv.channelHandle : `+${conv.channelHandle}`;
      const { id: outboxId } = await enqueueAndDispatch({
        dedupeKey,
        branchId: conv.branchId,
        conversationId: input.conversationId,
        toPhoneE164,
        kind: "TEMPLATE",
        payloadJson: { bodyParams: input.bodyParams },
        templateName: input.templateName,
        templateLang: lang,
        createdBy: Number(ctx.user.id),
      });
      await logAudit(ctx, {
        action: "conversation.sendTemplate",
        entityType: "conversation",
        entityId: input.conversationId,
        newValue: { templateName: input.templateName, templateLang: lang, outboxId },
      });
      return { queued: true as const, outboxId };
    }),

  /** رَبط مُحادثة بِعَميل مَوجود نَشِط (شَريحة الوارِد — الكاشير يَتعرَّف عَلى الزَبون أَثناء المُحادثة). */
  linkCustomer: channelsWrite
    .input(z.object({
      conversationId: z.number().int().positive(),
      customerId: z.number().int().positive(),
    }))
    .mutation(async ({ input, ctx }) => {
      await assertConversationBranch(input.conversationId, deriveScopedBranchId(ctx.user));
      const db = getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البَيانات غَير مُتاحة" });
      const customer = (
        await db
          .select({ id: customers.id, isActive: customers.isActive })
          .from(customers)
          .where(eq(customers.id, input.customerId))
          .limit(1)
      )[0];
      if (!customer || !customer.isActive) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "العَميل غَير مَوجود أو غَير نَشِط" });
      }
      await db.update(conversations).set({ customerId: input.customerId }).where(eq(conversations.id, input.conversationId));
      await logAudit(ctx, {
        action: "conversation.linkCustomer",
        entityType: "conversation",
        entityId: input.conversationId,
        newValue: { customerId: input.customerId },
      });
      return { conversationId: input.conversationId, customerId: input.customerId };
    }),

  /** إعادة مُحاولة إرسال صَفّ صَندوق صادِر فاشِل (زِرّ «أَعِد المُحاولة» في الوارِد). */
  retrySend: channelsWrite
    .input(
      z.object({
        outboxId: z.number().int().positive(),
        reconciliation: z
          .object({
            outcome: z.enum(["ACCEPTED", "NOT_SENT"]),
            reason: z.string().trim().min(10).max(500),
            evidence: z.string().trim().min(10).max(1000),
            wamid: z.string().trim().max(200).optional(),
          })
          .optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      if (!db)
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "قاعدة البَيانات غَير مُتاحة",
        });
      const row = (
        await db
          .select({
            id: waOutbox.id,
            status: waOutbox.status,
            kind: waOutbox.kind,
            conversationId: waOutbox.conversationId,
            branchId: waOutbox.branchId,
          })
          .from(waOutbox)
          .where(eq(waOutbox.id, input.outboxId))
          .limit(1)
      )[0];
      // TEMPLATE مُتاحة لِلإعادة أَيضاً (T4.3 — مُنتَقي القَوالِب في الوارِد يَستَعمِل نَفس زِرّ الإعادة).
      if (!row || !["SESSION_TEXT", "TEMPLATE", "MEDIA"].includes(row.kind)) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "لا يوجَد صَفّ إرسال بِهَذا المُعَرّف",
        });
      }
      // عَزل الفُروع: صَفّ الصَندوق الصادِر يُنسَب لِفَرع مُحادثته — نَفس نَمط الرَسائل.
      if (row.conversationId != null)
        await assertConversationBranch(
          Number(row.conversationId),
          deriveScopedBranchId(ctx.user),
        );
      const result = await retryOutbox(
        input.outboxId,
        {
          userId: Number(ctx.user.id),
          branchId:
            ctx.user.branchId == null ? null : Number(ctx.user.branchId),
          role: ctx.user.role,
        },
        input.reconciliation,
      );
      // مُحاولة فَورية غَير مُتزامِنة — نَفس نَمط enqueueAndDispatch (outboxService.ts): لا نَنتظر
      // النَتيجة، الكَنّاس يَلتَقط أَي فَشل خِلال دَقيقة عَلى أَي حال.
      if (!input.reconciliation)
        scheduleOutboxDispatch(input.outboxId);
      return {
        outboxId: input.outboxId,
        ok: true as const,
        status: result.status,
      };
    }),

  /** تَصفير عَدّاد غَير المَقروء. */
  markRead: channelsWrite
    .input(z.object({ conversationId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const scopedBranchId = deriveScopedBranchId(ctx.user);
      await assertConversationBranch(input.conversationId, scopedBranchId);
      return markConversationRead(input.conversationId, { userId: Number(ctx.user.id), branchId: scopedBranchId ?? 0 });
    }),

  /** تَأرشيف/إغلاق/إعادة فتح مُحادثة. */
  setStatus: channelsWrite
    .input(z.object({
      conversationId: z.number().int().positive(),
      status: z.enum(["OPEN", "ARCHIVED", "CLOSED"]),
    }))
    .mutation(async ({ input, ctx }) => {
      await assertConversationBranch(input.conversationId, deriveScopedBranchId(ctx.user));
      const res = await setConversationStatus(input.conversationId, input.status);
      if (input.status === "ARCHIVED" || input.status === "CLOSED") {
        await maybeTriggerCsatOnResolve(input.conversationId);
      }
      return res;
    }),
});
