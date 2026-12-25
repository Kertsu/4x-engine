import type { ContentPack } from "./content-pack.js";
import { isRetired } from "./retired.js";

/**
 * When each retired entry of the active pack was retired, by `<kind>.<id>` such as `events.rush`:
 * the moment the first pack that retired it became active, by the database's clock. An entry that
 * a pack in between had live again counts from the later moment.
 */
export type RetiredTimes = Readonly<Record<string, Date>>;

/** Every retired entry of the pack, as `<kind>.<id>`. */
export function retiredKeys(pack: ContentPack): Array<string> {
    const kinds = {
        resources: pack.resources,
        buildings: pack.buildings,
        units: pack.units,
        research: pack.research,
        items: pack.items,
        store: pack.store,
        products: pack.products,
        quests: pack.quests.quests,
        events: pack.events,
        roles: pack.roles,
        commanders: pack.commanders,
    } satisfies Record<string, ReadonlyArray<{ id: string; retired?: boolean }>>;

    return Object.entries(kinds).flatMap(([kind, entries]) =>
        entries.filter(isRetired).map(({ id }) => `${kind}.${id}`)
    );
}

/**
 * The times of a pack that becomes active at `now`, retiring `keys`, after the active one, which
 * had `previous`: an entry the active one retired keeps its time, one newly retired gets `now`, and
 * one no longer retired has none, so retiring it again later starts a new time.
 */
export function nextRetiredTimes(
    keys: ReadonlyArray<string>,
    previous: RetiredTimes,
    now: Date
): RetiredTimes {
    return Object.fromEntries(
        keys.map((key) => [key, Object.hasOwn(previous, key) ? previous[key] : now])
    );
}

/**
 * Gives the pack's retired quests and event templates their `retiredAt` from `times`, which the
 * rules of what was earned before the retirement read. Called once, when the server's pack has
 * become active and before it takes requests. A retired entry without a time was retired before
 * anything could run on it.
 */
export function applyRetiredTimes(pack: ContentPack, times: RetiredTimes): void {
    for (const quest of pack.quests.quests.filter(isRetired)) {
        quest.retiredAt = timeOf(times, `quests.${quest.id}`);
    }
    for (const template of pack.events.filter(isRetired)) {
        template.retiredAt = timeOf(times, `events.${template.id}`);
    }
}

function timeOf(times: RetiredTimes, key: string): Date | undefined {
    return Object.hasOwn(times, key) ? times[key] : undefined;
}
