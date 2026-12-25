import type { NodePoint } from "../gather/node.js";
import type { Tile } from "../map/tile.js";
import type { AnchorRange } from "../map/viewport.js";
import type { BaseProfile, ProfileIdentity } from "../profile/base-profile.js";
import type { TransferIntake } from "../transfer/transfer-intake.js";
import type { World } from "../world/world.js";
import type { Base } from "./base.js";
import type { GrantParts } from "./grant-sources.js";
import type { GrantState } from "./grants.js";

export type BasePosition = Tile & { id: string };
export type ProfileMoment = { baseId: string; at: Date };
export type ProfileAtMoment = ProfileMoment & {
    current: BaseProfile;
    previous: ProfileIdentity | null;
};

/** What a base's public profile is made of; its power is that of its last save. */
export type ProfileParts = Pick<Base, "id" | "profile" | "vipPoints" | "power">;

/** A base as other players see it, with its shield still to be worked out (see isShielded). */
export type PublicProfile = ProfileParts & {
    grantState: GrantState;
};
export type MapBase = PublicProfile &
    BasePosition &
    Pick<Base, "homeWorldId"> & { allianceTag: string | null };

/** Whose a base is, and the worlds it is at home in and stands on. */
export type BaseIdentity = Pick<Base, "id" | "accountId" | "homeWorldId" | "mapWorldId">;

/**
 * Where a shipment to a base goes, what was sent to it so far (null when nothing ever was), and
 * what its limit is to be worked out from.
 */
export type TransferReceiver = Pick<Base, "mapWorldId" | "position"> & {
    intake: TransferIntake | null;
    grantState: GrantState;
};

/** A base as its allies see it, with what it may still receive today to be worked out. */
export type IntakeProfile = ProfileParts & Pick<TransferReceiver, "intake" | "grantState">;

/**
 * How long to wait for a lock, when not as long as for any other: once that has passed, the work
 * fails with `SERVER_BUSY` and saves nothing.
 */
export type LockWait = { waitMs: number };

export type BaseSaveOptions = {
    /** Windows read in full for retraction; only these may lose saved tier claims. */
    replaceEventClaimsIn?: Array<string>;
};

