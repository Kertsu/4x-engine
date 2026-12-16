import {
    RetryWork,
    type Clock,
    type Base,
    type ContentPack,
    type Repositories,
} from "@4x-engine/core";

import type { ActionRepositories, PlayerActions, Savable } from "../action/player-actions.js";
import { snapshotReportProfiles } from "../report/report-profiles.js";
import { requireOwnedBase, settleBase } from "./base-settlement.js";
import { toBaseView, type BaseView } from "./base-view.js";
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
type CommandLocks = { lockAlso: AdditionalBaseIds };

/**
 * Runs player commands on a base: each one locks the base, settles it, applies the change
 * and saves it in the one unit of work of a player's action.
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
            const base = await this.lockAndLoad(repositories, id, locks);
            if ((await alliances.allianceOf(id)) !== allianceId) {
                throw new RetryWork();
            }

            return this.execute(
                repositories,
                accountId,
                base,
                this.returningView((settled, now) =>
                    command(settled, now, repositories, allianceId)
                )
            );
        });
    }

    /** Runs a command in the caller's transaction, after it has locked all affected bases. */
    async runLocked(
        repositories: ActionRepositories,
        accountId: string,
        baseId: string,
        command: BaseCommand
    ): Promise<BaseView> {
        return this.execute(
            repositories,
            accountId,
            await repositories.bases.findById(baseId),
            this.returningView(command)
        );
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
        found: Base | null,
        command: ResultCommand<Result>
    ): Promise<Result> {
        const base = requireOwnedBase(found, accountId);
        const now = this.clock.now();

        const settled = await settleBase(this.pack, repositories, base, now);
        const { base: changed, result } = await command(settled, now, repositories);

        await repositories.bases.update(
            await snapshotReportProfiles(this.pack, repositories, changed)
        );

        return result;
    }

    private async lockAndLoad(repositories: Repositories, baseId: string, locks?: CommandLocks) {
        const { bases } = repositories;
        if (!locks) {
            return bases.findByIdForUpdate(baseId);
        }

        const { lockAlso } = locks;
        const additionalIds =
            typeof lockAlso === "function" ? await lockAlso(repositories, baseId) : lockAlso;
        await bases.lockByIds([baseId, ...additionalIds]);
        return bases.findById(baseId);
    }
}
