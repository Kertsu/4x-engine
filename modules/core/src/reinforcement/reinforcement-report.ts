import type { Base } from "../base/base.js";
import { fileReport } from "../report/report.js";
import { reinforcementSurvivors, type RecalledReinforcement } from "./reinforcement.js";

/**
 * Tells one of its two bases that a deployment walks home instead of being stationed, because its
 * arrival couldn't be processed (see ArrivalKind.end in application). Dated when it turned back.
 */
export function reportReinforcementReturned(base: Base, row: RecalledReinforcement): Base {
    const { id, senderBaseId, hostBaseId, recall } = row;
    const reports = fileReport(base.reports, {
        id,
        type: "reinforcement.returned",
        at: recall.at,
        profileBaseIds: [senderBaseId, hostBaseId],
        payload: {
            reinforcementId: id,
            senderBaseId,
            hostBaseId,
            units: reinforcementSurvivors(row),
        },
    });
    return { ...base, reports };
}
