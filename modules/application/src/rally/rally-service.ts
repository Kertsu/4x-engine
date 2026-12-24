import { randomUUID } from "node:crypto";

import {
    CommonErrors,
    getMarch,
    joinRally,
    rallyChangeTime,
    rallyMemberships,
    rallyParticipantsAt,
    recallRally,
    requireRallyStart,
    startBaseRally,
    startSpawnRally,
    type Army,
    type Clock,
    type Base,
    type ContentPack,
    type Rally,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import type { ActionRepositories, PlayerActions } from "../action/player-actions.js";
import type { BaseCommandRunner } from "../base/base-commands.js";
import { requireOwnedBase, settleBase, settleSourcesOf } from "../base/base-settlement.js";
import type { BaseView } from "../base/base-view.js";
import { getBaseAttackTarget } from "../march/base-attack-target.js";
import { publishMarchDispatched } from "../march/march-dispatched.js";
import { rallyReplayBaseIds } from "./rally-locks.js";
import { publishRallyRecalled } from "./rally-recalled.js";
import { toRallyViews, type RallyView } from "./rally-view.js";

/**
 * Rally writes lock the alliance and the bases that replay its roster or landing.
 * Two joiners cannot both reserve the last space.
 * Every operation throws `NOT_FOUND` for an unowned base or unknown rally.
 * Starting and joining publish `march.dispatched` for the march they send, and a leader's recall
 * `rally.recalled`.
 */
export class RallyService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly actions: PlayerActions,
        private readonly commands: BaseCommandRunner
    ) {}

    list(accountId: string, baseId: string): Promise<{ rallies: Array<RallyView> }> {
        return this.unitOfWork.run(async (repositories) => {
            requireOwnedBase(await repositories.bases.findById(baseId), accountId);
            const now = this.clock.now();
            const allianceId = await repositories.alliances.allianceOf(baseId);
            const rallies = allianceId ? await repositories.rallies.outbound(allianceId, now) : [];

            return { rallies: await toRallyViews(repositories, rallies, now) };
        });
    }

    /** Starts a rally and records its landing. Throws what the spawn or base rally start throws. */
    start(
        accountId: string,
        baseId: string,
        target: ({ spawnId: string } | { baseId: string }) & { waitSeconds: number },
        army: Army
    ): Promise<BaseView> {
        return this.commands.runWithCurrentAlliance(
            accountId,
            baseId,
            (base, now, repositories, allianceId) =>
                this.dispatch(repositories, base, allianceId, target, army, now),
            { lockAlso: "baseId" in target ? [target.baseId] : [] }
        );
    }

    private async dispatch(
        repositories: ActionRepositories,
        base: Base,
        allianceId: string | null,
        target: ({ spawnId: string } | { baseId: string }) & { waitSeconds: number },
        army: Army,
        now: Date
    ): Promise<Base> {
        const id = randomUUID();
        if ("baseId" in target) {
            requireRallyStart(this.pack, allianceId, target.waitSeconds);
            const defender = await getBaseAttackTarget(
                this.pack,
                repositories,
                target.baseId,
                allianceId,
                now
            );
            const started = startBaseRally(
                this.pack,
                base,
                { id, waitSeconds: target.waitSeconds, ...defender },
                army,
                allianceId,
                now
            );
            await repositories.rallies.insert(started.rally);
            await repositories.attacks.add(target.baseId, started.attack);
            publishMarchDispatched(repositories.domainEvents, base.id, getMarch(started.base, id));
            return started.base;
        }

        const started = startSpawnRally(this.pack, base, { ...target, id }, army, allianceId, now);
        await repositories.rallies.insert(started.rally);
        await repositories.spawns.addArrival(started.arrival);
        publishMarchDispatched(repositories.domainEvents, base.id, getMarch(started.base, id));
        return started.base;
    }

    /** Reserves a joiner's troops. Throws what `joinRally` throws. */
    join(accountId: string, baseId: string, rallyId: string, army: Army): Promise<BaseView> {
        return this.changeRally(
            accountId,
            baseId,
            rallyId,
            async (base, rally, { now, settledTo, repositories }) => {
                const allianceId = await repositories.alliances.allianceOf(baseId);
                const marchId = randomUUID();
                const gathered = rallyParticipantsAt(rally, [], now);
                const at = rallyChangeTime(rally, gathered, settledTo, now);
                const joined = joinRally(this.pack, base, rally, marchId, army, allianceId, at);

                await repositories.rallies.addJoin(rally.id, joined.join);
                publishMarchDispatched(
                    repositories.domainEvents,
                    baseId,
                    getMarch(joined.base, marchId)
                );
                return joined.base;
            }
        );
    }

    /** Turns back the caller's join or their whole rally. Throws what `recallRally` throws. */
    recall(accountId: string, baseId: string, rallyId: string): Promise<BaseView> {
        return this.changeRally(
            accountId,
            baseId,
            rallyId,
            async (base, rally, { now, settledTo, repositories }) => {
                const memberships = await rallyMemberships(settleSourcesOf(repositories), [rally]);
                const landing = rallyParticipantsAt(rally, memberships, rally.arrivesAt);
                const at = rallyChangeTime(rally, landing, settledTo, now);
                recallRally(rally, baseId, memberships, at);

                await repositories.rallies.recall(rally.id, baseId, now);
                if (rally.leader.baseId === baseId) {
                    publishRallyRecalled(repositories.domainEvents, rally);
                }
                return settleBase(this.pack, repositories, base, now);
            }
        );
    }

    /** The alliance lock freezes joins. A disbanded alliance cannot gain joins, but can recall. */
    private changeRally(
        accountId: string,
        baseId: string,
        rallyId: string,
        change: (
            base: Base,
            rally: Rally,
            context: {
                now: Date;
                /** The moment each base of the rally has been saved up to. */
                settledTo: ReadonlyMap<string, Date>;
                repositories: ActionRepositories;
            }
        ) => Promise<Base>
    ): Promise<BaseView> {
        return this.actions.runForBase(accountId, baseId, async (repositories) => {
            const { bases, alliances } = repositories;
            requireOwnedBase(await bases.findIdentity(baseId), accountId);
            const { allianceId } = await getRally(repositories, rallyId);
            await alliances.lockById(allianceId);

            const planned = await getRally(repositories, rallyId);
            const settledTo = await bases.lockByIds([baseId, ...rallyReplayBaseIds(planned)]);
            const rally = await getRally(repositories, rallyId);

            return this.commands.runLocked(repositories, accountId, baseId, (base, now) =>
                change(base, rally, { now, settledTo, repositories })
            );
        });
    }
}

async function getRally(repositories: Repositories, rallyId: string): Promise<Rally> {
    const [rally] = await repositories.rallies.findByIds([rallyId]);
    if (!rally) {
        throw CommonErrors.NOT_FOUND("rally not found");
    }
    return rally;
}
