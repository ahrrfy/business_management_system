import type { Request, Response } from "express";
import {
  REALTIME_HEARTBEAT_INTERVAL_MS,
  type RealtimeEvent,
} from "@shared/realtimeEvents";
import { logger } from "../logger";

/** حدث تحكم داخلي بين العمال؛ لا يُبث إلى المتصفحات. */
export const PWA_SSE_QUIESCE_EVENT = "PWA_SSE_QUIESCE";
export const SSE_USER_EVICT_EVENT = "SSE_USER_EVICT";

export interface SseClient {
  id: string;
  userId: number;
  role: string;
  scopedBranchId: number | null;
  canCrossBranches: boolean;
  companyId?: number | null;
  res: Response;
  pingTimer: NodeJS.Timeout;
  connectedAt: number;
  lastActivityAt: number;
}

export interface RegisterClientOptions {
  id: string;
  userId: number;
  role: string;
  scopedBranchId: number | null;
  canCrossBranches?: boolean;
  companyId?: number | null;
  req: Request;
  res: Response;
}

export interface SseManagerLimits {
  maxPerUser?: number;
  maxTotal?: number;
}

export class SseCapacityError extends Error {
  constructor(message = "وصلت قناة الأحداث اللحظية إلى سعتها القصوى مؤقتاً.") {
    super(message);
    this.name = "SseCapacityError";
  }
}

