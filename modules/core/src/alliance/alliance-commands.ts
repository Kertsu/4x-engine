import type { Colony } from "../colony/colony.js";
import { deductItems, deductResources } from "../colony/inventory.js";
import type { ContentPack } from "../content/content-pack.js";
import { recordColonyFact } from "../fact/record-fact.js";
import { fileReport } from "../report/report.js";
import type { Alliance } from "./alliance.js";

/**
 * Charges `colony`, settled to `now`, for changing its alliance from `before` to `after` (see
 * changeAllianceIdentity): the pack's `allianceTag.changeCost` once, however many fields changed,
 * and an `alliance.tagChanged` fact when the tag changed (`oldTag` is "" for an alliance that had
 * none). Returns `colony` itself when nothing changed.
 *
 * Throws `INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS` when the colony can't pay.
 */
export function chargeIdentityChange(
    pack: ContentPack,
    colony: Colony,
    before: Alliance,
    after: Alliance,
    now: Date
): Colony {
    if (before === after) {
        return colony;
    }

    const cost = pack.colony.allianceTag?.changeCost;
    const charged = cost
        ? {
              ...colony,
              resources: deductResources(colony.resources, cost.resources),
              items: deductItems(colony.items, cost.items),
          }
        : colony;
    if (before.tag === after.tag) {
        return charged;
    }

    return recordColonyFact(pack, charged, {
        kind: "alliance.tagChanged",
        occurredAt: now,
        attributes: { oldTag: before.tag ?? "", newTag: after.tag ?? "" },
    });
}

/** Tells a member that `byColonyId` changed the alliance's tag from `oldTag` at `at`. */
export function fileTagChangedReport(
    colony: Colony,
    details: {
        reportId: string;
        alliance: Alliance;
        oldTag: string | null;
        byColonyId: string;
        at: Date;
    }
): Colony {
    const { reportId, alliance, oldTag, byColonyId, at } = details;

    return {
        ...colony,
        reports: fileReport(colony.reports, {
            id: reportId,
            type: "alliance.tagChanged",
            at,
            payload: { allianceId: alliance.id, oldTag, newTag: alliance.tag, byColonyId },
        }),
    };
}
