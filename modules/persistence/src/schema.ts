import {
    type AdminAuditEntry,
    type AllianceRewardClaims,
    type AnalyticsAttributes,
    type AttackResult,
    type Amounts,
    type Base,
    type BuildHelp,
    type ChatAuthor,
    type CombatModifier,
    type DevicePlatform,
    type DropCount,
    type GatherSnapshot,
    type ProfileUnlocks,
    type Reward,
    type EventContribution,
    type EventDefinition,
    type EventClaim,
    type EventScope,
    type FailureGroup,
    type JoinPolicy,
    type MarchResult,
    type NodeHolder,
    type NotificationData,
    type PackShape,
    type PackVersion,
    type PrizeDetails,
    type PrizeKind,
    type QuestContribution,
    type QuestProgress,
    type RallyDeployment,
    type RallyTarget,
    type Receipt,
    type ReinforcementDefence,
    type ScheduleSlot,
    type SessionRevokeReason,
    type TierScope,
} from "@4x-engine/core";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import {
    bigint,
    bigserial,
    boolean,
    check,
    doublePrecision,
    numeric,
    foreignKey,
    index,
    integer,
    json,
    unique,
    uniqueIndex,
    jsonb,
    pgTable,
    primaryKey,
    smallint,
    text,
    timestamp,
    uuid,
} from "drizzle-orm/pg-core";

export const accounts = pgTable(
    "accounts",
    {
        id: uuid("id").primaryKey(),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        refundCount: integer("refund_count").notNull().default(0),
        /**
         * The deletion its player or an operator asked for (see AccountDeletion): all three are
         * set together, `deletion_actor` only for an operator's, or none.
         */
        deletionRequestedAt: timestamp("deletion_requested_at", {
            withTimezone: true,
            mode: "date",
        }),
        deletesAt: timestamp("deletes_at", { withTimezone: true, mode: "date" }),
        deletionActor: text("deletion_actor"),
        /** When the deletion was carried out. The row stays, for receipts and bases. */
        deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    },
    (table) => [
        // Only the few refunded accounts, for operators who look for serial refunders.
        index("accounts_refund_count_idx")
            .on(table.refundCount, table.id)
            .where(sql`${table.refundCount} > 0`),
        // Only the deletions that wait, in the order maintenance carries them out.
        index("accounts_deletes_at_idx")
            .on(table.deletesAt, table.id)
            .where(sql`${table.deletesAt} is not null and ${table.deletedAt} is null`),
        check(
            "accounts_deletion_together",
            sql`(${table.deletionRequestedAt} is null) = (${table.deletesAt} is null)
                and (${table.deletionActor} is null or ${table.deletesAt} is not null)`
        ),
        check(
            "accounts_deleted_when_asked",
            sql`${table.deletedAt} is null or ${table.deletesAt} is not null`
        ),
    ]
);

/**
 * Every ban an operator gave an account, kept as its history (see
 * docs/content-pack/accounts.md#bans). The account is banned while one is active: not lifted,
 * and `until` is null or still ahead. Nothing ends one but the time passing or an operator.
 */
export const accountBans = pgTable(
    "account_bans",
    {
        id: uuid("id").primaryKey(),
        accountId: uuid("account_id")
            .notNull()
            .references(() => accounts.id, { onDelete: "cascade" }),
        from: timestamp("from", { withTimezone: true, mode: "date" }).notNull(),
        until: timestamp("until", { withTimezone: true, mode: "date" }),
        reasonCode: text("reason_code").notNull(),
        /** For operators only: never sent to the player. */
        note: text("note"),
        /** The operator's name, from `X-Admin-Actor`. */
        actor: text("actor").notNull(),
        liftedAt: timestamp("lifted_at", { withTimezone: true, mode: "date" }),
    },
    (table) => [
        index("account_bans_account_id_idx").on(table.accountId),
        check(
            "account_bans_until_after_from",
            sql`${table.until} is null or ${table.until} > ${table.from}`
        ),
    ]
);

/**
 * Every change an operator made, one row each, written in the transaction of the change (see
 * docs/getting-started.md#admin-audit-log). Rows are only ever added, and nothing prunes them.
 *
 * No foreign keys: a row outlives what it is about, such as a deleted event window.
 */
export const adminAudit = pgTable(
    "admin_audit",
    {
        id: uuid("id").primaryKey(),
        at: timestamp("at", { withTimezone: true, mode: "date" }).notNull(),
        /** The operator's name, from `X-Admin-Actor`. */
        actor: text("actor").notNull(),
        action: text("action").$type<AdminAuditEntry["action"]>().notNull(),
        targetType: text("target_type").$type<AdminAuditEntry["targetType"]>().notNull(),
        targetId: text("target_id").notNull(),
        details: jsonb("details").$type<AdminAuditEntry["details"]>().notNull(),
    },
    (t) => [
        // Each in the order of the log, so a page reads only its own rows.
        index("admin_audit_target_idx").on(t.targetType, t.targetId, t.at, t.id),
        index("admin_audit_at_idx").on(t.at, t.id),
    ]
);

/**
 * The signed-in devices of each account (see docs/content-pack/accounts.md). Only a hash of the
 * current refresh token is kept, so no row holds a token that works.
 */
export const sessions = pgTable(
    "sessions",
    {
        id: uuid("id").primaryKey(),
        accountId: uuid("account_id")
            .notNull()
            .references(() => accounts.id, { onDelete: "cascade" }),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        lastRefreshedAt: timestamp("last_refreshed_at", {
            withTimezone: true,
            mode: "date",
        }).notNull(),
        /** SHA-256 of the secret of the current refresh token, in hex. */
        refreshTokenHash: text("refresh_token_hash").notNull(),
        /**
         * The refresh token whose use issued the current one, and when it was first used: it may
         * be sent again for a while (REFRESH_RETRY_SECONDS). Null until the first refresh.
         */
        retryTokenHash: text("retry_token_hash"),
        retryTokenUsedAt: timestamp("retry_token_used_at", { withTimezone: true, mode: "date" }),
        revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
        revokeReason: text("revoke_reason").$type<SessionRevokeReason>(),
        deviceLabel: text("device_label"),
    },
    (table) => [
        index("sessions_account_id_idx").on(table.accountId),
        index("sessions_last_refreshed_at_idx").on(table.lastRefreshedAt),
        check(
            "sessions_revoked_with_reason",
            sql`(${table.revokedAt} is null) = (${table.revokeReason} is null)`
        ),
        check(
            "sessions_retry_token_with_time",
            sql`(${table.retryTokenHash} is null) = (${table.retryTokenUsedAt} is null)`
        ),
    ]
);

/**
 * The ways each account signs in (see docs/content-pack/accounts.md#signing-in). A provider's
 * subject belongs to one account, and an account has one identity of each provider. `subject` is
 * never a credential: for a guest it is the SHA-256 of the device secret. No email is kept.
 */
