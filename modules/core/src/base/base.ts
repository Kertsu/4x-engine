import type { BuildHelp } from "../alliance-build-help/alliance-build-help.js";
import type { Membership } from "../alliance/alliance.js";
import type { IncomingAttack } from "../attack/incoming-attack.js";
import { slotCount, withSlotLevel } from "../building/building-slots.js";
import type { Army } from "../combat/combat.js";
import type { OwnedCommander } from "../commander/commander.js";
import type { ContentPack } from "../content/content-pack.js";
import type { DropCount } from "../drop/drop-count.js";
import type { EventProgress } from "../event/event.js";
import type { Fact } from "../fact/fact.js";
import type { PeriodCount } from "../game-time/period-count.js";
import { placeBase } from "../map/placement.js";
import type { Tile } from "../map/tile.js";
import type { March } from "../march/march.js";
import { defaultBaseName, newBaseProfile, type BaseProfile } from "../profile/base-profile.js";
import type { QuestProgress } from "../quest/quest.js";
import type { Reinforcement } from "../reinforcement/reinforcement.js";
import type { Report } from "../report/report.js";
import type { Amounts } from "../shared/amounts.js";
import type { SignInProgress } from "../sign-in/sign-in.js";

/** A job that runs from `startedAt` and finishes at `endsAt`. */
export type TimedJob = {
    startedAt: Date;
    endsAt: Date;
};

/**
 * A job in one of the base's queues. Its id is its own for good: the save and a speed-up know the
 * job by it, so a rule that changes a job keeps it.
 */
export type QueuedJob = TimedJob & { id: string };

export type BuildJob = QueuedJob & {
    buildingId: string;
    /** The instance being built or upgraded; 0 for a building without `slots`. */
    slot: number;
    targetLevel: number;
    help?: BuildHelp;
};

/** Trains `count` units at once; they all arrive at endsAt. */
export type TrainingJob = QueuedJob & {
    unitId: string;
    count: number;
};

export type ResearchJob = QueuedJob & {
    researchId: string;
    targetLevel: number;
};

/** A perk item in use: its effect counts while startedAt ≤ now < endsAt. */
export type Perk = TimedJob & { itemId: string };

/**
 * One march slot's saved line-up. A slot with `defends` ticked puts its units, as far as they are
 * at home, in the garrison that fights an attack on the base.
 */
export type Formation = { army: Army; defends: boolean };

