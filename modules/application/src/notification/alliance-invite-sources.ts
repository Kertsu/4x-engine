import type { TriggerSources } from "./notification-listeners.js";

const keyOf = (allianceId: string, baseId: string) => `alliance:${allianceId}:invite:${baseId}`;

/**
 * `alliance.invite`: due as soon as an alliance invites a base, for that base. It says what the
 * base's list of invites does. Every end of the invite takes it back: a decline, a revoke, a join
 * or a founding of the base, and a disband. One that expires tells nobody, so the push itself says
 * until when it counts, and isn't sent after that (see isNotificationExpired). Reads nothing.
 */
export const allianceInviteSources: TriggerSources = {
    "alliance.invite-sent": ({ payload: { allianceId, baseId, byBaseId, expiresAt } }) => [
        {
            schedule: {
                sourceKey: keyOf(allianceId, baseId),
                baseId,
                deliverAt: "now",
                data: { allianceId, byBaseId, expiresAt: expiresAt.toISOString() },
            },
        },
    ],
    "alliance.invite-ended": ({ payload: { allianceId, baseId } }) => [
        { cancel: keyOf(allianceId, baseId) },
    ],
    "alliance.member-joined": ({ payload: { baseId, droppedInvitesOf } }) =>
        droppedInvitesOf.map((allianceId) => ({ cancel: keyOf(allianceId, baseId) })),
    "alliance.disbanded": ({ payload: { allianceId, invitedBaseIds } }) =>
        invitedBaseIds.map((baseId) => ({ cancel: keyOf(allianceId, baseId) })),
};