export const accountIdentities = pgTable(
    "account_identities",
    {
        provider: text("provider").notNull(),
        subject: text("subject").notNull(),
        accountId: uuid("account_id")
            .notNull()
            .references(() => accounts.id, { onDelete: "cascade" }),
        linkedAt: timestamp("linked_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.provider, table.subject] }),
        unique("account_identities_account_provider_key").on(table.accountId, table.provider),
    ]
);

/**
 * The refresh tokens a session has replaced, so that one sent again is told apart from a token
 * that was never issued. Each is kept until it would have expired by itself.
 */
export const spentRefreshTokens = pgTable(
    "spent_refresh_tokens",
    {
        sessionId: uuid("session_id")
            .notNull()
            .references(() => sessions.id, { onDelete: "cascade" }),
        /** SHA-256 of its secret, in hex. */
        tokenHash: text("token_hash").notNull(),
        /** When it was issued: it would have expired a refresh token lifetime later. */
        issuedAt: timestamp("issued_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.sessionId, table.tokenHash] }),
        index("spent_refresh_tokens_issued_at_idx").on(table.issuedAt),
    ]
);

/**
 * Single-use tickets into the live socket, for browsers (see docs/live-updates.md). Only a hash of
 * each is kept. Redeeming one deletes it, and maintenance deletes those that expired unused.
 */
export const liveTickets = pgTable(
    "live_tickets",
    {
        /** SHA-256 of the ticket, in hex. */
        hash: text("hash").primaryKey(),
        accountId: uuid("account_id").notNull(),
        sessionId: uuid("session_id")
            .notNull()
            .references(() => sessions.id, { onDelete: "cascade" }),
        expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
        /** When the access token it was issued for expires. */
        accessExpiresAt: timestamp("access_expires_at", {
            withTimezone: true,
            mode: "date",
        }).notNull(),
    },
    (table) => [index("live_tickets_expires_at_idx").on(table.expiresAt)]
);

/**
 * The actions players asked for in the last day, so that one sent twice runs once. Each row is
 * saved in the transaction that makes the change. `result` is what a repeat answers: `json`, not
 * `jsonb`, because it is only ever given back, as it was. It is null when there is nothing to keep,
 * as for a base, which a repeat reads again.
 *
 * `account_id` has no foreign key: the key is saved before anything looks at the account.
 */
export const actionKeys = pgTable(
    "action_keys",
    {
        accountId: uuid("account_id").notNull(),
        key: uuid("key").notNull(),
        requestHash: text("request_hash").notNull(),
        result: json("result").$type<unknown>(),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (t) => [
        primaryKey({ columns: [t.accountId, t.key] }),
        index("action_keys_created_at_idx").on(t.createdAt),
    ]
);

/**
 * The devices that get each account's pushes (see docs/content-pack/notifications.md), each while
 * the session that registered it lasts. `token` is a secret that only the adapter gets; the unique
 * key is on its SHA-256, so an error about the key never shows it, and a long token fits the index.
 */
export const notificationDevices = pgTable(
    "notification_devices",
    {
        accountId: uuid("account_id")
            .notNull()
            .references(() => accounts.id, { onDelete: "cascade" }),
        deviceId: text("device_id").notNull(),
        sessionId: uuid("session_id")
            .notNull()
            .references(() => sessions.id, { onDelete: "cascade" }),
        platform: text("platform").$type<DevicePlatform>().notNull(),
        token: text("token").notNull(),
        /** SHA-256 of the token, in hex: one device per token, of any account. */
        tokenHash: text("token_hash").notNull(),
        registeredAt: timestamp("registered_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (t) => [
        primaryKey({ columns: [t.accountId, t.deviceId] }),
        unique("notification_devices_token_hash_key").on(t.tokenHash),
        index("notification_devices_session_id_idx").on(t.sessionId),
    ]
);

/**
 * Game worlds. A new database gets World 1 when the first server boots (see openFirstWorld), and
 * an operator opens the next ones. None is ever deleted.
 */
export const WORLD_NUMBER_KEY = "worlds_number_key";

export const worlds = pgTable(
    "worlds",
    {
        id: uuid("id").primaryKey(),
        /** 1 for the first world, then one more for each next one; two can't take the same. */
        number: integer("number").notNull(),
        name: text("name").notNull(),
        openedAt: timestamp("opened_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (t) => [unique(WORLD_NUMBER_KEY).on(t.number)]
);

export const BASE_NAME_INDEX = "bases_profile_name_key";

/** A base's name as `BASE_NAME_INDEX` compares it: trimmed, then lowercased. */
export function baseNameKey(name: SQLWrapper): SQL {
    return sql`lower(trim(${name}) collate pg_c_utf8)`;
}

/** One base per account in each world. */
export const BASE_ACCOUNT_WORLD_KEY = "bases_account_world_key";

export const bases = pgTable(
    "bases",
    {
        id: uuid("id").primaryKey(),
        accountId: uuid("account_id")
            .notNull()
            .references(() => accounts.id),
        name: text("name").notNull(),
        avatar: text("avatar"),
        frame: text("frame"),
        motto: text("motto"),
        unlocks: jsonb("unlocks")
            .$type<ProfileUnlocks>()
            .notNull()
            .default({ avatars: [], frames: [] }),
        renamedAt: timestamp("renamed_at", { withTimezone: true, mode: "date" }),
        /** The base's world for good; names are unique per world. */
        homeWorldId: uuid("home_world_id")
            .notNull()
            .references(() => worlds.id),
        /** The world whose map the base stands on; its tile is unique on that map. */
        mapWorldId: uuid("map_world_id")
            .notNull()
            .references(() => worlds.id),
        resources: jsonb("resources").$type<Record<string, number>>().notNull(),
        debt: jsonb("debt").$type<Record<string, number>>().notNull().default({}),
        resourcesAt: timestamp("resources_at", { withTimezone: true, mode: "date" }).notNull(),
        buildings: jsonb("buildings").$type<Base["buildings"]>().notNull(),
        units: jsonb("units").$type<Record<string, number>>().notNull().default({}),
        wounded: jsonb("wounded").$type<Record<string, number>>().notNull().default({}),
        research: jsonb("research").$type<Record<string, number>>().notNull().default({}),
        items: jsonb("items").$type<Record<string, number>>().notNull().default({}),
        purchases: jsonb("purchases").$type<Record<string, number>>().notNull().default({}),
        /** Purchases per offer in its game period; times are ISO strings, as in perks. */
        periodPurchases: jsonb("period_purchases")
            .$type<Record<string, { since: string; count: number; lastAt: string }>>()
            .notNull()
            .default({}),
        /**
         * Rolls in a row without a guaranteed entry, per drop table and roller, as in
         * `Base.dropCounts`. Only counts above 0 are kept, so a base that never missed has `[]`.
         */
        dropCounts: jsonb("drop_counts").$type<Array<DropCount>>().notNull().default([]),
        /** Perks in use; times are ISO strings, as jsonb has no dates. */
        perks: jsonb("perks")
            .$type<Array<{ itemId: string; startedAt: string; endsAt: string }>>()
            .notNull()
            .default([]),
        role: text("role"),
        vipPoints: doublePrecision("vip_points").notNull().default(0),
        vipDailyClaimedAt: timestamp("vip_daily_claimed_at", { withTimezone: true, mode: "date" }),
        signInStreak: integer("sign_in_streak").notNull().default(0),
        signInClaimedAt: timestamp("sign_in_claimed_at", { withTimezone: true, mode: "date" }),
        formations: jsonb("formations")
            .$type<Array<{ army: Record<string, number>; defends: boolean }>>()
            .notNull()
            .default([]),
        x: integer("x").notNull(),
        y: integer("y").notNull(),
        version: integer("version").notNull(),
        /** Null for a base from before this column, which never has beginner protection. */
        foundedAt: timestamp("founded_at", { withTimezone: true, mode: "date" }),
        beginnerProtectionForfeitedAt: timestamp("beginner_protection_forfeited_at", {
            withTimezone: true,
            mode: "date",
        }),
        /**
         * The base's power as its last save worked it out (see `withPower`). Not a double: sums of
         * the powers of many bases are exact, whatever order they are added in.
         */
        power: numeric("power", { mode: "number" }).notNull().default(0),
        /** The `resources_at` of that save; null for a base not saved since the column exists. */
        powerAsOf: timestamp("power_as_of", { withTimezone: true, mode: "date" }),
        /**
         * The start of the game day that `transfer_intake` counts for; null while nothing was ever
         * sent to the base. A dispatch writes both, and no save of the base does: a server of the
         * version before leaves them as they are too.
         */
        transferIntakeDay: timestamp("transfer_intake_day", { withTimezone: true, mode: "date" }),
        /** What was sent to the base that day, after tax, all resources together. */
        transferIntake: numeric("transfer_intake", { mode: "number" }).notNull().default(0),
    },
    // One base per tile of a map; two bases founded at once on the same tile: one fails, retries.
    (t) => [
        unique("bases_position_key").on(t.mapWorldId, t.x, t.y),
        unique(BASE_ACCOUNT_WORLD_KEY).on(t.accountId, t.homeWorldId),
        uniqueIndex(BASE_NAME_INDEX).on(t.homeWorldId, baseNameKey(t.name)),
        // For the leaderboards of power (see docs/content-pack/power.md#what-a-page-costs). Not
        // `power_as_of`, though the order goes by it: every save changes that, so with it in an
        // index no save could keep its row where the other indexes point (a HOT update). `id`
        // never changes, and lets the sums of the alliances read the index alone. Nulls first, as in
        // a plain `power desc`: Postgres doesn't use the index for it otherwise, though power has
        // none.
        index("bases_home_world_power_idx").on(t.homeWorldId, t.power.desc().nullsFirst(), t.id),
    ]
);

/** Where a push is: waiting or sending, or ended one of three ways. */
export type NotificationStatus = "pending" | "sending" | "sent" | "skipped" | "failed";

/**
 * The notification outbox (see docs/content-pack/notifications.md): one row per source key, the
 * newest push asked for it, written in the transaction of the change that asks for it.
 *
 * No foreign keys: a listener's write must never lock or wait for a base or an account row.
 * `due_at` is when a dispatcher may claim it: its time, a retry's time, or when a claim's lease
 * ends. `claim_id` names the claim that is sending it; an outcome with another one is old.
 */
export const notificationIntents = pgTable(
    "notification_intents",
    {
        id: uuid("id").primaryKey(),
        sourceKey: text("source_key").notNull(),
        trigger: text("trigger").notNull(),
        accountId: uuid("account_id").notNull(),
        baseId: uuid("base_id").notNull(),
        worldId: uuid("world_id").notNull(),
        data: jsonb("data").$type<NotificationData>().notNull(),
        status: text("status").$type<NotificationStatus>().notNull(),
        dueAt: timestamp("due_at", { withTimezone: true, mode: "date" }).notNull(),
        attempts: integer("attempts").notNull().default(0),
        /** Whose send this waits for; on a pending push, whose claim postponed it. */
        claimId: uuid("claim_id"),
        /**
         * The last time a push of this key was sent, kept when the key is asked for again. One that
         * was being sent when its key changed counts as sent then.
         */
        lastSentAt: timestamp("last_sent_at", { withTimezone: true, mode: "date" }),
        /** The claim of that push, whose outcome still says whether it was sent. */
        overtakenClaimId: uuid("overtaken_claim_id"),
        finishedAt: timestamp("finished_at", { withTimezone: true, mode: "date" }),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (t) => [
        unique("notification_intents_source_key_key").on(t.sourceKey),
        index("notification_intents_due_at_idx")
            .on(t.dueAt)
            .where(sql`${t.status} in ('pending', 'sending')`),
        index("notification_intents_finished_at_idx")
            .on(t.finishedAt)
            .where(sql`${t.finishedAt} is not null`),
        check(
            "notification_intents_status_check",
            sql`${t.status} in ('pending', 'sending', 'sent', 'skipped', 'failed')`
        ),
        check(
            "notification_intents_finished_check",
            sql`(${t.finishedAt} is null) = (${t.status} in ('pending', 'sending'))`
        ),
    ]
);

/** The triggers a player turned off for a base; a base without a row gets all the pack enables. */
export const notificationSettings = pgTable("notification_settings", {
    baseId: uuid("base_id")
        .primaryKey()
        .references(() => bases.id, { onDelete: "cascade" }),
    disabled: jsonb("disabled").$type<Array<string>>().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
});

export const baseProfileHistory = pgTable(
    "base_profile_history",
    {
        baseId: uuid("base_id")
            .notNull()
            .references(() => bases.id),
        replacedAt: timestamp("replaced_at", { withTimezone: true, mode: "date" }).notNull(),
        name: text("name").notNull(),
        avatar: text("avatar").notNull(),
    },
    (table) => [primaryKey({ columns: [table.baseId, table.replacedAt] })]
);

export const receipts = pgTable(
    "receipts",
    {
        provider: text("provider").notNull(),
        transactionId: text("transaction_id").notNull(),
        status: text("status").$type<Receipt["status"]>().notNull(),
        /** Whether the store charged the player or it was a test purchase. */
        environment: text("environment")
            .$type<Receipt["environment"]>()
            .notNull()
            .default("production"),
        productId: text("product_id").notNull(),
        accountId: uuid("account_id")
            .notNull()
            .references(() => accounts.id),
        baseId: uuid("base_id")
            .notNull()
            .references(() => bases.id),
        grantedAt: timestamp("granted_at", { withTimezone: true, mode: "date" }).notNull(),
        /** The moment the grant counts for toward the product's limit. */
        countedAt: timestamp("counted_at", { withTimezone: true, mode: "date" }).notNull(),
        /** No reservation matched the grant: for abuse review. */
        unreserved: boolean("unreserved").notNull().default(false),
        amounts: jsonb("amounts").$type<Receipt["amounts"]>().notNull(),
        debtPaid: jsonb("debt_paid").$type<Receipt["debtPaid"]>().notNull().default({}),
        voidedAt: timestamp("voided_at", { withTimezone: true, mode: "date" }),
        unrecoveredItems: jsonb("unrecovered_items")
            .$type<Receipt["unrecoveredItems"]>()
            .notNull()
            .default({}),
        /** When the store told of the last refund applied and of the last reversal: see `Receipt`. */
        refundToldAt: timestamp("refund_told_at", { withTimezone: true, mode: "date" }),
        reversedAt: timestamp("reversed_at", { withTimezone: true, mode: "date" }),
        items: jsonb("items").$type<Receipt["items"]>().notNull(),
        eventPoints: jsonb("event_points").$type<Array<EventContribution>>().notNull(),
        questProgress: jsonb("quest_progress")
            .$type<Array<Omit<QuestContribution, "periodStart"> & { periodStart: string }>>()
            .notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.provider, table.transactionId] }),
        // Counts a product's grants of a period, and finds its last, without reading the others.
        index("receipts_base_product_status_counted_idx").on(
            table.baseId,
            table.productId,
            table.status,
            table.countedAt
        ),
    ]
);

/**
 * A base's hold on a slot of a product, one per base, product and period of the product's limit,
 * told apart by when it was first made. Deleted when a receipt uses it, or by maintenance once no
 * receipt can match it.
 */
export const productReservations = pgTable(
    "product_reservations",
    {
        baseId: uuid("base_id")
            .notNull()
            .references(() => bases.id),
        productId: text("product_id").notNull(),
        firstReservedAt: timestamp("first_reserved_at", {
            withTimezone: true,
            mode: "date",
        }).notNull(),
        reservedAt: timestamp("reserved_at", { withTimezone: true, mode: "date" }).notNull(),
        expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.baseId, table.productId, table.firstReservedAt] }),
        index("product_reservations_reserved_at_idx").on(table.reservedAt),
    ]
);

export const unmatchedReceiptVoids = pgTable(
    "unmatched_receipt_voids",
    {
        provider: text("provider").notNull(),
        transactionId: text("transaction_id").notNull(),
        voidedAt: timestamp("voided_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (table) => [primaryKey({ columns: [table.provider, table.transactionId] })]
);

/**
 * How far each store's refunds were read, and how many of its answers were used, which also changes
 * when the first stays; its test environment has a row of its own.
 */
export const receiptVoidCursors = pgTable("receipt_void_cursors", {
    provider: text("provider").primaryKey(),
    through: timestamp("through", { withTimezone: true, mode: "date" }).notNull(),
    answers: integer("answers").notNull().default(0),
    /** Where the last answer used ended, and what it left for later: see `VoidCursor`. */
    readThrough: timestamp("read_through", { withTimezone: true, mode: "date" }),
    leftTransactionIds: text("left_transaction_ids").array().notNull().default([]),
});

/**
 * Marches out now plus the last few returned ones; saved with their base, one by one by id. A
 * march has either the spawn columns or `target_base_id`.
 */
export const marches = pgTable(
    "marches",
    {
        id: uuid("id").primaryKey(),
        baseId: uuid("base_id")
            .notNull()
            .references(() => bases.id),
        /** The world whose map the march walks on, for good. */
        worldId: uuid("world_id").notNull(),
        spawnId: text("spawn_id"),
        encounterId: text("encounter_id"),
        level: integer("level"),
        targetBaseId: uuid("target_base_id"),
        nodeId: text("node_id"),
        targetX: integer("target_x").notNull(),
        targetY: integer("target_y").notNull(),
        army: jsonb("army").$type<Record<string, number>>().notNull(),
        modifiers: jsonb("modifiers").$type<Array<CombatModifier>>().notNull().default([]),
        /** A server from before nodes kept their state adds a `recalledAt`, always null. */
        gather: jsonb("gather").$type<GatherSnapshot>(),
        rallyId: uuid("rally_id"),
        rallyLaunchAt: timestamp("rally_launch_at", { withTimezone: true, mode: "date" }),
        rallyParticipantBaseIds: uuid("rally_participant_base_ids").array(),
        startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }).notNull(),
        arrivesAt: timestamp("arrives_at", { withTimezone: true, mode: "date" }).notNull(),
        returnsAt: timestamp("returns_at", { withTimezone: true, mode: "date" }).notNull(),
        result: jsonb("result").$type<MarchResult>(),
        returned: boolean("returned").notNull(),
    },
    (t) => [
        index("marches_base_id_idx").on(t.baseId),
        check("marches_rally_fields", sql`(${t.rallyId} is null) = (${t.rallyLaunchAt} is null)`),
        // So a server from before nodes kept their state can't let one that gathers leave.
        check(
            "marches_leaves_node",
            sql`${t.result} is null or ${t.gather} is null or not ${t.gather} ? 'holds'`
        ),
    ]
);

type DeploymentSnapshot = Pick<RallyDeployment, "origin" | "army" | "modifiers"> & {
    loadPercent?: number;
};

/**
 * A trigger, written by hand in the migration `alliance_rallies_started`, raises the alliance's
 * `rallies_started` with each new row. Drizzle doesn't know of it: whoever renames a column it
 * uses, or makes this table anew, must carry it over.
 */
export const rallies = pgTable(
    "rallies",
    {
        id: uuid("id").primaryKey(),
        /**
         * Its launch on the list of arrivals. A server from before that leaves it out, so during a
         * deploy it can't start a rally that nobody would launch.
         */
        launchId: uuid("launch_id").notNull(),
        /** The world whose map the rally walks on, for good. */
        worldId: uuid("world_id").notNull(),
        allianceId: uuid("alliance_id").notNull(),
        target: jsonb("target").$type<RallyTarget>().notNull(),
        leaderBaseId: uuid("leader_base_id").notNull(),
        leader: jsonb("leader").$type<DeploymentSnapshot>().notNull(),
        startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }).notNull(),
        launchAt: timestamp("launch_at", { withTimezone: true, mode: "date" }).notNull(),
        arrivesAt: timestamp("arrives_at", { withTimezone: true, mode: "date" }).notNull(),
        recalledAt: timestamp("recalled_at", { withTimezone: true, mode: "date" }),
        /**
         * Set once, by its launch: whether it set out, or was cancelled as its leader was gone.
         * Null until then, and for good when the leader called it off before.
         */
        launched: boolean("launched"),
        capacity: bigint("capacity", { mode: "number" }),
    },
    (t) => [
        index("rallies_alliance_id_arrives_at_idx").on(t.allianceId, t.arrivesAt),
        // Also for a server from before the launch was saved, whose clock hasn't reached it yet.
        check(
            "rallies_recall_after_launch",
            sql`${t.launched} is null or ${t.recalledAt} is null or ${t.recalledAt} >= ${t.launchAt}`
        ),
    ]
);

