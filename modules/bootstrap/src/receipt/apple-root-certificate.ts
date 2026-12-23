import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";

/** Apple Root CA - G3 as Apple publishes it, in DER. */
const BUNDLED_ROOT = new URL("../../certificates/AppleRootCA-G3.cer", import.meta.url);

/** SHA-256 of that certificate, as in Apple's list of trusted roots (docs/content-pack/receipts.md). */
const APPLE_ROOT_FINGERPRINT =
    "63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79";

/**
 * The root that the App Store's certificates must lead to, from the file in this repository.
 * Throws when the file is missing or is anything but Apple Root CA - G3, so a server that couldn't
 * check a purchase, or would trust someone else, doesn't boot.
 */
export function loadAppleRootCertificate(file: URL = BUNDLED_ROOT): X509Certificate {
    const root = readCertificate(file);
    if (root?.fingerprint256 !== APPLE_ROOT_FINGERPRINT) {
        throw new Error(
            "App Store purchases need Apple Root CA - G3 in modules/bootstrap/certificates/AppleRootCA-G3.cer (see docs/content-pack/receipts.md)"
        );
    }

    return root;
}

function readCertificate(file: URL): X509Certificate | null {
    try {
        return new X509Certificate(readFileSync(file));
    } catch {
        return null;
    }
}
