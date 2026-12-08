import { integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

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
