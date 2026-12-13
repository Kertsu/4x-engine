import {
    profileIdentity,
    type Colony,
    type ColonyRepository,
    type ContentPack,
    type ProfileIdentity,
    type ProfileMoment,
} from "@4x-engine/core";

const momentKey = (colonyId: string, at: Date) => `${colonyId}/${at.toISOString()}`;

/** Resolves only newly filed reports, using their event times rather than the read time. */
export async function snapshotReportProfiles(
    pack: ContentPack,
    colonies: ColonyRepository,
    colony: Colony
): Promise<Colony> {
    const moments = new Map<string, ProfileMoment>();
    for (const { at, profileColonyIds } of colony.reports) {
        for (const colonyId of profileColonyIds ?? []) {
            moments.set(momentKey(colonyId, at), { colonyId, at });
        }
    }
    if (moments.size === 0) {
        return colony;
    }

    const snapshots = new Map<string, ProfileIdentity>();
    for (const { colonyId, at, current, previous } of await colonies.profilesAt([
        ...moments.values(),
    ])) {
        snapshots.set(momentKey(colonyId, at), previous ?? profileIdentity(pack, current));
    }

    return {
        ...colony,
        reports: colony.reports.map(({ profileColonyIds, ...report }) => {
            if (!profileColonyIds) {
                return report;
            }

            const profiles = Object.fromEntries(
                profileColonyIds.flatMap((colonyId) => {
                    const identity = snapshots.get(momentKey(colonyId, report.at));
                    return identity ? [[colonyId, identity]] : [];
                })
            );
            return { ...report, payload: { ...report.payload, profiles } };
        }),
    };
}
