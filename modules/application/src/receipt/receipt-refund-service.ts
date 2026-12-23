import {
    addAmounts,
    addMilliseconds,
    ArrivalPending,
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
    type Receipt,
    type ReceiptProvider,
    type Repositories,
    type UnitOfWork,
    type VoidCursor,
    type VoidedReceipt,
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

/** The saved cursor changed since the store was asked, so somebody has used another answer. */
class OutdatedAnswer extends Error {}

/** What one question to a store covers, with a cursor under `name`. */
type RefundSource = {
    /** The provider, or `<provider>:sandbox` for its test environment. */
    name: string;
    provider: string;
    isSandbox: boolean;
    list: ReceiptProvider["listVoided"];
};

/** A source that a pass couldn't read the refunds of, and why. */
export type FailedRefundPoll = Pick<RefundSource, "name" | "isSandbox"> & { error: unknown };

/** A refund left for the next pass: an arrival of `baseId` can't be processed now. */
export type PendingRefund = Pick<RefundSource, "isSandbox"> & {
    baseId: string;
    /** The event windows the receipt scored in: a freeze of them waits for the refund. */
    windowIds: Array<string>;
    error: ArrivalPending;
};

/** What a pass of refunds did. The stores that failed are asked for the same refunds again. */
export type RefundPass = {
    refundedReceipts: number;
    failedPolls: Array<FailedRefundPoll>;
    pending: Array<PendingRefund>;
};

/**
 * What came of one store's answer. It is complete when the engine has every refund it tells of,
 * but for those in `pending`, whoever applied them.
 */
type Applied = { refunded: number; pending: Array<PendingRefund>; isComplete: boolean };

/** A purchase that was paid after all. */
export type ReversedPurchase = Pick<
    Receipt,
    "provider" | "transactionId" | "accountId" | "baseId" | "productId"
>;

export type RefundPollOptions = {
    /**
     * Told by every pass how each poll went, with why when it failed: by the provider's name, or
     * `<provider>:sandbox` for its test environment.
     */
    onPolled?: (name: string, error?: unknown) => void;
    /**
     * Told of a purchase that the store charged after all, once the engine has taken its goods
     * back. Every pass that the store lists it to tells it again.
     */
    onReversed?: (receipt: ReversedPurchase) => void;
    /** How long a pass waits for the stores together; 15 seconds by default. */
    patienceMs?: number;
    /** Shared by the services of one server, so that it never asks a store twice at once. */
    readings?: RefundReadings;
};

export class ReceiptRefundService {
    private readonly readings: RefundReadings;
    private readonly sources: ReadonlyArray<RefundSource>;

    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        providers: ReadonlyMap<string, ReceiptProvider>,
        private readonly options: RefundPollOptions = {}
    ) {
        this.readings = options.readings ?? new RefundReadings();
        this.sources = [...providers].flatMap(([name, provider]) =>
            refundSourcesOf(name, provider)
        );
    }

    /**
     * Asks every store at once, outside transactions, and waits for all of them together. Advances
     * each cursor only after applying the voids of that store's whole answer. A store that fails,
     * or is still answering when patience runs out, is in `failedPolls`, and the others' refunds
     * are applied all the same. Leaves the cursor of a provider that can't ask its store.
     *
     * A refund whose base has an arrival that can't be processed now (`ARRIVAL_PENDING`) is left
     * for the next pass, in `pending`, and the others go on: the cursor stops before it, so it is
     * polled again, and those after it, already applied, are found voided then and counted once.
     *
     * Throws the reason of `signal` once that is aborted, at once while it waits for the stores
     * and else before the next refund, and what the engine's own database throws, such as
     * `SERVER_BUSY`.
     */
    async reconcile(signal?: AbortSignal): Promise<RefundPass> {
        const questions: Array<Promise<RefundOutcome>> = [];
        for (const { name, list } of this.sources) {
            signal?.throwIfAborted();
            const cursor = await this.cursorOf(name);
            questions.push(this.readings.of(name).read(cursor, this.clock.now(), list));
        }
        const patienceMs = this.options.patienceMs ?? DEFAULT_PATIENCE_MS;
        const outcomes = await settledWithin(questions, patienceMs, signal);

        const pass: RefundPass = { refundedReceipts: 0, failedPolls: [], pending: [] };
        for (const [index, source] of this.sources.entries()) {
            const { name, isSandbox } = source;
            const { refunded, pending, error } = await this.use(source, outcomes[index], signal);
            pass.refundedReceipts += refunded;
            pass.pending.push(...pending);
            if (error !== undefined) {
                pass.failedPolls.push({ name, isSandbox, error });
            }
            this.options.onPolled?.(name, error);
        }
        return pass;
    }

    /** Applies what a store answered. Without `error`, its refunds are known up to now. */
    private async use(
        source: RefundSource,
        outcome: RefundOutcome | undefined,
        signal?: AbortSignal
    ): Promise<Omit<Applied, "isComplete"> & { error?: unknown }> {
        if (outcome && "error" in outcome) {
            return { refunded: 0, pending: [], error: outcome.error };
        }
        // One that took so long that it is old already waits for what the store told since.
        if (!outcome || isOldAnswer(outcome.answer, this.clock.now())) {
            return { refunded: 0, pending: [], error: new Error(STILL_ANSWERING) };
        }

        const { answer } = outcome;
        const { refunded, pending, isComplete } = await this.apply(source, answer, signal);
        this.readings.of(source.name).drop(answer);

        return isComplete
            ? { refunded, pending }
            : { refunded, pending, error: new Error(READ_ELSEWHERE) };
    }

    private cursorOf(name: string): Promise<VoidCursor | null> {
        return this.unitOfWork.run(({ receipts }) => receipts.voidCursor(name));
    }

    /**
     * Refunds what the store voided, then lets go of what it reversed and moves the source's
     * cursor to where the answer ends, or to just before the first refund that is left for later.
     * Once somebody else has used another answer, it does no more of this one: that may be older
     * than what the engine knows by now.
     */
    private async apply(
        source: RefundSource,
        answer: RefundAnswer,
        signal?: AbortSignal
    ): Promise<Applied> {
        const applied: Applied = { refunded: 0, pending: [], isComplete: true };
        if (!answer.voids) {
            return applied;
        }

        const listed = answer.voids.filter(
            (entry): entry is VoidedReceipt =>
                "voidedAt" in entry && entry.voidedAt <= answer.through
        );
        const refunds = (await this.unknownAmong(source.provider, listed, signal)).toSorted(
            (left, right) =>
                left.voidedAt.getTime() - right.voidedAt.getTime() ||
                left.transactionId.localeCompare(right.transactionId)
        );
        let { through } = answer;
        for (const [index, entry] of refunds.entries()) {
            signal?.throwIfAborted();
            try {
                const outcome = await this.refundUnlessPending(source, entry, answer.cursor);
                if (outcome === true) {
                    applied.refunded += 1;
                } else if (outcome !== false) {
                    applied.pending.push(outcome);
                    const before = addMilliseconds(entry.voidedAt, -1);
                    through = before < through ? before : through;
                }
            } catch (error) {
                if (!(error instanceof OutdatedAnswer)) {
                    throw error;
                }
                // Whoever was faster has mostly applied the rest too. The cursor can't say so: it
                // may have passed a refund that was left for later, or that the store listed late.
                const rest = refunds.slice(index);
                const missing = await this.unknownAmong(source.provider, rest, signal);
                return { ...applied, isComplete: missing.length === 0 };
            }
        }

        signal?.throwIfAborted();
        await this.finish(source, answer, through);
        return applied;
    }

    /**
     * The refunds that the engine doesn't have yet. A store may list one again, and lists those
     * after a refund that was left for later again, since the cursor stopped before it. A refund
     * stops all other work for a moment, so it isn't started for nothing.
     */
    private async unknownAmong(
        provider: string,
        refunds: Array<VoidedReceipt>,
        signal?: AbortSignal
    ): Promise<Array<VoidedReceipt>> {
        if (refunds.length === 0) {
            return [];
        }

        signal?.throwIfAborted();
        const known = await this.unitOfWork.run(({ receipts }) =>
            receipts.voidedAmong(
                provider,
                refunds.map(({ transactionId }) => transactionId)
            )
        );
        return refunds.filter(({ transactionId }) => !known.has(transactionId));
    }

    /**
     * Moves the source's cursor to `through` and lets purchases that were refunded before they were
     * granted be granted after all, if the store reversed the refund. One whose goods the engine
     * has taken back stays voided, and somebody else has to make up for it.
     *
     * Both in one transaction, so no older answer refunds such a purchase again once it is granted.
     * Does neither when somebody else has used another answer since the store was asked: the store
     * may have refunded the purchase again, and is asked for the rest from where that one ended.
     */
    private async finish(
        { name, provider }: RefundSource,
        { cursor, voids }: RefundAnswer,
        through: Date
    ): Promise<void> {
        const goodsGone = await this.unitOfWork.run(async ({ receipts }) => {
            const voided: Array<Receipt> = [];
            if (!(await receipts.advanceVoidCursor(name, cursor, through))) {
                return voided;
            }
            for (const entry of voids ?? []) {
                if (!("reversedAt" in entry)) {
                    continue;
                }
                const key = { provider, transactionId: entry.transactionId };
                const receipt = await receipts.find(key);
                if (!receipt) {
                    await receipts.forgetUnmatchedVoid(key);
                } else if (receipt.status === "voided") {
                    voided.push(receipt);
                }
            }

            return voided;
        });

        for (const receipt of goodsGone) {
            this.options.onReversed?.(receipt);
        }
    }

    /** What refund returns, or the refund itself when an arrival of a base it needs holds it up. */
    private async refundUnlessPending(
        source: RefundSource,
        voided: VoidedReceipt,
        cursor: VoidCursor | null
    ): Promise<boolean | PendingRefund> {
        try {
            return await this.refund(source, voided, cursor);
        } catch (error) {
            if (!(error instanceof ArrivalPending)) {
                throw error;
            }
            // It loads no base, so no arrival holds it up.
            const receipt = await this.unitOfWork.run(({ receipts }) =>
                receipts.find({
                    provider: source.provider,
                    transactionId: voided.transactionId,
                })
            );
            const baseId = error.baseId ?? receipt?.baseId;
            if (!receipt || !baseId) {
                throw error;
            }

            const windowIds = receipt.eventPoints.map(({ windowId }) => windowId);
            return { isSandbox: source.isSandbox, baseId, windowIds, error };
        }
    }

    /**
     * Serialises retractions with freezes and late grants without locking on provider I/O.
     *
     * Unlike pruning, it waits for the work in progress as long as any lock may take: refunds are
     * rare, and giving way each time would leave the points in a ranking that is about to freeze.
     * When that isn't enough, the error ends the pass before the cursor moves, so the next pass
     * polls the same refunds again.
     *
     * Throws OutdatedAnswer when the saved cursor isn't `cursor` any more. Nobody can change it
     * before the commit, since this runs alone.
     */
    private refund(
        { name, provider }: RefundSource,
        { transactionId, voidedAt }: VoidedReceipt,
        cursor: VoidCursor | null
    ): Promise<boolean> {
        const key = { provider, transactionId };
        return this.unitOfWork.runAlone(async (repositories) => {
            const { receipts, bases, events, accounts } = repositories;
            if (!isSameCursor(await receipts.voidCursor(name), cursor)) {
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

/** The store's paid purchases, and its test ones when they have to be asked for by themselves. */
function refundSourcesOf(provider: string, adapter: ReceiptProvider): Array<RefundSource> {
    const paid: RefundSource = {
        name: provider,
        provider,
        isSandbox: false,
        list: (since) => adapter.listVoided(since),
    };
    if (!adapter.listSandboxVoided) {
        return [paid];
    }

    return [
        paid,
        {
            name: `${provider}:sandbox`,
            provider,
            isSandbox: true,
            list: async (since) => (await adapter.listSandboxVoided?.(since)) ?? null,
        },
    ];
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
