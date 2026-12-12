import { randomUUID } from "node:crypto";

import {
    CommonErrors,
    joinRally,
    rallyMemberships,
    rallyStatusAt,
    recallRally,
    requireRallyStart,
    startColonyRally,
    startSpawnRally,
    type Army,
    type Clock,
    type Colony,
    type ContentPack,
    type Rally,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import type { ColonyCommandRunner } from "../colony/colony-commands.js";
import { requireOwnedColony, settleColony, settleSourcesOf } from "../colony/colony-settlement.js";
import type { ColonyView } from "../colony/colony-view.js";
import { getColonyAttackTarget } from "../march/colony-attack-target.js";
import { toRallyView, type RallyView } from "./rally-view.js";

/**
 * Rally writes lock the alliance and the colonies that replay its roster or landing.
 * Two joiners cannot both reserve the last space.
 * Every operation throws `NOT_FOUND` for an unowned colony or unknown rally.
 */
export class RallyService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: ColonyCommandRunner
    ) {}

    list(accountId: string, colonyId: string): Promise<{ rallies: RallyView[] }> {
        return this.unitOfWork.run(async (repositories) => {
            requireOwnedColony(await repositories.colonies.findById(colonyId), accountId);
            const now = this.clock.now();
            const allianceId = await repositories.alliances.allianceOf(colonyId);
            const rallies = allianceId ? await repositories.rallies.outbound(allianceId, now) : [];
            const memberships = await rallyMemberships(settleSourcesOf(repositories), rallies);

            return {
                rallies: rallies.flatMap((rally) => {
                    const status = rallyStatusAt(rally, memberships, now);
                    return status ? [toRallyView(rally.target, status)] : [];
                }),
            };
        });
    }

    /** Starts a rally and records its landing. Throws what the spawn or colony rally start throws. */
    async start(
        accountId: string,
        colonyId: string,
        target: ({ spawnId: string } | { colonyId: string }) & { waitSeconds: number },
        army: Army
    ): Promise<ColonyView> {
        const retry = Symbol();
        for (;;) {
            const outcome = await this.unitOfWork.run(async (repositories) => {
                const { alliances, colonies } = repositories;
                const initial = await alliances.allianceOf(colonyId);
                const allianceId = initial && (await alliances.lockById(initial)) ? initial : null;
                await colonies.lockByIds(
                    "colonyId" in target ? [colonyId, target.colonyId] : [colonyId]
                );
                if ((await alliances.allianceOf(colonyId)) !== allianceId) {
                    return retry;
                }

                return this.commands.runLocked(repositories, accountId, colonyId, (colony, now) =>
                    this.dispatch(repositories, colony, allianceId, target, army, now)
                );
            });
            if (outcome !== retry) {
                return outcome;
            }
        }
    }

    private async dispatch(
        repositories: Repositories,
        colony: Colony,
        allianceId: string | null,
        target: ({ spawnId: string } | { colonyId: string }) & { waitSeconds: number },
        army: Army,
        now: Date
    ): Promise<Colony> {
        const id = randomUUID();
        if ("colonyId" in target) {
            requireRallyStart(this.pack, allianceId, target.waitSeconds);
            const defender = await getColonyAttackTarget(
                this.pack,
                repositories,
                target.colonyId,
                allianceId,
                now
            );
            const started = startColonyRally(
                this.pack,
                colony,
                { id, waitSeconds: target.waitSeconds, ...defender },
                army,
                allianceId,
                now
            );
            await repositories.rallies.insert(started.rally);
            await repositories.attacks.add(target.colonyId, started.attack);
            return started.colony;
        }

        const started = startSpawnRally(
            this.pack,
            colony,
            { ...target, id },
            army,
            allianceId,
            now
        );
        await repositories.rallies.insert(started.rally);
        await repositories.spawns.addArrival(started.arrival);
        return started.colony;
    }

    /** Reserves a joiner's troops. Throws what `joinRally` throws. */
    join(accountId: string, colonyId: string, rallyId: string, army: Army): Promise<ColonyView> {
        return this.changeRally(
            accountId,
            colonyId,
            rallyId,
            async (colony, rally, now, repositories) => {
                const allianceId = await repositories.alliances.allianceOf(colonyId);
                const joined = joinRally(
                    this.pack,
                    colony,
                    rally,
                    randomUUID(),
                    army,
                    allianceId,
                    now
                );

                await repositories.rallies.addJoin(rally.id, joined.join);
                return joined.colony;
            }
        );
    }

    /** Turns back the caller's join or their whole rally. Throws what `recallRally` throws. */
    recall(accountId: string, colonyId: string, rallyId: string): Promise<ColonyView> {
        return this.changeRally(
            accountId,
            colonyId,
            rallyId,
            async (colony, rally, now, repositories) => {
                const memberships = await rallyMemberships(settleSourcesOf(repositories), [rally]);
                recallRally(rally, colonyId, memberships, now);

                await repositories.rallies.recall(rally.id, colonyId, now);
                return settleColony(this.pack, repositories, colony, now);
            }
        );
    }

    /** The alliance lock freezes joins. A disbanded alliance cannot gain joins, but can recall. */
    private changeRally(
        accountId: string,
        colonyId: string,
        rallyId: string,
        change: (
            colony: Colony,
            rally: Rally,
            now: Date,
            repositories: Repositories
        ) => Promise<Colony>
    ): Promise<ColonyView> {
        return this.unitOfWork.run(async (repositories) => {
            const { colonies, alliances } = repositories;
            requireOwnedColony(await colonies.findIdentity(colonyId), accountId);
            const { allianceId } = await getRally(repositories, rallyId);
            await alliances.lockById(allianceId);

            const planned = await getRally(repositories, rallyId);
            await colonies.lockByIds([colonyId, ...rallyReplayColonyIds(planned)]);
            const rally = await getRally(repositories, rallyId);

            return this.commands.runLocked(repositories, accountId, colonyId, (colony, now) =>
                change(colony, rally, now, repositories)
            );
        });
    }
}

function rallyReplayColonyIds({ leader, joins, target }: Rally): string[] {
    return [
        leader.colonyId,
        ...joins.map(({ colonyId }) => colonyId),
        ...("colonyId" in target ? [target.colonyId] : []),
    ];
}

async function getRally(repositories: Repositories, rallyId: string): Promise<Rally> {
    const [rally] = await repositories.rallies.findByIds([rallyId]);
    if (!rally) {
        throw CommonErrors.NOT_FOUND("rally not found");
    }
    return rally;
}
