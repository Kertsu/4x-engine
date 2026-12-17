import { allianceAt } from "../alliance/alliance.js";
import type { Base } from "../base/base.js";
import type { ContentPack } from "../content/content-pack.js";
import { recordEventFact } from "../event/event.js";
import { recordQuestFact } from "../quest/quest.js";
import type { Fact, FactKind } from "./fact.js";

/**
 * Scores one fact into the base's events and quests at the point in settle when it lands, and keeps
 * it on the base for analytics.
 */
export function recordFact(pack: ContentPack, base: Base, fact: Fact): Base {
    return applyFact(pack, base, fact).base;
}

type BaseFact = Pick<Fact, "occurredAt" | "attributes"> & { kind: FactKind };

/** Records a fact with the base's alliance at its occurrence and its home world. */
export function recordBaseFact(pack: ContentPack, base: Base, fact: BaseFact): Base {
    return applyBaseFact(pack, base, fact).base;
}

/** Records a base fact and returns the event and quest progress it added. */
export function applyBaseFact(pack: ContentPack, base: Base, fact: BaseFact) {
    return applyFact(pack, base, {
        ...fact,
        allianceId: allianceAt(base.memberships, base.id, fact.occurredAt),
        worldId: base.homeWorldId,
    });
}

function applyFact(pack: ContentPack, base: Base, fact: Fact) {
    const events = recordEventFact(pack, base, fact);
    const quests = recordQuestFact(pack, events.base, fact);

    return {
        base: { ...quests.base, analytics: [...quests.base.analytics, fact] },
        eventPoints: events.contributions,
        questProgress: quests.contributions,
    };
}
