import type {
    AllianceBrowserQuery,
    AllianceBrowserRepository,
    AllianceListing,
} from "@4x-engine/core";
import { and, asc, desc, eq, like, or, sql, type SQLWrapper } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { alliances } from "../schema.js";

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

        const place = sql`(${tagMatch}, ${hasRoom(memberCount)}, ${memberCount}, ${createdAt})`;
        const afterPlace =
            after &&
            sql`(${after.tagMatch}::boolean, ${hasRoom(after.memberCount)}, ${after.memberCount}::int, ${after.createdAt.toISOString()}::timestamptz)`;

        return this.db
            .select({
                id: alliances.id,
                name: alliances.name,
                tag: alliances.tag,
                description: alliances.description,
                leaderBaseId: alliances.leaderBaseId,
                createdAt: alliances.createdAt,
                memberCount,
                tagMatch,
            })
            .from(alliances)
            .where(
                and(
                    eq(alliances.worldId, worldId),
                    search === null
                        ? undefined
                        : or(
                              like(lowerCase(alliances.name), lowerCase(containing(search))),
                              like(lowerCase(alliances.tag), lowerCase(containing(search)))
                          ),
                    after &&
                        sql`(${place} < ${afterPlace} or (${place} = ${afterPlace} and ${alliances.id} > ${after.id}::uuid))`
                )
            )
            .orderBy(
                desc(tagMatch),
                desc(hasRoom(memberCount)),
                desc(memberCount),
                desc(createdAt),
                asc(alliances.id)
            )
            .limit(limit);
    }
}