export const rallyJoins = pgTable(
    "rally_joins",
    {
        rallyId: uuid("rally_id")
            .notNull()
            .references(() => rallies.id, { onDelete: "cascade" }),
        baseId: uuid("base_id").notNull(),
        marchId: uuid("march_id").primaryKey(),
        deployment: jsonb("deployment").$type<DeploymentSnapshot>().notNull(),
        startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }).notNull(),
        reachesLeaderAt: timestamp("reaches_leader_at", {
            withTimezone: true,
            mode: "date",
        }).notNull(),
        recalledAt: timestamp("recalled_at", { withTimezone: true, mode: "date" }),
        /**
         * Whether it set out with the rally, which the launch decides once; false until then. A
         * server from before that leaves it out, so during a deploy it can't add a joiner that the
         * launch doesn't list.
         */
        launched: boolean("launched").notNull(),
    },
    (t) => [
        unique("rally_joins_rally_id_base_id_key").on(t.rallyId, t.baseId),
        check(
            "rally_joins_recall_before_launch",
            sql`not ${t.launched} or ${t.recalledAt} is null`
        ),
    ]
);

/**
 * Where servers of the version before hunts were on the list of arrivals kept them. Nothing reads
 * or writes it: it stays, empty, for as long as such a server may run beside this one, whose
 * queries then find nothing, and which can't send a hunt that nobody would land.
 */
export const spawnArrivals = pgTable(
    "spawn_arrivals",
    {
        worldId: uuid("world_id").notNull(),
        spawnId: text("spawn_id").notNull(),
        marchId: uuid("march_id").notNull(),
        arrivesAt: timestamp("arrives_at", { withTimezone: true, mode: "date" }).notNull(),
        rallyId: uuid("rally_id")
            .unique()
            .references(() => rallies.id),
        army: jsonb("army").$type<Record<string, number>>(),
        modifiers: jsonb("modifiers").$type<Array<CombatModifier>>(),
    },
    (t) => [
        primaryKey({ columns: [t.marchId] }),
        index("spawn_arrivals_point_arrives_at_idx").on(t.worldId, t.spawnId, t.arrivesAt),
        check("spawn_arrivals_deployment", sql`false`),
    ]
);

/**
 * What something has changed of a map: a row for each point it happened to, a spawn that was
 * attacked or a node that a march took, with the ids of `arrivals`. A point without one is as the
 * pack describes it. Points are few and fixed by the pack, so nothing deletes a row.
 */
