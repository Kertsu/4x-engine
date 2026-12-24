import type { ChatPack, ContentPack } from "../content/content-pack.js";
import { ChatErrors } from "./chat-errors.js";

/** The kinds of channel there are so far. */
export type ChatKind = keyof ChatPack;

/** The rules a pack sets for one kind of channel. */
export type ChatSettings = NonNullable<ChatPack[ChatKind]>;

/**
 * A place where messages are posted, read in the order of their `seq`. Who may read and post is
 * worked out from the state of the moment, never stored: the bases whose home world it is, the
 * members of the alliance now, or the two bases of a direct thread, lower id first (see
 * `directChannel`).
 */
export type ChatChannel =
    | { kind: "world"; worldId: string }
    | { kind: "alliance"; allianceId: string }
    | DirectChannel;

/** The channel of a direct thread. */
export type DirectChannel = { kind: "direct"; baseIds: [string, string] };

/**
 * How a base names a channel of its own: its world's, its alliance's, or its direct thread with
 * another base.
 */
export type ChatAddress =
    | { kind: "world" }
    | { kind: "alliance" }
    | { kind: "direct"; otherBaseId: string };

/** The most messages one read returns. */
export const CHAT_PAGE_SIZE = 50;

/** The most direct threads one page of a base's list has. */
export const CHAT_THREADS_PAGE_SIZE = 50;

/** The one direct thread of two bases, whichever of them asks. Takes ids as they are stored. */
export function directChannel(baseId: string, otherBaseId: string): DirectChannel {
    return {
        kind: "direct",
        baseIds: baseId < otherBaseId ? [baseId, otherBaseId] : [otherBaseId, baseId],
    };
}

/**
 * The channel's key in storage: `world:<worldId>`, `alliance:<allianceId>` or
 * `direct:<lower base id>:<higher base id>`.
 */
export function chatChannelKey(channel: ChatChannel): string {
    if (channel.kind === "world") {
        return `world:${channel.worldId}`;
    }
    if (channel.kind === "alliance") {
        return `alliance:${channel.allianceId}`;
    }

    return `direct:${channel.baseIds.join(":")}`;
}

/** The pack's rules for `kind`. Throws `NOT_ENABLED` when the pack has no such channels. */
export function getChatSettings(pack: ContentPack, kind: ChatKind): ChatSettings {
    const settings = pack.chat?.[kind];
    if (!settings) {
        throw ChatErrors.NOT_ENABLED(`this game has no ${kind} chat`);
    }

    return settings;
}

/** Which messages a read returns (`from` through `to`, none when `from` is past `to`), and its cursor. */
export type ChatPageRange = { from: number; to: number; next: number };

/**
 * The page of a channel whose newest message is `lastSeq`, out of its newest `keep`: the oldest
 * kept messages after `after`, or the newest ones without it. Seqs have no gaps, so that is a range.
 *
 * `next` is what the client sends as `after` to go on: the last seq the page covers. When there is
 * nothing new it is `after`, and never more than `lastSeq`.
 */
export function chatPageRange(lastSeq: number, keep: number, after?: number): ChatPageRange {
    const oldest = Math.max(1, lastSeq - keep + 1);
    if (after === undefined) {
        return { from: Math.max(oldest, lastSeq - CHAT_PAGE_SIZE + 1), to: lastSeq, next: lastSeq };
    }

    const from = Math.max(oldest, after + 1);
    const to = Math.min(lastSeq, from + CHAT_PAGE_SIZE - 1);
    return { from, to, next: from <= to ? to : Math.min(after, lastSeq) };
}
