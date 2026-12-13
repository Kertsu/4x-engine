import type { Colony } from "../colony/colony.js";
import type { ContentPack } from "../content/content-pack.js";
import { landTransfer, recordTransferSent } from "../transfer/transfer-landing.js";
import type { Transfer } from "../transfer/transfer.js";
import type { Completion } from "./completion.js";

export function transferCompletions(
    pack: ContentPack,
    colony: Colony,
    now: Date,
    transfers: Array<Transfer>
): Array<Completion> {
    return transfers
        .filter(({ arrivesAt }) => colony.resourcesAt < arrivesAt && arrivesAt <= now)
        .toSorted((left, right) => left.id.localeCompare(right.id))
        .flatMap((transfer) => {
            const apply =
                transfer.toColonyId === colony.id
                    ? landTransfer
                    : transfer.fromColonyId === colony.id
                      ? recordTransferSent
                      : null;
            return apply
                ? [
                      {
                          at: transfer.arrivesAt,
                          apply: (current: Colony) => apply(pack, current, transfer),
                      },
                  ]
                : [];
        });
}
