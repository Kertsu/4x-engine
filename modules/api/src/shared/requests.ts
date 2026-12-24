import { z } from "zod";

/** Caps one request so count × cost and count × seconds stay sane. */
export const MAX_COUNT_PER_REQUEST = 10_000;

/** Longest account or alliance name. */
export const MAX_NAME_LENGTH = 64;

export const NameSchema = z.string().min(1).max(MAX_NAME_LENGTH);

/** An id of the content pack, as the pack writes it. */
export const IdSchema = z.string().min(1);

/**
 * The one way the api reads a UUID, in a path, a query, a body or a cursor. It may come in any
 * letter case and goes on in lower case, as the database returns it, since the rules compare ids as
 * text. Lint allows no other way (see .oxlintrc.json).
 */
export const UuidSchema = z.uuid().toLowerCase();

/** An id that is a UUID, read as one, or other text, such as a report's `vip-level:3`, as it is. */
export const UuidOrTextSchema = z.union([UuidSchema, IdSchema]);

/** The key of an action: a UUID of any version, since nothing is read from it. */
export const ActionKeySchema = z.guid("Idempotency-Key must be a UUID").toLowerCase();

/**
 * A one-off window's id, or a scheduled window's `<scheduleId>:<startsAt>`, whose time has capitals
 * of its own and stays as it is.
 */
export const EventIdSchema = z.union([
    UuidSchema,
    z
        .string()
        .regex(/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}:\S+$/i)
        .transform((id) => {
            const end = id.indexOf(":");
            return id.slice(0, end).toLowerCase() + id.slice(end);
        }),
]);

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

export const BaseParams = z.object({ baseId: UuidSchema });