export const mapPoints = pgTable(
    "map_points",
    {
        worldId: uuid("world_id").notNull(),
        pointId: text("point_id").notNull(),
        /** The moment it is saved up to; see MapPointState in core. */
        asOf: timestamp("as_of", { withTimezone: true, mode: "date", precision: 3 }).notNull(),
        /** When it is back, once it was emptied; it is there when null or past. */
        backAt: timestamp("back_at", { withTimezone: true, mode: "date", precision: 3 }),
        /** What is left in a node; null when it is as the pack says, and for a spawn. */
        left: doublePrecision("left"),
        /**
         * The march in `holder`. While it holds the node, its row can't go: a server from before
         * nodes kept their state would drop one that it takes for home.
         */
        holderMarchId: uuid("holder_march_id")
            .unique()
            .references(() => marches.id),
        /** The march on a node; `since` is an ISO string, as jsonb has no dates. */
        holder: jsonb("holder").$type<Omit<NodeHolder, "since"> & { since: string }>(),
    },
    (t) => [
        primaryKey({ columns: [t.worldId, t.pointId] }),
        check(
            "map_points_holder",
            sql`(${t.holder} is null) = (${t.holderMarchId} is null)
                and (${t.holder} is null or ${t.left} is not null)`
        ),
    ]
);

/**
 * Where servers of the version before nodes kept their state noted every march to one. Nothing
 * reads or writes it: it stays, empty, for as long as such a server may run beside this one, whose
 * queries then find nothing, and which can't send a march that nobody would land.
 */
export const nodeArrivals = pgTable(
    "node_arrivals",
    {
        marchId: uuid("march_id").primaryKey(),
        /** The world whose map the node is on: each world's node has a timeline of its own. */
        worldId: uuid("world_id").notNull(),
        nodeId: text("node_id").notNull(),
        baseId: uuid("base_id").notNull(),
        arrivesAt: timestamp("arrives_at", { withTimezone: true, mode: "date" }).notNull(),
        army: jsonb("army").$type<Record<string, number>>().notNull(),
        modifiers: jsonb("modifiers").$type<Array<CombatModifier>>().notNull(),
        loadPercent: doublePrecision("load_percent").notNull(),
        speedPercent: doublePrecision("speed_percent").notNull(),
        recalledAt: timestamp("recalled_at", { withTimezone: true, mode: "date" }),
    },
    (t) => [
        index("node_arrivals_point_arrives_at_idx").on(t.worldId, t.nodeId, t.arrivesAt),
        check("node_arrivals_deployment", sql`false`),
    ]
);

/**
 * Every march sent and every rally started against a base, read by the defender as its `incoming`
 * attacks. Written once then, and deleted when it lands, is ended or is called back.
 */
export const baseAttacks = pgTable(
    "base_attacks",
    {
        marchId: uuid("march_id").primaryKey(),
        defenderBaseId: uuid("defender_base_id")
            .notNull()
            .references(() => bases.id),
        attackerBaseId: uuid("attacker_base_id").notNull(),
        arrivesAt: timestamp("arrives_at", { withTimezone: true, mode: "date" }).notNull(),
        army: jsonb("army").$type<Record<string, number>>(),
        modifiers: jsonb("modifiers").$type<Array<CombatModifier>>(),
        loadPercent: doublePrecision("load_percent"),
        rallyId: uuid("rally_id").references(() => rallies.id),
        /**
         * Always true: it lands through the list of arrivals. A server from before that leaves it
         * out, so during a deploy it can't send an attack or start a rally that nobody would land.
         */
        scheduled: boolean("scheduled").notNull(),
        /** Only set by such a server, when it landed the attack itself. */
        result: jsonb("result").$type<AttackResult>(),
    },
    (t) => [
        index("base_attacks_defender_base_id_idx").on(t.defenderBaseId),
        check(
            "base_attacks_deployment",
            sql`(${t.rallyId} is null and ${t.army} is not null and ${t.modifiers} is not null and ${t.loadPercent} is not null)
                or (${t.rallyId} = ${t.marchId} and ${t.rallyId} is not null and ${t.army} is null and ${t.modifiers} is null and ${t.loadPercent} is null)`
        ),
    ]
);

/** A reinforcement's fight at its host, as JSON stores it. */
export type StoredDefence = Omit<ReinforcementDefence, "at"> & { at: string };

export const reinforcements = pgTable(
    "reinforcements",
    {
        id: uuid("id").primaryKey(),
        senderBaseId: uuid("sender_base_id")
            .notNull()
            .references(() => bases.id),
        hostBaseId: uuid("host_base_id")
            .notNull()
            .references(() => bases.id),
        army: jsonb("army").$type<Record<string, number>>().notNull(),
        modifiers: jsonb("modifiers").$type<Array<CombatModifier>>().notNull(),
        startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }).notNull(),
        arrivesAt: timestamp("arrives_at", { withTimezone: true, mode: "date" }).notNull(),
        recalledAt: timestamp("recalled_at", { withTimezone: true, mode: "date" }),
        returnsAt: timestamp("returns_at", { withTimezone: true, mode: "date" }),
        /**
         * Whether it has reached its host: its arrival was processed. True for every row from
         * before reinforcements were on the list. No default: a server from then leaves it out, so
         * during a deploy it can't send troops that nobody would station.
         */
        arrived: boolean("arrived").notNull(),
        returned: boolean("returned").notNull().default(false),
        /** Written by the host's saves; dates as ISO strings. */
        defences: jsonb("defences").$type<Array<StoredDefence>>().notNull().default([]),
    },
    (t) => [
        index("reinforcements_host_idx").on(t.hostBaseId),
        index("reinforcements_sender_idx").on(t.senderBaseId),
        index("reinforcements_returns_at_idx")
            .on(t.returnsAt)
            .where(sql`${t.returnsAt} is not null`),
        check(
            "reinforcements_recall_times",
            sql`(${t.recalledAt} is null) = (${t.returnsAt} is null)`
        ),
    ]
);

/** Shipments under way, never changed: landing or going back deletes them (see `arrivals`). */
export const transfers = pgTable(
    "transfers",
    {
        id: uuid("id").primaryKey(),
        fromBaseId: uuid("from_base_id")
            .notNull()
            .references(() => bases.id),
        toBaseId: uuid("to_base_id")
            .notNull()
            .references(() => bases.id),
        sent: jsonb("sent").$type<Amounts>().notNull(),
        delivered: jsonb("delivered").$type<Amounts>().notNull(),
        sentAt: timestamp("sent_at", { withTimezone: true, mode: "date" }).notNull(),
        arrivesAt: timestamp("lands_at", { withTimezone: true, mode: "date" }).notNull(),
        /**
         * Always null. During a deploy, a server from before transfers were on the list lands the
         * shipments it finds by this column itself, so it finds none of the new ones; and it can't
         * send any, as it leaves `lands_at` out. Nothing else reads it: it can go (#246).
         */
        lazyArrivesAt: timestamp("arrives_at", { withTimezone: true, mode: "date" }),
    },
    (table) => [
        index("transfers_from_lands_at_idx").on(table.fromBaseId, table.arrivesAt),
        index("transfers_to_lands_at_idx").on(table.toBaseId, table.arrivesAt),
    ]
);

/** Scouts until some time after they are home: a landing changes nothing here (see `arrivals`). */
export const scouts = pgTable(
    "scouts",
    {
        id: uuid("id").primaryKey(),
        senderBaseId: uuid("sender_base_id")
            .notNull()
            .references(() => bases.id),
        targetBaseId: uuid("target_base_id")
            .notNull()
            .references(() => bases.id),
        startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
        arrivesAt: timestamp("lands_at", { withTimezone: true }).notNull(),
        returnsAt: timestamp("home_at", { withTimezone: true }).notNull(),
        recalledAt: timestamp("recalled_at", { withTimezone: true }),
        /**
         * The old times are always null. During a deploy, a server from before scouts were on the
         * list lands, lists and prunes the scouts it finds by these times, so it finds none of the
         * new ones; and it can't send any, as it leaves the new times out. It also locks every base
         * that scouts without a result connect, so each has an empty one from the start. Nothing
         * else reads these three: they can go (#246).
         */
        lazyArrivesAt: timestamp("arrives_at", { withTimezone: true }),
        lazyReturnsAt: timestamp("returns_at", { withTimezone: true }),
        lazyResult: jsonb("result"),
    },
    (table) => [
        index("scouts_sender_home_at_idx").on(table.senderBaseId, table.returnsAt),
        index("scouts_home_at_idx").on(table.returnsAt),
    ]
);

/**
 * The scheduled list: every shared moment still to be processed on time, one row each (see
 * docs/arrivals.md), with the bases it lists in `arrival_bases`. A row is added with what causes
 * it and deleted in the transaction that saves its result, so it is applied once. Its order is
 * `due_at`, `rank`, `id` (see compareScheduledArrivals); the details are in its kind's own row,
 * `detail_id`.
 *
 * `due_at` keeps milliseconds, as a Date does, so that the database orders like
 * compareScheduledArrivals whoever wrote the row.
 */
