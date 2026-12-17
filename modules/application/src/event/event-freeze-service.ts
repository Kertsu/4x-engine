import { randomUUID } from "node:crypto";

import {
    addMilliseconds,
    addSeconds,
    CommonErrors,
    frozenClaimEndsAt,
    isFreezeDue,
    MS_PER_SECOND,
    lastRewardedRank,
    rankPrizes,
    scheduledWindows,
    scoresReceipts,
    SETTLE_PATIENCE_SECONDS,
    templateOf,
    type Clock,
    type ContentPack,
    type EventTemplate,
    type EventWindow,
    type FrozenPlaces,
    type Repositories,
    type TierScope,
    type UnitOfWork,
} from "@4x-engine/core";

import { settleBase } from "../base/base-settlement.js";
import type { ReceiptRefundService } from "../receipt/receipt-refund-service.js";
import { windowsIn } from "./event-windows.js";

/** Before any window: where the first freeze looks from. */
const BEGINNING = new Date(0);

/** How many prizes one insert writes, far below what one statement may carry. */
const PRIZE_BATCH_SIZE = 1_000;

/**
 * How often a server looks for every window with points and no result, whatever its end, besides
 * the windows ended since the cursor, which it looks for on every pass. So a window the cursor has
 * passed (its pack changed its end, its template was missing, or a server's clock ran ahead) is
 * frozen at most this much later than it would have been.
 */
export const UNFROZEN_SWEEP_MS = 60 * MS_PER_SECOND;

/**
 * How far the cursor must have moved before a pass writes it, so that idle passes of every server
 * write only once in a while. Windows in between are looked at again, and found frozen.
 */
const CURSOR_WRITE_MS = 60 * MS_PER_SECOND;

/** A base that failed to settle before a window could freeze, the first time it did. */
export type SettleFailure = { windowId: string; baseId: string; error: unknown };

/** What a pass of freezing did. Each failure is in it once, so a loop can log it once. */
export type FreezePass = {
    /** Windows whose rankings this pass froze. */
    frozenWindows: number;
    /** Due windows left for a later pass: a base still fails to settle, or refunds can't be read. */
    waitingWindows: number;
    /** Bases that failed to settle for a window for the first time. */
    newFailures: Array<SettleFailure>;
    /** Windows frozen without bases that still failed after SETTLE_PATIENCE_SECONDS. */
    skippedBases: Array<{ windowId: string; baseIds: Array<string> }>;
    /** Windows whose freeze failed, with why. They are tried again by the next pass. */
    failedWindows: Array<{ windowId: string; error: unknown }>;
    /** Why refunds couldn't be reconciled before a window that scores receipts, if they couldn't. */
    reconcileError?: unknown;
    /** Whether this pass looked for every window with points, not only those after the cursor. */
    swept: boolean;
    /** Windows with points that wait for their template to be back in the pack, if swept. */
    missingTemplates: Array<{ windowId: string; templateId: string }>;
};

/** What a pass is told. */
export type FreezeOptions = {
    /** Once aborted, the pass starts no other unit of work and throws its reason. */
    signal?: AbortSignal;
    /** Refunds were reconciled just before, so windows that score receipts needn't wait for it. */
    reconciled?: boolean;
    /**
     * Look for every window with points and no result now, not only every UNFROZEN_SWEEP_MS, as
     * maintenance does.
     */
    sweep?: boolean;
};

/** A window to freeze, with the end the cursor found it by; null when only a sweep found it. */
type Candidate = { window: EventWindow; searchEnd: Date | null };

/**
 * How freezing one window went: frozen, by this call (`here`) or by another server meanwhile, or
 * left to wait for a base or for refunds.
 */
type WindowFreeze =
    | { frozen: true; here: boolean; skippedBaseIds: Array<string> }
    | { frozen: false };

/**
 * Freezes event rankings on time: every window once `endsAt + settleSeconds` and `delayMs` have
 * passed, whoever reads it. First it settles each base whose work may still score in the window,
 * each in its own transaction; then one transaction that locks no base saves the rankings of
 * every scope and the prizes of the winners. A loop runs it on every server, and maintenance too.
 *
 * It finds windows after a cursor that every pass moves on, and every UNFROZEN_SWEEP_MS also
 * every window with points or in a match that has no result, so none is lost when a pack changes
 * a window's end, its template goes missing, or a server's clock runs ahead.
 *
 * Exactly one transaction freezes a window, under the window's lock, which a refund of points in
 * it takes too. A window waits while a base fails to settle, at most SETTLE_PATIENCE_SECONDS from
 * its first failure on any server; a window that scores receipts waits until refunds are
 * reconciled; and a window whose template is missing from the pack waits for it.
 */
