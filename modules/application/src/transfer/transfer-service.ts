import { randomUUID } from "node:crypto";

import {
    startTransfer,
    transferArrival,
    TransferErrors,
    type Amounts,
    type Clock,
    type ContentPack,
    type TransferCursor,
    type UnitOfWork,
} from "@4x-engine/core";

import type { BaseCommandRunner } from "../base/base-commands.js";
import { requireOwnedBase } from "../base/base-settlement.js";
import { toTransferView, type TransfersPage, type TransferView } from "./transfer-view.js";

const TRANSFER_PAGE_SIZE = 20;

export class TransferService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: BaseCommandRunner
    ) {}

    /** Throws `NOT_FOUND` for an unowned base. Listing does not require a current alliance. */
    list(accountId: string, baseId: string, after?: TransferCursor): Promise<TransfersPage> {
        return this.unitOfWork.run(async (repositories) => {
            requireOwnedBase(await repositories.bases.findById(baseId), accountId);
            const transfers = await repositories.transfers.listInFlight(baseId, this.clock.now(), {
                after,
                limit: TRANSFER_PAGE_SIZE + 1,
            });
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
     * Sends a shipment, and puts its landing on the list of arrivals in the same transaction. Both
     * bases are locked, so neither can be saved past an arrival that isn't published yet.
     * Throws `NOT_FOUND` for an unowned sender, `NOT_SAME_ALLIANCE` for a missing receiver,
     * and what `startTransfer` throws.
     */
    send(
        accountId: string,
        baseId: string,
        toBaseId: string,
        resources: Amounts
    ): Promise<TransferView> {
        return this.commands.runReturning(
            accountId,
            baseId,
            async (sender, now, repositories) => {
                const receiver = await repositories.bases.findLocation(toBaseId);
                if (!receiver) {
                    throw TransferErrors.NOT_SAME_ALLIANCE();
                }
                const allianceId = await repositories.alliances.allianceOf(sender.id);
                const allied =
                    allianceId !== null &&
                    (await repositories.alliances.allianceOf(toBaseId)) === allianceId;
                const outgoing = await repositories.transfers.outgoingInFlight(sender.id, now);
                const sent = startTransfer(
                    this.pack,
                    sender,
                    {
                        id: randomUUID(),
                        receiver: { id: toBaseId, ...receiver },
                        allied,
                        transfers: outgoing,
                    },
                    resources,
                    now
                );
                await repositories.transfers.insert(sent.transfer);
                await repositories.arrivals.add(transferArrival(sent.transfer));
                return { base: sent.base, result: toTransferView(sent.transfer) };
            },
            { lockAlso: [toBaseId] }
        );
    }
}
