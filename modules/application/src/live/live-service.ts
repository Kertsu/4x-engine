import {
    CommonErrors,
    liveTicketExpiresAt,
    SessionRevoked,
    type AllianceRoster,
    type Clock,
    type CurrentAlliance,
    type LiveTicket,
    type Repositories,
    type SignedAccount,
    type UnitOfWork,
    type VerifiedAccess,
} from "@4x-engine/core";

import { toAllianceAnnouncementCursor } from "../alliance-announcement/alliance-announcement-view.js";
import { requireOwnedBase } from "../base/base-settlement.js";
import type { EndedSession } from "./live-session-ends.js";
import { hashOfLiveTicket, type LiveTickets } from "./live-tickets.js";
import { toLiveHello, type LiveAllianceView, type LiveHello } from "./live-view.js";

/** What a client opens the live socket with when it can't send a bearer header. */
export type LiveTicketView = { ticket: string; expiresAt: Date };

/**
 * Responsible for who may open the live socket, for which base, and what it says first. The
 * sockets themselves belong to the API.
 */
export class LiveService {
    constructor(
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly tickets: LiveTickets
    ) {}

    /**
     * A single-use ticket for the caller's account and session, which works for 30 seconds and
     * never past the caller's access token. Any server of the same database takes it.
     */
    async issueTicket(caller: VerifiedAccess): Promise<LiveTicketView> {
        const expiresAt = liveTicketExpiresAt(this.clock.now(), caller.expiresAt);
        const { ticket, hash } = this.tickets.issue(caller.accountId, expiresAt);

        await this.unitOfWork.run(({ liveTickets }) =>
            liveTickets.create({
                hash,
                accountId: caller.accountId,
                sessionId: caller.sessionId,
                expiresAt,
                accessExpiresAt: caller.expiresAt,
            })
        );

        return { ticket, expiresAt };
    }

    /**
     * The account a genuine ticket was issued to, and whether its time is up, from its signature
     * alone (see `LiveTickets.signedAccountOf`): null for one made up or changed. It decides no
     * access, only whose budget a connect uses.
     */
    signedAccountOf(ticket: string): SignedAccount | null {
        return this.tickets.signedAccountOf(ticket);
    }

    /**
     * Spends every ticket of `tickets` that exists, expired or not, in one statement, so a ticket
     * opens one socket at most, also when two servers get it at once. Returns the ticket that
     * still worked when `tickets` is exactly one such, and null otherwise.
     */
    async spendTickets(tickets: ReadonlyArray<string>): Promise<LiveTicket | null> {
        const now = this.clock.now();
        const working = await this.unitOfWork.run(({ liveTickets }) =>
            liveTickets.redeem(tickets.map(hashOfLiveTicket), now)
        );

        return tickets.length === 1 && working.length === 1 ? working[0] : null;
    }

    /**
     * Who a ticket that `spendTickets` returned was issued to, with the expiry of their access
     * token. Throws `UNAUTHORIZED` for null, and `SESSION_REVOKED` when its session has ended
     * since: the session is read again.
     */
    async accessOf(ticket: LiveTicket | null): Promise<VerifiedAccess> {
        const session =
            ticket &&
            (await this.unitOfWork.run(({ sessions }) => sessions.findById(ticket.sessionId)));

        if (!ticket || session?.accountId !== ticket.accountId) {
            throw CommonErrors.UNAUTHORIZED("send one ticket that is unspent and unexpired");
        }
        if (session.revokeReason) {
            throw new SessionRevoked(session.revokeReason);
        }

        return {
            accountId: ticket.accountId,
            sessionId: ticket.sessionId,
            expiresAt: ticket.accessExpiresAt,
        };
    }

    /** Throws `NOT_FOUND` unless the base exists and belongs to the account. */
    async requireOwnBase(accountId: string, baseId: string): Promise<void> {
        requireOwnedBase(
            await this.unitOfWork.run(({ bases }) => bases.findIdentity(baseId)),
            accountId
        );
    }

    /**
     * Where the topics of a base's socket stand now. Read after the socket subscribed, so that
     * nothing falls between the two. Throws `NOT_FOUND` when the base is gone.
     */
    hello(baseId: string): Promise<LiveHello> {
        return this.unitOfWork.run(async (repositories) => {
            const base = await repositories.bases.findVersion(baseId);
            if (!base) {
                throw CommonErrors.NOT_FOUND("base not found");
            }

            return toLiveHello(
                base,
                await repositories.reports.inbox(baseId),
                await allianceFeedOf(repositories, baseId)
            );
        });
    }

    /**
     * Those of the sessions that have ended, with why, in one read that takes no work lock, as
     * the check of a request's session does. A session that is gone ended with its account's
     * deletion: only that deletes the row of a session whose access token may still work.
     */
    async endedSessions(sessionIds: ReadonlyArray<string>): Promise<Array<EndedSession>> {
        const found = await this.unitOfWork.runWithoutWorkLock(({ sessions }) =>
            sessions.listByIds(sessionIds)
        );
        const reasons = new Map(found.map((session) => [session.id, session.revokeReason]));

        return sessionIds.flatMap((sessionId) => {
            const reason = reasons.has(sessionId) ? reasons.get(sessionId) : "deletion";
            return reason ? [{ sessionId, reason }] : [];
        });
    }

    /** The alliance the base is in now and where its feed stands, or null when it is in none. */
    allianceFeedOf(baseId: string): Promise<LiveAllianceView | null> {
        return this.unitOfWork.run((repositories) => allianceFeedOf(repositories, baseId));
    }

    /** The alliance each of the bases is in now, with its membership version, in one read. */
    alliancesOf(baseIds: ReadonlyArray<string>): Promise<Array<CurrentAlliance>> {
        return this.unitOfWork.run(({ alliances }) => alliances.currentAlliances(baseIds));
    }

    /** The members of the alliance now and its membership version, or null once it is gone. */
    rosterOf(allianceId: string): Promise<AllianceRoster | null> {
        return this.unitOfWork.run(({ alliances }) => alliances.rosterOf(allianceId));
    }

    /** How long until `at` by the server's clock; 0 when it has passed. */
    millisecondsUntil(at: Date): number {
        return Math.max(0, at.getTime() - this.clock.now().getTime());
    }
}

/** Where the feed of the base's alliance stands; null when it is in none. */
async function allianceFeedOf(
    { alliances, allianceAnnouncements }: Repositories,
    baseId: string
): Promise<LiveAllianceView | null> {
    const [current] = await alliances.currentAlliances([baseId]);
    if (!current) {
        return null;
    }

    const { allianceId } = current;
    const announcement = await allianceAnnouncements.findLatestCursor(allianceId);
    return {
        id: allianceId,
        feedCursor: {
            members: current.membershipVersion,
            announcements: announcement && toAllianceAnnouncementCursor(announcement),
            rallies: current.ralliesStarted,
        },
    };
}
