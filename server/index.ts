import "dotenv/config";
import { runtimeWorkDrain, runtimeDrainBoundary } from "./lib/workDrain";
import { ownerRestoreMaintenanceBoundary, readOwnerRestoreStatus } from "./services/ownerRestoreService";
import { OWNER_RESTORE_STATUS_PATH } from "../shared/ownerRestore";
import { initSentry, Sentry } from "./sentry";
// تهيئة Sentry قبل أي شيء (لا أثر إن لم يُضبط DSN).
const sentryEnabled = initSentry();

// خادم الويب لا يحتاج سرّ root مطلقاً: النسخ الاحتياطي يستعمل مستخدم DATABASE_URL
// الأقل امتيازاً، والاستعادة/التصفير عبر الويب محظوران في الإنتاج. قد يرث PM2 كامل
// بيئة عملية الإطلاق حتى لو لم نضع المفتاح في env الخاص بالتطبيق، لذا نمسحه داخل
// العامل نفسه. تبقى أدوات CLI/عامل provisioning عمليات مستقلة تقرأ .env مباشرةً.
if (process.env.NODE_ENV === "production") delete process.env.DB_ROOT_PW;
if (process.env.NODE_ENV === "production") delete process.env.ERP_INVENTORY_CONTROL_DATABASE_URL;

import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { createPublicImageAdmission, createStorefrontAdmission, storefrontResourceAdmission, withStorefrontContextWork } from "./middleware/storefrontAdmission";
import {
  storefrontCacheResourceMetrics,
  warmStorefrontPublicCaches,
} from "./services/storefrontService";
import { sql } from "drizzle-orm";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import cors from "cors";
import helmet from "helmet";
import compression from "compression";
import zlib from "node:zlib";
import rateLimit from "express-rate-limit";
import { pinoHttp } from "pino-http";
import { nanoid } from "nanoid";
import { createServer } from "http";
import net from "net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createContext } from "./context";
import {
  getDb,
  closeDb,
  validateDbConnectionBudget,
} from "./db";
import { logger } from "./logger";
import { appRouter } from "./routers";
import { serveStatic, setupVite } from "./vite";
import { createRuntimeStaticAssets } from "./middleware/runtimeStaticAssets";
import { sitemapRouter } from "./routes/sitemap";
import { applyBodyParsers } from "./middleware/bodyParsers";
import { csrfGuard } from "./middleware/csrf";
import {
  matchesInternalProxySecret,
  readInternalProxySecrets,
} from "./security/internalProxySecret";
import {
  isTrpcSurface,
  sendTrpcError,
  trpcAwareRateLimitHandler,
} from "./middleware/trpcError";
import {
  hasOverfilledPublicSensitiveBatch,
  parseCanonicalTrpcProcedures,
} from "./middleware/publicSensitiveBatch";
import {
  isPublicStorefrontRequest,
  publicStorefrontHostBoundary,
} from "./middleware/publicStorefrontHost";
import { createCloudflareAccessMiddleware } from "./middleware/cloudflareAccess";
import { isBackgroundJobRunner, isClustered, runtimeWorkerCounts, webRuntimeRole } from "./lib/clusterRole";
import { createAdminPublicHttpBoundary, isPublicHttpWork } from "./middleware/runtimeBoundary";
import { getBridgeStatus } from "./realtime/bridge";
import {
  realtimeRouter,
  initRealtimeBridge,
  stopRealtimeBridge,
  sseManager,
} from "./realtime";
import {
  createOverloadGuard,
  startLagMonitor,
} from "./middleware/overloadGuard";
import { classifyRequestLane } from "./middleware/requestPriority";
import { printRouter } from "./printRoute";
import { imageRouter } from "./imageRoute";
import { backupRouter } from "./backupRoutes";
import { isLoopbackHost, resolveListenHost } from "./config/listenHost";
import { assertStorefrontProductionReadiness } from "./config/storefrontProductionReadiness";
import { channelWebhooksRouter } from "./routes/channelWebhooks";
import { waMediaRouter } from "./routes/waMedia";
import { jobApplicantCvRouter } from "./routes/jobApplicantCv";
import { studioExportRouter } from "./routes/studioExportRouter";
import { runWithLegacyHashScope } from "./services/idempotency";
import {
  ambientAuditContextFromRequest,
  runWithAmbientAuditContext,
} from "./services/ambientAuditContext";
import {
  flushCoalescedBackgroundAudits,
  pendingCoalescedBackgroundAuditCount,
} from "./lib/backgroundJobRunner";
import { sweepStaleRestoreArtifacts } from "./services/maintenanceService";
import { assertImageStoreStartupConfiguration } from "./lib/imageStore";
import { assertStorefrontOrderingReadiness } from "./services/storefrontTurnstile";
import { STOREFRONT_TURNSTILE_SCRIPT_ORIGIN } from "@shared/storefrontTurnstile";
import { awaitInventoryActivationRelease } from "./config/inventoryActivationBoot";

function isPortAvailable(port: number, host?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    const onListening = () => probe.close(() => resolve(true));
    probe.on("error", () => resolve(false));
    // المجسّ يفحص نفس واجهة الاستماع الفعلية — فحص wildcard بينما الربط على 127.0.0.1 يكذب في الاتجاهين.
    if (host) probe.listen(port, host, onListening);
    else probe.listen(port, onListening);
  });
}

async function findAvailablePort(
  startPort = 3000,
  host?: string,
): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port, host)) return port;
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

