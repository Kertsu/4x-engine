import { ServerResponse, type IncomingMessage, type Server } from "node:http";

/** The route of the live socket: the only one that upgrades a connection. */
export const LIVE_PATH = "/live";

/**
 * Whether `request`, which asks for an upgrade, may have its connection for a live socket. Node
 * then leaves the connection to the WebSocket plugin, and no longer closes it when the server
 * stops. So it is only for what the plugin can answer: a WebSocket on the live route, on a
 * connection with no answer in progress, while the server still listens. Any other request gets its
 * ordinary answer, as if it hadn't asked, and its connection stays with Node.
 */
export function mayUpgrade(server: Server, request: IncomingMessage): boolean {
    return (
        server.listening &&
        request.method === "GET" &&
        request.url?.split("?", 1)[0] === LIVE_PATH &&
        request.headers.upgrade?.toLowerCase() === "websocket" &&
        canAnswer(request)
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
