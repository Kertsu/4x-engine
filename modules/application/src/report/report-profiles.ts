import {
    profileIdentity,
    type Base,
    type ContentPack,
    type ProfileIdentity,
    type ProfileMoment,
    type Repositories,
} from "@4x-engine/core";

const momentKey = (baseId: string, at: Date) => `${baseId}/${at.toISOString()}`;

/** A base as a report shows it: its identity and its alliance's tag at the report's time. */
export type ReportProfile = ProfileIdentity & { allianceTag: string | null };

/** Resolves only newly filed reports, using their event times rather than the read time. */
export async function snapshotReportProfiles(
    pack: ContentPack,
    { bases, alliances }: Pick<Repositories, "bases" | "alliances">,
    base: Base
): Promise<Base> {
    const moments = new Map<string, ProfileMoment>();
    for (const { at, profileBaseIds } of base.reports) {
        for (const baseId of profileBaseIds ?? []) {
            moments.set(momentKey(baseId, at), { baseId, at });
        }
    }
    if (moments.size === 0) {
        return base;
    }

    const tags = new Map<string, string | null>();
    for (const { baseId, at, tag } of await alliances.tagsAt([...moments.values()])) {
        tags.set(momentKey(baseId, at), tag);
    }
    const snapshots = new Map<string, ReportProfile>();
    for (const { baseId, at, current, previous } of await bases.profilesAt([...moments.values()])) {
        const key = momentKey(baseId, at);
        snapshots.set(key, {
            ...(previous ?? profileIdentity(pack, current)),
            allianceTag: tags.get(key) ?? null,
        });
    }

    return {
        ...base,
        reports: base.reports.map(({ profileBaseIds, ...report }) => {
            if (!profileBaseIds) {
                return report;
            }

            const profiles = Object.fromEntries(
                profileBaseIds.flatMap((baseId) => {
                    const identity = snapshots.get(momentKey(baseId, report.at));
                    return identity ? [[baseId, identity]] : [];
                })
            );
            return { ...report, payload: { ...report.payload, profiles } };
        }),
    };
}
