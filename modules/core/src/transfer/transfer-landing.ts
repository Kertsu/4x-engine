import type { Base } from "../base/base.js";
import { creditResources, returnResources } from "../base/economy.js";
import type { ContentPack } from "../content/content-pack.js";
import { recordBaseFact } from "../fact/record-fact.js";
import { fileReport } from "../report/report.js";
import type { Amounts } from "../shared/amounts.js";
import type { Transfer } from "./transfer.js";

/** Applies a due shipment once to its receiver at `arrivesAt`, discarding storage overflow. */
export function landTransfer(pack: ContentPack, receiver: Base, transfer: Transfer): Base {
    const { base } = creditResources(pack, receiver, transfer.delivered);
    return fileReportOf(base, transfer, "transfer.received", { delivered: transfer.delivered });
}

/** Applies the matching report and facts once to its sender at `arrivesAt`, independently of the receiver. */
export function recordTransferSent(pack: ContentPack, sender: Base, transfer: Transfer): Base {
    let base = fileReportOf(sender, transfer, "transfer.sent", { delivered: transfer.delivered });

    for (const [resourceId, amount] of Object.entries(transfer.delivered)) {
        if (amount > 0) {
            base = recordBaseFact(pack, base, {
                kind: "resource.transferred",
                occurredAt: transfer.arrivesAt,
                attributes: { resourceId, amount },
            });
        }
    }
    return base;
}

/**
 * Gives a shipment that can't land back to its sender at `arrivesAt`: the full load, tax included,
 * also above the storage cap (see returnResources). It scores nothing.
 */
export function returnTransfer(sender: Base, transfer: Transfer): Base {
    return reportTransferReturned(returnResources(sender, transfer.sent), transfer);
}

/** Tells a base that this shipment went back to its sender instead of landing. */
export function reportTransferReturned(base: Base, transfer: Transfer): Base {
    return fileReportOf(base, transfer, "transfer.returned", { returned: transfer.sent });
}

function fileReportOf(
    base: Base,
    { id, fromBaseId, toBaseId, arrivesAt }: Transfer,
    type: "transfer.sent" | "transfer.received" | "transfer.returned",
    cargo: Record<string, Amounts>
): Base {
    const reports = fileReport(base.reports, {
        id,
        type,
        at: arrivesAt,
        payload: { transferId: id, fromBaseId, toBaseId, ...cargo },
    });
    return { ...base, reports };
}
