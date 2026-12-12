import { randomUUID } from "node:crypto";

import {
    startTransfer,
    TransferErrors,
    type Amounts,
    type Clock,
    type ContentPack,
    type TransferCursor,
    type UnitOfWork,
} from "@4x-engine/core";

import type { ColonyCommandRunner } from "../colony/colony-commands.js";
import { requireOwnedColony } from "../colony/colony-settlement.js";
import { toTransferView, type TransfersPage, type TransferView } from "./transfer-view.js";

const TRANSFER_PAGE_SIZE = 20;

export class TransferService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: ColonyCommandRunner
    ) {}

    /** Throws `NOT_FOUND` for an unowned colony. Listing does not require a current alliance. */
    list(accountId: string, colonyId: string, after?: TransferCursor): Promise<TransfersPage> {
        return this.unitOfWork.run(async (repositories) => {
            requireOwnedColony(await repositories.colonies.findById(colonyId), accountId);
            const transfers = await repositories.transfers.listInFlight(
                colonyId,
                this.clock.now(),
                {
                    after,
                    limit: TRANSFER_PAGE_SIZE + 1,
                }
            );
            const last = transfers[TRANSFER_PAGE_SIZE - 1];
            return {
                transfers: transfers.slice(0, TRANSFER_PAGE_SIZE).map(toTransferView),
                next:
                    transfers.length > TRANSFER_PAGE_SIZE
                        ? { sentAt: last.sentAt, id: last.id }
                        : null,
            };
        });
    }

    /**
     * Locks both colonies so neither can save a settlement past an unpublished shipment's arrival.
     * Throws `NOT_FOUND` for an unowned sender, `NOT_SAME_ALLIANCE` for a missing receiver,
     * and what `startTransfer` throws.
     */
    async send(
        accountId: string,
        colonyId: string,
        toColonyId: string,
        resources: Amounts
    ): Promise<TransferView> {
        const transfer = await this.commands.runReturning(
            accountId,
            colonyId,
            async (sender, now, repositories) => {
                const position = await repositories.colonies.findPosition(toColonyId);
                if (!position) {
                    throw TransferErrors.NOT_SAME_ALLIANCE();
                }
                const allianceId = await repositories.alliances.allianceOf(sender.id);
                const allied =
                    allianceId !== null &&
                    (await repositories.alliances.allianceOf(toColonyId)) === allianceId;
                const outgoing = await repositories.transfers.outgoingInFlight(sender.id, now);
                const sent = startTransfer(
                    this.pack,
                    sender,
                    {
                        id: randomUUID(),
                        receiver: { id: toColonyId, position },
                        allied,
                        transfers: outgoing,
                    },
                    resources,
                    now
                );
                await repositories.transfers.insert(sent.transfer);
                return { colony: sent.colony, result: sent.transfer };
            },
            { lockAlso: [toColonyId] }
        );
        return toTransferView(transfer);
    }
}
