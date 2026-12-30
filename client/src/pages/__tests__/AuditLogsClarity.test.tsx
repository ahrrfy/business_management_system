// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditListRow } from "@/components/audit/AuditForensicDrawer";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal("React", React);

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

if (typeof window !== "undefined" && typeof window.matchMedia === "undefined") {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

const capturedListInputs: Array<Record<string, unknown>> = [];
const mockAuditListFetch = vi.fn();
const mockExportRows = vi.fn();
let capturedPrintHtml = "";
const mockOpenPrintWindow = vi.fn((html: string) => {
  capturedPrintHtml = html;
  return true;
});

const SAMPLE_ROWS: AuditListRow[] = [
  {
    id: 901,
    userId: 12,
    userName: "هاجر سعد",
    branchId: 2,
    branchName: "فرع المنصور",
    action: "delivery.documents.prepareShipmentPrintBundle",
    entityType: "delivery",
    entityId: "52737",
    screenPath: "/reception/workflow",
    ipAddress: "10.0.1.45",
    createdAt: new Date("2026-08-25T11:30:15.000Z"),
    oldValue: null,
    newValue: {
      invoiceId: 52737,
      shipmentNumber: "SHP-3097",
      errorCode: "PRECONDITION_FAILED",
      errorMessage: "لا يمكن طباعة حزمة الشحنة قبل اعتماد شركة التوصيل على الفاتورة.",
    },
    operation: {
      version: "op.v1",
      actor: { source: "user", userId: 12, label: "هاجر سعد" },
      outcome: "FAILURE",
      screenPath: "/reception/workflow",
      requestId: "req-fail-901",
      sessionId: "sess-hajar-1",
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36",
      error: {
        code: "PRECONDITION_FAILED",
        messageAr: "لا يمكن طباعة حزمة الشحنة قبل اعتماد شركة التوصيل على الفاتورة.",
      },
    },
    resolvedRefs: { "invoice:52737": "INV-52737" },
    resolvedTarget: {
      typeLabelAr: "فاتورة مبيعات",
      displayId: "INV-52737",
      fullLabelAr: "فاتورة مبيعات (INV-52737)",
      defaultHref: "/invoices/52737",
    },
  },
  {
    id: 902,
    userId: 12,
    userName: "هاجر سعد",
    branchId: 2,
    branchName: "فرع المنصور",
    action: "rpc.fulfillment.completePacking",
    entityType: "invoice",
    entityId: "52737",
    screenPath: "/pos",
    ipAddress: "10.0.1.45",
    createdAt: new Date("2026-08-25T11:28:00.000Z"),
    oldValue: { status: "PENDING", total: 75000 },
    newValue: { status: "READY", total: 80000, traceId: "b8f9e1a2-4c3d-4e5f-9a1b-2c3d4e5f6a7b" },
    operation: {
      version: "op.v1",
      actor: { source: "user", userId: 12, label: "هاجر سعد" },
      outcome: "SUCCESS",
      screenPath: "/pos",
      requestId: "req-ok-902",
    },
    resolvedRefs: { "invoice:52737": "INV-52737" },
    resolvedTarget: {
      typeLabelAr: "فاتورة مبيعات",
      displayId: "INV-52737",
      fullLabelAr: "فاتورة مبيعات (INV-52737)",
      defaultHref: "/invoices/52737",
    },
  },
  {
    id: 903,
    userId: null,
    userName: null,
    branchId: null,
    branchName: null,
    action: "system.job.web_push_outbox",
    entityType: "systemJob",
    entityId: "web_push_outbox",
    screenPath: null,
    ipAddress: null,
    createdAt: new Date("2026-08-25T11:25:00.000Z"),
    oldValue: null,
    newValue: { sent: 4, failed: 0 },
    operation: {
      version: "op.v1",
      actor: { source: "system", label: "عامل النظام" },
      outcome: "SUCCESS",
    },
    resolvedRefs: {},
    resolvedTarget: {
      typeLabelAr: "مهمّة نظام تلقائية",
      displayId: null,
      fullLabelAr: "مهمّة نظام تلقائية — طابور إشعارات المتصفح",
      defaultHref: null,
    },
  },
] as unknown as AuditListRow[];

let currentMockRows: AuditListRow[] = SAMPLE_ROWS;
let currentMockStorageHealth:
  | {
      dataMb: number;
      indexMb: number;
      totalMb: number;
      archiveRows: number;
      coalescingActive: boolean;
    }
  | undefined = undefined;

vi.mock("@/components/ui/sheet", () => ({
  Sheet: ({ children, open }: { children: React.ReactNode; open?: boolean }) =>
    open === false ? null : <div data-testid="sheet-root">{children}</div>,
  SheetTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SheetContent: ({ children, ...props }: { children: React.ReactNode }) => <div {...props}>{children}</div>,
  SheetHeader: ({ children, ...props }: { children: React.ReactNode }) => <header {...props}>{children}</header>,
  SheetTitle: ({ children, ...props }: { children: React.ReactNode }) => <h2 {...props}>{children}</h2>,
  SheetDescription: ({ children, ...props }: { children: React.ReactNode }) => <p {...props}>{children}</p>,
  SheetFooter: ({ children, ...props }: { children: React.ReactNode }) => <footer {...props}>{children}</footer>,
  SheetClose: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div role="menu">{children}</div>,
  DropdownMenuLabel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuItem: ({
    children,
    onSelect,
    disabled,
  }: {
    children: React.ReactNode;
    onSelect?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" role="menuitem" disabled={disabled} onClick={() => onSelect?.()}>
      {children}
    </button>
  ),
  DropdownMenuCheckboxItem: ({
    children,
    checked,
    onCheckedChange,
  }: {
    children: React.ReactNode;
    checked?: boolean;
    onCheckedChange?: (v: boolean) => void;
  }) => (
    <button type="button" role="menuitemcheckbox" aria-checked={checked} onClick={() => onCheckedChange?.(!checked)}>
      {children}
    </button>
  ),
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      audit: {
        list: {
          fetch: (...args: unknown[]) => mockAuditListFetch(...args),
        },
      },
    }),
    audit: {
      facets: {
        useQuery: () => ({
          data: {
            actions: [
              "delivery.documents.prepareShipmentPrintBundle",
              "rpc.fulfillment.completePacking",
              "system.job.web_push_outbox",
            ],
            entityTypes: ["delivery", "invoice", "systemJob"],
            users: [{ id: 12, name: "هاجر سعد" }],
            ...(currentMockStorageHealth ? { storageHealth: currentMockStorageHealth } : {}),
          },
          isLoading: false,
        }),
      },
      list: {
        useQuery: (input: Record<string, unknown>) => {
          capturedListInputs.push(input);
          return {
            data: { rows: currentMockRows, total: currentMockRows.length, hasMore: false, nextCursor: null },
            isLoading: false,
            isFetching: false,
            isError: false,
            refetch: vi.fn(),
          };
        },
      },
    },
    branches: {
      list: {
        useQuery: () => ({
          data: [{ id: 2, name: "فرع المنصور" }],
          isLoading: false,
        }),
      },
    },
  },
}));

