import type { ContentPack, LiveMessage, Repositories } from "@4x-engine/core";

import {
    toAllianceAnnouncementCursor,
    toAllianceAnnouncementView,
} from "../alliance-announcement/alliance-announcement-view.js";
import { toAllianceMemberView } from "../alliance/alliance-view.js";
import type { DomainEventBus, ListenerContext } from "../domain-event/domain-event-bus.js";
import { toProfileView } from "../profile/profile-view.js";
import { toRallyViews } from "../rally/rally-view.js";
import type { LivePublisher } from "./live-publisher.js";
import { allianceTopic, membershipTopic } from "./live-topics.js";
import { toRallyCursor } from "./live-view.js";

/**
 * The audience of a disband: later than every version, so that every server reads the roster
 * again, finds the alliance gone and lets go of its sockets.
 */
export const DISBANDED_AUDIENCE = Number.MAX_SAFE_INTEGER;

/** The types of the messages on an alliance's topic and a base's membership topic. */
export const AllianceFeedTypes = {
    MEMBER_JOINED: "member.joined",
    MEMBER_LEFT: "member.left",
    ANNOUNCEMENT_POSTED: "announcement.posted",
    RALLY_CREATED: "rally.created",
    /** For the servers only: they let go of the alliance's sockets. */
    DISBANDED: "alliance.disbanded",
    /** For the servers only, on a membership topic: the base's alliance changed. */
    MEMBERSHIP_CHANGED: "membership.changed",
    // New alliance gifts (#213) come here as "gift.sent", a courier built by the serializer of
    // the gifts route, with the cursor of its `?after=`, published like an announcement.
} as const;

/**
 * Puts the alliance feed on the live relay: a courier of each new announcement, member who joined
 * or left, and rally, built by the serializer of its HTTP route, after the action commits. Every
 * message carries the alliance's membership version as its audience: a server passes it on only
 * to the sockets of bases that are members at that version or later (see docs/live-updates.md). So
 * the listeners read in the action's transaction, which holds the alliance's row: no later change
 * of the members can commit before them.
 *
 * A courier is the same for every member. Once players can block each other (#157), the servers
 * skip the sockets of those who blocked its author, as for chat.
 */
export function listenForLiveAlliance(
    domainEvents: DomainEventBus,
    publisher: LivePublisher,
    pack: ContentPack
): void {
    domainEvents.listen("alliance.member-joined", async ({ payload }, context) => {
        const { alliances, bases } = context.repositories;
        const { allianceId, baseId } = payload;
        const alliance = await alliances.findById(allianceId);
        const member = alliance?.members.find((candidate) => candidate.baseId === baseId);
        const [base] = await bases.profilesByIds([baseId]);
        const version = await membershipVersionOf(context.repositories, allianceId);
        if (!alliance || !member || !base || version === null) {
            return;
        }

        publishToAlliance(publisher, context, allianceId, {
            type: AllianceFeedTypes.MEMBER_JOINED,
            cursor: version,
            audience: version,
            data: toAllianceMemberView(member, toProfileView(pack, base, alliance.tag)),
        });
        publisher.publishAfterCommit(context, membershipTopic(baseId), {
            type: AllianceFeedTypes.MEMBERSHIP_CHANGED,
            cursor: version,
        });
    });

    domainEvents.listen("alliance.member-left", async ({ payload }, context) => {
        const { allianceId, baseId } = payload;
        const alliance = await context.repositories.alliances.findById(allianceId);
        const version = await membershipVersionOf(context.repositories, allianceId);
        if (!alliance || version === null) {
            return;
        }

        // The roster route has nothing of a member who is gone: who it was, and who leads now,
        // since a leader who leaves hands over.
        publishToAlliance(publisher, context, allianceId, {
            type: AllianceFeedTypes.MEMBER_LEFT,
            cursor: version,
            audience: version,
            data: { baseId, leaderBaseId: alliance.leaderBaseId },
        });
    });

    domainEvents.listen("alliance.disbanded", ({ payload }, context) => {
        publishToAlliance(publisher, context, payload.allianceId, {
            type: AllianceFeedTypes.DISBANDED,
            cursor: payload.at.toISOString(),
            audience: DISBANDED_AUDIENCE,
        });
    });

    domainEvents.listen("alliance.announcement-posted", async ({ payload }, context) => {
        const { allianceId, announcementId } = payload;
        const announcement =
            await context.repositories.allianceAnnouncements.findById(announcementId);
        const version = await membershipVersionOf(context.repositories, allianceId);
        if (!announcement || version === null) {
            return;
        }

        publishToAlliance(publisher, context, allianceId, {
            type: AllianceFeedTypes.ANNOUNCEMENT_POSTED,
            cursor: toAllianceAnnouncementCursor(announcement),
            audience: version,
            data: toAllianceAnnouncementView(announcement),
        });
    });

    // A rally starts with its leader's march, which holds the alliance's row while it goes.
    domainEvents.listen("march.dispatched", async ({ payload }, context) => {
        if (!payload.rally?.leads) {
            return;
        }
        const [rally] = await context.repositories.rallies.findByIds([payload.rally.id]);
        if (!rally) {
            return;
        }
        const startedAt = rally.leader.startedAt;
        const [view] = await toRallyViews(context.repositories, [rally], startedAt);
        const version = await membershipVersionOf(context.repositories, rally.allianceId);
        if (!view || version === null) {
            return;
        }

        publishToAlliance(publisher, context, rally.allianceId, {
            type: AllianceFeedTypes.RALLY_CREATED,
            cursor: toRallyCursor({ startedAt, id: rally.id }),
            audience: version,
            data: view,
        });
    });
}

/**
 * A message on an alliance's topic. It must carry its audience, the membership version it was
 * published at: a server can't tell which members may read a message without one, and drops it
 * (see LiveAlliances). Live chat in an alliance (#190) publishes there too, with this.
 */
export type AllianceFeedMessage = LiveMessage & { audience: number };

/** Publishes `message` on the alliance's topic after the commit of the work of `context`. */
export function publishToAlliance(
    publisher: LivePublisher,
    context: Pick<ListenerContext, "afterCommit">,
    allianceId: string,
    message: AllianceFeedMessage
): void {
    publisher.publishAfterCommit(context, allianceTopic(allianceId), message);
}

async function membershipVersionOf(
    repositories: Repositories,
    allianceId: string
): Promise<number | null> {
    return (await repositories.alliances.rosterOf(allianceId))?.membershipVersion ?? null;
}
