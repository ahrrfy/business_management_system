import { useEffect, useRef, useState } from "react";
import { Banknote, CheckCircle2, CreditCard, Loader2, Split } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { D, fmt } from "@/lib/money";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSplitTender } from "@/components/payments/useSplitTender";
import { SplitTenderButton } from "@/components/payments/SplitTenderButton";
import type { AppliedTenderLeg } from "@/components/payments/splitTender";

export type InboundTenderMode = "CASH" | "CARD" | "SPLIT";

export interface InboundTenderSelection {
  mode: InboundTenderMode;
  paymentMethod?: "CASH" | "CARD";
  reference?: string;
  externalPaymentAttemptId?: number;
  externalPaymentDeviceId?: string;
  payments?: AppliedTenderLeg[];
  hasCashLeg: boolean;
  ready: boolean;
  problem?: string | null;
}

export const DEFAULT_CASH_TENDER: InboundTenderSelection = {
  mode: "CASH",
  paymentMethod: "CASH",
  hasCashLeg: true,
  ready: true,
  problem: null,
};

function hasExternalPaymentRpc(): boolean {
  const anyTrpc = trpc as unknown as Record<string, any>;
  return Boolean(
    anyTrpc?.delivery?.fulfillment?.charges?.initiateExternalPayment ||
      anyTrpc?.reception?.initiateExternalPayment ||
      anyTrpc?.sales?.initiateExternalPayment,
  );
}