export const arrivals = pgTable(
    "arrivals",
    {
        id: uuid("id").primaryKey(),
        kind: text("kind").notNull(),
        rank: smallint("rank").notNull(),
        dueAt: timestamp("due_at", { withTimezone: true, mode: "date", precision: 3 }).notNull(),
        /** The map point, if any: the world whose map it is on, and the point's id there. */
        worldId: uuid("world_id"),
        pointId: text("point_id"),
        detailId: uuid("detail_id"),
        /**
         * Not tried before then, once it failed: its next try, or the end of its rest while its
         * kind is paused (see ArrivalService). Null until it fails.
         */
        retryAt: timestamp("retry_at", { withTimezone: true, mode: "date", precision: 3 }),
        /**
         * How many of its failures counted as tries, on any server (see ArrivalTries); 0 while
         * none did. The rest describe its failures, and are null until it has one.
         */
        tries: integer("tries").notNull().default(0),
        /**
         * How many times its kind failed it, on any server, counted as tries or not; time limits
         * aren't counted. From MAX_TRIES on it rests while its kind is paused (see
         * RESTING_RETRY_MS). Neither count grows past the largest `integer`.
         */
        failures: integer("failures").notNull().default(0),
        /** Which of its kind's queues for a next try it is in (see FailureGroup in core). */
        failureGroup: text("failure_group").$type<FailureGroup>(),
        lastError: text("last_error"),
        firstFailedAt: timestamp("first_failed_at", {
            withTimezone: true,
            mode: "date",
            precision: 3,
        }),
        failedAt: timestamp("failed_at", { withTimezone: true, mode: "date", precision: 3 }),
    },
    (t) => [
        // Due by now, first to last.
        index("arrivals_due_idx").on(t.dueAt, t.rank, t.id),
        // At a map point, first to last: what holds an arrival back.
        index("arrivals_point_idx").on(t.worldId, t.pointId, t.dueAt, t.rank, t.id),
        // Those that never failed, first to last: what a pass takes first.
        index("arrivals_fresh_idx")
            .on(t.dueAt, t.rank, t.id)
            .where(sql`${t.failedAt} is null`),
        // Those that failed, in each kind's each queue by their next try: what a pass takes after
        // them, a wake-up of the kind's resting ones, and how many of the kind are failing.
        index("arrivals_retry_idx")
            .on(t.kind, t.failureGroup, t.retryAt, t.id)
            .where(sql`${t.failedAt} is not null`),
        // What arrival_bases refers to, so that it keeps the same time and rank.
        unique("arrivals_id_due_at_rank_key").on(t.id, t.dueAt, t.rank),
        check("arrivals_point", sql`(${t.worldId} is null) = (${t.pointId} is null)`),
        check(
            "arrivals_failure",
            sql`(${t.failedAt} is null) = (${t.lastError} is null) and (${t.failedAt} is null) = (${t.firstFailedAt} is null) and (${t.failedAt} is null) = (${t.retryAt} is null) and (${t.failedAt} is null) = (${t.failureGroup} is null) and (${t.failures} = 0 or ${t.failedAt} is not null) and ${t.tries} <= ${t.failures}`
        ),
        check(
            "arrivals_failure_group",
            sql`${t.failureGroup} in ('brief', 'often', 'slowOnce', 'slow', 'slowForLong')`
        ),
    ]
);

/**
 * Kinds whose arrivals failed so often at once that their code is at fault (see ArrivalService):
 * no failure of their arrivals counts as a try before `held_until`, which each failure while
 * PAUSE_AT_FAILING of them fail pushes on, and those that failed MAX_TRIES times rest meanwhile.
 * `woken_at` is when its resting arrivals were last woken (see ArrivalRepository.wake). Its row's
 * lock orders a failure noted and a wake-up of the kind.
 */
export const arrivalPauses = pgTable("arrival_pauses", {
    kind: text("kind").primaryKey(),
    heldUntil: timestamp("held_until", {
        withTimezone: true,
        mode: "date",
        precision: 3,
    }).notNull(),
    wokenAt: timestamp("woken_at", { withTimezone: true, mode: "date", precision: 3 }),
});

/**
 * Arrivals that were ended safely instead of applied (see ArrivalKind.end): after failing too often,
 * or by an operator. They are out of the list, so they hold nothing back, and are kept here for
 * operators with their last error until maintenance deletes them (ENDED_ARRIVAL_DAYS).
 */
export const endedArrivals = pgTable(
    "ended_arrivals",
    {
        id: uuid("id").primaryKey(),
        kind: text("kind").notNull(),
        rank: smallint("rank").notNull(),
        dueAt: timestamp("due_at", { withTimezone: true, mode: "date", precision: 3 }).notNull(),
        baseIds: uuid("base_ids").array().notNull(),
        worldId: uuid("world_id"),
        pointId: text("point_id"),
        detailId: uuid("detail_id"),
        tries: integer("tries").notNull(),
        lastError: text("last_error"),
        failedAt: timestamp("failed_at", { withTimezone: true, mode: "date", precision: 3 }),
        /** `failed` after too many tries, `cancelled` by an operator. */
        how: text("how").notNull(),
        endedAt: timestamp("ended_at", {
            withTimezone: true,
            mode: "date",
            precision: 3,
        }).notNull(),
    },
    (t) => [
        index("ended_arrivals_order_idx").on(t.dueAt, t.rank, t.id),
        index("ended_arrivals_ended_at_idx").on(t.endedAt),
        check("ended_arrivals_how", sql`${t.how} in ('failed', 'cancelled')`),
    ]
);

/**
 * The bases each arrival lists, with its time and rank, which the foreign key keeps equal to the
 * arrival's. Ordered by base, so the first arrival of a base, or the first before another one, is
 * one step into `arrival_bases_order_idx`, however many the base has.
 *
 * `base_id` has no foreign key, for the reason `reports.base_id` has none.
 */
export const arrivalBases = pgTable(
    "arrival_bases",
    {
        arrivalId: uuid("arrival_id").notNull(),
        baseId: uuid("base_id").notNull(),
        dueAt: timestamp("due_at", { withTimezone: true, mode: "date", precision: 3 }).notNull(),
        rank: smallint("rank").notNull(),
    },
    (t) => [
        primaryKey({ columns: [t.arrivalId, t.baseId] }),
        index("arrival_bases_order_idx").on(t.baseId, t.dueAt, t.rank, t.arrivalId),
        foreignKey({
            name: "arrival_bases_arrival_fk",
            columns: [t.arrivalId, t.dueAt, t.rank],
            foreignColumns: [arrivals.id, arrivals.dueAt, arrivals.rank],
        })
            .onUpdate("cascade")
            .onDelete("cascade"),
    ]
);

/**
 * Each base's inbox: rows are added and marked read, never rewritten. An inbox shows the newest
 * KEPT_REPORTS by `at`, then `id`.
 *
 * `base_id` has no foreign key on purpose. Checking one locks the base's row, so adding a report
 * for a base another transaction holds would wait for it, outside the order `bases.lockByIds`
 * keeps, and could deadlock.
 */
export const reports = pgTable(
    "reports",
    {
        baseId: uuid("base_id").notNull(),
        id: text("id").notNull(),
        /**
         * Counts up as reports are inserted, for "what's new since". Postgres hands it out at the
         * insert, not at the commit, and reports can be added without their base's lock, so a lower
         * number can become visible after a higher one. A reader that remembers only the highest
         * number it has seen misses that report; it has to look a little further back. Numbers can
         * have gaps.
         */
        sequence: bigint("sequence", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
        type: text("type").notNull(),
        at: timestamp("at", { withTimezone: true, mode: "date" }).notNull(),
        payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
        read: boolean("read").notNull(),
    },
    (t) => [
        primaryKey({ columns: [t.baseId, t.id] }),
        index("reports_inbox_idx").on(t.baseId, t.at, t.id),
    ]
);

/**
 * Running build, training, heal and research jobs; saved with their base, one by one by id. `kind`
 * is the queue, `target` the building, unit or research id, and `amount` its target level or unit
 * count. `position` orders a queue's jobs and can have gaps: a job keeps it when one before it
 * goes.
 */
export const queueJobs = pgTable(
    "queue_jobs",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        baseId: uuid("base_id")
            .notNull()
            .references(() => bases.id),
        kind: text("kind").$type<"build" | "training" | "heal" | "research">().notNull(),
        position: integer("position").notNull(),
        target: text("target").notNull(),
        amount: integer("amount").notNull(),
        /** The instance a build job raises; null for other jobs and builds saved before slots (0). */
        slot: integer("slot"),
        startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }).notNull(),
        endsAt: timestamp("ends_at", { withTimezone: true, mode: "date" }).notNull(),
        buildHelp: jsonb("build_help").$type<BuildHelp>(),
    },
    (t) => [
        index("queue_jobs_base_id_idx").on(t.baseId),
        check(
            "queue_jobs_slot",
            sql`${t.slot} is null or (${t.kind} = 'build' and ${t.slot} >= 0)`
        ),
    ]
);

/**
 * The commanders each base owns, a row each; loaded and saved with their base (see
 * `commander-columns.ts`). Nothing takes one away but the deletion of the base's account. The
 * defaults are those of a new commander, for a server of the version before, which adds rows
 * without them.
 */
export const baseCommanders = pgTable(
    "base_commanders",
    {
        baseId: uuid("base_id")
            .notNull()
            .references(() => bases.id, { onDelete: "cascade" }),
        commanderId: text("commander_id").notNull(),
        unlockedAt: timestamp("unlocked_at", { withTimezone: true, mode: "date" }).notNull(),
        xp: doublePrecision("xp").notNull().default(0),
        stars: integer("stars").notNull().default(1),
    },
    (t) => [primaryKey({ columns: [t.baseId, t.commanderId] })]
);

export const ALLIANCE_NAME_INDEX = "alliances_name_key";
export const ALLIANCE_TAG_INDEX = "alliances_tag_key";

/** Alliances; members are the open rows of `alliance_memberships`. */
export const alliances = pgTable(
    "alliances",
    {
        id: uuid("id").primaryKey(),
        name: text("name").notNull(),
        /** The founder's home world; names and tags are unique per world. */
        worldId: uuid("world_id")
            .notNull()
            .references(() => worlds.id),
        /** Null when the alliance has no tag, e.g. one founded before the pack enabled tags. */
        tag: text("tag"),
        identityChangedAt: timestamp("identity_changed_at", { withTimezone: true, mode: "date" }),
        description: text("description").notNull().default(""),
        leaderBaseId: uuid("leader_base_id").notNull(),
        joinPolicy: text("join_policy").$type<JoinPolicy>().notNull().default("request"),
        /** The least power to join or ask without an invite; null for none. */
        minPower: bigint("min_power", { mode: "number" }),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        /**
         * Rises by one with each statement that begins or ends stints of members, in its
         * transaction. Triggers on `alliance_memberships` raise it, whichever server version
         * writes there, so no code does. Live updates read it to know whose sockets may get a
         * message.
         */
        membershipVersion: integer("membership_version").notNull().default(0),
        /**
         * How many rallies it has started, also those pruned since; those from before this column
         * don't count. A trigger on `rallies` raises it, whichever server version starts one. Live
         * updates read it as the cursor of its rallies.
         */
        ralliesStarted: integer("rallies_started").notNull().default(0),
        /**
         * How many open rows it has in `alliance_memberships`, counted again at every save. The
         * default fits a founding by a server that doesn't know the column yet.
         */
        memberCount: integer("member_count").notNull().default(1),
    },
    (t) => [
        uniqueIndex(ALLIANCE_NAME_INDEX).on(
            t.worldId,
            sql`lower(trim(${t.name}) collate pg_c_utf8)`
        ),
        uniqueIndex(ALLIANCE_TAG_INDEX)
            .on(t.worldId, sql`lower(${t.tag} collate pg_c_utf8)`)
            .where(sql`${t.tag} is not null`),
    ]
);

