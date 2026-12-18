import {
    MS_PER_SECOND,
    type LiveEnvelope,
    type LiveMessage,
    type LiveRelay,
} from "@4x-engine/core";
import { Client, DatabaseError } from "pg";

/** The one channel every server listens on; each passes on only the topics its sockets want. */
export const LIVE_CHANNEL = "live_updates";

/** How the relay's connection names itself in `pg_stat_activity`. */
export const LIVE_RELAY_APPLICATION_NAME = "4x-engine live relay";

/**
 * Postgres refuses a payload of 8000 bytes or more. A message over this many bytes goes out as a
 * doorbell, without its `data`, and the client fetches the rest.
 */
export const MAX_LIVE_PAYLOAD_BYTES = 7000;

/** Messages waiting to be sent at most; more are dropped, so a slow database can't fill memory. */
const MAX_PENDING_PUBLISHES = 1000;

/**
 * What a relay sends on the channel after it dropped messages: every server, the sender too, tells
 * its subscribers that messages were missed. No envelope looks like it.
 */
const MISSED_NOTICE = JSON.stringify({ missed: true });

/** The shortest time between two calls of an `onMissed` listener, unless configured. */
const DEFAULT_MISSED_INTERVAL_MS = 3 * MS_PER_SECOND;

/** A silent connection is probed after this long, as the pool's are. */
const KEEP_ALIVE_DELAY_MS = 10 * MS_PER_SECOND;

export type PgLiveRelayOptions = {
    /** How long connecting, and each query, may take before the connection counts as lost. */
    timeoutMs: number;
    /** Told what went wrong. The relay has already dealt with it. */
    onProblem: (problem: string, error?: unknown) => void;
    /** How long it waits before the first new try once the connection is lost; default 0.5 s. */
    retryMs?: number;
    /** The longest wait between tries; default 30 s. */
    maxRetryMs?: number;
    /** How often it checks that the connection still answers; default 30 s. */
    heartbeatMs?: number;
    /**
     * The shortest time between two calls of each `onMissed` listener; default 3 s. One that
     * comes sooner is held until then, and those held meanwhile become one.
     */
    missedIntervalMs?: number;
};

/**
 * The live relay on Postgres `LISTEN`/`NOTIFY`. It holds one connection of its own as long as the
 * server runs, outside the pool, because a listening connection is never given back. It listens
 * and sends on it, so publishing takes no connection from requests either.
 *
 * When the connection is lost it tries again, waiting longer each time, and tells `onMissed` once
 * it listens again: whatever was sent meanwhile is gone. It counts every message it drops: without
 * a connection, with a full queue, or when sending fails. Once it can send again, it sends one
 * notice that every server, this one too, passes on to `onMissed`. `LISTEN` needs a session of its own, so the database URL must not go through a pooler
 * in transaction mode.
 */
export class PgLiveRelay implements LiveRelay {
    /** The connection that listens, once it does. */
    private client: Client | null = null;
    /** Connections given up on, so that a second error of one changes nothing. */
    private readonly abandoned = new WeakSet<Client>();
    private readonly subscribers = new Map<string, Set<(envelope: LiveEnvelope) => void>>();
    private readonly missedListeners = new Set<() => void>();
    /** Whether messages to this server may have been lost since the relay last listened. */
    private listeningLost = false;
    /** Messages this relay dropped that no server has been told of yet. */
    private lostMessages = 0;
    /** Whether a full queue was logged since the last notice of lost messages. */
    private fullQueueReported = false;
    /** Whether a notice of lost messages is on its way. */
    private telling = false;
    /** Whether this server's subscribers are owed `missed` since it listens again. */
    private owedHere = false;
    /** When this server's subscribers were last told of missed messages, by `performance.now()`. */
    private toldHereAt = Number.NEGATIVE_INFINITY;
    /** The call of `onMissed` that waits for its interval, if one does. */
    private heldMissedTimer: NodeJS.Timeout | undefined;
    private closed = false;
    private failedTries = 0;
    private pending = 0;
    /** The last query sent on the current connection: the next waits for it, as pg asks. */
    private sending: Promise<void> = Promise.resolve();
    private retryTimer: NodeJS.Timeout | undefined;
    private heartbeatTimer: NodeJS.Timeout | undefined;

    constructor(
        private readonly url: string,
        private readonly options: PgLiveRelayOptions
    ) {}

    /**
     * Connects and listens. Resolves after the first try, whether it worked or not: one that
     * didn't goes on trying in the background, and a server can serve requests meanwhile.
     */
    async start(): Promise<void> {
        const { heartbeatMs = 30 * MS_PER_SECOND } = this.options;
        this.heartbeatTimer = setInterval(() => this.checkConnection(), heartbeatMs).unref();
        await this.connect();
    }

