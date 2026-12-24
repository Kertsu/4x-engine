import { randomUUID } from "node:crypto";

import {
    addMilliseconds,
    addSeconds,
    CommonErrors,
    definitionOf,
    freezesAt,
    frozenClaimEndsAt,
    isFreezeDue,
    MS_PER_SECOND,
    lastRewardedRank,
    rankPrizes,
    scheduledWindows,
    scoresReceipts,
    SETTLE_PATIENCE_SECONDS,
    templateOf,
    windowRuns,
    windowsWithoutTemplate,
    type Clock,
    type ContentPack,
    type EventTemplate,
    type EventSchedule,
    type EventWindow,
    type FrozenPlaces,
    type PassedWindows,
    type Repositories,
    type TierScope,
    type UnitOfWork,
} from "@4x-engine/core";

import { settleBase } from "../base/base-settlement.js";
import type { ReceiptRefundService, RefundPass } from "../receipt/receipt-refund-service.js";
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

/** How many windows whose template is missing one read looks up the results of. */
const RESULT_BATCH_SIZE = 100;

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
    /**
     * Bases whose refund a window that scores receipts waits for: an arrival of the base can't be
     * processed now. It waits however long that takes, and every pass that looks at it says so.
     */
    refundWaits: Array<SettleFailure>;
    /** Windows frozen without bases that still failed after SETTLE_PATIENCE_SECONDS. */
    skippedBases: Array<{ windowId: string; baseIds: Array<string> }>;
    /** Windows whose freeze failed, with why. They are tried again by the next pass. */
    failedWindows: Array<{ windowId: string; error: unknown }>;
    /** Why a window that scores receipts waits for refunds, if one does for a store. */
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
    /** Refunds were reconciled just before, with this outcome, so the pass doesn't do it again. */
    refunds?: RefundPass;
    /**
     * Look for every window with points and no result now, not only every UNFROZEN_SWEEP_MS, as
     * maintenance does.
     */
    sweep?: boolean;
};

/** The pass of refunds that this pass goes by, once there was one, or the error that stopped it. */
type Receipts = { refunds?: RefundPass; error?: unknown };

/**
 * A due window that a season can't close on yet, and the refunds it waits for, if that is why: by
 * their base, and the arrival of the base that holds each up, when known.
 */
export type BlockedWindow = {
    windowId: string;
    refundWaits: Array<{ baseId: string; arrivalId: string | null }>;
};

/** A window to freeze, with the end the cursor found it by; null when only a sweep found it. */
type Candidate = { window: EventWindow; searchEnd: Date | null };

/**
 * A record of passed windows that a sweep looks at: those of its windows that end by `limit` are
 * all frozen once `windows`, the ones without a result, are. Each has the earlier of its saved and
 * its computed end.
 */
type PassedLook = {
    passed: PassedWindows;
    limit: Date;
    windows: Array<{ window: EventWindow; endsAt: Date }>;
};

/**
 * How freezing one window went: frozen, by this call (`here`) or by another server meanwhile, or
 * left to wait for a base or for refunds.
 */
type WindowFreeze =
    | { frozen: true; here: boolean; skippedBaseIds: Array<string> }
    | { frozen: false; refundWaits?: BlockedWindow["refundWaits"] };

/**
 * Freezes event rankings on time: every window once `endsAt + settleSeconds` and `delayMs` have
 * passed, whoever reads it. First it settles each base whose work may still score in the window,
 * each in its own transaction; then one transaction that locks no base saves the rankings of
 * every scope and the prizes of the winners. A loop runs it on every server, and maintenance too.
 *
 * It finds windows after a cursor that every pass moves on, and every UNFROZEN_SWEEP_MS also
 * every window with points or in a match that has no result, so none is lost when a pack changes
 * a window's end, its template goes missing, or a server's clock runs ahead. A server whose pack
 * lacks a template records the windows of it that its cursor passes without a result, with or
 * without points, in the transaction that moves the cursor; a sweep on a server whose pack has
 * the template freezes them, and the record goes once none is left.
 *
 * Exactly one transaction freezes a window, under the window's lock, which a refund of points in
 * it takes too. A window waits while a base fails to settle, at most SETTLE_PATIENCE_SECONDS from
 * its first failure on any server; a window that scores receipts waits until every store's refunds
 * were read through the time it was due, and for a refund of points in it that waits for an arrival
 * of its base, however long that takes; and a window whose template is missing from the pack waits
 * for it.
 */
