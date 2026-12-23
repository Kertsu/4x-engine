import type { ChatAuthor, ChatChannel, ChatMessage, ContentPack } from "@4x-engine/core";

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