    /**
     * Stops listening and trying, and closes the connection, waiting for that as long as a query
     * may take. Publishing then sends nothing.
     */
    async close(): Promise<void> {
        this.closed = true;
        clearTimeout(this.retryTimer);
        clearInterval(this.heartbeatTimer);
        clearTimeout(this.heldMissedTimer);
        const { client } = this;
        this.client = null;
        if (client) {
            this.abandoned.add(client);
            // No longer than a query may take: a database that stopped answering never ends it.
            let timer: NodeJS.Timeout | undefined;
            await Promise.race([
                client.end().catch(() => {}),
                new Promise((resolve) => (timer = setTimeout(resolve, this.options.timeoutMs))),
            ]);
            clearTimeout(timer);
        }
    }

    async publish(topic: string, message: LiveMessage): Promise<void> {
        const payload = encodeLiveMessage(topic, message);
        if (payload === null) {
            this.options.onProblem(`a live message to ${topic} is too large even without data`);
            this.loseMessage();
            return;
        }
        const { client } = this;
        if (!client) {
            this.loseMessage();
            return;
        }
        if (this.pending >= MAX_PENDING_PUBLISHES) {
            // Once for each time the queue fills, not for every message.
            if (!this.fullQueueReported) {
                this.fullQueueReported = true;
                this.options.onProblem("too many live messages wait to be sent; more are dropped");
            }
            this.loseMessage();
            return;
        }

        this.pending += 1;
        try {
            const sent = await this.send(client, "select pg_notify($1, $2)", [
                LIVE_CHANNEL,
                payload,
            ]);
            // Its connection was given up while it waited, such as by a heartbeat that failed.
            if (!sent) {
                this.loseMessage();
            }
        } catch (error) {
            this.options.onProblem(`a live message to ${topic} wasn't sent`, error);
            // Postgres refused this one message. Anything else leaves the connection in doubt.
            if (!(error instanceof DatabaseError)) {
                this.drop(client, error);
            }
            this.loseMessage();
        } finally {
            this.pending -= 1;
        }
    }

    subscribe(topic: string, receive: (envelope: LiveEnvelope) => void): () => void {
        const receivers = this.subscribers.get(topic) ?? new Set();
        // Wrapped, so the same function subscribed twice gets each message twice and leaves once.
        const receiver = (envelope: LiveEnvelope) => receive(envelope);
        receivers.add(receiver);
        this.subscribers.set(topic, receivers);

        return () => {
            receivers.delete(receiver);
            if (receivers.size === 0 && this.subscribers.get(topic) === receivers) {
                this.subscribers.delete(topic);
            }
        };
    }

    onMissed(missed: () => void): () => void {
        const listener = () => missed();
        this.missedListeners.add(listener);

        return () => this.missedListeners.delete(listener);
    }

    private async connect(): Promise<void> {
        if (this.closed) {
            return;
        }

        const { timeoutMs } = this.options;
        const client = new Client({
            connectionString: this.url,
            application_name: LIVE_RELAY_APPLICATION_NAME,
            connectionTimeoutMillis: timeoutMs,
            query_timeout: timeoutMs,
            keepAlive: true,
            keepAliveInitialDelayMillis: KEEP_ALIVE_DELAY_MS,
        });
        // Node ends the process over an "error" event nobody listens to.
        client.on("error", (error) => this.drop(client, error));
        client.on("end", () => this.drop(client, new Error("the connection ended")));
        client.on("notification", ({ channel, payload }) => {
            if (channel === LIVE_CHANNEL && payload !== undefined) {
                this.deliver(payload);
            }
        });

        try {
            await client.connect();
            await client.query(`listen ${LIVE_CHANNEL}`);
        } catch (error) {
            this.drop(client, error);
            return;
        }
        if (this.closed || this.abandoned.has(client)) {
            this.abandoned.add(client);
            await client.end().catch(() => {});
            return;
        }

        this.client = client;
        this.sending = Promise.resolve();
        this.failedTries = 0;
        this.owedHere ||= this.listeningLost;
        this.listeningLost = false;
        // A notice reaches this server too, so its subscribers hear of both losses at once.
        this.tellMissed();
        if (!this.telling) {
            this.payOwedHere();
        }
    }

    /** Gives up on `client`, once, and tries again later unless the relay is closed. */
    private drop(client: Client, error: unknown): void {
        if (this.abandoned.has(client)) {
            return;
        }
        this.abandoned.add(client);
        if (this.client === client) {
            this.client = null;
        }
        this.listeningLost = true;
        client.end().catch(() => {});
        if (this.closed) {
            return;
        }

        this.options.onProblem("the live relay lost its connection, and tries again", error);
        const { retryMs = MS_PER_SECOND / 2, maxRetryMs = 30 * MS_PER_SECOND } = this.options;
        const longest = Math.min(maxRetryMs, retryMs * 2 ** this.failedTries);
        this.failedTries += 1;
        // Between half and all of it, so that servers that lost it together don't come back as one.
        const delay = longest / 2 + Math.random() * (longest / 2);
        this.retryTimer = setTimeout(() => void this.connect(), delay).unref();
    }

