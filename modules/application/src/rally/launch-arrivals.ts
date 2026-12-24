import {
    LAUNCH_ARRIVAL_KIND,
    marchInRally,
    rallyLaunched,
    rallyLaunchRoster,
    reportRallyReturned,
    type Rally,
} from "@4x-engine/core";

import type { ArrivalContext, ArrivalKind } from "../arrival/arrival-kinds.js";
import { publishRallyRecalled } from "./rally-recalled.js";

/**
 * How a rally launches (see docs/content-pack/rallies.md#the-launch). It lists everyone in the
 * rally, and its target. It saves once who sets out, as the alliance was at `launchAt`, and turns
 * the others back. The landing is still worked out when somebody looks, from that roster.
 */
export const launchArrivals: ArrivalKind = {
    kind: LAUNCH_ARRIVAL_KIND,
    async apply(context) {
        const { pack, bases, repositories } = context;
        const rally = await gatheredRally(context);
        if (!rally) {
            return [];
        }

        const memberships = await repositories.alliances.memberships(
            [rally.leader, ...rally.joins].map(({ baseId }) => baseId)
        );
        const roster = rallyLaunchRoster(rally, memberships);
        await repositories.rallies.launch(rally.id, roster);
        return [...bases.values()].map((base) => rallyLaunched(pack, base, { ...rally, roster }));
    },
    async end(context) {
        const { pack, bases, repositories } = context;
        const rally = await gatheredRally(context);
        if (!rally) {
            return [];
        }

        // As if its leader had called it off at the launch: everybody walks home from there.
        const { leader, launchAt } = rally;
        await repositories.rallies.recall(rally.id, leader.baseId, launchAt);
        publishRallyRecalled(repositories.domainEvents, rally);
        const ended = { ...rally, leader: { ...leader, recalledAt: launchAt } };
        return [...bases.values()]
            .filter((base) => marchInRally(base, rally.id))
            .map((base) => reportRallyReturned(rallyLaunched(pack, base, ended), ended));
    },
};

/** The rally as it stands before its launch, or null when nothing is left to launch. */
async function gatheredRally({
    arrival,
    bases,
    repositories,
}: ArrivalContext): Promise<Rally | null> {
    const rallyId = arrival.detailId!;
    const [rally] = await repositories.rallies.findByIds([rallyId]);
    if (!rally && [...bases.values()].some((base) => marchInRally(base, rallyId))) {
        throw new Error(`the rally of arrival ${arrival.id} is gone`);
    }

    // A server from before launches were on the list may have called it off, and left this here.
    return !rally || rally.leader.recalledAt ? null : rally;
}