export class EventFreezeService {
    /** When this server last swept (see UNFROZEN_SWEEP_MS), by its clock. */
    private lastSweepAt: Date | null = null;
    /**
     * By schedule: every window of it that runs a template missing from the pack and starts
     * before `from` has a result, as long as its stop and choices are as `key` says.
     */
    private readonly withResultsBefore = new Map<string, { key: string; from: Date }>();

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
    async freezeDue({ signal, refunds, sweep = false }: FreezeOptions = {}): Promise<FreezePass> {
        signal?.throwIfAborted();
        const now = this.clock.now();
        const last = this.lastSweepAt;
        const sweeping =
            sweep ||
            last === null ||
            now < last ||
            now.getTime() - last.getTime() >= UNFROZEN_SWEEP_MS;
        const found = await this.unitOfWork.run((repositories) =>
            this.unfrozenWindows(repositories, now, sweeping)
        );
        const { candidates, after, upTo, missingTemplates } = found;
        if (sweeping) {
            this.lastSweepAt = now;
        }

        const pass: FreezePass = { ...emptyPass(), swept: sweeping, missingTemplates };
        const receipts: Receipts = { refunds };
        // Where the next pass has to look from: the earliest window this one leaves unfrozen.
        let frozenThrough = upTo;
        const unfrozenIds = new Set<string>();
        for (const { window, searchEnd } of candidates) {
            const outcome = isFreezeDue(this.pack, window, now, this.delayMs)
                ? await this.tryFreeze(window, pass, receipts, signal)
                : { frozen: false };
            if (!outcome.frozen) {
                unfrozenIds.add(window.id);
            }
            if (!outcome.frozen && searchEnd !== null && searchEnd <= frozenThrough) {
                frozenThrough = addMilliseconds(searchEnd, -1);
            }
        }

        for (const { passed, limit, windows } of found.passedLooks) {
            signal?.throwIfAborted();
            const lookedThrough = new Date(
                Math.min(
                    limit.getTime(),
                    ...windows
                        .filter(({ window }) => unfrozenIds.has(window.id))
                        .map(({ endsAt }) => endsAt.getTime() - 1)
                )
            );
            if (lookedThrough > passed.since) {
                await this.unitOfWork.run(({ events }) =>
                    events.notePassedLookedAt(passed, lookedThrough)
                );
            }
        }

        signal?.throwIfAborted();
        if (frozenThrough.getTime() - after.getTime() >= CURSOR_WRITE_MS) {
            // In the same transaction, so no window is passed without being remembered.
            await this.unitOfWork.run(async ({ events }) => {
                await events.notePassed(
                    await this.passedWithoutTemplate(events, found, frozenThrough)
                );
                await events.advanceFrozenThrough(frozenThrough);
            });
        }

        return pass;
    }

    /**
     * Freezes these windows now if they are due, as a pass would, for a season that is about to
     * close. Returns those it can't freeze yet: due and still not frozen, with the refunds they
     * wait for, or ended with their template missing from the pack. Throws the reason of `signal`
     * once that is aborted.
     */
    async freezeWindows(
        windows: Array<EventWindow>,
        signal?: AbortSignal
    ): Promise<Array<BlockedWindow>> {
        const now = this.clock.now();
        const frozenIds = new Set(
            await this.unitOfWork.run(({ events }) =>
                events.finalizedWindowIds(windows.map((window) => window.id))
            )
        );
        const pass: FreezePass = { ...emptyPass(), swept: false, missingTemplates: [] };
        const receipts: Receipts = {};

        const unfrozen: Array<BlockedWindow> = [];
        // A window that doesn't run is never frozen, and nothing waits for it.
        const running = windows.filter((window) => windowRuns(this.pack, window));
        for (const window of running.filter(({ id }) => !frozenIds.has(id))) {
            if (isFreezeDue(this.pack, window, now, this.delayMs)) {
                const outcome = await this.tryFreeze(window, pass, receipts, signal);
                if (!outcome.frozen) {
                    unfrozen.push({ windowId: window.id, refundWaits: outcome.refundWaits ?? [] });
                }
            } else if (
                !templateOf(this.pack, window) &&
                now >= addMilliseconds(window.endsAt, this.delayMs)
            ) {
                unfrozen.push({ windowId: window.id, refundWaits: [] });
            }
        }

        return unfrozen;
    }