/**
 * An alliance's tag before each change, and at its disband: `tag` was in effect through
 * `replaced_at`, so a report can read the tag at any past moment. Kept after a disband.
 */
export const allianceTagHistory = pgTable(
    "alliance_tag_history",
    {
        allianceId: uuid("alliance_id").notNull(),
        replacedAt: timestamp("replaced_at", { withTimezone: true, mode: "date" }).notNull(),
        tag: text("tag"),
    },
    (t) => [primaryKey({ columns: [t.allianceId, t.replacedAt] })]
);

export const allianceAnnouncements = pgTable(
    "alliance_announcements",
    {
        id: uuid("id").primaryKey(),
        allianceId: uuid("alliance_id")
            .notNull()
            .references(() => alliances.id, { onDelete: "cascade" }),
        authorBaseId: uuid("author_base_id")
            .notNull()
            .references(() => bases.id),
        text: text("text").notNull(),
        postedAt: timestamp("posted_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (table) => [
        index("alliance_announcements_feed_idx").on(table.allianceId, table.postedAt, table.id),
    ]
);

/**
 * A chat channel, made by its first post: `world:<worldId>`, `alliance:<allianceId>` or
 * `direct:<lower base id>:<higher base id>`. Its row is the lock every post of the channel takes,
 * `last_seq` the seq of its newest message and `last_posted_at` that message's time. Only a direct
 * thread names its two bases, for the list of a base's threads: it is in one index as the lower
 * and in the other as the higher. They have no foreign key, which would lock the recipient's base
 * in a thread's first post; a base is never deleted.
 */
export const chatChannels = pgTable(
    "chat_channels",
    {
        key: text("key").primaryKey(),
        kind: text("kind").notNull(),
        lowerBaseId: uuid("lower_base_id"),
        higherBaseId: uuid("higher_base_id"),
        lastSeq: bigint("last_seq", { mode: "number" }).notNull(),
        lastPostedAt: timestamp("last_posted_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (table) => [
        index("chat_channels_lower_base_threads_idx")
            .on(table.lowerBaseId, table.lastPostedAt, table.higherBaseId)
            .where(sql`${table.lowerBaseId} is not null`),
        index("chat_channels_higher_base_threads_idx")
            .on(table.higherBaseId, table.lastPostedAt, table.lowerBaseId)
            .where(sql`${table.higherBaseId} is not null`),
        check(
            "chat_channels_direct_pair",
            sql`case when ${table.kind} = 'direct'
                then coalesce(${table.lowerBaseId} < ${table.higherBaseId}, false)
                else ${table.lowerBaseId} is null and ${table.higherBaseId} is null end`
        ),
    ]
);

/**
 * The messages a channel keeps, by seq. `author` is the author as they were when they posted.
 * `removed_at` is for messages an operator removes.
 *
 * A direct message is in the index of its recipient's unread ones until they mark it as read, so
 * that nothing else has to be kept to find them. Postgres works out the recipient from the thread's
 * key, also for a message that a server of a version without the column posts. What counts as read
 * is the mark in `chat_reads`: a message through it may still be in the index (see
 * PgChatRepository.markThreadRead), one after it always is.
 */
export const chatMessages = pgTable(
    "chat_messages",
    {
        channelKey: text("channel_key")
            .notNull()
            .references(() => chatChannels.key, { onDelete: "cascade" }),
        seq: bigint("seq", { mode: "number" }).notNull(),
        id: uuid("id").notNull().unique(),
        kind: text("kind").notNull(),
        authorBaseId: uuid("author_base_id")
            .notNull()
            .references(() => bases.id),
        author: jsonb("author").$type<ChatAuthor>().notNull(),
        text: text("text").notNull(),
        postedAt: timestamp("posted_at", { withTimezone: true, mode: "date" }).notNull(),
        removedAt: timestamp("removed_at", { withTimezone: true, mode: "date" }),
        /** The other base of a direct thread; null in the other channels. */
        recipientBaseId: uuid("recipient_base_id").generatedAlwaysAs(
            sql`case when starts_with(channel_key, 'direct:') then
                case split_part(channel_key, ':', 2) when author_base_id::text
                    then split_part(channel_key, ':', 3) else split_part(channel_key, ':', 2)
                end::uuid end`
        ),
        readByRecipient: boolean("read_by_recipient").notNull().default(false),
    },
    (table) => [
        primaryKey({ columns: [table.channelKey, table.seq] }),
        index("chat_messages_unread_direct_idx")
            .on(table.recipientBaseId, table.authorBaseId, table.seq)
            .where(
                sql`${table.recipientBaseId} is not null and not ${table.readByRecipient} and ${table.removedAt} is null`
            ),
        // A deleted account's bases get their fallback name in the messages they posted.
        index("chat_messages_author_base_id_idx").on(table.authorBaseId),
    ]
);

/** When each base last posted in each channel: the wait between posts outlives trimmed messages. */
export const chatPosters = pgTable(
    "chat_posters",
    {
        channelKey: text("channel_key")
            .notNull()
            .references(() => chatChannels.key, { onDelete: "cascade" }),
        baseId: uuid("base_id")
            .notNull()
            .references(() => bases.id),
        lastPostedAt: timestamp("last_posted_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (table) => [primaryKey({ columns: [table.channelKey, table.baseId] })]
);

/**
 * How far each base has read each channel: every message up to `read_seq`. Without a row it has
 * read none. The base has no foreign key: it would lock the base's row for the first mark, and a
 * save or a kick would wait for that. A base is never deleted; the deletion of its account deletes
 * its marks, found by the index.
 */
export const chatReads = pgTable(
    "chat_reads",
    {
        channelKey: text("channel_key")
            .notNull()
            .references(() => chatChannels.key, { onDelete: "cascade" }),
        baseId: uuid("base_id").notNull(),
        readSeq: bigint("read_seq", { mode: "number" }).notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.channelKey, table.baseId] }),
        index("chat_reads_base_id_idx").on(table.baseId),
    ]
);

/** A base's one pending request to join an alliance (see JoinRequest). */
export const allianceJoinRequests = pgTable(
    "alliance_join_requests",
    {
        baseId: uuid("base_id")
            .primaryKey()
            .references(() => bases.id),
        allianceId: uuid("alliance_id").notNull(),
        requestedAt: timestamp("requested_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (t) => [index("alliance_join_requests_alliance_id_idx").on(t.allianceId)]
);

/**
 * Invites to join an alliance, one per alliance and base; inviting again replaces it. One that has
 * expired counts for nothing any more. Players' actions change a row only under the lock of the base
 * it invites, so none of them waits for another here, and maintenance passes over a row in use.
 */
export const allianceInvites = pgTable(
    "alliance_invites",
    {
        allianceId: uuid("alliance_id")
            .notNull()
            .references(() => alliances.id, { onDelete: "cascade" }),
        /** The base that is invited. */
        baseId: uuid("base_id")
            .notNull()
            .references(() => bases.id),
        /** The member that invited it, which may have left since. */
        byBaseId: uuid("by_base_id")
            .notNull()
            .references(() => bases.id),
        /** The rank it joins at; null when the pack had no ranks. */
        rankId: text("rank_id"),
        invitedAt: timestamp("invited_at", { withTimezone: true, mode: "date" }).notNull(),
        expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (t) => [
        primaryKey({ columns: [t.allianceId, t.baseId] }),
        // The two lists, an alliance's invites and a base's, each newest first.
        index("alliance_invites_alliance_idx").on(t.allianceId, t.invitedAt, t.baseId),
        index("alliance_invites_base_idx").on(t.baseId, t.invitedAt, t.allianceId),
        index("alliance_invites_expires_at_idx").on(t.expiresAt),
    ]
);

/**
 * Rank and title stints, tracked independently of each other and of membership history.
 * The open rows are the member's current rank and title.
 */
export const allianceRoleStints = pgTable(
    "alliance_role_stints",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        baseId: uuid("base_id")
            .notNull()
            .references(() => bases.id),
        allianceId: uuid("alliance_id").notNull(),
        kind: text("kind", { enum: ["rank", "title"] }).notNull(),
        roleId: text("role_id").notNull(),
        startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }).notNull(),
        endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
        claims: jsonb("claims").$type<AllianceRewardClaims>().notNull().default({
            through: 0,
            individual: [],
        }),
    },
    (t) => [
        uniqueIndex("alliance_role_stints_current_key")
            .on(t.baseId, t.kind)
            .where(sql`${t.endedAt} is null`),
        index("alliance_role_stints_base_end_idx").on(t.baseId, t.endedAt),
        index("alliance_role_stints_active_alliance_idx")
            .on(t.allianceId)
            .where(sql`${t.endedAt} is null`),
        index("alliance_role_stints_end_idx")
            .on(t.endedAt)
            .where(sql`${t.endedAt} is not null`),
    ]
);

/**
 * Every stint of a base in an alliance, kept after it ends: an arrival asks who was allied at its
 * time. `left_at` is null while the base is still a member, and at most one such row per base keeps
 * it in one alliance. Rows that ended before every arrival still on the list are pruned.
 *
 * Triggers, written by hand in the migration `alliance_membership_version`, raise the alliance's
 * `membership_version` when an open stint begins or ends. Drizzle doesn't know of them: whoever
 * renames a column they use, or makes this table anew, must carry them over.
 */
export const allianceMemberships = pgTable(
    "alliance_memberships",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        baseId: uuid("base_id")
            .notNull()
            .references(() => bases.id),
        allianceId: uuid("alliance_id").notNull(),
        joinedAt: timestamp("joined_at", { withTimezone: true, mode: "date" }).notNull(),
        leftAt: timestamp("left_at", { withTimezone: true, mode: "date" }),
    },
    (t) => [
        uniqueIndex("alliance_memberships_current_key")
            .on(t.baseId)
            .where(sql`${t.leftAt} is null`),
        index("alliance_memberships_base_id_joined_at_idx").on(t.baseId, t.joinedAt),
        index("alliance_memberships_alliance_id_idx").on(t.allianceId),
    ]
);

