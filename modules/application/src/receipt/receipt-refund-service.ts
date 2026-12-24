import {
    ArrivalPending,
    clawBackEventTiers,
    CommonErrors,
    giveBackReceipt,
    isReversal,
    latestNotices,
    MS_PER_SECOND,
    noticeEffect,
    recordReceiptVoid,
    retractReceipt,
    toldAt,
    type Clock,
    type Base,
    type ContentPack,
    type EventContribution,
    type EventTierScore,
    type Receipt,
    type ReceiptKey,
    type ReceiptProvider,
    type Repositories,
    type ReversedVoid,
    type SavedRefund,
    type StoreNotice,
    type UnitOfWork,
    type VoidCursor,
    type VoidedReceipt,
} from "@4x-engine/core";

import { settleBase } from "../base/base-settlement.js";
import { settledWithin } from "../shared/settled-within.js";
import {
    isSameCursor,
    RefundReadings,
    type AppliedAnswer,
    type PendingRefund,
    type RefundAnswer,
    type RefundOutcome,
    UNKNOWN_TIME,
} from "./refund-readings.js";

export type { PendingRefund } from "./refund-readings.js";

/** How long a pass waits for the stores, all of them together, before it goes on without them. */
const DEFAULT_PATIENCE_MS = 15 * MS_PER_SECOND;

const STILL_ANSWERING = "the store is still answering; its answer is used once it is there";
const OLD_ANSWER =
    "the store's answer is too old to count alone; the next pass asks what it told since";
const LEFT_BEFORE = "an earlier answer of the store, maybe to another server, left the refund";
const READ_ELSEWHERE = "another pass read the store's refunds meanwhile; a later one asks again";

/** The saved cursor changed since the store was asked, so somebody has used another answer. */
class OutdatedAnswer extends Error {}

/** Another server changed a purchase after its notice was looked at, which changes it again now. */
class MissedNotice extends Error {}

/** What one question to a store covers, with a cursor under `name`. */
type RefundSource = {
    /** The provider, or `<provider>:sandbox` for its test environment. */
    name: string;
    provider: string;
    isSandbox: boolean;
    list: ReceiptProvider["listVoided"];
};

/** How far the refunds of a source are known, and which of them were left for later. */
type KnownRefunds = {
    /**
     * The engine has every refund up to then that the store told of, but for those in `pending`.
     * Null when that isn't known.
     */
    readThrough: Date | null;
    pending: Array<PendingRefund>;
};

/**
 * What a pass knows of a source: by its answer, or when that failed or came too late, with why in
 * `error`, by the answers that were used before.
 */
export type RefundPoll = Pick<RefundSource, "name" | "isSandbox"> &
    Pick<KnownRefunds, "readThrough"> & { error?: unknown };

/** What a pass of refunds did. The stores that failed are asked for the same refunds again. */
export type RefundPass = {
    refundedReceipts: number;
    polls: Array<RefundPoll>;
    pending: Array<PendingRefund>;
};

/** An answer that came after every pass had stopped waiting for it, once it was applied. */
export type LateRefunds = Pick<RefundSource, "name"> & Pick<AppliedAnswer, "refunded" | "pending">;

/** A purchase that is paid after all, and was never granted. */
export type ReversedPurchase = ReceiptKey & Pick<Receipt, "environment">;

