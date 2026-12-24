import type {
    ChatAuthor,
    ChatChannel,
    ChatMessage,
    ChatThread,
    ContentPack,
    DirectUnread,
} from "@4x-engine/core";

import type { ProfileView } from "../profile/profile-view.js";

/**
 * A message with the channel it belongs to. A seq counts within its channel only, so a client that
 * gets another channel than before (its base changed alliance) starts again without `after`.
 */
export type ChatMessageView = Omit<ChatMessage, "channelKey" | "postedAt"> & {
    channel: ChatChannel;
    postedAt: string;
};

/**
 * A read of a channel: which one it is, its messages in the order of their seq, `next` to send as
 * `after` to go on, and the seq of the channel's newest message (0 before the first).
 */
export type ChatPage = {
    channel: ChatChannel;
    messages: Array<ChatMessageView>;
    next: number;
    lastSeq: number;
};

/**
 * Where the base stands in a channel: the seq of its newest message (0 before the first), and how
 * many kept messages of others it hasn't read, 100 at most.
 */
export type ChatChannelSummary = { channel: ChatChannel; lastSeq: number; unread: number };

/**
 * Where a base stands in its chat, by kind: null for a kind the pack doesn't open, and for the
 * alliance's while the base is in none. Nothing mutes a base yet (#158), so `mutedUntil` is null.
 */
export type ChatSummary = {
    world: ChatChannelSummary | null;
    alliance: ChatChannelSummary | null;
    direct: DirectUnread | null;
    mutedUntil: string | null;
};

/**
 * A direct thread in a base's list: the other base as it is now, the newest message, and how many
 * kept messages of the other base it hasn't read, 100 at most.
 */
export type ChatThreadView = {
    otherBaseId: string;
    profile: ProfileView;
    lastSeq: number;
    lastMessage: { text: string; authorBaseId: string; postedAt: string };
    unread: number;
};

/** `next` is the cursor of the next page, or null on the last one. */
export type ChatThreadsPage = { threads: Array<ChatThreadView>; next: string | null };

/** The text form of a page's place: `<time of the last message>/<other base id>`. */
export function toChatThreadCursor({ lastPostedAt, otherBaseId }: ChatThread): string {
    return `${lastPostedAt.toISOString()}/${otherBaseId}`;
}

export function toChatThreadView(thread: ChatThread, profile: ProfileView): ChatThreadView {
    const { otherBaseId, lastSeq, lastMessage, unread } = thread;
    return {
        otherBaseId,
        profile,
        lastSeq,
        lastMessage: { ...lastMessage, postedAt: lastMessage.postedAt.toISOString() },
        unread,
    };
}

export function toChatMessageView(
    pack: ContentPack,
    message: ChatMessage,
    channel: ChatChannel
): ChatMessageView {
    return {
        id: message.id,
        channel,
        seq: message.seq,
        kind: message.kind,
        authorBaseId: message.authorBaseId,
        author: shownAuthor(pack, message.author),
        text: message.text,
        postedAt: message.postedAt.toISOString(),
    };
}

/** The author as posted, without the VIP level while the pack doesn't make levels public. */
function shownAuthor(pack: ContentPack, author: ChatAuthor): ChatAuthor {
    if (pack.vip?.public) {
        return author;
    }

    const { vipLevel: _, ...shown } = author;
    return shown;
}
