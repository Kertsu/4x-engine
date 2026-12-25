import {
    intakeLeftAt,
    intakeSourcesOf,
    type Alliance,
    type AllianceMember,
    type BaseRepository,
    type ContentPack,
    type NarrowedPack,
    type ProfileParts,
    type Repositories,
} from "@4x-engine/core";

import { toProfileView } from "../profile/profile-view.js";
import {
    toAllianceMemberView,
    toAllianceView,
    type AllianceMemberView,
    type AllianceView,
    type AllyView,
    type OwnAllianceView,
} from "./alliance-view.js";

/**
 * Reads an alliance as clients see it, with its members' profiles and power as they are now. Two
 * audiences see different rosters: only the members see how much each of them may still receive
 * today, so whoever reads one says which it is for.
 */
export class AllianceReader {
    private readonly intakeSources: NarrowedPack;

    constructor(private readonly pack: ContentPack) {
        this.intakeSources = intakeSourcesOf(pack);
    }

    /** For any signed-in player. */
    async forAnyone(
        { bases }: Pick<Repositories, "bases">,
        alliance: Alliance
    ): Promise<AllianceView> {
        const { profiles, power } = await bases.rosterByIds(baseIdsOf(alliance.members));
        const views = new Map(
            profiles.map((base) => [base.id, toProfileView(this.pack, base, alliance.tag)])
        );

        return toAllianceView(alliance, power, (member): AllianceMemberView => {
            return toAllianceMemberView(member, requireListed(views, member.baseId));
        });
    }

    /** For the alliance's members only, with what each may still receive on the day of `at`. */
    async forMembers(
        repositories: Pick<Repositories, "bases">,
        alliance: Alliance,
        at: Date
    ): Promise<OwnAllianceView> {
        const { views, power } = await this.allies(repositories, alliance, alliance.members, at);
        return toAllianceView(alliance, power, ({ baseId }) => requireListed(views, baseId));
    }

    /** One member as `forMembers` shows it, so for the alliance's members only too. */
    async memberForMembers(
        repositories: Pick<Repositories, "bases">,
        alliance: Alliance,
        baseId: string,
        at: Date
    ): Promise<AllyView | null> {
        const members = alliance.members.filter((member) => member.baseId === baseId);
        const { views } = await this.allies(repositories, alliance, members, at);
        return views.get(baseId) ?? null;
    }

    /** What the members see of `members`, in one query, and the sum of their power. */
    private async allies(
        { bases }: Pick<Repositories, "bases">,
        { tag }: Alliance,
        members: ReadonlyArray<AllianceMember>,
        at: Date
    ): Promise<{ views: Map<string, AllyView>; power: number }> {
        const { profiles, power } = await this.withIntakeLeft(bases, baseIdsOf(members), at);
        const byId = new Map(profiles.map((base) => [base.id, base]));
        const views = members.flatMap((member): Array<[string, AllyView]> => {
            const base = byId.get(member.baseId);
            if (!base) {
                return [];
            }
            const profile = toProfileView(this.pack, base, tag);
            const { intakeLeft } = base;
            return [[base.id, { ...toAllianceMemberView(member, profile), intakeLeft }]];
        });

        return { views: new Map(views), power };
    }

    private async withIntakeLeft(
        bases: BaseRepository,
        ids: Array<string>,
        at: Date
    ): Promise<{ profiles: Array<ProfileParts & Pick<AllyView, "intakeLeft">>; power: number }> {
        const { pack, parts } = this.intakeSources;
        const { profiles, power } = await bases.rosterWithIntake(ids, parts);
        return {
            profiles: profiles.map((base) => ({
                ...base,
                intakeLeft: intakeLeftAt(pack, base.grantState, base.intake, at),
            })),
            power,
        };
    }
}

const baseIdsOf = (members: ReadonlyArray<AllianceMember>) => members.map(({ baseId }) => baseId);

function requireListed<View>(views: ReadonlyMap<string, View>, baseId: string): View {
    const view = views.get(baseId);
    if (!view) {
        throw new Error(`Missing base ${baseId} for alliance roster`);
    }
    return view;
}
