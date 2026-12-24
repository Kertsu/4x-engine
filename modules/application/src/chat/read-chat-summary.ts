import type { Base, ContentPack, Repositories } from "@4x-engine/core";

import { findChannelSummary, findOwnChannel, type OwnChatKind } from "./channel-access.js";
import type { ChatChannelSummary, ChatSummary } from "./chat-view.js";

/**
 * Where the base stands in its chat now. Clients ask for it often, so it is a few statements, each
 * through an index, and it locks and writes nothing.
 */
export async function readChatSummary(
    pack: ContentPack,
    repositories: Pick<Repositories, "alliances" | "chat">,
    base: Pick<Base, "id" | "homeWorldId">
): Promise<ChatSummary> {
    const summaryOf = async (kind: OwnChatKind): Promise<ChatChannelSummary | null> => {
        const settings = pack.chat?.[kind];
        const own = settings && (await findOwnChannel(repositories, base, kind));
        return own ? findChannelSummary(repositories, base.id, own, settings) : null;
    };

    const direct = pack.chat?.direct;
    return {
        world: await summaryOf("world"),
        alliance: await summaryOf("alliance"),
        direct: direct ? await repositories.chat.findDirectUnread(base.id, direct) : null,
        mutedUntil: null,
    };
}
