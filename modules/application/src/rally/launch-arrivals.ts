import {
    BASE_LAUNCH_ARRIVAL_KIND,
    LAUNCH_ARRIVAL_KIND,
    rallyLandingArrival,
    rallyLaunched,
    rallyLaunchRoster,
    reportRallyReturned,
    unresolvedMarch,
    type Rally,
    type Repositories,
} from "@4x-engine/core";

import type { ArrivalContext, ArrivalKind } from "../arrival/arrival-kinds.js";
import { publishRallyRecalled } from "./rally-recalled.js";

/**
 * How a rally launches (see docs/content-pack/rallies.md#the-launch). It lists everyone in the
 * rally, and its target. It saves once who sets out, as the alliance was at `launchAt`, and turns
 * the others back. A landing on a base goes on the list then, with that roster; one at a spawn is
 * still worked out when somebody looks, from the same roster.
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
        await scheduleLanding(repositories, rally, roster);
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
        await scheduleLanding(repositories, rally, []);
        publishRallyRecalled(repositories.domainEvents, rally);
        const ended = { ...rally, leader: { ...leader, recalledAt: launchAt } };
        return [...bases.values()]
            .filter((base) => unresolvedMarch(base, rally.id))
            .map((base) => reportRallyReturned(rallyLaunched(pack, base, ended), ended, launchAt));
    },
};

/** The same for a rally on a base (see BASE_LAUNCH_ARRIVAL_KIND). */
export const baseLaunchArrivals: ArrivalKind = {
    ...launchArrivals,
    kind: BASE_LAUNCH_ARRIVAL_KIND,
};

/** Puts the landing on a base on the list; without a roster, the target forgets the rally. */
async function scheduleLanding(
    { arrivals, attacks }: Pick<Repositories, "arrivals" | "attacks">,
    rally: Rally,
    roster: ReadonlyArray<string>
): Promise<void> {
    if (!("baseId" in rally.target)) {
        return;
    }
    if (roster.length > 0) {
        await arrivals.add(rallyLandingArrival(rally, rally.target.baseId, roster));
    } else {
        await attacks.take(rally.id);
    }
}

/** The rally as it stands before its launch, or null when nothing is left to launch. */
async function gatheredRally({
    arrival,
    bases,
    repositories,
}: ArrivalContext): Promise<Rally | null> {
    const rallyId = arrival.detailId!;
    const [rally] = await repositories.rallies.findByIds([rallyId]);
    if (!rally && [...bases.values()].some((base) => unresolvedMarch(base, rallyId))) {
        throw new Error(`the rally of arrival ${arrival.id} is gone`);
    }

    // A server from before launches were on the list may have called it off, and left this here.
    return !rally || rally.leader.recalledAt ? null : rally;
}
