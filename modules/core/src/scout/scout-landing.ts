import type { Allied } from "../alliance/alliance.js";
import type { Base } from "../base/base.js";
import { grantsAt } from "../base/grants.js";
import { isShielded } from "../base/shield.js";
import type { ContentPack, GrantSource } from "../content/content-pack.js";
import { recordBaseFact } from "../fact/record-fact.js";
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
    target: Base,
    scout: Scout,
    inputs: ScoutLandingInputs
): { base: Base; result: ScoutResult } | null {
    if (scout.recalledAt) {
        return null;
    }

    return {
        base: recordScoutVisit(target, scout),
        result: scoutResultAtArrival(pack, target, scout, inputs),
    };
}

/** An unrecalled scout's result, without changing either base. */
export function scoutResultAtArrival(
    pack: ContentPack,
    target: Base,
    scout: Pick<Scout, "senderBaseId" | "targetBaseId" | "arrivesAt">,
    { allied, senderScoutDetail, targetExtraGrants }: ScoutLandingInputs
): ScoutResult {
    const { senderBaseId, targetBaseId, arrivesAt } = scout;
    if (allied(senderBaseId, targetBaseId, arrivesAt)) {
        return { outcome: "blocked", reason: "allied" };
    }
    if (isShielded(pack, target, arrivesAt, targetExtraGrants)) {
        return { outcome: "blocked", reason: "shielded" };
    }

    const { antiScout } = grantsAt(pack, target, arrivesAt, targetExtraGrants);
    return {
        outcome: "scouted",
        intel: scoutIntel(pack, target, arrivesAt, senderScoutDetail, antiScout),
    };
}

/** Notifies the target identically for a successful or blocked arrival. */
function recordScoutVisit(target: Base, { id, senderBaseId, arrivesAt }: Scout): Base {
    const reports = fileReport(target.reports, {
        id,
        type: "base.scouted",
        at: arrivesAt,
        profileBaseIds: [senderBaseId],
        payload: { scoutId: id, senderBaseId },
    });
    return { ...target, reports };
}

/** Files the result with its sender, settled to `arrivesAt`, and records the fact if it saw it. */
export function recordScoutResult(
    pack: ContentPack,
    sender: Base,
    { id, targetBaseId, arrivesAt }: Scout,
    result: ScoutResult
): Base {
    const scouted = result.outcome === "scouted";
    const details = scouted ? result.intel : { reason: result.reason };
    const reports = fileReport(sender.reports, {
        id,
        type: scouted ? "scout.report" : "scout.blocked",
        at: arrivesAt,
        profileBaseIds: [targetBaseId],
        payload: { scoutId: id, targetBaseId, ...details },
    });
    const base = { ...sender, reports };
    return scouted
        ? recordBaseFact(pack, base, {
              kind: "base.scouted",
              occurredAt: arrivesAt,
              attributes: {},
          })
        : base;
}

/**
 * Tells the sender that its scout walks home without having seen the target, because its landing
 * couldn't be processed (see ArrivalKind.end in application). The target hears nothing.
 */
export function reportScoutReturned(sender: Base, { id, targetBaseId, arrivesAt }: Scout): Base {
    const reports = fileReport(sender.reports, {
        id,
        type: "scout.returned",
        at: arrivesAt,
        profileBaseIds: [targetBaseId],
        payload: { scoutId: id, targetBaseId },
    });
    return { ...sender, reports };
}
