import type {
    AllianceBrowserQuery,
    AllianceBrowserRepository,
    AllianceListing,
} from "@4x-engine/core";
import { and, asc, desc, eq, isNull, like, or, sql, type SQLWrapper } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { allianceMemberships, alliances, bases } from "../schema.js";

/** Lower case by the rule that keeps names and tags unique; see the alliances table. */
const lowerCase = (text: unknown) => sql<string>`lower(${text}::text collate pg_c_utf8)`;

/** A LIKE pattern for text that holds `search`, whose own wildcards stand for themselves. */
const containing = (search: string) => `%${search.replaceAll(/[\\%_]/g, String.raw`\$&`)}%`;

export class PgAllianceBrowserRepository implements AllianceBrowserRepository {
    constructor(private readonly db: Executor) {}

    async list({
        worldId,
        search,
        allianceSize,
        after,
        limit,
    }: AllianceBrowserQuery): Promise<Array<AllianceListing>> {
        const { memberCount } = alliances;
        const tagMatch = sql<boolean>`coalesce(${lowerCase(alliances.tag)} = ${lowerCase(search)}, false)`;
        const hasRoom = (members: SQLWrapper | number) =>
            sql`coalesce(${members}::int < ${allianceSize}::int, true)`;
        // A cursor holds milliseconds, so the order goes no finer.
        const createdAt = sql`date_trunc('milliseconds', ${alliances.createdAt})`;

        const power = sql<string>`coalesce(sum(${bases.power}), 0)`;
        // After a cursor without power, every alliance counts as equally strong.
        const orderPower = after?.power === null ? sql`0::numeric` : power;

        const place = sql`(${tagMatch}, ${orderPower}, ${hasRoom(memberCount)}, ${memberCount}, ${createdAt})`;
        const afterPlace =
            after &&
            sql`(${after.tagMatch}::boolean, ${after.power ?? "0"}::numeric, ${hasRoom(after.memberCount)}, ${after.memberCount}::int, ${after.createdAt.toISOString()}::timestamptz)`;

        // Members are joined and grouped, not summed by a subquery for each alliance, which would
        // look up every base by itself.
        return this.db
            .select({
                id: alliances.id,
                name: alliances.name,
                tag: alliances.tag,
                description: alliances.description,
                leaderBaseId: alliances.leaderBaseId,
                joinPolicy: alliances.joinPolicy,
                requirements: { minPower: alliances.minPower },
                createdAt: alliances.createdAt,
                memberCount,
                power,
                tagMatch,
            })
            .from(alliances)
            .leftJoin(
                allianceMemberships,
                and(
                    eq(allianceMemberships.allianceId, alliances.id),
                    isNull(allianceMemberships.leftAt)
                )
            )
            .leftJoin(bases, eq(bases.id, allianceMemberships.baseId))
            .where(
                and(
                    eq(alliances.worldId, worldId),
                    search === null
                        ? undefined
                        : or(
                              like(lowerCase(alliances.name), lowerCase(containing(search))),
                              like(lowerCase(alliances.tag), lowerCase(containing(search)))
                          )
                )
            )
            .groupBy(alliances.id)
            .having(
                after &&
                    sql`(${place} < ${afterPlace} or (${place} = ${afterPlace} and ${alliances.id} > ${after.id}::uuid))`
            )
            .orderBy(
                desc(tagMatch),
                desc(orderPower),
                desc(hasRoom(memberCount)),
                desc(memberCount),
                desc(createdAt),
                asc(alliances.id)
            )
            .limit(limit);
    }
}
