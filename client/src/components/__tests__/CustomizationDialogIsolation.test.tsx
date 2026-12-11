// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type TRPCLink } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trpc } from "@/lib/trpc";
import type { AppRouter } from "../../../../server/routers";
import {
  CustomizationDialog,
  emptyCustomization,
  GENERIC_SERVICE_NAME,
  type CustomizationData,
} from "@/components/CustomizationDialog";
import type { CustomizableLineOption } from "@/components/recipe/RecipeVariantSelectorList";
import { usePrintCustomizableLines } from "@/components/recipe/usePrintCustomizableLines";
import { useReceptionCartEditing } from "@/components/reception/useReceptionCartEditing";
import type { CartLine, PosRow } from "@/components/reception/cartMath";
import * as printServicesCache from "@/lib/offline/printServicesCache";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as typeof globalThis & { React: typeof React }).React = React;

const CANSON_LINE: CustomizableLineOption = {
  recipeId: 1,
  outputProductId: 10,
  outputVariantId: 20,
  recipeLineId: 9913,
  inputProductId: 300,
  defaultInputVariantId: 1627,
  materialName: "ورق كانسون قياس 50×70",
  qtyPerOutputBase: "1.0000",
  options: [
    { variantId: 1627, label: "أسود", color: "أسود", colorHex: "#111827", availableBase: 45 },
    { variantId: 1628, label: "أخضر", color: "أخضر", colorHex: "#16a34a", availableBase: 169 },
  ],
};

const NOTEBOOK_COVER_LINE: CustomizableLineOption = {
  recipeId: 2,
  outputProductId: 30,
  outputVariantId: 40,
  recipeLineId: 9914,
  inputProductId: 400,
  defaultInputVariantId: 1701,
  materialName: "غلاف جلد",
  qtyPerOutputBase: "1.0000",
  options: [
    { variantId: 1701, label: "أحمر", color: "أحمر", colorHex: "#dc2626", availableBase: 12 },
  ],
};

const ALL_BRANCH_LINES: CustomizableLineOption[] = [CANSON_LINE, NOTEBOOK_COVER_LINE];

/** يحاكي استعلام صفحة الاستقبال على مستوى الفرع `{ branchId: 1 }` الذي يملأ كاش React Query. */
function ReceptionBranchPrefetch({ branchId }: { branchId: number }) {
  trpc.production.recipes.customizableLineOptions.useQuery(
    { branchId },
    { staleTime: 60_000 },
  );
  return null;
}

