import { isIPv4, isIPv6 } from "node:net";

/** The groups of 16 bits in an IPv6 address. */
const IPV6_GROUPS = 8;

/** The groups of a /64 prefix, what one home or phone gets. */
const PREFIX_GROUPS = 4;

/** `::ffff:` before an IPv4 address: the first 5 groups are 0, the sixth this. */
const IPV4_MAPPED_GROUPS = 5;
const IPV4_MAPPED_MARK = 0xff_ff;

const BITS_PER_BYTE = 8;
const BYTE_MASK = 0xff;
const HEX = 16;

/** The key of a request without an address, as from a test's inject. They share one budget. */
const NO_ADDRESS = "unknown";

/**
 * Whose a request's address is, as a rate limit counts it: an IPv4 address as it is, also when
 * it comes as an IPv6 one (`::ffff:203.0.113.5` is `203.0.113.5`), and an IPv6 address by its
 * /64 prefix (`2001:db8:1:2::/64`), since one home or phone has all of them. A zone such as
 * `%eth0` is left out. Anything else is its own key.
 */
export function addressKeyOf(address: string | undefined): string {
    if (!address) {
        return NO_ADDRESS;
    }
    const [plain] = address.split("%");
    if (isIPv4(plain) || !isIPv6(plain)) {
        return plain;
    }

    const groups = ipv6Groups(plain);
    const mapped =
        groups.slice(0, IPV4_MAPPED_GROUPS).every((group) => group === 0) &&
        groups[IPV4_MAPPED_GROUPS] === IPV4_MAPPED_MARK;
    if (mapped) {
        return groups
            .slice(IPV4_MAPPED_GROUPS + 1)
            .flatMap((group) => [group >> BITS_PER_BYTE, group & BYTE_MASK])
            .join(".");
    }

    return `${groups
        .slice(0, PREFIX_GROUPS)
        .map((group) => group.toString(HEX))
        .join(":")}::/64`;
}

/** The 8 groups of a valid IPv6 address, with `::` filled in and an IPv4 tail as two groups. */
function ipv6Groups(address: string): Array<number> {
    let text = address;
    const tailStart = text.lastIndexOf(":") + 1;
    const tail = text.slice(tailStart);
    if (tail.includes(".")) {
        const [first, second, third, fourth] = tail.split(".").map(Number);
        const high = ((first << BITS_PER_BYTE) | second).toString(HEX);
        const low = ((third << BITS_PER_BYTE) | fourth).toString(HEX);
        text = `${text.slice(0, tailStart)}${high}:${low}`;
    }

    const [head, rest] = text.split("::");
    const headGroups = head === "" ? [] : head.split(":");
    const restGroups = rest === undefined || rest === "" ? [] : rest.split(":");
    const missing = IPV6_GROUPS - headGroups.length - restGroups.length;

    return [...headGroups, ...Array<string>(missing).fill("0"), ...restGroups].map((group) =>
        Number.parseInt(group, HEX)
    );
}
