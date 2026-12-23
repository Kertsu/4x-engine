import type { X509Certificate } from "node:crypto";

const SEQUENCE = 0x30;
const OBJECT_IDENTIFIER = 0x06;
/** `[3] EXPLICIT`, which holds a certificate's extensions. */
const EXTENSIONS = 0xa3;

/** In a length's first byte: the low bits count the bytes of the length that follow. */
const LONG_LENGTH = 0x80;
/** Enough for 16 MB, far above any certificate. */
const MAX_LENGTH_BYTES = 3;

type DerElement = { tag: number; content: Buffer };

/**
 * Whether the certificate has an extension with this id, such as `1.2.840.113635.100.6.2.1`. Node
 * shows only the well-known extensions. It reads the list of extensions itself, so the same bytes
 * elsewhere in the certificate, as in a name or a policy, don't count. Throws for DER it can't
 * read.
 */
export function hasExtension(certificate: X509Certificate, id: string): boolean {
    const wanted = encodeObjectIdentifier(id);
    const [body] = childrenOf(onlyChild(certificate.raw, SEQUENCE));
    const wrapper = childrenOf(body.content).find(({ tag }) => tag === EXTENSIONS);
    if (!wrapper) {
        return false;
    }

    return childrenOf(onlyChild(wrapper.content, SEQUENCE)).some((extension) => {
        const [identifier] = childrenOf(extension.content);
        return identifier.tag === OBJECT_IDENTIFIER && identifier.content.equals(wanted);
    });
}

/** The content of the one element that `der` holds. */
function onlyChild(der: Buffer, tag: number): Buffer {
    const elements = childrenOf(der);
    if (elements.length !== 1 || elements[0].tag !== tag) {
        throw new Error("unexpected DER structure");
    }

    return elements[0].content;
}

/** The elements that follow each other in `der`; at least one. */
function childrenOf(der: Buffer): Array<DerElement> {
    const elements: Array<DerElement> = [];
    let offset = 0;
    do {
        const tag = der.readUInt8(offset);
        const first = der.readUInt8(offset + 1);
        let start = offset + 2;
        let length = first;
        if (first >= LONG_LENGTH) {
            const lengthBytes = first - LONG_LENGTH;
            if (lengthBytes === 0 || lengthBytes > MAX_LENGTH_BYTES) {
                throw new Error("unexpected DER length");
            }
            length = der.readUIntBE(start, lengthBytes);
            start += lengthBytes;
        }
        offset = start + length;
        if (offset > der.length) {
            throw new Error("DER element ends after its parent");
        }
        elements.push({ tag, content: der.subarray(start, offset) });
    } while (offset < der.length);

    return elements;
}

/** An object identifier's DER content: the first two numbers in one, each in base 128. */
function encodeObjectIdentifier(id: string): Buffer {
    const [first, second, ...rest] = id.split(".").map(Number);

    return Buffer.from([first * 40 + second, ...rest].flatMap(base128));
}

/** A number in groups of 7 bits, the highest first; all but the last have the top bit set. */
function base128(value: number): Array<number> {
    const bytes = [value % 128];
    for (let left = Math.floor(value / 128); left > 0; left = Math.floor(left / 128)) {
        bytes.unshift((left % 128) + 128);
    }

    return bytes;
}
