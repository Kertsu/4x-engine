import type { Clock, Colony, ContentPack, Repositories, UnitOfWork } from "@4x-engine/core";

import { snapshotReportProfiles } from "../report/report-profiles.js";
import { requireOwnedColony, settleColony } from "./colony-settlement.js";
import { toColonyView, type ColonyView } from "./colony-view.js";

/**
 * A change to a settled colony at `now`. It may write other rows through `repositories` (an
 * arrival, an attack); the runner saves the colony it returns.
 */
export type ColonyCommand = (
    settled: Colony,
    now: Date,
    repositories: Repositories
) => Colony | Promise<Colony>;

type AllianceColonyCommand = (
    settled: Colony,
    now: Date,
    repositories: Repositories,
    allianceId: string | null
) => Colony | Promise<Colony>;

type CommandOutcome<Result> = { colony: Colony; result: Result };
type ResultCommand<Result> = (
    settled: Colony,
    now: Date,
    repositories: Repositories
) => Promise<CommandOutcome<Result>>;

/** Known row ids or a lookup of immutable participants before taking any row locks. */
type AdditionalColonyIds =
    | readonly string[]
    | ((repositories: Repositories, colonyId: string) => Promise<readonly string[]>);
type CommandLocks = { lockAlso: AdditionalColonyIds };

/**
 * Runs player commands on a colony: each one locks the colony, settles it, applies the change
 * and saves it in one unit of work.
 */
export class ColonyCommandRunner {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
    ) {}

    /**
     * Runs `command` on the account's colony and returns the saved colony's view.
     *
     * The row lock serialises concurrent commands on one colony, so a second build request sees
     * the first one's queue and gets QUEUE_BUSY. `now` is read after the lock so time never runs
     * backwards relative to the write we waited for.
     *
     * Throws `NOT_FOUND` for a colony the account doesn't own, and whatever `command` throws.
     */
    run(
        accountId: string,
        colonyId: string,
        command: ColonyCommand,
        locks?: CommandLocks
    ): Promise<ColonyView> {
        return this.runReturning(accountId, colonyId, this.returningView(command), locks);
    }

    /** Same command transaction, with a feature result instead of the colony view. */
    runReturning<Result>(
        accountId: string,
        colonyId: string,
        command: ResultCommand<Result>,
        locks?: CommandLocks
    ): Promise<Result> {
        return this.unitOfWork.run(async (repositories) =>
            this.execute(
                repositories,
                accountId,
                await this.lockAndLoad(repositories, colonyId, locks),
                command
            )
        );
    }

    /** Locks the current alliance, if any, before the colony set. Retries changed membership. */
    async runWithCurrentAlliance(
        accountId: string,
        colonyId: string,
        command: AllianceColonyCommand,
        locks: CommandLocks
    ): Promise<ColonyView> {
        const retry = Symbol();
        for (;;) {
            const outcome = await this.unitOfWork.run(async (repositories) => {
                const { alliances, colonies } = repositories;
                const { id } = requireOwnedColony(await colonies.findIdentity(colonyId), accountId);
                const initial = await alliances.allianceOf(id);
                const allianceId = initial && (await alliances.lockById(initial)) ? initial : null;
                const colony = await this.lockAndLoad(repositories, id, locks);
                if ((await alliances.allianceOf(id)) !== allianceId) {
                    return retry;
                }

                return this.execute(
                    repositories,
                    accountId,
                    colony,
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

    /** Runs a command in the caller's transaction, after it has locked all affected colonies. */
    async runLocked(
        repositories: Repositories,
        accountId: string,
        colonyId: string,
        command: ColonyCommand
    ): Promise<ColonyView> {
        return this.execute(
            repositories,
            accountId,
            await repositories.colonies.findById(colonyId),
            this.returningView(command)
        );
    }

    private returningView(command: ColonyCommand): ResultCommand<ColonyView> {
        return async (settled, now, repositories) => {
            const colony = await command(settled, now, repositories);
            return { colony, result: toColonyView(this.pack, colony) };
        };
    }

    private async execute<Result>(
        repositories: Repositories,
        accountId: string,
        found: Colony | null,
        command: ResultCommand<Result>
    ): Promise<Result> {
        const colony = requireOwnedColony(found, accountId);
        const now = this.clock.now();

        const settled = await settleColony(this.pack, repositories, colony, now);
        const { colony: changed, result } = await command(settled, now, repositories);

        await repositories.colonies.update(
            await snapshotReportProfiles(this.pack, repositories.colonies, changed)
        );

        return result;
    }

    private async lockAndLoad(repositories: Repositories, colonyId: string, locks?: CommandLocks) {
        const { colonies } = repositories;
        if (!locks) {
            return colonies.findByIdForUpdate(colonyId);
        }

        const { lockAlso } = locks;
        const additionalIds =
            typeof lockAlso === "function" ? await lockAlso(repositories, colonyId) : lockAlso;
        await colonies.lockByIds([colonyId, ...additionalIds]);
        return colonies.findById(colonyId);
    }
}
