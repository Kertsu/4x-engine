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
    type Receipt,
    type ReceiptProvider,
    type ReceiptRepository,
    type Repositories,
    type ReversedVoid,
    type UnitOfWork,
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

/** The saved cursor moved since the store was asked, so somebody has used another answer. */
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

/** What a pass of refunds did. The stores that failed are asked for the same refunds again. */
export type RefundPass = { refundedReceipts: number; failedPolls: Array<FailedRefundPoll> };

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

        const pass: RefundPass = { refundedReceipts: 0, failedPolls: [] };
        for (const [index, source] of this.sources.entries()) {
            const { name, isSandbox } = source;
            const { refunded, error } = await this.use(source, outcomes[index], signal);
            pass.refundedReceipts += refunded;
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
    ): Promise<{ refunded: number; error?: unknown }> {
        if (outcome && "error" in outcome) {
            return { refunded: 0, error: outcome.error };
        }
        // One that took so long that it is old already waits for what the store told since.
        if (!outcome || isOldAnswer(outcome.answer, this.clock.now())) {
            return { refunded: 0, error: new Error(STILL_ANSWERING) };
        }

        const { answer } = outcome;
        const applied = await this.apply(source, answer, signal);
        this.readings.of(source.name).drop(answer);
        if (applied.outdated) {
            // Whoever moved the cursor has mostly read as much, just now.
            const through = await this.cursorOf(source.name);
            if (!through || isOldAnswer({ through }, this.clock.now())) {
                return { refunded: applied.refunded, error: new Error(READ_ELSEWHERE) };
            }
        }

        return { refunded: applied.refunded };
    }

    private cursorOf(name: string): Promise<Date | null> {
        return this.unitOfWork.run(({ receipts }) => receipts.voidCursor(name));
    }

    /**
     * Refunds what the store voided and lets go of what it reversed, then moves the source's
     * cursor to where the answer ends. Stops, and leaves the cursor, once somebody else has moved
     * it: the rest is `outdated`.
     */
    private async apply(
        source: RefundSource,
        answer: RefundAnswer,
        signal?: AbortSignal
    ): Promise<{ refunded: number; outdated: boolean }> {
        let refunded = 0;
        if (!answer.voids) {
            return { refunded, outdated: false };
        }

        const known = await this.knownAmong(source.provider, answer.voids, answer.cursor, signal);
        const entries = answer.voids.toSorted(
            (left, right) =>
                happenedAt(left).getTime() - happenedAt(right).getTime() ||
                left.transactionId.localeCompare(right.transactionId)
        );
        try {
            for (const entry of entries) {
                signal?.throwIfAborted();
                const isKnown = known.has(entry.transactionId);
                if ("reversedAt" in entry) {
                    if (isKnown) {
                        await this.reverse(source, entry.transactionId, answer.cursor);
                    }
                } else if (
                    !isKnown &&
                    entry.voidedAt <= answer.through &&
                    (await this.refund(source, entry, answer.cursor))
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
            receipts.advanceVoidCursor(source.name, answer.through)
        );

        return { refunded, outdated: false };
    }

    /**
     * The voids that the engine has already, among the reversed ones and those from before the
     * cursor. No other can be known, and a refund stops all other work for a moment, so it isn't
     * started for nothing.
     */
    private async knownAmong(
        provider: string,
        listed: Array<VoidedReceipt | ReversedVoid>,
        cursor: Date | null,
        signal?: AbortSignal
    ): Promise<ReadonlySet<string>> {
        const candidates = listed.filter(
            (entry) => "reversedAt" in entry || (cursor !== null && entry.voidedAt <= cursor)
        );
        if (candidates.length === 0) {
            return new Set();
        }

        signal?.throwIfAborted();
        return this.unitOfWork.run(({ receipts }) =>
            receipts.voidedAmong(
                provider,
                candidates.map(({ transactionId }) => transactionId)
            )
        );
    }

    /**
     * Lets a purchase that was refunded before it was granted be granted after all. One whose goods
     * the engine has taken back stays voided, and somebody else has to make up for it.
     *
     * Throws OutdatedAnswer when the saved cursor isn't `cursor` any more, as refund does: the
     * store may have refunded the purchase again.
     */
    private async reverse(
        { name, provider }: RefundSource,
        transactionId: string,
        cursor: Date | null
    ): Promise<void> {
        const key = { provider, transactionId };
        const receipt = await this.unitOfWork.run(({ receipts }) => receipts.find(key));
        if (receipt) {
            if (receipt.status === "voided") {
                this.options.onReversed?.(receipt);
            }
            return;
        }

        await this.unitOfWork.runAlone(async ({ receipts }) => {
            await requireCursor(receipts, name, cursor);
            await receipts.forgetUnmatchedVoid(key);
        });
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
    private refund(
        { name, provider }: RefundSource,
        { transactionId, voidedAt }: VoidedReceipt,
        cursor: Date | null
    ): Promise<boolean> {
        const key = { provider, transactionId };
        return this.unitOfWork.runAlone(async (repositories) => {
            const { receipts, bases, events, accounts } = repositories;
            await requireCursor(receipts, name, cursor);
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

/**
 * Throws OutdatedAnswer when the saved cursor isn't `cursor` any more. For work that runs alone:
 * nobody can move the cursor before its commit.
 */
async function requireCursor(
    receipts: ReceiptRepository,
    name: string,
    cursor: Date | null
): Promise<void> {
    if (!isSameCursor(await receipts.voidCursor(name), cursor)) {
        throw new OutdatedAnswer();
    }
}

function happenedAt(entry: VoidedReceipt | ReversedVoid): Date {
    return "reversedAt" in entry ? entry.reversedAt : entry.voidedAt;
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
