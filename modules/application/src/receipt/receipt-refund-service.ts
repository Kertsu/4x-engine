import {
    addAmounts,
    clawBackEventTiers,
    CommonErrors,
    MS_PER_SECOND,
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
import { settledWithin } from "../shared/settled-within.js";
import {
    isOldAnswer,
    isSameCursor,
    RefundReadings,
    type RefundAnswer,
    type RefundOutcome,
} from "./refund-readings.js";

/** How long a pass waits for the stores, all of them together, before it goes on without them. */
const DEFAULT_PATIENCE_MS = 15 * MS_PER_SECOND;

const STILL_ANSWERING = "the store is still answering; a later pass uses its answer";
const READ_ELSEWHERE = "another pass read the store's refunds meanwhile; a later one asks again";

/** The saved cursor moved since the store was asked, so somebody has used another answer. */
class OutdatedAnswer extends Error {}

/** A store that a pass couldn't read the refunds of, and why. */
export type FailedRefundPoll = { provider: string; error: unknown };

/** What a pass of refunds did. The stores that failed are asked for the same refunds again. */
export type RefundPass = { refundedReceipts: number; failedPolls: Array<FailedRefundPoll> };

export type RefundPollOptions = {
    /** Told by every pass how each store's poll went, with why when it failed. */
    onPolled?: (provider: string, error?: unknown) => void;
    /** How long a pass waits for the stores together; 15 seconds by default. */
    patienceMs?: number;
    /** Shared by the services of one server, so that it never asks a store twice at once. */
    readings?: RefundReadings;
};

export class ReceiptRefundService {
    private readonly readings: RefundReadings;

    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly providers: ReadonlyMap<string, ReceiptProvider>,
        private readonly options: RefundPollOptions = {}
    ) {
        this.readings = options.readings ?? new RefundReadings();
    }

    /**
     * Asks every store at once, outside transactions, and waits for all of them together. Advances
     * each cursor only after applying the voids of that store's whole answer. A store that fails,
     * or is still answering when patience runs out, is in `failedPolls`, and the others' refunds
     * are applied all the same. Leaves the cursor of a provider that can't ask its store.
     *
     * Throws the reason of `signal` once that is aborted, at once while it waits for the stores
     * and else before the next refund, and what the engine's own database throws, such as
     * `SERVER_BUSY`.
     */
    async reconcile(signal?: AbortSignal): Promise<RefundPass> {
        const questions: Array<Promise<RefundOutcome>> = [];
        for (const [provider, adapter] of this.providers) {
            signal?.throwIfAborted();
            const cursor = await this.cursorOf(provider);
            questions.push(
                this.readings
                    .of(provider)
                    .read(cursor, this.clock.now(), (since) => adapter.listVoided(since))
            );
        }
        const patienceMs = this.options.patienceMs ?? DEFAULT_PATIENCE_MS;
        const outcomes = await settledWithin(questions, patienceMs, signal);

        const pass: RefundPass = { refundedReceipts: 0, failedPolls: [] };
        for (const [index, provider] of [...this.providers.keys()].entries()) {
            const { refunded, error } = await this.use(provider, outcomes[index], signal);
            pass.refundedReceipts += refunded;
            if (error !== undefined) {
                pass.failedPolls.push({ provider, error });
            }
            this.options.onPolled?.(provider, error);
        }
        return pass;
    }

    /** Applies what a store answered. Without `error`, its refunds are known up to now. */
    private async use(
        provider: string,
        outcome: RefundOutcome | undefined,
        signal?: AbortSignal
    ): Promise<{ refunded: number; error?: unknown }> {
        if (outcome && "error" in outcome) {
            return { refunded: 0, error: outcome.error };
        }
        // One that took so long that it is old already waits for what the store told since.
        if (!outcome || isOldAnswer(outcome.answer, this.clock.now())) {
            return { refunded: 0, error: new Error(STILL_ANSWERING) };
        }

        const { answer } = outcome;
        const applied = await this.apply(provider, answer, signal);
        this.readings.of(provider).drop(answer);
        if (applied.outdated) {
            // Whoever moved the cursor has mostly read as much, just now.
            const through = await this.cursorOf(provider);
            if (!through || isOldAnswer({ through }, this.clock.now())) {
                return { refunded: applied.refunded, error: new Error(READ_ELSEWHERE) };
            }
        }

        return { refunded: applied.refunded };
    }

    private cursorOf(provider: string): Promise<Date | null> {
        return this.unitOfWork.run(({ receipts }) => receipts.voidCursor(provider));
    }

    /**
     * Refunds what the store voided, then moves its cursor to where the answer ends. Stops, and
     * leaves the cursor, once somebody else has moved it: the rest is `outdated`.
     */
    private async apply(
        provider: string,
        answer: RefundAnswer,
        signal?: AbortSignal
    ): Promise<{ refunded: number; outdated: boolean }> {
        let refunded = 0;
        if (!answer.voids) {
            return { refunded, outdated: false };
        }

        const voids = answer.voids.toSorted(
            (left, right) =>
                left.voidedAt.getTime() - right.voidedAt.getTime() ||
                left.transactionId.localeCompare(right.transactionId)
        );
        try {
            for (const { transactionId, voidedAt } of voids) {
                signal?.throwIfAborted();
                if (
                    voidedAt <= answer.through &&
                    (await this.refund({ provider, transactionId }, voidedAt, answer.cursor))
                ) {
                    refunded += 1;
                }
            }
        } catch (error) {
            if (error instanceof OutdatedAnswer) {
                return { refunded, outdated: true };
            }
            throw error;
        }
        await this.unitOfWork.run(({ receipts }) =>
            receipts.advanceVoidCursor(provider, answer.through)
        );

        return { refunded, outdated: false };
    }

    /**
     * Serialises retractions with freezes and late grants without locking on provider I/O.
     *
     * Unlike pruning, it waits for the work in progress as long as any lock may take: refunds are
     * rare, and giving way each time would leave the points in a ranking that is about to freeze.
     * When that isn't enough, the error ends the pass before the cursor moves, so the next pass
     * polls the same refunds again.
     *
     * Throws OutdatedAnswer when the saved cursor isn't `cursor` any more. Nobody can move it
     * before the commit, since this runs alone.
     */
    private refund(key: ReceiptKey, voidedAt: Date, cursor: Date | null): Promise<boolean> {
        return this.unitOfWork.runAlone(async (repositories) => {
            const { receipts, bases, events, accounts } = repositories;
            if (!isSameCursor(await receipts.voidCursor(key.provider), cursor)) {
                throw new OutdatedAnswer();
            }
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
            // Nobody paid for a test purchase, so its refund says nothing about the player.
            if (receipt.environment === "production") {
                await accounts.recordRefund(receipt.accountId);
            }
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
