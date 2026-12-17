import type { IdentityView } from "../identity/identity-view.js";

/** What an account's own player sees of it: how it signs in, but never a subject. */
export type AccountView = { id: string; createdAt: string; identities: Array<IdentityView> };
