import * as React from "react";
import * as LabelPrimitive from "@radix-ui/react-label";

import { cn } from "@/lib/utils";

const LABELABLE_SELECTOR = [
  'input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([aria-hidden="true"])',
  'select:not([aria-hidden="true"])',
  'textarea:not([aria-hidden="true"])',
  'button[role="switch"]:not([aria-hidden="true"])',
  'button[role="checkbox"]:not([aria-hidden="true"])',
  'button[role="combobox"]:not([aria-hidden="true"])',
  'button[data-slot="select-trigger"]:not([aria-hidden="true"])',
].join(",");

function findSingleTargetControl(scope: HTMLElement, labelEl: HTMLLabelElement): HTMLElement | null {
  const labels = scope.querySelectorAll("label");
  if (labels.length !== 1 || labels[0] !== labelEl) return null;
  const controls = Array.from(scope.querySelectorAll<HTMLElement>(LABELABLE_SELECTOR)).filter(
    (c) => !c.closest("label"),
  );
  return controls.length === 1 ? controls[0]! : null;
}

function Label({
  className,
  htmlFor,
  ref,
  ...props
}: React.ComponentProps<typeof LabelPrimitive.Root>) {
  const innerRef = React.useRef<HTMLLabelElement | null>(null);
  const autoId = React.useId();

  const mergedRef = React.useCallback(
    (node: HTMLLabelElement | null) => {
      innerRef.current = node;
      if (typeof ref === "function") ref(node);
      else if (ref) (ref as React.MutableRefObject<HTMLLabelElement | null>).current = node;
    },
    [ref],
  );

  React.useLayoutEffect(() => {
    if (htmlFor) return;
    const labelEl = innerRef.current;
    if (!labelEl || labelEl.querySelector(LABELABLE_SELECTOR)) return;

    const parent = labelEl.parentElement;
    if (!parent) return;

    let target = findSingleTargetControl(parent, labelEl);
    if (
      !target &&
      parent.querySelectorAll(LABELABLE_SELECTOR).length === 0 &&
      parent.parentElement
    ) {
      target = findSingleTargetControl(parent.parentElement, labelEl);
    }
    if (!target) return;

    if (target.id) {
      const alreadyClaimed = Array.from(document.querySelectorAll("label")).some(
        (l) => l !== labelEl && l.htmlFor === target!.id,
      );
      if (alreadyClaimed) return;
      labelEl.htmlFor = target.id;
      return () => {
        if (labelEl.htmlFor === target!.id) labelEl.removeAttribute("for");
      };
    }

    target.id = autoId;
    labelEl.htmlFor = autoId;
    return () => {
      if (target && target.id === autoId) target.removeAttribute("id");
      if (labelEl.htmlFor === autoId) labelEl.removeAttribute("for");
    };
  }, [htmlFor, autoId]);

  return (
    <LabelPrimitive.Root
      ref={mergedRef}
      htmlFor={htmlFor}
      data-slot="label"
      className={cn(
        "flex items-center gap-2 text-sm leading-none font-medium select-none group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50",
        className
      )}
      {...props}
    />
  );
}

export { Label };
