import type { Match } from "./match.js";

/** Matches between groups. */
export type MatchRepository = {
    insert(match: Match): Promise<void>;
    find(id: string): Promise<Match | null>;
    /** Every match, newest first. */
    list(): Promise<Array<Match>>;
};
