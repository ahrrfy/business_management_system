#!/usr/bin/env node
/**
 * Live Headless Browser E2E Scenarios + Strict /a11y-debugging & DOM Geometry Verifier
 * Runs exclusively against the isolated local sandbox (http://127.0.0.1:3020 / MySQL 3320).
 * Enforces WCAG 1.3.1 / 4.1.2 programmatic labels (placeholder is NEVER accepted as a label)
 * and fails exit code 1 on any orphaned input, nameless button, wrapped tablist, Dock overlap,
 * horizontal overflow, pageerror, or HTTP >= 500.
 */
import "dotenv/config";
import { chromium } from "@playwright/test";

const BASE_URL = "http://127.0.0.1:3020";

if (process.env.PORT !== "3020" || !String(process.env.DATABASE_URL ?? "").includes("3320")) {
  console.error("FAIL: Sandbox isolation guard rejected run (expected PORT=3020 and DB on 3320).");
  process.exit(1);
}

const adminUser = process.env.ADMIN_USERNAME || process.env.ADMIN_EMAIL || "admin";
const adminPass = process.env.ADMIN_PASSWORD || "";
if (!adminPass) {
  console.error("FAIL: Missing ADMIN_PASSWORD in isolated worktree .env.");
  process.exit(1);
}

async function runPageA11yAndGeometryAudit(page, label, theme) {
  await page.evaluate((mode) => {
    const root = document.documentElement;
    if (mode === "dark") {
      root.classList.add("dark");
      localStorage.setItem("theme", "dark");
    } else {
      root.classList.remove("dark");
      localStorage.setItem("theme", "light");
    }
  }, theme);
  await page.waitForTimeout(160);

  return await page.evaluate(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const globalChecks = {
      lang: document.documentElement.lang || "",
      dir: document.documentElement.dir || getComputedStyle(document.documentElement).direction,
      title: document.title || "",
      viewport: document.querySelector('meta[name="viewport"]')?.getAttribute("content") || "",
    };

    const viewportLocked = /user-scalable\s*=\s*no/i.test(globalChecks.viewport);
    const horizontalOverflowPx = Math.max(
      0,
      Math.round(document.documentElement.scrollWidth - window.innerWidth),
    );

    // 1. Strict Orphaned visible form inputs (/a11y-debugging snippet #1 — NO placeholder loophole!)
    const orphanedInputs = Array.from(document.querySelectorAll("input, select, textarea"))
      .filter((i) => {
        if (!isVisible(i)) return false;
        const type = (i.getAttribute("type") || "").toLowerCase();
        if (type === "hidden" || i.getAttribute("aria-hidden") === "true" || i.tabIndex === -1) return false;
        const hasFor = i.id && document.querySelector(`label[for="${CSS.escape(i.id)}"]`);
        const hasAria =
          i.getAttribute("aria-label") ||
          i.getAttribute("aria-labelledby") ||
          i.getAttribute("title");
        const wrapped = i.closest("label");
        return !hasFor && !hasAria && !wrapped;
      })
      .map((i) => ({
        tag: i.tagName,
        id: i.id,
        name: i.getAttribute("name") || "",
        type: i.getAttribute("type") || "",
        placeholder: (i.getAttribute("placeholder") || "").slice(0, 32),
      }));

    // 2. Nameless visible buttons (/a11y-debugging §4)
    const namelessButtons = Array.from(document.querySelectorAll("button"))
      .filter((b) => {
        if (!isVisible(b) || b.getAttribute("aria-hidden") === "true") return false;
        const text = (b.innerText || b.textContent || "").trim();
        const aria =
          b.getAttribute("aria-label") ||
          b.getAttribute("aria-labelledby") ||
          b.getAttribute("title") ||
          (b.id && document.querySelector(`label[for="${CSS.escape(b.id)}"]`)?.textContent?.trim()) ||
          b.closest("label")?.textContent?.trim();
        const imgAlt = b.querySelector("img[alt]")?.getAttribute("alt")?.trim();
        return !text && !aria && !imgAlt;
      })
      .map((b) => b.className.slice(0, 80));

    // 3. Single-row horizontal [role="tablist"] geometry check
    const wrappedTablists = [];
    for (const tl of document.querySelectorAll('[role="tablist"]')) {
      if (!isVisible(tl)) continue;
      if (tl.getAttribute("aria-orientation") === "vertical") continue;
      const tabs = Array.from(tl.querySelectorAll(':scope > [role="tab"], :scope > button[role="tab"]')).filter(isVisible);
      if (tabs.length <= 1) continue;
      const tops = tabs.map((t) => Math.round(t.getBoundingClientRect().top));
      const minTop = Math.min(...tops);
      const maxTop = Math.max(...tops);
      if (maxTop - minTop > 18) {
        wrappedTablists.push({
          ariaLabel: tl.getAttribute("aria-label") || tl.className.slice(0, 60),
          spreadPx: maxTop - minTop,
          tabCount: tabs.length,
        });
      }
    }

    // 4. SaveBar vs Mac Auto-Dock overlap check
    let saveBarDockOverlap = false;
    const saveBar = document.querySelector('[data-slot="save-bar"]');
    const autoDock = document.querySelector('[data-macos-auto-dock], [aria-label*="شريط الوصول السريع"]');
    if (saveBar && autoDock && isVisible(saveBar) && isVisible(autoDock)) {
      const a = saveBar.getBoundingClientRect();
      const b = autoDock.getBoundingClientRect();
      const overlapX = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
      const overlapY = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
      if (overlapX > 0 && overlapY > 0) saveBarDockOverlap = true;
    }

    return {
      globalChecks,
      viewportLocked,
      horizontalOverflowPx,
      orphanedInputs,
      namelessButtons,
      wrappedTablists,
      saveBarDockOverlap,
    };
  });
}

