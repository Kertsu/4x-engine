import type { ChatChannel, DirectChannel } from "./chat-channel.js";
import type { ChatMessage } from "./chat-message.js";
import type { ChatReadState, DirectUnread } from "./chat-read.js";

/** A base reading an alliance's channel, which it may while it is a member. */
export type ChatReader = { baseId: string; allianceId: string };

/** A direct thread as one of its two bases lists it, with its newest message. */
export type ChatThread = {
    otherBaseId: string;
    lastSeq: number;
    /** The time of the newest message, which the list is ordered by. */
    lastPostedAt: Date;
    lastMessage: Pick<ChatMessage, "text" | "authorBaseId" | "postedAt">;
    /** How many of the kept messages the base hasn't read, as in ChatReadState. */
    unread: number;
};

/** A place in a base's list of threads: that of the last thread on the page before. */
export type ChatThreadCursor = Pick<ChatThread, "lastPostedAt" | "otherBaseId">;

/**
 * Chat channels and their messages. A channel's row is made by its first post and holds the seq of
 * its newest message; it is locked, in the lock order, after every alliance and base row.
 */
export type ChatRepository = {
    /**
     * The seq of the channel's newest message, 0 before its first. With `reader`, null when that
     * base isn't a member of the alliance now, read in the same statement as the seq.
     */
    findLastSeq(key: string, reader?: ChatReader): Promise<number | null>;
    /** The messages with a seq from `from` through `to`, in order. */
    messages(key: string, from: number, to: number): Promise<Array<ChatMessage>>;
    /**
     * The base's direct threads after `after`, newest activity first and, at the same time, the
     * higher other base id first, with what the base hasn't read of the newest `keep` messages.
     * Reads no more threads than twice `limit`, however many there are.
     */
    threads(
        baseId: string,
        page: { limit: number; keep: number; after?: ChatThreadCursor }
    ): Promise<Array<ChatThread>>;
    /**
     * Locks the channel's row until the transaction ends, making it if this is the first post, and
     * counts its last seq up; returns that seq. Waits about a second at most for the row, so that
     * one post that holds the channel too long costs the others a quick SERVER_BUSY, and not every
     * connection; the next statements have the ordinary limits again.
     */
    advance(channel: ChatChannel, now: Date): Promise<number>;
    /** When the base last posted in the channel, also if that message is gone. */
    lastPostedAt(key: string, baseId: string): Promise<Date | null>;
    /** Saves the message, and its time as its author's last post in the channel. */
    insert(message: ChatMessage): Promise<void>;
    /**
     * Deletes the channel's messages up to and including `seq`; returns how many. One that another
     * transaction holds, such as the deletion of its author's account, stays for a later call, so
     * a post never waits for that.
     */
    trimThrough(key: string, seq: number): Promise<number>;
    /**
     * Gives every kept message the base posted the name `name` in its author, in place of the name
     * it had then. Locks those messages only.
     */
    renameAuthor(baseId: string, name: string): Promise<void>;
    /**
     * Where the base stands in the channel, of whose messages the newest `keep` count. With
     * `reader`, null when that base isn't a member of the alliance now, read in the same statement.
     */
    findReadState(
        key: string,
        baseId: string,
        options: { keep: number; reader?: ChatReader }
    ): Promise<ChatReadState | null>;
    /**
     * What the base hasn't read of the newest `keep` messages of its direct threads. Reads no more
     * threads and messages than the counts go up to, however many threads are read or unread.
     */
    findDirectUnread(baseId: string, options: { keep: number }): Promise<DirectUnread>;
    /**
     * Marks the channel's messages through `seq` as read by the base, or all there are now without
     * it. A mark never goes back, nor past the newest message; a channel without a row, or a `seq`
     * of 0, gets none.
     *
     * Locks the base's mark when it moves. Only its first mark in a channel also locks the
     * channel's row, for key share, which nothing waits for but the deletion of the channel.
     */
    markRead(key: string, baseId: string, seq?: number): Promise<void>;
    /**
     * Marks the thread's messages through `seq` as read by one of its two bases, as `markRead`
     * does, and takes them out of the index of the base's unread messages, which `threads` and
     * `findDirectUnread` count along. That comes last, and leaves out a message that another
     * transaction holds, such as the deletion of its author's account. So it waits for nothing, and
     * only that index has a message too many until the base's next mark there: the mark is what
     * counts.
     */
    markThreadRead(channel: DirectChannel, baseId: string, seq: number): Promise<void>;
    /**
     * Deletes the marks of the bases in every channel, and every mark in the channels
     * `channelKeys`, which the same unit of work is about to delete. For the deletion of the bases'
     * account, once it is locked, so that no mark of theirs is being made.
     *
     * Locks those channels first, by key, since a base's first mark also locks its channel before
     * itself. Then all the marks, by channel key and base id. A deletion of a channel takes its
     * marks too, also those of bases it hasn't locked, so without one order two deletions could
     * wait for each other.
     */
    deleteMarks(marks: {
        baseIds: ReadonlyArray<string>;
        channelKeys: ReadonlyArray<string>;
    }): Promise<void>;
    /** Deletes the channel with all of its messages and marks, if it has a row. */
    deleteChannel(key: string): Promise<void>;
    /**
     * Deletes the direct threads of the bases that nobody can read any more, with their messages:
     * those whose two bases belong to deleted accounts. For the deletion of the bases' account,
     * once it is marked as deleted and no post to or from them is in progress.
     *
     * Locks all of the bases' threads first, by key. So of two deletions at once that share a
     * thread, one waits for the other's commit, and then finds both accounts deleted.
     */
    deleteUnreadableThreads(baseIds: ReadonlyArray<string>): Promise<void>;
};