/**
 * The event schedule: one row per one-off window of a pack template. Deleted only while upcoming,
 * so no base has progress in a deleted window. `worldIds` are the worlds it is for, null for every
 * world; `event_window_worlds` holds them too.
 */
export const eventWindows = pgTable(
    "event_windows",
    {
        id: uuid("id").primaryKey(),
        templateId: text("template_id").notNull(),
        startsAt: timestamp("starts_at", { withTimezone: true, mode: "date" }).notNull(),
        endsAt: timestamp("ends_at", { withTimezone: true, mode: "date" }).notNull(),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        worldIds: uuid("world_ids").array(),
    },
    (t) => [
        index("event_windows_ends_at_idx").on(t.endsAt),
        index("event_windows_every_world_idx")
            .on(t.endsAt)
            .where(sql`${t.worldIds} is null`),
    ]
);

/**
 * The worlds of each window that is only for some, once more: Postgres can't index a list together
 * with a time, and a settle reads the open windows of its own world without passing over others'.
 */
export const eventWindowWorlds = pgTable(
    "event_window_worlds",
    {
        windowId: uuid("window_id")
            .notNull()
            .references(() => eventWindows.id, { onDelete: "cascade" }),
        worldId: uuid("world_id").notNull(),
        endsAt: timestamp("ends_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (t) => [
        primaryKey({ columns: [t.windowId, t.worldId] }),
        index("event_window_worlds_world_idx").on(t.worldId, t.endsAt),
    ]
);

/**
 * Recurring windows: from `anchorAt`, every `periodSeconds`, one window per slot, until `untilAt`.
 * Their windows are computed, never stored. Deleted only before `anchorAt`. `worldIds` are the
 * worlds its windows are for, null for every world.
 */
export const eventSchedules = pgTable("event_schedules", {
    id: uuid("id").primaryKey(),
    templateId: text("template_id").notNull(),
    anchorAt: timestamp("anchor_at", { withTimezone: true, mode: "date" }).notNull(),
    periodSeconds: integer("period_seconds").notNull(),
    slots: jsonb("slots").$type<Array<ScheduleSlot>>().notNull(),
    untilAt: timestamp("until_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    worldIds: uuid("world_ids").array(),
});

/**
 * Every template chosen for a schedule's selective slot (by `offsetSeconds`), with when. A window
 * runs the latest one made before its cutoff, so rows are only added, never changed.
 */
export const eventSlotChoices = pgTable(
    "event_slot_choices",
    {
        scheduleId: uuid("schedule_id")
            .notNull()
            .references(() => eventSchedules.id, { onDelete: "cascade" }),
        offsetSeconds: integer("offset_seconds").notNull(),
        templateId: text("template_id").notNull(),
        chosenAt: timestamp("chosen_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (t) => [primaryKey({ columns: [t.scheduleId, t.offsetSeconds, t.chosenAt] })]
);

/**
 * Event definitions by content: `hash` is the SHA-256 of the definition's JSON as `hashJson` sees
 * it, so windows that run by the same one share its row. A row is only added, never changed, and
 * never deleted while a window refers to it.
 */
export const eventDefinitions = pgTable("event_definitions", {
    hash: text("hash").primaryKey(),
    definition: jsonb("definition").$type<EventDefinition>().notNull(),
});

/**
 * The definition each window runs by, taken once, when the window first scores or pays, or when
 * its rankings freeze: a one-off window by its `event_windows` id, a schedule's by
 * `<scheduleId>:<startsAt>`, and any other window worked out from its times the same way. A row
 * is never changed or deleted. A window without one (it ran before snapshots) runs by the pack.
 */
export const eventWindowDefinitions = pgTable("event_window_definitions", {
    windowId: text("window_id").primaryKey(),
    definitionHash: text("definition_hash")
        .notNull()
        .references(() => eventDefinitions.hash),
});

/**
 * A base's points in a window, counted at settle (arrival rows that scored them may be pruned
 * since). `delivered` is set once the base's unclaimed tiers were credited after the claim
 * period. Only windows where the base scored or claimed have a row.
 *
 * `windowId` is an `event_windows` id, or `<scheduleId>:<startsAt>` for a scheduled window. Those
 * are not stored, so their row keeps the window's template and times (`window*`, null otherwise).
 */
export const eventProgress = pgTable(
    "event_progress",
    {
        baseId: uuid("base_id")
            .notNull()
            .references(() => bases.id),
        windowId: text("window_id").notNull(),
        /**
         * The base's home world, so a world's ranking reads its own rows alone. No foreign key: it
         * would lock a row that all players share. A trigger, written by hand in the migration
         * `rankings_per_world`, fills it in for a server from before this column.
         */
        worldId: uuid("world_id").notNull(),
        points: bigint("points", { mode: "number" }).notNull(),
        /** When `points` last rose; null for points saved before it was kept. */
        reachedAt: timestamp("reached_at", { withTimezone: true, mode: "date" }),
        delivered: boolean("delivered").notNull(),
        windowTemplateId: text("window_template_id"),
        windowStartsAt: timestamp("window_starts_at", { withTimezone: true, mode: "date" }),
        windowEndsAt: timestamp("window_ends_at", { withTimezone: true, mode: "date" }),
        windowCreatedAt: timestamp("window_created_at", { withTimezone: true, mode: "date" }),
    },
    (t) => [
        primaryKey({ columns: [t.baseId, t.windowId] }),
        index("event_progress_undelivered_idx")
            .on(t.baseId)
            .where(sql`${t.delivered} = false`),
        // Finds a window's rows, and the latest end among them.
        index("event_progress_window_idx").on(t.windowId, t.windowEndsAt),
        // Finds what a world's bases have in a window, for its live ranking.
        index("event_progress_world_idx").on(t.windowId, t.worldId),
        index("event_progress_delivered_idx")
            .on(t.windowId)
            .where(sql`${t.delivered}`),
    ]
);

/**
 * Tiers a base has, claimed or delivered: each at most once per window and scope (`personal`,
 * or `alliance` for its own copy of an alliance tier).
 */
export const eventClaims = pgTable(
    "event_claims",
    {
        baseId: uuid("base_id")
            .notNull()
            .references(() => bases.id),
        windowId: text("window_id").notNull(),
        scope: text("scope").$type<TierScope>().notNull().default("personal"),
        tier: integer("tier").notNull(),
        allianceId: uuid("alliance_id"),
        credit: jsonb("credit").$type<NonNullable<EventClaim["credit"]>>(),
    },
    (t) => [
        primaryKey({ columns: [t.baseId, t.windowId, t.scope, t.tier] }),
        index("event_claims_window_alliance_idx")
            .on(t.windowId, t.allianceId)
            .where(sql`${t.allianceId} is not null`),
    ]
);

export const questProgress = pgTable(
    "quest_progress",
    {
        baseId: uuid("base_id")
            .notNull()
            .references(() => bases.id),
        questId: text("quest_id").notNull(),
        periodStart: timestamp("period_start", { withTimezone: true, mode: "date" }).notNull(),
        periodEnd: timestamp("period_end", { withTimezone: true, mode: "date" }),
        points: jsonb("points").$type<QuestProgress["points"]>().notNull(),
        claimedSteps: jsonb("claimed_steps").$type<QuestProgress["claimedSteps"]>().notNull(),
        stepCredits: jsonb("step_credits")
            .$type<QuestProgress["stepCredits"]>()
            .notNull()
            .default({}),
        completedAt: timestamp("completed_at", { withTimezone: true, mode: "date" }),
    },
    (table) => [
        primaryKey({ columns: [table.baseId, table.questId, table.periodStart] }),
        index("quest_progress_period_end_idx")
            .on(table.periodEnd)
            .where(sql`${table.periodEnd} is not null`),
    ]
);

/**
 * What a base's facts gave an alliance in a window, counted at settle. An alliance's points are
 * the sum over bases. The base's `event_progress` row for the window always exists alongside,
 * and holds a scheduled window's template and times. `windowEndsAt` is the window's end, so a
 * settle finds an alliance's recent windows by index. `worldId` is as in `event_progress`, with a
 * trigger of its own.
 */
export const eventAlliancePoints = pgTable(
    "event_alliance_points",
    {
        baseId: uuid("base_id")
            .notNull()
            .references(() => bases.id),
        windowId: text("window_id").notNull(),
        allianceId: uuid("alliance_id").notNull(),
        worldId: uuid("world_id").notNull(),
        windowEndsAt: timestamp("window_ends_at", { withTimezone: true, mode: "date" }).notNull(),
        points: bigint("points", { mode: "number" }).notNull(),
        reachedAt: timestamp("reached_at", { withTimezone: true, mode: "date" }),
    },
    (t) => [
        primaryKey({ columns: [t.baseId, t.windowId, t.allianceId] }),
        index("event_alliance_points_alliance_idx").on(t.allianceId, t.windowEndsAt),
        index("event_alliance_points_window_idx").on(t.windowId, t.worldId, t.allianceId),
    ]
);

/**
 * What a base's facts gave a world in a window, counted at settle, like
 * `event_alliance_points`. A world's points are the sum over bases.
 */
export const eventWorldPoints = pgTable(
    "event_world_points",
    {
        baseId: uuid("base_id")
            .notNull()
            .references(() => bases.id),
        windowId: text("window_id").notNull(),
        worldId: text("world_id").notNull(),
        points: bigint("points", { mode: "number" }).notNull(),
        reachedAt: timestamp("reached_at", { withTimezone: true, mode: "date" }),
    },
    (t) => [
        primaryKey({ columns: [t.baseId, t.windowId, t.worldId] }),
        index("event_world_points_window_idx").on(t.windowId, t.worldId),
    ]
);

/**
 * Matches between worlds, created by operators. `windowIds` are in the format's order: the window
 * at index i pays the format's `victoryPoints[i]`. Standings are worked out when read.
 */
export const matches = pgTable("matches", {
    id: uuid("id").primaryKey(),
    formatId: text("format_id").notNull(),
    worldIds: jsonb("world_ids").$type<Array<string>>().notNull(),
    windowIds: jsonb("window_ids").$type<Array<string>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
});

/**
 * League seasons: world ids per tier (best first), promote and demote counts, the matches they
 * count and their phases (times as ISO strings). `closedAt` and `nextTiers` are set once, on close.
 */
export const seasons = pgTable("seasons", {
    id: uuid("id").primaryKey(),
    tiers: jsonb("tiers").$type<Array<Array<string>>>().notNull(),
    promote: integer("promote").notNull(),
    demote: integer("demote").notNull(),
    matchIds: jsonb("match_ids").$type<Array<string>>().notNull(),
    phases: jsonb("phases")
        .$type<Array<{ name: string; startsAt: string; endsAt: string; ranked: boolean }>>()
        .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true, mode: "date" }),
    nextTiers: jsonb("next_tiers").$type<Array<Array<string>>>(),
});

/**
 * A window whose rankings are frozen: the primary key lets exactly one freeze save it, and that one
 * saves the rankings and the winners' prizes in the same transaction. The row is never deleted, so
 * a window is never frozen again after cleanup took its progress.
 *
 * It keeps the window as it was then, also one from `event_windows`, and when claiming ends.
 */
export const eventResults = pgTable(
    "event_results",
    {
        windowId: text("window_id").primaryKey(),
        templateId: text("template_id").notNull(),
        startsAt: timestamp("starts_at", { withTimezone: true, mode: "date" }).notNull(),
        endsAt: timestamp("ends_at", { withTimezone: true, mode: "date" }).notNull(),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        claimEndsAt: timestamp("claim_ends_at", { withTimezone: true, mode: "date" }).notNull(),
        finalizedAt: timestamp("finalized_at", { withTimezone: true, mode: "date" }).notNull(),
        /**
         * `kept`: the leaderboards can be read. `deleting`: they can't, and cleanup takes their
         * ranks in batches. `deleted`: it is done.
         */
        rankings: text("rankings")
            .$type<"kept" | "deleting" | "deleted">()
            .notNull()
            .default("kept"),
    },
    (t) => [
        index("event_results_rankings_idx")
            .on(t.rankings, t.endsAt)
            .where(sql`${t.rankings} <> 'deleted'`),
        // Finds the results of windows that ended recently, those a settle can still see live.
        index("event_results_ends_at_idx").on(t.endsAt),
    ]
);

/**
 * A finalised window's frozen rankings: one row per base, alliance or world with points. Alliance
 * rows are never deleted, as they pay members who return later; `claimEndsAt` (the window's) lets
 * a settle find by index those it can still pay.
 *
 * Each world's bases, and its alliances, are ranked by themselves from 1; the worlds together. In a
 * window frozen before that, ranks count the entries of every world, as its prizes do, so those of
 * one world have gaps.
 */
export const eventRankings = pgTable(
    "event_rankings",
    {
        windowId: text("window_id").notNull(),
        scope: text("scope").$type<EventScope>().notNull(),
        /** The home world of the base or alliance; for a world, the world itself. */
        worldId: text("world_id").notNull(),
        rank: integer("rank").notNull(),
        /** A base, alliance or world id. */
        id: text("id").notNull(),
        points: bigint("points", { mode: "number" }).notNull(),
        reachedAt: timestamp("reached_at", { withTimezone: true, mode: "date" }),
        claimEndsAt: timestamp("claim_ends_at", { withTimezone: true, mode: "date" }).notNull(),
    },
    (t) => [
        primaryKey({ columns: [t.windowId, t.scope, t.worldId, t.rank] }),
        uniqueIndex("event_rankings_id_key").on(t.windowId, t.scope, t.id),
        index("event_rankings_alliance_idx")
            .on(t.id, t.claimEndsAt)
            .where(sql`${t.scope} = 'alliance'`),
    ]
);

/**
 * How far event rankings are frozen: every window that ends by `frozen_through` has a result. One
 * row, added by the first freeze; the freeze loop looks for due windows only after it.
 */
export const eventFreezeCursor = pgTable(
    "event_freeze_cursor",
    {
        id: integer("id").primaryKey(),
        frozenThrough: timestamp("frozen_through", { withTimezone: true, mode: "date" }).notNull(),
    },
    (t) => [check("event_freeze_cursor_one_row", sql`${t.id} = 1`)]
);

/**
 * Windows the freeze cursor passed without a result because the pack of the server that moved it
 * lacked their template: those of the one-off window or schedule `source_id` (by `kind`) that end
 * after `since` and by `through` haven't been looked at. A schedule's windows can't even be listed
 * without their template, as their length comes from it. Written with the cursor that passes them;
 * gone once a freeze, or finding nothing left to freeze, has looked at all of them. Cleanup keeps
 * alliance stints from the earliest `since` on.
 */
export const eventPassedWindows = pgTable(
    "event_passed_windows",
    {
        kind: text("kind").$type<"window" | "schedule">().notNull(),
        sourceId: text("source_id").notNull(),
        since: timestamp("since", { withTimezone: true, mode: "date" }).notNull(),
        through: timestamp("through", { withTimezone: true, mode: "date" }).notNull(),
    },
    (t) => [
        primaryKey({ columns: [t.kind, t.sourceId] }),
        check("event_passed_windows_kind", sql`${t.kind} in ('window', 'schedule')`),
        check("event_passed_windows_span", sql`${t.since} < ${t.through}`),
    ]
);

/**
 * Bases that failed to settle before a window's rankings could freeze, since when, so that every
 * server counts the same time, also after a restart. Gone when the window freezes.
 */
export const eventSettleFailures = pgTable(
    "event_settle_failures",
    {
        windowId: text("window_id").notNull(),
        baseId: uuid("base_id").notNull(),
        failedSince: timestamp("failed_since", { withTimezone: true, mode: "date" }).notNull(),
    },
    (t) => [primaryKey({ columns: [t.windowId, t.baseId] })]
);

/**
 * Prizes waiting for their base to collect them (see core's Prize), one per base, kind and
 * source. `base_id` has no foreign key: adding a prize must not wait for the base's lock, and bases
 * are never deleted.
 */
export const prizes = pgTable(
    "prizes",
    {
        id: uuid("id").primaryKey(),
        baseId: uuid("base_id").notNull(),
        kind: text("kind").$type<PrizeKind>().notNull(),
        sourceId: text("source_id").notNull(),
        details: jsonb("details").$type<PrizeDetails>().notNull(),
        reward: jsonb("reward").$type<Reward>().notNull(),
        createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
        expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }),
        claimedAt: timestamp("claimed_at", { withTimezone: true, mode: "date" }),
    },
    (t) => [
        uniqueIndex("prizes_source_key").on(t.baseId, t.kind, t.sourceId),
        // A base's prizes to collect, newest first.
        index("prizes_unclaimed_idx")
            .on(t.baseId, t.createdAt.desc(), t.id.desc())
            .where(sql`${t.claimedAt} is null`),
        index("prizes_claimed_at_idx")
            .on(t.claimedAt)
            .where(sql`${t.claimedAt} is not null`),
        index("prizes_expires_at_idx")
            .on(t.expiresAt)
            .where(sql`${t.expiresAt} is not null`),
    ]
);

