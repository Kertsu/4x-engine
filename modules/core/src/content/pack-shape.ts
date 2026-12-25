import type { ContentPack, TimeSettings } from "./content-pack.js";

/**
 * What a pack has that the next one may not take back: the lists that bases refer to by position,
 * and when the game's days start. Small, because the database keeps it with every pack it has run.
 */
export type PackShape = {
    /** How long each such list is, by its path: `buildings.hall.levels`, `quests.daily.steps`. */
    listLengths: Record<string, number>;
    /** With the defaults filled in, so leaving `time.json` out is the same as writing them. */
    time: TimeSettings;
};

/**
 * The shape of `pack`. A building without `slots` has one, as has a commander without `levels` or
 * `stars`, and a pack without `vip.json` or `signIn.json` has empty lists, so dropping any of them
 * counts as making a list shorter.
 */
export function packShape(pack: ContentPack): PackShape {
    return {
        listLengths: Object.fromEntries([
            ...pack.buildings.flatMap(({ id, levels, slots }) => [
                [`buildings.${id}.levels`, levels.length],
                [`buildings.${id}.slots`, slots?.length ?? 1],
            ]),
            ...pack.research.map(({ id, levels }) => [`research.${id}.levels`, levels.length]),
            ...pack.commanders.flatMap(({ id, levels, stars }) => [
                [`commanders.${id}.levels`, levels.length],
                [`commanders.${id}.stars`, stars?.length ?? 1],
            ]),
            ...pack.quests.quests.map(({ id, steps }) => [`quests.${id}.steps`, steps.length]),
            ["signIn.days", pack.signIn?.days.length ?? 0],
            ["vip.levels", pack.vip?.levels.length ?? 0],
        ]),
        time: pack.time,
    };
}
