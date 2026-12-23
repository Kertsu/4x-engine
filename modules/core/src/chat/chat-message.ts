import type { Base } from "../base/base.js";
import { isPurchaseLocked } from "../base/purchase-requirements.js";
import type { ContentPack } from "../content/content-pack.js";
import { addSeconds, compareDates, MS_PER_SECOND } from "../shared/time.js";
import type { ChatSettings } from "./chat-channel.js";
import { ChatErrors } from "./chat-errors.js";

/** The author as the message shows them, kept as it was when they posted. */
export type ChatAuthor = {
    name: string;
    avatar: string;
    frame: string | null;
    allianceTag: string | null;
    /** The VIP level they had; absent when the pack didn't make levels public then. */
    vipLevel?: number;
};

/** A message a base posted. `seq` counts up from 1 in its channel, without gaps. */
export type ChatMessage = {
    id: string;
    channelKey: string;
    seq: number;
    kind: "text";
    authorBaseId: string;
    author: ChatAuthor;
    text: string;
    postedAt: Date;
};

/**
 * What a message shows nothing with: white space, characters that are never drawn, such as a zero
 * width space or a Hangul filler, and control and format characters.
 */
/** Half of a surrogate pair: with `u`, one on its own is a code point of the category Cs. */
const HALF_PAIR = /\p{Cs}/u;

const INVISIBLE_ONLY = /^[\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}]*$/u;

/**
 * The text a player sent, trimmed. Throws `INVALID_CHAT_TEXT` for a text with a NUL or half of
 * a surrogate pair (the database can't store either), or one that shows nothing once trimmed;
 * `CHAT_TEXT_TOO_LONG` above `maxLength` code points.
 */
export function chatText({ maxLength }: ChatSettings, sent: string): string {
    if (sent.includes("\0") || HALF_PAIR.test(sent)) {
        throw ChatErrors.INVALID_CHAT_TEXT("the text has a NUL or half of a surrogate pair");
    }
    const text = sent.trim();

    let length = 0;
    for (const _ of text) {
        length += 1;
        if (length > maxLength) {
            throw ChatErrors.CHAT_TEXT_TOO_LONG(`at most ${maxLength} characters`);
        }
    }
    if (INVISIBLE_ONLY.test(text)) {
        throw ChatErrors.INVALID_CHAT_TEXT("the text is blank");
    }

    return text;
}

/**
 * Throws `CHAT_REQUIREMENTS_NOT_MET` unless the base, settled to now, has what the channel's kind
 * requires for posting.
 */
export function requireChatRequirements(
    pack: ContentPack,
    { requires }: ChatSettings,
    settled: Pick<Base, "buildings" | "research" | "vipPoints">
): void {
    if (isPurchaseLocked(pack, settled, requires)) {
        throw ChatErrors.CHAT_REQUIREMENTS_NOT_MET("the base can't post here yet");
    }
}

/**
 * Throws `CHAT_RATE_LIMITED`, with when it may post again, while the base's last post in the
 * channel and `now` are less than `postIntervalSeconds` apart. Each time is that of the server that
 * took it, so a server whose clock is off shortens or lengthens the wait by the difference. A last
 * post stored by a clock far ahead holds the base back only near that time: once, for up to twice
 * the interval.
 */
export function requirePostInterval(
    { postIntervalSeconds }: ChatSettings,
    lastPostedAt: Date | null,
    now: Date
): void {
    if (
        !lastPostedAt ||
        Math.abs(compareDates(now, lastPostedAt)) >= postIntervalSeconds * MS_PER_SECOND
    ) {
        return;
    }

    throw ChatErrors.CHAT_RATE_LIMITED(
        `until ${addSeconds(lastPostedAt, postIntervalSeconds).toISOString()}`
    );
}
