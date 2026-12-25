import type {
    Base,
    ContentPack,
    Involvement,
    Repositories,
    ScheduledArrival,
} from "@4x-engine/core";

import type { ActionRepositories } from "../action/player-actions.js";
import { attackArrivals } from "../march/attack-arrivals.js";
import { gatheringEndArrivals, nodeMarchArrivals } from "../march/node-arrivals.js";
import { spawnMarchArrivals } from "../march/spawn-arrivals.js";
import { baseLaunchArrivals, spawnLaunchArrivals } from "../rally/launch-arrivals.js";
import {
    rallyLandingArrivals,
    spawnRallyLandingArrivals,
} from "../rally/rally-landing-arrivals.js";
import { reinforcementArrivals } from "../reinforcement/reinforcement-arrivals.js";
import { scoutArrivals } from "../scout/scout-arrivals.js";
import { transferArrivals } from "../transfer/transfer-arrivals.js";

/** What a kind's handler gets to apply or end one arrival. */
export type ArrivalContext = {
    pack: ContentPack;
    /** As it is now, under its lock. */
    arrival: ScheduledArrival;
    /**
     * Every base it involves, locked and settled to `arrival.dueAt`, by id. In `apply`, the attack
     * with the arrival's id has landed on its target in that settle (see SettleInputs.landing).
     */
    bases: ReadonlyMap<string, Base>;
    /** Those of its unit of work, with the publisher of its domain events. */
    repositories: ActionRepositories;
};

/**
 * How one kind of arrival is processed. Its result is dated `arrival.dueAt`, however late it
 * runs. It changes the bases it gets and returns those it changed, writes its own rows (and other
 * arrivals) through the repositories, and may publish domain events; the bases it gets are saved
 * and the arrival removed in the same transaction. It locks no base itself, and no alliance: the
 * locks of every base it involves are taken before it runs.
 */
export type ArrivalKind = {
    /** The name its arrivals are saved with, such as "transfer". */
    kind: string;
    /**
     * The bases it involves besides those it lists, such as a node's holder or the allies stationed
     * at a host. Read before the locks to plan them, and again once they are held: if they changed,
     * the arrival starts again in a new transaction. Without it, only the bases it lists.
     */
    otherBaseIds?: (
        arrival: ScheduledArrival,
        repositories: Repositories
    ) => Promise<ReadonlyArray<string>>;
    /**
     * Where these bases are involved now through this kind, such as the node a base holds or the
     * base its troops are stationed at: an earlier arrival there comes first for them, as for one
     * of the bases. Asked of every kind, for any bases (see involvementOf). Without it, nowhere.
     */
    involvedAt?: (
        baseIds: ReadonlyArray<string>,
        repositories: Repositories
    ) => Promise<Partial<Involvement>>;
    /** Applies it at `arrival.dueAt`. Returns the bases it changed. */
    apply: (context: ArrivalContext) => Promise<ReadonlyArray<Base>>;
    /**
     * Ends it safely without applying it, for an arrival that keeps failing: marches walk home with
     * no losses, loot or intel, a transfer goes back to its sender in full, and the map point and
     * the target stay as they are, and players get a report that it was cancelled. Dated
     * `arrival.dueAt`, with its bases settled to then, as for `apply`. Called after MAX_TRIES
     * failures (see ArrivalService), or by an operator's hand. Returns the bases it changed. Keep it
     * simpler than `apply`: if it fails too, the arrival stays and holds its bases.
     */
    end: (context: ArrivalContext) => Promise<ReadonlyArray<Base>>;
};

/**
 * Every kind a server applies, the one place they are registered. A kind that isn't here is left
 * alone for a server that knows it (see ArrivalService).
 */
export const ARRIVAL_KINDS: ReadonlyArray<ArrivalKind> = [
    reinforcementArrivals,
    attackArrivals,
    transferArrivals,
    scoutArrivals,
    spawnMarchArrivals,
    nodeMarchArrivals,
    gatheringEndArrivals,
    spawnLaunchArrivals,
    baseLaunchArrivals,
    spawnRallyLandingArrivals,
    rallyLandingArrivals,
];
