import * as React from "react";
import * as SwitchPrimitive from "@radix-ui/react-switch";

import { cn } from "@/lib/utils";

function Switch({
  className,
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "peer data-[state=checked]:bg-primary data-[state=checked]:border-primary data-[state=unchecked]:bg-input/90 focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] dark:data-[state=unchecked]:bg-[#1b2535] inline-flex h-6 w-10 shrink-0 items-center rounded-full border border-input shadow-[inset_0_1px_2px_rgba(15,23,42,0.12)] transition-all duration-150 outline-none focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(
          "bg-white dark:data-[state=unchecked]:bg-slate-200 dark:data-[state=checked]:bg-white pointer-events-none block size-5 rounded-full shadow-[0_1px_2px_rgba(0,0,0,0.24)] ring-0 transition-transform duration-150 data-[state=checked]:translate-x-[calc(100%-2px)] rtl:data-[state=checked]:-translate-x-[calc(100%-2px)] data-[state=unchecked]:translate-x-0"
        )}
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };
