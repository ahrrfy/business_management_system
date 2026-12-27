import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AppSelect } from "@/components/ui/AppSelect";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { trpc } from "@/lib/trpc";
import { Plus, AlertCircle, AlertTriangle } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import type { Tier } from "./posShared";

export interface QuickCustomerCreatedData {
  id: number;
  name: string;
  phone?: string | null;
  customerType?: string;
  defaultPriceTier?: Tier;
}

export interface QuickCustomerCreateFormProps {
  onCustomerCreated: (customerId: number, data?: QuickCustomerCreatedData) => void;
  initialName?: string;
  initialPhone?: string;
}

export function QuickCustomerCreateForm({
  onCustomerCreated,
  initialName = "",
  initialPhone = "",
}: QuickCustomerCreateFormProps) {
  const [newName, setNewName] = useState(initialName);
  const [newPhone, setNewPhone] = useState(initialPhone);
  const [newType, setNewType] = useState<string>("فرد");
  const [newTier, setNewTier] = useState<Tier>("RETAIL");
  const [formError, setFormError] = useState("");
  const [pickingId, setPickingId] = useState<number | null>(null);

  const utils = trpc.useUtils();
  const debouncedName = useDebouncedValue(newName.trim(), 300);
  const debouncedPhone = useDebouncedValue(newPhone.trim(), 300);
  const similarQ = trpc.customers.findSimilar.useQuery(
    {
      name: debouncedName.length >= 3 ? debouncedName : undefined,
      phones: debouncedPhone.length >= 7 ? [debouncedPhone] : undefined,
    },
    {
      enabled: debouncedName.length >= 3 || debouncedPhone.length >= 7,
      staleTime: 5_000,
    },
  );
  const similarMatches = similarQ.data ?? [];

  const createCustomer = trpc.customers.create.useMutation({
    onSuccess: async (created) => {
      await utils.customers.list.invalidate();
      await utils.customers.smartSearch.invalidate();
      const newCustId = created.customerId ?? created.id;
      if (newCustId != null) {
        await utils.customers.get.invalidate({ customerId: newCustId });
        onCustomerCreated(newCustId, {
          id: newCustId,
          name: newName.trim(),
          phone: newPhone.trim() || null,
          customerType: newType,
          defaultPriceTier: newTier,
        });
      }
    },
    onError: (err) => {
      setFormError(err.message);
    },
  });

  return (
    <div className="p-3.5 rounded-lg border bg-muted/20 space-y-3">
      <div className="text-xs font-bold text-foreground flex items-center gap-1.5">
        <Plus className="size-3.5 text-primary" aria-hidden />
        تسجيل زبون جديد سريع للفاتورة
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="space-y-1">
          <Label htmlFor="new-cust-name" className="text-xs">
            اسم الزبون *
          </Label>
          <Input
            id="new-cust-name"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="مثال: علي كريم"
            className="h-9 text-xs"
            autoFocus
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="new-cust-phone" className="text-xs">
            رقم الهاتف
          </Label>
          <IntlPhoneInput
            id="new-cust-phone"
            value={newPhone}
            onChange={setNewPhone}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="new-cust-type" className="text-xs">نوع العميل</Label>
          <AppSelect
            id="new-cust-type"
            aria-label="نوع العميل"
            value={newType}
            onValueChange={setNewType}
            size="sm"
          >
            <option value="فرد">فرد</option>
            <option value="تاجر">تاجر</option>
            <option value="مؤسسة">مؤسسة</option>
            <option value="شركة">شركة</option>
            <option value="حكومي">حكومي</option>
          </AppSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="new-cust-tier" className="text-xs">فئة السعر</Label>
          <AppSelect
            id="new-cust-tier"
            aria-label="فئة السعر"
            value={newTier}
            onValueChange={(val) => setNewTier(val as Tier)}
            size="sm"
          >
            <option value="RETAIL">مفرد</option>
            <option value="WHOLESALE">جملة</option>
            <option value="GOVERNMENT">مؤسسات ودوائر</option>
          </AppSelect>
        </div>
      </div>

      {similarMatches.length > 0 && (
        <div className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2.5 text-xs space-y-1.5">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--sem-warn)]">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span>تنبيه: يوجد زبون مسجّل باسم أو هاتف مشابه (اختره لمنع تشتّت الذمة):</span>
          </div>
          <div className="space-y-1">
            {similarMatches.slice(0, 3).map((m) => (
              <div key={m.id} className="flex items-center justify-between gap-2 rounded bg-background/80 px-2 py-1">
                <span className="truncate">
                  <b>{m.name}</b>
                  {m.phone ? <span className="ms-1.5 font-mono text-2xs text-muted-foreground" dir="ltr">{m.phone}</span> : null}
                  {m.isActive === false ? <span className="ms-1.5 text-2xs text-destructive">(حساب معطّل)</span> : null}
                </span>
                {m.isActive !== false && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={pickingId != null}
                    className="h-6 px-2 text-xs shrink-0"
                    onClick={async () => {
                      const targetId = Number(m.id);
                      setPickingId(targetId);
                      try {
                        const full = await utils.customers.get.fetch({ customerId: targetId });
                        onCustomerCreated(
                          targetId,
                          full
                            ? ({
                                ...full,
                                id: Number(full.id),
                                name: full.name,
                                phone: full.phone ?? null,
                                customerType: full.customerType ?? undefined,
                                defaultPriceTier: (full.defaultPriceTier as Tier | undefined) ?? "RETAIL",
                              } as QuickCustomerCreatedData)
                            : undefined,
                        );
                      } catch {
                        onCustomerCreated(targetId);
                      } finally {
                        setPickingId(null);
                      }
                    }}
                  >
                    {pickingId === Number(m.id) ? "جارٍ…" : "اختيار هذا الزبون"}
                  </Button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {formError && (
        <div className="text-xs text-destructive flex items-center gap-1">
          <AlertCircle className="size-3.5 shrink-0" aria-hidden />
          {formError}
        </div>
      )}

      <Button
        type="button"
        className="w-full text-xs font-bold"
        disabled={!newName.trim() || createCustomer.isPending}
        onClick={() =>
          createCustomer.mutate({
            name: newName.trim(),
            phone: newPhone.trim() || undefined,
            customerType: newType as any,
            defaultPriceTier: newTier,
          })
        }
      >
        {createCustomer.isPending ? ACTION_LABELS.saving : "حفظ واختيار العميل"}
      </Button>
    </div>
  );
}
