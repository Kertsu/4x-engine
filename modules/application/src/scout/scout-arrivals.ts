import {
    alliedBy,
    grantsAt,
    landScout,
    recordScoutResult,
    reportScoutReturned,
    SCOUT_ARRIVAL_KIND,
    type Base,
    type Scout,
} from "@4x-engine/core";

import type { ArrivalContext, ArrivalKind } from "../arrival/arrival-kinds.js";

/**
 * How a scout lands (see docs/content-pack/scouting.md#landing-and-intel): it reads the target
 * once, and one transaction saves both reports and the sender's fact. It lists both bases, so
 * nothing else says who is involved. Its stage is the last of an instant, so what else reached the
 * target then is saved by now, and what was ended instead has left nothing there.
 *
 * The scout's row stays, as the scout is out until `returnsAt`. That its arrival is gone from the
 * list is what says that it has landed. A landing publishes `scout.landed`.
 */
export const scoutArrivals: ArrivalKind = {
    kind: SCOUT_ARRIVAL_KIND,
    async apply(context) {
        const { pack, arrival, repositories } = context;
        const scout = await repositories.scouts.findById(arrival.id);
        if (!scout) {
            throw new Error(`the scout of arrival ${arrival.id} is gone`);
        }

        const { sender, target } = sidesOf(context, scout);
        const landed = landScout(pack, target, scout, {
            allied: alliedBy([...sender.memberships, ...target.memberships]),
            senderScoutDetail: grantsAt(pack, sender, scout.arrivesAt).scoutDetail,
        });
        // It has turned back already, so it sees nothing.
        if (!landed) {
            return [];
        }

        const { id: scoutId, senderBaseId, targetBaseId, arrivesAt } = scout;
        repositories.domainEvents.publish("scout.landed", {
            scoutId,
            senderBaseId,
            targetBaseId,
            arrivesAt,
        });
        return [recordScoutResult(pack, sender, scout, landed.result), landed.base];
    },
    async end(context) {
        const scout = await context.repositories.scouts.findById(context.arrival.id);
        // Gone or on its way home already: nobody is left to tell, and its bases must be free.
        if (!scout || scout.recalledAt) {
            return [];
        }

        return [reportScoutReturned(sidesOf(context, scout).sender, scout)];
    },
};

function sidesOf(
    { arrival, bases }: ArrivalContext,
    { senderBaseId, targetBaseId }: Scout
): { sender: Base; target: Base } {
    const sender = bases.get(senderBaseId);
    const target = bases.get(targetBaseId);
    if (!sender || !target) {
        throw new Error(`arrival ${arrival.id} doesn't list both bases of its scout`);
    }

    return { sender, target };
}
