import type { ChatChannel } from "./chat-channel.js";
import type { ChatMessage } from "./chat-message.js";

/** A base reading an alliance's channel, which it may while it is a member. */
export type ChatReader = { baseId: string; allianceId: string };

/** A direct thread as one of its two bases lists it, with its newest message. */
export type ChatThread = {
    otherBaseId: string;
    lastSeq: number;
    /** The time of the newest message, which the list is ordered by. */
    lastPostedAt: Date;
    lastMessage: Pick<ChatMessage, "text" | "authorBaseId" | "postedAt">;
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
     * higher other base id first. Reads no more threads than twice `limit`, however many there are.
     */
    threads(
        baseId: string,
        page: { limit: number; after?: ChatThreadCursor }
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
    /** Deletes the channel with all of its messages, if it has a row. */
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
