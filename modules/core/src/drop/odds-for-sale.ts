import type { ContentPack } from "../content/content-pack.js";
import type { Amounts } from "../shared/amounts.js";
import { DropErrors } from "./drop-errors.js";

/** How something can be bought, one step after another, starting with what sells it. */
type Chain = ReadonlyArray<string>;

/** An item or a resource that players can get from a sale. */
type Good = { kind: "item" | "resource"; id: string };

type Gives = { resources: Amounts; items: Amounts };

/**
 * Requires every drop table that players can buy to show its chances.
 *
 * Starts from what is sold: the rewards of every real-money product and of every store offer
 * priced in a premium resource. From each item it follows the table it rolls on and what that
 * table's entries give, the resources a `resources` item gives, and what an item that unlocks a
 * commander gives a base that owns it already. From each item or resource it follows the offers
 * priced in it (a ticket bought with gems, an egg bought with gold bought with money). It goes on
 * until nothing new is found, so it ends in circles too, and it keeps one way to buy each table.
 * Rewards for having paid, such as event tiers, quests, VIP points and VIP rewards, are not
 * followed.
 *
 * Throws `HIDDEN_ODDS_FOR_SALE`, naming each such table and one way to buy it, when one hides its
 * chances.
 */
export function requireOddsShownForSale(pack: ContentPack): void {
    const premium = new Set(
        pack.resources.filter((resource) => resource.premium).map(({ id }) => id)
    );
    const effectOf = new Map(pack.items.map((item) => [item.id, item.effect]));
    const duplicateItemsOf = new Map(
        pack.commanders.map(({ id, duplicateItems = {} }) => [id, duplicateItems])
    );
    const tableOf = new Map(pack.drops.map((table) => [table.id, table]));

    const reached = new Map<string, Chain>();
    const queue: Array<Good> = [];
    const reach = (good: Good, chain: Chain) => {
        const key = `${good.kind}:${good.id}`;
        if (!reached.has(key)) {
            reached.set(key, chain);
            queue.push(good);
        }
    };
    const reachAll = (gives: Gives, before: Chain, step: string) => {
        for (const kind of ["resource", "item"] as const) {
            for (const id of Object.keys(kind === "item" ? gives.items : gives.resources)) {
                reach({ kind, id }, [...before, `${step} gives ${kind} "${id}"`]);
            }
        }
    };

    for (const product of pack.products) {
        reachAll(product.reward, [], `product "${product.id}"`);
    }
    for (const offer of pack.store.filter(({ currency }) => premium.has(currency))) {
        reachAll(offer.reward, [], `offer "${offer.id}", priced in premium "${offer.currency}",`);
    }

    const hidden = new Map<string, Chain>();
    for (let good = queue.shift(); good !== undefined; good = queue.shift()) {
        const { kind, id } = good;
        const chain = reached.get(`${kind}:${id}`) ?? [];

        const effect = kind === "item" ? effectOf.get(id) : undefined;
        const table = effect?.type === "drop" ? tableOf.get(effect.drop) : undefined;
        if (table) {
            const rolled = [...chain, `item "${id}" rolls on drop table "${table.id}"`];
            if (!table.showOdds && !hidden.has(table.id)) {
                hidden.set(table.id, rolled);
            }
            for (const entry of table.entries) {
                reachAll(entry.reward, rolled, `entry "${entry.id}"`);
            }
        }
        if (effect?.type === "resources") {
            reachAll({ resources: effect.amounts, items: {} }, chain, `item "${id}"`);
        }

        if (effect?.type === "unlock" && effect.slot === "commander") {
            const items = duplicateItemsOf.get(effect.id) ?? {};
            const step = `item "${id}", used for owned commander "${effect.id}",`;
            reachAll({ resources: {}, items }, chain, step);
        }

        for (const offer of pack.store.filter(({ currency }) => currency === id)) {
            reachAll(offer.reward, chain, `offer "${offer.id}", priced in ${kind} "${id}",`);
        }
    }

    if (hidden.size > 0) {
        const problems = pack.drops
            .filter(({ id }) => hidden.has(id))
            .map(
                ({ id }) =>
                    `drop table "${id}" hides its chances but is for sale: ` +
                    hidden.get(id)?.join(", ")
            );
        throw DropErrors.HIDDEN_ODDS_FOR_SALE(
            `HIDDEN_ODDS_FOR_SALE: ${problems.join("; ")}. Players must see the chances of ` +
                "anything they can buy: set showOdds to true, or stop selling it"
        );
    }
}
