import { z } from "zod";

/** Caps one request so count × cost and count × seconds stay sane. */
export const MAX_COUNT_PER_REQUEST = 10_000;

/** Longest account or alliance name. */
export const MAX_NAME_LENGTH = 64;

export const NameSchema = z.string().min(1).max(MAX_NAME_LENGTH);

export const IdSchema = z.string().min(1);

/** A building's instance: a whole number from 0, at most the largest safe integer. */
export const SlotSchema = z.int().nonnegative();

/** Counts are checked by core, so a bad count gets INVALID_COUNT like any other caller. */
export const ArmySchema = z.record(IdSchema, z.number());

/** Postgres has no year 0, and doesn't read a Date's text past the year 9999. */
function isStorable(time: Date): boolean {
    const year = time.getUTCFullYear();

    return year >= 1 && year <= 9999;
}

const UNSTORABLE_TIME = "a time lies in the years 1 to 9999, in UTC";

/** The time in a page's cursor, as the page before gave it: ISO, in UTC, and one Postgres takes. */
export const CursorTimeSchema = z.iso
    .datetime()
    .transform((time) => new Date(time))
    .refine(isStorable, UNSTORABLE_TIME);

/** A time an operator sends: ISO, with any offset, and one Postgres takes. */
export const TimeSchema = z.iso
    .datetime({ offset: true })
    .transform((time) => new Date(time))
    .refine(isStorable, UNSTORABLE_TIME);

/**
 * A world's id, in lower case as the database returns it, since the rules compare ids as text. A
 * UUID may come in either.
 */
export const WorldIdSchema = z.uuid().toLowerCase();

export const BaseParams = z.object({ baseId: z.uuid() });
