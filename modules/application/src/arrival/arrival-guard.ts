import {
    compareScheduledArrivals,
    endOf,
    latestDate,
    launchArrival,
    type ArrivalPlace,
    type Base,
    type BaseRepository,
    type ListedArrival,
    type Rally,
    type RallyRepository,
    type Repositories,
} from "@4x-engine/core";

import { involvementOf } from "./arrival-involvement.js";
import type { ArrivalKind } from "./arrival-kinds.js";

/**
 * Thrown inside a unit of work that would read or save a base past an arrival involving it that
 * is still on the list (decision 6 of the on-time arrivals): its state would miss what that
 * arrival does to it. The unit of work saves nothing. Whoever runs it processes the arrivals
 * first, in transactions of their own, and runs it again (see catchingUp); the worker waits for
 * `first`.
 */
export class CatchUpNeeded extends Error {
    constructor(
        readonly baseId: string,
        /** Where the base was to be read or saved. */
        readonly before: ArrivalPlace,
        /** The first arrival involving the base, which comes before that. */
        readonly first: ListedArrival
    ) {
        super(
            `base ${baseId} has arrival ${first.id}, due ${first.dueAt.toISOString()}, to process first`
        );
        this.name = "CatchUpNeeded";
    }
}

/**
 * Keeps one unit of work from reading or saving a base past an arrival involving it that is still
 * on the list (see involvementOf for who is involved), by checking each base it loads, and each it
 * saves, against the first such arrival. Throws CatchUpNeeded otherwise.
 *
 * One query per base: the first arrival involving it, whenever it is due, is noted, and a later
 * load or save of the base before that needs no other. A base locked by the unit of work keeps its
 * first arrival: whoever adds or applies one that involves it holds its lock, or adds it at a later
 * time than now (see docs/arrivals.md, "Clocks"). What was noted before the lock is asked again.
 *
 * Work that locks several bases may act at the latest moment that one of them is saved up to, when
 * a server whose clock is ahead saved it (see BaseCommandRunner). So from the locks on, a base is
 * loaded as of that moment if it is later, also one that is only read.
 *
 * A base loaded without its lock is checked before it is read, so an arrival applied meanwhile is
 * either found on the list or in what is read. Checked after, it could be in neither.
 *
 * The rallies a settle reads are checked too: one whose launch is due must have its roster saved,
 * also for a base that isn't in it and whose march reaches the same spawn later.
 */
export class ArrivalGuard {
    /** By base: the first arrival involving it when it was last asked, or null for none. */
    private readonly first = new Map<string, ArrivalPlace | ListedArrival | null>();
    /** The latest moment that a base locked by `lockByIds` is saved up to. */
    private lockedTo: Date | null = null;

    constructor(
        private readonly kinds: ReadonlyArray<ArrivalKind>,
        /** Those of the unit of work, not guarded: the guard's own reads. */
        private readonly unguarded: Repositories,
        /** Where a base the work loads stands at least: the end of now for a request, see endOf. */
        private readonly loadedAt: () => ArrivalPlace,
        /** Where a base the work saves stands: the end of the time it is settled to, as a rule. */
        private readonly savedAt: (base: Base) => ArrivalPlace = loadedAt
    ) {}

    /** Notes that nothing involving these bases comes before `place`, which is checked already. */
    knowFirst(baseIds: ReadonlyArray<string>, place: ArrivalPlace) {
        for (const baseId of baseIds) {
            this.first.set(baseId, place);
        }
    }

    /**
     * Returns when no arrival involving the base comes before `place`; throws CatchUpNeeded
     * otherwise. Asks the database when it doesn't know, or when what it knows says there is one.
     */
    async require(baseId: string, place: ArrivalPlace): Promise<void> {
        const known = this.first.get(baseId);
        if (
            known === null ||
            (known !== undefined && compareScheduledArrivals(known, place) >= 0)
        ) {
            return;
        }

        const { arrivals } = this.unguarded;
        const [first] = await arrivals.overdueInvolving(
            await involvementOf(this.kinds, [baseId], this.unguarded),
            null,
            1
        );
        this.first.set(baseId, first ?? null);
        if (first && compareScheduledArrivals(first, place) < 0) {
            throw new CatchUpNeeded(baseId, place, first);
        }
    }

    /** The rallies as `read` returns them, with the roster of each whose launch is due. */
    private async launched(
        read: () => ReturnType<RallyRepository["findByIds"]>
    ): ReturnType<RallyRepository["findByIds"]> {
        const place = this.loadPlace();
        const unlaunched = (rally: Rally) =>
            !rally.roster &&
            !rally.leader.recalledAt &&
            compareScheduledArrivals(launchArrival(rally), place) < 0;
        const rallies = await read();
        const due = rallies.filter(unlaunched);
        for (const { launchId, launchAt, leader } of due) {
            const launch = await this.unguarded.arrivals.findById(launchId);
            if (launch) {
                throw new CatchUpNeeded(leader.baseId, endOf(launchAt), launch);
            }
        }
        // Those that aren't on the list any more were launched since they were read.
        return due.length > 0 ? read() : rallies;
    }

    /** Where a base that is loaded now stands. */
    private loadPlace(): ArrivalPlace {
        const place = this.loadedAt();
        const locked = this.lockedTo && endOf(this.lockedTo);
        return locked && compareScheduledArrivals(locked, place) > 0 ? locked : place;
    }

    /**
     * `repositories` with every base it loads and saves checked (see require), and the rallies its
     * settles read. The rest are as they are: locking a base without loading it, or adding a
     * report, needs no check.
     */
    guard<Guarded extends Repositories>(repositories: Guarded): Guarded {
        const bases: BaseRepository = new Proxy(repositories.bases, {
            get: (target, key, receiver) => {
                switch (key) {
                    case "findById":
                        return async (id: string) => {
                            await this.require(id, this.loadPlace());
                            return target.findById(id);
                        };
                    case "findByIdForUpdate":
                        return async (id: string, includeEventWindows?: Array<string>) => {
                            const base = await target.findByIdForUpdate(id, includeEventWindows);
                            this.first.delete(id);
                            if (base) {
                                await this.require(id, this.loadPlace());
                            }
                            return base;
                        };
                    case "lockByIds":
                        return async (...[ids, wait]: Parameters<BaseRepository["lockByIds"]>) => {
                            const settledTo = await target.lockByIds(ids, wait);
                            for (const id of ids) {
                                this.first.delete(id);
                            }
                            for (const at of settledTo.values()) {
                                this.lockedTo = latestDate(at, this.lockedTo ?? at);
                            }
                            return settledTo;
                        };
                    case "update":
                        return async (...[base, options]: Parameters<BaseRepository["update"]>) => {
                            await this.require(base.id, this.savedAt(base));
                            return target.update(base, options);
                        };
                    default: {
                        const value: unknown = Reflect.get(target, key, receiver);
                        return typeof value === "function" ? value.bind(target) : value;
                    }
                }
            },
        });

        const rallies: RallyRepository = new Proxy(repositories.rallies, {
            get: (target, key, receiver) => {
                if (key === "findByIds") {
                    return (ids: Array<string>) => this.launched(() => target.findByIds(ids));
                }
                const value: unknown = Reflect.get(target, key, receiver);
                return typeof value === "function" ? value.bind(target) : value;
            },
        });

        return { ...repositories, bases, rallies };
    }
}
