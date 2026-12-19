import type { z } from "zod";

import type { EventTemplate } from "../content/content-pack.js";
import { EventTemplateSchema } from "../content/content-schemas.js";

/**
 * What a window runs by, frozen per window (see EventSnapshot): how facts score, the tiers, the
 * rank rewards and how long their prizes last. Its times (`durationSeconds`, `claimSeconds`,
 * `settleSeconds`) are not in it: they follow the pack, as described for events.
 */
export const EventDefinitionSchema = EventTemplateSchema.pick({
    requires: true,
    scopes: true,
    rules: true,
    tiers: true,
    allianceTiers: true,
    rankRewards: true,
    prizeExpiresDays: true,
});

export type EventDefinition = z.infer<typeof EventDefinitionSchema>;

/**
 * A window's definition. `saved` is the window's snapshot, taken once for good. Otherwise it is the
 * pack's, which this server scored or paid by: saving that progress makes it the snapshot, unless
 * the window got another one meanwhile, and then the work runs again with that one.
 */
export type EventSnapshot = { definition: EventDefinition; saved: boolean };

/** The template's part that is frozen per window, as plain JSON: no field is left undefined. */
export function definitionOf(template: EventTemplate): EventDefinition {
    const { requires, scopes, rules, tiers, allianceTiers, rankRewards, prizeExpiresDays } =
        template;

    return {
        requires,
        scopes,
        rules,
        tiers,
        allianceTiers,
        rankRewards,
        ...(prizeExpiresDays !== undefined && { prizeExpiresDays }),
    };
}

/**
 * The template as it runs in a window with this definition: its times from the pack, the rest from
 * the definition. Every field of the definition replaces the template's, a missing
 * `prizeExpiresDays` too.
 */
export function withDefinition(
    template: EventTemplate,
    definition: EventDefinition
): EventTemplate {
    const { requires, scopes, rules, tiers, allianceTiers, rankRewards, prizeExpiresDays } =
        definition;

    return {
        ...template,
        requires,
        scopes,
        rules,
        tiers,
        allianceTiers,
        rankRewards,
        prizeExpiresDays,
    };
}
