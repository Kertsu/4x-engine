import type { Repositories } from "@4x-engine/core";

import type { SourceChange, TriggerSources } from "./notification-listeners.js";

const keyOf = (allianceId: string, approverId: string, requesterId: string) =>
    `alliance:${allianceId}:request:${approverId}:${requesterId}`;

/** Takes back the pushes that tell any of `approverIds` of a request of any of `requesterIds`. */
const takeBack = (
    allianceId: string,
    approverIds: ReadonlyArray<string>,
    requesterIds: ReadonlyArray<string>
): Array<SourceChange> =>
    approverIds.flatMap((approverId) =>
        requesterIds.map((requesterId) => ({
            cancel: keyOf(allianceId, approverId, requesterId),
        }))
    );

/**
 * One request ended: every member might still have a push of it. One who left meanwhile hasn't,
 * nor has anyone once the alliance is gone, since their pushes went with that.
 */
const requestEnded = async (
    { alliances }: Repositories,
    allianceId: string,
    requesterId: string
): Promise<Array<SourceChange>> => {
    const roster = await alliances.rosterOf(allianceId);
    return takeBack(allianceId, roster?.baseIds ?? [], [requesterId]);
};

/**
 * One member may approve no more: it might have a push of every request that waits. One that ends
 * at the same moment takes back its own.
 */
const approverGone = async (
    { alliances }: Repositories,
    allianceId: string,
    approverId: string
): Promise<Array<SourceChange>> => {
    const requests = await alliances.requestsTo(allianceId);
    return takeBack(
        allianceId,
        [approverId],
        requests.map(({ baseId }) => baseId)
    );
};

/**
 * `alliance.request`: due as soon as a base asks to join an alliance, for each member who may
 * approve it at that moment. It says what the alliance's list of requests does. Every end of the
 * request takes it back, and so does the end of the member's say in it. Who comes to have a say
 * later gets none.
 */
export const allianceRequestSources: TriggerSources = {
    "alliance.request-sent": ({ payload: { allianceId, baseId, approverIds } }) =>
        approverIds.map((approverId) => ({
            schedule: {
                sourceKey: keyOf(allianceId, approverId, baseId),
                baseId: approverId,
                deliverAt: "now",
                data: { allianceId, requesterBaseId: baseId },
            },
        })),
    "alliance.request-ended": ({ payload: { allianceId, baseId } }, repositories) =>
        requestEnded(repositories, allianceId, baseId),
    "alliance.member-joined": ({ payload: { baseId, droppedRequestTo } }, repositories) =>
        droppedRequestTo ? requestEnded(repositories, droppedRequestTo, baseId) : [],
    "alliance.requests-dropped": ({ payload: { allianceId, approverIds, requesterIds } }) =>
        takeBack(allianceId, approverIds, requesterIds),
    "alliance.disbanded": ({ payload: { allianceId, approverIds, requesterIds } }) =>
        takeBack(allianceId, approverIds, requesterIds),
    "alliance.approver-lost": ({ payload: { allianceId, baseId } }, repositories) =>
        approverGone(repositories, allianceId, baseId),
    "alliance.member-left": ({ payload: { allianceId, baseId } }, repositories) =>
        approverGone(repositories, allianceId, baseId),
};
