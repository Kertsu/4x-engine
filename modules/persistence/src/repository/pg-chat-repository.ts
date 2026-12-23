import {
    chatChannelKey,
    MS_PER_SECOND,
    type ChatChannel,
    type ChatMessage,
    type ChatReader,
    type ChatRepository,
    type ChatThread,
    type ChatThreadCursor,
} from "@4x-engine/core";
import { and, asc, between, desc, eq, isNull, lte, sql, type SQL } from "drizzle-orm";
import { unionAll, type PgColumn } from "drizzle-orm/pg-core";

import type { Executor } from "../config/database.js";
import { allianceMemberships, chatChannels, chatMessages, chatPosters } from "../schema.js";

type MessageRow = typeof chatMessages.$inferSelect;

/**
 * How long a post waits for its channel's row, also behind other posts that wait: posts take turns
 * of a few milliseconds, so a longer wait means one that hangs, and the others should give up
 * rather than hold their connections.
 */
const CHANNEL_WAIT_MS = MS_PER_SECOND;

/** A limit of at most CHANNEL_WAIT_MS: never a longer one than the ordinary, nor none (0). */
function channelWait(ordinaryMs: number): number {
    return ordinaryMs === 0 ? CHANNEL_WAIT_MS : Math.min(ordinaryMs, CHANNEL_WAIT_MS);
}

/** Sets the limits on one lock and one query for the rest of the transaction. */
function limitsOf(lockMs: number, queryMs: number): SQL {
    return sql.raw(
        `set local lock_timeout = ${Math.round(lockMs)}; set local statement_timeout = ${Math.round(queryMs)}`
    );
}

export class PgChatRepository implements ChatRepository {
    constructor(private readonly db: Executor) {}

    async findLastSeq(key: string, reader?: ChatReader): Promise<number | null> {
        const lastSeq = sql<number>`coalesce((${this.db
            .select({ lastSeq: chatChannels.lastSeq })
            .from(chatChannels)
            .where(eq(chatChannels.key, key))}), 0)`.mapWith(Number);
        // One statement, so a kick that commits meanwhile can't let the reader see later posts.
        const allowed = reader
            ? sql<boolean>`exists (${this.db
                  .select({ id: allianceMemberships.id })
                  .from(allianceMemberships)
                  .where(
                      and(
                          eq(allianceMemberships.baseId, reader.baseId),
                          eq(allianceMemberships.allianceId, reader.allianceId),
                          isNull(allianceMemberships.leftAt)
                      )
                  )})`
            : sql<boolean>`true`;
        const [row] = await this.db.select({ lastSeq, allowed }).from(sql`(select 1) as one`);

        return row.allowed ? row.lastSeq : null;
    }

    async messages(key: string, from: number, to: number): Promise<Array<ChatMessage>> {
        const rows = await this.db
            .select()
            .from(chatMessages)
            .where(and(eq(chatMessages.channelKey, key), between(chatMessages.seq, from, to)))
            .orderBy(asc(chatMessages.seq));

        return rows.map(toChatMessage);
    }

    async threads(
        baseId: string,
        { limit, after }: { limit: number; after?: ChatThreadCursor }
    ): Promise<Array<ChatThread>> {
        /** The threads in which the base is `own`, along the index of that column. */
        const threadsAs = (own: PgColumn, other: PgColumn) =>
            this.db
                .select({
                    key: chatChannels.key,
                    otherBaseId: sql<string>`${other}`.as("other_base_id"),
                    lastSeq: chatChannels.lastSeq,
                    lastPostedAt: chatChannels.lastPostedAt,
                })
                .from(chatChannels)
                .where(
                    and(
                        eq(own, baseId),
                        after &&
                            sql`(${chatChannels.lastPostedAt}, ${other}) < (${after.lastPostedAt.toISOString()}::timestamptz, ${after.otherBaseId}::uuid)`
                    )
                )
                .orderBy(desc(chatChannels.lastPostedAt), desc(other))
                .limit(limit);
        // Each half stops after `limit` threads, so the union sorts few, however many there are.
        const threads = unionAll(
            threadsAs(chatChannels.lowerBaseId, chatChannels.higherBaseId),
            threadsAs(chatChannels.higherBaseId, chatChannels.lowerBaseId)
        ).as("threads");

        // The newest message is always kept, so the join loses no thread.
        const rows = await this.db
            .select({
                otherBaseId: threads.otherBaseId,
                lastSeq: threads.lastSeq,
                lastPostedAt: threads.lastPostedAt,
                lastMessage: {
                    text: chatMessages.text,
                    authorBaseId: chatMessages.authorBaseId,
                    postedAt: chatMessages.postedAt,
                },
            })
            .from(threads)
            .innerJoin(
                chatMessages,
                and(eq(chatMessages.channelKey, threads.key), eq(chatMessages.seq, threads.lastSeq))
            )
            .orderBy(desc(threads.lastPostedAt), desc(threads.otherBaseId))
            .limit(limit);

        return rows;
    }

