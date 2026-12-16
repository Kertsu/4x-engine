import { allianceAt } from "../alliance/alliance.js";
import type { Base } from "../base/base.js";
import type { ContentPack } from "../content/content-pack.js";
import { recordEventFact } from "../event/event.js";
import { groupAt } from "../group/group.js";
import { recordQuestFact } from "../quest/quest.js";
import type { Fact, FactKind } from "./fact.js";

/** Scores one fact into the base's events and quests at the point in settle when it lands. */
export function recordFact(pack: ContentPack, base: Base, fact: Fact): Base {
    return applyFact(pack, base, fact).base;
}

type BaseFact = Pick<Fact, "occurredAt" | "attributes"> & { kind: FactKind };

/** Records a fact with the base's alliance and group at its occurrence. */
export function recordBaseFact(pack: ContentPack, base: Base, fact: BaseFact): Base {
    return applyBaseFact(pack, base, fact).base;
}

/** Records a base fact and returns the event and quest progress it added. */
export function applyBaseFact(pack: ContentPack, base: Base, fact: BaseFact) {
    return applyFact(pack, base, {
        ...fact,
        allianceId: allianceAt(base.memberships, base.id, fact.occurredAt),
        groupId: groupAt(base.groups, fact.occurredAt),
    });
}

function applyFact(pack: ContentPack, base: Base, fact: Fact) {
    const events = recordEventFact(pack, base, fact);
    const quests = recordQuestFact(pack.quests, events.base, fact);

    return {
        base: quests.base,
        eventPoints: events.contributions,
        questProgress: quests.contributions,
    };
}
