import type { Base } from "../base/base.js";
import { creditRewards } from "../base/reward.js";
import type { ContentPack, DropTable } from "../content/content-pack.js";
import type { RandomSource } from "../port/random-source.js";
import type { Amounts } from "../shared/amounts.js";
import { rollDrop, type DropRoll } from "./drop.js";

/**
 * What a player got from rolls on a drop table: how often each entry came up, and what was really
 * credited after storage caps and debt. Resources that paid debt are in `debtPaid`, not in
 * `resources`; amounts of 0 are left out.
 */
export type DropOpening = Omit<DropRoll, "reward"> & {
    reward: { resources: Amounts; items: Amounts; debtPaid: Amounts };
};

/**
 * Rolls `count` times on `table` with `random` and credits what the rolls give to a settled base:
 * resources through the economy, items in full. A drop item among them stays in the inventory
 * unopened.
 */
export function openDrop(
    pack: ContentPack,
    base: Base,
    table: DropTable,
    count: number,
    random: RandomSource
): { base: Base; opened: DropOpening } {
    const { reward, ...rolled } = rollDrop(table, count, random);
    const credit = creditRewards(pack, base, [reward]);

    return {
        base: credit.base,
        opened: {
            ...rolled,
            reward: {
                resources: withoutZeros(credit.resources),
                items: withoutZeros(credit.items),
                debtPaid: withoutZeros(credit.debtPaid),
            },
        },
    };
}

function withoutZeros(amounts: Amounts): Amounts {
    return Object.fromEntries(Object.entries(amounts).filter(([, amount]) => amount > 0));
}
