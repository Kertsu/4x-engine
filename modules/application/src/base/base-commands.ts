import {
    latestDate,
    RetryWork,
    type Clock,
    type Base,
    type ContentPack,
    type MapPoint,
    type Repositories,
} from "@4x-engine/core";

import type { ActionRepositories, PlayerActions, Savable } from "../action/player-actions.js";
import { snapshotReportProfiles } from "../report/report-profiles.js";
import { requireOwnedBase, settleBase } from "./base-settlement.js";
import { toBaseView, type BaseView } from "./base-view.js";
import { publishJobsScheduled } from "./job-scheduled.js";
import { readBase } from "./read-base.js";

/**
 * A change to a settled base at `now`. It may write other rows through `repositories` (an
 * arrival, an attack) and publish domain events; the runner saves the base it returns.
 */
export type BaseCommand = (
    settled: Base,
    now: Date,
    repositories: ActionRepositories
) => Base | Promise<Base>;

type AllianceBaseCommand = (
    settled: Base,
    now: Date,
    repositories: ActionRepositories,
    allianceId: string | null
) => Base | Promise<Base>;

type CommandOutcome<Result> = { base: Base; result: Result };
type ResultCommand<Result> = (
    settled: Base,
    now: Date,
    repositories: ActionRepositories
) => Promise<CommandOutcome<Result>>;

/** Known row ids or a lookup of immutable participants before taking any row locks. */
type AdditionalBaseIds =
    | ReadonlyArray<string>
    | ((repositories: Repositories, baseId: string) => Promise<ReadonlyArray<string>>);
type CommandLocks = {
    lockAlso?: AdditionalBaseIds;
    /** The point that the command sends to, on the map of the world its base stands on. */
    sendsTo?: (worldId: string) => MapPoint;
};

/** A command's base under its locks, and the time the command counts from. */
type LockedBase = { base: Base | null; now: Date };

/**
 * Runs player commands on a base: each one locks the base, settles it, applies the change
 * and saves it in the one unit of work of a player's action. It publishes `job.scheduled` for every
 * job whose end the change set.
 */
