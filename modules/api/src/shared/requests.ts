import { z } from "zod";

/** Caps one request so count × cost and count × seconds stay sane. */
export const MAX_COUNT_PER_REQUEST = 10_000;

/** Longest account or alliance name. */
export const MAX_NAME_LENGTH = 64;

export const NameSchema = z.string().min(1).max(MAX_NAME_LENGTH);

export const IdSchema = z.string().min(1);

/** Counts are checked by core, so a bad count gets INVALID_COUNT like any other caller. */
export const ArmySchema = z.record(IdSchema, z.number());

export const ColonyParams = z.object({ colonyId: z.uuid() });
