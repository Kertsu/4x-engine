import type { Base } from "../base/base.js";
import type { ContentPack } from "../content/content-pack.js";
import { landTransfer, recordTransferSent } from "../transfer/transfer-landing.js";
import type { Transfer } from "../transfer/transfer.js";
import type { Completion } from "./completion.js";

export function transferCompletions(
    pack: ContentPack,
    base: Base,
    now: Date,
    transfers: Array<Transfer>
): Array<Completion> {
    return transfers
        .filter(({ arrivesAt }) => base.resourcesAt < arrivesAt && arrivesAt <= now)
        .toSorted((left, right) => left.id.localeCompare(right.id))
        .flatMap((transfer) => {
            const apply =
                transfer.toBaseId === base.id
                    ? landTransfer
                    : transfer.fromBaseId === base.id
                      ? recordTransferSent
                      : null;
            return apply
                ? [
                      {
                          at: transfer.arrivesAt,
                          apply: (current: Base) => apply(pack, current, transfer),
                      },
                  ]
                : [];
        });
}
