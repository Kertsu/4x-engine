import type { TriggerSources } from "./notification-listeners.js";

const keyOf = (allianceId: string, baseId: string) => `alliance:${allianceId}:joined:${baseId}`;

/**
 * `alliance.joined`: due as soon as a member approves a base's request, for that base. One that
 * founds an alliance, joins an open one or accepts an invite does so itself, and gets none. The
 * end of its stint takes it back. It doesn't say who approved, as nothing in the game tells the
 * base. Reads nothing.
 */
export const allianceJoinedSources: TriggerSources = {
    "alliance.member-joined": ({ payload: { allianceId, baseId, joinedBy } }) =>
        joinedBy === "request"
            ? [
                  {
                      schedule: {
                          sourceKey: keyOf(allianceId, baseId),
                          baseId,
                          deliverAt: "now",
                          data: { allianceId },
                      },
                  },
              ]
            : [],
    "alliance.member-left": ({ payload: { allianceId, baseId } }) => [
        { cancel: keyOf(allianceId, baseId) },
    ],
    "alliance.disbanded": ({ payload: { allianceId, memberIds } }) =>
        memberIds.map((baseId) => ({ cancel: keyOf(allianceId, baseId) })),
};