async function main() {
  const browser = await chromium.launch({
    executablePath: "/snap/bin/brave",
    args: ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
  });

  const pageErrors = [];
  const server5xx = [];
  const auditResults = [];
  const scenarioChecks = [];

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: "ar-IQ",
      reducedMotion: "reduce",
    });
    const page = await context.newPage();

    page.on("pageerror", (err) => {
      pageErrors.push(`${page.url()}: ${err.message}`);
    });
    page.on("response", (res) => {
      if (res.status() >= 500) {
        server5xx.push(`${res.status()} ${res.url()}`);
      }
    });

    // 1. Audit /login in Light & Dark + Keyboard Tab focus + Real Login
    await page.goto(`${BASE_URL}/login`, { waitUntil: "networkidle" });
    for (const theme of ["light", "dark"]) {
      const res = await runPageA11yAndGeometryAudit(page, "/login", theme);
      auditResults.push({ route: "/login", viewport: "1440x900", theme, ...res });
    }
    await page.keyboard.press("Tab");
    const focusedTagOnLogin = await page.evaluate(() => document.activeElement?.tagName || "");
    scenarioChecks.push({ name: "login_keyboard_tab_focus", ok: focusedTagOnLogin !== "BODY", detail: focusedTagOnLogin });

    await page.locator('input[autocomplete="username"], input[type="text"], input').first().fill(adminUser);
    await page.locator('input[type="password"]').first().fill(adminPass);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 15000 });
    await page.waitForLoadState("networkidle");
    scenarioChecks.push({ name: "real_sandbox_login", ok: true, detail: new URL(page.url()).pathname });

    // 2. Home Launchpad at 1440x900 and 1366x768 (Light & Dark)
    for (const [w, h] of [[1440, 900], [1366, 768]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.goto(`${BASE_URL}/`, { waitUntil: "networkidle" });
      for (const theme of ["light", "dark"]) {
        const res = await runPageA11yAndGeometryAudit(page, "/", theme);
        auditResults.push({ route: "/", viewport: `${w}x${h}`, theme, ...res });
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // 3. Spotlight Ctrl+K -> Print Studio Discoverability
    await page.goto(`${BASE_URL}/`, { waitUntil: "networkidle" });
    await page.keyboard.press("Control+k");
    const cmdInput = page.locator('input[cmdk-input], [data-slot="command-input"], [role="dialog"] input').first();
    await cmdInput.waitFor({ state: "visible", timeout: 5000 });
    await cmdInput.fill("استوديو المطبوعات");
    const studioItem = page.getByText("استوديو المطبوعات والهوية البصرية").first();
    await studioItem.waitFor({ state: "visible", timeout: 5000 });
    await studioItem.click();
    await page.waitForURL("**/print-studio**", { timeout: 10000 });
    await page.waitForLoadState("networkidle");
    scenarioChecks.push({ name: "spotlight_ctrl_k_to_print_studio", ok: page.url().includes("/print-studio"), detail: page.url() });

    // 4. Full Print Studio Interactive Canvas (@ 1366x768 Dark + reducedMotion) & Preview Scenarios
    await page.setViewportSize({ width: 1366, height: 768 });
    for (const theme of ["light", "dark"]) {
      const res = await runPageA11yAndGeometryAudit(page, "/print-studio (canvas)", theme);
      auditResults.push({ route: "/print-studio#canvas", viewport: "1366x768", theme, ...res });
    }
    const canvasTabSelected = await page
      .locator('[role="tab"]', { hasText: "كانفاس تصميم الفواتير التفاعلي" })
      .getAttribute("aria-selected");
    scenarioChecks.push({ name: "print_studio_default_canvas_mode", ok: canvasTabSelected === "true", detail: String(canvasTabSelected) });

    // 4a. @dnd-kit keyboard sensor reorder (Space + ArrowDown + Space)
    const orderBefore = await page.evaluate(() =>
      Array.from(document.querySelectorAll('button[title="اسحب لإعادة الترتيب"]')).map(
        (b) => b.parentElement?.querySelector("span")?.textContent?.trim() || "",
      ),
    );
    const dragHandle0 = page.locator('button[title="اسحب لإعادة الترتيب"]').first();
    await dragHandle0.focus();
    await page.keyboard.press("Space");
    await page.waitForTimeout(80);
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(80);
    await page.keyboard.press("Space");
    await page.waitForTimeout(120);
    const orderAfter = await page.evaluate(() =>
      Array.from(document.querySelectorAll('button[title="اسحب لإعادة الترتيب"]')).map(
        (b) => b.parentElement?.querySelector("span")?.textContent?.trim() || "",
      ),
    );
    scenarioChecks.push({
      name: "print_studio_dnd_keyboard_reorder",
      ok: orderBefore.length > 1 && JSON.stringify(orderBefore) !== JSON.stringify(orderAfter),
      detail: `${orderBefore[0]} -> ${orderAfter[0]}`,
    });

    // 4b. <select> ArrowDown non-hijack check
    const studioSelect = page.locator("select").first();
    if ((await studioSelect.count()) > 0 && (await studioSelect.isVisible())) {
      const selBlkBefore = await page.evaluate(
        () => document.querySelector(".border-sky-500.bg-sky-500\\/10 span")?.textContent?.trim() || "",
      );
      await studioSelect.focus();
      await page.keyboard.press("ArrowDown");
      await page.waitForTimeout(80);
      const selBlkAfter = await page.evaluate(
        () => document.querySelector(".border-sky-500.bg-sky-500\\/10 span")?.textContent?.trim() || "",
      );
      scenarioChecks.push({
        name: "print_studio_select_arrowdown_non_hijack",
        ok: selBlkBefore === selBlkAfter,
        detail: `${selBlkBefore} === ${selBlkAfter}`,
      });
    }

    // 4c. Floating stamp creation + keyboard resize + inline text edit a11y
    const addStampBtn = page.locator("button", { hasText: /ختم/ }).first();
    if ((await addStampBtn.count()) > 0 && (await addStampBtn.isVisible())) {
      await addStampBtn.click();
      await page.waitForTimeout(120);
      const resizeBtn = page.locator('button[aria-label^="تحجيم "]').first();
      if ((await resizeBtn.count()) > 0) {
        await resizeBtn.focus();
        await page.keyboard.press("ArrowRight");
        await page.waitForTimeout(80);
      }
      const stampNode = page.getByText("مكتبة العربية · معتمد").first();
      if ((await stampNode.count()) > 0) {
        await stampNode.dblclick();
        await page.waitForTimeout(100);
        const inlineAudit = await runPageA11yAndGeometryAudit(page, "/print-studio#floating-inline", "dark");
        auditResults.push({ route: "/print-studio#floating-inline", viewport: "1366x768", theme: "dark", ...inlineAudit });
        await page.keyboard.press("Escape");
      }
    }

    // Switch across available surface buttons in PrintCanvasEditor
    for (const surfaceLabel of ["فاتورة A4", "سند قبض/صرف", "كشف حساب", "ملصق باركود", "إيصال 80مم"]) {
      const btn = page.locator("button", { hasText: surfaceLabel }).first();
      if ((await btn.count()) > 0 && (await btn.isVisible())) {
        await btn.click();
        await page.waitForTimeout(100);
      }
    }

    // Switch to Document Preview Mode ("معاينة المستندات والملصقات")
    const previewModeTab = page.locator('[role="tab"]', { hasText: "معاينة المستندات والملصقات" });
    await previewModeTab.click();
    await page.waitForTimeout(260);
    for (const theme of ["light", "dark"]) {
      const res = await runPageA11yAndGeometryAudit(page, "/print-studio (preview)", theme);
      auditResults.push({ route: "/print-studio#preview", viewport: "1366x768", theme, ...res });
    }

    for (const docTabLabel of [
      "إيصال البيع الحراري",
      "تقرير إغلاق الوردية",
      "فتح الوردية (80مم)",
      "طلبية المتجر (80مم)",
      "بوليصة الشحن (80×120)",
    ]) {
      const t = page.locator('[role="tab"]', { hasText: docTabLabel }).first();
      await t.click();
      await page.waitForTimeout(200);
      const srcDoc = await page.locator('iframe[title="معاينة المطبوع"]').getAttribute("srcdoc");
      scenarioChecks.push({
        name: `print_preview_${docTabLabel}`,
        ok: Boolean(srcDoc && srcDoc.length > 100),
        detail: `html_len=${srcDoc?.length ?? 0}`,
      });
    }

    // 5. Inbox (/inbox) + NewConversationDialog modal a11y + Escape close
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${BASE_URL}/inbox`, { waitUntil: "networkidle" });
    for (const theme of ["light", "dark"]) {
      const res = await runPageA11yAndGeometryAudit(page, "/inbox", theme);
      auditResults.push({ route: "/inbox", viewport: "1440x900", theme, ...res });
    }
    const newConvBtn = page.locator("button", { hasText: "محادثة جديدة" }).first();
    if ((await newConvBtn.count()) > 0 && (await newConvBtn.isVisible())) {
      await newConvBtn.click();
      await page.waitForTimeout(180);
      const dialogVisible = await page.locator('[role="dialog"][aria-modal="true"]').isVisible();
      const modalAudit = await runPageA11yAndGeometryAudit(page, "/inbox#new-conv-modal", "dark");
      auditResults.push({ route: "/inbox#modal", viewport: "1440x900", theme: "dark", ...modalAudit });
      await page.keyboard.press("Escape");
      await page.waitForTimeout(140);
      const closedAfterEsc = !(await page.locator('[role="dialog"][aria-modal="true"]').isVisible());
      scenarioChecks.push({ name: "inbox_new_conv_dialog_a11y_and_esc", ok: dialogVisible && closedAfterEsc, detail: `open=${dialogVisible},esc=${closedAfterEsc}` });
    }

    // 6. Settings tab (/settings?tab=settings) SPA link to /print-studio check
    await page.goto(`${BASE_URL}/settings?tab=settings`, { waitUntil: "networkidle" });
    const settingsStudioLink = await page.locator('a[href="/print-studio"]').count();
    scenarioChecks.push({ name: "settings_spa_link_to_print_studio", ok: settingsStudioLink > 0, detail: `links=${settingsStudioLink}` });

    // 7. Real /crm?wing=marketing&tab=coupons -> PromotionBuilder ("المحرر الموحد") + LiveReceiptPreview 80mm thermal paper check (MANDATORY)
    await page.goto(`${BASE_URL}/crm?wing=marketing&tab=coupons`, { waitUntil: "networkidle" });
    await page.waitForTimeout(250);
    let thermalMounted = false;
    const openBuilderBtn = page.locator("button", { hasText: "المحرر الموحد" }).first();
    if ((await openBuilderBtn.count()) > 0 && (await openBuilderBtn.isVisible())) {
      await openBuilderBtn.click();
      await page.waitForTimeout(250);
      const receiptTabBtn = page.locator('[role="tab"], button', { hasText: "إيصال 80 مم" }).first();
      if ((await receiptTabBtn.count()) > 0 && (await receiptTabBtn.isVisible())) {
        await receiptTabBtn.click();
        await page.waitForTimeout(150);
      }
      const thermalPaper = page.locator('[data-print-paper="thermal-80mm"]');
      if ((await thermalPaper.count()) > 0 && (await thermalPaper.isVisible())) {
        thermalMounted = true;
        const btn250 = page.locator('[role="group"] button', { hasText: "250 ألف" }).first();
        if ((await btn250.count()) > 0) await btn250.click();
        const builderAudit = await runPageA11yAndGeometryAudit(page, "/crm?wing=marketing&tab=coupons#builder", "dark");
        auditResults.push({ route: "/crm?wing=marketing&tab=coupons#builder", viewport: "1440x900", theme: "dark", ...builderAudit });
        await page.keyboard.press("Escape");
        await page.waitForTimeout(120);
      }
    }
    scenarioChecks.push({
      name: "live_receipt_preview_thermal_80mm_dom",
      ok: thermalMounted,
      detail: thermalMounted ? "mounted_and_simulated" : "PromotionBuilder_not_mounted",
    });

    // 8. Comprehensive Real-Route Walkthrough across Phases 4–10 (including create forms, SaveBar Ctrl+S, & public surfaces)
    const domainRoutes = [
      "/settings",
      "/settings/integrations",
      "/users/new",
      "/roles/new",
      "/invoices",
      "/sales/new",
      "/quotations/new",
      "/returns",
      "/crm",
      "/customers/new",
      "/inventory",
      "/inventory?tab=cost-waves",
      "/products",
      "/products/new",
      "/categories",
      "/stocktakes",
      "/stocktakes/new",
      "/purchases",
      "/purchases/new",
      "/suppliers",
      "/suppliers/new",
      "/suppliers?tab=consignment-notes",
      "/treasury",
      "/vouchers/receipt/new",
      "/vouchers/payment/new",
      "/expenses/new",
      "/journal/new",
      "/card-account",
      "/statutory-accounting",
      "/zakat-sadaqah",
      "/period-lock",
      "/credit-approvals",
      "/year-end",
      "/reports",
      "/sales-report",
      "/hr",
      "/hr/employees/new",
      "/hr/recruitment",
      "/assets",
      "/assets/new",
      "/delivery",
      "/work-orders",
      "/catalog/image-studio",
      "/pos",
      "/print-pos",
      "/reception",
      "/store-admin",
      "/store",
      "/shelf-lookup",
      "/legal/delete-account",
      "/kiosk",
    ];

    for (const route of domainRoutes) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${BASE_URL}${route}`, { waitUntil: "networkidle", timeout: 25000 });
      await page.waitForTimeout(200);

      if (route === "/hr/employees/new") {
        const addEduBtn = page.locator("button", { hasText: "+ إضافة مؤهل" }).first();
        if ((await addEduBtn.count()) > 0 && (await addEduBtn.isVisible())) {
          await addEduBtn.click();
          await page.waitForTimeout(100);
        }
      }

      if (route === "/customers/new" || route === "/suppliers/new" || route === "/hr/employees/new") {
        await page.keyboard.press("Control+s");
        await page.waitForTimeout(120);
        const blockerVisible = await page.locator('[data-slot="save-bar"] [role="status"]').isVisible();
        scenarioChecks.push({
          name: `savebar_ctrl_s_blocker_${route}`,
          ok: blockerVisible,
          detail: `visible=${blockerVisible}`,
        });
      }

      for (const theme of ["light", "dark"]) {
        const res = await runPageA11yAndGeometryAudit(page, route, theme);
        auditResults.push({ route, viewport: "1440x900", theme, ...res });
      }
    }

    // 9. Dense 1366x768 single-row tab & table check across hubs
    for (const route of ["/inventory", "/inventory?tab=cost-waves", "/purchases", "/treasury", "/hr", "/delivery", "/work-orders"]) {
      await page.setViewportSize({ width: 1366, height: 768 });
      await page.goto(`${BASE_URL}${route}`, { waitUntil: "networkidle", timeout: 25000 });
      const res = await runPageA11yAndGeometryAudit(page, route, "dark");
      auditResults.push({ route, viewport: "1366x768", theme: "dark", ...res });
    }

    // 10. AnomalyWatch URL query hydration (?from=2026-12-01&to=2026-12-26) + D6 parity live check
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${BASE_URL}/reports/anomaly-watch?from=2026-12-01&to=2026-12-26`, {
      waitUntil: "networkidle",
      timeout: 25000,
    });
    const dateValues = await page.locator('input[type="date"]').evaluateAll((els) =>
      els.map((el) => el.value),
    );
    const urlHydratedOk =
      dateValues.includes("2026-12-01") && dateValues.includes("2026-12-26");
    scenarioChecks.push({
      name: "anomaly_watch_url_date_hydration",
      ok: urlHydratedOk,
      detail: `dates=${JSON.stringify(dateValues)}`,
    });
    for (const theme of ["light", "dark"]) {
      const res = await runPageA11yAndGeometryAudit(
        page,
        "/reports/anomaly-watch?from=2026-12-01&to=2026-12-26",
        theme,
      );
      auditResults.push({
        route: "/reports/anomaly-watch?from=2026-12-01&to=2026-12-26",
        viewport: "1440x900",
        theme,
        ...res,
      });
    }

    // 11. Banner Studio Dual-Agent Composer live open & audit (/store-admin?tab=banners)
    await page.goto(`${BASE_URL}/store-admin?tab=banners`, {
      waitUntil: "networkidle",
      timeout: 25000,
    });
    const openComposerBtn = page
      .locator("button")
      .filter({ hasText: /بنر جديد|تصميم بنر|إنشاء بنر/ })
      .first();
    let composerOpened = false;
    if ((await openComposerBtn.count()) > 0 && (await openComposerBtn.isVisible())) {
      await openComposerBtn.click();
      await page.waitForTimeout(300);
      composerOpened = true;
    }
    const bodyText = await page.locator("body").innerText();
    const dualAgentsVisible =
      composerOpened &&
      (bodyText.includes("وكيل") ||
        bodyText.includes("هدف الحملة") ||
        bodyText.includes("التصدير"));
    scenarioChecks.push({
      name: "banner_studio_dual_agents_live_composer",
      ok: dualAgentsVisible,
      detail: `opened=${composerOpened} dualAgentsVisible=${dualAgentsVisible}`,
    });
    for (const theme of ["light", "dark"]) {
      const res = await runPageA11yAndGeometryAudit(
        page,
        "/store-admin?tab=banners#composer",
        theme,
      );
      auditResults.push({
        route: "/store-admin?tab=banners#composer",
        viewport: "1440x900",
        theme,
        ...res,
      });
    }

    await context.close();
  } finally {
    await browser.close();
  }

  const failedScenarios = scenarioChecks.filter((s) => !s.ok);
  const overflowFailures = auditResults.filter((r) => r.horizontalOverflowPx > 2);
  const wrappedTabs = auditResults.filter((r) => r.wrappedTablists.length > 0);
  const orphanedInputPages = auditResults.filter((r) => r.orphanedInputs.length > 0);
  const namelessButtonPages = auditResults.filter((r) => r.namelessButtons.length > 0);
  const dockOverlaps = auditResults.filter((r) => r.saveBarDockOverlap);
  const missingLangOrTitle = auditResults.filter((r) => !r.globalChecks.lang || !r.globalChecks.title || r.viewportLocked);

  console.log("=== LIVE BROWSER E2E & STRICT /a11y-debugging SUMMARY ===");
  console.log(`Audited route×theme×viewport snapshots: ${auditResults.length}`);
  console.log(`Scenario assertions passed: ${scenarioChecks.length - failedScenarios.length}/${scenarioChecks.length}`);
  for (const s of scenarioChecks) {
    console.log(`  [${s.ok ? "PASS" : "FAIL"}] ${s.name} (${s.detail})`);
  }
  console.log(`Uncaught pageerror count: ${pageErrors.length}`);
  if (pageErrors.length) console.log("  pageErrors:", pageErrors.slice(0, 10));
  console.log(`HTTP >= 500 count: ${server5xx.length}`);
  if (server5xx.length) console.log("  server5xx:", server5xx.slice(0, 10));
  console.log(`Global lang/title/viewport issues: ${missingLangOrTitle.length}`);
  console.log(`Horizontal overflow (>2px) snapshots: ${overflowFailures.length}`);
  for (const o of overflowFailures) {
    console.log(`  [OVERFLOW] ${o.route} (${o.viewport}, ${o.theme}): +${o.horizontalOverflowPx}px`);
  }
  console.log(`Wrapped multi-row [role="tablist"] snapshots: ${wrappedTabs.length}`);
  for (const w of wrappedTabs) {
    console.log(`  [WRAPPED_TABS] ${w.route} (${w.viewport}, ${w.theme}):`, JSON.stringify(w.wrappedTablists));
  }
  console.log(`SaveBar vs Mac Auto-Dock overlaps: ${dockOverlaps.length}`);
  console.log(`Snapshots with strict orphaned form inputs: ${orphanedInputPages.length}`);
  for (const p of orphanedInputPages) {
    console.log(`  [ORPHAN_INPUT] ${p.route} (${p.theme}):`, JSON.stringify(p.orphanedInputs));
  }
  console.log(`Snapshots with nameless icon buttons: ${namelessButtonPages.length}`);
  for (const p of namelessButtonPages) {
    console.log(`  [NAMELESS_BTN] ${p.route} (${p.theme}): count=${p.namelessButtons.length}`, JSON.stringify(p.namelessButtons.slice(0, 3)));
  }

  if (
    failedScenarios.length > 0 ||
    pageErrors.length > 0 ||
    server5xx.length > 0 ||
    missingLangOrTitle.length > 0 ||
    overflowFailures.length > 0 ||
    wrappedTabs.length > 0 ||
    dockOverlaps.length > 0 ||
    orphanedInputPages.length > 0 ||
    namelessButtonPages.length > 0
  ) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("FATAL:", err?.message || err);
  process.exit(1);
});