/** Persisted base snapshot. Resources are exact as of resourcesAt; everything later is derived. */
export type Base = {
    id: string;
    accountId: string;
    /** Null for a base from before foundings were recorded. */
    foundedAt: Date | null;
    /**
     * When the base first acted against another one, which ends its beginner protection for good
     * (see endShields); null while it never has.
     */
    beginnerProtectionForfeitedAt: Date | null;
    /** The world the base belongs to, for good: its alliance, name and points are of that world. */
    homeWorldId: string;
    /**
     * The world whose map the base stands on: where its position is, and the spawns, nodes and
     * bases its troops can reach. Its home world until it visits another world's map in a war.
     */
    mapWorldId: string;
    profile: BaseProfile;
    /** The base's anchor (top-left) tile on its map, fixed when it is founded. See placeBase. */
    position: Tile;
    /** The role (account class) the base picked, or null until it picks one. */
    role: string | null;
    vipPoints: number;
    vipDailyClaimedAt: Date | null;
    signIn: SignInProgress | null;
    resources: Amounts;
    debt: Amounts;
    resourcesAt: Date;
    /**
     * The level of each instance of a building by building id, in slot order: 0 means not built.
     * A building the pack gained since the base was saved has no entry.
     */
    buildings: Record<string, Array<number>>;
    /** Running jobs, at most the `buildQueues` grant (more only if a grant was lost since). */
    buildQueue: Array<BuildJob>;
    units: Record<string, number>;
    /** Units wounded in combat, in the base's hospital (see hospitalFor). */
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
    /** The commanders it owns, each once, in the order it unlocked them. */
    commanders: Array<OwnedCommander>;
    /** How many times the base has bought each store offer, ever: `{ offerId: count }`. */
    purchases: Record<string, number>;
    /** Each offer's purchases in the game period it was last bought in (see offerPurchases). */
    periodPurchases: Record<string, PeriodCount>;
    /** Its rolls in a row without a guaranteed entry, per drop table and roller; none at 0. */
    dropCounts: Array<DropCount>;
    /** Saved line-ups by slot; slots past the end are empty and don't defend. */
    formations: Array<Formation>;
    /** Marches out now, plus the last few returned ones as battle reports. Oldest first. */
    marches: Array<March>;
    reinforcements: Array<Reinforcement>;
    /**
     * Reports filed since the base was loaded, in filing order; the save adds them to the inbox.
     * Always loaded empty: only ReportRepository reads the inbox, so no rule may look here for
     * whether something happened before.
     */
    reports: Array<Report>;
    /**
     * Facts recorded since the base was loaded, in recording order; the save writes them to
     * analytics. Always loaded empty, like `reports`: a settle that isn't saved loses them, and the
     * settle that is saved records them again.
     */
    analytics: Array<Fact>;
    /** Attacks on this base not yet landed when it was loaded, plus any a settle has landed. */
    incoming: Array<IncomingAttack>;
    /**
     * Progress in the event windows that can still change for this base: those ending after
     * resourcesAt, and those whose unclaimed tiers are not delivered yet.
     */
    events: Array<EventProgress>;
    /** Count points and claimed steps for quests, by quest and period. */
    questProgress: Array<QuestProgress>;
    /**
     * The base's power as its last save stored it, which other players see; 0 before the first.
     * A rule that needs what it is now asks powerOf.
     */
    power: number;
    /** The `resourcesAt` that `power` was worked out for; null while none was. */
    powerAsOf: Date | null;
    /** The base's alliance stints, so a fact records the alliance it was in at that moment. */
    memberships: Array<Membership>;
    version: number;
};

/**
 * A new base for the account in its home world, on that world's map, with the pack's starting
 * resources and building levels, at `position` when given, else on a tile no base in `occupied`
 * holds (see placeBase): pass the positions of the bases on that map only.
 */
export function foundBase(
    pack: ContentPack,
    {
        id,
        accountId,
        homeWorldId,
        name = defaultBaseName(pack.profile, id),
        position,
    }: { id: string; accountId: string; homeWorldId: string; name?: string; position?: Tile },
    now: Date,
    occupied: Array<Tile> = []
): Base {
    return {
        id,
        accountId,
        foundedAt: now,
        beginnerProtectionForfeitedAt: null,
        homeWorldId,
        mapWorldId: homeWorldId,
        profile: newBaseProfile(name),
        position: position ?? placeBase(pack, id, occupied),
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
            pack.buildings.map((building) => [
                building.id,
                withSlotLevel(
                    Array.from({ length: slotCount(building) }, () => 0),
                    0,
                    building.startingLevel
                ),
            ])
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
        commanders: [],
        purchases: {},
        periodPurchases: {},
        dropCounts: [],
        formations: [],
        marches: [],
        reinforcements: [],
        reports: [],
        analytics: [],
        incoming: [],
        events: [],
        questProgress: [],
        power: 0,
        powerAsOf: null,
        memberships: [],
        version: 0,
    };
}

/** The base's march with this id; the caller knows it exists. */
export function getMarch(base: Base, marchId: string): March {
    return base.marches.find((march) => march.id === marchId)!;
}

/** The base's march with this id, or in the rally with this id, while it has no result. */
export function unresolvedMarch(base: Pick<Base, "marches">, id: string): March | undefined {
    return base.marches.find(
        (march) => (march.id === id || march.rally?.id === id) && !march.result
    );
}

/** The base with `march` in place of its march with the same id. */
export function replaceMarch(base: Base, march: March): Base {
    return {
        ...base,
        marches: base.marches.map((existing) => (existing.id === march.id ? march : existing)),
    };
}
