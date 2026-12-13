import type { ScoutResult } from "./scout-landing.js";
import type { Scout } from "./scout.js";

export type ScoutArrival = { scout: Scout; result: ScoutResult | null };
export type ScoutLanding = { scout: Scout; result: ScoutResult };

export type ScoutRepository = {
    insert(scout: Scout): Promise<void>;
    findById(id: string): Promise<Scout | null>;
    recall(scout: Scout): Promise<void>;
    /** Sent scouts still away, ordered by dispatch time then id. */
    outgoing(colonyId: string, now: Date): Promise<Array<Scout>>;
    /** Unrecalled arrivals in (after, upTo], ordered by arrival time then id. */
    arrivals(colonyId: string, after: Date, upTo: Date): Promise<Array<ScoutArrival>>;
    result(id: string): Promise<ScoutResult | null>;
    earliestUnsettled(): Promise<Date | null>;
    prune(before: Date): Promise<number>;
};
