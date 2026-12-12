import { allianceAt } from "../alliance/alliance.js";
import type { Colony } from "../colony/colony.js";
import type { ContentPack } from "../content/content-pack.js";
import { recordEventFact } from "../event/event.js";
import { groupAt } from "../group/group.js";
import { recordQuestFact } from "../quest/quest.js";
import type { Fact, FactKind } from "./fact.js";

/** Scores one fact into the colony's events and quests at the point in settle when it lands. */
export function recordFact(pack: ContentPack, colony: Colony, fact: Fact): Colony {
    return applyFact(pack, colony, fact).colony;
}

type ColonyFact = Pick<Fact, "occurredAt" | "attributes"> & { kind: FactKind };

/** Records a fact with the colony's alliance and group at its occurrence. */
export function recordColonyFact(pack: ContentPack, colony: Colony, fact: ColonyFact): Colony {
    return applyColonyFact(pack, colony, fact).colony;
}

/** Records a colony fact and returns the event and quest progress it added. */
export function applyColonyFact(pack: ContentPack, colony: Colony, fact: ColonyFact) {
    return applyFact(pack, colony, {
        ...fact,
        allianceId: allianceAt(colony.memberships, colony.id, fact.occurredAt),
        groupId: groupAt(colony.groups, fact.occurredAt),
    });
}

function applyFact(pack: ContentPack, colony: Colony, fact: Fact) {
    const events = recordEventFact(pack, colony, fact);
    const quests = recordQuestFact(pack.quests, events.colony, fact);

    return {
        colony: quests.colony,
        eventPoints: events.contributions,
        questProgress: quests.contributions,
    };
}
