import {
    chatChannelKey,
    MAX_UNREAD_COUNT,
    type ChatChannel,
    type ChatMessage,
    type ChatReader,
    type ChatReadState,
    type ChatRepository,
    type ChatThread,
    type ChatThreadCursor,
    type DirectChannel,
    type DirectUnread,
} from "@4x-engine/core";
import {
    and,
    asc,
    between,
    desc,
    eq,
    gt,
    gte,
    inArray,
    isNotNull,
    isNull,
    lt,
    lte,
    notExists,
    not,
    or,
    sql,
    type SQL,
} from "drizzle-orm";
import { alias, unionAll, type PgColumn } from "drizzle-orm/pg-core";

import type { Executor } from "../config/database.js";
import {
    accounts,
    allianceMemberships,
    bases,
    chatChannels,
    chatMessages,
    chatPosters,
    chatReads,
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
        const allowed = this.isMember(reader);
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
        { limit, keep, after }: { limit: number; keep: number; after?: ChatThreadCursor }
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

        const unread = this.unreadFrom(
            baseId,
            sql`${threads.otherBaseId}`,
            sql`greatest(${chatReads.readSeq}, ${threads.lastSeq} - ${keep}::int)`
        ).limit(MAX_UNREAD_COUNT);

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
                unread: sql<number>`(select count(*) from (${unread}) as unread)`.mapWith(Number),
            })
            .from(threads)
            .innerJoin(
                chatMessages,
                and(eq(chatMessages.channelKey, threads.key), eq(chatMessages.seq, threads.lastSeq))
            )
            .leftJoin(
                chatReads,
                and(eq(chatReads.channelKey, threads.key), eq(chatReads.baseId, baseId))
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

    async findReadState(
        key: string,
        baseId: string,
        { keep, reader }: { keep: number; reader?: ChatReader }
    ): Promise<ChatReadState | null> {
        // Newest first, so that Postgres reads along the index, and stops at the highest count.
        const shown = this.db
            .select({ seq: chatMessages.seq })
            .from(chatMessages)
            .where(
                and(
                    eq(chatMessages.channelKey, key),
                    gt(
                        chatMessages.seq,
                        sql`greatest(${chatReads.readSeq}, ${chatChannels.lastSeq} - ${keep}::int)`
                    ),
                    // "Distinct", so that a message without an author counts too.
                    sql`${chatMessages.authorBaseId} is distinct from ${baseId}::uuid`,
                    isNull(chatMessages.removedAt)
                )
            )
            .orderBy(desc(chatMessages.seq))
            .limit(MAX_UNREAD_COUNT);
        const [row] = await this.db
            .select({
                lastSeq: sql<number>`coalesce(${chatChannels.lastSeq}, 0)`.mapWith(Number),
                unread: sql<number>`(select count(*) from (${shown}) as shown)`.mapWith(Number),
                allowed: this.isMember(reader),
            })
            .from(sql`(select 1) as one`)
            .leftJoin(chatChannels, eq(chatChannels.key, key))
            .leftJoin(chatReads, and(eq(chatReads.channelKey, key), eq(chatReads.baseId, baseId)));

        return row.allowed ? { lastSeq: row.lastSeq, unread: row.unread } : null;
    }

    async findDirectUnread(baseId: string, { keep }: { keep: number }): Promise<DirectUnread> {
        // In the order of the whole index, not of the base's part of it: Postgres would also find
        // the order of the senders alone in the index of authors, and read other bases' messages.
        const nextSender = (after: SQL) =>
            this.db
                .select({
                    recipientBaseId: chatMessages.recipientBaseId,
                    authorBaseId: chatMessages.authorBaseId,
                    channelKey: chatMessages.channelKey,
                })
                .from(chatMessages)
                .where(and(isNotNull(chatMessages.recipientBaseId), isInUnreadIndex(), after))
                .orderBy(asc(chatMessages.recipientBaseId), asc(chatMessages.authorBaseId))
                .limit(1);
        const lastSeq = this.db
            .select({ lastSeq: chatChannels.lastSeq })
            .from(chatChannels)
            .where(eq(chatChannels.key, sql`senders.channel_key`));
        const readSeq = this.db
            .select({ readSeq: chatReads.readSeq })
            .from(chatReads)
            .where(
                and(
                    eq(chatReads.channelKey, sql`senders.channel_key`),
                    eq(chatReads.baseId, baseId)
                )
            );
        const unreadIn = (thread: SQL) =>
            this.unreadFrom(baseId, sql`${thread}.author_base_id`, sql`${thread}.read_through`);

        // `senders` steps from one base with a message in the index to the next, without reading
        // their other messages, and only as far as `threads` asks: Postgres works out a recursive
        // query row by row, so it stops with the limit there. An `exists` instead of the lateral
        // join can become a join that reads all of them first.
        const { rows } = await this.db.execute<DirectUnread>(sql`
            with recursive senders as (
                select * from (${nextSender(gte(chatMessages.recipientBaseId, baseId))}) as first
                    where recipient_base_id = ${baseId}
                union all
                select next.* from senders
                    cross join lateral (${nextSender(
                        sql`(${chatMessages.recipientBaseId}, ${chatMessages.authorBaseId})
                            > (senders.recipient_base_id, senders.author_base_id)`
                    )}) as next
                    where next.recipient_base_id = ${baseId}
            ),
            marked as materialized (
                select author_base_id,
                    greatest((${readSeq}), (${lastSeq}) - ${keep}::int) as read_through
                from senders
            ),
            threads as (
                select marked.* from marked
                    cross join lateral (${unreadIn(sql`marked`).limit(1)}) as one
                limit ${MAX_UNREAD_COUNT}
            )
            select (select count(*)::int from threads) as "unreadThreads",
                (select count(*)::int from (
                    select 1 from threads
                        cross join lateral (${unreadIn(sql`threads`).limit(MAX_UNREAD_COUNT)}) as one
                    limit ${MAX_UNREAD_COUNT}
                ) as unread) as unread
        `);

        return rows[0];
    }

    async markRead(key: string, baseId: string, seq?: number): Promise<void> {
        const through =
            seq === undefined
                ? sql<number>`${chatChannels.lastSeq}`
                : sql<number>`least(${chatChannels.lastSeq}, ${seq}::bigint)`;
        const ownMark = and(eq(chatReads.channelKey, key), eq(chatReads.baseId, baseId));

        // Without a lock on the channel, for every mark but the first: key share locks that keep
        // coming could keep a disband waiting without end.
        const moved = await this.db
            .update(chatReads)
            .set({ readSeq: through })
            .from(chatChannels)
            .where(and(ownMark, eq(chatChannels.key, key), lt(chatReads.readSeq, through)))
            .returning({ readSeq: chatReads.readSeq });
        if (moved.length > 0) {
            return;
        }

        // The lock waits for a deletion of the channel in progress, and then finds no row. Without
        // it, the foreign key would fail the insert.
        const firstMark = this.db
            .select({
                channelKey: chatChannels.key,
                baseId: sql<string>`${baseId}::uuid`.as("base_id"),
                readSeq: through.as("read_seq"),
            })
            .from(chatChannels)
            .where(
                and(
                    eq(chatChannels.key, key),
                    gt(through, 0),
                    notExists(
                        this.db
                            .select({ one: sql`1` })
                            .from(chatReads)
                            .where(ownMark)
                    )
                )
            )
            .for("key share", { of: chatChannels });
        await this.db
            .insert(chatReads)
            .select(firstMark)
            .onConflictDoUpdate({
                target: [chatReads.channelKey, chatReads.baseId],
                set: { readSeq: sql`excluded.read_seq` },
                setWhere: sql`${chatReads.readSeq} < excluded.read_seq`,
            });
    }

    async markThreadRead(channel: DirectChannel, baseId: string, seq: number): Promise<void> {
        const key = chatChannelKey(channel);
        await this.markRead(key, baseId, seq);

        const otherBaseId = channel.baseIds.find((id) => id !== baseId)!;
        const readSeq = this.db
            .select({ readSeq: chatReads.readSeq })
            .from(chatReads)
            .where(and(eq(chatReads.channelKey, key), eq(chatReads.baseId, baseId)));
        const free = this.db
            .select({ seq: chatMessages.seq })
            .from(chatMessages)
            .where(and(isUnread(baseId, otherBaseId), lte(chatMessages.seq, readSeq)))
            .for("no key update", { skipLocked: true });
        await this.db
            .update(chatMessages)
            .set({ readByRecipient: true })
            .where(and(eq(chatMessages.channelKey, key), inArray(chatMessages.seq, free)));
    }

    async deleteMarks({
        baseIds,
        channelKeys,
    }: {
        baseIds: ReadonlyArray<string>;
        channelKeys: ReadonlyArray<string>;
    }): Promise<void> {
        await this.db
            .select({ key: chatChannels.key })
            .from(chatChannels)
            .where(inArray(chatChannels.key, [...channelKeys]))
            .orderBy(asc(chatChannels.key))
            .for("update");

        const marks = or(
            inArray(chatReads.baseId, [...baseIds]),
            inArray(chatReads.channelKey, [...channelKeys])
        );
        await this.db
            .select({ readSeq: chatReads.readSeq })
            .from(chatReads)
            .where(marks)
            .orderBy(asc(chatReads.channelKey), asc(chatReads.baseId))
            .for("update");
        await this.db.delete(chatReads).where(marks);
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

    /** The direct messages of `authorBaseId` to the base that are unread and after `seq`. */
    private unreadFrom(baseId: string, authorBaseId: SQL, seq: SQL) {
        return this.db
            .select({ seq: chatMessages.seq })
            .from(chatMessages)
            .where(and(isUnread(baseId, authorBaseId), gt(chatMessages.seq, seq)))
            .orderBy(desc(chatMessages.seq));
    }

    /**
     * Whether `reader` is a member of its alliance now; true without one. Part of the statement
     * that reads the channel, so a kick that commits meanwhile can't let it see later posts.
     */
    private isMember(reader?: ChatReader) {
        return reader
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
    }
}

/**
 * The direct messages of `authorBaseId` in the index of the base's unread ones. A message through
 * the base's mark may still be there.
 */
function isUnread(baseId: string, authorBaseId: string | SQL) {
    return and(
        eq(chatMessages.recipientBaseId, baseId),
        eq(chatMessages.authorBaseId, authorBaseId),
        isInUnreadIndex()
    );
}

/** Whether a direct message is in the index of unread ones. */
function isInUnreadIndex() {
    return and(not(chatMessages.readByRecipient), isNull(chatMessages.removedAt));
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
