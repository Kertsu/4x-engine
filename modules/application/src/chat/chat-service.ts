import { randomUUID } from "node:crypto";

import {
    AllianceErrors,
    chatChannelKey,
    chatPageRange,
    chatText,
    equippedCosmetic,
    getChatSettings,
    profileIdentity,
    publicVip,
    requireChatRequirements,
    requirePostInterval,
    type Base,
    type ChatChannel,
    type ChatKind,
    type ChatReader,
    type ChatSettings,
    type Clock,
    type ContentPack,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import type { PlayerActions } from "../action/player-actions.js";
import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import { toChatMessageView, type ChatMessageView, type ChatPage } from "./chat-view.js";

type Identity = Pick<Base, "id" | "homeWorldId">;

/**
 * Responsible for the world's and the alliance's chat of a base. A base reads and posts in the
 * channel of its home world, wherever its map is, and in the one of its alliance while it is a
 * member.
 *
 * Both throw `NOT_FOUND` for a base the account doesn't own, `NOT_ENABLED` for a kind the pack
 * doesn't open, and `NOT_IN_ALLIANCE` for the alliance's chat of a base in none.
 */
export class ChatService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly actions: PlayerActions
    ) {}

    /** A page of the channel's kept messages (see chatPageRange). */
    listMessages(
        accountId: string,
        baseId: string,
        kind: ChatKind,
        after?: number
    ): Promise<ChatPage> {
        return this.unitOfWork.run(async (repositories) => {
            const base = requireOwnedBase(await repositories.bases.findIdentity(baseId), accountId);
            const { keep } = getChatSettings(this.pack, kind);
            const { channel, reader } = await this.readableChannel(repositories, base, kind);
            const key = chatChannelKey(channel);

            const lastSeq = await repositories.chat.findLastSeq(key, reader);
            if (lastSeq === null) {
                throw AllianceErrors.NOT_IN_ALLIANCE();
            }
            const { from, to, next } = chatPageRange(lastSeq, keep, after);
            const messages = from <= to ? await repositories.chat.messages(key, from, to) : [];

            return {
                channel,
                messages: messages.map((message) => toChatMessageView(this.pack, message, channel)),
                next,
                lastSeq,
            };
        });
    }

    /**
     * Posts `text` and returns the message; a repeat returns it again, also once it is trimmed.
     * Locks, in this order, the alliance for share (alliance chat), the base for share, then the
     * channel. Settles the base without saving it when the kind has `requires`.
     *
     * Also throws `INVALID_CHAT_TEXT` for a text that is blank once trimmed or has a NUL or half of
     * a surrogate pair, `CHAT_TEXT_TOO_LONG` above `maxLength` code points,
     * `CHAT_REQUIREMENTS_NOT_MET` for a base without what `requires` asks, and `CHAT_RATE_LIMITED`
     * within `postIntervalSeconds` of the base's last post in the channel.
     */
    postMessage(
        accountId: string,
        baseId: string,
        kind: ChatKind,
        sent: string
    ): Promise<ChatMessageView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            const { bases, chat } = repositories;
            const base = requireOwnedBase(await bases.findIdentity(baseId), accountId);
            const settings = getChatSettings(this.pack, kind);
            const text = chatText(settings, sent);

            const channel = await this.lockedChannel(repositories, base, kind);
            await bases.shareLockById(base.id);
            const now = this.clock.now();
            await this.requireRequirements(repositories, base.id, settings, now);
            const author = await this.author(repositories, base.id);

            const key = chatChannelKey(channel);
            const seq = await chat.advance(key, kind, now);
            requirePostInterval(settings, await chat.lastPostedAt(key, base.id), now);
            const message = {
                id: randomUUID(),
                channelKey: key,
                seq,
                kind: "text" as const,
                authorBaseId: base.id,
                author,
                text,
                postedAt: now,
            };
            await chat.insert(message);
            if (seq > settings.keep) {
                await chat.trimThrough(key, seq - settings.keep);
            }

            return toChatMessageView(this.pack, message, channel);
        });
    }

    /** The channel of `kind` the base may read, and who to check membership for in the read. */
    private async readableChannel(
        { alliances }: Repositories,
        base: Identity,
        kind: ChatKind
    ): Promise<{ channel: ChatChannel; reader?: ChatReader }> {
        if (kind === "world") {
            return { channel: { kind, worldId: base.homeWorldId } };
        }

        const allianceId = await alliances.allianceOf(base.id);
        if (!allianceId) {
            throw AllianceErrors.NOT_IN_ALLIANCE();
        }
        return { channel: { kind, allianceId }, reader: { baseId: base.id, allianceId } };
    }

    /**
     * The channel of `kind` the base posts in. For an alliance's, locks the alliance for share, so
     * that the base stays a member and the alliance stays until the post commits.
     */
    private async lockedChannel(
        { alliances }: Repositories,
        base: Identity,
        kind: ChatKind
    ): Promise<ChatChannel> {
        if (kind === "world") {
            return { kind, worldId: base.homeWorldId };
        }

        const membership = await alliances.lockCurrentMembership(base.id);
        if (!membership) {
            throw AllianceErrors.NOT_IN_ALLIANCE();
        }
        return { kind, allianceId: membership.allianceId };
    }

    /** Levels count as of `now`, also those of jobs that finished after the base's last save. */
    private async requireRequirements(
        repositories: Repositories,
        baseId: string,
        settings: ChatSettings,
        now: Date
    ): Promise<void> {
        if (!settings.requires) {
            return;
        }

        const base = (await repositories.bases.findById(baseId))!;
        requireChatRequirements(
            this.pack,
            settings,
            await settleBase(this.pack, repositories, base, now)
        );
    }

    private async author(
        { bases, alliances }: Repositories,
        baseId: string
    ): Promise<ChatMessageView["author"]> {
        const { profile, vipPoints } = (await bases.findProfile(baseId))!;

        return {
            ...profileIdentity(this.pack, profile),
            frame: equippedCosmetic(this.pack, profile, "frame"),
            allianceTag: await alliances.currentTag(baseId),
            ...publicVip(this.pack, { vipPoints }),
        };
    }
}
