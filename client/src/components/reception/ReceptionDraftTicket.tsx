import { notify } from "@/lib/notify";
import { fmtDate } from "@/lib/date";
import { trpc } from "@/lib/trpc";
import { printDraftTicket } from "@/lib/printing/draftTicket";
import { reservePrintWindow, releaseReservedPrintWindow } from "@/lib/printing/brand";
import { formatAddressWithGovernorate } from "@shared/governorates";
export interface ReceptionDraftTicketInput {
  utils: ReturnType<typeof trpc.useUtils>;
}
export async function ReceptionDraftTicket(
  { utils }: ReceptionDraftTicketInput,
  draftId: number,
) {
  reservePrintWindow();
  try {
    const d = await utils.reception.draftGet.fetch(
      { draftId },
      { staleTime: 0 },
    );
    const rawOrderDelivery = (d as {
      orderDelivery?: {
        partyName?: string | null;
        fee?: string | number | null;
        feeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
        recipientName?: string | null;
        recipientPhone?: string | null;
        address?: string | null;
        governorate?: string | null;
      } | null;
    }).orderDelivery ?? null;
    await printDraftTicket({
      draftNumber: d.draftNumber,
      date: fmtDate(new Date(d.createdAt as unknown as string)),
      contactName: d.contactName,
      contactPhone: d.contactPhone,
      items: d.lines.map((l) => ({
        name: l.title ?? "بند",
        quantity: Number(l.quantity),
        total: String(l.lineTotal),
      })),
      total: String(d.total),
      notes: d.notes,
      orderDelivery: rawOrderDelivery
        ? {
            ...rawOrderDelivery,
            address: formatAddressWithGovernorate(
              rawOrderDelivery.governorate,
              rawOrderDelivery.address,
            ),
          }
        : null,
    });
  } catch (e) {
    notify.err(e, "تعذّرت طباعة تذكرة المسوّدة");
  } finally {
    releaseReservedPrintWindow();
  }
}
