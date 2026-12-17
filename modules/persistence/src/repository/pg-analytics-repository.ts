import { randomUUIDv7 } from "node:crypto";

import {
    factEvent,
    type AnalyticsKind,
    type AnalyticsRepository,
    type Base,
    type NewAnalyticsEvent,
} from "@4x-engine/core";
import { sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { analyticsEvents } from "../schema.js";

/** What the server writes to `analytics_events`. */
export type AnalyticsSettings =
    | { enabled: false }
    | {
          enabled: true;
          /** The `version` of the pack this server runs, written on every row. */
          packVersion: string;
          /** Kinds that are never written. */
          disabledKinds: ReadonlySet<AnalyticsKind>;
      };

/** Writes nothing, and does no work for it. */
export const ANALYTICS_OFF: AnalyticsSettings = { enabled: false };

/**
 * Appends analytics events with one statement, whatever their number: the rows travel as one JSON
 * parameter, so no count of rows meets Postgres' limit of 65,535 parameters in a statement.
 */
export class PgAnalyticsRepository implements AnalyticsRepository {
    constructor(
        private readonly db: Executor,
        private readonly settings: AnalyticsSettings
    ) {}

    /** The facts the base recorded since it was loaded; for the base's save. */
    async appendFacts(base: Base): Promise<void> {
        if (!this.settings.enabled || base.analytics.length === 0) {
            return;
        }

        await this.append(base.analytics.flatMap((fact) => factEvent(base, fact) ?? []));
    }

    async append(events: ReadonlyArray<NewAnalyticsEvent>): Promise<void> {
        const { settings } = this;
        if (!settings.enabled) {
            return;
        }

        const rows = events
            .filter(({ kind }) => !settings.disabledKinds.has(kind))
            .map((event) => ({
                id: randomUUIDv7(),
                kind: event.kind,
                occurred_at: event.occurredAt.toISOString(),
                account_id: event.accountId,
                base_id: event.baseId,
                world_id: event.worldId,
                alliance_id: event.allianceId,
                attributes: event.attributes,
            }));
        if (rows.length === 0) {
            return;
        }

        const table = analyticsEvents;
        // `with ordinality` keeps the order of the list, so `seq` follows it.
        await this.db.execute(sql`
            insert into ${table} (
                ${sql.identifier(table.id.name)}, ${sql.identifier(table.kind.name)},
                ${sql.identifier(table.occurredAt.name)}, ${sql.identifier(table.accountId.name)},
                ${sql.identifier(table.baseId.name)}, ${sql.identifier(table.worldId.name)},
                ${sql.identifier(table.allianceId.name)}, ${sql.identifier(table.packVersion.name)},
                ${sql.identifier(table.attributes.name)}
            )
            select
                (event ->> 'id')::uuid, event ->> 'kind', (event ->> 'occurred_at')::timestamptz,
                (event ->> 'account_id')::uuid, (event ->> 'base_id')::uuid,
                (event ->> 'world_id')::uuid, (event ->> 'alliance_id')::uuid,
                ${settings.packVersion}, event -> 'attributes'
            from jsonb_array_elements(${JSON.stringify(rows)}::jsonb) with ordinality
                as events(event, position)
            order by position
        `);
    }
}
