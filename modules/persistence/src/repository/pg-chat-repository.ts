import {
    chatChannelKey,
    type ChatChannel,
    type ChatMessage,
    type ChatReader,
    type ChatRepository,
    type ChatThread,
    type ChatThreadCursor,
} from "@4x-engine/core";
import { and, asc, between, desc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { alias, unionAll, type PgColumn } from "drizzle-orm/pg-core";

import type { Executor } from "../config/database.js";
import {
    accounts,
    allianceMemberships,
    bases,
    chatChannels,
    chatMessages,
    chatPosters,
} from "../schema.js";
import { waitBriefly } from "./brief-wait.js";

type MessageRow = typeof chatMessages.$inferSelect;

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
        const [lowerBaseId, higherBaseId] = channel.kind === "direct" ? channel.baseIds : [];
        const [advanced] = await waitBriefly(this.db, () =>
            this.db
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
                .returning({ seq: chatChannels.lastSeq })
        );

        return advanced.seq;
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
        const free = this.db
            .select({ seq: chatMessages.seq })
            .from(chatMessages)
            .where(and(eq(chatMessages.channelKey, key), lte(chatMessages.seq, seq)))
            .for("update", { skipLocked: true });
        const deleted = await this.db
            .delete(chatMessages)
            .where(and(eq(chatMessages.channelKey, key), inArray(chatMessages.seq, free)))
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

    async deleteUnreadableThreads(baseIds: ReadonlyArray<string>): Promise<void> {
        const ofBases = or(
            inArray(chatChannels.lowerBaseId, [...baseIds]),
            inArray(chatChannels.higherBaseId, [...baseIds])
        );
        await this.db
            .select({ key: chatChannels.key })
            .from(chatChannels)
            .where(ofBases)
            .orderBy(asc(chatChannels.key))
            .for("update");

        // A statement of its own: it sees what was committed while the locks were waited for.
        const [lowerBase, higherBase] = [alias(bases, "lower_base"), alias(bases, "higher_base")];
        const [lowerAccount, higherAccount] = [
            alias(accounts, "lower_account"),
            alias(accounts, "higher_account"),
        ];
        const unreadable = this.db
            .select({ key: chatChannels.key })
            .from(chatChannels)
            .innerJoin(lowerBase, eq(lowerBase.id, chatChannels.lowerBaseId))
            .innerJoin(lowerAccount, eq(lowerAccount.id, lowerBase.accountId))
            .innerJoin(higherBase, eq(higherBase.id, chatChannels.higherBaseId))
            .innerJoin(higherAccount, eq(higherAccount.id, higherBase.accountId))
            .where(
                and(ofBases, isNotNull(lowerAccount.deletedAt), isNotNull(higherAccount.deletedAt))
            );
        await this.db.delete(chatChannels).where(inArray(chatChannels.key, unreadable));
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
