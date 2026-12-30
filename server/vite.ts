import express, { type Express } from "express";
import fs from "fs";
import { type Server } from "http";
import { nanoid } from "nanoid";
import path from "path";
import {
  createServer as createViteServer,
  type InlineConfig,
  type UserConfig,
  type UserConfigFn,
} from "vite";
import viteConfig from "../vite.config";
import { injectStorefrontSeoMeta } from "./services/storefrontSeoMetaService";
import {
  runtimePublicRoot,
  createRuntimeFrontendAssets,
} from "./middleware/runtimeStaticAssets";
import { publicResourceHandler } from "./middleware/storefrontAdmission";
import { isPublicStorefrontHost } from "./middleware/publicStorefrontHost";

// The wildcard mount strips req.path. Match the SEO handler's original page/host.
const isStorefrontPage = (req: express.Request) => {
  const pathname = req.originalUrl.split("?", 1)[0];
  return (
    (pathname === "/" && isPublicStorefrontHost(req.get("host"))) ||
    pathname === "/store" ||
    pathname.startsWith("/store/")
  );
};

// Public catalog HTML without guest-specific query tokens is safe for short edge caching
// at Cloudflare while keeping browser `Cache-Control: no-cache` and per-request Worker CSP nonces.
const isCacheablePublicStorefrontHtml = (req: express.Request) => {
  if (req.method !== "GET" || !isPublicStorefrontHost(req.get("host")) || !isStorefrontPage(req)) {
    return false;
  }
  const queryIndex = req.originalUrl.indexOf("?");
  if (queryIndex < 0) return true;
  const params = new URLSearchParams(req.originalUrl.slice(queryIndex + 1));
  return !params.has("token") && !params.has("cartToken");
};

/**
 * **`vite.config.ts` يُصدّر دالّةً لا كائناً** (`defineConfig(({ mode }) => …)` — صار كذلك في
 * 9bc2c33d حين احتاج قراءة البيئة عبر `loadEnv`). ونشرُ دالّةٍ بـ`...` يُنتج **كائناً فارغاً**: الدوالّ بلا
 * خصائصَ قابلةٍ للتعداد. فكان خادمُ التطوير يفقد الإعداد كلَّه — وأهمُّه `root: client/`
 * ومُعرِّفا `@`/`@shared` — فيسقط `root` إلى مجلّد التشغيل ويصير `/src/main.tsx` مسارَ ملفٍّ
 * لا وجود له:
 *
 *     [vite] Pre-transform error: Failed to load url /src/main.tsx. Does the file exist?
 *
 * فتُخدَم `index.html` مكانَ الوحدة (MIME: text/html) ويبقى `#root` فارغاً — أي **`pnpm dev`
 * لا يعرض الواجهة إطلاقاً**. لا يكشفه `pnpm check` ولا `pnpm build` (البناء يقرأ الملفّ
 * بنفسه فيستدعي الدالّة صحيحةً)، ولا أيّ اختبار — العطبُ حصريٌّ في مسار الخادم التطويريّ.
 *
 * ⇒ نستدعيها حين تكون دالّةً بدل نشرها. و`command: "serve"` هي الحالة الصادقة هنا.
 */
async function resolveViteConfig(): Promise<UserConfig> {
  return typeof viteConfig === "function"
    ? await (viteConfig as UserConfigFn)({
        command: "serve",
        mode: process.env.NODE_ENV ?? "development",
      })
    : (viteConfig as UserConfig);
}

/**
 * **الحمولةُ الكاملة التي تُمرَّر إلى `createViteServer` — لا جزءٌ منها.**
 *
 * مُصدَّرةٌ ليختبرها الحارس ([`__tests__/devViteConfig.test.ts`](./__tests__/devViteConfig.test.ts)):
 * تصديرُ `resolveViteConfig` وحدَها **لا يكفي حارساً** — جرّبناه فبقي أخضرَ بعد إعادة العطب
 * حرفياً إلى `setupVite`، لأنّه كان يفحص المساعدَ لا ما يُمرَّر فعلاً. فالحارسُ يجب أن يقرأ
 * من الشيء الذي يُنفَّذ، وهذه الدالّة هي هو.
 *
 * ⇒ `setupVite` **لا يبني الإعداد بنفسه**: يستدعي هذه ويُمرّر ناتجَها كما هو.
 *
 * ⓘ **دمجُ #922:** أُصلح العطبُ نفسه على `main` مضمَّناً داخل `setupVite`. المنطقُ واحدٌ
 * حرفياً، وأُبقي هذا الشكلُ المُستخرَج لأنّه وحدَه يجعل الحارسَ يقرأ من المُنفَّذ.
 */