vi.mock("@/lib/printing/brand", async () => {
  const actual = await vi.importActual<typeof import("@/lib/printing/brand")>("@/lib/printing/brand");
  return {
    ...actual,
    openPrintWindow: (html: string) => mockOpenPrintWindow(html),
  };
});

vi.mock("@/lib/export", async () => {
  const actual = await vi.importActual<typeof import("@/lib/export")>("@/lib/export");
  return {
    ...actual,
    exportRows: (...args: unknown[]) => mockExportRows(...args),
  };
});

import AuditLogs, { exportColumns } from "../AuditLogs";

describe("AuditLogs First-Glance Arabic Clarity & Forensic Drawer", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("React", React);
    capturedListInputs.length = 0;
    capturedPrintHtml = "";
    currentMockRows = SAMPLE_ROWS;
    currentMockStorageHealth = undefined;
    mockAuditListFetch.mockReset();
    mockExportRows.mockReset();
    mockOpenPrintWindow.mockClear();
    window.history.replaceState(null, "", "/audit");
    localStorage.clear();

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("يرسم الأعمدة الثمانية بالترتيب البصري الجنائي الصحيح (متى ← من قام ← ماذا فعل ← على ماذا ...) ويخفي IP افتراضياً", () => {
    act(() => {
      root.render(<AuditLogs />);
    });

    const headers = Array.from(host.querySelectorAll("thead th")).map((th) => th.textContent?.trim());
    expect(headers).toEqual([
      "متى",
      "من قام",
      "ماذا فعل",
      "على ماذا",
      "النتيجة",
      "بيان العملية والتغييرات",
      "النافذة",
      "الفرع",
    ]);
    expect(headers).not.toContain("عنوان الجهاز IP");
  });

  it("يعرض السجلات بالعربية 100% دون تسريب مسارات /pos أو أكواد لاتينية أو #web_push_outbox ويجعل المستند رابطاً قابلاً للنقر", () => {
    act(() => {
      root.render(<AuditLogs />);
    });

    const tableText = host.querySelector("tbody")?.textContent ?? "";

    // ترجمة النوافذ والأفعال والكيانات والمهام الآلية
    expect(tableText).toContain("هاجر سعد");
    expect(tableText).toContain("التوصيل والإسناد بالباركود (الاستقبال)");
    expect(tableText).toContain("نقطة البيع والاستقبال");
    expect(tableText).toContain("مهمّة نظام تلقائية — طابور إشعارات المتصفح");
    expect(tableText).toContain("تشغيل تلقائي — إرسال دفعة إشعارات متصفح");
    expect(tableText).toContain("لا يمكن طباعة حزمة الشحنة قبل اعتماد شركة التوصيل على الفاتورة.");

    // انعدام التلوث التقني في الجدول الرئيسي
    expect(tableText).not.toContain("/reception/workflow");
    expect(tableText).not.toContain("/pos");
    expect(tableText).not.toContain("#web_push_outbox");
    expect(tableText).not.toContain("system Job");
    expect(tableText).not.toContain("systemJob");
    expect(tableText).not.toContain("prepareShipmentPrintBundle");
    expect(tableText).not.toContain("completePacking");
    expect(tableText).not.toContain("_operation");

    // رابط السجل الأصلي يعمل دون فتح درج التحقيق خطأً
    const entityLink = host.querySelector<HTMLAnchorElement>('tbody a[href="/invoices/52737"]');
    expect(entityLink).not.toBeNull();
    expect(entityLink?.textContent).toContain("INV-52737");
    act(() => {
      entityLink!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(host.textContent).not.toContain("بطاقة التحقيق والتفاصيل الكاملة");
  });

  it("يفتح بطاقة التحقيق والتفاصيل الكاملة عند النقر على الصف ويعرض الجملة التنفيذية وتشخيص الفشل وجدول قبل←بعد والجهاز", () => {
    act(() => {
      root.render(<AuditLogs />);
    });

    const rows = host.querySelectorAll<HTMLTableRowElement>("tbody tr");
    expect(rows.length).toBe(3);

    // 1) النقر على صف الفشل (الأول)
    act(() => {
      rows[0]!.click();
    });

    expect(host.textContent).toContain("بطاقة التحقيق والتفاصيل الكاملة");
    expect(host.textContent).toContain("ملخّص الواقعة التنفيذي");
    expect(host.textContent).toContain("قام «هاجر سعد» في «فرع المنصور» عبر نافذة «التوصيل والإسناد بالباركود (الاستقبال)»");
    expect(host.textContent).toContain("تشخيص سبب الفشل أو الرفض");
    expect(host.textContent).toContain("لا يمكن طباعة حزمة الشحنة قبل اعتماد شركة التوصيل على الفاتورة.");
    expect(host.textContent).toContain("متصفح كروم على نظام ويندوز");
    expect(host.textContent).toContain("فتح السجلّ الأصلي");

    // 2) النقر على صف التعديل (الثاني) للتحقق من جدول المقارنة (الحقل | القيمة السابقة | القيمة الجديدة)
    act(() => {
      rows[1]!.click();
    });

    expect(host.textContent).toContain("جدول المقارنة التفصيلي (قبل ← بعد)");
    expect(host.textContent).toContain("القيمة السابقة");
    expect(host.textContent).toContain("القيمة الجديدة");
    expect(host.textContent).toContain("75,000 د.ع");
    expect(host.textContent).toContain("80,000 د.ع");

    // المعرّف التقني UUID لا يظهر في جدول الأعمال بل في القسم التقني المطوي فقط
    expect(host.textContent).not.toContain("b8f9e1a2-4c3d-4e5f-9a1b-2c3d4e5f6a7b");

    const techTrigger = Array.from(host.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("البيانات التقنية للمحقق الجنائي"),
    );
    expect(techTrigger).not.toBeUndefined();
    act(() => {
      techTrigger!.click();
    });
    expect(host.textContent).toContain("req-ok-902");
    expect(host.textContent).toContain("rpc.fulfillment.completePacking");
  });

  it("يفعّل النطاق التشغيلي افتراضياً ويدعم أزرار التصفية الفورية بنقرة واحدة", () => {
    act(() => {
      root.render(<AuditLogs />);
    });

    expect(capturedListInputs[0]?.scope).toBe("operational");
    expect(capturedListInputs[0]?.outcome).toBeUndefined();

    const clickQuickPill = (label: string) => {
      const btn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes(label));
      expect(btn).not.toBeUndefined();
      act(() => {
        btn!.click();
      });
    };

    clickQuickPill("المحاولات الفاشلة والمرفوضة");
    expect(capturedListInputs.at(-1)).toMatchObject({ scope: "all", outcome: "FAILURE" });

    clickQuickPill("المهام الآلية للنظام");
    expect(capturedListInputs.at(-1)).toMatchObject({ scope: "automation", outcome: undefined });

    clickQuickPill("كل السجلات");
    expect(capturedListInputs.at(-1)).toMatchObject({ scope: "all", outcome: undefined });

    clickQuickPill("حركات الموظفين والعمليات");
    expect(capturedListInputs.at(-1)).toMatchObject({ scope: "operational", outcome: undefined });
  });

  it("يطبع ويصدّر بالعربية الكاملة 100% دون تسريب مسارات أو أكواد برمجية ويجلب التصدير بالمؤشر (cursor)", async () => {
    const cols = exportColumns();
    const exported = SAMPLE_ROWS.map((r) =>
      Object.fromEntries(cols.map((c) => [c.header, c.map ? c.map(r) : ""])),
    );

    expect(exported[0]).toMatchObject({
      "من قام": "هاجر سعد",
      "النتيجة": "فشلت",
      "النافذة": "التوصيل والإسناد بالباركود (الاستقبال)",
      "الفرع": "فرع المنصور",
      "معرّف الطلب التقني": "req-fail-901",
    });
    expect(String(exported[0]?.["ماذا فعل"])).toContain("محاولة فاشلة");
    expect(exported[2]).toMatchObject({
      "من قام": "عامل النظام",
      "على ماذا": "مهمّة نظام تلقائية — طابور إشعارات المتصفح",
      "النافذة": "مهمّة خلفية تلقائية",
      "الفرع": "تلقائي (النظام)",
    });

    act(() => {
      root.render(<AuditLogs />);
    });

    const printItem = Array.from(host.querySelectorAll('button, [role="menuitem"]')).find((el) =>
      el.textContent?.includes("طباعة"),
    ) as HTMLButtonElement | undefined;
    expect(printItem).not.toBeUndefined();
    act(() => {
      printItem!.click();
    });

    expect(mockOpenPrintWindow).toHaveBeenCalledTimes(1);
    expect(capturedPrintHtml).toContain("سجلّ التدقيق");
    expect(capturedPrintHtml).toContain("التوصيل والإسناد بالباركود (الاستقبال)");
    expect(capturedPrintHtml).toContain("نقطة البيع والاستقبال");
    expect(capturedPrintHtml).toContain("overflow-wrap:anywhere;word-break:break-word");
    expect(capturedPrintHtml).not.toContain("/reception/workflow");
    expect(capturedPrintHtml).not.toContain("prepareShipmentPrintBundle");
    expect(capturedPrintHtml).not.toContain("#web_push_outbox");

    mockAuditListFetch
      .mockResolvedValueOnce({ rows: [SAMPLE_ROWS[0], SAMPLE_ROWS[1]], total: 3, hasMore: true, nextCursor: 902 })
      .mockResolvedValueOnce({ rows: [SAMPLE_ROWS[2]], total: 3, hasMore: false, nextCursor: null });

    const csvItem = Array.from(host.querySelectorAll('[role="menuitem"]')).find((el) =>
      el.textContent?.includes("تصدير CSV"),
    ) as HTMLButtonElement | undefined;
    expect(csvItem).not.toBeUndefined();
    act(() => {
      csvItem!.click();
    });

    expect(mockExportRows).toHaveBeenCalledTimes(1);
    const loader = mockExportRows.mock.calls[0]?.[0] as () => Promise<AuditListRow[]>;
    expect(typeof loader).toBe("function");
    let fetchedAll: AuditListRow[] = [];
    await act(async () => {
      fetchedAll = await loader();
    });
    expect(fetchedAll).toHaveLength(3);
    expect(mockAuditListFetch).toHaveBeenNthCalledWith(1, expect.objectContaining({ limit: 500, cursor: undefined }));
    expect(mockAuditListFetch).toHaveBeenNthCalledWith(2, expect.objectContaining({ limit: 500, cursor: 902 }));
  });

  it("يعرض شارة كفاءة التخزين وتجميع النبضات والأرشيف البارد بوضوح عند توفّر storageHealth في facets", () => {
    currentMockStorageHealth = {
      dataMb: 112.1,
      indexMb: 35.3,
      totalMb: 147.4,
      archiveRows: 12500,
      coalescingActive: true,
    };

    act(() => {
      root.render(<AuditLogs />);
    });

    const badge = host.querySelector<HTMLElement>('[data-testid="audit-storage-efficiency"]');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain("كفاءة التخزين: 147.4 م.ب");
    expect(badge?.textContent).toContain("تحميل جزئي (50/صفحة)");
    expect(badge?.textContent).toContain("تجميع النبضات مفعل");
    expect(badge?.textContent).toContain("الأرشيف البارد: 12,500 سجل");
    expect(badge?.getAttribute("title")).toContain(
      "لا يُحمّل المتصفح سوى 50 صفاً في الصفحة، وتُجمَّع نبضات الطوابير الخلفية تلقائياً لمنع تضخم القاعدة والنسخ الاحتياطية",
    );
  });
});
