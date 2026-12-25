import { replaceMarch, type Base } from "../base/base.js";
import type { ContentPack } from "../content/content-pack.js";
import { recordBaseFact } from "../fact/record-fact.js";
import type { MarchResult } from "./march-result.js";
import type { March } from "./march.js";

/**
 * The base's march has landed at a spawn or on another base with `result`. A win records a
 * `spawn.defeated` fact at the landing, with the level the march set out against, or an
 * `attack.won` one. The march of a rally notes who landed with it, whom the report of its return
 * names.
 */
export function marchLanded(
    pack: ContentPack,
    base: Base,
    march: March,
    result: MarchResult,
    participantBaseIds: ReadonlyArray<string>
): Base {
    const landed = replaceMarch(base, {
        ...march,
        ...(march.rally && {
            rally: { ...march.rally, participantBaseIds: [...participantBaseIds] },
        }),
        result,
    });
    if (!isWin(result)) {
        return landed;
    }

    const { arrivesAt: occurredAt, level } = march;
    return recordBaseFact(
        pack,
        landed,
        level === null
            ? { kind: "attack.won", occurredAt, attributes: {} }
            : { kind: "spawn.defeated", occurredAt, attributes: { level } }
    );
}

/** Whether the march fought and won. */
export function isWin(result: MarchResult): boolean {
    return result.outcome === "fought" && result.winner === "attacker";
}