export type BaseRepository = {
    /**
     * Throws `BASE_LIMIT_REACHED` if the account has a base in that world, `BaseBlockTaken` if
     * another base took the block first, or `NAME_TAKEN` if the profile name is in use in the
     * world. A retry must start a fresh transaction.
     */
    insert(base: Base): Promise<void>;
    /** Loads `incoming` with the attacks on the base that haven't landed yet. */
    findById(id: string): Promise<Base | null>;
    /** For authorizing work and planning its locks before the base is loaded. */
    findIdentity(id: string): Promise<BaseIdentity | null>;
    /** The base's version as saved, without loading the base and without a lock. */
    findVersion(id: string): Promise<Pick<Base, "id" | "accountId" | "version"> | null>;
    /**
     * The account's bases with their home worlds, lowest world number first. Their buildings are
     * as last saved: an upgrade that has finished since isn't in them.
     */
    listByAccount(
        accountId: string
    ): Promise<Array<{ base: ProfileParts & Pick<Base, "buildings">; world: World }>>;
    /** Reads profile state, VIP points and the owner without loading gameplay state. */
    findProfile(
        id: string
    ): Promise<Pick<Base, "id" | "accountId" | "profile" | "vipPoints"> | null>;
    /**
     * What other players see of a base: its profile state, VIP points and power, and what `shieldParts`
     * asks for to tell whether it is shielded, in one read without a lock.
     */
    findPublicProfile(id: string, shieldParts: GrantParts): Promise<PublicProfile | null>;
    /** Profile state, VIP points and power for a roster, without owners or gameplay state. */
    profilesByIds(ids: Array<string>): Promise<Array<ProfileParts>>;
    /** The same with the exact sum of their stored power, both as of one moment. */
    rosterByIds(ids: Array<string>): Promise<{ profiles: Array<ProfileParts>; power: number }>;
    /**
     * The same with what was sent to each base so far, and what `intakeParts` asks for to tell how
     * much more it may receive (see intakeLeftAt), in the same one read without a lock.
     */
    rosterWithIntake(
        ids: Array<string>,
        intakeParts: GrantParts
    ): Promise<{ profiles: Array<IntakeProfile>; power: number }>;
    /** Reads the identity in effect for each report time, falling back to current when unchanged. */
    profilesAt(moments: Array<ProfileMoment>): Promise<Array<ProfileAtMoment>>;
    /** Deletes every name and avatar the bases had before, so no report shows them again. */
    forgetProfileHistory(baseIds: ReadonlyArray<string>): Promise<void>;
    /** Deletes every commander the bases own. Nothing else takes one away: a save only adds. */
    deleteCommanders(baseIds: ReadonlyArray<string>): Promise<void>;
    /** Keep the previous identity through this instant; ties retain the first replacement. */
    recordProfileReplacement(baseId: string, at: Date, previous: ProfileIdentity): Promise<void>;
    /**
     * What a shipment to the base needs of it, and what `intakeParts` asks for to tell how much
     * more it may receive (see intakeLeftAt), without loading or settling the base.
     */
    findReceiver(id: string, intakeParts: GrantParts): Promise<TransferReceiver | null>;
    /**
     * Saves what was sent to the base today, and nothing else of it: no version, no settle. Work
     * that calls it holds the base's lock since before it read the intake. No other save of a base
     * writes it.
     */
    saveIntake(id: string, intake: TransferIntake): Promise<void>;
    /**
     * Locks these rows in ascending id order, without loading them. With `wait`, gives up on them
     * after its time instead of the ordinary limit. Returns the moment each locked base has been
     * saved up to (`resourcesAt`), by id: a server whose clock is ahead may have saved it later
     * than this one's now.
     */
    lockByIds(ids: ReadonlyArray<string>, wait?: LockWait): Promise<ReadonlyMap<string, Date>>;
    /**
     * Locks the reinforcements that saving these bases will write, all in ascending id order. Work
     * that saves several bases of one world calls it before its first save: another base may be the
     * other end of theirs, and its save takes them in that order without locking these bases. With
     * `wait`, gives up on them after its time instead of the ordinary limit.
     */
    lockReinforcementsOf(
        bases: ReadonlyArray<Pick<Base, "id" | "reinforcements">>,
        wait?: LockWait
    ): Promise<void>;
    /**
     * Locks the row until the transaction ends, for a chat post of the base: it saves nothing, but
     * must not see the base change. Posts of one base and its saves take turns, so neither can
     * hold up the other without end. Rows that refer to the base can still be added. Waits about a
     * second at most, so that posts that wait behind one that hangs give up together, with
     * SERVER_BUSY, and not one after the other; the next statements have the ordinary limits again.
     */
    lockForPost(id: string): Promise<void>;
    /** Locks the row and also loads the requested event windows, even if already delivered. */
    findByIdForUpdate(id: string, includeEventWindows?: Array<string>): Promise<Base | null>;
    /**
     * Holds the lock of `name` in `homeWorldId` until the transaction ends, so foundings and
     * resets that want the same name take turns finding a free one. Names that the name index
     * counts as equal share it, and so may a few others. Taken after any row lock of the work.
     */
    lockName(homeWorldId: string, name: string): Promise<void>;
    /**
     * Those of `names` that a base of `homeWorldId` other than `exceptBaseId` has, compared as
     * the name index compares them: trimmed and lowercased. Committed names only, so it is a
     * hint: the index still decides when a base is saved.
     */
    takenNames(options: {
        homeWorldId: string;
        names: ReadonlyArray<string>;
        exceptBaseId: string;
    }): Promise<Set<string>>;
    /**
     * Those of `blocks` (anchors of blocks on the map of `mapWorldId`) that no committed base
     * holds, in the order given. One probe of the position index per block, however many bases
     * the map has.
     */
    freeBlocks(mapWorldId: string, blocks: ReadonlyArray<Tile>): Promise<Array<Tile>>;
    /**
     * Takes the lock of the block anchored at `block` on the map of `mapWorldId` until the
     * transaction ends, without waiting: false when other work holds it. Work that adds or moves
     * a base onto a block holds its lock, so others choose another block. Taken after the name's
     * lock; nothing takes a name's lock after it.
     */
    tryLockBlock(mapWorldId: string, block: Tile): Promise<boolean>;
    /**
     * Waits for the lock of a block and holds it until the transaction ends. Only for work that
     * holds no other block's lock, so two never wait for each other.
     */
    lockBlock(mapWorldId: string, block: Tile): Promise<void>;
    /**
     * Optimistic save; throws NAME_TAKEN for a profile name conflict in its world, and `RetryWork`
     * when an attack the base was settled with is gone, because its march was recalled meanwhile.
     */
    update(base: Base, options?: BaseSaveOptions): Promise<void>;
    /** The id and tile of every base on the map of `mapWorldId`. */
    positions(mapWorldId: string): Promise<Array<BasePosition>>;
    /**
     * The anchors of the bases on the map of `mapWorldId`, with their home worlds, profile state,
     * VIP points, power and the tag of each one's alliance now (null in none or in one without a tag),
     * and what `shieldParts` asks for to tell whether each is shielded, without loading the rest of
     * its gameplay state. One statement, however many bases, without a lock. With `anchors`, only
     * the bases anchored in that range, read by range on the map's tile index. In order of `x`,
     * then `y`.
     */
    mapBases(
        mapWorldId: string,
        shieldParts: GrantParts,
        anchors?: AnchorRange
    ): Promise<Array<MapBase>>;
    /**
     * The earliest arrival of the saved marches without a result that target this node on its
     * world's map, or null for none: no arrival row there from then on may be pruned, as those
     * marches still replay them.
     */
    pendingSince(point: NodePoint): Promise<Date | null>;
    /**
     * Bases whose saved state still waits on something that happened before `before`: a march
     * without a result that arrived then, an attack that landed then with no result, or a
     * reinforcement return that hasn't been saved.
     */
    staleIds(before: Date): Promise<Array<string>>;
    /**
     * Bases with unsaved work that may score in a window ending at `before`: marches or jobs
     * started before then, or arrivals listing them that are due before then and still on the list.
     * Only bases of the home worlds `worldIds`, the window's, or of any with null.
     */
    unsettledIds(before: Date, worldIds: Array<string> | null): Promise<Array<string>>;
    /** Deletes expired quest periods at or before `before` whose base has saved past the reset. */
    pruneQuestProgress(before: Date): Promise<number>;
};
