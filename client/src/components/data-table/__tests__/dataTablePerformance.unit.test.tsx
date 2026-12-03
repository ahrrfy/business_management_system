// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ColumnDef } from "@tanstack/react-table";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DataTable } from "@/components/data-table/DataTable";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

vi.mock("@/lib/notify", () => ({
  notify: {
    ok: vi.fn(),
    err: vi.fn(),
    warn: vi.fn(),
  },
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type PerfRow = {
  id: number;
  code: string;
  party: string;
  branch: string;
  category: string;
  method: string;
  amount: string;
  qty: number;
  date: string;
  status: string;
  ref: string;
  notes: string;
};

const ROWS_50: PerfRow[] = Array.from({ length: 50 }, (_, idx) => {
  const n = idx + 1;
  return {
    id: n,
    code: `VCH-${String(n).padStart(4, "0")}`,
    party: `طرف تجاري ${n}`,
    branch: n % 2 === 0 ? "الفرع الرئيسي" : "فرع المبيعات",
    category: "تشغيل",
    method: "نقدي",
    amount: `${(n * 1000).toLocaleString("en-US")} د.ع`,
    qty: n * 2,
    date: "03/12/2026",
    status: "معتمد",
    ref: `REF-${n}`,
    notes: `ملاحظة السند رقم ${n}`,
  };
});

const COLUMNS_12: ColumnDef<PerfRow>[] = [
  { id: "code", header: "الرقم", accessorFn: (r) => r.code, meta: { kind: "code" } },
  { id: "party", header: "الطرف", accessorFn: (r) => r.party, meta: { kind: "text" } },
  { id: "branch", header: "الفرع", accessorFn: (r) => r.branch, meta: { kind: "text" } },
  { id: "category", header: "الفئة", accessorFn: (r) => r.category, meta: { kind: "text" } },
  { id: "method", header: "الطريقة", accessorFn: (r) => r.method, meta: { kind: "text" } },
  { id: "amount", header: "المبلغ", accessorFn: (r) => r.amount, meta: { kind: "money" } },
  { id: "qty", header: "الكمية", accessorFn: (r) => r.qty, meta: { kind: "number" } },
  { id: "date", header: "التاريخ", accessorFn: (r) => r.date, meta: { kind: "date" } },
  { id: "status", header: "الحالة", accessorFn: (r) => r.status, meta: { kind: "status" } },
  { id: "ref", header: "المرجع", accessorFn: (r) => r.ref, meta: { kind: "code" } },
  { id: "notes", header: "الملاحظات", accessorFn: (r) => r.notes, meta: { kind: "text" } },
  {
    id: "actions",
    header: "إجراءات",
    meta: { kind: "actions" },
    cell: () => <button type="button">عرض</button>,
  },
];

describe("DataTable Performance Regression Budget (50 x 12)", () => {
  let host: HTMLDivElement;
  let root: Root;
  let prevInnerWidth: number;
  const writeTextMock = vi.fn<(value: string) => Promise<void>>();

  beforeEach(() => {
    prevInnerWidth = window.innerWidth;
    window.innerWidth = 1024;
    writeTextMock.mockReset();
    writeTextMock.mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    window.innerWidth = prevInnerWidth;
  });

  it("لا يغلف خلايا الجدول (50 x 12 = 600 خلية) بقوائم Radix ContextMenu فردية قبل النقر الأيمن", () => {
    act(() => {
      root.render(
        <DataTable
          columns={COLUMNS_12}
          data={ROWS_50}
          searchable={false}
          mobileCardRenderer={(row) => (
            <div data-testid="perf-mobile-card" key={row.id}>
              {row.code}
            </div>
          )}
        />,
      );
    });

    const tbody = host.querySelector("tbody");
    expect(tbody).not.toBeNull();
    expect(tbody!.querySelectorAll("tr").length).toBe(50);
    expect(tbody!.querySelectorAll("td").length).toBe(600);

    // صفر أغلفة Radix ContextMenu في كامل شجرة الجدول قبل النقر الأيمن
    expect(host.querySelectorAll("[data-slot='context-menu-trigger']").length).toBe(0);
    expect(document.body.querySelectorAll("[data-slot='context-menu-content']").length).toBe(0);
    // على سطح المكتب لا تركب كروت الجوال بالتوازي مع الجدول
    expect(host.querySelectorAll("[data-testid='perf-mobile-card']").length).toBe(0);
    // سقف عقد DOM لجدول 50x12 يبقى منضبطا دون انفجار أغلفة لكل خلية
    expect(host.querySelectorAll("*").length).toBeLessThan(2000);

    const dataTableSource = readFileSync(
      "client/src/components/data-table/DataTable.tsx",
      "utf8",
    );
    expect(dataTableSource).not.toContain("<CopyContextMenu");
    expect(dataTableSource).not.toContain("columnValuesByColId");
  });

  it("يركب كروت الهاتف وحدها عند عرض شاشة الجوال ولا يركب جدول سطح المكتب بالتزامن", () => {
    window.innerWidth = 390;
    act(() => {
      root.render(
        <DataTable
          columns={COLUMNS_12}
          data={ROWS_50}
          searchable={false}
          mobileCardRenderer={(row) => (
            <div data-testid="perf-mobile-card" key={row.id}>
              {row.code}
            </div>
          )}
        />,
      );
    });

    expect(host.querySelectorAll("table").length).toBe(0);
    expect(host.querySelectorAll("[data-testid='perf-mobile-card']").length).toBe(50);
  });

  it("يفتح قائمة السياق المشتركة عند النقر الأيمن على خلية وينسخ الخلية والصف والعمود بدقة", async () => {
    act(() => {
      root.render(<DataTable columns={COLUMNS_12} data={ROWS_50} searchable={false} />);
    });

    // النقر الأيمن على الترويسة لا يمنع قائمة المتصفح الافتراضية
    const th = host.querySelector("thead th")!;
    const headerCtxEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 100,
      clientY: 40,
    });
    act(() => {
      th.dispatchEvent(headerCtxEvent);
    });
    expect(headerCtxEvent.defaultPrevented).toBe(false);

    // النقر الأيمن على الصف الثالث (rowIdx=2) العمود الأول (colIdx=0 -> VCH-0003)
    const targetTd = host.querySelector<HTMLTableCellElement>(
      "td[data-row-idx='2'][data-col-idx='0']",
    );
    expect(targetTd).not.toBeNull();

    const rightClickCell = (td: HTMLTableCellElement) => {
      const ev = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 160,
        clientY: 120,
      });
      act(() => {
        td.dispatchEvent(ev);
      });
      return ev;
    };

    const ev1 = rightClickCell(targetTd!);
    expect(ev1.defaultPrevented).toBe(true);

    const getMenuItems = () =>
      Array.from(document.body.querySelectorAll<HTMLElement>("[data-slot='context-menu-item']"));

    let items = getMenuItems();
    expect(items.length).toBe(3);

    // 1. نسخ القيمة
    await act(async () => {
      items[0].click();
    });
    expect(writeTextMock).toHaveBeenLastCalledWith("VCH-0003");
    expect(document.body.querySelectorAll("[data-slot='context-menu-content']").length).toBe(0);

    // 2. نسخ الصف كـ TSV
    rightClickCell(targetTd!);
    items = getMenuItems();
    await act(async () => {
      items[1].click();
    });
    const copiedRowTsv = writeTextMock.mock.calls.at(-1)?.[0] ?? "";
    const rowLines = copiedRowTsv.split("\n");
    expect(rowLines.length).toBe(2);
    expect(rowLines[0]).toContain("الرقم\tالطرف\tالفرع");
    expect(rowLines[1]).toContain("VCH-0003\tطرف تجاري 3\tفرع المبيعات");

    // 3. نسخ العمود كـ TSV (الترويسة + 50 صفا)
    rightClickCell(targetTd!);
    items = getMenuItems();
    await act(async () => {
      items[2].click();
    });
    const copiedColTsv = writeTextMock.mock.calls.at(-1)?.[0] ?? "";
    const colLines = copiedColTsv.split("\n");
    expect(colLines.length).toBe(51);
    expect(colLines[0]).toBe("الرقم");
    expect(colLines[1]).toBe("VCH-0001");
    expect(colLines[50]).toBe("VCH-0050");
  });

  it("يدعم نسخ خلايا الجداول داخل نوافذ Radix الحوارية دون حجب أحداث المؤشر أو إغلاق النافذة", async () => {
    const onOpenChange = vi.fn();
    act(() => {
      root.render(
        <Dialog open onOpenChange={onOpenChange}>
          <DialogContent aria-describedby={undefined}>
            <DialogTitle>فواتير الوردية</DialogTitle>
            <DataTable columns={COLUMNS_12} data={ROWS_50.slice(0, 5)} searchable={false} />
          </DialogContent>
        </Dialog>,
      );
    });

    // Radix Dialog sets body pointer-events to none while modal is open
    expect(document.body.style.pointerEvents).toBe("none");

    const dialogTd = document.body.querySelector<HTMLTableCellElement>(
      "td[data-row-idx='0'][data-col-idx='0']",
    );
    expect(dialogTd).not.toBeNull();

    act(() => {
      dialogTd!.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 180,
          clientY: 140,
        }),
      );
    });

    const menuContent = document.body.querySelector<HTMLElement>(
      "[data-slot='context-menu-content']",
    );
    expect(menuContent).not.toBeNull();
    expect(menuContent!.style.pointerEvents).toBe("auto");

    const firstItem = menuContent!.querySelector<HTMLElement>(
      "[data-slot='context-menu-item']",
    );
    expect(firstItem).not.toBeNull();

    await act(async () => {
      firstItem!.click();
    });
    expect(writeTextMock).toHaveBeenLastCalledWith("VCH-0001");
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("يقصر الرندرة الأولية للجداول غير المرقمة (pageSize=Infinity) على 100 صف مع إتاحة عرض الكل", () => {
    const rows260: PerfRow[] = Array.from({ length: 260 }, (_, idx) => ({
      ...ROWS_50[idx % ROWS_50.length],
      id: idx + 1,
      code: `STMT-${String(idx + 1).padStart(4, "0")}`,
    }));

    act(() => {
      root.render(
        <DataTable
          columns={COLUMNS_12}
          data={rows260}
          pageSize={Infinity}
          searchable={false}
        />,
      );
    });

    const tbody = host.querySelector("tbody")!;
    const sentinel = tbody.querySelector("[data-testid='datatable-window-sentinel']");
    expect(sentinel).not.toBeNull();
    // 100 data rows + 1 sentinel row = 101 rows instead of 260
    expect(tbody.querySelectorAll("tr").length).toBe(101);

    const showAllBtn = sentinel!.querySelector("button");
    expect(showAllBtn).not.toBeNull();
    act(() => {
      showAllBtn!.click();
    });

    expect(tbody.querySelector("[data-testid='datatable-window-sentinel']")).toBeNull();
    expect(tbody.querySelectorAll("tr").length).toBe(260);
  });
});
