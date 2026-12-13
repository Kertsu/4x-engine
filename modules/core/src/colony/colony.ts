import type { BuildHelp } from "../alliance-build-help/alliance-build-help.js";
import type { Membership } from "../alliance/alliance.js";
import type { IncomingAttack } from "../attack/incoming-attack.js";
import type { Army } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import type { EventProgress } from "../event/event.js";
import type { GroupStint } from "../group/group.js";
import { placeColony } from "../map/placement.js";
import type { Tile } from "../map/tile.js";
import type { March } from "../march/march.js";
import {
    defaultColonyName,
    newColonyProfile,
    type ColonyProfile,
} from "../profile/colony-profile.js";
import type { QuestProgress } from "../quest/quest.js";
import type { Reinforcement } from "../reinforcement/reinforcement.js";
import type { Report } from "../report/report.js";
import type { ScoutResult } from "../scout/scout-landing.js";
import type { Amounts } from "../shared/amounts.js";
import type { SignInProgress } from "../sign-in/sign-in.js";

/** A job that runs from `startedAt` and finishes at `endsAt`. */
export type TimedJob = {
    startedAt: Date;
    endsAt: Date;
};

export type BuildJob = TimedJob & {
    buildingId: string;
    targetLevel: number;
    help?: BuildHelp;
};

/** Trains `count` units at once; they all arrive at endsAt. */
export type TrainingJob = TimedJob & {
    unitId: string;
    count: number;
};

export type ResearchJob = TimedJob & {
    researchId: string;
    targetLevel: number;
};

/** A perk item in use: its effect counts while startedAt ≤ now < endsAt. */
export type Perk = TimedJob & { itemId: string };

/**
 * One march slot's saved line-up. A slot with `defends` ticked puts its units, as far as they are
 * at home, in the garrison that fights an attack on the colony.
 */
export type Formation = { army: Army; defends: boolean };

/** Persisted colony snapshot. Resources are exact as of resourcesAt; everything later is derived. */
export type Colony = {
    id: string;
    accountId: string;
    profile: ColonyProfile;
    /** The colony's anchor (top-left) tile, fixed when it is founded. See placeColony. */
    position: Tile;
    /** The role (account class) the colony picked, or null until it picks one. */
    role: string | null;
    vipPoints: number;
    vipDailyClaimedAt: Date | null;
    signIn: SignInProgress | null;
    resources: Amounts;
    debt: Amounts;
    resourcesAt: Date;
    buildings: Record<string, number>;
    /** Running jobs, at most the `buildQueues` grant (more only if a grant was lost since). */
    buildQueue: Array<BuildJob>;
    units: Record<string, number>;
    /** Units wounded in combat, in the colony's hospital (see hospitalFor). */
    wounded: Record<string, number>;
    /** At most one heal job; its units still take hospital room until it ends. */
    healQueue: Array<TrainingJob>;
    trainingQueue: Array<TrainingJob>;
    /** Finished research levels by research id. */
    research: Record<string, number>;
    researchQueue: Array<ResearchJob>;
    /** Inventory: `{ itemId: count }`, never below 0. */
    items: Record<string, number>;
    /** Perks in use. Expired ones are ignored on read and dropped by the next settle. */
    perks: Array<Perk>;
    /** How many times the colony has bought each store offer: `{ offerId: count }`. */
    purchases: Record<string, number>;
    /** Saved line-ups by slot; slots past the end are empty and don't defend. */
    formations: Array<Formation>;
    /** Marches out now, plus the last few returned ones as battle reports. Oldest first. */
    marches: Array<March>;
    reinforcements: Array<Reinforcement>;
    /** The inbox, oldest first, at most KEPT_REPORTS. */
    reports: Array<Report>;
    /** Newly resolved intel to commit atomically with this colony's settlement checkpoint. */
    scoutResults?: ReadonlyMap<string, ScoutResult>;
    /** Attacks on this colony not yet landed when it was loaded, plus any a settle has landed. */
    incoming: Array<IncomingAttack>;
    /**
     * Progress in the event windows that can still change for this colony: those ending after
     * resourcesAt, and those whose unclaimed tiers are not delivered yet.
     */
    events: Array<EventProgress>;
    /** Count points and claimed steps for quests, by quest and period. */
    questProgress: Array<QuestProgress>;
    /** The colony's alliance stints, so a fact records the alliance it was in at that moment. */
    memberships: Array<Membership>;
    /** The colony's group stints, so a fact records the group it was in at that moment. */
    groups: Array<GroupStint>;
    version: number;
};

/**
 * A new colony for the account, with the pack's starting resources and building levels, placed
 * on a tile no colony in `occupied` holds (see placeColony).
 */
export function foundColony(
    pack: ContentPack,
    {
        id,
        accountId,
        name = defaultColonyName(id),
    }: { id: string; accountId: string; name?: string },
    now: Date,
    occupied: Array<Tile> = []
): Colony {
    return {
        id,
        accountId,
        profile: newColonyProfile(name),
        position: placeColony(pack, id, occupied),
        role: null,
        vipPoints: 0,
        vipDailyClaimedAt: null,
        signIn: null,
        resources: Object.fromEntries(
            pack.resources.map((resource) => [resource.id, resource.starting])
        ),
        debt: {},
        resourcesAt: now,
        buildings: Object.fromEntries(
            pack.buildings.map((building) => [building.id, building.startingLevel])
        ),
        buildQueue: [],
        units: {},
        wounded: {},
        healQueue: [],
        trainingQueue: [],
        research: {},
        researchQueue: [],
        items: {},
        perks: [],
        purchases: {},
        formations: [],
        marches: [],
        reinforcements: [],
        reports: [],
        incoming: [],
        events: [],
        questProgress: [],
        memberships: [],
        groups: [],
        version: 0,
    };
}

/** The colony's march with this id; the caller knows it exists. */
export function getMarch(colony: Colony, marchId: string): March {
    return colony.marches.find((march) => march.id === marchId)!;
}

/** The colony with `march` in place of its march with the same id. */
export function replaceMarch(colony: Colony, march: March): Colony {
    return {
        ...colony,
        marches: colony.marches.map((existing) => (existing.id === march.id ? march : existing)),
    };
}
