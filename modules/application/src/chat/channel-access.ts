import {
    chatChannelKey,
    type Base,
    type ChatChannel,
    type ChatReader,
    type ChatSettings,
    type Repositories,
} from "@4x-engine/core";

import type { ChatChannelSummary } from "./chat-view.js";

/** The kinds of channel that a base has one of at most, so that the kind alone names it. */
export type OwnChatKind = "world" | "alliance";

/** A channel a base may read, and, for an alliance's, who to check membership for in the read. */
export type ReadableChannel = { channel: ChatChannel; reader?: ChatReader };

/** The base's channel of `kind`: its home world's, or its alliance's, null while it is in none. */
export async function findOwnChannel(
    { alliances }: Pick<Repositories, "alliances">,
    base: Pick<Base, "id" | "homeWorldId">,
    kind: OwnChatKind
): Promise<ReadableChannel | null> {
    if (kind === "world") {
        return { channel: { kind, worldId: base.homeWorldId } };
    }

    const allianceId = await alliances.allianceOf(base.id);
    return allianceId
        ? { channel: { kind, allianceId }, reader: { baseId: base.id, allianceId } }
        : null;
}

/** Where the base stands in the channel; null when it has left the channel's alliance since. */
export async function findChannelSummary(
    { chat }: Pick<Repositories, "chat">,
    baseId: string,
    { channel, reader }: ReadableChannel,
    { keep }: ChatSettings
): Promise<ChatChannelSummary | null> {
    const state = await chat.findReadState(chatChannelKey(channel), baseId, { keep, reader });
    return state && { channel, ...state };
}
