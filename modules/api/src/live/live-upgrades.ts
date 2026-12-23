import { ServerResponse, type IncomingMessage, type Server } from "node:http";

/** The route of the live socket: the only one that upgrades a connection. */
export const LIVE_PATH = "/live";

/**
 * The headers of the 426 to a connect that wasn't upgraded: what to ask for, as HTTP wants it, and
 * that the connection closes after the answer, as after every refused connect.
 */
export const ASK_FOR_WEBSOCKET = {
    connection: "upgrade, close",
    upgrade: "websocket",
    "sec-websocket-version": "13",
} as const;

/** The path of a request's URL, after `http://host` in an absolute one. */
const PATH = /^(https?:\/\/[^/?#]+)?(\/[^?#]*)/i;

/** What the plugin takes as a key: 16 bytes in base64. */
const WEBSOCKET_KEY = /^[+/0-9A-Za-z]{22}==$/;
/** The versions of the protocol the plugin takes. */
const WEBSOCKET_VERSIONS = new Set(["13", "8"]);
/** One name in `Sec-WebSocket-Protocol`: a token of HTTP, with only spaces and tabs around it. */
const PROTOCOL_NAME = /^[ \t]*([!#$%&'*+\-.^_`|~0-9A-Za-z]+)[ \t]*$/;

/**
 * Whether `request`, which asks for an upgrade, may have its connection for a live socket. Node
 * then leaves the connection to the WebSocket plugin, and no longer closes it when the server
 * stops. So it is only for what the plugin can answer: a WebSocket on the live route, on a
 * connection with no answer in progress, while the server still listens. Any other request gets its
 * ordinary answer, as if it hadn't asked, and its connection stays with Node. On the live route
 * that is a 426, which leaves its ticket unspent, so a handshake that the plugin would refuse only
 * after the route's checks isn't let through either.
 */
export function mayUpgrade(server: Server, request: IncomingMessage): boolean {
    return (
        server.listening &&
        request.method === "GET" &&
        pathOf(request.url ?? "") === LIVE_PATH &&
        isWebSocketHandshake(request) &&
        canAnswer(request)
    );
}

/**
 * The path of a request's URL as Fastify's router reads it, which gives no way to ask it: without
 * the origin of an absolute URL, and with its escapes decoded. Null when the router finds none.
 * When in doubt it must be null: a request that is upgraded but reaches no route would keep its
 * connection open.
 */
function pathOf(url: string): string | null {
    const [, origin, path] = PATH.exec(url) ?? [];
    if (!path || (origin && (url.includes("#") || !URL.canParse(url)))) {
        return null;
    }

    try {
        return decodeURI(path);
    } catch {
        return null;
    }
}

/** Whether the request's headers ask for a WebSocket in a way the plugin accepts. */
function isWebSocketHandshake({ headers }: IncomingMessage): boolean {
    const protocols = headers["sec-websocket-protocol"]
        ?.split(",")
        .map((name) => PROTOCOL_NAME.exec(name)?.[1]);

    return (
        headers.upgrade?.toLowerCase() === "websocket" &&
        WEBSOCKET_KEY.test(headers["sec-websocket-key"] ?? "") &&
        WEBSOCKET_VERSIONS.has(headers["sec-websocket-version"] ?? "") &&
        (!protocols ||
            (!protocols.includes(undefined) && new Set(protocols).size === protocols.length))
    );
}

/**
 * Whether an answer to `request` could be sent now. Node gives a connection one answer at a time,
 * and assigning a second one throws, which is what the plugin would run into.
 */
function canAnswer(request: IncomingMessage): boolean {
    const answer = new ServerResponse(request);
    try {
        answer.assignSocket(request.socket);
    } catch {
        return false;
    }
    answer.detachSocket(request.socket);

    return true;
}
