import {
    recallReinforcement,
    type RecalledReinforcement,
    type Reinforcement,
    type Repositories,
} from "@4x-engine/core";

/**
 * Turns a deployment home at `at` and saves it. Takes its arrival off the list if that is still
 * there, also when it is overdue: the troops were on the way or at the host until then either way.
 * The caller holds the locks of both its bases and read `row` under them, and `at` isn't before the
 * last save of either, so the troops leave after every fight of theirs that is saved. Throws what
 * `recallReinforcement` throws.
 */
export async function turnHome(
    { arrivals, reinforcements }: Pick<Repositories, "arrivals" | "reinforcements">,
    row: Reinforcement,
    at: Date
): Promise<RecalledReinforcement> {
    const recalled = recallReinforcement(row, at);
    if (!row.arrived) {
        await arrivals.remove(row.id);
    }
    await reinforcements.recall(recalled);

    return recalled;
}