export class EventFreezeService {
    /** When this server last swept (see UNFROZEN_SWEEP_MS), by its clock. */
    private lastSweepAt: Date | null = null;

    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly refunds: ReceiptRefundService,
        /** See freezesAt. */
        private readonly delayMs: number
    ) {}

    /**
     * Freezes every window that is due, oldest end first, however long ago it ended. Throws only
     * the reason of `signal` once that is aborted, and a failure to find the due windows; a
     * window that fails is in the result and waits for the next pass.
     */
    async freezeDue({
        signal,
        reconciled = false,
        sweep = false,
    }: FreezeOptions = {}): Promise<FreezePass> {
        signal?.throwIfAborted();
        const now = this.clock.now();
        const last = this.lastSweepAt;
        const sweeping =
            sweep ||
            last === null ||
            now < last ||
            now.getTime() - last.getTime() >= UNFROZEN_SWEEP_MS;
        const { candidates, after, upTo, missingTemplates } = await this.unitOfWork.run(
            (repositories) => this.unfrozenWindows(repositories, now, sweeping)
        );
        if (sweeping) {
            this.lastSweepAt = now;
        }

        const pass: FreezePass = { ...emptyPass(), swept: sweeping, missingTemplates };
        const receipts = { reconciled, error: undefined as unknown };
        // Where the next pass has to look from: the earliest window this one leaves unfrozen.
        let frozenThrough = upTo;
        for (const { window, searchEnd } of candidates) {
            const outcome = isFreezeDue(this.pack, window, now, this.delayMs)
                ? await this.tryFreeze(window, pass, receipts, signal)
                : { frozen: false };
            if (!outcome.frozen && searchEnd !== null && searchEnd <= frozenThrough) {
                frozenThrough = addMilliseconds(searchEnd, -1);
            }
        }

        signal?.throwIfAborted();
        if (frozenThrough.getTime() - after.getTime() >= CURSOR_WRITE_MS) {
            await this.unitOfWork.run(({ events }) => events.advanceFrozenThrough(frozenThrough));
        }
        if (receipts.error !== undefined) {
            pass.reconcileError = receipts.error;
        }

        return pass;
    }

    /**
     * Freezes these windows now if they are due, as a pass would, for a season that is about to
     * close. Returns the ids of those it can't freeze yet: due and still not frozen, or ended
     * with their template missing from the pack. Throws the reason of `signal` once that is
     * aborted.
     */
    async freezeWindows(windows: Array<EventWindow>, signal?: AbortSignal): Promise<Array<string>> {
        const now = this.clock.now();
        const frozenIds = new Set(
            await this.unitOfWork.run(({ events }) =>
                events.finalizedWindowIds(windows.map((window) => window.id))
            )
        );
        const pass: FreezePass = { ...emptyPass(), swept: false, missingTemplates: [] };
        const receipts = { reconciled: false, error: undefined as unknown };

        const unfrozen: Array<string> = [];
        for (const window of windows.filter(({ id }) => !frozenIds.has(id))) {
            if (isFreezeDue(this.pack, window, now, this.delayMs)) {
                if (!(await this.tryFreeze(window, pass, receipts, signal)).frozen) {
                    unfrozen.push(window.id);
                }
            } else if (
                !templateOf(this.pack, window) &&
                now >= addMilliseconds(window.endsAt, this.delayMs)
            ) {
                unfrozen.push(window.id);
            }
        }

        return unfrozen;
    }

    /** Freezes the window, noting in `pass` how it went; a failure is noted, never thrown. */
    private async tryFreeze(
        window: EventWindow,
        pass: FreezePass,
        receipts: { reconciled: boolean; error: unknown },
        signal?: AbortSignal
    ): Promise<{ frozen: boolean }> {
        try {
            const outcome = await this.freezeWindow(window, pass, receipts, signal);
            if (outcome.frozen && outcome.here) {
                pass.frozenWindows += 1;
                if (outcome.skippedBaseIds.length > 0) {
                    pass.skippedBases.push({
                        windowId: window.id,
                        baseIds: outcome.skippedBaseIds,
                    });
                }
            } else if (!outcome.frozen) {
                pass.waitingWindows += 1;
            }

            return outcome;
        } catch (error) {
            if (signal?.aborted && error === signal.reason) {
                throw error;
            }
            pass.failedWindows.push({ windowId: window.id, error });

            return { frozen: false };
        }
    }

    /**
     * Settles the bases whose work may still score in the window, then freezes it, unless a base
     * that failed hasn't run out of patience yet, or refunds can't be reconciled for a window that
     * scores receipts.
     */
    private async freezeWindow(
        window: EventWindow,
        pass: FreezePass,
        receipts: { reconciled: boolean; error: unknown },
        signal?: AbortSignal
    ): Promise<WindowFreeze> {
        const template = templateOf(this.pack, window);
        if (!template) {
            return { frozen: false };
        }
        const failed = await this.settleUnsettled(window, signal);

        signal?.throwIfAborted();
        const now = this.clock.now();
        const patienceSince = addSeconds(now, -SETTLE_PATIENCE_SECONDS);
        // Failures noted before are forgotten when the window freezes.
        const noFailures = { waitingIds: [], skippedBaseIds: [], newIds: [] };
        const { waitingIds, skippedBaseIds, newIds } =
            failed.size === 0
                ? noFailures
                : await this.unitOfWork.run(async ({ events }) => {
                      const known = await events.settleFailures(window.id);
                      const recorded: Array<string> = [];
                      for (const baseId of failed.keys()) {
                          if (
                              !known.has(baseId) &&
                              (await events.recordSettleFailure(window.id, baseId, now))
                          ) {
                              recorded.push(baseId);
                          }
                      }
                      await events.clearSettleFailures(
                          window.id,
                          [...known.keys()].filter((baseId) => !failed.has(baseId))
                      );
                      const failedIds = [...failed.keys()];

                      return {
                          waitingIds: failedIds.filter(
                              (id) => (known.get(id) ?? now) > patienceSince
                          ),
                          skippedBaseIds: failedIds,
                          newIds: recorded,
                      };
                  });
        // Only once that is saved: one server reports each failure, once.
        for (const baseId of newIds) {
            pass.newFailures.push({ windowId: window.id, baseId, error: failed.get(baseId) });
        }
        if (waitingIds.length > 0) {
            return { frozen: false };
        }

        if (scoresReceipts(template) && !receipts.reconciled) {
            if (receipts.error !== undefined) {
                return { frozen: false };
            }
            try {
                await this.refunds.reconcile(signal);
                receipts.reconciled = true;
            } catch (error) {
                if (signal?.aborted && error === signal.reason) {
                    throw error;
                }
                receipts.error = error;
                return { frozen: false };
            }
        }

        signal?.throwIfAborted();
        const here = await this.unitOfWork.runLong((repositories) =>
            this.freeze(repositories, window, template)
        );

        return { frozen: true, here, skippedBaseIds: here ? skippedBaseIds : [] };
    }

    /**
     * Settles and saves every base last settled before the window's end with work that may land
     * by then, as its player's next request would, each in its own short transaction. Returns the
     * bases that failed, with why; the others go on.
     */
    private async settleUnsettled(
        window: EventWindow,
        signal?: AbortSignal
    ): Promise<Map<string, unknown>> {
        const baseIds = await this.unitOfWork.run(({ bases }) => bases.unsettledIds(window.endsAt));

        const failed = new Map<string, unknown>();
        for (const baseId of baseIds) {
            signal?.throwIfAborted();
            try {
                await this.unitOfWork.run(async (repositories) => {
                    const base = await repositories.bases.findByIdForUpdate(baseId);
                    if (base) {
                        await repositories.bases.update(
                            await settleBase(this.pack, repositories, base, this.clock.now())
                        );
                    }
                });
            } catch (error) {
                if (signal?.aborted && error === signal.reason) {
                    throw error;
                }
                failed.set(baseId, error);
            }
        }

        return failed;
    }

    /**
     * In one transaction under the window's lock, unless it is frozen already: saves its result
     * and the rankings of every scope, and one prize per base that won something. Locks no base.
     * Returns whether this call froze it.
     */
    private async freeze(
        repositories: Repositories,
        window: EventWindow,
        template: EventTemplate
    ): Promise<boolean> {
        const { events, prizes } = repositories;
        await events.lockWindows([window.id]);
        const now = this.clock.now();

        const frozen = await events.finalize(
            { ...window, claimEndsAt: frozenClaimEndsAt(template, window) },
            now
        );
        if (!frozen) {
            return false;
        }

        const won = rankPrizes(
            this.pack,
            window,
            await this.placesOf(repositories, window, template),
            now,
            randomUUID
        );
        for (let start = 0; start < won.length; start += PRIZE_BATCH_SIZE) {
            await prizes.insert(won.slice(start, start + PRIZE_BATCH_SIZE));
        }
        await events.clearSettleFailures(window.id);

        return true;
    }

    /** The frozen places that rank rewards reach, and the members at the end of those alliances. */
    private async placesOf(
        { events, alliances }: Repositories,
        window: EventWindow,
        template: EventTemplate
    ): Promise<FrozenPlaces> {
        const placed = async (scope: TierScope) => {
            const limit = lastRewardedRank(template.rankRewards[scope]);
            if (limit === 0) {
                return [];
            }
            const { entries } = await events.ranking({
                windowId: window.id,
                scope,
                final: true,
                limit,
            });

            return entries.map(({ rank, id, points }) => ({ rank, id, points }));
        };
        const personal = await placed("personal");
        const alliance = await placed("alliance");
        const members =
            alliance.length === 0
                ? []
                : await alliances.membersAt(
                      alliance.map((standing) => standing.id),
                      window.endsAt
                  );

        return { personal, alliance, members };
    }

    /**
     * The windows without a result to look at, oldest end first:
     *
     * - Those that end after the last pass's frozenThrough and may be due by `upTo` (`now` less
     *   the delay), each with the end it was found by: one-off windows that end by then, and a
     *   schedule's windows that start by then, since the times its points were saved with can end
     *   it before the pack does. A window whose template is missing isn't one of them.
     * - With `sweep`, also every window that bases have points in, or a match counts, whatever its
     *   end, with its saved times. One whose template is missing waits for it, in
     *   `missingTemplates`.
     */
    private async unfrozenWindows(
        repositories: Repositories,
        now: Date,
        sweep: boolean
    ): Promise<{
        candidates: Array<Candidate>;
        after: Date;
        upTo: Date;
        missingTemplates: FreezePass["missingTemplates"];
    }> {
        const { events } = repositories;
        const after = (await events.frozenThrough()) ?? BEGINNING;
        const upTo = addMilliseconds(now, -this.delayMs);
        const candidates = new Map<string, Candidate>();

        if (upTo > after) {
            const found = [
                ...(await events.windowsEndingBetween(after, upTo)),
                ...(await events.schedules()).flatMap((schedule) =>
                    scheduledWindows(this.pack, schedule, after, upTo)
                ),
            ].filter((window) => templateOf(this.pack, window) !== undefined);
            const ids = found.map((window) => window.id);
            const saved = new Map(
                (await events.savedWindows(ids)).map((window) => [window.id, window])
            );
            const frozenIds = new Set(await events.finalizedWindowIds(ids));
            for (const window of found.filter(({ id }) => !frozenIds.has(id))) {
                const fixed = saved.get(window.id) ?? window;
                // The next pass finds it again by the end it was found by now.
                const searchEnd = fixed.endsAt < window.endsAt ? fixed.endsAt : window.endsAt;
                candidates.set(window.id, { window: fixed, searchEnd });
            }
        }

        const missingTemplates: FreezePass["missingTemplates"] = [];
        if (sweep) {
            const unfrozenIds = (await events.unfrozenWindows())
                .map(({ windowId }) => windowId)
                .filter((id) => !candidates.has(id));
            for (const window of (await windowsIn(this.pack, repositories, unfrozenIds)).values()) {
                if (templateOf(this.pack, window)) {
                    candidates.set(window.id, { window, searchEnd: null });
                } else {
                    missingTemplates.push({ windowId: window.id, templateId: window.templateId });
                }
            }
        }

        return {
            candidates: [...candidates.values()].toSorted(
                (left, right) =>
                    left.window.endsAt.getTime() - right.window.endsAt.getTime() ||
                    left.window.id.localeCompare(right.window.id)
            ),
            after,
            upTo: upTo > after ? upTo : after,
            missingTemplates,
        };
    }
}

/** A pass that has done nothing yet. */
function emptyPass(): Omit<FreezePass, "swept" | "missingTemplates"> {
    return {
        frozenWindows: 0,
        waitingWindows: 0,
        newFailures: [],
        skippedBases: [],
        failedWindows: [],
    };
}

/** Throws `CONFLICT` when windows that are due can't be frozen yet; see freezeWindows. */
export function requireFrozen(unfrozenIds: Array<string>): void {
    if (unfrozenIds.length > 0) {
        throw CommonErrors.CONFLICT(
            `event windows ${unfrozenIds.join(", ")} have ended but can't be frozen yet (a base ` +
                "fails to settle, refunds can't be read, or the template is missing); try again"
        );
    }
}
