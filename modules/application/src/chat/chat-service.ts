import { randomUUID } from "node:crypto";

import {
    AllianceErrors,
    CHAT_THREADS_PAGE_SIZE,
    chatChannelKey,
    ChatErrors,
    chatPageRange,
    chatText,
    directChannel,
    equippedCosmetic,
    getChatSettings,
    profileIdentity,
    publicVip,
    requireChatRequirements,
    requirePostInterval,
    SessionRevoked,
    type Base,
    type ChatAddress,
    type ChatChannel,
    type ChatSettings,
    type ChatThreadCursor,
    type Clock,
    type ContentPack,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import type { PlayerActions } from "../action/player-actions.js";
import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import { toProfileView } from "../profile/profile-view.js";
import { findChannelSummary, findOwnChannel, type ReadableChannel } from "./channel-access.js";
import {
    toChatMessageView,
    toChatThreadCursor,
    toChatThreadView,
    type ChatChannelSummary,
    type ChatMessageView,
    type ChatPage,
    type ChatSummary,
    type ChatThreadsPage,
} from "./chat-view.js";
import { readChatSummary } from "./read-chat-summary.js";

type Identity = Pick<Base, "id" | "accountId" | "homeWorldId">;

/**
 * Responsible for the chat of a base. A base reads and posts in the channel of its home world,
 * wherever its map is, in the one of its alliance while it is a member, and in its direct threads
 * with other bases.
 *
 * All throw `NOT_FOUND` for a base the account doesn't own, and all but the summary `NOT_ENABLED`
 * for a kind the pack doesn't open, `NOT_IN_ALLIANCE` for the alliance's chat of a base in none,
 * and, for a direct thread, `UNKNOWN_BASE` when there is no such other base and `INVALID_RECIPIENT`
 * when it is the base itself.
 */
export class ChatService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly actions: PlayerActions
    ) {}

    /** How many messages wait for the base in each channel (see ChatSummary), also without chat. */
    summary(accountId: string, baseId: string): Promise<ChatSummary> {
        return this.unitOfWork.run(async (repositories) => {
            const base = requireOwnedBase(await repositories.bases.findIdentity(baseId), accountId);
            return readChatSummary(this.pack, repositories, base);
        });
    }

    /** A page of the channel's kept messages (see chatPageRange). */
    listMessages(
        accountId: string,
        baseId: string,
        address: ChatAddress,
        after?: number
    ): Promise<ChatPage> {
        return this.unitOfWork.run(async (repositories) => {
            const base = requireOwnedBase(await repositories.bases.findIdentity(baseId), accountId);
            const { keep } = getChatSettings(this.pack, address.kind);
            const { channel, reader } = await this.readableChannel(repositories, base, address);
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
     * A page of the base's direct threads, newest activity first, each with the other base's
     * profile as it is now, and how many messages the base hasn't read there. A thread that gets a
     * message while the caller pages moves to the top: it may be missing from the pages after, and
     * is on the first page read again.
     */
    listThreads(
        accountId: string,
        baseId: string,
        after?: ChatThreadCursor
    ): Promise<ChatThreadsPage> {
        return this.unitOfWork.run(async ({ alliances, bases, chat }) => {
            const base = requireOwnedBase(await bases.findIdentity(baseId), accountId);
            const { keep } = getChatSettings(this.pack, "direct");

            const limit = CHAT_THREADS_PAGE_SIZE + 1;
            const found = await chat.threads(base.id, { after, limit, keep });
            const page = found.slice(0, CHAT_THREADS_PAGE_SIZE);
            const otherIds = page.map(({ otherBaseId }) => otherBaseId);
            const others = new Map(
                (await bases.profilesByIds(otherIds)).map((other) => [other.id, other])
            );
            const tags = await alliances.currentTags(otherIds);

            return {
                threads: page.map((thread) => {
                    const other = others.get(thread.otherBaseId)!;
                    const tag = tags.get(other.id) ?? null;
                    return toChatThreadView(thread, toProfileView(this.pack, other, tag));
                }),
                next: found.length > page.length ? toChatThreadCursor(page.at(-1)!) : null,
            };
        });
    }

    /**
     * Posts `text` and returns the message; a repeat returns it again, also once it is trimmed.
     * Locks, in this order, the base, the other base's account against its deletion (direct chat),
     * then the channel; waits for the base and for the channel about a second each at most, and then
     * throws `SERVER_BUSY`. Settles the base without saving it when the kind has `requires`.
     *
     * Also throws `INVALID_CHAT_TEXT` for a text that is blank once trimmed or has a NUL or half of
     * a surrogate pair, `CHAT_TEXT_TOO_LONG` above `maxLength` code points,
     * `CHAT_REQUIREMENTS_NOT_MET` for a base without what `requires` asks, `CHAT_RATE_LIMITED`
     * within `postIntervalSeconds` of the base's last post in the channel, and, for a direct thread,
     * `WRONG_WORLD` when the other base has another home world and `CANNOT_MESSAGE` when its account
     * was deleted or the date of its deletion has come.
     */
    postMessage(
        accountId: string,
        baseId: string,
        address: ChatAddress,
        sent: string
    ): Promise<ChatMessageView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            const { bases, chat } = repositories;
            const base = requireOwnedBase(await bases.findIdentity(baseId), accountId);
            const settings = getChatSettings(this.pack, address.kind);
            const text = chatText(settings, sent);

            const channel = await this.lockedChannel(repositories, base, address);
            const now = this.clock.now();
            await this.requireRequirements(repositories, base.id, settings, now);
            const author = await this.author(repositories, base.id);

            const key = chatChannelKey(channel);
            const seq = await chat.advance(channel, now);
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

    /**
     * Marks the messages through `seq`, or through the newest if that is lower, as read by the
     * base, and returns where it stands now. A mark never goes back, so this may be sent twice, or
     * out of order. Locks no base, no alliance, and the channel only for a base's first mark, for
     * key share. It holds off the deletion of the base's account, which deletes its marks. In a
     * direct thread without a message it marks nothing.
     *
     * A base that is kicked before the answer is read marks nothing. Throws `SESSION_REVOKED`
     * (`deletion`) when the account was deleted meanwhile.
     */
    markRead(
        accountId: string,
        baseId: string,
        address: ChatAddress,
        seq: number
    ): Promise<ChatChannelSummary> {
        return this.unitOfWork.run(async (repositories) => {
            const { accounts, bases, chat } = repositories;
            const base = requireOwnedBase(await bases.findIdentity(baseId), accountId);
            const settings = getChatSettings(this.pack, address.kind);
            const readable = await this.readableChannel(repositories, base, address);

            if (await accounts.holdOffDeletion(accountId, this.clock.now())) {
                await (readable.channel.kind === "direct"
                    ? chat.markThreadRead(readable.channel, base.id, seq)
                    : chat.markRead(chatChannelKey(readable.channel), base.id, seq));
            } else if (await accounts.isDeleted(accountId)) {
                throw new SessionRevoked("deletion");
            }

            // Reads the membership again: outside by now, this fails, and the mark isn't saved.
            const summary = await findChannelSummary(repositories, base.id, readable, settings);
            if (!summary) {
                throw AllianceErrors.NOT_IN_ALLIANCE();
            }
            return summary;
        });
    }

    /** The channel the base may read, and who to check membership for in the read. */
    private async readableChannel(
        repositories: Repositories,
        base: Identity,
        address: ChatAddress
    ): Promise<ReadableChannel> {
        if (address.kind === "direct") {
            const other = await this.otherBase(repositories, base, address.otherBaseId);
            return { channel: directChannel(base.id, other.id) };
        }

        const own = await findOwnChannel(repositories, base, address.kind);
        if (!own) {
            throw AllianceErrors.NOT_IN_ALLIANCE();
        }
        return own;
    }

    /**
     * The channel the base posts in, with the base locked. That lock is enough for an alliance's
     * channel: whatever takes a base out of its alliance, a disband too, locks that base first, so
     * the base stays a member and the alliance stays until the post commits. For a direct thread,
     * locks the other base's account after it, so that its deletion comes before the post or after
     * it. Never locks the alliance or the other base, which many posters would share: Postgres
     * lets new share locks pass a waiting save or kick, so posts could hold it up without end.
     */
    private async lockedChannel(
        repositories: Repositories,
        base: Identity,
        address: ChatAddress
    ): Promise<ChatChannel> {
        const { accounts, alliances, bases } = repositories;
        if (address.kind === "world") {
            await bases.lockForPost(base.id);
            return { kind: "world", worldId: base.homeWorldId };
        }
        if (address.kind === "alliance") {
            await bases.lockForPost(base.id);
            const allianceId = await alliances.allianceOf(base.id);
            if (!allianceId) {
                throw AllianceErrors.NOT_IN_ALLIANCE();
            }
            return { kind: "alliance", allianceId };
        }

        const other = await this.otherBase(repositories, base, address.otherBaseId);
        // A base's home world never changes, so this needs no lock.
        if (other.homeWorldId !== base.homeWorldId) {
            throw ChatErrors.WRONG_WORLD("the other base is in another world");
        }
        await bases.lockForPost(base.id);
        if (!(await accounts.holdOffDeletion(other.accountId, this.clock.now()))) {
            throw ChatErrors.CANNOT_MESSAGE("the other base takes no messages");
        }
        return directChannel(base.id, other.id);
    }

    /** The other base of a direct thread, with its id as it is stored. */
    private async otherBase(
        { bases }: Repositories,
        base: Identity,
        otherBaseId: string
    ): Promise<Identity> {
        const other = await bases.findIdentity(otherBaseId);
        if (!other) {
            throw ChatErrors.UNKNOWN_BASE(`unknown base "${otherBaseId}"`);
        }
        if (other.id === base.id) {
            throw ChatErrors.INVALID_RECIPIENT("a base can't message itself");
        }
        return other;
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
