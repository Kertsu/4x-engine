import type { CombatResult } from "@4x-engine/core";
import {
    boolean,
    index,
    integer,
    jsonb,
    pgTable,
    text,
    timestamp,
    uuid,
} from "drizzle-orm/pg-core";

export const accounts = pgTable("accounts", {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
});

export const colonies = pgTable("colonies", {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id")
        .notNull()
        .unique()
        .references(() => accounts.id),
    resources: jsonb("resources").$type<Record<string, number>>().notNull(),
    resourcesAt: timestamp("resources_at", { withTimezone: true, mode: "date" }).notNull(),
    buildings: jsonb("buildings").$type<Record<string, number>>().notNull(),
    buildBuildingId: text("build_building_id"),
    buildTargetLevel: integer("build_target_level"),
    buildStartedAt: timestamp("build_started_at", { withTimezone: true, mode: "date" }),
    buildEndsAt: timestamp("build_ends_at", { withTimezone: true, mode: "date" }),
    units: jsonb("units").$type<Record<string, number>>().notNull().default({}),
    trainUnitId: text("train_unit_id"),
    trainCount: integer("train_count"),
    trainStartedAt: timestamp("train_started_at", { withTimezone: true, mode: "date" }),
    trainEndsAt: timestamp("train_ends_at", { withTimezone: true, mode: "date" }),
    version: integer("version").notNull(),
});

/** Marches out now plus the last few returned ones; written as a set with their colony. */
export const marches = pgTable(
    "marches",
    {
        id: uuid("id").primaryKey(),
        colonyId: uuid("colony_id")
            .notNull()
            .references(() => colonies.id),
        encounterId: text("encounter_id").notNull(),
        level: integer("level").notNull(),
        army: jsonb("army").$type<Record<string, number>>().notNull(),
        startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }).notNull(),
        arrivesAt: timestamp("arrives_at", { withTimezone: true, mode: "date" }).notNull(),
        returnsAt: timestamp("returns_at", { withTimezone: true, mode: "date" }).notNull(),
        result: jsonb("result").$type<CombatResult>(),
        returned: boolean("returned").notNull(),
    },
    (t) => [index("marches_colony_id_idx").on(t.colonyId)]
);
