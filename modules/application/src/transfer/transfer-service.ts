import { randomUUID } from "node:crypto";

import {
    countIntake,
    intakeLeftAt,
    intakeSourcesOf,
    startTransfer,
    transferArrival,
    TransferErrors,
    type Amounts,
    type Clock,
    type ContentPack,
    type NarrowedPack,
    type TransferCursor,
    type UnitOfWork,
} from "@4x-engine/core";

import type { BaseCommandRunner } from "../base/base-commands.js";
import { requireOwnedBase } from "../base/base-settlement.js";
import { toTransferView, type TransfersPage, type TransferView } from "./transfer-view.js";

const TRANSFER_PAGE_SIZE = 20;

export class TransferService {
    private readonly intakeSources: NarrowedPack;

    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: BaseCommandRunner
    ) {
        this.intakeSources = intakeSourcesOf(pack);
    }

    /** Throws `NOT_FOUND` for an unowned base. Listing does not require a current alliance. */
    list(accountId: string, baseId: string, after?: TransferCursor): Promise<TransfersPage> {
        return this.unitOfWork.run(async (repositories) => {
            const base = requireOwnedBase(await repositories.bases.findById(baseId), accountId);
            const now = this.clock.now();
            const { pack, parts } = this.intakeSources;
            const receiver = await repositories.bases.findReceiver(base.id, parts);
            const transfers = await repositories.transfers.listInFlight(baseId, now, {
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
                intakeLeft: intakeLeftAt(pack, base, receiver?.intake ?? null, now),
            };
        });
    }

    /**
     * Sends a shipment, and puts its landing on the list of arrivals in the same transaction. Both
     * bases are locked, so neither can be saved past an arrival that isn't published yet, and two
     * shipments to one receiver are counted one after the other.
     *
     * The receiver is neither loaded nor settled: its limit comes from the few parts that can give
     * one, and only what it has received is saved. It is asked last, so only an ally whose shipment
     * is right in every other way hears of its limit.
     *
     * Throws `NOT_FOUND` for an unowned sender, `NOT_SAME_ALLIANCE` for a missing receiver,
     * what `startTransfer` throws, and then `RECEIVER_INTAKE_REACHED`.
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
                const receiver = await repositories.bases.findReceiver(
                    toBaseId,
                    this.intakeSources.parts
                );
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
                const intake = countIntake(
                    this.intakeSources.pack,
                    { base: receiver.grantState, counted: receiver.intake },
                    sent.transfer
                );

                await repositories.bases.saveIntake(toBaseId, intake);
                await repositories.transfers.insert(sent.transfer);
                await repositories.arrivals.add(transferArrival(sent.transfer));
                return { base: sent.base, result: toTransferView(sent.transfer) };
            },
            { lockAlso: [toBaseId] }
        );
    }
}
