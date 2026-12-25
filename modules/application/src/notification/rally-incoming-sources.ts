import type { Repositories } from "@4x-engine/core";

import type { SourceChange, TriggerSources } from "./notification-listeners.js";

const keyOf = (rallyId: string) => `rally:${rallyId}:incoming`;

/** A rally on a base, with what its push says. */
type BaseRally = {
    id: string;
    leaderBaseId: string;
    targetBaseId: string;
    launchAt: Date;
    arrivesAt: Date;
};

const ask = ({ id, leaderBaseId, targetBaseId, launchAt, arrivesAt }: BaseRally): SourceChange => ({
    schedule: {
        sourceKey: keyOf(id),
        baseId: targetBaseId,
        deliverAt: launchAt,
        data: { leaderBaseId, arrivesAt: arrivesAt.toISOString() },
    },
});

const takeBack = ({ id }: BaseRally): SourceChange => ({ cancel: keyOf(id) });

/**
 * The alliance's rallies on bases that a change of membership at `at` can start or stop: a rally
 * goes only if its leader is a member at `launchAt`, which a change at that very moment doesn't
 * alter any more (see allianceAt). One that was called off stays so.
 */
const gatheringAt = async (
    { rallies }: Repositories,
    allianceId: string,
    at: Date
): Promise<Array<BaseRally>> =>
    (await rallies.outbound(allianceId, at)).flatMap(
        ({ id, leader, target, launchAt, arrivesAt }) =>
            "baseId" in target && launchAt > at && !leader.recalledAt
                ? [
                      {
                          id,
                          leaderBaseId: leader.baseId,
                          targetBaseId: target.baseId,
                          launchAt,
                          arrivesAt,
                      },
                  ]
                : []
    );

/**
 * `rally.incoming`: due when a rally on a base launches, for that base. The base's view lists the
 * rally from its start on, with all that the push says, so it is asked for then, and its launch
 * leaves it alone. It is taken back when the leader calls the rally off or back, when its launch or
 * its landing is ended, and when the leader leaves the alliance in any way before the launch. A
 * leader who is back in it by then leads the rally after all, so the push is asked for again.
 */
export const rallyIncomingSources: TriggerSources = {
    "march.dispatched": ({ payload: { baseId, target, rally, arrivesAt } }) =>
        "baseId" in target && rally?.leads
            ? [
                  ask({
                      id: rally.id,
                      leaderBaseId: baseId,
                      targetBaseId: target.baseId,
                      launchAt: rally.launchAt,
                      arrivesAt,
                  }),
              ]
            : [],
    "rally.recalled": ({ payload: { rallyId, target } }) =>
        "baseId" in target ? [{ cancel: keyOf(rallyId) }] : [],
    "alliance.member-left": async ({ payload: { allianceId, baseId, at } }, repositories) =>
        (await gatheringAt(repositories, allianceId, at))
            .filter(({ leaderBaseId }) => leaderBaseId === baseId)
            .map(takeBack),
    "alliance.disbanded": async ({ payload: { allianceId, memberIds, at } }, repositories) =>
        // A leader who left before may have left after the launch, by a clock that is ahead.
        (await gatheringAt(repositories, allianceId, at))
            .filter(({ leaderBaseId }) => memberIds.includes(leaderBaseId))
            .map(takeBack),
    "alliance.member-joined": async (
        { payload: { allianceId, baseId, joinedBy, at } },
        repositories
    ) =>
        // A new alliance has no rallies yet.
        joinedBy === "founding"
            ? []
            : (await gatheringAt(repositories, allianceId, at))
                  .filter(({ leaderBaseId }) => leaderBaseId === baseId)
                  .map(ask),
};
