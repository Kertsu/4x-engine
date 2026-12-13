import {
    addAmounts,
    clawBackEventTiers,
    CommonErrors,
    recordReceiptVoid,
    retractReceipt,
    type Clock,
    type Colony,
    type ContentPack,
    type EventContribution,
    type EventTierScore,
    type ReceiptKey,
    type ReceiptProvider,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import { settleColony } from "../colony/colony-settlement.js";

export class ReceiptRefundService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly providers: ReadonlyMap<string, ReceiptProvider>
    ) {}

    /** Polls outside transactions and advances each cursor only after applying its voids. */
    async reconcile(): Promise<number> {
        let refunded = 0;
        for (const [provider, adapter] of this.providers) {
            const since = await this.unitOfWork.run(({ receipts }) =>
                receipts.voidCursor(provider)
            );
            const through = this.clock.now();
            const voids = (await adapter.listVoided(since)).toSorted(
                (left, right) =>
                    left.voidedAt.getTime() - right.voidedAt.getTime() ||
                    left.transactionId.localeCompare(right.transactionId)
            );
            for (const { transactionId, voidedAt } of voids) {
                if (
                    voidedAt <= through &&
                    (await this.refund({ provider, transactionId }, voidedAt))
                ) {
                    refunded += 1;
                }
            }
            await this.unitOfWork.run(({ receipts }) =>
                receipts.advanceVoidCursor(provider, through)
            );
        }
        return refunded;
    }

    /** Serialises retractions with finalisation and late grants without locking on provider I/O. */
    private refund(key: ReceiptKey, voidedAt: Date): Promise<boolean> {
        return this.unitOfWork.runAlone(async (repositories) => {
            const { receipts, colonies, events, accounts } = repositories;
            const receipt = await receipts.find(key);
            if (!receipt) {
                await receipts.recordUnmatchedVoid(key, voidedAt);
                return false;
            }
            if (receipt.status === "voided") {
                return false;
            }

            const windowIds = receipt.eventPoints.map(({ windowId }) => windowId);
            const finalizedWindowIds = new Set(await events.finalizedWindowIds(windowIds));
            const unfinalizedEventPoints = receipt.eventPoints.filter(
                ({ windowId }) => !finalizedWindowIds.has(windowId)
            );
            const unfinalizedWindows = unfinalizedEventPoints.map(({ windowId }) => windowId);
            const colony = await colonies.findByIdForUpdate(receipt.colonyId, unfinalizedWindows);
            if (!colony) {
                throw CommonErrors.NOT_FOUND("receipt colony not found");
            }

            const at = this.clock.now();
            const settled = await settleColony(this.pack, repositories, colony, at);
            const retracted = retractReceipt(settled, receipt, { at, unfinalizedEventPoints });
            const scoresByClaimant = await allianceScoresByClaimant(
                repositories,
                retracted.colony,
                unfinalizedEventPoints
            );
            const payer = clawBackEventTiers(
                retracted.colony,
                scoresByClaimant.get(colony.id) ?? []
            );
            let unrecoveredItems = addAmounts(retracted.unrecoveredItems, payer.unrecoveredItems);
            for (const [claimantId, scores] of scoresByClaimant) {
                if (claimantId === colony.id) {
                    continue;
                }
                const affectedWindows = scores.map(({ windowId }) => windowId);
                const claimant = await colonies.findByIdForUpdate(claimantId, affectedWindows);
                if (claimant) {
                    const settledClaimant = await settleColony(
                        this.pack,
                        repositories,
                        claimant,
                        at
                    );
                    const recovered = clawBackEventTiers(settledClaimant, scores);
                    if (recovered.colony !== settledClaimant) {
                        await colonies.update(recovered.colony, {
                            replaceEventClaimsIn: affectedWindows,
                        });
                        unrecoveredItems = addAmounts(unrecoveredItems, recovered.unrecoveredItems);
                    }
                }
            }

            if (!(await receipts.markVoided(key, { voidedAt, unrecoveredItems }))) {
                throw CommonErrors.CONFLICT("receipt changed during refund reconciliation");
            }
            await colonies.update(
                recordReceiptVoid(this.pack, payer.colony, receipt.productId, at),
                { replaceEventClaimsIn: unfinalizedWindows }
            );
            await accounts.recordRefund(receipt.accountId);
            return true;
        });
    }
}

/** Each affected alliance uses its saved total with the payer's retracted points substituted. */
async function allianceScoresByClaimant(
    { events }: Repositories,
    payer: Colony,
    contributions: Array<EventContribution>
): Promise<Map<string, Array<EventTierScore>>> {
    const byColony = new Map<string, Array<EventTierScore>>();
    for (const { windowId, alliance } of contributions) {
        if (!alliance) {
            continue;
        }
        const own =
            payer.events.find(({ window }) => window.id === windowId)?.alliancePoints[
                alliance.id
            ] ?? 0;
        const others = await events.alliancePointsInWindow(windowId, alliance.id, payer.id);
        const claimants = await events.allianceTierClaimants(windowId, alliance.id);
        for (const colonyId of new Set([payer.id, ...claimants])) {
            const score: EventTierScore = {
                scope: "alliance",
                windowId,
                allianceId: alliance.id,
                points: own + others,
            };
            const scores = byColony.get(colonyId);
            if (scores) {
                scores.push(score);
            } else {
                byColony.set(colonyId, [score]);
            }
        }
    }
    return byColony;
}
