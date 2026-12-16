import type { Base } from "../base/base.js";
import { creditResources } from "../base/economy.js";
import type { ContentPack } from "../content/content-pack.js";
import { recordBaseFact } from "../fact/record-fact.js";
import { fileReport } from "../report/report.js";
import type { Transfer } from "./transfer.js";

/** Applies a due shipment once to its receiver at `arrivesAt`, discarding storage overflow. */
export function landTransfer(pack: ContentPack, receiver: Base, transfer: Transfer): Base {
    const { base } = creditResources(pack, receiver, transfer.delivered);
    return fileTransferReport(base, transfer, "transfer.received");
}

/** Applies the matching report and facts once to its sender at `arrivesAt`, independently of the receiver. */
export function recordTransferSent(pack: ContentPack, sender: Base, transfer: Transfer): Base {
    let base = fileTransferReport(sender, transfer, "transfer.sent");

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

function fileTransferReport(
    base: Base,
    { id, fromBaseId, toBaseId, delivered, arrivesAt }: Transfer,
    type: "transfer.sent" | "transfer.received"
): Base {
    const reports = fileReport(base.reports, {
        id,
        type,
        at: arrivesAt,
        payload: { transferId: id, fromBaseId, toBaseId, delivered },
    });
    return { ...base, reports };
}
