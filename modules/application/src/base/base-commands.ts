import type { Clock, Base, ContentPack, Repositories, UnitOfWork } from "@4x-engine/core";

import { snapshotReportProfiles } from "../report/report-profiles.js";
import { requireOwnedBase, settleBase } from "./base-settlement.js";
import { toBaseView, type BaseView } from "./base-view.js";

/**
 * A change to a settled base at `now`. It may write other rows through `repositories` (an
 * arrival, an attack); the runner saves the base it returns.
 */
export type BaseCommand = (
    settled: Base,
    now: Date,
    repositories: Repositories
) => Base | Promise<Base>;

type AllianceBaseCommand = (
    settled: Base,
    now: Date,
    repositories: Repositories,
    allianceId: string | null
) => Base | Promise<Base>;

type CommandOutcome<Result> = { base: Base; result: Result };
type ResultCommand<Result> = (
    settled: Base,
    now: Date,
    repositories: Repositories
) => Promise<CommandOutcome<Result>>;

/** Known row ids or a lookup of immutable participants before taking any row locks. */
type AdditionalBaseIds =
    | ReadonlyArray<string>
    | ((repositories: Repositories, baseId: string) => Promise<ReadonlyArray<string>>);
type CommandLocks = { lockAlso: AdditionalBaseIds };

/**
 * Runs player commands on a base: each one locks the base, settles it, applies the change
 * and saves it in one unit of work.
 */
export class BaseCommandRunner {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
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
        return this.runReturning(accountId, baseId, this.returningView(command), locks);
    }

    /** Same command transaction, with a feature result instead of the base view. */
    runReturning<Result>(
        accountId: string,
        baseId: string,
        command: ResultCommand<Result>,
        locks?: CommandLocks
    ): Promise<Result> {
        return this.unitOfWork.run(async (repositories) =>
            this.execute(
                repositories,
                accountId,
                await this.lockAndLoad(repositories, baseId, locks),
                command
            )
        );
    }

    /** Locks the current alliance, if any, before the base set. Retries changed membership. */
    async runWithCurrentAlliance(
        accountId: string,
        baseId: string,
        command: AllianceBaseCommand,
        locks: CommandLocks
    ): Promise<BaseView> {
        const retry = Symbol();
        for (;;) {
            const outcome = await this.unitOfWork.run(async (repositories) => {
                const { alliances, bases } = repositories;
                const { id } = requireOwnedBase(await bases.findIdentity(baseId), accountId);
                const initial = await alliances.allianceOf(id);
                const allianceId = initial && (await alliances.lockById(initial)) ? initial : null;
                const base = await this.lockAndLoad(repositories, id, locks);
                if ((await alliances.allianceOf(id)) !== allianceId) {
                    return retry;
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
            if (outcome !== retry) {
                return outcome;
            }
        }
    }

    /** Runs a command in the caller's transaction, after it has locked all affected bases. */
    async runLocked(
        repositories: Repositories,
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
            return { base, result: toBaseView(this.pack, base) };
        };
    }

    private async execute<Result>(
        repositories: Repositories,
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