/**
 * Every content pack this database has run. `firstBootedAt` orders them: no two are the same, and
 * a pack that first ran later always has a later one.
 */
export const packVersions = pgTable(
    "pack_versions",
    {
        hash: text("hash").primaryKey(),
        packId: text("pack_id").notNull(),
        version: text("version").notNull(),
        fileHashes: jsonb("file_hashes").$type<PackVersion["fileHashes"]>().notNull(),
        idManifest: jsonb("id_manifest").$type<PackVersion["idManifest"]>().notNull(),
        firstBootedAt: timestamp("first_booted_at", { withTimezone: true, mode: "date" }).notNull(),
        active: boolean("active").notNull(),
        /**
         * When each entry this pack retires was retired, as ISO times by `<kind>.<id>`: set when
         * the pack becomes active (see activatePack). Null for a row from before it was kept.
         */
        retiredAt: jsonb("retired_at").$type<Record<string, string>>(),
        /**
         * What the next pack is compared with (see packShape). Null for a row that was last made
         * active before it was kept; it gets one when a server boots that pack again.
         */
        shape: jsonb("shape").$type<PackShape>(),
    },
    (t) => [
        uniqueIndex("pack_versions_active_key")
            .on(t.active)
            .where(sql`${t.active}`),
    ]
);

/**
 * The analytics stream: one row per fact a saved base recorded, and per lifecycle event, written in
 * the transaction of the change (see docs/content-pack/analytics.md). Rows are only ever added.
 *
 * No foreign keys: a row must never lock or wait for an account, base or alliance row, and it
 * outlives them. `seq` rises in the order rows are inserted, not the order they commit.
 */
export const analyticsEvents = pgTable(
    "analytics_events",
    {
        id: uuid("id").primaryKey(),
        seq: bigserial("seq", { mode: "bigint" }).notNull(),
        kind: text("kind").notNull(),
        occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" }).notNull(),
        recordedAt: timestamp("recorded_at", { withTimezone: true, mode: "date" })
            .notNull()
            .defaultNow(),
        accountId: uuid("account_id").notNull(),
        baseId: uuid("base_id"),
        worldId: uuid("world_id"),
        allianceId: uuid("alliance_id"),
        packVersion: text("pack_version").notNull(),
        playSessionId: uuid("play_session_id"),
        attributes: jsonb("attributes").$type<AnalyticsAttributes>().notNull(),
    },
    (t) => [
        index("analytics_events_kind_occurred_at_idx").on(t.kind, t.occurredAt),
        index("analytics_events_account_id_occurred_at_idx").on(t.accountId, t.occurredAt),
        uniqueIndex("analytics_events_seq_key").on(t.seq),
    ]
);
