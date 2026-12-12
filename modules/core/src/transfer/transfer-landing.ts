import type { Colony } from "../colony/colony.js";
import { creditResources } from "../colony/economy.js";
import type { ContentPack } from "../content/content-pack.js";
import { recordColonyFact } from "../fact/record-fact.js";
import { fileReport } from "../report/report.js";
import type { Transfer } from "./transfer.js";

/** Applies a due shipment once to its receiver at `arrivesAt`, discarding storage overflow. */
export function landTransfer(pack: ContentPack, receiver: Colony, transfer: Transfer): Colony {
    const { colony } = creditResources(pack, receiver, transfer.delivered);
    return fileTransferReport(colony, transfer, "transfer.received");
}

/** Applies the matching report and facts once to its sender at `arrivesAt`, independently of the receiver. */
export function recordTransferSent(pack: ContentPack, sender: Colony, transfer: Transfer): Colony {
    let colony = fileTransferReport(sender, transfer, "transfer.sent");

    for (const [resourceId, amount] of Object.entries(transfer.delivered)) {
        if (amount > 0) {
            colony = recordColonyFact(pack, colony, {
                kind: "resource.transferred",
                occurredAt: transfer.arrivesAt,
                attributes: { resourceId, amount },
            });
        }
    }
    return colony;
}

function fileTransferReport(
    colony: Colony,
    { id, fromColonyId, toColonyId, delivered, arrivesAt }: Transfer,
    type: "transfer.sent" | "transfer.received"
): Colony {
    const reports = fileReport(colony.reports, {
        id,
        type,
        at: arrivesAt,
        payload: { transferId: id, fromColonyId, toColonyId, delivered },
    });
    return { ...colony, reports };
}
