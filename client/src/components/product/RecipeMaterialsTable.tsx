import { Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatIqd, moneyInput, round2 } from "@/lib/money";
import { cn } from "@/lib/utils";
import type { RecipeController } from "./useProductRecipe";
type Props = Pick<
  RecipeController,
  | "can"
  | "currentRecipe"
  | "isEditing"
  | "formLines"
  | "stockData"
  | "stockCheckQ"
  | "handleRemoveLine"
  | "handleLineQtyChange"
  | "handleToggleVariantChoice"
>;
export function RecipeMaterialsTable({
  can,
  currentRecipe,
  isEditing,
  formLines,
  stockData,
  stockCheckQ,
  handleRemoveLine,
  handleLineQtyChange,
  handleToggleVariantChoice,
}: Props) {
  return (
    <>
      {/* جدول مكونات الوصفة */}
      <div className="rounded-lg border overflow-hidden max-h-[520px] overflow-y-auto">
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-start border-collapse">
            <thead className="bg-muted/40 text-muted-foreground border-b text-2xs">
              <tr>
                <th className="py-2 px-3 text-start font-medium">#</th>
                <th className="py-2 px-3 text-start font-medium">
                  المادة الخام / المكوّن
                </th>
                <th className="py-2 px-3 text-start font-medium">
                  رمز الصنف
                </th>
                <th className="py-2 px-3 text-start font-medium">الوحدة</th>
                <th className="py-2 px-3 text-center font-medium">
                  الكمية المطلوبة
                </th>
                <th className="py-2 px-3 text-center font-medium">
                  المتوفر في الفرع
                </th>
                <th className="py-2 px-3 text-end font-medium">
                  تكلفة الوحدة (د.ع)
                </th>
                <th className="py-2 px-3 text-end font-medium">
                  إجمالي البند (د.ع)
                </th>
                {isEditing && (
                  <th className="py-2 px-3 text-center font-medium w-16">
                    إجراء
                  </th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {(isEditing ? formLines : currentRecipe?.lines || []).length ===
              0 ? (
                <tr>
                  <td
                    colSpan={isEditing ? 9 : 8}
                    className="py-6 text-center text-muted-foreground text-xs"
                  >
                    لا توجد مواد مضافة في هذه الوصفة حتى الآن
                  </td>
                </tr>
              ) : (
                (isEditing ? formLines : currentRecipe?.lines || []).map(
                  (line, idx) => {
                    const lineQty = moneyInput(line.qtyPerOutputBase);
                    const lineCost = round2(
                      lineQty.mul(moneyInput(line.inputCostPrice)),
                    );
                    const compStock = stockData?.components.find(
                      (c) => c.variantId === line.inputVariantId,
                    );

                    return (
                      <tr
                        key={`${line.inputVariantId}-${idx}`}
                        className="hover:bg-muted/20"
                      >
                        <td className="py-2.5 px-3 text-muted-foreground text-2xs">
                          {idx + 1}
                        </td>
                        <td className="py-2.5 px-3 font-medium text-foreground">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span>
                              {line.inputProductName ||
                                `مادة خام (#${line.inputVariantId})`}
                            </span>
                            {!isEditing && Boolean(line.allowVariantChoice) && (
                              <Badge variant="secondary" className="text-2xs font-normal">
                                تحديد اللون/المتغير عند الطلب
                              </Badge>
                            )}
                          </div>
                          {isEditing && (() => {
                            const siblingCount = "activeVariantCount" in line && line.activeVariantCount != null
                              ? Number(line.activeVariantCount)
                              : null;
                            const checked = Boolean(line.allowVariantChoice);
                            if (siblingCount !== null && siblingCount <= 1 && !checked) {
                              return (
                                <span className="block text-2xs text-muted-foreground mt-1">
                                  متغير واحد فعّال — أضف متغيرات للمادة لتفعيل الاختيار عند الطلب
                                </span>
                              );
                            }
                            return (
                              <label className="mt-1.5 inline-flex items-center gap-1.5 text-2xs font-normal text-muted-foreground cursor-pointer select-none">
                                <input
                                  type="checkbox"
                                  className="size-3.5 accent-primary rounded"
                                  checked={checked}
                                  onChange={(e) => handleToggleVariantChoice(idx, e.target.checked)}
                                />
                                <span>تحديد اللون/المتغير عند الطلب</span>
                              </label>
                            );
                          })()}
                          {line.notes && (
                            <span className="block text-2xs text-muted-foreground mt-0.5">
                              {line.notes}
                            </span>
                          )}
                        </td>
                        <td
                          className="py-2.5 px-3 text-muted-foreground font-mono"
                          dir="ltr"
                        >
                          {line.inputSku || "-"}
                        </td>
                        <td className="py-2.5 px-3 text-muted-foreground">
                          {"unitName" in line && line.unitName
                            ? line.unitName
                            : ("units" in line &&
                                line.units?.find((u) => u.isBaseUnit)
                                  ?.unitName) ||
                              "وحدة"}
                        </td>
                        <td className="py-2.5 px-3 text-center">
                          {isEditing ? (
                            <Input
                              type="number"
                              step="0.0001"
                              min="0.0001"
                              aria-label={`الكمية لكل وحدة إنتاج — البند ${idx + 1}`}
                              value={line.qtyPerOutputBase}
                              onChange={(e) =>
                                handleLineQtyChange(idx, e.target.value)
                              }
                              className="h-7 w-24 mx-auto text-center text-xs font-mono"
                              dir="ltr"
                            />
                          ) : (
                            <span className="font-bold font-mono" dir="ltr">
                              {line.qtyPerOutputBase}
                            </span>
                          )}
                        </td>
                        {/* عمود المتوفر في الفرع */}
                        <td className="py-2.5 px-3 text-center">
                          {compStock ? (
                            <Badge
                              variant="outline"
                              className={cn(
                                "text-2xs font-mono",
                                compStock.available > 0
                                  ? compStock.isLimiting
                                    ? "border-[var(--sem-warn)]/40 text-[var(--sem-warn)] bg-[var(--sem-warn-bg)]"
                                    : "border-[var(--sem-pos)]/40 text-[var(--sem-pos)] bg-[var(--sem-pos-bg)]"
                                  : "border-destructive/40 text-destructive bg-destructive/10",
                              )}
                            >
                              {compStock.available > 0
                                ? `متوفر: ${compStock.available}`
                                : "غير متوفر"}
                            </Badge>
                          ) : (
                            <Badge
                              variant="outline"
                              className="text-2xs font-mono text-muted-foreground border-border bg-muted/40"
                            >
                              {!can("production.recipes.checkStockAvailability")
                                ? "غير مفوض"
                                : stockCheckQ.isError
                                  ? "تعذر الفحص"
                                  : stockCheckQ.isFetching
                                    ? "جارٍ الفحص"
                                    : !stockData
                                      ? "حدد الفرع"
                                      : "غير مسجل"}
                            </Badge>
                          )}
                        </td>
                        <td
                          className="py-2.5 px-3 text-end font-mono text-muted-foreground"
                          dir="ltr"
                        >
                          {formatIqd(line.inputCostPrice)}
                        </td>
                        <td
                          className="py-2.5 px-3 text-end font-bold font-mono text-foreground"
                          dir="ltr"
                        >
                          {formatIqd(lineCost.toString())}
                        </td>
                        {isEditing && (
                          <td className="py-2.5 px-3 text-center">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              aria-label={`حذف المادة رقم ${idx + 1}`}
                              onClick={() => handleRemoveLine(idx)}
                              className="size-7 p-0 text-destructive hover:bg-destructive/10"
                            >
                              <Trash2 className="size-3.5" />
                            </Button>
                          </td>
                        )}
                      </tr>
                    );
                  },
                )
              )}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
