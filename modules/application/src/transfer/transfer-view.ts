import type { Transfer, TransferCursor } from "@4x-engine/core";

export type TransferView = Omit<Transfer, "sentAt" | "arrivesAt"> & {
    sentAt: string;
    arrivesAt: string;
};

export type TransfersPage = { transfers: Array<TransferView>; next: TransferCursor | null };

export function toTransferView(transfer: Transfer): TransferView {
    return {
        ...transfer,
        sentAt: transfer.sentAt.toISOString(),
        arrivesAt: transfer.arrivesAt.toISOString(),
    };
}