export async function buildDevServerConfig(
  server?: Server,
): Promise<InlineConfig> {
  const base = await resolveViteConfig();
  return {
    ...base,
    configFile: false,
    server: {
      ...base.server,
      proxy: undefined,
      middlewareMode: true,
      ...(server ? { hmr: { server } } : {}),
      allowedHosts: ["localhost", "127.0.0.1"],
    },
    appType: "custom",
  };
}

export async function setupVite(app: Express, server: Server) {
  const vite = await createViteServer(await buildDevServerConfig(server));

  // في وضع التطوير لا نريد أن يعترض sw.js قديم من بناء إنتاجي سابق طلبات Vite المحلية
  app.get("/sw.js", (_req, res) => {
    res
      .status(200)
      .set({
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      })
      .end(
        "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(ks=>Promise.all(ks.map(k=>caches.delete(k)))).then(()=>self.registration.unregister())));",
      );
  });

  app.use("/fonts", (_req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    next();
  });

  app.use(vite.middlewares);
  app.use(
    "*",
    publicResourceHandler(
      async (req, res, next) => {
        const url = req.originalUrl;
        try {
          const publicEntry =
            isPublicStorefrontHost(req.get("host")) &&
            !/^\/(?:login|account)(?:\/|$)/.test(
              req.originalUrl.split("?", 1)[0],
            );
          const clientTemplate = path.resolve(
            import.meta.dirname,
            "..",
            "client",
            publicEntry ? "storefront.html" : "index.html",
          );
          let template = await fs.promises.readFile(clientTemplate, "utf-8");
          template = template.replace(
            `src="/src/main.tsx"`,
            `src="/src/main.tsx?v=${nanoid()}"`,
          );
          template = await injectStorefrontSeoMeta(template, req);
          const page = await vite.transformIndexHtml(url, template);
          res.status(200).set({ "Content-Type": "text/html" }).end(page);
        } catch (e) {
          vite.ssrFixStacktrace(e as Error);
          next(e);
        }
      },
      2,
      undefined,
      isStorefrontPage,
    ),
  );
}

