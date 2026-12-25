import { randomUUID } from "node:crypto";

import {
    alliesOf,
    GATHERING_END_ARRIVAL_KIND,
    gatheringEndArrival,
    isHeld,
    leaveNode,
    marchLeavesNode,
    marchReachesNode,
    NODE_MARCH_ARRIVAL_KIND,
    reportMarchReturned,
    RetryWork,
    turnAttackBack,
    type Base,
    type MapPoint,
    type MapPointState,
    type MarchResult,
    type Repositories,
} from "@4x-engine/core";

import { mayLeavePlaces } from "../arrival/arrival-involvement.js";
import type { ArrivalContext, ArrivalKind } from "../arrival/arrival-kinds.js";
import { settleSourcesOf } from "../base/base-settlement.js";
import { attackersOf } from "./attack-arrivals.js";

/**
 * How a march reaches a node (see docs/content-pack/gathering.md#on-the-node): it lists its base and
 * the node's point on its map, and involves whoever holds the node then. One transaction saves both
 * marches, the holder's report of a fight, the node, and when the gathering there ends.
 */
export const nodeMarchArrivals: ArrivalKind = {
    kind: NODE_MARCH_ARRIVAL_KIND,
    async otherBaseIds({ point }, { mapPoints }) {
        const holder = (await mapPoints.find(point!))?.holder;
        return holder ? [holder.baseId] : [];
    },
    // Whoever holds a node is involved in all that happens there.
    involvedAt: async (baseIds, { mapPoints }) => ({ points: await mapPoints.heldBy(baseIds) }),
    async apply({ pack, arrival: { id, point }, bases, repositories }) {
        const [visitor] = attackersOf(bases, id);
        // A server from before nodes kept their state called it back.
        if (!visitor) {
            return [];
        }

        const { mapPoints } = repositories;
        const before = await mapPoints.find(point!);
        const holderId = before?.holder?.baseId;
        const { state, changed } = marchReachesNode(
            pack,
            { ...visitor, holderBase: holderId ? bases.get(holderId)! : null },
            before,
            {
                allied: await alliesOf(settleSourcesOf(repositories), [
                    visitor.base.id,
                    ...(holderId ? [holderId] : []),
                ]),
                endId: randomUUID(),
            }
        );
        if (state) {
            await saveNode(repositories, point!, before, state);
        }
        return changed;
    },
    /** The march turns back; whoever holds the node isn't disturbed. */
    async end({ arrival: { id, dueAt }, bases }) {
        return attackersOf(bases, id).map(({ base, march }) =>
            reportMarchReturned(turnAttackBack(base, march), march, dueAt)
        );
    },
};

/**
 * How a march is done with gathering: it carries all it can, or the node is empty. It leaves the
 * node to others and walks home. It lists its base and the node's point.
 */
export const gatheringEndArrivals: ArrivalKind = {
    kind: GATHERING_END_ARRIVAL_KIND,
    async apply(context) {
        const changed = await endGathering(context);
        if (changed.length === 0) {
            throw new Error(`the march of arrival ${context.arrival.id} holds no node`);
        }
        return changed;
    },
    /** The same, as what it has gathered is its own, but it is told that something went wrong. */
    async end(context) {
        const { dueAt } = context.arrival;
        return (await endGathering(context)).map((base) =>
            reportMarchReturned(
                base,
                base.marches.find(({ id }) => id === context.arrival.detailId)!,
                dueAt
            )
        );
    },
};

/** Empty when the march holds the node no more. */
async function endGathering({
    arrival: { dueAt, detailId, point },
    bases,
    repositories,
}: ArrivalContext): Promise<Array<Base>> {
    const gathered = await leaveNodeAt(repositories, point!, dueAt, detailId!);
    const [gatherer] = attackersOf(bases, detailId!);

    return gathered && gatherer
        ? [marchLeavesNode(gatherer.base, gatherer.march, gathered, dueAt)]
        : [];
}

/**
 * Lets the base's march that gathers leave its node at `at`, as a recall does, inside the request
 * that holds the base's lock. Saves the node, takes the end of its gathering off the list and
 * returns what the march brings home. Throws RetryWork when something due there by `at` waits: the
 * march mustn't escape it, so that comes first (see catchingUp).
 */
export async function recallFromNode(
    repositories: Repositories,
    baseId: string,
    marchId: string,
    at: Date
): Promise<MarchResult> {
    const [point] = await repositories.mapPoints.heldBy([baseId], marchId);
    if (!point) {
        throw new Error(`the march ${marchId} holds no node`);
    }
    if (!(await mayLeavePlaces(repositories, { baseIds: [], points: [point] }, at))) {
        throw new RetryWork();
    }

    const gathered = await leaveNodeAt(repositories, point, at, marchId);
    if (!gathered) {
        throw new Error(`the march ${marchId} left its node under the lock of its base`);
    }
    return gathered;
}

/** The march leaves the node, which is saved. Null when another one or none holds it. */
async function leaveNodeAt(
    repositories: Repositories,
    point: MapPoint,
    at: Date,
    marchId: string
): Promise<MarchResult | null> {
    const held = await repositories.mapPoints.find(point);
    if (!isHeld(held) || held.holder.marchId !== marchId) {
        return null;
    }

    const { state, result } = leaveNode(held, at);
    await saveNode(repositories, point, held, state);
    return result;
}

/**
 * Saves the node, whose point is locked, and puts the end of the gathering there on the list in
 * place of the one before, so each node that is held has exactly one.
 */
async function saveNode(
    { arrivals, mapPoints }: Repositories,
    point: MapPoint,
    before: MapPointState | null,
    state: MapPointState
): Promise<void> {
    await mapPoints.save(point, state);
    if (isHeld(before)) {
        await arrivals.remove(before.holder.endId);
    }
    if (isHeld(state)) {
        await arrivals.add(gatheringEndArrival(point, state));
    }
}
