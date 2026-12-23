import {
    addAmounts,
    addMilliseconds,
    ArrivalPending,
    clawBackEventTiers,
    CommonErrors,
    recordReceiptVoid,
    retractReceipt,
    type Clock,
    type Base,
    type ContentPack,
    type EventContribution,
    type EventTierScore,
    type ReceiptKey,
    type ReceiptProvider,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import { settleBase } from "../base/base-settlement.js";

/** A refund left for the next pass: an arrival of `baseId` can't be processed now. */
export type PendingRefund = {
    baseId: string;
    /** The event windows the receipt scored in: a freeze of them waits for the refund. */
    windowIds: Array<string>;
    error: ArrivalPending;
};

/** What reconciling refunds came to; see ReceiptRefundService.reconcile. */
export type Reconciled = { refunded: number; pending: Array<PendingRefund> };

export class ReceiptRefundService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly providers: ReadonlyMap<string, ReceiptProvider>
    ) {}

    /**
     * Polls outside transactions and advances each cursor only after applying its voids. Leaves the
     * cursor of a provider that can't ask its store. Throws the reason of `signal` before the next
     * refund once that is aborted.
     *
     * A refund whose base has an arrival that can't be processed now (`ARRIVAL_PENDING`) is left
     * for the next pass, and the others go on: the cursor stops before it, so it is polled again,
     * and those after it, already applied, are found voided then and counted once. Returns how
     * many it refunded, and the refunds that wait, with the windows each one scored in.
     */
    async reconcile(signal?: AbortSignal): Promise<Reconciled> {
        let refunded = 0;
        const pending: Reconciled["pending"] = [];
        for (const [provider, adapter] of this.providers) {
            signal?.throwIfAborted();
            const since = await this.unitOfWork.run(({ receipts }) =>
                receipts.voidCursor(provider)
            );
            const through = this.clock.now();
            const listed = await adapter.listVoided(since);
            if (listed === null) {
                continue;
            }
            const voids = listed.toSorted(
                (left, right) =>
                    left.voidedAt.getTime() - right.voidedAt.getTime() ||
                    left.transactionId.localeCompare(right.transactionId)
            );
            // Up to just before the first refund left for later.
            let cursor = through;
            for (const { transactionId, voidedAt } of voids) {
                signal?.throwIfAborted();
                if (voidedAt > through) {
                    continue;
                }
                try {
                    if (await this.refund({ provider, transactionId }, voidedAt)) {
                        refunded += 1;
                    }
                } catch (error) {
                    if (!(error instanceof ArrivalPending)) {
                        throw error;
                    }
                    // It loads no base, so no arrival holds it up.
                    const receipt = await this.unitOfWork.run(({ receipts }) =>
                        receipts.find({ provider, transactionId })
                    );
                    const baseId = error.baseId ?? receipt?.baseId;
                    if (!receipt || !baseId) {
                        throw error;
                    }
                    const windowIds = receipt.eventPoints.map(({ windowId }) => windowId);
                    pending.push({ baseId, windowIds, error });
                    const before = addMilliseconds(voidedAt, -1);
                    cursor = before < cursor ? before : cursor;
                }
            }
            if (since === null || cursor > since) {
                await this.unitOfWork.run(({ receipts }) =>
                    receipts.advanceVoidCursor(provider, cursor)
                );
            }
        }
        return { refunded, pending };
    }

    /**
     * Serialises retractions with freezes and late grants without locking on provider I/O.
     *
     * Unlike pruning, it waits for the work in progress as long as any lock may take: refunds are
     * rare, and giving way each time would leave the points in a ranking that is about to freeze.
     * When that isn't enough, the error ends the pass before the cursor moves, so the next pass
     * polls the same refunds again.
     */
    private refund(key: ReceiptKey, voidedAt: Date): Promise<boolean> {
        return this.unitOfWork.runAlone(async (repositories) => {
            const { receipts, bases, events, accounts } = repositories;
            const receipt = await receipts.find(key);
            if (!receipt) {
                await receipts.recordUnmatchedVoid(key, voidedAt);
                return false;
            }
            if (receipt.status === "voided") {
                return false;
            }

            const windowIds = receipt.eventPoints.map(({ windowId }) => windowId);
            // A freeze takes the same locks: it comes wholly before this refund or after it.
            await events.lockWindows(windowIds);
            const finalizedWindowIds = new Set(await events.finalizedWindowIds(windowIds));
            const unfinalizedEventPoints = receipt.eventPoints.filter(
                ({ windowId }) => !finalizedWindowIds.has(windowId)
            );
            const unfinalizedWindows = unfinalizedEventPoints.map(({ windowId }) => windowId);
            const base = await bases.findByIdForUpdate(receipt.baseId, unfinalizedWindows);
            if (!base) {
                throw CommonErrors.NOT_FOUND("receipt base not found");
            }

            const at = this.clock.now();
            const settled = await settleBase(this.pack, repositories, base, at);
            const retracted = retractReceipt(settled, receipt, { at, unfinalizedEventPoints });
            const scoresByClaimant = await allianceScoresByClaimant(
                repositories,
                retracted.base,
                unfinalizedEventPoints
            );
            const payer = clawBackEventTiers(retracted.base, scoresByClaimant.get(base.id) ?? []);
            let unrecoveredItems = addAmounts(retracted.unrecoveredItems, payer.unrecoveredItems);
            for (const [claimantId, scores] of scoresByClaimant) {
                if (claimantId === base.id) {
                    continue;
                }
                const affectedWindows = scores.map(({ windowId }) => windowId);
                const claimant = await bases.findByIdForUpdate(claimantId, affectedWindows);
                if (claimant) {
                    const settledClaimant = await settleBase(this.pack, repositories, claimant, at);
                    const recovered = clawBackEventTiers(settledClaimant, scores);
                    if (recovered.base !== settledClaimant) {
                        await bases.update(recovered.base, {
                            replaceEventClaimsIn: affectedWindows,
                        });
                        unrecoveredItems = addAmounts(unrecoveredItems, recovered.unrecoveredItems);
                    }
                }
            }

            if (!(await receipts.markVoided(key, { voidedAt, unrecoveredItems }))) {
                throw CommonErrors.CONFLICT("receipt changed during refund reconciliation");
            }
            await bases.update(recordReceiptVoid(this.pack, payer.base, receipt.productId, at), {
                replaceEventClaimsIn: unfinalizedWindows,
            });
            await accounts.recordRefund(receipt.accountId);
            return true;
        });
    }
}

/** Each affected alliance uses its saved total with the payer's retracted points substituted. */
async function allianceScoresByClaimant(
    { events }: Repositories,
    payer: Base,
    contributions: Array<EventContribution>
): Promise<Map<string, Array<EventTierScore>>> {
    const byBase = new Map<string, Array<EventTierScore>>();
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
        for (const baseId of new Set([payer.id, ...claimants])) {
            const score: EventTierScore = {
                scope: "alliance",
                windowId,
                allianceId: alliance.id,
                points: own + others,
            };
            const scores = byBase.get(baseId);
            if (scores) {
                scores.push(score);
            } else {
                byBase.set(baseId, [score]);
            }
        }
    }
    return byBase;
}
