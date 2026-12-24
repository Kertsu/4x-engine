import { rallyLaunchRoster, type Membership, type Rally } from "../src/index.js";

/** The rally once its launch, if any, is processed, with the alliance as `memberships` has it. */
export function launched(rally: Rally, memberships: Array<Membership>): Rally {
    const { leader, launchAt } = rally;
    // Called off before, so it has no launch.
    if (leader.recalledAt && leader.recalledAt < launchAt) {
        return rally;
    }
    return { ...rally, roster: rallyLaunchRoster(rally, memberships) };
}
