import { LayoutTemplate, Play } from "lucide-react";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { type RouterOutputs } from "@/lib/trpc";
import { openWhatsApp, sanitizeForWhatsApp } from "@/lib/whatsapp";
import { ACTION_LABELS } from "@shared/actionLabels";

type WaTemplateRow = RouterOutputs["integrations"]["templates"]["list"][number];

const selectCls =
  "h-9 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

export const STATIC_VAR_PREFIX = "static:";
const STATIC_OPTION_VALUE = "__static__";

export const BROADCAST_VAR_FIELD_OPTIONS = [
  { v: "", l: "اختر مصدر المتغير..." },
  { v: "name", l: "اسم العميل" },
  { v: "currentBalance", l: "الرصيد الحالي" },
  { v: "phone", l: "رقم الهاتف" },
  { v: "phoneE164", l: "رقم الهاتف (دولي)" },
  { v: STATIC_OPTION_VALUE, l: "قيمة نصية ثابتة" },
] as const;

export function isBroadcastVarMapped(raw: string | undefined): boolean {
  if (!raw) return false;
  if (raw.startsWith(STATIC_VAR_PREFIX)) {
    return raw.slice(STATIC_VAR_PREFIX.length).trim().length > 0;
  }
  return raw.trim().length > 0;
}

export function buildBroadcastPreviewText(
  template: WaTemplateRow | null,
  varsMap: Record<string, string>,
): string {
  if (!template) return "";
  let text = template.bodyText ?? "";
  for (let i = 1; i <= template.variableCount; i++) {
    const raw = varsMap[String(i)];
    let label: string | null = null;
    if (raw?.startsWith(STATIC_VAR_PREFIX)) {
      const val = raw.slice(STATIC_VAR_PREFIX.length).trim();
      label = val || null;
    } else if (raw) {
      label = BROADCAST_VAR_FIELD_OPTIONS.find((o) => o.v === raw)?.l ?? raw;
    }
    text = text.replace(
      new RegExp(`\\{\\{\\s*${i}\\s*\\}\\}`, "g"),
      label ? `«${label}»` : `{{${i}}}`,
    );
  }
  return text;
}

export function BroadcastTemplatePicker({
  templates,
  isLoading,
  isError,
  selectedId,
  onSelect,
  varsMap,
  onVarsMapChange,
}: {
  templates: WaTemplateRow[];
  isLoading: boolean;
  isError: boolean;
  selectedId: number | null;
  onSelect: (id: number | null) => void;
  varsMap: Record<string, string>;
  onVarsMapChange: (m: Record<string, string>) => void;
}) {
  const selected = templates.find((t) => Number(t.id) === selectedId) ?? null;
  const preview = buildBroadcastPreviewText(selected, varsMap);

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-sm flex items-center gap-1.5">
          <LayoutTemplate aria-hidden className="size-4" /> القالب
        </CardTitle>
        <CardDescription>
          قوالب تسويقية (Marketing) معتمدة عند Meta فقط — الوسيلة الوحيدة للارسال الجماعي خارج نافذة الرد الحر.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {isLoading && <p className="text-xs text-muted-foreground">{ACTION_LABELS.loading}</p>}
        {isError && <p className="text-xs text-destructive">تعذر تحميل القوالب.</p>}
        {!isLoading && !isError && templates.length === 0 && (
          <p className="text-xs text-muted-foreground">
            لا قوالب تسويقية معتمدة بعد — زامنها من اعدادات مركز واتساب.
          </p>
        )}
        {!isLoading && templates.length > 0 && (
          <AppSelect
            aria-label="قالب البث التسويقي"
            className={`${selectCls} w-full`}
            value={String(selectedId ?? "")}
            onValueChange={(next) => {
              onSelect(next ? Number(next) : null);
              onVarsMapChange({});
            }}
          >
            <option value="">اختر قالبا...</option>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ({t.language})
              </option>
            ))}
          </AppSelect>
        )}
        {selected && selected.variableCount > 0 && (
          <div className="space-y-2">
            <label className="text-xs text-muted-foreground">
              ربط متغيرات القالب بحقول العميل او بقيم ثابتة بنفس الترتيب المعتمد
            </label>
            <div className="grid sm:grid-cols-2 gap-2.5">
              {Array.from({ length: selected.variableCount }, (_, idx) => idx + 1).map((i) => {
                const key = String(i);
                const current = varsMap[key] ?? "";
                const isStatic = current.startsWith(STATIC_VAR_PREFIX);
                const selectVal = isStatic ? STATIC_OPTION_VALUE : current;
                const staticText = isStatic ? current.slice(STATIC_VAR_PREFIX.length) : "";

                return (
                  <div key={i} className="space-y-1.5 rounded-md border p-2">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-mono text-muted-foreground w-10 shrink-0">
                        {`{{${i}}}`}
                      </span>
                      <AppSelect
                        aria-label={`ربط المتغير ${i}`}
                        className={`${selectCls} flex-1`}
                        value={selectVal}
                        onValueChange={(next) => {
                          if (next === STATIC_OPTION_VALUE) {
                            onVarsMapChange({ ...varsMap, [key]: STATIC_VAR_PREFIX });
                          } else {
                            onVarsMapChange({ ...varsMap, [key]: next });
                          }
                        }}
                      >
                        {BROADCAST_VAR_FIELD_OPTIONS.map((o) => (
                          <option key={o.v} value={o.v}>
                            {o.l}
                          </option>
                        ))}
                      </AppSelect>
                    </div>
                    {isStatic && (
                      <Input
                        aria-label={`القيمة الثابتة للمتغير ${i}`}
                        value={staticText}
                        onChange={(e) =>
                          onVarsMapChange({
                            ...varsMap,
                            [key]: `${STATIC_VAR_PREFIX}${e.target.value}`,
                          })
                        }
                        maxLength={180}
                        placeholder={`ادخل القيمة الثابتة للمتغير {{${i}}}`}
                        className="h-8 text-xs"
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {selected && (
          <div className="space-y-1.5">
            <div className="rounded-md border bg-background p-2.5 text-xs whitespace-pre-wrap">
              {preview || "—"}
            </div>
            {preview && (
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="text-xs h-7 gap-1 text-[var(--sem-pos)] hover:text-[var(--sem-pos)] hover:bg-[var(--sem-pos-bg)]"
                  onClick={() => openWhatsApp(null, sanitizeForWhatsApp(preview))}
                  title="معاينة النص في واتساب"
                >
                  <Play aria-hidden className="size-3" /> معاينة في واتساب
                </Button>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