async function startServer() {
  const runtimeTopology = runtimeWorkerCounts();
  // فشل سريع: سرّ الجلسات مفقود/ضعيف ⇒ توكنات قابلة للتزوير. أوقف الإقلاع بدل العمل بثغرة.
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret || jwtSecret.length < 32) {
    logger.error(
      "JWT_SECRET مفقود أو أقصر من ٣٢ حرفاً — أوقفنا الإقلاع. اضبط قيمة عشوائية طويلة في .env (مثال: openssl rand -hex 32).",
    );
    process.exit(1);
  }

  // لا نُفعّل R2 ضمنياً أثناء بقاء الصور القديمة في MySQL، لكن إذا فُعّل السائق صراحةً
  // فيجب أن يكون عقده كاملاً قبل فتح منفذ HTTP لا عند أول طلب صورة.
  assertImageStoreStartupConfiguration();

  // الطلب العام سطح كتابة مجهول: تفعيله بلا Siteverify كامل ممنوع قبل فتح منفذ HTTP.
  assertStorefrontOrderingReadiness();
  // مفاتيح Cloudflare التجريبية صالحة للاختبار فقط ولا يجوز أن تُقبل في عملية إنتاج.
  assertStorefrontProductionReadiness();
  const storefrontOrderingEnabled =
    process.env.STOREFRONT_ORDERING_ENABLED === "1";
  const storefrontTurnstileEnabled =
    storefrontOrderingEnabled ||
    process.env.STOREFRONT_TURNSTILE_ENABLED === "1";

  const isDev = process.env.NODE_ENV === "development";
  // إنتاج آمن افتراضياً: غياب HOST أو الربط العام العرضي يوقف الإقلاع قبل فتح المنفذ.
  // النشر المقصود على LAN/واجهة عامة يتطلب ALLOW_PUBLIC_BIND=1 صراحةً مع جدار ناري.
  const host = resolveListenHost({
    nodeEnv: process.env.NODE_ENV,
    host: process.env.HOST,
    allowPublicBind: process.env.ALLOW_PUBLIC_BIND,
  });
  if (runtimeTopology.split && !isLoopbackHost(host)) throw new Error("Split runtime requires loopback listeners");

  // Validate the connection budget before opening the HTTP port in split topology.
  if (runtimeTopology.split) validateDbConnectionBudget();
  await awaitInventoryActivationRelease({
    name: "erp-server",
    bundle: fileURLToPath(import.meta.url),
    readIdentity: async () => {
      const db = getDb();
      if (!db) throw new Error("INVENTORY_BOOT_DATABASE_MISSING");
      const [rows] = await db.execute(sql`SELECT DATABASE() AS databaseName, @@server_uuid AS serverUuid`);
      const row = (rows as unknown as Array<{ databaseName: string; serverUuid: string }>)[0];
      return { database: row.databaseName, serverUuid: row.serverUuid };
    },
  });

  const app = express();
  // يجب ضبطه قبل أول app.use: Express ينشئ الراوتر الداخلي عند أول middleware
  // ويجمّد قيمة caseSensitive حينها؛ الضبط اللاحق لا يغيّر الراوتر القائم.
  app.set("case sensitive routing", true);
  app.use(runtimeDrainBoundary());
  // alarabiya.online سطح العملاء فقط؛ لا يكفي تحويل React لأن API يظل قابلاً للوصول مباشرةً.
  // يُركَّب قبل محللات الجسم وtRPC كي يُرفض API الداخلي مبكراً وبلا عمل قاعدة بيانات.
  app.use(publicStorefrontHostBoundary);
  // Split clients never accept public work while isolated from the admin hub.
  app.use((req, res, next) => {
    if (webRuntimeRole() !== "public" || req.path === "/healthz") return next();
    const bridge = getBridgeStatus();
    if (bridge.mode !== "client" || !bridge.isConnectedToHub) {
      res.setHeader("Retry-After", "1");
      res.status(503).end();
      return;
    }
    next();
  });
  const server = createServer(app);
  // trust proxy مشروط: لا نثق برؤوس X-Forwarded-* إلا عند صحّة الإطار:
  //   - HOST=127.0.0.1 ⇒ خلف nginx/reverse-proxy موثوق (وضع الإنتاج على VPS).
  //   - TRUST_PROXY=1 ⇒ فلاج صريح للحالات غير القياسية (مثل تشغيل خلف بروكسي بمنفذ علني).
  // غير ذلك (واجهات عامة أو localhost للتطوير) ⇒ نُلغيها كي لا يُزوّر مهاجمٌ IP عبر X-Forwarded-For
  // فيُلتفّ على حدود المعدّل المبنية على IP في authRouter (recordIpFailure).
  //
  // ⚠️ عدد القفزات = 1 (لا القيمة المنطقية true): مع `true` يأخذ Express **أقصى يسار**
  // X-Forwarded-For (يتحكم بها العميل) كـreq.ip، فيتجاوز مهاجمٌ حدودَ المعدّل المبنية على IP
  // (count.auth PIN، auth.login، platformAdmin.login) بتدوير الترويسة في كل طلب — و
  // express-rate-limit يفهرس بـreq.ip. مع `1` يُطابق nginx واحداً ⇒ req.ip = IP العميل الحقيقي
  // كما يسجّله البروكسي ويُتجاهَل أي XFF محقون. (كانت 1 ثم صارت true بالخطأ في b757623.)
  // على VPS مشترك لا يكفي loopback وحده: أي عملية محلية تستطيع الاتصال بـ:3000 وتزوير
  // XFF متجاوزةً عدادات nginx. سرّ hop داخلي يثبت أن الطلب مرّ فعلاً عبر nginx.
  // حتى healthz يمرّ بالسر؛ nginx هو عميل الإنتاج الوحيد، وفحوص PM2 تستعمل النطاق العام.
  const requireInternalProxySecret =
    process.env.REQUIRE_INTERNAL_PROXY_SECRET ||
    (process.env.INTERNAL_PROXY_SECRET?.trim() ? "1" : "0");
  const trustProxy =
    process.env.TRUST_PROXY === "1" || isLoopbackHost(host) ? 1 : false;
  app.set("trust proxy", trustProxy);
  const workerInstanceId = nanoid(16);

  if (
    process.env.NODE_ENV === "production" &&
    requireInternalProxySecret === "1"
  ) {
    if (!isLoopbackHost(host)) {
      throw new Error(
        "REQUIRE_INTERNAL_PROXY_SECRET=1 يتطلب HOST=127.0.0.1 خلف reverse proxy.",
      );
    }
    const proxySecrets = readInternalProxySecrets(process.env);
    app.use((req, res, next) => {
      const supplied = req.get("x-internal-proxy-secret") ?? "";
      if (
        req.path === "/healthz" &&
        req.get("x-alroya-worker-probe") === "1" &&
        ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
          req.socket.remoteAddress ?? "",
        )
      ) {
        res.setHeader("x-alroya-worker-instance", workerInstanceId);
      }
      if (!matchesInternalProxySecret(supplied, proxySecrets)) {
        return res.status(403).send("forbidden");
      }
      next();
    });
  }

  app.use(createCloudflareAccessMiddleware());

  app.get(OWNER_RESTORE_STATUS_PATH, readOwnerRestoreStatus);
  app.use(ownerRestoreMaintenanceBoundary());

  // تسجيل بنيوي + معرّف لكل طلب (req.id) يُستعمل للربط في الأخطاء.
  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const id = nanoid(10);
        res.setHeader("x-request-id", id);
        return id;
      },
      // لا نضجّ السجلّ بطلبات الأصول الثابتة الناجحة.
      autoLogging: { ignore: (req) => req.url?.startsWith("/assets") ?? false },
    }),
  );

  // نطاقُ مرشّحات البصمة القديمة لكلّ طلب (idempotency.ts، ٣/٩/٢٦): يجعل جسرَ البصمات ما قبل
  // الإصلاح محلّياً للطلب فلا يطرح طلبٌ متزامن مرشّحَ طلبٍ آخر، ويموت مع الطلب.
  app.use((req, _res, next) =>
    runWithAmbientAuditContext(ambientAuditContextFromRequest(req), () =>
      runWithLegacyHashScope(next),
    ),
  );

  // حماية رؤوس HTTP. CSP مُفعَّل مع استثناء style-src unsafe-inline لـTailwind/SPA.
  // في وضع التطوير: 'unsafe-inline' + 'unsafe-eval' مطلوبان لـVite HMR و source maps.
  // في الإنتاج: نبقى على 'self' فقط (البنية المجمَّعة بلا inline scripts).
  app.use(
    helmet({
      crossOriginEmbedderPolicy: false,
      frameguard: { action: "deny" },
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: isDev
            ? [
                "'self'",
                "'unsafe-inline'",
                "'unsafe-eval'",
                "https://maps.googleapis.com",
                ...(storefrontTurnstileEnabled
                  ? [STOREFRONT_TURNSTILE_SCRIPT_ORIGIN]
                  : []),
              ]
            : [
                "'self'",
                "https://maps.googleapis.com",
                ...(storefrontTurnstileEnabled
                  ? [STOREFRONT_TURNSTILE_SCRIPT_ORIGIN]
                  : []),
              ],
          // ⚠️ `worker-src` **يجب** أن يُصرَّح: بغيابه يسقط إلى `script-src` الذي لا يسمح
          // بـ`blob:` ⇒ المتصفّح يحجب عامل عزل الخلفية (@imgly يعمل بـproxyToWorker)،
          // فيتدهور مسار القصّ المجّانيّ (CUT) بصمتٍ إلى FLATTEN — «معالجةٌ» لا تقصّ شيئاً.
          // أمسكه فحصٌ بصريّ لسجلّ المتصفّح، ولم تكشفه أيّ اختبارات (لا متصفّح فيها).
          // `blob:` هنا لا يُوسّع `script-src`: العمّال معزولون ولا يصلون DOM.
          workerSrc: ["'self'", "blob:"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", "data:", "blob:", "https:"],
          connectSrc: isDev
            ? [
                "'self'",
                "ws://localhost:*",
                "wss://localhost:*",
                "https://maps.googleapis.com",
                "https://*.googleapis.com",
                "https://*.ingest.sentry.io",
                "https://*.ingest.us.sentry.io",
                "https://*.ingest.de.sentry.io",
                ...(storefrontTurnstileEnabled
                  ? [STOREFRONT_TURNSTILE_SCRIPT_ORIGIN]
                  : []),
              ]
            : [
                "'self'",
                "https://maps.googleapis.com",
                "https://*.googleapis.com",
                "https://*.ingest.sentry.io",
                "https://*.ingest.us.sentry.io",
                "https://*.ingest.de.sentry.io",
                ...(storefrontTurnstileEnabled
                  ? [STOREFRONT_TURNSTILE_SCRIPT_ORIGIN]
                  : []),
              ],
          frameSrc: storefrontTurnstileEnabled
            ? [STOREFRONT_TURNSTILE_SCRIPT_ORIGIN]
            : ["'none'"],
          fontSrc: ["'self'", "data:", "https://fonts.gstatic.com"],
          mediaSrc: ["'self'", "blob:", "https://*.mp3quran.net", "https://*.everyayah.com"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
    }),
  );

  // توحيد Permissions-Policy وحجب ملفات النقطة (عدا /.well-known/) على البروكسي المحلي والمنافذ المباشرة
  // دون تكرار الترويسة على مضيفي Nginx السحابيين اللذين يضيفانها عند الحافة.
  const CLOUD_NGINX_MANAGED_HOSTS = new Set([
    "alarabiya.online",
    "www.alarabiya.online",
    "erp.alarabiya.online",
  ]);
  const devProjectFsPrefix = `/@fs/${path.resolve(import.meta.dirname, "..").replace(/\\/g, "/").replace(/^\/+/, "")}/`;
  app.use((req, res, next) => {
    const reqHost = (req.hostname || "").trim().toLowerCase();
    if (
      !CLOUD_NGINX_MANAGED_HOSTS.has(reqHost) &&
      !res.getHeader("Permissions-Policy")
    ) {
      res.setHeader(
        "Permissions-Policy",
        "camera=(self), microphone=(), geolocation=(self), payment=(), usb=(self)",
      );
    }
    const reqPath = req.path || "";
    let decodedPath = reqPath;
    try {
      decodedPath = decodeURIComponent(reqPath);
    } catch {
      return res.status(400).end();
    }
    const isAllowedDevViteFs =
      isDev &&
      process.env.SANDBOX_STATIC !== "1" &&
      decodedPath.startsWith(devProjectFsPrefix) &&
      !decodedPath.includes("..") &&
      !/(?:^|\/)(?:\.env(?:\.|$)|\.git(?:\/|$)|[^/]+\.(?:crt|pem|key)$)/i.test(
        decodedPath.slice(devProjectFsPrefix.length),
      );
    if (!isAllowedDevViteFs && (/\/\./.test(reqPath) || /\/\./.test(decodedPath))) {
      return res.status(403).end();
    }
    next();
  });

  // CORS يُفعَّل فقط عند ضبط أصول مسموحة (التشغيل أحادي الأصل لا يحتاجه).
  const origins = (process.env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (origins.length > 0) {
    app.use(cors({ origin: origins, credentials: true }));
  }

  // ردّ 429 موحَّد لكل محدِّدات المعدّل: على /api/trpc بغلاف tRPC الذي يفهمه العميل
  // (وإلا رمى «Unable to transform response from server» فحجب السبب الحقيقي عن
  // المستخدم — علّة دخول اللوحي ٤/٧)، وعلى بقية الأسطح `{error}` كما كانت.
  const rateLimitHandler = trpcAwareRateLimitHandler;

  // حدود express-rate-limit الافتراضية تستعمل MemoryStore داخل **هذا العامل فقط**.
  // في الإنتاج العنقودي لا نعاملها كسقف عالمي: nginx أمام المنفذ المحلي هو المرجع
  // المشترك لكل عمال PM2 (أنطقة auth/recovery/restore/webhooks في deploy/nginx-*).
  // نبقي هذه الحدود دفاعاً ثانوياً إذا وصل طلب داخلي أو أخطأ إعداد الحافة؛ أمّا قفل
  // الحساب الموجود في قاعدة البيانات فهو المشترك لكل العمال لمحاولات حساب معروف.

  // ── الحدّ العام لكل IP (جذر إصلاح توقّف الذروة، ٨/٨/٢٠٢٦) ──────────────────────────────────
  // كل أجهزة المتجر (٧ كاشيرات + بوابة العدّ + كل الموظفين والحسابات) خلف **IP عام واحد**؛ الحدّ
  // القديم (١٠٠٠/١٥د) كان يخنق هذا الـIP المشترك فتُستنزَف حصّته عند الذروة ⇒ كلّ طلبٍ لاحق (مسح
  // باركود/تحميل صفحة) يُردّ 429، ثم تنزلق نافذة الـ١٥د فيتعافى ثم ينهار (نمط «يعود ويتوقف»).
  //
  // الإصلاح: **حدٌّ سخيٌّ لكل IP** (env-tunable) يتّسع لذروة المتجر كلّها بهامش واسع. نُبقيه على
  // req.ip (المفتاح = عناوين IP، **محدود العدد** ⇒ آمنٌ للذاكرة، ويصمد كمصدٍّ حتى لو دُوِّرت
  // الكوكيّات — لا نُفهرِس بكوكي جلسةٍ غير مُتحقَّق منها فيُفتَح باب إغراقٍ عالي التعدّد بلا سقف).
  // خطّ دفاع الذروة الحقيقيّ **أماميّ** (nginx ٥٠ط/ث/IP + Cloudflare)؛ وهذا MemoryStore
  // لكل عامل حاجزٌ احتياطيّ ضدّ
  // حلقة عميلٍ جامحة. النموّ: أجهزة المتجر تتقاسم IP واحداً ⇒ ارفع RATE_LIMIT_MAX عند التوسّع؛
  // وعملاء المتجر الإلكترونيّ كلٌّ بـIP مستقلّ ⇒ يتوزّعون طبيعياً.
  app.use(
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: Number(process.env.RATE_LIMIT_MAX ?? 12000),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      handler: rateLimitHandler("محاولات كثيرة، انتظر قليلاً ثم أعد المحاولة."),
      // تخطّي: (١) الأصول المُجزّأة (immutable، تُخبَّأ) — فتح صفحة يجلب عشرات الحُزَم دفعةً؛ (٢)
      // /api/webhooks — مزوّدون خارجيون (Meta) بمعدّل مستقلّ، أمنُها HMAC لا الحدّ؛ (٣) تصفّح
      // الصفحات (GET غير /api) يُقدَّم قشرة SPA الثابتة ⇒ لا يُحجَب تحميل التطبيق أبداً — **عدا
      // /healthz** الذي يفحص القاعدة (SELECT 1) فيبقى محدوداً كي لا يستنزف مراقبٌ مُساء ضبطُه
      // اتصالات القاعدة.
      skip: (req) =>
        req.path.startsWith("/assets/") ||
        req.path.startsWith("/api/webhooks") ||
        (req.method === "GET" &&
          req.path !== "/healthz" &&
          !req.path.startsWith("/api")),
    }),
  );

  if (process.env.NODE_ENV !== "development") {
    app.use(
      createRuntimeStaticAssets(path.resolve(import.meta.dirname, "public")),
    );
  }

  // ── حماية الحِمل الزائد (load shedding) بحارات أولوية ─────────────────────────────────
  // بعد حدّ المعدّل، قبل المعالجة الثقيلة: إن تشبّعت حلقة أحداث هذا العامل (تأخّرٌ > العتبة)
  // نتنازل عن الطلب بـ503 سريعاً بدل مراكمةٍ تُعلّق الجميع. ويُستثنى /healthz و/assets
  // و/api/webhooks. لكلّ عاملٍ مرقابه (per-worker).
  //
  // فحص معمارية الحمل ٣٠/٨/٢٦ — ثلاث حارات بدل عتبةٍ واحدة (requestPriority.ts):
  // «زوّار المتجر يُخفَّفون أولاً، والكاشير آخر مَن يسقط»: العتبة الواحدة كانت تُسقط
  // `sales.create` بـ503 أمام زبونٍ واقف حين يضغط زوّار المتجر — انقلاب أولوية تجارية.
  // critical = 5× العتبة (سقفٌ صلبٌ يبقى لحماية العملية)، storefront = 0.6× (يُخفَّف أولاً).
  // قيمة env تالفة = الافتراضي (لا تُعطَّل حارةٌ صامتاً بخطأ كتابة)؛ والصفر الصريح يُحترم
  // (للأساس = تعطيل الحارس كلّه، ولحارةٍ = لا حجب لها).
  const lagEnvValue = (name: string, fallback: number): number => {
    const raw = process.env[name];
    if (raw == null || raw.trim() === "") return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  const maxLagMs = lagEnvValue("EVENT_LOOP_MAX_LAG_MS", 500);
  const criticalMaxLagMs = lagEnvValue(
    "EVENT_LOOP_CRITICAL_MAX_LAG_MS",
    Math.round(maxLagMs * 5),
  );
  const storefrontMaxLagMs = lagEnvValue(
    "EVENT_LOOP_STOREFRONT_MAX_LAG_MS",
    Math.max(1, Math.round(maxLagMs * 0.6)),
  );
  const lagMonitor = startLagMonitor();
  let lastShedLogAt = 0;
  app.use(
    createOverloadGuard({
      lagMs: lagMonitor.lagMs,
      maxLagMs,
      skip: (req) =>
        req.path === "/healthz" ||
        req.path.startsWith("/assets/") ||
        req.path.startsWith("/api/webhooks") ||
        (process.env.NODE_ENV === "development" &&
          req.method === "GET" &&
          !req.path.startsWith("/api")),
      thresholdFor: (req) => {
        const effectiveHost = isPublicStorefrontRequest(req)
          ? "alarabiya.online"
          : req.hostname;
        const lane = classifyRequestLane(req.path, effectiveHost);
        if (lane === "critical") return criticalMaxLagMs;
        if (lane === "storefront") return storefrontMaxLagMs;
        return maxLagMs;
      },
      onShed: (req, res) => {
        // سجلّ مقنَّن (مرّة/٥ث) كي لا يُغرِق السجلّ تحت تشبّعٍ مستمرّ.
        const now = Date.now();
        if (now - lastShedLogAt > 5000) {
          lastShedLogAt = now;
          const effectiveHost = isPublicStorefrontRequest(req)
            ? "alarabiya.online"
            : req.hostname;
          logger.warn(
            {
              lagMs: Math.round(lagMonitor.lagMs()),
              path: req.path,
              lane: classifyRequestLane(req.path, effectiveHost),
            },
            "حماية الحِمل الزائد: تشبّع حلقة الأحداث — تنازلٌ عن طلبات (503).",
          );
        }
        res.setHeader("Retry-After", "3");
        const msg = "الخادم مشغولٌ جداً الآن — أعد المحاولة بعد لحظات.";
        if (isTrpcSurface(req)) {
          sendTrpcError(res, {
            httpStatus: 503,
            code: "INTERNAL_SERVER_ERROR",
            message: msg,
          });
        } else {
          res.status(503).json({ error: msg });
        }
      },
    }),
  );

  // HTTP compression (gzip/brotli) — مهم على الشبكات البطيئة (العراق).
  const defaultCompression = compression();
  const fastTrpcCompression = compression({
    level: 1,
    flush: zlib.constants.Z_SYNC_FLUSH,
    brotli: {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 1,
      },
    },
  } as compression.CompressionOptions);
  app.use((req, res, next) => {
    if (isTrpcSurface(req)) {
      const acceptEncoding = req.headers["accept-encoding"];
      if (typeof acceptEncoding === "string" && /\bgzip\b/i.test(acceptEncoding)) {
        req.headers["accept-encoding"] = "gzip";
      }
      return fastTrpcCompression(req, res, next);
    }
    return defaultCompression(req, res, next);
  });

  // حجم الجسم لكل المسارات (استثناءات /api/print/raw، /api/trpc الحجمية، وjson/urlencoded
  // العامّان يتخطّيان /api/webhooks) — مُستخرَجة إلى middleware/bodyParsers.ts (نقل حرفي صفري
  // السلوك) لتكون قابلة للاختبار بمعزل عن startServer الكامل (راجع الملف لتفصيل كل استثناء
  // وسبب وجوده، وسبب استثناء /api/webhooks تحديداً: express.raw() الخاص بـchannelWebhooks.ts
  // يحتاج Buffer خاماً كاملاً لتوقيع HMAC — json العام هنا كان يستهلك التدفّق أولاً فيُفسده).
  applyBodyParsers(app);

  // فحص صحّة للمراقبة/الحارس: يتأكّد أنّ القاعدة تستجيب مع تخزين مؤقت قصير (١٫٥ث)
  // وإخفاء تفاصيل العنقود والذاكرة عن العامّة خارج الفاحص الحلقي أو حساب المالك/الأدمن.
  let lastDbPingOkAt = 0;
  let inFlightDbPing: Promise<void> | null = null;
  app.get("/healthz", async (req, res) => {
    try {
      const db = getDb();
      if (!db) return res.status(503).json({ ok: false, db: "unconfigured" });
      const nowMs = Date.now();
      if (nowMs - lastDbPingOkAt > 1500) {
        if (!inFlightDbPing) {
          inFlightDbPing = db
            .execute(sql`SELECT 1`)
            .then(() => {
              lastDbPingOkAt = Date.now();
            })
            .finally(() => {
              inFlightDbPing = null;
            });
        }
        await inFlightDbPing;
      }
      const isLoopbackWorkerProbe =
        req.get("x-alroya-worker-probe") === "1" &&
        ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
          req.socket.remoteAddress ?? "",
        );
      let isPrivilegedCaller =
        isLoopbackWorkerProbe || process.env.NODE_ENV === "test";
      if (!isPrivilegedCaller && req.headers.cookie) {
        const ctx = await createContext({ req, res }).catch(() => null);
        isPrivilegedCaller = Boolean(
          ctx?.user && (ctx.user.isOwner || ctx.user.role === "admin"),
        );
      }
      if (!isPrivilegedCaller) {
        return res.json({
          ok: true,
          time: new Date().toISOString(),
        });
      }
      const mem = process.memoryUsage();
      const sseStats = sseManager.getStats();
      res.json({
        ok: true,
        time: new Date().toISOString(),
        metrics: {
          activeSubscribers: sseStats.activeConnections,
          memoryRssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
          heapTotalBytes: mem.heapTotal,
          externalBytes: mem.external,
          cpuUsage: process.cpuUsage(),
          runtimeRole: webRuntimeRole(),
          realtimeBridge: getBridgeStatus(),
          uptimeSeconds: Math.floor(process.uptime()),
          storefrontResources: storefrontResourceAdmission().snapshot(),
          storefrontCache: storefrontCacheResourceMetrics(),
        },
      });
    } catch (e) {
      logger.error({ err: e }, "healthz failed");
      res.status(503).json({ ok: false, db: "down" });
    }
  });

  // افحص المسار الخام قبل محددات المعدّل وقبل أن يفكّ tRPC percent-encoding. قبول `%2C` هنا
  // يجعل دفعة إجراءات تبدو طلباً واحداً للمحدد ثم تتحول إلى batch لاحقاً؛ لذلك أي ترميز أو
  // slash/حبيبة غير معيارية يُرفض fail-closed ولا يصل إلى أي عمل قاعدة أو عدّاد.
  app.use("/api/trpc", (req, res, next) => {
    if (!res.getHeader("Cache-Control")) {
      res.setHeader("Cache-Control", "no-store");
    }
    if (!parseCanonicalTrpcProcedures(req.path || "")) {
      return res.status(404).json({ error: "non-canonical tRPC path" });
    }
    next();
  });

  // حدّ صارم على تسجيل الدخول (حماية من تخمين كلمات المرور).
  // ٦/٧/٢٦: كان ١٠ طلبات/١٥د لكل IP **يَعُدّ الناجح والفاشل معاً** — وكل أجهزة المتجر خلف
  // راوتر واحد = IP عام واحد يتشارك الميزانية، فصباح عمل عادي (عدة أجهزة + جلسات ١٢ ساعة
  // تنتهي معاً) كان يُطلق 429 يُقرأ «قفل حساب». الآن: الفشل وحده يُحسب (skipSuccessfulRequests)
  // والافتراضي ٣٠ فشلاً/١٥د لكل IP — عدّاد التطبيق (شركة×IP، ٢٠/١٥د في authRouter) يبقى
  // خطّ الدفاع الأدقّ ويُطلق قبله برسالة أوضح + أثر تدقيق. سقف nginx `alroya_auth`
  // هو عدّاد IP المشترك بين عمال PM2؛ هذا المحدّد الذاكري دفاع ثانوي لكل عامل.
  app.use(
    "/api/trpc",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: Number(process.env.LOGIN_RATE_LIMIT_MAX ?? 30),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      skip: (req) => !req.path.includes("auth.login"),
      // لا نفعّل skipSuccessfulRequests هنا لأن دفعات tRPC (?batch=1) المختلطة قد تعيد HTTP 207 (<400) فتُعفى من العدّ (EDGE-03).
      skipSuccessfulRequests: false,
      handler: rateLimitHandler(
        "محاولات دخول كثيرة، انتظر ١٥ دقيقة ثم أعد المحاولة.",
      ),
    }),
  );

  // حدّ صارم على التحقق الثنائي (/api/trpc/auth.twoFactorVerify) لمنع تخمين رموز OTP/الاسترداد.
  // لا نفعّل skipSuccessfulRequests هنا لأن دفعات tRPC (?batch=1) قد تعيد HTTP 207/200 مع فشل داخلي.
  const authTwoFactorLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.TWO_FACTOR_RATE_LIMIT_MAX ?? 15),
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skip: (req) => !req.path.includes("auth.twoFactorVerify"),
    skipSuccessfulRequests: false,
    handler: rateLimitHandler(
      "محاولات تحقق ثنائي كثيرة، انتظر ١٥ دقيقة ثم أعد المحاولة.",
    ),
  });
  app.use("/api/trpc", authTwoFactorLimiter);

  // حدّ صارم على استهلاك رمز استعادة كلمة المرور (/api/trpc/auth.resetPasswordWithToken).
  const authPasswordRecoveryLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.PASSWORD_RECOVERY_RATE_LIMIT_MAX ?? 10),
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skip: (req) =>
      !req.path.includes("auth.resetPasswordWithToken") &&
      !req.path.includes("users.setPasswordDirect") &&
      !req.path.includes("users.issueInPersonResumeCode"),
    handler: rateLimitHandler(
      "محاولات استعادة كلمة المرور كثيرة، انتظر ١٥ دقيقة ثم أعد المحاولة.",
    ),
  });
  app.use("/api/trpc", authPasswordRecoveryLimiter);

  // مؤشرات البنرات/التحويل عامة وبلا هوية، لكنها كتابة؛ حدّ مستقل يمنع تضخيم
  // لوحة التسويق حتى مع دفعات tRPC أو سكربتات خارجية، من دون تعطيل التصفح الطبيعي.
  app.use(
    "/api/trpc",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: Number(process.env.STOREFRONT_ANALYTICS_RATE_LIMIT_MAX ?? 120),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      skip: (req) =>
        !req.path.includes("storefront.trackBanner") &&
        !req.path.includes("storefront.trackConversion"),
      handler: rateLimitHandler(
        "طلبات قياس كثيرة، انتظر قليلاً ثم أعد المحاولة.",
      ),
    }),
  );

  // حدّ استعلام أسعار الرفوف بالباركود (QR Shelf Price Lookup):
  // يمنع كشط الأسعار والتخمين الآلي المتسلسل (Scraping/Brute-force) — ٦٠ استعلاماً/دقيقة لكل IP.
  app.use(
    "/api/trpc",
    rateLimit({
      windowMs: 60 * 1000,
      limit: Number(process.env.SHELF_LOOKUP_RATE_LIMIT_MAX ?? 60),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      skip: (req) => !req.path.includes("storefront.shelfLookup"),
      handler: rateLimitHandler(
        "محاولات استعلام أسعار كثيرة بالباركود، انتظر دقيقة ثم أعد المحاولة.",
      ),
    }),
  );

  // حدّ صارم على دخول بوابة العدّ الخارجية (تخمين PIN) — فوق قفل المحاولات في القاعدة.
  app.use(
    "/api/trpc",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: Number(process.env.COUNT_RATE_LIMIT_MAX ?? 10),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      skip: (req) => !req.path.includes("count.auth"),
      handler: rateLimitHandler(
        "محاولات دخول كثيرة لبوابة العدّ، انتظر ١٥ دقيقة.",
      ),
    }),
  );

  // حدّ صارم على تفعيل جهاز الكشك الخارجي (تخمين رمز الجهاز) — رغم أنّ الرمز عشوائي 24 بايت.
  app.use(
    "/api/trpc",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: Number(process.env.KIOSK_RATE_LIMIT_MAX ?? 30),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      skip: (req) => !req.path.includes("kiosk.deviceLogin"),
      handler: rateLimitHandler(
        "محاولات كثيرة لتفعيل جهاز الكشك، انتظر قليلاً.",
      ),
    }),
  );

  // حدّ صارم على استمارة التقديم العامة (recruitment.submit) — إجراء بلا مصادقة على سطح عام
  // ⇒ حماية من الإغراق/السبام على جدول المتقدّمين.
  app.use(
    "/api/trpc",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: Number(process.env.RECRUIT_RATE_LIMIT_MAX ?? 8),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      skip: (req) => !req.path.includes("recruitment.submit"),
      handler: rateLimitHandler(
        "طلبات تقديم كثيرة، انتظر قليلاً ثم أعد المحاولة.",
      ),
    }),
  );

  // حدّ صارم على **كتابة البيع/عرض السعر** العلنية — كلاهما ينشئ عميلاً وصفوفاً بلا مصادقة.
  app.use(
    "/api/trpc",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: Number(process.env.STOREFRONT_ORDER_RATE_LIMIT_MAX ?? 20),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      skip: (req) =>
        !req.path.includes("storefront.createOrder") &&
        !req.path.includes("storefront.createQuoteRequest"),
      handler: rateLimitHandler(
        "طلبات أو عروض سعر كثيرة، انتظر قليلاً ثم أعد المحاولة.",
      ),
    }),
  );

  // حدّ صارم على تتبّع الطلب العلني (storefront.trackOrder) — تدقيق ٣/٨: رقم الطلب متسلسل
  // (`ORD-${100000+id}`) والعامل الثاني هاتفٌ شبه علنيّ ⇒ مهاجم يعرف هاتف الضحية يمسح مدى
  // `ORD-*` تحت الحدّ العام السخيّ (٦٠٠/١٥د) فيحصد سجلّ مشترياته (أصناف/أسعار/محافظة). حدّ
  // ضيّق خاص (نمط count.auth) يقفل التعداد دون تعطيل تتبّعٍ مشروع نادر لكل زبون.
  app.use(
    "/api/trpc",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: Number(process.env.STOREFRONT_TRACK_RATE_LIMIT_MAX ?? 20),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      skip: (req) =>
        !req.path.includes("storefront.trackOrder") &&
        !req.path.includes("storefront.labelSummary"),
      handler: rateLimitHandler(
        "محاولات تتبّع كثيرة، انتظر قليلاً ثم أعد المحاولة.",
      ),
    }),
  );

  app.use(
    "/api/trpc",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: Number(process.env.BARCODE_VERIFY_RATE_LIMIT_MAX ?? 60),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      skip: (req) => !req.path.includes("barcode.verify"),
      handler: rateLimitHandler(
        "محاولات تحقق رقمي كثيرة خلال فترة قصيرة، انتظر قليلاً ثم أعد المحاولة.",
      ),
    }),
  );

  app.use(
    "/api/trpc",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: Number(process.env.STOREFRONT_SENSITIVE_ACTION_RATE_LIMIT_MAX ?? 20),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      skip: (req) =>
        !req.path.includes("storefront.submitPublicProductReview") &&
        !req.path.includes("storefront.resolveLocationUrl"),
      handler: rateLimitHandler(
        "طلبات حسّاسة كثيرة خلال فترة قصيرة، انتظر قليلاً ثم أعد المحاولة.",
      ),
    }),
  );

  // حدّ صارم على رفع مرفقات التخصيص (حتى ٢م.ب لكل ملف) وطلبات حذف الحساب العلنية قبل حدّ التصفّح العام (٦٠٠/١٥د).
  app.use(
    "/api/trpc",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: Number(
        process.env.STOREFRONT_CUSTOMIZATION_UPLOAD_RATE_LIMIT_MAX ?? 24,
      ),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      skip: (req) =>
        !req.path.includes("storefront.uploadCustomizationAsset"),
      handler: rateLimitHandler(
        "عمليات رفع مرفقات تخصيص كثيرة، انتظر قليلاً ثم أعد المحاولة.",
      ),
    }),
  );

  app.use(
    "/api/trpc",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: Number(
        process.env.STOREFRONT_ACCOUNT_DELETION_RATE_LIMIT_MAX ?? 8,
      ),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      skip: (req) =>
        !req.path.includes("storefront.requestAccountDeletion"),
      handler: rateLimitHandler(
        "طلبات حذف حساب كثيرة، انتظر قليلاً ثم أعد المحاولة.",
      ),
    }),
  );

  // حدّ على سطح المتجر العلني (storefront.*) — قراءة آمنة بلا مصادقة على الإنترنت ⇒ حماية من
  // الكشط/الإغراق. سخيّ لأنه تصفّح (بطاقات + بحث + صفحة منتج) لكن مسقوف لكل IP.
  app.use(
    "/api/trpc",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: Number(process.env.STOREFRONT_RATE_LIMIT_MAX ?? 600),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      skip: (req) => !req.path.includes("storefront."),
      handler: rateLimitHandler(
        "طلبات كثيرة على المتجر، انتظر قليلاً ثم أعد المحاولة.",
      ),
    }),
  );

  // حماية CSRF (طبقة دفاع ثانية فوق sameSite:"strict").
  app.use("/api/trpc", csrfGuard);

  // حدّ صلب فوقي على الدفعات (tRPC batch link): يرفض الطلب إن حوى أكثر من حدّ تصاعدي على
  // إجراء عام واحد قبل وصوله للراوتر، فيقفل نمط تضخيم تجاوز حدّ المعدّل (نمط جذري ٥):
  // كان rateLimit يَعدّ HTTP requests لا الإجراءات؛ batch link يحشو عشرات النداءات في طلب واحد
  // فيسمح بـ٥٠ محاولة auth.login/count.auth/kiosk.deviceLogin/recruitment.submit/platformAdmin.login
  // ضمن طلب واحد قبل اصطدامه بحدّ المعدّل. الحدّ التالي للنقاط العامة الحرجة لا يسمح بأكثر من
  // نداء واحد لكلّ طلب HTTP، فحدّ المعدّل القائم يعمل بدقّته الحقيقية بلا تمييع.
  app.use("/api/trpc", (req, res, next) => {
    const path = req.path || "";
    if (hasOverfilledPublicSensitiveBatch(path)) {
      sendTrpcError(res, {
        httpStatus: 429,
        code: "TOO_MANY_REQUESTS",
        message: "لا يُسمح بحشو نقاط عامّة حسّاسة في دفعة واحدة.",
      });
      return;
    }
    next();
  });
  const runWithWorkDrain = (_req: express.Request, res: express.Response, next: express.NextFunction): Promise<void> =>
    runtimeWorkDrain.run(
      () =>
        new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            res.off("finish", done);
            res.off("close", done);
            resolve();
          };
          if (res.writableEnded || res.destroyed) {
            resolve();
            return;
          }
          res.once("finish", done);
          res.once("close", done);
          next();
        }),
    );
  const withWorkDrain: express.RequestHandler = (req, res, next) => {
    void runWithWorkDrain(req, res, next).catch(next);
  };

  app.use("/api/trpc", createStorefrontAdmission());
  app.use("/api/trpc", (req, res, next) => {
    void withStorefrontContextWork(req, async () => {
      await runWithWorkDrain(req, res, next);
    }).catch(next);
  });
  // الاستعلامات تُنقل بـPOST لتفادي حد عنوان Nginx؛ وmaxBatchSize يحدّ سطح هجوم batch إلى 20.
  // هذا يغيّر وسيلة نقل query فقط؛ نوع الإجراء وصلاحياته لا يتغيّران.
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext: (opts) => withStorefrontContextWork(opts.req, () => createContext(opts)),
      allowMethodOverride: true,
      maxBatchSize: 20,
    }),
  );
  // جسر الطباعة الصامتة (خارج tRPC): يستقبل بايتات ESC/POS من العميل ويرسلها للطابعة محلياً.
  // محمي بالمصادقة (كوكي الجلسة) + csrfGuard (فحص Origin) — دفاع عميق فوق sameSite:"strict"
  // لأن /raw و /test يغيّران الحالة (طباعة فعلية + قد يُشغّلان copy للمشاركة).
  app.use("/api/print", withWorkDrain, csrfGuard, printRouter());

  // صور المتجر كموارد HTTP مستقلّة (لا داخل JSON) — راجع رأس imageRoute.ts للقياس والسبب.
  app.use("/api/img", createPublicImageAdmission(), (req, res, next) => {
    void withStorefrontContextWork(req, async () => {
      await runWithWorkDrain(req, res, next);
    }).catch(next);
  }, createAdminPublicHttpBoundary(), imageRouter());

  // تنزيل النسخ الاحتياطية لجهاز المدير (GET stream، محمي بالمدير + مسار آمن).
  app.use(
    "/api/backups/restore-upload",
    rateLimit({
      windowMs: 60 * 60 * 1000,
      limit: Number(process.env.RESTORE_UPLOAD_RATE_LIMIT_MAX ?? 3),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      handler: rateLimitHandler(
        "محاولات استعادة كثيرة؛ انتظر قبل المحاولة التالية.",
      ),
    }),
  );
  app.use("/api/backups", withWorkDrain, csrfGuard, backupRouter());

  // وسائط واتساب الواردة (GET stream، خارج tRPC — نفس فلسفة /api/backups أعلاه): محمي بنفس
  // آلية المصادقة (كوكي الجلسة عبر getUserFromRequest داخل waMediaRouter نفسها، وإلا 401).
  app.use("/api/wa/media", withWorkDrain, waMediaRouter());

  // CVs are private binary documents: authenticated HR permission + vacancy
  // branch scope are rechecked on every GET, and the response is attachment-only.
  app.use("/api/hr/applicant-cv", withWorkDrain, jobApplicantCvRouter());

  // تصدير صور استوديو المنتجات — GET يبثّ ZIP للمدير المصادَق. خارج tRPC كي يقبله زرّ
  // التنزيل في المتصفح مباشرةً بلا JS إضافيّ. المصدر: `productImages` المعتمدة (APPROVED)
  // فقط — لا الأصل. كل صورةٍ باسم المنتج (وبديله عند وجوده). سقفٌ صارم ٢٠٠٠ صورة/نداء.
  app.use("/api/studio", withWorkDrain, studioExportRouter());

  // Webhooks خارِجية لِلقَنوات (شَريحة #5): WhatsApp/Instagram/Store.
  app.use(
    "/api/webhooks",
    rateLimit({
      windowMs: 60 * 1000,
      limit: Number(process.env.WEBHOOK_RATE_LIMIT_MAX ?? 300),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      handler: rateLimitHandler("طلبات كثيرة على الـwebhook، انتظر قليلاً."),
    }),
  );

  app.use("/api/webhooks", withWorkDrain, channelWebhooksRouter());
  app.use("/api/realtime", withWorkDrain, realtimeRouter);

  const preferredPort = parseInt(process.env.PORT || "3000", 10);
  // HOST حُسم وفُحص قبل إنشاء التطبيق؛ في الإنتاج لا يمرّ غيابه أو ربط غير loopback بلا opt-in.
  // في العنقود (cluster) يتشارك كل العمّال منفذاً واحداً عبر مقبض يوزّعه المعالج الرئيسيّ لـNode؛
  // فحص توفّر المنفذ المنفصل (findAvailablePort) يلتبس بمشاركة المقبض بين العمّال ⇒ نربط مباشرةً
  // على PORT. في fork (تطوير/عملية وحيدة) نُبقي الفحص: راحةُ التطوير + فشلٌ صريح في الإنتاج عند
  // تثبيت nginx على المنفذ.
  const clustered = isClustered();
  const port = clustered
    ? preferredPort
    : await findAvailablePort(preferredPort, host);
  if (!clustered && port !== preferredPort) {
    if (!isDev) {
      // nginx/العملاء مثبّتون على PORT — الانزياح الصامت يعني 502 صامتاً والتطبيق «online»؛ فشل صريح أوضح.
      logger.error(
        `المنفذ ${preferredPort} مشغول — أوقفنا الإقلاع بدل الانزياح الصامت (nginx مثبّت عليه).`,
      );
      process.exit(1);
    }
    logger.warn(`Port ${preferredPort} busy, using ${port} instead`);
  }
  const useDevVite =
    process.env.NODE_ENV === "development" && process.env.SANDBOX_STATIC !== "1";

  const attachErrorHandlers = () => {
    // معالج أخطاء Sentry (بعد المسارات، فقط إن فُعِّل).
    if (sentryEnabled) {
      Sentry.setupExpressErrorHandler(app);
    }

    // معالج أخطاء عام — يلتقط أي استثناء وصل للـExpress بدل إغراق السجلّ أو تعطّل الخادم.
    // على /api/trpc يرسل غلاف tRPC (وإلا رمى العميل «Unable to transform response from
    // server» — نفس فئة علّة دخول اللوحي): أخطاء body-parser تمرّ من هنا، وأقربها للواقع
    // جسم يتجاوز حدّ ١mb (صورة منتج base64) ⇒ 413 برسالة عربية بدل 500 غامض.
    app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
      logger.error({ err }, "unhandled express error");
      if (res.headersSent) return;
      const rawStatus = err as { status?: unknown; statusCode?: unknown } | null;
      const status =
        typeof rawStatus?.status === "number"
          ? rawStatus.status
          : typeof rawStatus?.statusCode === "number"
            ? rawStatus.statusCode
            : 500;
      const mapped =
        status === 413
          ? {
              httpStatus: 413,
              code: "PAYLOAD_TOO_LARGE" as const,
              message:
                "حجم الطلب كبير جداً — صغّر المرفق/الصورة ثم أعد المحاولة.",
            }
          : status >= 400 && status < 500
            ? {
                httpStatus: status,
                code: "BAD_REQUEST" as const,
                message: "طلب غير صالح.",
              }
            : {
                httpStatus: 500,
                code: "INTERNAL_SERVER_ERROR" as const,
                message: "خطأ داخلي في الخادم",
              };
      if (isTrpcSurface(req)) {
        sendTrpcError(res, mapped);
      } else {
        res.status(mapped.httpStatus).json({ error: mapped.message });
      }
    });
  };

  const adminPublicHttpBoundary = createAdminPublicHttpBoundary();
  app.use((req, res, next) => {
    if (webRuntimeRole() !== "admin" || !isPublicHttpWork(req)) return next();
    void withWorkDrain(req, res, () => adminPublicHttpBoundary(req, res, next));
  });
  app.use(sitemapRouter);
  if (!useDevVite) {
    // في الإنتاج نربط الملفات الثابتة ومعالج الأخطاء قبل فتح المنفذ كي لا تمرّ أي لحظة 404/502 عند الإقلاع.
    serveStatic(app);
    attachErrorHandlers();
  }

  // A split runtime must establish its hub role before accepting HTTP.
  if (runtimeTopology.split) await initRealtimeBridge();
  // Listen BEFORE attaching Vite: the API binds immediately and a slow Vite
  // startup never blocks the server from accepting requests.
  await new Promise<void>((resolve) =>
    host
      ? server.listen(port, host, () => resolve())
      : server.listen(port, () => resolve()),
  );
  logger.info(
    `Server running on http://${host ?? "localhost"}:${port}/ ${sentryEnabled ? "(Sentry on)" : ""}`,
  );

  // تهيئة الناقل الحلقي للعمليات اللحظية (Wave 0):
  // عامل 0 يشغّل Hub على 127.0.0.1:3009، وبقية العمال يتصلون كـ Client، مع fallback للذاكرة.
  if (!runtimeTopology.split) await initRealtimeBridge();

  // ── طبقة العمّال: الوظائف الخلفيّة تعمل في عاملٍ واحدٍ فقط ─────────────────────────────────
  // في العنقود تعمل عدّة نسخ من الخادم على النوى؛ لو بدأت كلٌّ منها الكنّاسات والكرون لتكرّر
  // الإرسال (واتساب/دفع) والمعالجة. أمّا جسر الحضور فله عملية PM2 مستقلة، لذا تُشغَّل هذه
  // في العامل رقم 0 فقط (أو العملية الوحيدة في fork) — راجع lib/clusterRole.ts. تُرفَع مقابض
  // الإيقاف للنطاق الخارجيّ ليستدعيها الإغلاق الرشيق بأمان أياً كان العامل.
  let stopMorningPushCron: (() => void) | null = null;
  let stopAppNotificationOutboxWorker: (() => Promise<void>) | null = null;
  let stopWebPushOutboxWorker: (() => void) | null = null;
  let stopDeliveryOutboxWorker: (() => void) | null = null;
  let stopProductStudioStagingWorker: (() => void) | null = null;
  let stopProductStudioNotificationWorker: (() => void) | null = null;
  let stopOnlineOrderExpirySweeper: (() => void) | null = null;
  let stopPurchaseIntegrityMonitor: (() => void) | null = null;
  let stopReconcileScheduler: (() => void) | null = null;
  let stopHybridImageOutboxWorker: (() => Promise<void>) | null = null;
  if (isBackgroundJobRunner()) {
    // Run startup writers only after this process successfully owns the hub.
    // A second admin0 during an unsafe overlapping start must fail before writes.
    void runtimeWorkDrain.run(() => sweepStaleRestoreArtifacts())
      .then((removed) => removed > 0 && logger.warn({ removed }, "restore.stale_artifacts.removed"))
      .catch((err) => logger.warn({ err }, "restore.stale_artifacts.sweep_failed"));
    // جدولة إشعار «برنامج اليوم» الصباحي (Web Push) — تُفعَّل فقط حين VAPID keys مُهيّأة في .env.
    // غيابها ⇒ الخدمة تُسجّل «disabled» وتصمت، لا انهيار (تعمل جميع بقية المسارات).
    const morningPush = await import("./services/morningPushScheduler");
    morningPush.startMorningPushCron();
    stopMorningPushCron = morningPush.stopMorningPushCron;

    // نوايا إشعارات المجال (المهام وغيرها): عامل عام مستقل؛ لا يعتمد تعافيها على عامل الاستوديو.
    const appNotifications = await import("./services/appNotificationOutboxWorker");
    appNotifications.startAppNotificationOutboxWorker();
    stopAppNotificationOutboxWorker = appNotifications.stopAppNotificationOutboxWorker;

    // كنّاس صندوق واتساب الصادر (waOutbox) — إرسال فعلي + إعادة محاولة بتراجع أسّي + إعادة محاولة
    // أحداث webhook الفاشلة (سباق ترتيب). لا cron في بيئة الاختبار (NODE_ENV=test).
    const { startWaOutboxSweeper } =
      await import("./services/whatsapp/outboxSweeper");
    startWaOutboxSweeper();

    // Web Push يمر بالطابور الدائم نفسه دلالياً: لا تضيع الرسالة عند عطل مؤقت في المزود.
    // (أُوقِف عاملا nativePushOutboxWorker وsuperAppPushWorker وstorefrontPushCampaignService بعد إزالة تطبيقات الهاتف)
    const webPush = await import("./services/webPushOutboxWorker");
    webPush.startWebPushOutboxWorker();
    stopWebPushOutboxWorker = webPush.stopWebPushOutboxWorker;

    // أحداث التوصيل: إشعارات أعضاء الشركة/السائقين من outbox ذرّي قابل لإعادة المحاولة.
    const {
      startDeliveryOutboxWorker,
      stopDeliveryOutboxWorker: stopDeliveryWorker,
    } = await import("./services/delivery/outboxWorker");
    startDeliveryOutboxWorker();
    stopDeliveryOutboxWorker = stopDeliveryWorker;

    // كنس كائنات رفع الاستوديو غير المرتبطة عبر جميع الشركات، على عامل الخلفية الوحيد.
    const studioStaging = await import("./services/productStudioStagingWorker");
    studioStaging.startProductStudioStagingWorker();
    stopProductStudioStagingWorker =
      studioStaging.stopProductStudioStagingWorker;

    // تنبيهات مواعيد الاستوديو: عامل 0 فقط، كل خمس دقائق، ومفاتيح الحدث تمنع التكرار.
    const studioNotifications =
      await import("./services/productStudioNotificationWorker");
    studioNotifications.startProductStudioNotificationWorker();
    stopProductStudioNotificationWorker =
      studioNotifications.stopProductStudioNotificationWorker;

    // ش٢ (ق٤): كنّاس مسوّدات المحطة — يطوي الفارغة المنقضية (٢٤س بلا نشاط) ليلاً وعلى الإقلاع؛
    // **لا يمسّ المموّلة أبداً** (المال في receipts — I14). لا cron في بيئة الاختبار.
    if (process.env.NODE_ENV !== "test") {
      const { sweepExpiredDrafts } = await import("./services/reception");
      const { expireStaleIntents } = await import("./services/digitalCards/intentService");
      const { purgeExpiredUnattachedCustomizationAssets } = await import(
        "./services/storefrontCustomizationAssetService"
      );
      const { withTx } = await import("./services/tx");
      const { runBackgroundJob } = await import("./lib/backgroundJobRunner");
      const cron = (await import("node-cron")).default;
      const inFlightInlineCrons = new Set<string>();
      const guardInlineJob = (jobName: string, run: () => Promise<unknown>) => {
        if (inFlightInlineCrons.has(jobName)) {
          logger.warn({ jobName }, "cron.inline.overlap_skipped");
          return;
        }
        inFlightInlineCrons.add(jobName);
        void run()
          .catch((err) => {
            logger.warn({ err, jobName }, "cron.inline.failed");
          })
          .finally(() => {
            inFlightInlineCrons.delete(jobName);
          });
      };
      guardInlineJob("reception_draft_sweep", () =>
        runBackgroundJob("reception_draft_sweep", sweepExpiredDrafts),
      );
      guardInlineJob("storefront_customizer_orphan_purge", () =>
        runBackgroundJob("storefront_customizer_orphan_purge", () =>
          purgeExpiredUnattachedCustomizationAssets(),
        ),
      );
      cron.schedule(
        "15 1 * * *",
        () =>
          guardInlineJob("reception_draft_sweep", () =>
            runBackgroundJob("reception_draft_sweep", sweepExpiredDrafts),
          ),
        { timezone: "UTC" },
      );
      cron.schedule(
        "20 * * * *",
        () =>
          guardInlineJob("storefront_customizer_orphan_purge", () =>
            runBackgroundJob("storefront_customizer_orphan_purge", () =>
              purgeExpiredUnattachedCustomizationAssets(),
            ),
          ),
        { timezone: "UTC" },
      );
      cron.schedule(
        "*/5 * * * *",
        () =>
          guardInlineJob("digital_card_intent_expiry", () =>
            runBackgroundJob("digital_card_intent_expiry", () =>
              withTx((tx) => expireStaleIntents(tx)),
            ),
          ),
        { timezone: "UTC" },
      );
    }

    // كنّاس الحجوزات المنتهية (١٢/٨) — كلّ ٥ دقائق UTC. الفحص الكسول في list/get لا يكفي:
    // لو لم يفتح أحدٌ شاشة الحجوزات لأيّام، تبقى المنتهية ACTIVE وتحبس مخزوناً بلا داعٍ.
    // شكوى المالك «الحجز يبقى نشطاً بعد الانقضاء» تُغلَق فقط بالكنس المستقلّ عن المستخدم.
    const { startReservationsSweeper } =
      await import("./services/reservations/sweeper");
    startReservationsSweeper();

    // انتهاء حجز طلبات المتجر PENDING: العامل 0 وحده يلغي المستحقّ دورياً وبشكل idempotent.
    const onlineOrderExpiry =
      await import("./services/onlineOrderExpirySweeper");
    onlineOrderExpiry.startOnlineOrderExpirySweeper();
    stopOnlineOrderExpirySweeper =
      onlineOrderExpiry.stopOnlineOrderExpirySweeper;

    // تدقيق جنائي يومي للمشتريات: قراءة GL فقط، فرعاً فرعاً، ويصدر ملخصاً منظماً في سجل
    // العامل. لا يصحح cache ولا يرحّل سنداً/قيداً، والعامل 0 يمنع تكراره في وضع cluster.
    const purchaseIntegrity =
      await import("./services/purchase/purchaseIntegrityMonitor");
    purchaseIntegrity.startPurchaseIntegrityMonitor();
    stopPurchaseIntegrityMonitor =
      purchaseIntegrity.stopPurchaseIntegrityMonitor;

    // Tier-2 #3 (٢٥/٨): جدولةُ التحقّق النقديّ الليليّ — قراءة فقط، تشغّل فحوصَ الاتّزان
    // الخمسة (عملاء/مورّدون/توصيل/مخزون/دفتر) وتُصدر ملخّصاً في السجلّ (WARN إن وُجد انحراف،
    // INFO إن لم يوجد). لا كتابةَ في جداول الأعمال ولا سنداتٍ ولا قيود.
    const reconcileScheduler =
      await import("./services/reconcileScheduler");
    reconcileScheduler.startReconcileScheduler();
    stopReconcileScheduler = reconcileScheduler.stopReconcileScheduler;

    const { startHybridImageOutboxWorker } =
      await import("./lib/imageStore");
    stopHybridImageOutboxWorker = startHybridImageOutboxWorker();

    logger.info(
      `الوظائف الخلفيّة بدأت على العامل ${process.env.NODE_APP_INSTANCE ?? "الوحيد"}.`,
    );
  } else {
    logger.info(
      `عامل ويب ${process.env.NODE_APP_INSTANCE} — تخطّى الوظائف الخلفيّة (تعمل على العامل 0).`,
    );
  }

  if (process.env.NODE_ENV !== "test" && webRuntimeRole() !== "admin") {
    setTimeout(() => {
      if (!runtimeWorkDrain.isAccepting) return;
      void runtimeWorkDrain.run(() => warmStorefrontPublicCaches());
    }, 1200).unref();
  }

  // إيقاف رشيق: SIGTERM (من PM2/خدمة Windows عند إعادة التشغيل) وSIGINT (Ctrl+C) ⇒ أغلق
  // الخادم والقاعدة برفق فلا تُبتر طلبات ولا تبقى اتصالات معلّقة عند انقطاع الكهرباء/الإقلاع.
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`received ${signal} — بدء الإغلاق الرشيق…`);
    // A bounded failure is explicit: never close bridge/pools or report success
    // before accepted promises settle. External hard kills remain outside this guarantee.
    const deadline = Date.now() + 10_000;
    runtimeWorkDrain.stopAccepting();
    storefrontResourceAdmission().stopAccepting();
    lagMonitor.stop();
    sseManager.closeAll();
    const listenerClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections?.();
    const force = setTimeout(() => {
      logger.warn("تجاوز مهلة الإغلاق (10ث) — خروج قسري.");
      process.exit(1);
    }, 10_000);
    try {
      const cron = (await import("node-cron")).default;
      for (const task of Array.from(cron.getTasks().values())) await task.stop();
      stopMorningPushCron?.();
      const appNotificationsStopped = stopAppNotificationOutboxWorker?.();
      stopWebPushOutboxWorker?.();
      stopDeliveryOutboxWorker?.();
      stopProductStudioStagingWorker?.();
      stopProductStudioNotificationWorker?.();
      stopOnlineOrderExpirySweeper?.();
      stopPurchaseIntegrityMonitor?.();
      stopReconcileScheduler?.();
      const hadHybridOutboxWorker = stopHybridImageOutboxWorker !== null;
      const hybridOutboxStopped = stopHybridImageOutboxWorker?.();
      await Promise.all([listenerClosed, appNotificationsStopped, hybridOutboxStopped]);
      await runtimeWorkDrain.wait(Math.max(1, deadline - Date.now())).catch((err) => {
        logger.warn({ err }, "انتهت مهلة تصريف الطلبات النشطة قبل الإغلاق؛ جارٍ متابعة تنظيف الموارد الحرجة");
      });
      if (hadHybridOutboxWorker) {
        const { HybridLocalR2ImageStore, getImageStore } = await import("./lib/imageStore");
        const store = getImageStore();
        if (store instanceof HybridLocalR2ImageStore) {
          const drainBudgetMs = Math.max(100, Math.min(3_000, deadline - Date.now()));
          await Promise.race([
            store.drainPendingOutbox(),
            new Promise<void>((resolve) => setTimeout(resolve, drainBudgetMs).unref()),
          ]).catch((err) => {
            logger.warn({ err }, "تعذّر استنزاف طابور Hybrid R2 Outbox بالكامل قبل الإغلاق");
          });
        }
      }
      await flushCoalescedBackgroundAudits();
      const remainingCoalescedAudits = pendingCoalescedBackgroundAuditCount();
      if (remainingCoalescedAudits > 0) {
        logger.warn(
          { remainingCoalescedAudits },
          "تبقّت دلاء تدقيق طوابير مجمّعة تعذّر تفريغها إلى القاعدة قبل الإغلاق",
        );
      }
      const { stopAndDrainAttendanceFolds } = await import("./services/hrDevices/attendanceFold");
      await stopAndDrainAttendanceFolds();
      const { drainPendingOutboxDispatches } = await import("./services/whatsapp/outboxService");
      const waDrainBudgetMs = Math.max(100, Math.min(3_000, deadline - Date.now()));
      await Promise.race([
        drainPendingOutboxDispatches(),
        new Promise<void>((resolve) => setTimeout(resolve, waDrainBudgetMs).unref()),
      ]).catch((err) => {
        logger.warn({ err }, "تعذّر استنزاف طابور واتساب الصادر قبل الإغلاق");
      });
      // Split requires peer ACK; legacy pre-ACK peers use a flushed TCP close only.
      await stopRealtimeBridge({ drain: true, timeoutMs: Math.max(1, deadline - Date.now()) });
      await closeDb({ permanent: true });
      clearTimeout(force);
      logger.info("أُغلق الخادم والقاعدة بسلام.");
      process.exit(0);
    } catch (e) {
      logger.error({ err: e }, "خطأ أثناء الإغلاق الرشيق");
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("unhandledRejection", (reason) => {
    logger.error({ err: reason }, "unhandled promise rejection captured");
  });

  if (useDevVite) {
    await setupVite(app, server);
    logger.info("Vite middleware attached (dev)");
    attachErrorHandlers();
  }

  // إبلاغ PM2 (`wait_ready: true`) بأن العامل جاهز فعلياً لقبول الترافيك بعد فتح المنفذ
  // وتهيئة الجسر والملفات الثابتة، ليبدأ الإغلاق الرشيق للعامل القديم بلا نافذة 502/503.
  if (typeof process.send === "function") {
    process.send("ready");
  }
}

startServer().catch((err) => {
  logger.error({ err }, "Failed to start server");
  process.exit(1);
});
