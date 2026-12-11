import { allianceAt } from "../alliance/alliance.js";
import type { Colony } from "../colony/colony.js";
import type { ContentPack } from "../content/content-pack.js";
import { recordEventFact } from "../event/event.js";
import { groupAt } from "../group/group.js";
import { recordQuestFact } from "../quest/quest.js";
import type { Fact, FactKind } from "./fact.js";

/** Scores one fact into the colony's events and quests at the point in settle when it lands. */
export function recordFact(pack: ContentPack, colony: Colony, fact: Fact): Colony {
    return recordQuestFact(pack.quests, recordEventFact(pack, colony, fact), fact);
}

/** Records a fact with the colony's alliance and group at its occurrence. */
export function recordColonyFact(
    pack: ContentPack,
    colony: Colony,
    fact: Pick<Fact, "occurredAt" | "attributes"> & { kind: FactKind }
): Colony {
    return recordFact(pack, colony, {
        ...fact,
        allianceId: allianceAt(colony.memberships, colony.id, fact.occurredAt),
        groupId: groupAt(colony.groups, fact.occurredAt),
    });
}
