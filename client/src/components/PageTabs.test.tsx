// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageHeader, EmbeddedPageHeaderProvider } from "./PageHeader";
import { EmptyState as PageEmptyState } from "./PageState";
import { EmptyState as CardEmptyState } from "./EmptyState";
import { PageTabs, type HubTab } from "./PageTabs";
import { APPLICATION_MODULES, resolveModuleIconSrc } from "@/lib/moduleRegistry";
import { Button } from "@/components/ui/button";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";

const state = vi.hoisted(() => ({ path: "/delivery", search: "", role: "manager", navigate: vi.fn() }));
vi.mock("wouter", () => ({
  useLocation: () => [state.path, state.navigate],
  useSearch: () => state.search,
  Link: ({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) => (
    <a href={href} className={className}>{children}</a>
  ),
}));
vi.mock("@/lib/trpc", () => ({ trpc: { auth: { me: { useQuery: () => ({ data: { role: state.role, permissionsOverride: null } }) } } } }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tabs: HubTab[] = [
  { value: "workflow", label: "سير العمل", Component: () => <div data-testid="workflow">Workflow</div> },
  { value: "dispatch", label: "إدارة التوصيل", gate: { roles: ["manager"] }, Component: () => <div data-testid="dispatch">{state.search}</div> },
];
const aliases = { settle: "dispatch", transit: "dispatch", board: "dispatch" };

describe("PageTabs nested deep-link compatibility", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    state.path = "/delivery"; state.search = ""; state.role = "manager"; state.navigate.mockClear();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 1; });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    HTMLElement.prototype.scrollIntoView = vi.fn();
    host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
  const render = (tabAliases?: Record<string, string>, header?: React.ReactNode, customTabs = tabs) =>
    act(() => root.render(<PageTabs tabs={customTabs} tabAliases={tabAliases} header={header} />));
  const active = () => host.querySelector('[role="tab"][data-state="active"]')?.textContent;

  it("keeps canonical tab selection unchanged without aliases", () => {
    state.search = "tab=dispatch&party=1"; render();
    expect(active()).toBe("إدارة التوصيل");
    expect(host.querySelector('[data-testid="dispatch"]')?.textContent).toBe("tab=dispatch&party=1");
    expect(state.navigate).not.toHaveBeenCalled();
  });
  it.each(["settle", "transit", "board"])("opens the parent for %s while preserving the nested query", (alias) => {
    state.search = `tab=${alias}&party=1&from=2026-10-01`; render(aliases);
    expect(active()).toBe("إدارة التوصيل");
    expect(host.querySelector('[data-testid="dispatch"]')?.textContent).toBe(state.search);
    expect(state.navigate).not.toHaveBeenCalled();
    expect(host.querySelectorAll('[role="tab"]')).toHaveLength(2);
  });
  it("falls back safely for unknown or unconfigured nested values", () => {
    state.search = "tab=unknown&party=1"; render(aliases); expect(active()).toBe("سير العمل");
    state.search = "tab=settle&party=1"; render(); expect(active()).toBe("سير العمل");
    expect(state.navigate).not.toHaveBeenCalled();
  });
  it("cannot reveal a parent tab denied by the role gate", () => {
    state.role = "cashier"; state.search = "tab=settle&party=1"; render(aliases);
    expect(active()).toBe("سير العمل");
    expect(host.querySelector('[data-testid="dispatch"]')).toBeNull();
    expect(host.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expect(state.navigate).not.toHaveBeenCalled();
  });
  it("preserves direct tab precedence over an alias collision", () => {
    state.search = "tab=workflow"; render({ workflow: "dispatch" }); expect(active()).toBe("سير العمل");
  });
  it("preserves branchId in query string when switching between non-default and default tabs", () => {
    state.search = "branchId=2";
    render();
    const triggers = host.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    act(() => {
      triggers[1]?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      triggers[1]?.click();
    });
    expect(state.navigate).toHaveBeenCalledWith("/delivery?tab=dispatch&branchId=2");

    state.navigate.mockClear();
    state.search = "tab=dispatch&branchId=2";
    render();
    const updatedTriggers = host.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    act(() => {
      updatedTriggers[0]?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      updatedTriggers[0]?.click();
    });
    expect(state.navigate).toHaveBeenCalledWith("/delivery?branchId=2");
  });
  it("wires the legacy DeliveryHub and administrative deep links to the three daily entries", () => {
    const source = readFileSync("client/src/pages/DeliveryCenter.tsx", "utf8");
    for (const alias of ["dispatch", "transit", "board"])
      expect(source).toMatch(new RegExp(`${alias}:\\s*"followup"`));
    expect(source).toMatch(/settle:\s*"settlement"/);
    expect(source).toMatch(/parties:\s*"parties-hub"/);
    expect(source).toMatch(/pricing:\s*"pricing-zones"/);
    for (const alias of ["performance", "aging"])
      expect(source).toMatch(new RegExp(`${alias}:\\s*"more"`));
  });

  it("renders the matching 3D Nano Banana module icon in PageTabs when custom header is omitted", () => {
    state.path = "/inventory";
    render();
    const img = host.querySelector('img[src="/icons/home/inventory.webp"]');
    expect(img).not.toBeNull();

    render(undefined, <span data-testid="custom-header">مخصص</span>);
    expect(host.querySelector('[data-testid="custom-header"]')).not.toBeNull();
    expect(host.querySelector('img[src="/icons/home/inventory.webp"]')).toBeNull();
  });

  it("renders accessible macOS shimmer skeleton fallback while a lazy tab suspends", () => {
    const never = new Promise<never>(() => {});
    const PendingTab: React.FC = () => {
      throw never;
    };
    render(undefined, undefined, [{ value: "lazy", label: "تبويب", Component: PendingTab }]);
    const status = host.querySelector('[role="status"]');
    expect(status).not.toBeNull();
    expect(status?.textContent).toContain("جارٍ التحميل…");
    expect(host.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(6);
  });

  it("resolves 3D module icons across all 31 modules, subroutes, PageHeader, and Nano Banana empty states", () => {
    for (const mod of APPLICATION_MODULES) {
      expect(resolveModuleIconSrc(mod.href)).toBe(`/icons/home/${mod.id}.webp`);
    }
    expect(resolveModuleIconSrc("/sales/new")).toBe("/icons/home/sales.webp");
    expect(resolveModuleIconSrc("/account")).toBe("/icons/home/settings.webp");
    expect(resolveModuleIconSrc("/catalog/image-studio")).toBe("/icons/home/productStudio.webp");
    expect(resolveModuleIconSrc("/store")).toBeNull();

    state.path = "/treasury";
    act(() => root.render(<PageHeader title="الخزينة" />));
    expect(host.querySelector('h1 img[src="/icons/home/treasury.webp"]')).not.toBeNull();

    act(() =>
      root.render(
        <EmbeddedPageHeaderProvider>
          <PageHeader title="الخزينة" />
        </EmbeddedPageHeaderProvider>,
      ),
    );
    expect(host.querySelector('img[src="/icons/home/treasury.webp"]')).toBeNull();

    act(() =>
      root.render(
        <div>
          <PageEmptyState resourceKey="invoices" reason="NO_MATCH_FILTER" />
          <PageEmptyState resourceKey="invoices" reason="NO_ROWS_YET" />
          <CardEmptyState title="لا مهام معلقة" description="كل السجلات مكتملة." />
        </div>,
      ),
    );
    expect(host.querySelector('img[src="/visuals/route-compass.webp"]')).not.toBeNull();
    expect(host.querySelector('img[src="/visuals/empty-cart.webp"]')).not.toBeNull();
    expect(host.querySelector('img[src="/visuals/all-clear.webp"]')).not.toBeNull();
  });

  it("enforces geometric harmony: concentric radii, unified control heights, and zero-CLS intrinsic 3D icon dimensions", () => {
    state.path = "/inventory";
    act(() =>
      root.render(
        <div>
          <PageHeader title="المخزون" />
          <UnifiedSearchInput value="" onChange={() => {}} aria-label="بحث موحد" />
          <Button type="button">إجراء</Button>
          <ScrollTableShell showColumnVisibility={false}>
            <table><tbody><tr><td>1</td></tr></tbody></table>
          </ScrollTableShell>
        </div>,
      ),
    );
    const headerImg = host.querySelector<HTMLImageElement>('h1 img[src="/icons/home/inventory.webp"]');
    expect(headerImg?.getAttribute("width")).toBe("24");
    expect(headerImg?.getAttribute("height")).toBe("24");

    const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="بحث موحد"]');
    const actionBtn = host.querySelector<HTMLButtonElement>('[data-slot="button"]');
    const tableShell = host.querySelector<HTMLElement>(".print-table-shell");

    expect(searchInput?.className).toContain("h-[var(--ui-control)]");
    expect(searchInput?.className).toContain("rounded-[var(--ui-radius-control)]");
    expect(actionBtn?.className).toContain("h-[var(--ui-control)]");
    expect(actionBtn?.className).toContain("rounded-[var(--ui-radius-control)]");
    expect(tableShell?.className).toContain("rounded-xl");
  });
});