describe("CustomizationDialog — عزل متغيّرات الوصفات عن أوامر الشغل الأخرى", () => {
  let host: HTMLDivElement;
  let root: Root;
  let queryCalls: Array<{ path: string; input: unknown }>;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    queryCalls = [];
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    document.body.innerHTML = "";
  });

  function createRealHarness() {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
    const link: TRPCLink<AppRouter> = () => ({ op }) =>
      observable((observer) => {
        queryCalls.push({ path: op.path, input: op.input });
        if (op.path === "production.recipes.customizableLineOptions") {
          const inp = (op.input ?? {}) as {
            branchId?: number | null;
            productId?: number | null;
            variantId?: number | null;
          };
          const lines =
            inp.variantId != null
              ? ALL_BRANCH_LINES.filter((l) => l.outputVariantId === Number(inp.variantId))
              : inp.productId != null
                ? ALL_BRANCH_LINES.filter((l) => l.outputProductId === Number(inp.productId))
                : ALL_BRANCH_LINES;
          observer.next({
            result: {
              type: "data",
              data: { lines, byRecipeLineId: {} },
            },
          });
          observer.complete();
          return;
        }
        if (op.path === "workOrders.searchMaterials") {
          observer.next({ result: { type: "data", data: [] } });
          observer.complete();
          return;
        }
        observer.next({ result: { type: "data", data: null } });
        observer.complete();
      });
    const trpcClient = trpc.createClient({ links: [link] });
    return { queryClient, trpcClient };
  }

  async function flushQueries() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("لا يعرض الكانسون إطلاقاً في «إضافة خدمة / أمر شغل» حتى مع وجود كاش الفرع `{ branchId: 1 }` الدافئ ويسمح بالحفظ بلا ألوان", async () => {
    const { queryClient, trpcClient } = createRealHarness();
    const onSave = vi.fn<(data: CustomizationData) => void>();

    // أولاً: نملأ كاش الفرع `{ branchId: 1 }` بجميع وصفات الفرع (ومنها الكانسون) كما تفعل صفحة الاستقبال
    await act(async () => {
      root.render(
        <trpc.Provider client={trpcClient} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <ReceptionBranchPrefetch branchId={1} />
          </QueryClientProvider>
        </trpc.Provider>,
      );
    });
    await flushQueries();
    expect(queryClient.getQueryCache().getAll()[0]?.state.status).toBe("success");

    // ثانياً: نفتح «إضافة خدمة / أمر شغل» فوق الكاش الدافئ
    await act(async () => {
      root.render(
        <trpc.Provider client={trpcClient} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <ReceptionBranchPrefetch branchId={1} />
            <CustomizationDialog
              open
              productName={GENERIC_SERVICE_NAME}
              price="0"
              branchId={1}
              initial={{
                ...emptyCustomization(GENERIC_SERVICE_NAME),
                unitPrice: "10000",
                customizationText: "تصميم وطباعة بروشور شركة",
              }}
              onCancel={() => {}}
              onSave={onSave}
            />
          </QueryClientProvider>
        </trpc.Provider>,
      );
    });
    await flushQueries();

    const dialogText = document.body.textContent ?? "";
    expect(dialogText).not.toContain("ورق كانسون قياس 50×70");
    expect(dialogText).not.toContain("اختيار ألوان ومتغيرات المواد المطلوبة");
    expect(dialogText).toContain("الخامات والمواد المخزنية المستهلكة في الأمر");

    // استعلام الفرع وحده نُفّذ؛ لم يُطلق الحوار أي استعلام customizableLineOptions إضافي
    const recipeCalls = queryCalls.filter(
      (c) => c.path === "production.recipes.customizableLineOptions",
    );
    expect(recipeCalls).toEqual([{ path: "production.recipes.customizableLineOptions", input: { branchId: 1 } }]);

    const saveBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("حفظ التخصيص"),
    );
    expect(saveBtn).toBeDefined();
    await act(async () => {
      saveBtn!.click();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]?.recipeSelections).toBeUndefined();
    expect(onSave.mock.calls[0]?.[0]?.title).toBe("تصميم وطباعة بروشور شركة");
  });

  it("يمسح أي اختيارات كانسون ملوّثة سابقاً من أمر شغل حرّ عند إعادة فتحه وحفظه", async () => {
    const { queryClient, trpcClient } = createRealHarness();
    const onSave = vi.fn<(data: CustomizationData) => void>();

    await act(async () => {
      root.render(
        <trpc.Provider client={trpcClient} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <ReceptionBranchPrefetch branchId={1} />
            <CustomizationDialog
              open
              productName={GENERIC_SERVICE_NAME}
              price="0"
              branchId={1}
              initial={{
                ...emptyCustomization(GENERIC_SERVICE_NAME),
                unitPrice: "5000",
                customizationText: "تجليد كتاب",
                recipeSelections: [
                  {
                    recipeLineId: 9913,
                    variantId: 1627,
                    materialName: "ورق كانسون قياس 50×70",
                    label: "أسود",
                    color: "أسود",
                    colorHex: "#111827",
                  },
                ],
              }}
              onCancel={() => {}}
              onSave={onSave}
            />
          </QueryClientProvider>
        </trpc.Provider>,
      );
    });
    await flushQueries();

    const saveBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("حفظ التخصيص"),
    );
    await act(async () => {
      saveBtn!.click();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]?.recipeSelections).toBeUndefined();
  });

  it("يسمح بحفظ أمر شغل لمنتج مخصّص لا توجد له ألوان أو اختيارات وصفة دون إظهار الكانسون", async () => {
    const { queryClient, trpcClient } = createRealHarness();
    const onSave = vi.fn<(data: CustomizationData) => void>();

    await act(async () => {
      root.render(
        <trpc.Provider client={trpcClient} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <ReceptionBranchPrefetch branchId={1} />
            <CustomizationDialog
              open
              productName="درع تكريم كريستال"
              price="25000"
              productId={50}
              variantId={105}
              branchId={1}
              preloadedCustomizableLines={[CANSON_LINE]}
              initial={{
                ...emptyCustomization("درع تكريم كريستال"),
                unitPrice: "5000",
                customizationText: "حفر ليزر اسم المكرّم",
              }}
              onCancel={() => {}}
              onSave={onSave}
            />
          </QueryClientProvider>
        </trpc.Provider>,
      );
    });
    await flushQueries();

    const dialogText = document.body.textContent ?? "";
    expect(dialogText).not.toContain("ورق كانسون قياس 50×70");
    expect(dialogText).not.toContain("اختيار ألوان ومتغيرات المواد المطلوبة");

    const saveBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("حفظ التخصيص"),
    );
    await act(async () => {
      saveBtn!.click();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]?.recipeSelections).toBeUndefined();
  });

  it("يعرض لكل منتج متغيّراته الخاصّة به فقط (الدفتر يعرض غلاف الجلد فقط، والكانسون يعرض الكانسون فقط ويلزم اختياره)", async () => {
    const { queryClient, trpcClient } = createRealHarness();
    const onSave = vi.fn<(data: CustomizationData) => void>();

    // ١) دفتر مخصّص (variantId=40) => يظهر «غلاف جلد» وحده ولا يظهر «ورق كانسون»
    await act(async () => {
      root.render(
        <trpc.Provider client={trpcClient} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <ReceptionBranchPrefetch branchId={1} />
            <CustomizationDialog
              open
              productName="دفتر مخصص"
              price="8000"
              productId={30}
              variantId={40}
              branchId={1}
              onCancel={() => {}}
              onSave={onSave}
            />
          </QueryClientProvider>
        </trpc.Provider>,
      );
    });
    await flushQueries();

    expect(document.body.textContent).toContain("غلاف جلد");
    expect(document.body.textContent).not.toContain("ورق كانسون قياس 50×70");

    // ٢) طباعة كانسون نفسها (variantId=20) => يظهر الكانسون ويلزم اختيار اللون ثم يحفظه
    await act(async () => {
      root.render(
        <trpc.Provider client={trpcClient} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <ReceptionBranchPrefetch branchId={1} />
            <CustomizationDialog
              open
              productName="طباعة كانسون"
              price="2000"
              productId={10}
              variantId={20}
              branchId={1}
              onCancel={() => {}}
              onSave={onSave}
            />
          </QueryClientProvider>
        </trpc.Provider>,
      );
    });
    await flushQueries();

    expect(document.body.textContent).toContain("ورق كانسون قياس 50×70");
    expect(document.body.textContent).not.toContain("غلاف جلد");

    const saveBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("حفظ التخصيص"),
    )!;
    await act(async () => {
      saveBtn.click();
    });
    expect(onSave).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("اختر اللون/المتغير المطلوب لكل مادة قبل الحفظ");

    const blackBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("أسود"),
    )!;
    await act(async () => {
      blackBtn.click();
    });
    await act(async () => {
      saveBtn.click();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]?.recipeSelections).toEqual([
      expect.objectContaining({
        recipeLineId: 9913,
        variantId: 1627,
        materialName: "ورق كانسون قياس 50×70",
        label: "أسود",
      }),
    ]);
  });

  it("لا يطلق استعلام وصفات خدمية ولا يحجب الحفظ للمنتجات المخزنية غير الخدمية (isService=false) حتى دون اتصال وبلا كاش مسبق", async () => {
    const { queryClient, trpcClient } = createRealHarness();
    const onSave = vi.fn<(data: CustomizationData) => void>();

    await act(async () => {
      root.render(
        <trpc.Provider client={trpcClient} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <CustomizationDialog
              open
              productName="درع تكريم كريستال"
              price="25000"
              productId={50}
              variantId={105}
              branchId={1}
              isService={false}
              offline
              initial={{
                ...emptyCustomization("درع تكريم كريستال"),
                unitPrice: "5000",
                customizationText: "نقش ليزر",
                recipeSelections: [
                  {
                    recipeLineId: 9913,
                    variantId: 1627,
                    materialName: "ورق كانسون قياس 50×70",
                    label: "أسود",
                    color: "أسود",
                    colorHex: "#111827",
                  },
                ],
              }}
              onCancel={() => {}}
              onSave={onSave}
            />
          </QueryClientProvider>
        </trpc.Provider>,
      );
    });
    await flushQueries();

    const recipeCalls = queryCalls.filter(
      (c) => c.path === "production.recipes.customizableLineOptions",
    );
    expect(recipeCalls).toEqual([]);
    expect(document.body.textContent).not.toContain("تعذّر تحميل خيارات الألوان والمتغيرات لهذا الصنف");
    expect(document.body.textContent).not.toContain("ورق كانسون قياس 50×70");

    const saveBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("حفظ التخصيص"),
    )!;
    await act(async () => {
      saveBtn.click();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]?.recipeSelections).toBeUndefined();
  });

  it("يعمل دون اتصال بالاعتماد على preloadedCustomizableLines دون طلب شبكي، ويغلق بأمان إن غاب الكاش لخدمة كتالوجية", async () => {
    const { queryClient, trpcClient } = createRealHarness();
    const onSave = vi.fn<(data: CustomizationData) => void>();

    // ١) خدمة كتالوجية دون اتصال وبلا كاش مسبق => تغلق بأمان بدلاً من التمرير الصامت
    await act(async () => {
      root.render(
        <trpc.Provider client={trpcClient} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <CustomizationDialog
              open
              productName="طباعة كانسون"
              price="2000"
              productId={10}
              variantId={20}
              branchId={1}
              isService
              offline
              onCancel={() => {}}
              onSave={onSave}
            />
          </QueryClientProvider>
        </trpc.Provider>,
      );
    });
    await flushQueries();

    expect(
      queryCalls.filter((c) => c.path === "production.recipes.customizableLineOptions"),
    ).toEqual([]);
    expect(document.body.textContent).toContain("تعذّر تحميل خيارات الألوان والمتغيرات لهذا الصنف");

    // ٢) نفس الخدمة دون اتصال مع كاش مسبق => تعرض ألوانها فقط وتحفظ الاختيار المقنّن بلا طلب شبكي
    await act(async () => {
      root.render(
        <trpc.Provider client={trpcClient} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <CustomizationDialog
              open
              productName="طباعة كانسون"
              price="2000"
              productId={10}
              variantId={20}
              branchId={1}
              isService
              offline
              preloadedCustomizableLines={[CANSON_LINE, NOTEBOOK_COVER_LINE]}
              initial={{
                ...emptyCustomization("طباعة كانسون"),
                unitPrice: "1000",
                recipeSelections: [
                  {
                    recipeLineId: 9914,
                    variantId: 1701,
                    materialName: "غلاف جلد",
                    label: "أحمر",
                  },
                  {
                    recipeLineId: 9913,
                    variantId: 1627,
                    materialName: "ورق كانسون قياس 50×70",
                    label: "أسود",
                  },
                ],
              }}
              onCancel={() => {}}
              onSave={onSave}
            />
          </QueryClientProvider>
        </trpc.Provider>,
      );
    });
    await flushQueries();

    expect(
      queryCalls.filter((c) => c.path === "production.recipes.customizableLineOptions"),
    ).toEqual([]);
    expect(document.body.textContent).toContain("ورق كانسون قياس 50×70");
    expect(document.body.textContent).not.toContain("غلاف جلد");

    const saveBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("حفظ التخصيص"),
    )!;
    await act(async () => {
      saveBtn.click();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]?.recipeSelections).toEqual([
      expect.objectContaining({
        recipeLineId: 9913,
        variantId: 1627,
      }),
    ]);
  });

  it("يعزل كاش خيارات الوصفات بين الفروع عند التبديل إلى فرع آخر دون اتصال فلا يتسرّب رصيد الفرع السابق", async () => {
    const branch2Canson: CustomizableLineOption = {
      ...CANSON_LINE,
      options: [{ ...CANSON_LINE.options[0]!, availableBase: 7 }],
    };
    const readSpy = vi
      .spyOn(printServicesCache, "readCachedCustomizableLineOptions")
      .mockImplementation(async (bId: number) =>
        bId === 2 ? ([branch2Canson] as never[]) : ([CANSON_LINE] as never[]),
      );
    const writeSpy = vi
      .spyOn(printServicesCache, "cacheCustomizableLineOptions")
      .mockResolvedValue();

    try {
      const { queryClient, trpcClient } = createRealHarness();
      let latestAvail: number | null = null;
      let latestKnown = false;

      const BranchProbe = ({ branchId, offline }: { branchId: number; offline: boolean }) => {
        const { customizableLinesByVariantId, hasKnownBranchCustomOptions } =
          usePrintCustomizableLines<{ variantId: number }>({ branchId, offline });
        latestKnown = hasKnownBranchCustomOptions;
        latestAvail =
          customizableLinesByVariantId.get(20)?.[0]?.options[0]?.availableBase ?? null;
        return null;
      };

      // ١) الفرع ١ أونلاين => الرصيد 45
      await act(async () => {
        root.render(
          <trpc.Provider client={trpcClient} queryClient={queryClient}>
            <QueryClientProvider client={queryClient}>
              <BranchProbe branchId={1} offline={false} />
            </QueryClientProvider>
          </trpc.Provider>,
        );
      });
      await flushQueries();
      expect(latestKnown).toBe(true);
      expect(latestAvail).toBe(45);

      // ٢) التبديل إلى الفرع ٢ دون اتصال => لا يرث رصيد الفرع ١ (45) بل يقرأ كاش الفرع ٢ (7)
      await act(async () => {
        root.render(
          <trpc.Provider client={trpcClient} queryClient={queryClient}>
            <QueryClientProvider client={queryClient}>
              <BranchProbe branchId={2} offline />
            </QueryClientProvider>
          </trpc.Provider>,
        );
      });
      await flushQueries();
      expect(latestKnown).toBe(true);
      expect(latestAvail).toBe(7);

      // ٣) العودة إلى الفرع ١ دون اتصال بعد مسح كاش الذاكرة => يعيد ترطيب كاش الفرع ١ (45) ولا يفشل مغلقاً
      queryClient.clear();
      await act(async () => {
        root.render(
          <trpc.Provider client={trpcClient} queryClient={queryClient}>
            <QueryClientProvider client={queryClient}>
              <BranchProbe branchId={1} offline />
            </QueryClientProvider>
          </trpc.Provider>,
        );
      });
      await flushQueries();
      expect(latestKnown).toBe(true);
      expect(latestAvail).toBe(45);
    } finally {
      readSpy.mockRestore();
      writeSpy.mockRestore();
    }
  });

  it("يطهّر useReceptionCartEditing اختيارات الوصفات عند إدراج أو تعديل صنف مخزني غير خدمي (isService=false) أو خدمة حرّة ويصونها للخدمة الكتالوجية", async () => {
    const poisoned = [
      {
        recipeLineId: 9913,
        variantId: 1627,
        materialName: "ورق كانسون قياس 50×70",
        label: "أسود",
        color: "أسود",
        colorHex: "#111827",
      },
    ];
    const stockedCustomRow = {
      productId: 50,
      variantId: 105,
      productUnitId: 305,
      productName: "درع تكريم",
      sku: "AWARD-105",
      unitName: "قطعة",
      conversionFactor: "1",
      price: "25000",
      stockBase: 10,
      isService: false,
      isPrintService: false,
      isCustomizable: true,
    } as PosRow;
    const cansonServiceRow = {
      productId: 10,
      variantId: 20,
      productUnitId: 200,
      productName: "طباعة كانسون",
      sku: "CANSON-20",
      unitName: "خدمة",
      conversionFactor: "1",
      price: "2000",
      stockBase: 0,
      isService: true,
      isPrintService: false,
      isCustomizable: true,
    } as PosRow;

    let latestCart: CartLine[] = [];
    let api: ReturnType<typeof useReceptionCartEditing> | null = null;
    let setShowCust: React.Dispatch<
      React.SetStateAction<{ row: PosRow; editingKey?: string } | null>
    > | null = null;

    function CartEditingHarness() {
      const [cart, setCart] = React.useState<CartLine[]>([]);
      const [selKey, setSelKey] = React.useState<string | null>(null);
      const [, setAddTick] = React.useState(0);
      const [, setDisc] = React.useState("");
      const [, setCards] = React.useState(false);
      const [showCustomization, setShowCustomization] = React.useState<{
        row: PosRow;
        editingKey?: string;
      } | null>(null);
      const [, setSearch] = React.useState("");
      const [, setShowDrop] = React.useState(false);
      const canActionRef = React.useRef(() => true);
      const searchRef = React.useRef<HTMLInputElement | null>(null);
      const cartSectionRef = React.useRef<HTMLDivElement | null>(null);

      latestCart = cart;
      setShowCust = setShowCustomization;
      api = useReceptionCartEditing({
        clearCouponIfApplied: () => {},
        setCart,
        setSelKey,
        setAddTick,
        canActionRef,
        offline: false,
        activeDraft: null,
        branchId: 1,
        setInvoiceDiscountPct: setDisc,
        setCardsOpen: setCards,
        effectiveTier: "RETAIL",
        setShowCustomization,
        setSearch,
        setShowDrop,
        searchRef,
        showCustomization,
        cartSectionRef,
        selKey,
      });
      return null;
    }

    await act(async () => {
      root.render(<CartEditingHarness />);
    });

    // ١) إدراج أمر شغل لصنف مخزني (isService=false, variantId=105) بـ saveCustomization يمسح recipeSelections
    await act(async () => {
      setShowCust!({ row: stockedCustomRow });
    });
    await act(async () => {
      api!.saveCustomization({
        ...emptyCustomization("درع تكريم"),
        unitPrice: "5000",
        recipeSelections: poisoned,
      });
    });
    expect(latestCart).toHaveLength(1);
    expect(latestCart[0]?.custom?.recipeSelections).toBeUndefined();

    // ٢) محاولة تغيير recipeSelections على صنف مخزني جاهز أو مخصّص تُرفض ولا تلوّث السطر
    await act(async () => {
      api!.addDirectLine(stockedCustomRow, poisoned);
    });
    expect(latestCart).toHaveLength(2);
    expect(latestCart[0]?.recipeSelections).toBeUndefined();
    const plainStockedKey = latestCart[0]!.key;
    await act(async () => {
      api!.changeLineRecipeSelections(plainStockedKey, poisoned);
    });
    expect(latestCart.find((c) => c.key === plainStockedKey)?.recipeSelections).toBeUndefined();

    // ٣) الخدمة الكتالوجية (isService=true, variantId=20) تحتفظ باختيارها الشرعي
    await act(async () => {
      setShowCust!({ row: cansonServiceRow });
    });
    await act(async () => {
      api!.saveCustomization({
        ...emptyCustomization("طباعة كانسون"),
        unitPrice: "1000",
        recipeSelections: poisoned,
      });
    });
    expect(latestCart[0]?.custom?.recipeSelections).toEqual(poisoned);
  });

  it("لا يحذف اختيارات الخدمة المحفوظة أثناء انتظار الاستعلام المباشر أونلاين حتى لو كان preloadedCustomizableLines متقادماً وفارغاً", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let resolveTargetedQuery!: () => void;
    const link: TRPCLink<AppRouter> = () => ({ op }) =>
      observable((observer) => {
        if (op.path === "production.recipes.customizableLineOptions") {
          resolveTargetedQuery = () => {
            observer.next({
              result: {
                type: "data",
                data: { lines: [CANSON_LINE], byRecipeLineId: {} },
              },
            });
            observer.complete();
          };
          return;
        }
        observer.next({ result: { type: "data", data: [] } });
        observer.complete();
      });
    const trpcClient = trpc.createClient({ links: [link] });
    const onSave = vi.fn<(data: CustomizationData) => void>();
    const onAddPlain = vi.fn();

    await act(async () => {
      root.render(
        <trpc.Provider client={trpcClient} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <CustomizationDialog
              open
              productName="طباعة كانسون"
              price="2000"
              productId={10}
              variantId={20}
              branchId={1}
              isService
              offline={false}
              preloadedCustomizableLines={[]}
              initial={{
                ...emptyCustomization("طباعة كانسون"),
                unitPrice: "1000",
                recipeSelections: [
                  {
                    recipeLineId: 9913,
                    variantId: 1627,
                    materialName: "ورق كانسون قياس 50×70",
                    label: "أسود",
                    color: "أسود",
                    colorHex: "#111827",
                  },
                ],
              }}
              onAddPlain={onAddPlain}
              onCancel={() => {}}
              onSave={onSave}
            />
          </QueryClientProvider>
        </trpc.Provider>,
      );
    });
    await flushQueries();

    // ١) النقر على حفظ التخصيص أو الإضافة الجاهزة *قبل* اكتمال الاستعلام المباشر أونلاين يصون الاختيارات القائمة ولا يشذّبها على preload الفارغ المتقادم
    const saveBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("حفظ التخصيص"),
    )!;
    const plainBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("إضافة بلا تخصيص"),
    )!;
    await act(async () => {
      saveBtn.click();
      plainBtn.click();
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]?.recipeSelections).toEqual([
      expect.objectContaining({
        recipeLineId: 9913,
        variantId: 1627,
        label: "أسود",
      }),
    ]);
    expect(onAddPlain).toHaveBeenCalledTimes(1);
    expect(onAddPlain.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({
        recipeLineId: 9913,
        variantId: 1627,
        label: "أسود",
      }),
    ]);

    // ٢) وبعد اكتمال الاستعلام المباشر أونلاين تبقى الاختيارات محفوظة وصحيحة
    await act(async () => {
      resolveTargetedQuery();
    });
    await flushQueries();

    await act(async () => {
      saveBtn.click();
    });

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[1]?.[0]?.recipeSelections).toEqual([
      expect.objectContaining({
        recipeLineId: 9913,
        variantId: 1627,
        label: "أسود",
      }),
    ]);
  });

  it("لا يعتمد كاش IndexedDB الفارغ أونلاين كـ hasKnownBranchCustomOptions قبل نجاح الاستعلام المباشر فلا يمرّر طباعة الكانسون بلا اختيار لون", async () => {
    const readSpy = vi
      .spyOn(printServicesCache, "readCachedCustomizableLineOptions")
      .mockResolvedValue([] as never[]);
    const writeSpy = vi
      .spyOn(printServicesCache, "cacheCustomizableLineOptions")
      .mockResolvedValue();

    try {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const resolvers: Array<() => void> = [];
      const link: TRPCLink<AppRouter> = () => ({ op }) =>
        observable((observer) => {
          if (op.path === "production.recipes.customizableLineOptions") {
            resolvers.push(() => {
              observer.next({
                result: {
                  type: "data",
                  data: { lines: [CANSON_LINE], byRecipeLineId: {} },
                },
              });
              observer.complete();
            });
            return;
          }
          observer.next({ result: { type: "data", data: [] } });
          observer.complete();
        });
      const trpcClient = trpc.createClient({ links: [link] });
      const onSave = vi.fn<(data: CustomizationData) => void>();

      const OnlineReceptionHarness = () => {
        const { customizableLinesByVariantId, hasKnownBranchCustomOptions } =
          usePrintCustomizableLines<{ variantId: number }>({ branchId: 1, offline: false });
        return (
          <CustomizationDialog
            open
            productName="طباعة كانسون"
            price="2000"
            productId={10}
            variantId={20}
            branchId={1}
            isService
            offline={false}
            preloadedCustomizableLines={
              hasKnownBranchCustomOptions
                ? (customizableLinesByVariantId.get(20) ?? [])
                : undefined
            }
            onCancel={() => {}}
            onSave={onSave}
          />
        );
      };

      await act(async () => {
        root.render(
          <trpc.Provider client={trpcClient} queryClient={queryClient}>
            <QueryClientProvider client={queryClient}>
              <OnlineReceptionHarness />
            </QueryClientProvider>
          </trpc.Provider>,
        );
      });
      await flushQueries();

      // رغم عودة كاش IndexedDB فارغاً فوراً، يظل الحفظ محجوباً ريثما يكتمل الاستعلام الحيّ أونلاين
      const saveBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("حفظ التخصيص"),
      )!;
      await act(async () => {
        saveBtn.click();
      });
      expect(onSave).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain(
        "يرجى الانتظار حتى يكتمل تحميل خيارات الألوان والمتغيرات للمادة",
      );

      // عند اكتمال الاستعلام الحيّ تظهر ألوان الكانسون ويُطلَب اختيار اللون قبل الحفظ
      await act(async () => {
        for (const resolve of resolvers) resolve();
      });
      await flushQueries();
      expect(document.body.textContent).toContain("ورق كانسون قياس 50×70");
    } finally {
      readSpy.mockRestore();
      writeSpy.mockRestore();
    }
  });
});