export class BaseCommandRunner {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly actions: PlayerActions
    ) {}

    /**
     * Runs `command` on the account's base and returns the saved base's view.
     *
     * The row lock serialises concurrent commands on one base, so a second build request sees
     * the first one's queue and gets QUEUE_BUSY. `now` is read after the lock so time never runs
     * backwards relative to the write we waited for.
     *
     * A command with `locks` involves other bases, or a map point, so its `now` is the latest of
     * the clock and the moments that those it holds are saved up to: a server whose clock is ahead
     * may have saved one later than this one's now. So nothing it sends arrives anywhere before
     * what is saved there.
     *
     * Throws `NOT_FOUND` for a base the account doesn't own, and whatever `command` throws.
     */
    run(
        accountId: string,
        baseId: string,
        command: BaseCommand,
        locks?: CommandLocks
    ): Promise<BaseView> {
        return this.actions.runForBase(accountId, baseId, async (repositories) =>
            this.execute(
                repositories,
                accountId,
                await this.lockAndLoad(repositories, baseId, locks),
                this.returningView(command)
            )
        );
    }

    /**
     * The same, with the command's own result instead of the base's view. The result is saved, so
     * a repeat gets the same one.
     */
    runReturning<Result>(
        accountId: string,
        baseId: string,
        command: ResultCommand<Result & Savable<Result>>,
        locks?: CommandLocks
    ): Promise<Result> {
        return this.actions.runForResult<Result>(accountId, baseId, async (repositories) =>
            this.execute(
                repositories,
                accountId,
                await this.lockAndLoad(repositories, baseId, locks),
                command
            )
        );
    }

    /**
     * The same, answering with the saved base's view and the command's result beside it. Only the
     * result is saved, so a repeat gets the base as it is now with the same result.
     */
    runBesideView<Result extends object>(
        accountId: string,
        baseId: string,
        command: ResultCommand<Result & Savable<Result>>
    ): Promise<BaseView & Result> {
        return this.actions.run<BaseView & Result, Result>(
            async (repositories) => {
                const { view, result } = await this.execute(
                    repositories,
                    accountId,
                    await this.lockAndLoad(repositories, baseId),
                    this.besideView(command)
                );

                return { answer: { ...view, ...result }, saved: result };
            },
            async (repositories, saved) => ({
                ...(await readBase(this.pack, this.clock, repositories, { accountId, baseId })),
                ...saved,
            })
        );
    }

    /** Locks the current alliance, if any, before the base set. Retries changed membership. */
    runWithCurrentAlliance(
        accountId: string,
        baseId: string,
        command: AllianceBaseCommand,
        locks: CommandLocks
    ): Promise<BaseView> {
        return this.actions.runForBase(accountId, baseId, async (repositories) => {
            const { alliances, bases } = repositories;
            const { id } = requireOwnedBase(await bases.findIdentity(baseId), accountId);
            const initial = await alliances.allianceOf(id);
            const allianceId = initial && (await alliances.lockById(initial)) ? initial : null;
            const locked = await this.lockAndLoad(repositories, id, locks);
            if ((await alliances.allianceOf(id)) !== allianceId) {
                throw new RetryWork();
            }

            return this.execute(
                repositories,
                accountId,
                locked,
                this.returningView((settled, now) =>
                    command(settled, now, repositories, allianceId)
                )
            );
        });
    }

    /**
     * Runs a command in the caller's transaction, after it has locked all affected bases. Its `now`
     * is the clock's: the caller knows what the bases it locked are saved up to.
     */
    async runLocked(
        repositories: ActionRepositories,
        accountId: string,
        baseId: string,
        command: BaseCommand
    ): Promise<BaseView> {
        const now = this.clock.now();
        const base = await repositories.bases.findById(baseId);
        return this.execute(repositories, accountId, { base, now }, this.returningView(command));
    }

    private returningView(command: BaseCommand): ResultCommand<BaseView> {
        return async (settled, now, repositories) => {
            const base = await command(settled, now, repositories);
            const unclaimedPrizes = await repositories.prizes.countClaimable(base.id, now);
            return { base, result: toBaseView(this.pack, base, unclaimedPrizes) };
        };
    }

    private besideView<Result>(
        command: ResultCommand<Result>
    ): ResultCommand<{ view: BaseView; result: Result }> {
        return async (settled, now, repositories) => {
            const { base, result } = await command(settled, now, repositories);
            const unclaimedPrizes = await repositories.prizes.countClaimable(base.id, now);
            return { base, result: { view: toBaseView(this.pack, base, unclaimedPrizes), result } };
        };
    }

    private async execute<Result>(
        repositories: ActionRepositories,
        accountId: string,
        { base: found, now }: LockedBase,
        command: ResultCommand<Result>
    ): Promise<Result> {
        const base = requireOwnedBase(found, accountId);

        const settled = await settleBase(this.pack, repositories, base, now);
        const { base: changed, result } = await command(settled, now, repositories);

        await repositories.bases.update(
            await snapshotReportProfiles(this.pack, repositories, changed)
        );
        publishJobsScheduled(repositories.domainEvents, settled, changed, now);

        return result;
    }

    /**
     * Locks what the command involves, then loads the base. `now` is read in between, where it can
     * be: so everything due for the base by `now` is processed once it is loaded, and a recall
     * comes before the arrival it takes back, or finds it done.
     */
    private async lockAndLoad(
        repositories: Repositories,
        baseId: string,
        locks?: CommandLocks
    ): Promise<LockedBase> {
        const { arrivals, bases, mapPoints } = repositories;
        if (!locks) {
            const base = await bases.findByIdForUpdate(baseId);
            return { base, now: this.clock.now() };
        }

        const { lockAlso = [], sendsTo } = locks;
        const additionalIds =
            typeof lockAlso === "function" ? await lockAlso(repositories, baseId) : lockAlso;
        const savedTo = [...(await bases.lockByIds([baseId, ...additionalIds])).values()];
        const sender = sendsTo ? await bases.findIdentity(baseId) : null;
        if (sendsTo && sender) {
            const point = sendsTo(sender.mapWorldId);
            await arrivals.sharePoint(point);
            const state = await mapPoints.find(point);
            savedTo.push(...(state ? [state.asOf] : []));
        }
        const now = latestDate(this.clock.now(), ...savedTo);
        return { base: await bases.findById(baseId), now };
    }
}