    private checkConnection(): void {
        const { client } = this;
        if (client) {
            this.send(client, "select 1").catch((error: unknown) => this.drop(client, error));
        }
    }

    /**
     * Runs a query on `client` once the one sent before has ended, and resolves with whether it
     * did: it sends nothing when the relay has moved on to another connection meanwhile.
     */
    private send(client: Client, query: string, values?: Array<unknown>): Promise<boolean> {
        const sent = this.sending.then(async () => {
            if (this.client !== client) {
                return false;
            }
            await client.query(query, values);
            return true;
        });
        // The next one waits for this one, whatever its outcome.
        this.sending = sent.then(
            () => {},
            () => {}
        );

        return sent;
    }

    /** Counts a message that was dropped, and tells every server as soon as it can. */
    private loseMessage(): void {
        this.lostMessages += 1;
        this.tellMissed();
    }

    /**
     * Sends one notice of the messages dropped so far, which every server passes on as missed, as
     * soon as there is a connection. It goes behind the messages that wait, and takes no place
     * among them. One that fails is sent again after the next drop or connect.
     */
    private tellMissed(): void {
        const { client } = this;
        if (!client || this.telling || this.lostMessages === 0) {
            return;
        }

        this.telling = true;
        const told = this.lostMessages;
        this.send(client, "select pg_notify($1, $2)", [LIVE_CHANNEL, MISSED_NOTICE]).then(
            (sent) => {
                this.telling = false;
                if (sent) {
                    // The notice reaches this server too.
                    this.owedHere = false;
                    this.lostMessages -= told;
                    this.fullQueueReported = false;
                    this.options.onProblem(
                        `${told} live messages were lost; every server's sockets are told to read again`
                    );
                }
                // Those dropped meanwhile.
                this.tellMissed();
            },
            (error: unknown) => {
                this.telling = false;
                this.payOwedHere();
                if (!(error instanceof DatabaseError)) {
                    this.drop(client, error);
                }
            }
        );
    }

    /** Tells this server's subscribers what they are owed, if anything. */
    private payOwedHere(): void {
        if (this.owedHere) {
            this.owedHere = false;
            this.tellMissedHere();
        }
    }

    /**
     * Tells this server's subscribers that messages were missed, at most once each
     * `missedIntervalMs`: each one makes every client read again, on a database that may be what
     * is slow. One that comes sooner is held until the interval has passed, so none is lost.
     */
    private tellMissedHere(): void {
        const { missedIntervalMs = DEFAULT_MISSED_INTERVAL_MS } = this.options;
        const waitMs = this.toldHereAt + missedIntervalMs - performance.now();
        if (this.heldMissedTimer || this.closed) {
            return;
        }
        if (waitMs > 0) {
            this.heldMissedTimer = setTimeout(() => {
                this.heldMissedTimer = undefined;
                this.tellMissedHere();
            }, waitMs).unref();
            return;
        }

        this.toldHereAt = performance.now();
        for (const missed of this.missedListeners) {
            this.report(missed);
        }
    }

    private deliver(payload: string): void {
        if (payload === MISSED_NOTICE) {
            this.tellMissedHere();
            return;
        }

        const envelope = decode(payload);
        if (!envelope) {
            this.options.onProblem("a live message that isn't one arrived");
            return;
        }

        for (const receive of this.subscribers.get(envelope.topic) ?? []) {
            this.report(() => receive(envelope));
        }
    }

    /** Runs a receiver, so that one that throws stops no other. */
    private report(run: () => void): void {
        try {
            run();
        } catch (error) {
            this.options.onProblem("a live receiver failed", error);
        }
    }
}

/**
 * The payload for `message`, without its data when that makes it too large, or null when even the
 * doorbell is. Counts bytes, as Postgres does, not characters.
 */
export function encodeLiveMessage(topic: string, message: LiveMessage): string | null {
    const courier = JSON.stringify({ topic, ...message });
    if (Buffer.byteLength(courier) <= MAX_LIVE_PAYLOAD_BYTES) {
        return courier;
    }

    const { type, cursor, audience } = message;
    const doorbell = JSON.stringify({ topic, type, cursor, audience });
    return Buffer.byteLength(doorbell) <= MAX_LIVE_PAYLOAD_BYTES ? doorbell : null;
}

function decode(payload: string): LiveEnvelope | null {
    try {
        const value: unknown = JSON.parse(payload);
        if (
            typeof value === "object" &&
            value !== null &&
            "topic" in value &&
            typeof value.topic === "string" &&
            "type" in value &&
            typeof value.type === "string" &&
            "cursor" in value &&
            (typeof value.cursor === "string" || typeof value.cursor === "number")
        ) {
            const { topic, type, cursor } = value;
            const audience =
                "audience" in value && typeof value.audience === "number"
                    ? { audience: value.audience }
                    : {};
            return "data" in value
                ? { topic, type, cursor, data: value.data, ...audience }
                : { topic, type, cursor, ...audience };
        }
    } catch {
        // Not JSON: reported by the caller.
    }

    return null;
}
