// قائِمة سِياق على نَقرة يَمين لِخَلايا الجَدول — ثَلاث خَيارات نَسخ:
//   ١) نَسخ القيمة         (نَصّ الخَلية الحالية)
//   ٢) نَسخ الصَفّ كَ TSV  (تَرويسة + قِيَم الصَفّ مَفصولة بِتاب)
//   ٣) نَسخ العَمود كَ TSV (تَرويسة العَمود + كل قِيَمه الظاهِرة)
//
// تَحَفُّظ مَقصود: لا نَمنَع قائِمة المُتَصَفِّح الافتِراضية إذا لم يَكُن في الخَلية شَيء قابِل لِلنَسخ
// (لا value ولا row ولا column) ⇒ نَعرِض الأَطفال كَما هُم بِلا غِلاف ContextMenu، فَيَعمَل النِقرة اليُمنى المُتَصَفِّحية.
//
// يَستَخدِم formatTableAsTSV/formatRowAsTSV مِن lib/copy/formatters لِتَفادي تَكرار مَنطِق التَنسيق.
import * as React from "react";
import { createPortal } from "react-dom";
import { Copy, Rows3, Columns3 } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useClipboard } from "@/hooks/useClipboard";
import { formatRowAsTSV, formatTableAsTSV } from "@/lib/copy/formatters";

export type CopyContextPayload = {
  /** قيمة الخَلية الحالية كَنَصّ — لو غابَت يُخفى خَيار «نَسخ القيمة». */
  value?: string | number | null | undefined;
  /** تَرويسات الجَدول بِالتَرتيب (لِبِناء صَفّ TSV / جَدول TSV). */
  rowHeaders?: string[];
  /** قِيَم الصَفّ الحالي (نَفس تَرتيب rowHeaders). */
  rowValues?: (string | number | null | undefined)[];
  /** تَرويسة العَمود (لِجَدول TSV عَمودي). */
  columnHeader?: string;
  /** كل قِيَم العَمود الظاهِرة بِالتَرتيب. */
  columnValues?: (string | number | null | undefined)[];
};

export type CopyContextMenuProps = CopyContextPayload & {
  /** أَطفال الخَلية (المُحتَوى المَرئي). */
  children: React.ReactNode;
  /** تَعطيل تامّ — يَعرِض الأَطفال بِلا قائِمة سِياق (يَدَع نِقرة يَمين المُتَصَفِّح). */
  disabled?: boolean;
  /** صَفّ يُلَفّ تَريغر العَنصُر — افتِراضي «block» يُحافِظ على تَخطيط td. */
  triggerClassName?: string;
};

export type DelegatedCopyContextMenuHandle = {
  openAt: (
    clientX: number,
    clientY: number,
    payload: CopyContextPayload,
    anchorEl?: Element | null,
  ) => void;
};

/** هَل قيمَتُنا «قابِلة لِلنَسخ» — لَيسَت null/undefined/فارِغة بَعد الـtrim. */
function hasValue(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  return String(v).trim().length > 0;
}

export function hasCopyablePayload(payload: CopyContextPayload): boolean {
  const canCopyValue = hasValue(payload.value);
  const canCopyRow =
    !!payload.rowHeaders &&
    payload.rowHeaders.length > 0 &&
    !!payload.rowValues &&
    payload.rowValues.length > 0;
  const canCopyColumn =
    !!payload.columnHeader &&
    !!payload.columnValues &&
    payload.columnValues.length > 0;
  return canCopyValue || canCopyRow || canCopyColumn;
}