export function serveStatic(app: Express, distPathOverride?: string) {
  // In production the server is bundled to dist/index.js, so the client build
  // sits alongside it at dist/public.
  const distPath =
    distPathOverride ?? path.resolve(import.meta.dirname, "public");
  if (!fs.existsSync(distPath)) {
    console.error(
      `Build directory not found: ${distPath} — run "pnpm build" first.`,
    );
  }

  // الأصول المُجزّأة بالمحتوى (hash في اسم الملف) ثابتة أبداً ⇒ خبّئها سنة كاملة immutable.
  // كان express.static الافتراضي يضع Cache-Control: max-age=0 ⇒ المتصفّح يُعيد جلب كل حُزمة
  // عند كل تنقّل، فتنطلق عشرات الطلبات المتزامنة على كل صفحة وتُشبع خادم الأصول وتتعلّق
  // (السبب الجذري لتعليق «جار التحميل»). مع التخبئة: تُجلب مرّة واحدة ثم تُخدَم من المتصفّح.
  app.use(createRuntimeFrontendAssets(distPath));

  // بقية الملفات (index.html, sw.js, manifest, الأيقونات الجذرية) — لا تُخبَّأ طويلاً:
  // index.html و sw.js يجب إعادة التحقّق منهما كي يصل التحديث فور كل نشر.
  const staticHandlersByRoot = new Map<string, ReturnType<typeof express.static>>();
  const getRootStaticHandler = (root: string) => {
    const key = path.resolve(root);
    let handler = staticHandlersByRoot.get(key);
    if (!handler) {
      handler = express.static(key, {
        // index:false — وإلا قدّم static ملف index.html الخام للجذر `/` قبل معالج حقن SEO أدناه.
        // redirect:false — يمنع تحويل مسار وحدة الأصول الثابتة `/assets` إلى `/assets/` بسبب وجود مجلد dist/public/assets.
        index: false,
        redirect: false,
        setHeaders: (res, filePath) => {
          const lower = filePath.toLowerCase();
          if (lower.endsWith(".woff2")) {
            res.setHeader("Access-Control-Allow-Origin", "*");
            res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
            res.setHeader(
              "Cache-Control",
              "public, max-age=31536000, immutable",
            );
            return;
          }
          if (
            lower.endsWith(`${path.sep}sw.js`) ||
            lower.endsWith("/sw.js") ||
            lower.endsWith(`${path.sep}pwa-update-worker.js`) ||
            lower.endsWith("/pwa-update-worker.js") ||
            lower.endsWith(`${path.sep}push-handler.js`) ||
            lower.endsWith("/push-handler.js")
          ) {
            res.setHeader(
              "Cache-Control",
              "no-store, no-cache, must-revalidate",
            );
            res.setHeader("CDN-Cache-Control", "no-store");
            res.setHeader("Cloudflare-CDN-Cache-Control", "no-store");
            return;
          }
          res.setHeader("Cache-Control", "no-cache");
        },
      });
      staticHandlersByRoot.set(key, handler);
    }
    return handler;
  };
  app.use((req, res, next) =>
    getRootStaticHandler(runtimePublicRoot(req, distPath))(req, res, next),
  );

  // تخبئة قالب `index.html` بمفتاح المسار الحقيقي المُحال (`realpath`) + بصمة الملف (`mtimeMs`/`size`)
  // كي تُلغى قراءة الملف المتكرّرة دون تجميد النسخة القديمة عند تبديل رابط `.runtime/storefront-current`
  // أثناء تفعيل إصدار جديد أو التراجع عنه بدون إعادة تشغيل العمّال.
  const MAX_INDEX_HTML_CACHE_ENTRIES = 8;
  const indexHtmlCache = new Map<
    string,
    { mtimeMs: number; size: number; html: string }
  >();
  const readIndexHtml = async (indexPath: string): Promise<string> => {
    const resolvedPath = await fs.promises.realpath(indexPath);
    const stat = await fs.promises.stat(resolvedPath);
    const cached = indexHtmlCache.get(resolvedPath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      return cached.html;
    }
    const html = await fs.promises.readFile(resolvedPath, "utf-8");
    if (
      !indexHtmlCache.has(resolvedPath) &&
      indexHtmlCache.size >= MAX_INDEX_HTML_CACHE_ENTRIES
    ) {
      const oldestKey = indexHtmlCache.keys().next().value;
      if (oldestKey !== undefined) indexHtmlCache.delete(oldestKey);
    }
    indexHtmlCache.set(resolvedPath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      html,
    });
    return html;
  };

  app.use(
    "*",
    publicResourceHandler(
      async (req, res, next) => {
        try {
          const indexPath = path.resolve(
            runtimePublicRoot(
              {
                get: req.get.bind(req),
                path: req.originalUrl.split("?", 1)[0],
              },
              distPath,
            ),
            "index.html",
          );
          let html = await readIndexHtml(indexPath);
          html = await injectStorefrontSeoMeta(html, req);
          res.setHeader("Cache-Control", "no-cache");
          if (isCacheablePublicStorefrontHtml(req)) {
            res.setHeader(
              "Cloudflare-CDN-Cache-Control",
              "public, max-age=300, stale-while-revalidate=60, stale-if-error=600",
            );
          }
          res
            .status(200)
            .set({ "Content-Type": "text/html; charset=utf-8" })
            .end(html);
        } catch (e) {
          next(e);
        }
      },
      2,
      undefined,
      isStorefrontPage,
    ),
  );
}