    async advance(channel: ChatChannel, now: Date): Promise<number> {
        const ordinary = await this.limits();
        await this.db.execute(
            limitsOf(channelWait(ordinary.lockMs), channelWait(ordinary.queryMs))
        );
        const [lowerBaseId, higherBaseId] = channel.kind === "direct" ? channel.baseIds : [];
        const [advanced] = await this.db
            .insert(chatChannels)
            .values({
                key: chatChannelKey(channel),
                kind: channel.kind,
                lowerBaseId,
                higherBaseId,
                lastSeq: 1,
                lastPostedAt: now,
            })
            .onConflictDoUpdate({
                target: chatChannels.key,
                set: { lastSeq: sql`${chatChannels.lastSeq} + 1`, lastPostedAt: now },
            })
            .returning({ seq: chatChannels.lastSeq });
        await this.db.execute(limitsOf(ordinary.lockMs, ordinary.queryMs));

        return advanced.seq;
    }

    /** The transaction's limits on one lock and one query, in milliseconds; 0 for none. */
    private async limits(): Promise<{ lockMs: number; queryMs: number }> {
        const { rows } = await this.db.execute<{ lockMs: string; queryMs: string }>(sql`
            select extract(epoch from current_setting('lock_timeout')::interval) * 1000 as "lockMs",
                extract(epoch from current_setting('statement_timeout')::interval) * 1000 as "queryMs"
        `);
        return { lockMs: Number(rows[0].lockMs), queryMs: Number(rows[0].queryMs) };
    }

    async lastPostedAt(key: string, baseId: string): Promise<Date | null> {
        const [poster] = await this.db
            .select({ lastPostedAt: chatPosters.lastPostedAt })
            .from(chatPosters)
            .where(and(eq(chatPosters.channelKey, key), eq(chatPosters.baseId, baseId)));

        return poster?.lastPostedAt ?? null;
    }

    async insert({ channelKey, authorBaseId, postedAt, ...message }: ChatMessage): Promise<void> {
        await this.db
            .insert(chatMessages)
            .values({ channelKey, authorBaseId, postedAt, ...message });
        await this.db
            .insert(chatPosters)
            .values({ channelKey, baseId: authorBaseId, lastPostedAt: postedAt })
            .onConflictDoUpdate({
                target: [chatPosters.channelKey, chatPosters.baseId],
                set: { lastPostedAt: postedAt },
            });
    }

    async trimThrough(key: string, seq: number): Promise<number> {
        const deleted = await this.db
            .delete(chatMessages)
            .where(and(eq(chatMessages.channelKey, key), lte(chatMessages.seq, seq)))
            .returning({ seq: chatMessages.seq });

        return deleted.length;
    }

    async renameAuthor(baseId: string, name: string): Promise<void> {
        await this.db
            .update(chatMessages)
            .set({
                author: sql`jsonb_set(${chatMessages.author}, '{name}', to_jsonb(${name}::text))`,
            })
            .where(eq(chatMessages.authorBaseId, baseId));
    }

    async deleteChannel(key: string): Promise<void> {
        await this.db.delete(chatChannels).where(eq(chatChannels.key, key));
    }
}

function toChatMessage(row: MessageRow): ChatMessage {
    return {
        id: row.id,
        channelKey: row.channelKey,
        seq: row.seq,
        kind: "text",
        authorBaseId: row.authorBaseId,
        author: row.author,
        text: row.text,
        postedAt: row.postedAt,
    };
}
