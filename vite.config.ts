import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { sentryVitePlugin } from "@sentry/vite-plugin";
import path from "node:path";
import fs from "node:fs";
import { storefrontRuntimeSources } from "./scripts/build-web.mjs";
import { defineConfig, loadEnv, type Plugin, type UserConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import {
  CHUNK_SIZE_WARNING_LIMIT_KB,
  chunkBudgetViolation,
  EXCEL_CHUNK_NAME,
  resolveViteEnvDir,
} from "./scripts/vite-build-contract.mjs";
import {
  storefrontApiNetworkMatcher,
  storefrontPrivateImageNetworkMatcher,
  storefrontPublicImageCacheMatcher,
} from "./scripts/storefront-pwa-contract.mjs";

const projectRoot = path.resolve(import.meta.dirname);

function scanTopLevelCssStatements(
  css: string,
  startIndex = 0,
  endIndex = css.length,
): Array<{ start: number; end: number; text: string }> {
  const statements: Array<{ start: number; end: number; text: string }> = [];
  let i = startIndex;

  while (i < endIndex) {
    while (i < endIndex && /\s/.test(css[i]!)) i++;
    if (i >= endIndex) break;

    if (css[i] === "/" && css[i + 1] === "*") {
      const commentStart = i;
      i += 2;
      while (i < endIndex && !(css[i] === "*" && css[i + 1] === "/")) i++;
      i = Math.min(endIndex, i + 2);
      statements.push({
        start: commentStart,
        end: i,
        text: css.slice(commentStart, i),
      });
      continue;
    }

    const stmtStart = i;
    let depth = 0;
    while (i < endIndex) {
      const ch = css[i]!;
      if (ch === "/" && css[i + 1] === "*") {
        i += 2;
        while (i < endIndex && !(css[i] === "*" && css[i + 1] === "/")) i++;
        i = Math.min(endIndex, i + 2);
        continue;
      }
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i++;
        while (i < endIndex) {
          if (css[i] === "\\") {
            i += 2;
            continue;
          }
          if (css[i] === quote) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "{") {
        depth++;
        i++;
        continue;
      }
      if (ch === "}") {
        depth = Math.max(0, depth - 1);
        i++;
        if (depth === 0) break;
        continue;
      }
      if (ch === ";" && depth === 0) {
        i++;
        break;
      }
      i++;
    }

    statements.push({
      start: stmtStart,
      end: i,
      text: css.slice(stmtStart, i),
    });
  }

  return statements;
}

/**
 * Splits compiled ERP CSS (`@layer utilities { ... }`) cleanly at a top-level
 * rule boundary into two balanced chunks while preserving 100% of Tailwind's
 * canonical rule order (preventing cross-chunk `@media` / shorthand regressions).
 */
export function splitCompiledErpUtilitiesCss(compiledCss: string): {
  part1: string;
  part2: string;
} {
  const topStatements = scanTopLevelCssStatements(compiledCss);
  const innerUtilityRules: string[] = [];
  const prefixStatements: string[] = [];
  const suffixStatements: string[] = [];
  let seenUtilitiesBlock = false;

  for (const stmt of topStatements) {
    const trimmed = stmt.text.trim();
    if (/^@layer\s+utilities\b[\s{]/.test(trimmed) && trimmed.endsWith("}")) {
      seenUtilitiesBlock = true;
      const openBrace = stmt.text.indexOf("{");
      const closeBrace = stmt.text.lastIndexOf("}");
      const inner = scanTopLevelCssStatements(
        stmt.text,
        openBrace + 1,
        closeBrace,
      );
      for (const rule of inner) {
        if (rule.text.trim().length > 0) {
          innerUtilityRules.push(rule.text);
        }
      }
    } else if (!seenUtilitiesBlock) {
      prefixStatements.push(stmt.text);
    } else {
      suffixStatements.push(stmt.text);
    }
  }

  if (innerUtilityRules.length < 2) {
    return {
      part1: compiledCss,
      part2: "@layer properties;",
    };
  }

  const prefix = prefixStatements.join("");
  const suffix = suffixStatements.join("");
  const ruleByteLengths = innerUtilityRules.map((rule) =>
    Buffer.byteLength(rule),
  );
  const totalInnerBytes = ruleByteLengths.reduce((acc, b) => acc + b, 0);
  const suffixBytes = Buffer.byteLength(suffix);
  const targetPart1InnerBytes = Math.min(
    totalInnerBytes - 1,
    Math.floor((totalInnerBytes + suffixBytes) / 2),
  );

  let runningBytes = 0;
  let splitIndex = 1;
  for (let idx = 0; idx < ruleByteLengths.length - 1; idx++) {
    runningBytes += ruleByteLengths[idx]!;
    splitIndex = idx + 1;
    if (runningBytes >= targetPart1InnerBytes) break;
  }

  const sharedLayerHeader = prefix.includes("@layer properties")
    ? prefix
    : `@layer properties;${prefix}`;

  return {
    part1: `${sharedLayerHeader}@layer utilities{${innerUtilityRules.slice(0, splitIndex).join("")}}`,
    part2: `@layer properties;@layer utilities{${innerUtilityRules.slice(splitIndex).join("")}}${suffix}`,
  };
}

function normalizeCssModuleId(id: string): string {
  return id
    .split("?", 1)[0]!
    .replace(/\\/g, "/")
    .replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
}

function splitErpStylesForBuild(): Plugin {
  const erpCssPath = path
    .resolve(projectRoot, "client", "src", "erp.css")
    .replace(/\\/g, "/");
  const erpCssNorm = normalizeCssModuleId(erpCssPath);
  const erpVariantsNorm = normalizeCssModuleId(
    path.resolve(projectRoot, "client", "src", "styles", "erp-variants.css"),
  );
  let splitResult: { part1: string; part2: string } | null = null;

  return {
    name: "split-erp-styles-for-build",
    apply: "build",
    buildStart() {
      splitResult = null;
    },
    async transform(code, id) {
      const normId = normalizeCssModuleId(id);
      if (normId === erpCssNorm) {
        splitResult = splitCompiledErpUtilitiesCss(code);
        return { code: splitResult.part1, map: null };
      }
      if (normId === erpVariantsNorm) {
        if (!splitResult) {
          const resolved = await this.resolve(erpCssPath);
          await this.load({ id: resolved?.id ?? erpCssPath });
        }
        if (!splitResult) {
          this.error("ERP_CSS_SPLIT_SOURCE_NOT_LOADED");
        }
        return { code: splitResult.part2, map: null };
      }
      return null;
    },
  };
}

export const CSS_ASSET_BUDGET_BYTES = 300_000;

export function cssAssetBudgetViolation(output: {
  type?: string;
  fileName?: string;
  source?: string | Uint8Array;
}): string | null {
  if (output?.type !== "asset" || !output.fileName?.endsWith(".css")) {
    return null;
  }
  const source = output.source ?? "";
  const bytes =
    typeof source === "string" ? Buffer.byteLength(source) : source.byteLength;
  return bytes > CSS_ASSET_BUDGET_BYTES
    ? `CSS_BUDGET_EXCEEDED ${output.fileName}: ${bytes} > ${CSS_ASSET_BUDGET_BYTES}`
    : null;
}

function enforceBuildContracts(): Plugin {
  return {
    name: "enforce-build-contracts",
    apply: "build",
    generateBundle(_options, bundle) {
      for (const fileName of Object.keys(bundle)) {
        // استبعاد حزم ONNX WebGPU / JSEP (~24.71MB) غير المستخدمة كلياً؛ الاستوديو يعمل بوضع CPU فقط من /imgly-assets.
        if (/^assets\/ort[-.](?:wasm.*jsep|.*webgpu)/i.test(fileName)) {
          delete bundle[fileName];
        }
      }
      for (const output of Object.values(bundle)) {
        const violation =
          chunkBudgetViolation(output) ?? cssAssetBudgetViolation(output);
        if (violation) this.error(violation);
      }
    },
  };
}

const ERP_OFFLINE_SHELL_SOURCES = new Set([
  "index.html",
  "src/App.tsx",
  "src/erp.css",
  "src/styles/erp-variants.css",
  "src/pages/Login.tsx",
  "src/components/auth/LoginShowcase.tsx",
  "src/pages/PointOfSale.tsx",
  "src/pages/POS.tsx",
  "src/pages/PrintPOS.tsx",
  "src/pages/Reception.tsx",
  "src/pages/Returns.tsx",
  "src/pages/Storefront.tsx",
  "src/pages/ShelfPriceLookup.tsx",
  "src/lib/realtime/index.ts",
  "src/lib/realtime/financialQueries.ts",
]);

const ERP_OFFLINE_SHELL_NAMES = new Set([
  "App",
  "Login",
  "LoginShowcase",
  "PointOfSale",
  "POS",
  "PrintPOS",
  "Reception",
  "Returns",
  "Storefront",
  "ShelfPriceLookup",
]);

function resolveErpPrecacheAllowedAssets(outDir: string): Set<string> | null {
  const manifestPath = path.join(outDir, ".vite", "manifest.json");
  if (!fs.existsSync(manifestPath)) return null;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<
    string,
    { name?: string; src?: string; file?: string; css?: string[]; imports?: string[] }
  >;
  const visited = new Set<string>();
  const allowed = new Set<string>();
  const visit = (key: string) => {
    if (visited.has(key)) return;
    const entry = manifest[key];
    if (!entry) return;
    visited.add(key);
    if (entry.file) allowed.add(entry.file.replace(/^\.?\//, ""));
    for (const cssFile of entry.css ?? []) {
      allowed.add(cssFile.replace(/^\.?\//, ""));
    }
    for (const dep of entry.imports ?? []) {
      visit(dep);
    }
  };
  for (const [key, entry] of Object.entries(manifest)) {
    if (
      ERP_OFFLINE_SHELL_SOURCES.has(key) ||
      (entry.src && ERP_OFFLINE_SHELL_SOURCES.has(entry.src)) ||
      (entry.name && ERP_OFFLINE_SHELL_NAMES.has(entry.name))
    ) {
      visit(key);
    }
  }
  return allowed.size > 0 ? allowed : null;
}

function enforceSentryBuildContract(
  clientDsn: string,
  missing: string[],
): Plugin {
  return {
    name: "enforce-sentry-build-contract",
    apply: "build",
    buildStart() {
      if (clientDsn && missing.length > 0) {
        this.error(`SENTRY_CLIENT_BUILD_NOT_READY:${missing.join(",")}`);
      }
    },
  };
}

export default defineConfig(async ({ mode }): Promise<UserConfig> => {
  const storefront = process.env.WEB_BUILD_TARGET === "storefront";
  const publicSources: string[] = storefront
    ? await storefrontRuntimeSources(projectRoot)
    : [];
  const envDir = resolveViteEnvDir(process.env, projectRoot);
  const fileEnvironment = envDir === false ? {} : loadEnv(mode, envDir, "");
  const environment = { ...fileEnvironment, ...process.env };
  const clientSentryDsn = environment.VITE_SENTRY_DSN_CLIENT?.trim() ?? "";
  const sentryAuthToken = environment.SENTRY_AUTH_TOKEN?.trim() ?? "";
  const sentryOrg = environment.SENTRY_ORG?.trim() ?? "";
  const sentryProject = environment.SENTRY_PROJECT?.trim() ?? "";
  const sentryRelease = environment.SENTRY_RELEASE?.trim() ?? "";
  const missingSentryBuildValues = clientSentryDsn
    ? [
        ["SENTRY_AUTH_TOKEN", sentryAuthToken],
        ["SENTRY_ORG", sentryOrg],
        ["SENTRY_PROJECT", sentryProject],
        ["SENTRY_RELEASE", sentryRelease],
      ]
        .filter(([, value]) => !value)
        .map(([key]) => key)
    : [];
  const sentryUploadEnabled =
    !storefront &&
    clientSentryDsn.length > 0 &&
    missingSentryBuildValues.length === 0;

  return {
    plugins: [
      ...(storefront
        ? [
            {
              name: "storefront-release-boundary",
              enforce: "pre" as const,
              transform(code: string, id: string) {
                if (
                  normalizeCssModuleId(id) !==
                  normalizeCssModuleId(
                    path.join(projectRoot, "client/src/index.css"),
                  )
                )
                  return null;
                const sources = publicSources
                  .map((file) => `@source "${file.replace(/\\/g, "/")}";`)
                  .join("\n");
                return code
                  .replace(/^@source .*;\r?\n/gm, "")
                  .replace(
                    '@import "tailwindcss" source(none);',
                    `@import "tailwindcss" source(none);\n${sources}`,
                  );
              },
              writeBundle(options: { dir?: string }) {
                const directory = options.dir!;
                fs.renameSync(
                  path.join(directory, "storefront.html"),
                  path.join(directory, "index.html"),
                );
              },
            },
          ]
        : []),
      react(),
      tailwindcss(),
      splitErpStylesForBuild(),
      enforceBuildContracts(),
      VitePWA({
        // الإصدار الجديد يثبت في الخلفية ويبقى waiting. هذا السلوك يمنع خلط حزم
        // إصدارين ويصون الإدخال الجاري؛ PwaUpdateManager يطلب قرار الموظف ثم
        // يرسل SKIP_WAITING بعد حفظ لقطة استرداد محلية.
        registerType: "prompt",
        includeAssets: [
          "favicon.png",
          "apple-touch-icon.png",
          "icon-192.png",
          "icon-512.png",
        ],
        // PWA المتجر تحفظ قشرة /store فقط. بيانات المنتجات والأسعار والطلب تبقى شبكة فقط؛
        // لا ندّعي تشغيل التجارة كاملةً دون اتصال ولا نعيد صفحات ERP من fallback مخبّأ.
        workbox: {
          // حزمة القشرة المشتركة أكبر من 2MiB؛ الرفع يمنع إسقاط ملف واجهة لازم لفتح /store.
          maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
          cacheId: storefront ? "alarabiya-storefront" : "alarabiya-erp",
          // precache يشمل حزمة الإقلاع الفعليّة (assets/app-*.js) واعتمادات مسارات الأوفلاين
          // المعتمدة (/pos, /print-pos, /reception, /returns, /login, /store)، مع استبعاد أصول ML وExcelJS أدناه.
          globPatterns: ["index.html", "assets/*.{js,css}", "fonts/*.woff2"],
          // استبعاد أصول ML الضخمة من precache الـSW: wasm الخاصّ بـonnxruntime (يُجمَّع عبر @imgly،
          // ~24م.ب) + أصول @imgly المستضافة ذاتياً في /imgly-assets — تتجاوز سقف 5م.ب وتُحمَّل عند
          // الطلب (مسار CUT) لا من الـSW. بدونه يفشل بناء الإنتاج (vite-plugin-pwa). راجع
          // client/src/lib/imageStudio/README.md.
          globIgnores: [
            "**/ort-*.wasm",
            "**/ort*.mjs",
            "**/exceljs-*.js",
            "**/imgly-assets/**",
            ...(storefront
              ? []
              : [
                  "**/charts-*.js",
                  "**/*Report*-*.js",
                  "**/*Studio*-*.js",
                  "**/*Zakat*-*.js",
                  "**/Quran*-*.js",
                  "**/CommandPalette-*.js",
                ]),
          ],
          ...(storefront
            ? {}
            : {
                manifestTransforms: [
                  async (manifestEntries) => {
                    const outDir = path.resolve(projectRoot, "dist/public");
                    const allowedAssets = resolveErpPrecacheAllowedAssets(outDir);
                    if (!allowedAssets) {
                      return { manifest: manifestEntries, warnings: [] };
                    }
                    const filtered = manifestEntries.filter((entry) => {
                      const cleanUrl = entry.url.replace(/^\.?\//, "");
                      if (!cleanUrl.startsWith("assets/")) return true;
                      return allowedAssets.has(cleanUrl);
                    });
                    return { manifest: filtered, warnings: [] };
                  },
                ],
              }),
          // حقن معالج Web Push المخصَّص في SW المولَّد (دون التخلّي عن generateSW — يُبقي
          // آليّة autoUpdate وworkbox precache/runtimeCaching كما هي). الملف في public/ ⇒ يُنسَخ
          // إلى /push-handler.js حرفياً، فيصير مُتاحاً لـimportScripts داخل SW.
          importScripts: ["/pwa-update-worker.js", "/push-handler.js"],
          // تفعيل الإصدار الجديد لا يتم إلا برسالة SKIP_WAITING من الموظف. الإعداد
          // الافتراضي false يضيف مستقبل الرسالة الآمن في Workbox.
          skipWaiting: false,
          clientsClaim: false,
          cleanupOutdatedCaches: false,
          // عطّل directoryIndex الافتراضي ("index.html") في PrecacheRoute: كان يلتقط طلب الجذر "/"
          // (لوحة التحكم/الدخول في ERP) ويُعيد index.html القديم من precache متجاوزاً navigateFallbackAllowlist.
          directoryIndex: null,
          navigateFallback: "/index.html",
          // قشرة Storefront وحدها قابلة للفتح من precache. كل مسار آخر يحتاج الخادم.
          navigateFallbackAllowlist: [/^\/store(?:\/|$)/],
          runtimeCaching: [
            {
              // صور inventory/count/kiosk تعتمد على جلسة أو تكليف أو جهاز. يجب أن تصل إلى
              // بوابة الخادم كل مرة؛ CacheStorage لا يجوز أن يعيد رداً صادراً لمستخدم سابق.
              urlPattern: storefrontPrivateImageNetworkMatcher,
              handler: "NetworkOnly",
              options: {
                cacheName: storefront
                  ? "storefront-private-images-no-cache"
                  : "private-images-no-cache",
              },
            },
            {
              // الاستثناء المخبّأ محصور في نقاط الصور العامة المعلنة في imageRoute:
              // banner وproduct وcompany/:companyCode/product فقط. يحمل الرابط بصمة المحتوى.
              urlPattern: storefrontPublicImageCacheMatcher,
              handler: "CacheFirst",
              options: {
                cacheName: storefront
                  ? "storefront-store-images"
                  : "store-images",
                // ٣٠٠ مُدخَلاً (كان ١٢٠ حين كانت البنرات وحدها): صور المنتجات انضمّت ⇒ صفحةُ
                // كتالوجٍ واحدة تجلب حتى ٦٠ صورة، فسقفُ ١٢٠ يطرد صور البنرات بعد تصفّح صفحتين
                // (LRU) فتُجلَب من جديد ⇒ يُبطل نصف المكسب بصمت. والطرد يبقى مضبوطاً بالسقف والعمر.
                expiration: {
                  maxEntries: 300,
                  maxAgeSeconds: 60 * 60 * 24 * 60,
                }, // ٦٠ يوماً
                cacheableResponse: { statuses: [0, 200] },
              },
            },
            {
              // كل API آخر، بما فيه أي مسار صورة خاص جديد، شبكة فقط افتراضياً.
              urlPattern: storefrontApiNetworkMatcher,
              handler: "NetworkOnly",
              options: {
                cacheName: storefront
                  ? "storefront-api-no-cache"
                  : "api-no-cache",
              },
            },
            {
              urlPattern: ({ url }) => url.pathname.startsWith("/assets"),
              handler: "StaleWhileRevalidate",
              options: {
                cacheName: storefront
                  ? "storefront-static-assets"
                  : "erp-static-assets",
              },
            },
            ...(storefront
              ? []
              : [
                  {
                    urlPattern: ({
                      request,
                      url,
                    }: {
                      request: Request;
                      url: URL;
                    }) =>
                      request.mode === "navigate" &&
                      /^\/(?:pos|print-pos|reception|returns|login)?(?:\/|$)/.test(
                        url.pathname,
                      ),
                    handler: async ({ request }: { request: Request }) => {
                      try {
                        return await fetch(request);
                      } catch (err) {
                        const cacheNames = await caches.keys();
                        for (const name of cacheNames) {
                          if (name.includes("precache")) {
                            const cache = await caches.open(name);
                            const matched =
                              (await cache.match("/index.html", {
                                ignoreSearch: true,
                              })) ||
                              (await cache.match("index.html", {
                                ignoreSearch: true,
                              }));
                            if (matched) return matched;
                          }
                        }
                        throw err;
                      }
                    },
                  },
                ]),
          ],
        },
        manifest: {
          // Manifest identity already includes its origin. Keep the deployed ID so installed clients retain identity.
          id: "/store",
          name: "الرؤية العربية",
          short_name: "الرؤية العربية",
          description:
            "نظام إدارة أعمال الرؤية العربية والمكتبة للطباعة والقرطاسية والتجارة",
          lang: "ar",
          dir: "rtl",
          theme_color: "#1e4a63",
          background_color: "#fff8ef",
          display: "standalone",
          start_url: storefront ? "/store" : "/",
          // النطاق على الجذر لتمكين تثبيت PWA بهوية النظام كاملة (المتجر العام والنظام الإداري)،
          // مع بقاء navigation fallback محصوراً بـ /store فلا يُقدَّم ERP أوفلاين من كاش غير متصل.
          scope: "/",
          categories: ["business", "shopping"],
          icons: [
            {
              src: "/icon-192.png",
              sizes: "192x192",
              type: "image/png",
              purpose: "any",
            },
            {
              src: "/icon-512.png",
              sizes: "512x512",
              type: "image/png",
              purpose: "any",
            },
            {
              src: "/icon-512.png",
              sizes: "512x512",
              type: "image/png",
              purpose: "maskable",
            },
          ],
        },
      }),
      enforceSentryBuildContract(
        storefront ? "" : clientSentryDsn,
        missingSentryBuildValues,
      ),
      ...(sentryUploadEnabled
        ? [
            sentryVitePlugin({
              org: sentryOrg,
              project: sentryProject,
              authToken: sentryAuthToken,
              telemetry: false,
              release: {
                name: sentryRelease,
                inject: true,
                setCommits: false,
              },
              sourcemaps: {
                assets: "./dist/public/assets/**",
                filesToDeleteAfterUpload: "./dist/public/**/*.map",
              },
            }),
          ]
        : []),
    ],
    define: {
      "import.meta.env.VITE_SENTRY_RELEASE": JSON.stringify(
        sentryUploadEnabled ? sentryRelease : "",
      ),
    },
    resolve: {
      alias: {
        "@": path.resolve(projectRoot, "client", "src"),
        "@shared": path.resolve(projectRoot, "shared"),
      },
    },
    // مرشح النشر يرث VITE_* العامة صراحةً من المتحكّم، ولا يطلب من Vite قراءة
    // ملف إنتاج يحوي NODE_ENV وأسرار الخادم. التطوير المحلي يبقى على السلوك المعتاد.
    envDir,
    root: path.resolve(projectRoot, "client"),
    publicDir: path.resolve(projectRoot, "client", "public"),
    build: {
      // الخرائط لا تُولَّد إلا عندما يكون رفع Sentry كاملاً؛ hidden تمنع نشر رابطها في JS،
      // وfilesToDeleteAfterUpload يحذفها من artifact العام بعد نجاح الرفع.
      sourcemap: sentryUploadEnabled ? "hidden" : false,
      // بوابة artifact تستخدم مخطط Vite الرسمي لإغلاق imports الثابتة لقشرة Storefront.
      manifest: true,
      outDir: path.resolve(
        projectRoot,
        storefront ? "dist/storefront" : "dist/public",
      ),
      emptyOutDir: true,
      // ExcelJS حزمة تصدير اختيارية معزولة (~937KB). نرفع تحذير Vite العام لها فقط عملياً،
      // بينما enforceBuildContracts يبقي كل حزمة أخرى تحت 500KB وExcel تحت 950KB.
      chunkSizeWarningLimit: CHUNK_SIZE_WARNING_LIMIT_KB,
      rollupOptions: {
        input: path.resolve(
          projectRoot,
          storefront ? "client/storefront.html" : "client/index.html",
        ),
        output: {
          // اسمٌ مميز لدخول SPA يمنع glob قشرة PWA من التقاط أي chunk آخر اسمه index
          // (مثل مكتبة ماسح الباركود) لمجرد تشابه الاسم.
          entryFileNames: "assets/app-[hash].js",
          chunkFileNames(chunkInfo) {
            if (chunkInfo.name === "App") return "assets/erp-routes-[hash].js";
            return "assets/[name]-[hash].js";
          },
          manualChunks: (() => {
            let staticBootClosure: Set<string> | null = null;
            const getStaticBootClosure = (
              getModuleInfo: (moduleId: string) => {
                isEntry?: boolean;
                importedIds?: readonly string[];
              } | null,
              seedId: string,
            ): Set<string> => {
              if (staticBootClosure) return staticBootClosure;
              const visited = new Set<string>();
              const walk = (modId: string) => {
                if (visited.has(modId)) return;
                visited.add(modId);
                const info = getModuleInfo(modId);
                if (!info?.importedIds) return;
                for (const nextId of info.importedIds) {
                  walk(nextId);
                }
              };
              // Find entry module(s) if already loaded; always include main.tsx / storefront-main.tsx if present
              const seedInfo = getModuleInfo(seedId);
              if (seedInfo?.isEntry) walk(seedId);
              const entryPath = path
                .resolve(
                  projectRoot,
                  storefront
                    ? "client/src/storefront-main.tsx"
                    : "client/src/main.tsx",
                )
                .replace(/\\/g, "/");
              for (const candidate of [
                entryPath,
                path.resolve(projectRoot, "client/index.html").replace(/\\/g, "/"),
                path.resolve(projectRoot, "client/storefront.html").replace(/\\/g, "/"),
              ]) {
                if (getModuleInfo(candidate)) walk(candidate);
              }
              if (visited.size > 0) staticBootClosure = visited;
              return visited;
            };

            return function manualChunks(id, meta) {
              // Legacy permission dictionaries remain needed for untouched roles, but do not
              // belong in the account-sharing or application entry chunks.
              if (id.includes("/shared/atomicPermissionExtensions.ts"))
                return "permission-extensions";
              if (id.includes("/shared/atomicPermissions.ts"))
                return "legacy-permissions";
              // The ERP shell is reused by every operational page; isolate its common
              // dependencies instead of accumulating them in the SPA entry.
              // AppLayout is dynamically reached via lazy("./App") from BootstrapApp.
              if (
                id.includes("/client/src/lib/navVisibility.ts") ||
                id.includes("/client/src/lib/moduleRegistry.ts")
              )
                return "erp-navigation";
              // Isolate the ERP-only offline queue, crypto, PIN lock, and capture-proof engine
              // so erp-routes stays cleanly under the 500KB chunk budget without affecting storefront.
              // Keep lightweight connectivity.ts out so index.html never preloads Dexie/outbox.
              if (
                !storefront &&
                !id.includes("/client/src/lib/offline/connectivity.ts") &&
                (id.includes("/client/src/lib/offline/") ||
                  id.includes("/shared/offlineCaptureProof.ts"))
              )
                return "erp-offline";
              if (
                id.includes("/shared/operationPermissionCatalog.part1.generated")
              )
                return "operation-catalog-1";
              if (
                id.includes("/shared/operationPermissionCatalog.part2.generated")
              )
                return "operation-catalog-2";
              if (id.includes("/node_modules/zod/")) return "validation-vendor";
              // كل أيقونات lucide في حُزمة واحدة بدل ~٨٠ ملفاً صغيراً. كان كل أيقونة حُزمةً
              // منفصلة ⇒ كل صفحة تطلب عشرات ملفات الأصول دفعةً واحدة، فتُشبع خادم الأصول
              // (Express + compression على threadpool ٤ خيوط) وتتعلّق الطلبات على «جار التحميل».
              if (id.includes("node_modules/lucide-react")) return "icons";
              // الرسوم البيانية (~400KB) تُستعمل عند فتح لوحات التحليل فقط. عزل Recharts
              // يمنع ابتلاعها داخل حزمة صفحة الخزينة وتجاوز سقف 500KB لبقية الشاشات.
              if (id.includes("node_modules/recharts")) return "charts";
              // حزمة Excel ضخمة (~936KB) ومطلوبة فقط عند التصدير ⇒ افصلها كي لا تُثقل أي صفحة أخرى.
              if (id.includes("node_modules/exceljs")) return EXCEL_CHUNK_NAME;
              // حزم الحركة والتأثيرات البصرية المستقلة (framer-motion)
              if (
                id.includes("/node_modules/framer-motion/") ||
                id.includes("/node_modules/motion-dom/") ||
                id.includes("/node_modules/motion-utils/")
              )
                return "motion";
              // مكتبات البنية المشتركة تتغير بوتيرة أبطأ من شيفرة النظام. فصلها يقلل
              // حجم الحزمة الأساسية ويحافظ على كاش المتصفح عند نشر تعديلات الشاشات.
              if (
                id.includes("/node_modules/react/") ||
                id.includes("/node_modules/react-dom/") ||
                id.includes("/node_modules/scheduler/") ||
                id.includes("/node_modules/wouter/")
              )
                return "framework";
              if (
                id.includes("/node_modules/@tanstack/") ||
                id.includes("/node_modules/@trpc/") ||
                id.includes("/node_modules/superjson/") ||
                id.includes("/node_modules/decimal.js/")
              )
                return "data-client";
              if (
                id.includes("/node_modules/@radix-ui/") ||
                id.includes("/node_modules/@floating-ui/") ||
                id.includes("/node_modules/tailwind-merge/") ||
                id.includes("/node_modules/clsx/") ||
                id.includes("/node_modules/sonner/")
              )
                return "ui-vendor";
              if (id.includes("/node_modules/@sentry/")) return "observability";
              if (id.includes("/node_modules/dexie/")) return "offline-store";
              // Prevent Rollup from hoisting shared boot modules into lazy erp-offline chunks.
              if (
                !storefront &&
                !id.startsWith("\0") &&
                (id.includes("/client/src/") || id.includes("/shared/")) &&
                !id.endsWith(".css") &&
                !id.endsWith("/client/src/main.tsx") &&
                !meta.getModuleInfo(id)?.isEntry
              ) {
                const normId = id.split("?", 1)[0]!.replace(/\\/g, "/");
                const bootClosure = getStaticBootClosure(meta.getModuleInfo, normId);
                if (bootClosure.has(id) || bootClosure.has(normId)) {
                  return "boot-core";
                }
              }
            };
          })(),
        },
      },
    },
    server: {
      host: true,
      allowedHosts: ["localhost", "127.0.0.1"],
      ...(environment.VITE_API_PROXY_TARGET?.trim()
        ? {
            proxy: {
              "/api": {
                target: environment.VITE_API_PROXY_TARGET.trim(),
                changeOrigin: true,
                secure: true,
              },
            },
          }
        : {}),
      fs: {
        strict: true,
        deny: ["**/.*"],
      },
    },
  };
});