function parsePositiveLimit(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export class SseManager {
  private clients = new Map<string, SseClient>();
  private readonly maxPerUser: number;
  private readonly maxTotal: number;

  constructor(limits: SseManagerLimits = {}) {
    this.maxPerUser =
      limits.maxPerUser ??
      parsePositiveLimit(process.env.SSE_MAX_CONNECTIONS_PER_USER, 6);
    this.maxTotal =
      limits.maxTotal ??
      parsePositiveLimit(process.env.SSE_MAX_TOTAL_CONNECTIONS, 500);
  }

  /** يفحص هل يوجد مقعد متاح على هذا العامل قبل إرسال ترويسات 200 (بما يشمل إخلاء أقدم اتصال للمستخدم نفسه). */
  canAccept(userId: number): boolean {
    if (this.clients.size < this.maxTotal) return true;
    let userCount = 0;
    for (const client of Array.from(this.clients.values())) {
      if (client.userId === userId) userCount += 1;
    }
    return userCount >= this.maxPerUser;
  }

  /**
   * تسجيل اتصال SSE جديد مع ضبط الترويسات ومؤقت النبضات وسقوف الحماية (EDGE-09).
   * خالي تماماً من أي اتصال بقاعدة البيانات (Zero-DB Idle Footprint).
   */
  registerClient(opts: RegisterClientOptions): SseClient {
    const { id, userId, role, scopedBranchId, companyId, req, res } = opts;

    // تنظيف أي اتصال قديم بنفس المعرّف إن وُجد
    if (this.clients.has(id)) {
      this.removeClient(id);
    }

    // سقف اتصالات المستخدم الواحد: إغلاق أقدم اتصال (FIFO) لتفادي تراكم التبويبات/الاستنزاف.
    const existingForUser = Array.from(this.clients.values())
      .filter((client) => client.userId === userId)
      .sort((a, b) => a.connectedAt - b.connectedAt);
    while (existingForUser.length >= this.maxPerUser) {
      const oldest = existingForUser.shift();
      if (!oldest) break;
      this.removeClient(oldest.id);
    }

    // سقف إجمالي للعامل: يمنع إنهاك المقابس والذاكرة عبر حسابات متعددة.
    if (this.clients.size >= this.maxTotal) {
      throw new SseCapacityError();
    }

    // إعداد نبضات الحفاظ على الاتصال كل 15 ثانية لمقاومة CGNAT و Nginx proxy_read_timeout (120s)
    const pingTimer = setInterval(() => {
      try {
        if (res.writableEnded || res.destroyed) {
          this.removeClient(id);
          return;
        }
        res.write(": ping\n\n");
      } catch (err) {
        logger.warn({ id, err }, "realtime_sse.ping_failed");
        this.removeClient(id);
      }
    }, REALTIME_HEARTBEAT_INTERVAL_MS);

    // حماية عدم تسريب الذاكرة: منع استمرار المؤقت من حجب إغلاق Node
    if (typeof pingTimer.unref === "function") {
      pingTimer.unref();
    }

    const client: SseClient = {
      id,
      userId,
      role,
      scopedBranchId,
      canCrossBranches: opts.canCrossBranches ?? role === "admin",
      companyId,
      res,
      pingTimer,
      connectedAt: Date.now(),
      lastActivityAt: Date.now(),
    };

    this.clients.set(id, client);

    // تنظيف فوري عند إغلاق العميل للمتصفح أو انقطاع المقبس
    const cleanup = () => {
      this.removeClient(id);
    };

    req.on("close", cleanup);
    req.on("error", cleanup);
    res.on("close", cleanup);
    res.on("finish", cleanup);
    res.on("error", cleanup);

    logger.info(
      { id, userId, role, scopedBranchId, activeTotal: this.clients.size },
      "realtime_sse.client_connected",
    );

    return client;
  }

  /**
   * إزالة اتصال العميل وتنظيف الذاكرة ومؤقت النبض.
   */
  removeClient(id: string): void {
    const client = this.clients.get(id);
    if (!client) return;

    clearInterval(client.pingTimer);
    this.clients.delete(id);

    try {
      if (!client.res.writableEnded && !client.res.destroyed) {
        client.res.end();
      }
    } catch {
      // تجاهل أخطاء الإغلاق إن كان المقبس مقطوعاً
    }

    logger.info(
      { id, remaining: this.clients.size },
      "realtime_sse.client_disconnected",
    );
  }

  /** يحرر تدفقات الفاعل وحده كي لا تحجز استجابة SSE العامل القديم أثناء تحديث PWA. */
  quiesceForPwa(event: RealtimeEvent): number {
    const scope = event.scope;
    if (
      event.type !== PWA_SSE_QUIESCE_EVENT ||
      typeof scope?.userId !== "number" ||
      !Number.isSafeInteger(scope.userId) ||
      scope.userId <= 0 ||
      scope.companyId === undefined ||
      (scope.companyId !== null &&
        (!Number.isSafeInteger(scope.companyId) || scope.companyId <= 0))
    )
      return 0;

    let closed = 0;
    for (const [id, client] of Array.from(this.clients)) {
      // null هنا سياق الشركة الأساسي الصريح، وليس إذناً بالعبور إلى كل الشركات.
      if (
        client.userId === scope.userId &&
        client.companyId === scope.companyId
      ) {
        this.removeClient(id);
        closed += 1;
      }
    }
    return closed;
  }

  /** يقطع فوراً كافة اتصالات SSE النشطة لمستخدم عند تسجيل الخروج أو إبطال الجلسات/الحساب. */
  evictUser(userId: number): number {
    if (!Number.isSafeInteger(userId) || userId <= 0) return 0;
    let closed = 0;
    for (const [id, client] of Array.from(this.clients)) {
      if (client.userId === userId) {
        this.removeClient(id);
        closed += 1;
      }
    }
    return closed;
  }

  /**
   * مطابقة العميل مع نطاق الحدث للتحقق من الأهلية والعزل الأمني للفروع.
   */
  shouldDeliver(client: SseClient, event: RealtimeEvent): boolean {
    if (event.scope?.excludeConnectionId && client.id === event.scope.excludeConnectionId) {
      return false;
    }

    if (event.scope?.userId != null && client.userId !== event.scope.userId) {
      return false;
    }

    if (Array.isArray(event.scope?.userIds) && !event.scope.userIds.includes(client.userId)) {
      return false;
    }

    if (event.scope?.role != null && client.role !== event.scope.role) {
      return false;
    }

    // عزل الشركة الصارم (Multi-tenancy Company Isolation):
    // الحدث الموجه لشركة لا يُسلَّم إطلاقاً إلا لعميلٍ ينتمي لنفس الشركة حتماً (Fail-closed).
    if (event.scope?.companyId != null) {
      if (client.companyId == null || client.companyId !== event.scope.companyId) {
        return false;
      }
    }

    // عزل الفرع الصارم (Branch Isolation — Fail-closed):
    // إذا كان الحدث موجهاً لفرع محدد، فالعميل المقيد بلا فرع (scopedBranchId == null && !canCrossBranches)
    // يُرفض ولا يُعامل كصلاحية رؤية شاملة لكافة الفروع.
    if (event.scope?.branchId != null) {
      if (client.scopedBranchId == null) {
        if (!client.canCrossBranches) return false;
      } else if (client.scopedBranchId !== event.scope.branchId) {
        return false;
      }
    }

    return true;
  }

  /**
   * بث حدث لحظي لكافة المتصلين المؤهلين وفق شروط العزل الأمني.
   * يعيد عدد العملاء الذين استلموا الحدث بنجاح.
   */
  broadcast(event: RealtimeEvent): number {
    let deliveredCount = 0;
    const formatted = `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.payload)}\n\n`;

    this.clients.forEach((client, id) => {
      if (!this.shouldDeliver(client, event)) {
        return;
      }

      try {
        if (client.res.writableEnded || client.res.destroyed) {
          this.removeClient(id);
          return;
        }

        client.res.write(formatted);
        client.lastActivityAt = Date.now();
        deliveredCount++;
      } catch (err) {
        logger.warn({ id, err }, "realtime_sse.broadcast_write_failed");
        this.removeClient(id);
      }
    });

    return deliveredCount;
  }

  /**
   * إرسال حدث فردي لعميل محدد بمعرّف اتصاله.
   */
  sendToClient(clientId: string, event: RealtimeEvent): boolean {
    const client = this.clients.get(clientId);
    if (!client) return false;

    try {
      if (client.res.writableEnded || client.res.destroyed) {
        this.removeClient(clientId);
        return false;
      }

      const formatted = `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.payload)}\n\n`;
      client.res.write(formatted);
      client.lastActivityAt = Date.now();
      return true;
    } catch (err) {
      logger.warn({ clientId, err }, "realtime_sse.send_direct_failed");
      this.removeClient(clientId);
      return false;
    }
  }

  /**
   * عدد الاتصالات النشطة على هذا العامل.
   */
  get activeCount(): number {
    return this.clients.size;
  }

  /**
   * إحصائيات الاتصال لمراقبة الذاكرة ونقاط الفحص.
   */
  getStats(): { activeConnections: number; connectionIds: string[] } {
    return {
      activeConnections: this.clients.size,
      connectionIds: Array.from(this.clients.keys()),
    };
  }

  /**
   * إغلاق كافة الاتصالات النشطة عند إيقاف الخادم.
   */
  closeAll(): void {
    Array.from(this.clients.keys()).forEach((id) => {
      this.removeClient(id);
    });
    this.clients.clear();
  }
}

export const sseManager = new SseManager();
