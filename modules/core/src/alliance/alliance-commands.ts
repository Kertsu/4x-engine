import type { Base } from "../base/base.js";
import { deductItems, deductResources } from "../base/inventory.js";
import type { ContentPack } from "../content/content-pack.js";
import { recordBaseFact } from "../fact/record-fact.js";
import type { Report } from "../report/report.js";
import type { Alliance, JoinedBy } from "./alliance.js";

/**
 * Charges `base`, settled to `now`, for changing its alliance from `before` to `after` (see
 * changeAllianceIdentity): the pack's `allianceTag.changeCost` once, however many fields changed,
 * and an `alliance.tagChanged` fact when the tag changed (`oldTag` is "" for an alliance that had
 * none). Returns `base` itself when nothing changed.
 *
 * Throws `INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS` when the base can't pay.
 */
export function chargeIdentityChange(
    pack: ContentPack,
    base: Base,
    before: Alliance,
    after: Alliance,
    now: Date
): Base {
    if (before === after) {
        return base;
    }

    const cost = pack.base.allianceTag?.changeCost;
    const charged = cost
        ? {
              ...base,
              resources: deductResources(base.resources, cost.resources),
              items: deductItems(base.items, cost.items),
          }
        : base;
    if (before.tag === after.tag) {
        return charged;
    }

    return recordBaseFact(pack, charged, {
        kind: "alliance.tagChanged",
        occurredAt: now,
        attributes: { oldTag: before.tag ?? "", newTag: after.tag ?? "" },
    });
}

/**
 * Tells a member that `byBaseId` changed the alliance's tag from `oldTag` at `at`. It takes the
 * place of the one about the alliance's change before (see ReportRepository.replace), so an inbox
 * has one per alliance.
 */
export function tagChangedReport(details: {
    reportId: string;
    alliance: Alliance;
    oldTag: string | null;
    byBaseId: string;
    at: Date;
}): Report {
    const { reportId, alliance, oldTag, byBaseId, at } = details;

    return {
        id: reportId,
        type: "alliance.tagChanged",
        at,
        payload: { allianceId: alliance.id, oldTag, newTag: alliance.tag, byBaseId },
        read: false,
    };
}

/**
 * Tells a member that `baseId` joined the alliance at `at`, and how it came in. It takes the place
 * of the one about that base's join before (see ReportRepository.replace), so an inbox has one per
 * base that joined.
 */
export function memberJoinedReport(details: {
    reportId: string;
    allianceId: string;
    baseId: string;
    joinedBy: JoinedBy;
    at: Date;
}): Report {
    const { reportId, allianceId, baseId, joinedBy, at } = details;

    return {
        id: reportId,
        type: "alliance.memberJoined",
        at,
        payload: { allianceId, baseId, joinedBy },
        read: false,
    };
}

/** Tells a base that its request to join the alliance is gone, because the alliance closed. */
export function requestDroppedReport(details: {
    reportId: string;
    allianceId: string;
    at: Date;
}): Report {
    const { reportId, allianceId, at } = details;

    return {
        id: reportId,
        type: "alliance.requestDropped",
        at,
        payload: { allianceId },
        read: false,
    };
}
