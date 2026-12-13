import type { Allied } from "../alliance/alliance.js";
import type { Colony } from "../colony/colony.js";
import { grantsAt } from "../colony/grants.js";
import type { ContentPack, GrantSource } from "../content/content-pack.js";
import { recordColonyFact } from "../fact/record-fact.js";
import { fileReport } from "../report/report.js";
import { scoutIntel, type ScoutIntel } from "./scout-intel.js";
import type { Scout } from "./scout.js";

export type ScoutResult =
    | { outcome: "blocked"; reason: "allied" | "shielded" }
    | { outcome: "scouted"; intel: ScoutIntel };

type ScoutLandingInputs = {
    allied: Allied;
    senderScoutDetail: number;
    targetExtraGrants?: Array<GrantSource>;
};

/**
 * Resolves a due scout once against its target settled to `arrivesAt`. The caller supplies the
 * sender's detail grant at that time. Returns null for a recall; otherwise only the result carries
 * intel, and the target gets the same notification whether or not the scout was blocked.
 */
export function landScout(
    pack: ContentPack,
    target: Colony,
    scout: Scout,
    inputs: ScoutLandingInputs
): { colony: Colony; result: ScoutResult } | null {
    if (scout.recalledAt) {
        return null;
    }

    return {
        colony: recordScoutVisit(target, scout),
        result: scoutResultAtArrival(pack, target, scout, inputs),
    };
}

/** Captures an unrecalled scout's result without changing either colony. */
export function scoutResultAtArrival(
    pack: ContentPack,
    target: Colony,
    scout: Pick<Scout, "senderColonyId" | "targetColonyId" | "arrivesAt">,
    { allied, senderScoutDetail, targetExtraGrants }: ScoutLandingInputs
): ScoutResult {
    const { senderColonyId, targetColonyId, arrivesAt } = scout;
    const { shield, antiScout } = grantsAt(pack, target, arrivesAt, targetExtraGrants);
    return allied(senderColonyId, targetColonyId, arrivesAt)
        ? { outcome: "blocked", reason: "allied" }
        : shield > 0
          ? { outcome: "blocked", reason: "shielded" }
          : {
                outcome: "scouted",
                intel: scoutIntel(pack, target, arrivesAt, senderScoutDetail, antiScout),
            };
}

/** Notifies the target identically for a successful or blocked arrival. */
export function recordScoutVisit(target: Colony, { id, senderColonyId, arrivesAt }: Scout): Colony {
    const reports = fileReport(target.reports, {
        id,
        type: "colony.scouted",
        at: arrivesAt,
        profileColonyIds: [senderColonyId],
        payload: { scoutId: id, senderColonyId },
    });
    return { ...target, reports };
}

/** Applies the matching result once to its sender at `arrivesAt`, independently of the target. */
export function recordScoutResult(
    pack: ContentPack,
    sender: Colony,
    { id, targetColonyId, arrivesAt }: Scout,
    result: ScoutResult
): Colony {
    const scouted = result.outcome === "scouted";
    const details = scouted ? result.intel : { reason: result.reason };
    const reports = fileReport(sender.reports, {
        id,
        type: scouted ? "scout.report" : "scout.blocked",
        at: arrivesAt,
        profileColonyIds: [targetColonyId],
        payload: { scoutId: id, targetColonyId, ...details },
    });
    const colony = { ...sender, reports };
    return scouted
        ? recordColonyFact(pack, colony, {
              kind: "colony.scouted",
              occurredAt: arrivesAt,
              attributes: {},
          })
        : colony;
}