export type RefundPollOptions = {
    /**
     * Told by every pass how each poll went, with why when it failed: by the provider's name, or
     * `<provider>:sandbox` for its test environment.
     */
    onPolled?: (name: string, error?: unknown) => void;
    /**
     * Told of a purchase that the store charged after all and that was never granted: nobody knows
     * for which base it was. Every pass that the store lists it to tells it again.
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
     * or is still answering when patience runs out, has an `error` in `polls`, and the others'
     * refunds are applied all the same; useLateAnswers applies what it answers later. Leaves the cursor of
     * a provider that can't ask its store.
     *
     * A refund whose base has an arrival that can't be processed now (`ARRIVAL_PENDING`) is left
     * for the next pass, in `pending`, and the others go on: the cursor stops before it, so it is
     * polled again, and those after it, already applied, are found voided then and counted once.
     * So is the reversal of a refund, but no ranking waits for that: it changes no points.
     *
     * Throws the reason of `signal` once that is aborted, at once while it waits for the stores
     * and else before the next refund, and what the engine's own database throws, such as
     * `SERVER_BUSY`.
     */
    async reconcile(signal?: AbortSignal): Promise<RefundPass> {
        const questions: Array<Promise<RefundOutcome>> = [];
        for (const source of this.sources) {
            const { name, list } = source;
            signal?.throwIfAborted();
            const cursor = await this.unitOfWork.run(({ receipts }) => receipts.voidCursor(name));
            const reading = this.readings.of(name);
            let overtaken = reading.overtakenBy(cursor);
            // Another answer may come while one is noted.
            while (overtaken) {
                await this.noteMissing(source, refundsIn(overtaken), signal);
                reading.drop(overtaken);
                overtaken = reading.overtakenBy(cursor);
            }
            questions.push(reading.read(cursor, this.clock.now(), list));
        }
        const patienceMs = this.options.patienceMs ?? DEFAULT_PATIENCE_MS;
        const outcomes = await settledWithin(questions, patienceMs, signal);
        for (const [index, { name }] of this.sources.entries()) {
            if (!outcomes[index]) {
                this.readings.of(name).leave(questions[index]);
            }
        }

        const pass: RefundPass = { refundedReceipts: 0, polls: [], pending: [] };
        for (const [index, source] of this.sources.entries()) {
            const { name, isSandbox } = source;
            const { refunded, pending, error, readThrough } = await this.use(
                source,
                outcomes[index],
                signal
            );
            pass.refundedReceipts += refunded;
            pass.pending.push(...pending);
            pass.polls.push({ name, isSandbox, error, readThrough });
            this.options.onPolled?.(name, error);
        }
        return pass;
    }

    /**
     * Applies the answers that came after the passes that wanted them had stopped waiting, as a
     * pass does, and returns those. Asks no store and waits for none, so a loop can call it often:
     * without such an answer it does nothing. `onPolled` is told of a store that failed at last.
     *
     * An answer that took over ten minutes is left for the next pass, which asks the store what it
     * told since. So is one that fails to be applied: throws what reconcile throws.
     */
    async useLateAnswers(signal?: AbortSignal): Promise<Array<LateRefunds>> {
        const used: Array<LateRefunds> = [];
        for (const source of this.sources) {
            signal?.throwIfAborted();
            const outcome = this.readings.of(source.name).takeLate();
            // A pass that came meanwhile may have applied it, and has told of it.
            if (!outcome || ("answer" in outcome && outcome.answer.applied)) {
                continue;
            }

            const { refunded, pending, error } = await this.use(source, outcome, signal);
            if (error !== undefined) {
                this.options.onPolled?.(source.name, error);
            }
            if (error === undefined || refunded > 0) {
                used.push({ name: source.name, refunded, pending });
            }
        }

        return used;
    }

    /** Applies what a store answered, if it did, and tells what is known of its refunds then. */
    private async use(
        source: RefundSource,
        outcome: RefundOutcome | undefined,
        signal?: AbortSignal
    ): Promise<KnownRefunds & { refunded: number; error?: unknown }> {
        const failed = async (error: unknown) => ({
            ...(await this.known(source, signal)),
            refunded: 0,
            error,
        });
        if (!outcome) {
            return failed(new Error(STILL_ANSWERING));
        }
        if ("error" in outcome) {
            return failed(outcome.error);
        }

        const { answer } = outcome;
        const applied = await this.readings
            .of(source.name)
            .applyOnce(answer, this.clock, () => this.apply(source, answer, signal));
        if (!applied) {
            return failed(new Error(OLD_ANSWER));
        }

        const { refunded, pending, isUsed, isComplete } = applied;
        const known = isUsed
            ? { readThrough: answer.through, pending }
            : await this.known(source, signal);
        return {
            ...known,
            refunded,
            error: isComplete ? undefined : new Error(READ_ELSEWHERE),
        };
    }

    /**
     * What is known of the source's refunds by the answers that were used, on any server. Read when
     * it is needed, not when the pass began: another answer may have been used since.
     */
    private async known(
        { name, provider, isSandbox }: RefundSource,
        signal?: AbortSignal
    ): Promise<KnownRefunds> {
        signal?.throwIfAborted();
        return this.unitOfWork.run(async ({ receipts }) => {
            const cursor = await receipts.voidCursor(name);
            const pending: Array<PendingRefund> = [];
            for (const transactionId of cursor?.leftTransactionIds ?? []) {
                const receipt = await receipts.find({ provider, transactionId });
                // One that was never granted has no goods or points to take back.
                if (receipt?.status === "granted") {
                    pending.push(toPending(receipt, isSandbox, new ArrivalPending(1, LEFT_BEFORE)));
                }
            }
            // A server of the version before moves only `through`, and doesn't say what it left.
            const isKnown =
                cursor?.readThrough &&
                cursor.through <= cursor.readThrough &&
                !this.readings.of(name).hasUnusedAnswer;

            return { readThrough: isKnown ? cursor.readThrough : null, pending };
        });
    }

    /**
     * Takes back what the store refunded and gives back what it reversed, in the order of their
     * times, then moves the source's cursor to where the answer ends, or to just before the first
     * notice that is left for later. Once somebody else has used another answer, it does no more of
     * this one: that may be older than what the engine knows by now.
     */
    private async apply(
        source: RefundSource,
        answer: RefundAnswer,
        signal?: AbortSignal
    ): Promise<AppliedAnswer> {
        const applied: AppliedAnswer = {
            refunded: 0,
            pending: [],
            isUsed: true,
            isComplete: true,
        };
        if (!answer.voids) {
            return applied;
        }

        const listed = latestNotices([
            ...refundsIn(answer),
            ...answer.voids.filter((notice) => isReversal(notice)),
        ]);
        const left: Array<StoreNotice> = [];
        for (;;) {
            const news = (await this.noteAndFindNews(source.provider, listed, signal))
                .filter((notice) => !left.includes(notice))
                .toSorted(
                    (first, second) =>
                        noticeTime(first).getTime() - noticeTime(second).getTime() ||
                        first.transactionId.localeCompare(second.transactionId)
                );
            for (const [index, notice] of news.entries()) {
                signal?.throwIfAborted();
                try {
                    const outcome = await this.useUnlessPending(source, notice, answer.cursor);
                    if (typeof outcome === "object") {
                        applied.pending.push(outcome);
                        left.push(notice);
                    } else if (outcome && !isReversal(notice)) {
                        applied.refunded += 1;
                    }
                } catch (error) {
                    if (!(error instanceof OutdatedAnswer)) {
                        throw error;
                    }
                    // Whoever was faster has mostly applied the rest too. The cursor can't say so: it
                    // may have passed a refund that was left for later, or that the store listed late.
                    await this.noteMissing(source, left, signal);
                    const isComplete = await this.noteMissing(source, news.slice(index), signal);
                    return { ...applied, isUsed: false, isComplete };
                }
            }

            signal?.throwIfAborted();
            try {
                const isUsed = await this.finish(source, answer, listed, left);
                if (!isUsed) {
                    await this.noteMissing(source, left, signal);
                }
                return { ...applied, isUsed };
            } catch (error) {
                if (!(error instanceof MissedNotice)) {
                    throw error;
                }
            }
        }
    }

    /**
     * Notes which refunds among the notices of an answer that wasn't used the engine doesn't have,
     * so that no server freezes a ranking with their points by what was read before. True when it
     * has them all. A reversal isn't noted: no ranking waits for one, and the store lists it again.
     */
    private async noteMissing(
        { name, provider }: RefundSource,
        notices: Array<StoreNotice>,
        signal?: AbortSignal
    ): Promise<boolean> {
        const refunds = notices.filter((notice) => !isReversal(notice));
        const saved = await this.savedRefunds(provider, refunds, signal);
        const missing = refunds.filter((refund) => {
            const record = saved.get(refund.transactionId);
            return (
                !record ||
                (record.status !== "ungranted" && noticeEffect(record, refund) === "takeBack")
            );
        });
        if (missing.length === 0) {
            return true;
        }

        signal?.throwIfAborted();
        await this.unitOfWork.run(({ receipts }) =>
            receipts.addLeftRefunds(
                name,
                missing.map(({ transactionId }) => transactionId)
            )
        );
        return false;
    }

    /**
     * The notices that take goods back or give them back. A store may list one again, and lists
     * those after one that was left for later again, since the cursor stopped before it. Such a step
     * stops all other work for a moment, so it isn't started for nothing: what only has to be noted
     * is noted here.
     */
    private async noteAndFindNews(
        provider: string,
        notices: Array<StoreNotice>,
        signal?: AbortSignal
    ): Promise<Array<StoreNotice>> {
        const saved = await this.savedRefunds(provider, notices, signal);
        const news: Array<StoreNotice> = [];
        for (const notice of notices) {
            const record = saved.get(notice.transactionId);
            if (!record || record.status === "ungranted") {
                // The reversal of one that was never granted is for `finish`.
                if (!isReversal(notice) && !(record && notice.voidedAt <= record.voidedAt)) {
                    news.push(notice);
                }
                continue;
            }

            const effect = noticeEffect(record, notice);
            if (effect === "note") {
                signal?.throwIfAborted();
                await this.unitOfWork.run(({ receipts }) =>
                    receipts.noteToldAt({ provider, transactionId: notice.transactionId }, notice)
                );
            } else if (effect) {
                news.push(notice);
            }
        }
        return news;
    }

    private async savedRefunds(
        provider: string,
        notices: Array<StoreNotice>,
        signal?: AbortSignal
    ): Promise<ReadonlyMap<string, SavedRefund>> {
        if (notices.length === 0) {
            return new Map();
        }

        signal?.throwIfAborted();
        return this.unitOfWork.run(({ receipts }) =>
            receipts.savedRefunds(
                provider,
                notices.map(({ transactionId }) => transactionId)
            )
        );
    }

    /**
     * Moves the source's cursor to where the answer ends, or to just before the first notice that
     * it `left` for later, and lets purchases that were refunded before they were granted be granted
     * after all, if the store reversed the refund. `onReversed` is told of those never granted.
     *
     * Both in one transaction, so no older answer refunds such a purchase again once it is granted.
     * Does neither when somebody else has used another answer since the store was asked: the store
     * may have refunded the purchase again, and is asked for the rest from where that one ended.
     * Returns whether it did.
     *
     * Throws MissedNotice, and changes nothing, when another server changed a purchase since its
     * notice was looked at, so that the notice counts now. Once the cursor has moved, no server can
     * do that any more: its answer is outdated.
     */
    private async finish(
        { name, provider, isSandbox }: RefundSource,
        { cursor, through }: RefundAnswer,
        listed: Array<StoreNotice>,
        left: Array<StoreNotice>
    ): Promise<boolean> {
        const leftTimes = left.map((notice) => noticeTime(notice).getTime());
        const leftForLater =
            left.length === 0
                ? undefined
                : {
                      through: new Date(Math.min(through.getTime(), ...leftTimes) - 1),
                      leftTransactionIds: left
                          .filter((notice) => !isReversal(notice))
                          .map(({ transactionId }) => transactionId),
                  };
        const ungranted = await this.unitOfWork.run(async ({ receipts }) => {
            if (!(await receipts.advanceVoidCursor(name, cursor, through, leftForLater))) {
                return null;
            }

            const saved = await receipts.savedRefunds(
                provider,
                listed.map(({ transactionId }) => transactionId)
            );
            const neverGranted: Array<ReceiptKey> = [];
            for (const notice of listed.filter((listedNotice) => !left.includes(listedNotice))) {
                const key = { provider, transactionId: notice.transactionId };
                const record = saved.get(notice.transactionId);
                if (record && record.status !== "ungranted") {
                    if (noticeEffect(record, notice)) {
                        throw new MissedNotice();
                    }
                } else if (isReversal(notice)) {
                    if (!record) {
                        neverGranted.push(key);
                    } else if (record.voidedAt <= notice.reversedAt) {
                        // Else the store refunded it once more since.
                        await receipts.forgetUnmatchedVoid(key);
                        neverGranted.push(key);
                    }
                }
            }

            return neverGranted;
        });

        for (const key of ungranted ?? []) {
            this.options.onReversed?.({
                ...key,
                environment: isSandbox ? "sandbox" : "production",
            });
        }
        return ungranted !== null;
    }

    /** What use returns, or what is left for later when an arrival of a base it needs holds it up. */
    private async useUnlessPending(
        source: RefundSource,
        notice: StoreNotice,
        cursor: VoidCursor | null
    ): Promise<boolean | PendingRefund> {
        try {
            return isReversal(notice)
                ? await this.reverse(source, notice, cursor)
                : await this.refund(source, notice, cursor);
        } catch (error) {
            if (!(error instanceof ArrivalPending)) {
                throw error;
            }
            // It loads no base, so no arrival holds it up.
            const receipt = await this.unitOfWork.run(({ receipts }) =>
                receipts.find({
                    provider: source.provider,
                    transactionId: notice.transactionId,
                })
            );
            if (!receipt) {
                throw error;
            }

            const pending = toPending(receipt, source.isSandbox, error);
            // A reversal gives no points back, so no ranking waits for it.
            return isReversal(notice) ? { ...pending, windowIds: [] } : pending;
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
        notice: VoidedReceipt,
        cursor: VoidCursor | null
    ): Promise<boolean> {
        const { transactionId, voidedAt } = notice;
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
            if (noticeEffect(receipt, notice) !== "takeBack") {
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
                    }
                }
            }

            const refund = {
                voidedAt,
                refundToldAt: toldAt(notice),
                unrecoveredItems: retracted.unrecoveredItems,
            };
            if (!(await receipts.markVoided(key, refund))) {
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

    /**
     * Gives back what the void of a purchase took, once the store reversed the refund, under the
     * locks of a void: alone, with the receipt's windows and its base. Points, progress and prizes
     * stay as they are. Returns false when nothing is to give back.
     *
     * Throws what refund throws.
     */
    private reverse(
        { name, provider }: RefundSource,
        reversal: ReversedVoid,
        cursor: VoidCursor | null
    ): Promise<boolean> {
        const key = { provider, transactionId: reversal.transactionId };
        return this.unitOfWork.runAlone(async (repositories) => {
            const { receipts, bases, events, accounts } = repositories;
            if (!isSameCursor(await receipts.voidCursor(name), cursor)) {
                throw new OutdatedAnswer();
            }
            const receipt = await receipts.find(key);
            if (!receipt || noticeEffect(receipt, reversal) !== "giveBack") {
                return false;
            }

            await events.lockWindows(receipt.eventPoints.map(({ windowId }) => windowId));
            const base = await bases.findByIdForUpdate(receipt.baseId);
            if (!base) {
                throw CommonErrors.NOT_FOUND("receipt base not found");
            }

            const at = this.clock.now();
            const settled = await settleBase(this.pack, repositories, base, at);
            const restored = giveBackReceipt(this.pack, settled, receipt, at);

            if (!(await receipts.markRestored(key, reversal.reversedAt, restored.grant))) {
                throw CommonErrors.CONFLICT("receipt changed during refund reconciliation");
            }
            await bases.update(restored.base);
            // The refund counted only then.
            if (receipt.environment === "production") {
                await accounts.withdrawRefund(receipt.accountId);
            }
            return true;
        });
    }
}

/** Where a notice is in the store's history: the cursor stops before it when it is left for later. */
function noticeTime(notice: StoreNotice): Date {
    return isReversal(notice) ? notice.reversedAt : notice.voidedAt;
}

function toPending(receipt: Receipt, isSandbox: boolean, error: ArrivalPending): PendingRefund {
    return {
        isSandbox,
        baseId: error.baseId ?? receipt.baseId,
        windowIds: receipt.eventPoints.map(({ windowId }) => windowId),
        error,
    };
}

/** The refunds the answer tells of, up to when the store was asked, or all if nobody knows that. */
function refundsIn({ voids, through }: RefundAnswer): Array<VoidedReceipt> {
    return (voids ?? []).filter(
        (notice): notice is VoidedReceipt =>
            !isReversal(notice) && (through === UNKNOWN_TIME || notice.voidedAt <= through)
    );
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
        const others = await events.alliancePointsInWindow(
            windowId,
            { id: alliance.id, worldId: payer.homeWorldId },
            payer.id
        );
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
