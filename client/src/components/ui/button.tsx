import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-[var(--ui-radius-control)] text-sm font-medium transition-all active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground shadow-[0_1px_2px_rgba(10,107,83,0.28),inset_0_1px_0_rgba(255,255,255,0.26)] hover:brightness-[1.06]",
        destructive:
          "bg-destructive text-white shadow-[0_1px_2px_rgba(218,54,51,0.28),inset_0_1px_0_rgba(255,255,255,0.22)] hover:bg-destructive/90 focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/75",
        outline:
          "border border-border/85 bg-card/90 shadow-[0_1px_2px_rgba(15,23,42,0.05),inset_0_1px_0_rgba(255,255,255,0.78)] hover:bg-accent/70 hover:border-ring/40 dark:bg-[#182232]/85 dark:border-input dark:shadow-[0_1px_2px_rgba(0,0,0,0.38),inset_0_1px_0_rgba(255,255,255,0.08)] dark:hover:bg-[#1f2c40] dark:hover:border-ring/45",
        secondary:
          "bg-secondary text-secondary-foreground border border-border/60 shadow-[inset_0_1px_0_rgba(255,255,255,0.65)] hover:bg-secondary/80 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]",
        ghost:
          "hover:bg-accent/80 dark:hover:bg-accent/60",
        link: "text-[#0066cc] dark:text-[#58a6ff] underline-offset-4 hover:underline",
        /* — variants دلاليّة (٢٥/٨/٢٦) —
           استعمل كلٌّ منها بدل تركيب صنف الخلفية من اسم التوكن أو تقليل hover بألفا؛ الأوّل
           **لا يُلغي** `hover:bg-primary/90` من variant
           default (Codex #801 ×3)، والثاني يقصر اللون بألفا فيُسقط التباين إلى ~3.5:1 على
           cream background (Codex #814 P2). و`text-white` وحدها تسقط تحت 2.18:1 في الغامق
           (Codex #800/#812/#813).
           الحلّ الثلاثيّ:
             (١) صنف التعبئة الدلالي المكتمل (يُقلَب حسب الوضع)
             (٢) `text-background` = النصّ يعكس الوضع دائماً ⇒ تباين WCAG صحيح
             (٣) صنف hover الدلالي المكتمل = تعبئة opaque مختلفة (أغمق في الفاتح، أفتح
                  في الغامق) — بلا ألفا يقصر التباين. */
        success:
          "bg-[var(--sem-pos)] text-background hover:bg-[var(--sem-pos-hover)]",
        warning:
          "bg-[var(--sem-warn)] text-background hover:bg-[var(--sem-warn-hover)]",
        info:
          "bg-[var(--sem-info)] text-background hover:bg-[var(--sem-info-hover)]",
      },
      size: {
        default: "h-[var(--ui-control)] px-4 py-2 has-[>svg]:px-3",
        sm: "h-[var(--ui-control-sm)] rounded-[var(--ui-radius-control)] gap-1.5 px-3 has-[>svg]:px-2.5",
        lg: "h-[var(--ui-control-lg)] rounded-[var(--ui-radius-control)] px-6 has-[>svg]:px-4",
        icon: "size-[var(--ui-control)]",
        "icon-sm": "size-[var(--ui-control-sm)]",
        "icon-lg": "size-[var(--ui-control-lg)]",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
);

function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  }) {
  const Comp = asChild ? Slot : "button";

  return (
    <Comp
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };
