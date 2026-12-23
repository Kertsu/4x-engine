import {
    AllianceFeedTypes,
    allianceTopic,
    DISBANDED_AUDIENCE,
    membershipTopic,
    type LiveAllianceView,
    type LiveService,
} from "@4x-engine/application";
import { MS_PER_SECOND, type LiveEnvelope, type LiveRelay } from "@4x-engine/core";

import { LiveCloseCodes } from "./live-close-codes.js";
import type { LiveConnection } from "./live-connection.js";
import { LiveReadQueue } from "./live-read-queue.js";
import { LiveRetry } from "./live-retry.js";

/**
 * What it reads from the database: never once per socket and message. Give it services whose
 * unit of work is the background's one at a time, so that these reads leave the rest of the pool
 * to requests.
 */
export type LiveAllianceReads = Pick<LiveService, "allianceFeedOf" | "alliancesOf" | "rosterOf">;

/**
 * What a connecting socket waits for. Give it the request's services: background work may take
 * minutes, and no hello should wait for its turn behind that.
 */
export type LiveConnectReads = Pick<LiveService, "alliancesOf" | "hello">;

/** Message types on an alliance's topic that only the servers read. */
const SERVER_ONLY_TYPES: ReadonlySet<string> = new Set([AllianceFeedTypes.DISBANDED]);

/**
 * How long the sockets of a base whose alliance changed wait before each new read of it after one
 * failed. After the last they close with 1013, and their clients connect again.
 */
const RETRY_PAUSES_MS: ReadonlyArray<number> = [1, 2, 4].map((seconds) => seconds * MS_PER_SECOND);

/** How often a connecting socket reads its hello, while newer notices overtake it, before it closes. */
const MAX_HELLO_READS = 3;

/** One socket, and the alliance it follows. */
type Follower = {
    connection: LiveConnection;
    baseId: string;
    allianceId: string | null;
    /** Whether its hello isn't said yet. Until then its connect alone decides what it follows. */
    connecting: boolean;
    /**
     * Whether its client was told of `allianceId`. That takes a read which began after the socket
     * followed the alliance, so that nothing falls between the two.
     */
    told: boolean;
    /** Messages of the alliance that came before its client was told of it, and go out after. */
    held: Array<object>;
};

/** The sockets of one base on this server, and the reads of its alliance. */
type BaseFollowers = {
    baseId: string;
    followers: Set<Follower>;
    unsubscribe: () => void;
    /**
     * Rises with each notice that its alliance changed, and when that may have happened unheard. A
     * read that began before may be out of date, and isn't used.
     */
    changes: number;
    /** Whether its alliance is being read, until a read is up to date or fails. */
    reading: boolean;
    /** Reads that failed since the last that worked. */
    failures: number;
    /** The next read after a failure, while it waits for its pause. */
    retry: NodeJS.Timeout | null;
};

/** The members of an alliance at a membership version, as this server last read them. */
type Roster = { version: number; baseIds: ReadonlySet<string> };

/** The sockets on this server that follow one alliance, and its messages, one after the other. */
type Feed = {
    allianceId: string;
    followers: Set<Follower>;
    unsubscribe: () => void;
    queue: Promise<void>;
    /** Null until read. */
    roster: Roster | null;
    /**
     * The newest version at which a follower was known to be a member: an older roster can't tell
     * who left.
     */
    newestSince: number;
};

/**
 * The alliance feeds of this server's sockets. Each socket follows the alliance its base is in:
 * from connect, and when a membership topic says the base's alliance changed, the server reads it
 * again and tells the socket `{ type: "alliance", alliance }`.
 *
 * A socket first follows an alliance, then the server reads where the base is and how far the feed
 * has come, and only then does the client hear of it, in its hello or in place. So a base that
 * leaves, or an alliance that disbands, in between is either in that read or in a message the
 * server gets, whichever server it happened on, and so is every item of the feed.
 *
 * The server listens to an alliance's topic once, for all its sockets of that alliance. A message
 * carries the membership version it was published at as its audience; the server passes it on only
 * to the sockets of bases in its roster at that version or later, and reads the roster again only
 * when a message or a socket is newer than the one it has. So it reads once per change of the
 * members, not per message, and a member who was kicked gets nothing published after the kick,
 * even when the kick's own message comes later, from another server, or not at all: it lets go of
 * such a socket and tells it `{ type: "alliance", alliance: null }`.
 *
 * Its reads go one at a time for the whole server, but for those of a connect. A message it can't
 * check is dropped: its sockets get `resync`, and because it may have told of a kick or the disband,
 * the server checks where their bases are, as it does for every base after messages were missed.
 * That check is one read for all of them, tried again as one until it works: most of them are
 * where they were, so it closes no socket. Only a base that is known to have moved is read on its
 * own, and its sockets close with 1013 when that keeps failing, so none stays on the wrong feed.
 */
export class LiveAlliances {
    private readonly bases = new Map<string, BaseFollowers>();
    private readonly feeds = new Map<string, Feed>();
    private readonly queue = new LiveReadQueue();
    /** The bases whose alliance may have changed unheard: one read will tell of all of them. */
    private readonly unsure = new Set<string>();
    /** Whether they are being read, or wait to be read again after a read that failed. */
    private checking = false;
    private readonly checkRetry = new LiveRetry();
    private closed = false;

    constructor(
        private readonly relay: LiveRelay,
        private readonly connectReads: LiveConnectReads,
        private readonly reads: LiveAllianceReads,
        private readonly onProblem: (problem: string, error?: unknown) => void
    ) {}

    /**
     * Has the socket follow its base's alliance, and its base's membership topic, until it starts
     * to close, and says hello once it does. Takes no turn in the queue of the other reads. Throws
     * when the hello couldn't be read, or newer notices kept overtaking it.
     */
    async open(connection: LiveConnection, baseId: string): Promise<void> {
        const follower: Follower = {
            connection,
            baseId,
            allianceId: null,
            connecting: true,
            told: false,
            held: [],
        };
        const base = this.baseOf(baseId);
        base.followers.add(follower);
        // Not only once it has closed: a client may take long to answer the close, or never do it.
        connection.onEnding(() => this.remove(follower));

        // Where to listen; the hello, read after that, tells whether it is still right.
        const [current] = await this.connectReads.alliancesOf([baseId]);
        if (connection.isEnding) {
            return;
        }
        this.place(follower, current?.allianceId ?? null, current?.membershipVersion);

        for (let read = 0; read < MAX_HELLO_READS; read += 1) {
            const { changes } = base;
            const hello = await this.connectReads.hello(baseId);
            if (connection.isEnding) {
                return;
            }
            if (changes !== base.changes) {
                continue;
            }

            const { alliance } = hello;
            const moved = this.place(follower, alliance?.id ?? null, alliance?.feedCursor.members);
            if (!moved || !alliance) {
                follower.connecting = false;
                connection.open(hello);
                this.release(follower);
                return;
            }
        }
        throw new Error("the live alliance kept changing while opening the socket");
    }

    /** Messages may have been lost, those of joins and disbands too. */
    missed(): void {
        this.check(this.bases.keys());
    }

    /**
     * Stops listening to every topic, drops the reads that wait, for their pause or for another
     * read, and resolves once the one in progress ended, whose result nobody uses. That may take as
     * long as the background work it waits behind. May be called again, to wait.
     */
    async stop(): Promise<void> {
        this.closed = true;
        for (const base of this.bases.values()) {
            base.unsubscribe();
            this.cancelRetry(base);
        }
        for (const feed of this.feeds.values()) {
            feed.unsubscribe();
        }
        this.bases.clear();
        this.feeds.clear();
        this.unsure.clear();
        this.checkRetry.end();
        await this.queue.stop();
    }

    private baseOf(baseId: string): BaseFollowers {
        const existing = this.bases.get(baseId);
        if (existing) {
            return existing;
        }

        const base: BaseFollowers = {
            baseId,
            followers: new Set(),
            unsubscribe: () => {},
            changes: 0,
            reading: false,
            failures: 0,
            retry: null,
        };
        base.unsubscribe = this.relay.subscribe(membershipTopic(baseId), () => {
            base.changes += 1;
            this.refresh(base);
        });
        this.bases.set(baseId, base);
        return base;
    }

    private isCurrent(base: BaseFollowers): boolean {
        return this.bases.get(base.baseId) === base;
    }

    /**
     * The alliances of the bases may have changed unheard: reads which they are in, in one read for
     * all that wait for it, also for a new try after one that failed.
     */
    private check(baseIds: Iterable<string>): void {
        for (const baseId of baseIds) {
            const base = this.bases.get(baseId);
            if (base) {
                base.changes += 1;
                this.unsure.add(baseId);
            }
        }
        if (!this.checking) {
            void this.checkUntilSure();
        }
    }

    /**
     * Checks until no base is unsure, waiting longer after each read that fails. The sockets stay
     * open meanwhile: they get nothing they may not, since each message is checked on its own.
     */
    private async checkUntilSure(): Promise<void> {
        this.checking = true;
        while (this.unsure.size > 0) {
            try {
                await this.checkUnsure();
                this.checkRetry.worked();
            } catch (error) {
                if (this.closed) {
                    break;
                }
                const waitMs = this.checkRetry.failed();
                this.onProblem(
                    `couldn't read the alliances of live sockets; tries again in ${waitMs} ms`,
                    error
                );
                await this.checkRetry.wait(waitMs);
            }
        }
        this.checking = false;
    }

    /**
     * Reads the alliances of the unsure bases, and reads each base again whose sockets are
     * elsewhere. Throws what the read throws; the bases are unsure still then.
     */
    private async checkUnsure(): Promise<void> {
        let baseIds: Array<string> = [];
        const currents = await this.queue.run(async () => {
            // Those that still have a socket here. One that is unsure again from now on needs
            // another read.
            baseIds = [...this.unsure].filter((baseId) => this.bases.has(baseId));
            this.unsure.clear();
            try {
                return baseIds.length > 0 ? await this.reads.alliancesOf(baseIds) : [];
            } catch (error) {
                for (const baseId of baseIds) {
                    this.unsure.add(baseId);
                }
                throw error;
            }
        });
        const allianceOf = new Map(currents.map((one) => [one.baseId, one.allianceId]));

        for (const baseId of baseIds) {
            const base = this.bases.get(baseId);
            // One that is read already, or waits for a pause, goes on as it does.
            if (!base || base.reading || base.retry) {
                continue;
            }
            const allianceId = allianceOf.get(baseId) ?? null;
            const isElsewhere = (one: Follower) => !one.connecting && one.allianceId !== allianceId;
            if ([...base.followers].some(isElsewhere)) {
                void this.readAgain(base);
            }
        }
    }

    /** The base's alliance changed: reads it again, now and with retries afresh. */
    private refresh(base: BaseFollowers): void {
        this.cancelRetry(base);
        base.failures = 0;
        if (!base.reading) {
            void this.readAgain(base);
        }
    }

    /**
     * Reads the base's alliance until a read is up to date and its sockets were told of it. When a
     * read fails, they get `resync` and it reads again after a pause.
     */
    private async readAgain(base: BaseFollowers): Promise<void> {
        base.reading = true;
        try {
            let settled = false;
            while (!settled) {
                let changes = base.changes;
                const alliance = await this.queue.run(() => {
                    changes = base.changes;
                    return this.reads.allianceFeedOf(base.baseId);
                });
                if (!this.isCurrent(base)) {
                    return;
                }
                settled = changes === base.changes && this.updateFollowers(base, alliance);
            }
            base.failures = 0;
        } catch (error) {
            if (this.isCurrent(base)) {
                this.onProblem("couldn't read the alliance of a live socket's base", error);
                this.retryLater(base);
            }
        } finally {
            base.reading = false;
        }
    }

    /**
     * Its sockets may follow the wrong alliance, or none: tells them to read again, and reads the
     * base's alliance again after a pause. After the last pause, closes them with 1013.
     */
    private retryLater(base: BaseFollowers): void {
        if (base.failures >= RETRY_PAUSES_MS.length) {
            this.onProblem(
                "gave up reading the alliance of a live socket's base; closing its sockets"
            );
            for (const follower of base.followers) {
                follower.connection.close(LiveCloseCodes.TRY_AGAIN_LATER, "try again later");
            }
            return;
        }

        for (const follower of base.followers) {
            follower.connection.resync();
        }
        if (!this.isCurrent(base)) {
            // That dropped its last socket, whose client reads too slowly.
            return;
        }
        const pauseMs = RETRY_PAUSES_MS[base.failures];
        base.failures += 1;
        base.retry = setTimeout(() => {
            base.retry = null;
            void this.readAgain(base);
        }, pauseMs).unref();
    }

    private cancelRetry(base: BaseFollowers): void {
        if (base.retry) {
            clearTimeout(base.retry);
            base.retry = null;
        }
    }

    /**
     * Moves the base's sockets to the alliance a read found, and tells those that followed it
     * before the read began. Returns whether that is all of them: what happened since the read may
     * have been missed by one that follows it only now, so that takes another read.
     */
    private updateFollowers(base: BaseFollowers, alliance: LiveAllianceView | null): boolean {
        let settled = true;
        for (const follower of base.followers) {
            if (follower.connecting) {
                continue;
            }
            const moved = this.place(follower, alliance?.id ?? null, alliance?.feedCursor.members);
            if (moved && alliance) {
                settled = false;
            } else if (!follower.told) {
                this.tell(follower, alliance);
            }
        }
        return settled;
    }

    /**
     * Has the socket follow the alliance, or none, where its base was at membership version
     * `since`. Returns whether that is another than before, which its client isn't told yet.
     */
    private place(follower: Follower, allianceId: string | null, since = 0): boolean {
        const moved = follower.allianceId !== allianceId;
        if (moved) {
            this.unfollow(follower);
        }
        if (allianceId !== null) {
            const feed = this.feedOf(allianceId);
            follower.allianceId = allianceId;
            feed.followers.add(follower);
            feed.newestSince = Math.max(feed.newestSince, since);
        }
        return moved;
    }

    /** Tells the client which alliance its socket follows now, and what came meanwhile. */
    private tell(follower: Follower, alliance: LiveAllianceView | null): void {
        follower.connection.send({ type: "alliance", alliance });
        this.release(follower);
    }

    /** The client knows the alliance now: sends what was held until then. */
    private release(follower: Follower): void {
        const { held } = follower;
        follower.told = true;
        follower.held = [];
        for (const message of held) {
            follower.connection.send(message);
        }
    }

    private unfollow(follower: Follower): void {
        const feed = follower.allianceId === null ? undefined : this.feeds.get(follower.allianceId);
        follower.allianceId = null;
        follower.told = false;
        follower.held = [];
        if (!feed) {
            return;
        }
        feed.followers.delete(follower);
        if (feed.followers.size === 0) {
            feed.unsubscribe();
            this.feeds.delete(feed.allianceId);
        }
    }

    private remove(follower: Follower): void {
        this.unfollow(follower);
        const base = this.bases.get(follower.baseId);
        if (!base) {
            return;
        }
        base.followers.delete(follower);
        if (base.followers.size === 0) {
            base.unsubscribe();
            this.cancelRetry(base);
            this.bases.delete(follower.baseId);
        }
    }

    private feedOf(allianceId: string): Feed {
        const existing = this.feeds.get(allianceId);
        if (existing) {
            return existing;
        }

        const feed: Feed = {
            allianceId,
            followers: new Set(),
            unsubscribe: () => {},
            queue: Promise.resolve(),
            roster: null,
            newestSince: 0,
        };
        feed.unsubscribe = this.relay.subscribe(allianceTopic(allianceId), (envelope) => {
            // One after the other, so that a message that waits for the roster keeps its place.
            feed.queue = feed.queue
                .then(() => this.deliver(feed, envelope))
                .catch((error: unknown) => this.onProblem("a live alliance message failed", error));
        });
        this.feeds.set(allianceId, feed);
        return feed;
    }

    /**
     * Passes the message on to the followers whose base is in the roster at its audience or
     * later, and lets go of the others. A message it can't check against a roster is dropped.
     */
    private async deliver(feed: Feed, envelope: LiveEnvelope): Promise<void> {
        const isCurrent = () => this.feeds.get(feed.allianceId) === feed;
        if (!isCurrent()) {
            return;
        }
        const { audience, ...message } = envelope;
        if (audience === undefined) {
            // A bug of its publisher: nobody can tell who may read it.
            this.onProblem(`a live message of type ${message.type} on an alliance has no audience`);
            this.dropped(feed);
            return;
        }

        try {
            // A base may join while the roster is read, which then can't tell of it.
            for (let read = 0; read < 2 && !rosterAt(feed, audience); read += 1) {
                feed.roster = await this.readRoster(feed.allianceId);
            }
        } catch (error) {
            if (isCurrent()) {
                this.onProblem("couldn't read the members of an alliance for its live feed", error);
            }
        }
        if (!isCurrent()) {
            return;
        }
        const roster = rosterAt(feed, audience);
        if (!roster) {
            this.dropped(feed);
            return;
        }

        // Deleting from a set while iterating it skips nothing that is left.
        for (const follower of feed.followers) {
            if (!roster.baseIds.has(follower.baseId)) {
                this.unfollow(follower);
                if (!follower.connecting) {
                    this.tell(follower, null);
                }
            } else if (SERVER_ONLY_TYPES.has(message.type)) {
                continue;
            } else if (follower.told) {
                follower.connection.send(message);
            } else {
                follower.held.push(message);
            }
        }
    }

    /**
     * A message of the feed was dropped: its followers read again, within their limit. It may have
     * told that some of them left, so their bases are checked.
     */
    private dropped(feed: Feed): void {
        const baseIds = [...feed.followers].map(({ baseId }) => baseId);
        for (const follower of feed.followers) {
            follower.connection.resync();
        }
        this.check(baseIds);
    }

    /** The roster now. An alliance that is gone has nobody in it. */
    private async readRoster(allianceId: string): Promise<Roster> {
        const read = await this.queue.run(() => this.reads.rosterOf(allianceId));
        return read
            ? { version: read.membershipVersion, baseIds: new Set(read.baseIds) }
            : { version: DISBANDED_AUDIENCE, baseIds: new Set() };
    }
}

/** The feed's roster, if it is of `audience` or later and no older than its followers. */
function rosterAt({ roster, newestSince }: Feed, audience: number): Roster | null {
    return roster && roster.version >= Math.max(audience, newestSince) ? roster : null;
}
