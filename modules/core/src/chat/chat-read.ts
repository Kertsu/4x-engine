/**
 * The most unread messages, and threads with some, that a count says: a client shows "100" or
 * "99+" for any more.
 */
export const MAX_UNREAD_COUNT = 100;

/**
 * Where a base stands in a channel: the seq of the newest message (0 before the first), and how
 * many of the kept messages it hasn't read, MAX_UNREAD_COUNT at most. Its own messages and removed
 * ones don't count.
 */
export type ChatReadState = { lastSeq: number; unread: number };

/**
 * In how many of its direct threads a base has unread messages, and how many those are together,
 * MAX_UNREAD_COUNT at most each.
 */
export type DirectUnread = { unreadThreads: number; unread: number };