    /** Freezes the window, noting in `pass` how it went; a failure is noted, never thrown. */
    private async tryFreeze(
        window: EventWindow,
        pass: FreezePass,
        receipts: Receipts,
        signal?: AbortSignal
    ): Promise<WindowFreeze> {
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
     * that failed hasn't run out of patience yet, or the window scores receipts and a store's
     * refunds weren't read through the time it was due, or one of points in it waits for an arrival.
     */
    private async freezeWindow(
        window: EventWindow,
        pass: FreezePass,
        receipts: Receipts,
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

        if (scoresReceipts(template)) {
            if (!receipts.refunds && receipts.error === undefined) {
                try {
                    receipts.refunds = await this.refunds.reconcile(signal);
                } catch (error) {
                    if (signal?.aborted && error === signal.reason) {
                        throw error;
                    }
                    receipts.error = error;
                }
            }
            const { refunds } = receipts;
            if (!refunds) {
                pass.reconcileError = receipts.error;
                return { frozen: false };
            }

            // Every store must have been read through the time the window was due, by this pass or
            // an earlier one: a store that is always slow never answers in time. Nobody paid in a
            // store's test environment, so no ranking waits for it.
            const dueAt = freezesAt(this.pack, window, this.delayMs);
            const unread = refunds.polls.filter(
                ({ isSandbox, readThrough }) =>
                    !isSandbox && !(dueAt && readThrough && dueAt <= readThrough)
            );
            if (unread.length > 0) {
                // One without an error was only asked too early, and the next pass asks again.
                const names = unread
                    .filter(({ error }) => error !== undefined)
                    .map(({ name }) => name);
                if (names.length > 0) {
                    pass.reconcileError = new Error(`no refunds of ${names.join(", ")}`);
                }
                return { frozen: false };
            }

            // One left for later, because an arrival of its base is pending: a player's goods come
            // first, so the window waits for it however long that takes.
            const waits = new Map(
                refunds.pending
                    .filter(
                        ({ isSandbox, windowIds }) => !isSandbox && windowIds.includes(window.id)
                    )
                    .map(({ baseId, error }) => [baseId, error])
            );
            if (waits.size > 0) {
                for (const [baseId, error] of waits) {
                    pass.refundWaits.push({ windowId: window.id, baseId, error });
                }
                return {
                    frozen: false,
                    refundWaits: Array.from(waits, ([baseId, { arrivalId }]) => ({
                        baseId,
                        arrivalId,
                    })),
                };
            }
        }

        signal?.throwIfAborted();
        // Whoever found it due may have done so by a clock that was ahead and is right by now.
        if (!isFreezeDue(this.pack, window, this.clock.now(), this.delayMs)) {
            return { frozen: false };
        }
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

        // Taken here if nothing scored in the window before.
        const definition = await events.takeSnapshot(window.id, definitionOf(template));
        const snapshotted = { ...window, snapshot: { definition, saved: true } };
        const won = rankPrizes(
            this.pack,
            snapshotted,
            await this.placesOf(repositories, snapshotted, templateOf(this.pack, snapshotted)!),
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
     *   `missingTemplates`. And the windows of each record of passed windows that can be looked
     *   at (see lookAtPassed).
     */
    private async unfrozenWindows(
        repositories: Repositories,
        now: Date,
        sweep: boolean
    ): Promise<UnfrozenWindows> {
        const { events } = repositories;
        const after = (await events.frozenThrough()) ?? BEGINNING;
        const upTo = addMilliseconds(now, -this.delayMs);
        const candidates = new Map<string, Candidate>();
        let schedules: Array<EventSchedule> = [];
        let withoutTemplate: Array<EventWindow> = [];

        if (upTo > after) {
            const oneOff = await events.windowsEndingBetween(after, upTo);
            schedules = await events.schedules();
            const found = [
                ...oneOff,
                ...schedules.flatMap((schedule) =>
                    scheduledWindows(this.pack, schedule, after, upTo)
                ),
            ].filter(
                // A window that doesn't run has nothing to freeze, and holds back no cursor.
                (window) =>
                    templateOf(this.pack, window) !== undefined && windowRuns(this.pack, window)
            );
            withoutTemplate = oneOff.filter((window) => !templateOf(this.pack, window));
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

        const passedLooks: Array<PassedLook> = [];
        if (sweep) {
            for (const passed of await events.passedWindows()) {
                const look = await this.lookAtPassed(repositories, passed, upTo);
                for (const { window } of look?.windows ?? []) {
                    if (!candidates.has(window.id)) {
                        candidates.set(window.id, { window, searchEnd: null });
                    }
                }
                if (look) {
                    passedLooks.push(look);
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
            schedules,
            withoutTemplate,
            passedLooks,
        };
    }

    /**
     * What a cursor moved from `after` to `to` passes without a result because the pack lacks the
     * template: each one-off window it found without its template and no result, and each
     * schedule with a window without its template and no result that starts by `to`. Of such a
     * schedule, any window that ends after `after`, or after the start of the first of those if
     * that is earlier, may be one, as their length is unknown.
     */
    private async passedWithoutTemplate(
        events: Repositories["events"],
        { after, schedules, withoutTemplate }: UnfrozenWindows,
        to: Date
    ): Promise<Array<PassedWindows>> {
        const frozenIds = new Set(
            await events.finalizedWindowIds(withoutTemplate.map(({ id }) => id))
        );
        const passed: Array<PassedWindows> = withoutTemplate
            .filter(({ id, endsAt }) => !frozenIds.has(id) && endsAt <= to)
            .map(({ id, endsAt }) => ({
                kind: "window",
                id,
                since: addMilliseconds(endsAt, -1),
                through: endsAt,
            }));
        for (const schedule of schedules) {
            const first = await this.firstWithoutResult(events, schedule, to);
            if (first !== null) {
                // One that began before the cursor may end before it too, in the pack it comes
                // back in.
                const since = first <= after ? addMilliseconds(first, -1) : after;
                passed.push({ kind: "schedule", id: schedule.id, since, through: to });
            }
        }

        return passed;
    }

    /**
     * What a sweep does about a record of passed windows: the windows of it to freeze, and how far
     * they reach. Null when it can't look at any yet: the template is still missing from the pack,
     * or the windows aren't due.
     */
    private async lookAtPassed(
        { events }: Repositories,
        passed: PassedWindows,
        upTo: Date
    ): Promise<PassedLook | null> {
        // A window can't be deleted once it ended, nor a schedule once it started.
        const nothingLeft = { passed, limit: passed.through, windows: [] };
        const bound = passed.through < upTo ? passed.through : upTo;
        let found: Array<EventWindow>;
        let limit = bound;
        if (passed.kind === "window") {
            const [window] = await events.windowsByIds([passed.id]);
            if (!window || (await events.finalizedWindowIds([window.id])).length > 0) {
                return nothingLeft;
            }
            if (!templateOf(this.pack, window)) {
                return null;
            }
            found = window.endsAt <= bound && windowRuns(this.pack, window) ? [window] : [];
        } else {
            const schedule = await events.findSchedule(passed.id);
            if (!schedule) {
                return nothingLeft;
            }
            // Windows without their template that end by the limit start before the first one
            // without a result, so they all have one.
            const first = await this.firstWithoutResult(events, schedule, bound);
            if (first !== null) {
                limit = addMilliseconds(first, -1);
            }
            found = scheduledWindows(this.pack, schedule, passed.since, limit).filter(
                (window) =>
                    window.endsAt <= limit &&
                    templateOf(this.pack, window) !== undefined &&
                    windowRuns(this.pack, window)
            );
        }
        if (limit <= passed.since) {
            return null;
        }

        const ids = found.map(({ id }) => id);
        const frozenIds = new Set(await events.finalizedWindowIds(ids));
        const saved = new Map(
            (await events.savedWindows(ids)).map((window) => [window.id, window])
        );
        const windows = found
            .filter(({ id }) => !frozenIds.has(id))
            .map((window) => {
                const fixed = saved.get(window.id) ?? window;

                return {
                    window: fixed,
                    endsAt: fixed.endsAt < window.endsAt ? fixed.endsAt : window.endsAt,
                };
            });

        return { passed, limit, windows };
    }

    /**
     * The start of the schedule's first window that runs a template missing from the pack, starts
     * by `to` and has no result, or null when there is none. Remembers how far all of them have a
     * result, as results stay, so it reads each such window's result about once.
     */
    private async firstWithoutResult(
        events: Repositories["events"],
        schedule: EventSchedule,
        to: Date
    ): Promise<Date | null> {
        // Windows that started can't change their template; a new choice or stop starts afresh.
        const key = `${schedule.untilAt?.toISOString()}/${schedule.choices.length}`;
        const known = this.withResultsBefore.get(schedule.id);
        const from = known?.key === key ? known.from : schedule.anchorAt;
        const windows = windowsWithoutTemplate(this.pack, schedule, from, to);

        while (true) {
            // Not for...of, which would end the generator at the first batch.
            const batch: Array<{ id: string; startsAt: Date }> = [];
            for (let next = windows.next(); !next.done; next = windows.next()) {
                batch.push(next.value);
                if (batch.length === RESULT_BATCH_SIZE) {
                    break;
                }
            }
            if (batch.length === 0) {
                return null;
            }
            const frozenIds = new Set(await events.finalizedWindowIds(batch.map(({ id }) => id)));
            const first = batch.find(({ id }) => !frozenIds.has(id));
            this.withResultsBefore.set(schedule.id, {
                key,
                from: first?.startsAt ?? addMilliseconds(batch.at(-1)!.startsAt, 1),
            });
            if (first) {
                return first.startsAt;
            }
        }
    }
}

/** What unfrozenWindows finds. */
type UnfrozenWindows = {
    candidates: Array<Candidate>;
    after: Date;
    upTo: Date;
    missingTemplates: FreezePass["missingTemplates"];
    /** Every schedule, read when the cursor may move. */
    schedules: Array<EventSchedule>;
    /** One-off windows after the cursor whose template is missing. */
    withoutTemplate: Array<EventWindow>;
    /** What the sweep does about each record of passed windows. */
    passedLooks: Array<PassedLook>;
};

/** A pass that has done nothing yet. */
function emptyPass(): Omit<FreezePass, "swept" | "missingTemplates"> {
    return {
        frozenWindows: 0,
        waitingWindows: 0,
        newFailures: [],
        refundWaits: [],
        skippedBases: [],
        failedWindows: [],
    };
}

/**
 * Throws `CONFLICT` when windows that are due can't be frozen yet (see freezeWindows), naming the
 * arrivals that the refunds they wait for wait for: an operator ends that wait.
 */
export function requireFrozen(unfrozen: Array<BlockedWindow>): void {
    if (unfrozen.length === 0) {
        return;
    }

    const refundWaits = unfrozen.flatMap(({ windowId, refundWaits: waits }) =>
        waits.map(
            ({ baseId, arrivalId }) =>
                `event window ${windowId} waits for a refund of base ${baseId}, which waits for ` +
                (arrivalId ? `arrival ${arrivalId}` : "an arrival of the base")
        )
    );
    const others = unfrozen.filter(({ refundWaits: waits }) => waits.length === 0);
    const reasons = [
        ...refundWaits.map(
            (wait) => `${wait}: apply it (fix what holds it up) or cancel it, then try again`
        ),
        ...(others.length > 0
            ? [
                  `event windows ${others.map(({ windowId }) => windowId).join(", ")} have ` +
                      "ended but can't be frozen yet (a base fails to settle, refunds can't be " +
                      "read, or the template is missing); try again",
              ]
            : []),
    ];
    throw CommonErrors.CONFLICT(reasons.join("; "));
}
