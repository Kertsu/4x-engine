import {
    profileIdentity,
    type Colony,
    type ContentPack,
    type ProfileIdentity,
    type ProfileMoment,
    type Repositories,
} from "@4x-engine/core";

const momentKey = (colonyId: string, at: Date) => `${colonyId}/${at.toISOString()}`;

/** A colony as a report shows it: its identity and its alliance's tag at the report's time. */
export type ReportProfile = ProfileIdentity & { allianceTag: string | null };

/** Resolves only newly filed reports, using their event times rather than the read time. */
export async function snapshotReportProfiles(
    pack: ContentPack,
    { colonies, alliances }: Pick<Repositories, "colonies" | "alliances">,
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

    const tags = new Map<string, string | null>();
    for (const { colonyId, at, tag } of await alliances.tagsAt([...moments.values()])) {
        tags.set(momentKey(colonyId, at), tag);
    }
    const snapshots = new Map<string, ReportProfile>();
    for (const { colonyId, at, current, previous } of await colonies.profilesAt([
        ...moments.values(),
    ])) {
        const key = momentKey(colonyId, at);
        snapshots.set(key, {
            ...(previous ?? profileIdentity(pack, current)),
            allianceTag: tags.get(key) ?? null,
        });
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
