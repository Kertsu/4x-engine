import {
    recallReinforcement,
    type RecalledReinforcement,
    type Reinforcement,
    type Repositories,
} from "@4x-engine/core";

/**
 * Turns a deployment home at `now`, or at its last saved fight if that is later, and saves it.
 * Takes its arrival off the list if that is still there, also when it is overdue: the troops were
 * on the way or at the host until now either way. The caller holds the locks of both its bases and
 * read `row` under them. Throws what `recallReinforcement` throws.
 */
export async function turnHome(
    { arrivals, reinforcements }: Pick<Repositories, "arrivals" | "reinforcements">,
    row: Reinforcement,
    now: Date
): Promise<RecalledReinforcement> {
    // A server whose clock is ahead may have saved a fight of theirs later than now: they left
    // after it. As saved, since `row` may be settled to now, without that fight.
    const lastFight = (await reinforcements.findById(row.id))?.defences.at(-1)?.at;
    const at = lastFight && lastFight > now ? lastFight : now;
    const recalled = recallReinforcement(row, at);
    if (!row.arrived) {
        await arrivals.remove(row.id);
    }
    await reinforcements.recall(recalled);

    return recalled;
}
