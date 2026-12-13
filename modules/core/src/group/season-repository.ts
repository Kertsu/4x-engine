import type { Season } from "./season.js";

/** League seasons. */
export type SeasonRepository = {
    insert(season: Season): Promise<void>;
    find(id: string): Promise<Season | null>;
    /** Like find, but locks the season until the unit of work ends, so it closes only once. */
    findForUpdate(id: string): Promise<Season | null>;
    /** Every season, newest first. */
    list(): Promise<Array<Season>>;
    /** Stores a closed season's `closedAt` and `nextTiers`; nothing else changes. */
    close(season: Season): Promise<void>;
};
