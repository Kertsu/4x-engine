/**
 * A parameter of a query string, as a log line holds it: in a URL, a message, or JSON. It ends
 * where the next parameter, the fragment, a space, a quote or a JSON escape starts. Fastify reads
 * what follows a `#` as a query too, when no `?` comes before it.
 */
const QUERY_PARAMETER = /([?&#])([^=&#\s"\\]+)=([^&#\s"\\]*)/g;

/** The name of a live ticket's parameter, as Fastify reads the key: decoded, in any case. */
const TICKET = "ticket";

/**
 * `text` with the value of each live ticket in it replaced, so that no log holds one that works.
 * Fastify takes the key in any case and with `%xx` escapes (`TICKET`, `%74icket`), and repeated,
 * so each such spelling is hidden too.
 */
export function hideTickets(text: string): string {
    return text.replaceAll(QUERY_PARAMETER, (parameter, start: string, key: string) =>
        decoded(key).toLowerCase() === TICKET ? `${start}${key}=[hidden]` : parameter
    );
}

/** The key with its escapes decoded; as it is when they aren't valid. */
function decoded(key: string): string {
    try {
        return decodeURIComponent(key);
    } catch {
        return key;
    }
}
