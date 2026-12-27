import * as React from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";

import { cn } from "@/lib/utils";

function Tabs({
  className,
  dir = "rtl",
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Root>) {
  return (
    <TabsPrimitive.Root
      data-slot="tabs"
      dir={dir}
      className={cn("flex flex-col gap-2.5", className)}
      {...props}
    />
  );
}

function TabsList({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.List>) {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      className={cn(
        "inline-flex min-h-[calc(var(--ui-control)+0.25rem)] w-fit max-w-full flex-nowrap items-center justify-start gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 text-muted-foreground shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        className
      )}
      {...props}
    />
  );
}

function TabsTrigger({
  className,
  onFocus,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      onFocus={(e) => {
        e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        onFocus?.(e);
      }}
      className={cn(
        "inline-flex min-h-[var(--ui-control-sm)] shrink-0 items-center justify-center gap-1.5 rounded-lg border border-transparent px-3 py-1 text-sm font-medium whitespace-nowrap text-muted-foreground transition-[color,background-color,border-color,box-shadow,transform] duration-150 outline-none hover:text-foreground active:scale-[0.985] focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))] disabled:pointer-events-none disabled:opacity-50 data-[state=active]:border-border/80 data-[state=active]:bg-[var(--macos-pill-bg,var(--card))] data-[state=active]:font-semibold data-[state=active]:text-foreground data-[state=active]:shadow-[var(--macos-pill-shadow)] dark:data-[state=active]:border-[#2a3850] [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    />
  );
}

function TabsContent({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn("flex-1 outline-none", className)}
      {...props}
    />
  );
}

export { Tabs, TabsList, TabsTrigger, TabsContent };