function CopyContextMenuContentItems({
  value,
  rowHeaders,
  rowValues,
  columnHeader,
  columnValues,
}: CopyContextPayload) {
  const { copy } = useClipboard();

  const canCopyValue = hasValue(value);
  const canCopyRow = !!rowHeaders && rowHeaders.length > 0 && !!rowValues && rowValues.length > 0;
  const canCopyColumn = !!columnHeader && !!columnValues && columnValues.length > 0;

  const handleCopyValue = () => {
    if (value === null || value === undefined) return;
    void copy(String(value));
  };

  const handleCopyRow = () => {
    if (!rowHeaders || !rowValues) return;
    void copy(formatRowAsTSV(rowHeaders, rowValues));
  };

  const handleCopyColumn = () => {
    if (!columnHeader || !columnValues) return;
    const rows = columnValues.map((v) => ({ [columnHeader]: v }));
    void copy(formatTableAsTSV([columnHeader], rows));
  };

  return (
    <ContextMenuContent className="min-w-[12rem]">
      {canCopyValue && (
        <ContextMenuItem onSelect={handleCopyValue} className="gap-2">
          <Copy aria-hidden className="size-4" />
          <span>نَسخ القيمة</span>
        </ContextMenuItem>
      )}
      {canCopyValue && (canCopyRow || canCopyColumn) && <ContextMenuSeparator />}
      {canCopyRow && (
        <ContextMenuItem onSelect={handleCopyRow} className="gap-2">
          <Rows3 aria-hidden className="size-4" />
          <span>نَسخ الصَفّ كَ TSV</span>
        </ContextMenuItem>
      )}
      {canCopyColumn && (
        <ContextMenuItem onSelect={handleCopyColumn} className="gap-2">
          <Columns3 aria-hidden className="size-4" />
          <span>نَسخ العَمود كَ TSV</span>
        </ContextMenuItem>
      )}
    </ContextMenuContent>
  );
}

export const DelegatedCopyContextMenu = React.forwardRef<DelegatedCopyContextMenuHandle>(
  function DelegatedCopyContextMenu(_props, ref) {
    const { copy } = useClipboard();
    const menuRef = React.useRef<HTMLDivElement | null>(null);
    const [menuState, setMenuState] = React.useState<{
      x: number;
      y: number;
      payload: CopyContextPayload;
      portalContainer: HTMLElement | null;
    } | null>(null);

    const closeMenu = React.useCallback(() => {
      setMenuState(null);
    }, []);

    React.useImperativeHandle(
      ref,
      () => ({
        openAt(clientX, clientY, nextPayload, anchorEl) {
          if (!hasCopyablePayload(nextPayload)) return;
          const dialogContainer =
            (anchorEl?.closest?.("[role='dialog'], [role='alertdialog']") as HTMLElement | null) ??
            null;
          const maxX = typeof window !== "undefined" ? Math.max(8, window.innerWidth - 208) : clientX;
          const maxY = typeof window !== "undefined" ? Math.max(8, window.innerHeight - 148) : clientY;
          let x = Math.max(8, Math.min(clientX, maxX));
          let y = Math.max(8, Math.min(clientY, maxY));
          if (dialogContainer && typeof window !== "undefined") {
            const cs = window.getComputedStyle(dialogContainer);
            const hasContainingTransform =
              (cs.transform && cs.transform !== "none") ||
              (cs.translate && cs.translate !== "none") ||
              (cs.perspective && cs.perspective !== "none") ||
              (cs.filter && cs.filter !== "none");
            if (hasContainingTransform) {
              const rect = dialogContainer.getBoundingClientRect();
              x -= rect.left;
              y -= rect.top;
            }
          }
          setMenuState({
            x,
            y,
            payload: nextPayload,
            portalContainer: dialogContainer,
          });
        },
      }),
      [],
    );

    React.useEffect(() => {
      if (!menuState || typeof document === "undefined") return;
      const firstItem = menuRef.current?.querySelector<HTMLButtonElement>("[data-slot='context-menu-item']");
      firstItem?.focus({ preventScroll: true });

      const onPointerDown = (event: MouseEvent) => {
        if (menuRef.current?.contains(event.target as Node)) return;
        closeMenu();
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeMenu();
          return;
        }
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        const items = Array.from(
          menuRef.current?.querySelectorAll<HTMLButtonElement>("[data-slot='context-menu-item']") ?? [],
        );
        if (items.length === 0) return;
        event.preventDefault();
        const activeIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const nextIdx = activeIdx < 0 ? 0 : (activeIdx + delta + items.length) % items.length;
        items[nextIdx]?.focus({ preventScroll: true });
      };
      const onScrollOrBlur = () => closeMenu();

      document.addEventListener("mousedown", onPointerDown, true);
      document.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("scroll", onScrollOrBlur, true);
      window.addEventListener("blur", onScrollOrBlur);
      return () => {
        document.removeEventListener("mousedown", onPointerDown, true);
        document.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("scroll", onScrollOrBlur, true);
        window.removeEventListener("blur", onScrollOrBlur);
      };
    }, [menuState, closeMenu]);

    if (!menuState || typeof document === "undefined") return null;

    const { value, rowHeaders, rowValues, columnHeader, columnValues } = menuState.payload;
    const canCopyValue = hasValue(value);
    const canCopyRow = !!rowHeaders && rowHeaders.length > 0 && !!rowValues && rowValues.length > 0;
    const canCopyColumn = !!columnHeader && !!columnValues && columnValues.length > 0;

    const itemCls =
      "focus:bg-accent focus:text-accent-foreground hover:bg-accent hover:text-accent-foreground [&_svg]:text-muted-foreground relative flex w-full cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden select-none";

    const portalHost =
      menuState.portalContainer && menuState.portalContainer.isConnected
        ? menuState.portalContainer
        : document.body;

    return createPortal(
      <div
        ref={menuRef}
        role="menu"
        data-slot="context-menu-content"
        style={{ position: "fixed", left: menuState.x, top: menuState.y, pointerEvents: "auto" }}
        className="bg-popover text-popover-foreground pointer-events-auto z-50 min-w-[12rem] overflow-hidden rounded-md border p-1 shadow-md"
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        {canCopyValue && (
          <button
            type="button"
            role="menuitem"
            data-slot="context-menu-item"
            className={itemCls}
            onClick={() => {
              closeMenu();
              if (value !== null && value !== undefined) void copy(String(value));
            }}
          >
            <Copy aria-hidden className="size-4 shrink-0" />
            <span>نَسخ القيمة</span>
          </button>
        )}
        {canCopyValue && (canCopyRow || canCopyColumn) && (
          <div role="separator" data-slot="context-menu-separator" className="bg-border -mx-1 my-1 h-px" />
        )}
        {canCopyRow && (
          <button
            type="button"
            role="menuitem"
            data-slot="context-menu-item"
            className={itemCls}
            onClick={() => {
              closeMenu();
              if (rowHeaders && rowValues) void copy(formatRowAsTSV(rowHeaders, rowValues));
            }}
          >
            <Rows3 aria-hidden className="size-4 shrink-0" />
            <span>نَسخ الصَفّ كَ TSV</span>
          </button>
        )}
        {canCopyColumn && (
          <button
            type="button"
            role="menuitem"
            data-slot="context-menu-item"
            className={itemCls}
            onClick={() => {
              closeMenu();
              if (columnHeader && columnValues) {
                const rows = columnValues.map((v) => ({ [columnHeader]: v }));
                void copy(formatTableAsTSV([columnHeader], rows));
              }
            }}
          >
            <Columns3 aria-hidden className="size-4 shrink-0" />
            <span>نَسخ العَمود كَ TSV</span>
          </button>
        )}
      </div>,
      portalHost,
    );
  },
);

export function CopyContextMenu({
  children,
  value,
  rowHeaders,
  rowValues,
  columnHeader,
  columnValues,
  disabled,
  triggerClassName,
}: CopyContextMenuProps) {
  const payload: CopyContextPayload = {
    value,
    rowHeaders,
    rowValues,
    columnHeader,
    columnValues,
  };

  // لا شَيء نَنسَخه ⇒ اعرِض الأَطفال بِلا غِلاف، اترُك قائِمة المُتَصَفِّح تَعمَل.
  if (disabled || !hasCopyablePayload(payload)) {
    return <>{children}</>;
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <span className={triggerClassName ?? "block"}>{children}</span>
      </ContextMenuTrigger>
      <CopyContextMenuContentItems {...payload} />
    </ContextMenu>
  );
}