function ActiveCardOrSplitController({
  branchId,
  sessionKey,
  due,
  mode,
  disabled,
  onChange,
}: {
  branchId: number;
  sessionKey: string;
  due: string;
  mode: "CARD" | "SPLIT";
  disabled?: boolean;
  onChange: (next: InboundTenderSelection) => void;
}) {
  const draft = useSplitTender({
    branchId,
    sessionKey: `${sessionKey}:${mode}`,
    channel: "DELIVERY_COLLECTION",
    canConfirm: true,
    disabled,
  });

  useEffect(() => {
    if (!draft.ready) return;
    const dueStr = D(due || "0").toFixed(2);
    if (mode === "CARD") {
      if (draft.parts.length !== 1 || draft.parts[0]?.method !== "CARD") {
        draft.reset();
        draft.add();
      } else if (D(draft.parts[0].amount || "0").toFixed(2) !== dueStr && !draft.parts[0].proof?.confirmed) {
        draft.update(draft.parts[0].id, { amount: dueStr });
      }
    } else if (mode === "SPLIT" && draft.parts.length === 0) {
      draft.enable(dueStr);
    }
  }, [draft.ready, draft.parts.length, due, mode]);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const lastEmittedRef = useRef<string>("");

  const partsSignature = draft.parts
    .map(
      (p) =>
        `${p.id}:${p.method}:${p.amount}:${p.reference}:${p.proof?.attemptId ?? ""}:${p.proof?.deviceId ?? ""}:${p.proof?.confirmed ? 1 : 0}`,
    )
    .join("|");

  useEffect(() => {
    if (!draft.ready) return;
    const emitSelection = (next: InboundTenderSelection) => {
      const serialized = JSON.stringify(next);
      if (lastEmittedRef.current === serialized) return;
      lastEmittedRef.current = serialized;
      onChangeRef.current(next);
    };
    const dueStr = D(due || "0").toFixed(2);
    if (D(dueStr).lte(0)) {
      emitSelection({ mode, paymentMethod: "CARD", hasCashLeg: false, ready: true, problem: null });
      return;
    }
    const problem = draft.problem(dueStr);
    const totals = draft.totals(dueStr);
    if (problem || totals.remaining.gt(0)) {
      emitSelection({
        mode,
        hasCashLeg: mode === "SPLIT" ? draft.hasCash : false,
        ready: false,
        problem: problem ?? `متبق غير مغطى: ${fmt(totals.remaining.toFixed(2))} د.ع`,
      });
      return;
    }
    const applied = draft.appliedPayments(dueStr);
    if (!applied) {
      emitSelection({
        mode,
        hasCashLeg: mode === "SPLIT" ? draft.hasCash : false,
        ready: false,
        problem: draft.error ?? "أكمل تأكيد البطاقة أولاً",
      });
      return;
    }
    if (mode === "CARD" && applied.singleLeg?.method === "CARD") {
      emitSelection({
        mode: "CARD",
        paymentMethod: "CARD",
        reference: applied.singleLeg.reference,
        externalPaymentAttemptId: applied.singleLeg.externalPaymentAttemptId,
        externalPaymentDeviceId: applied.singleLeg.externalPaymentDeviceId,
        payments: applied.legs,
        hasCashLeg: false,
        ready: true,
        problem: null,
      });
      return;
    }
    const hasCash = applied.legs.some((l) => l.method === "CASH" && D(l.amount).gt(0));
    emitSelection({
      mode,
      payments: applied.legs,
      hasCashLeg: hasCash,
      ready: true,
      problem: null,
    });
  }, [draft.ready, partsSignature, draft.error, due, mode]); // eslint-disable-line react-hooks/exhaustive-deps

  const cardPart = mode === "CARD" ? draft.parts[0] : null;
  if (mode === "CARD") {
    return (
      <div className="rounded-lg border bg-background/80 p-2.5 space-y-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={cardPart?.reference ?? ""}
            disabled={disabled || draft.pendingId != null}
            onChange={(e) => {
              if (!cardPart) return;
              draft.update(cardPart.id, {
                amount: D(due || "0").toFixed(2),
                reference: e.target.value,
              });
            }}
            placeholder="رقم إيصال جهاز البطاقة (POS Reference)"
            aria-label="رقم إيصال جهاز البطاقة"
            className="h-8 flex-1 font-mono text-xs"
            dir="ltr"
          />
          <Button
            type="button"
            size="sm"
            variant={cardPart?.proof?.confirmed ? "outline" : "default"}
            className="h-8 text-xs font-bold"
            disabled={
              disabled ||
              !cardPart ||
              !cardPart.reference.trim() ||
              D(due || "0").lte(0) ||
              draft.pendingId != null
            }
            onClick={() => cardPart && void draft.confirm(cardPart.id)}
          >
            {draft.pendingId != null ? (
              <Loader2 aria-hidden className="size-3.5 animate-spin" />
            ) : cardPart?.proof?.confirmed ? (
              <>
                <CheckCircle2 aria-hidden className="size-3.5 text-[var(--sem-pos)]" />
                <span>بطاقة مؤكدة</span>
              </>
            ) : (
              "تأكيد الدفع بالبطاقة"
            )}
          </Button>
        </div>
        {draft.error && <p className="text-destructive font-semibold">{draft.error}</p>}
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <SplitTenderButton draft={draft} due={D(due || "0").toFixed(2)} disabled={disabled} />
      {draft.error && <span className="text-destructive font-semibold">{draft.error}</span>}
    </div>
  );
}

export function DeliveryInboundTenderPicker({
  branchId,
  sessionKey,
  due,
  disabled,
  value,
  onChange,
}: {
  branchId: number;
  sessionKey: string;
  due: string;
  disabled?: boolean;
  value: InboundTenderSelection;
  onChange: (next: InboundTenderSelection) => void;
}) {
  const [fallbackRef, setFallbackRef] = useState("");
  const rpcAvailable = hasExternalPaymentRpc();

  const selectMode = (nextMode: InboundTenderMode) => {
    if (nextMode === "CASH") {
      onChange(DEFAULT_CASH_TENDER);
    } else if (!rpcAvailable) {
      onChange({
        mode: nextMode,
        paymentMethod: "CARD",
        reference: fallbackRef.trim() || undefined,
        hasCashLeg: false,
        ready: fallbackRef.trim().length > 0,
        problem: fallbackRef.trim().length > 0 ? null : "أدخل رقم إيصال جهاز البطاقة",
      });
    } else {
      onChange({
        mode: nextMode,
        hasCashLeg: nextMode === "SPLIT",
        ready: false,
        problem: "أكمل تأكيد دفعة البطاقة قبل الحفظ",
      });
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="وسيلة الاستلام">
        <Button
          type="button"
          size="sm"
          variant={value.mode === "CASH" ? "default" : "outline"}
          className="h-8 text-xs font-bold gap-1"
          disabled={disabled}
          onClick={() => selectMode("CASH")}
        >
          <Banknote aria-hidden className="size-3.5" />
          نقدي
        </Button>
        <Button
          type="button"
          size="sm"
          variant={value.mode === "CARD" ? "default" : "outline"}
          className="h-8 text-xs font-bold gap-1"
          disabled={disabled}
          onClick={() => selectMode("CARD")}
        >
          <CreditCard aria-hidden className="size-3.5" />
          بطاقة
        </Button>
        <Button
          type="button"
          size="sm"
          variant={value.mode === "SPLIT" ? "default" : "outline"}
          className="h-8 text-xs font-bold gap-1"
          disabled={disabled}
          onClick={() => selectMode("SPLIT")}
        >
          <Split aria-hidden className="size-3.5" />
          تقسيم (نقدي + بطاقة)
        </Button>
      </div>

      {value.mode !== "CASH" && rpcAvailable && (
        <ActiveCardOrSplitController
          branchId={branchId}
          sessionKey={sessionKey}
          due={due}
          mode={value.mode}
          disabled={disabled}
          onChange={onChange}
        />
      )}

      {value.mode !== "CASH" && !rpcAvailable && (
        <Input
          value={fallbackRef}
          disabled={disabled}
          onChange={(e) => {
            const ref = e.target.value;
            setFallbackRef(ref);
            onChange({
              mode: value.mode,
              paymentMethod: "CARD",
              reference: ref.trim() || undefined,
              hasCashLeg: false,
              ready: ref.trim().length > 0,
              problem: ref.trim().length > 0 ? null : "أدخل رقم إيصال جهاز البطاقة",
            });
          }}
          placeholder="رقم إيصال جهاز البطاقة"
          aria-label="رقم إيصال جهاز البطاقة"
          className="h-8 font-mono text-xs"
          dir="ltr"
        />
      )}
    </div>
  );
}
