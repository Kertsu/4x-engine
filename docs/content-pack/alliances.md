# Alliances

An alliance member can lead or join a [rally](rallies.md). A rally uses membership at launch to decide who actually fights, not membership at the time it is read.

The roster includes each current member's live [public profile](profiles.md). Pending join requests are not members.

Membership writes lock the existing alliance before affected colonies, including participants and colony targets of its outbound rallies when the membership change can affect launch or landing. They don't block writes in unrelated alliances that don't share affected colonies. A departure also locks both ends of every active reinforcement it recalls, retrying if a send or recall changed that set while it waited.

An alliance is a named group of colonies that don't fight each other. A colony is in at most one. The colony that creates an alliance is its leader; a colony joins only when its request is approved, up to `allianceSize` members if `colony.json` sets it (`ALLIANCE_FULL`, 409, and the request stays; no cap otherwise). A colony in no alliance has at most one pending request (a new one replaces it) and can cancel it; the leader, or a member whose rank has `approveRequests` (see [Ranks and titles](#ranks-and-titles)), can approve or reject it, and any member can list the requests. Requests don't expire. A request goes when the colony joins or founds an alliance, and every request to an alliance goes when it disbands; approving or rejecting one that is gone, or asks another alliance, is `UNKNOWN_REQUEST` (404). Any member can leave. The leader can kick any other member, and a member whose rank has `kick` can kick members of a lower rank (`NOT_PERMITTED`, 409, otherwise; `UNKNOWN_MEMBER`, 400, for a colony that isn't another member). A leader who leaves hands over to the highest-ranked member left, the longest-standing of them on a tie (so the longest-standing member when there are no ranks), and the last member to leave disbands the alliance. The leader can also hand the lead to another member at any time, and that member's rank and title go to the old leader, minus the title. The leader can disband the alliance at once, with no confirmation and no delay. A disband ends every stint, so every member waits out the cooldown, and every request to the alliance goes. The leader can set a description of up to 500 characters (`DESCRIPTION_TOO_LONG`, 400); it starts empty. Anyone else trying these gets `NOT_PERMITTED` (409). If `colony.json` sets `allianceCooldownSeconds`, a colony whose stint ended for any reason (it left, was kicked, or was the last member of a disbanded alliance) can't found an alliance or ask to join one until that many seconds after the end of its latest stint (`ALLIANCE_COOLDOWN`, 409); no wait otherwise. The wait is computed from the stored `leftAt`, so nothing ticks and nothing new is stored. Approval needs no check of its own: a colony with a pending request has been in no alliance since it made the request. Requesting or creating while already in an alliance is `ALREADY_IN_ALLIANCE` (409), and leaving or kicking while in none is `NOT_IN_ALLIANCE` (409). Membership changes lock the alliance's row, so two approvals can't pass the cap together. Leaving, a kick or a disband also recalls every [reinforcement](reinforcements.md) sent by or to a departing colony. Every stint of a colony in an alliance is kept with its `joinedAt` and `leftAt` (null while it lasts), dated at the request that made the change, so the past never changes. A stint covers `(joinedAt, leftAt]`: a change takes effect just after the moment it is made, since a read at that moment may already have used the old membership.

## Groups

An alliance belongs to the [group](groups.md) its founder is in when founding it. An ungrouped founder founds an ungrouped alliance; ungrouped alliances are one more namespace, which suits a game with a single world. A colony can ask to join only an alliance of its current group, ungrouped with ungrouped (`WRONG_GROUP`, 409). Approval checks again, since the colony may have moved since it asked: a mismatch fails with `WRONG_GROUP` and drops the request. An alliance never changes group, and an operator can't move a colony in an alliance to another group (`IN_ALLIANCE`, 409); nobody is kicked, the colony leaves first. The check reads membership under the colony's row lock, which founding and approval take too, so a move and a join can't both pass.

## Identity

An alliance's name is trimmed and must not be blank (`INVALID_NAME`, 400) or match the [profile](profiles.md) `bannedNamePatterns` (`NAME_NOT_ALLOWED`, 400). Names are unique within a [group](#groups), compared case-insensitively on the trimmed text, with ungrouped alliances sharing one namespace (`NAME_TAKEN`, 409). This holds in every pack. The leader, or a member whose rank has `editIdentity`, renames the alliance (`NOT_PERMITTED`, 409, for anyone else). A name equal to the current one after trimming changes nothing; a case-only change counts. A rename or a disband frees the old name at once. Renames are free and have no cooldown.

## Tags

A pack opts in to alliance tags, a short code such as `[ABC]` shown with member names, in `colony.json`:

```json
{
    "allianceTag": {
        "minLength": 2,
        "maxLength": 4,
        "changeCooldownSeconds": 86400,
        "changeCost": { "resources": { "gems": 50 }, "items": { "rename-token": 1 } }
    }
}
```

`minLength` and `maxLength` count code points; `changeCooldownSeconds` and `changeCost` are optional. The pack is rejected at load for a value that isn't a positive whole number, a `minLength` above `maxLength`, an unknown key, or an unknown resource or item. A tag holds Unicode letters and decimal digits only, keeps its case, and must not match the [profile](profiles.md) `bannedNamePatterns` (`INVALID_TAG` and `TAG_NOT_ALLOWED`, 400). Without `allianceTag`, alliances have no tag and asking for one is `INVALID_TAG`.

## Ranks and titles

`colony.json` may list `allianceRanks`, lowest first, each `{ id, cap?, permissions?, reward? }`: `cap` is the most members one alliance may have at that rank (no cap if unset), and `permissions` picks from `approveRequests` (approve and reject join requests), `kick` (remove members of a lower rank), `postAnnouncements` (publish to the alliance feed) and `editIdentity` (rename the alliance, see [Identity](#identity)). It may also list `allianceTitles`, each `{ id, seats, minRank?, reward? }`: a seat, such as an officer post, that the leader gives to at most `seats` members ranked at least `minRank`. The leader is one seat above every rank and can do everything. A new member, and one who rejoins, starts at the lowest rank with no title (`RANK_FULL`, 409, when that rank is at its cap, and the request stays). Only the leader moves another member to a rank (`RANK_FULL` at the cap, `UNKNOWN_RANK`, 400) or gives or takes a title (`RANK_TOO_LOW` below its `minRank`, `TITLE_FULL` when its seats are taken, 409; `UNKNOWN_TITLE`, 400). A member demoted below its title's `minRank` loses the title. Leaving frees the member's rank and title. The member who takes over as leader leaves its rank and title. Rank and title stints are independent of membership history and never affect who was allied when. The engine knows no rank or title names; the client names them. The pack is rejected at load for duplicate rank or title ids, a cap or seat count that isn't a positive whole number, an unknown or repeated permission, or a `minRank` that isn't a rank. With no ranks, the alliance works as described above: the leader can do everything, and other members can do none of it.

## Interval rewards

A rank or title's optional `reward` is `{ intervalSeconds, resources?, items? }`. Intervals and quantities are positive whole numbers; at least one known resource or item is required. If any seat has a reward, `colony.json` must set `allianceRewardExpirySeconds` to a positive whole number. Each seat earns its fixed payout after every full interval held, counted from when the colony gained that seat. Rank and title payouts stack and their clocks run independently. Changing or losing a seat ends its clock and forfeits the unfinished interval. A completed payout stays claimable, even after leaving, until its own expiry. The leader seat pays nothing. Seats that existed before the feature start their reward clocks at migration, not retroactively.

Nothing ticks or credits rewards automatically. A client lists available payouts and can claim one or all, including any beyond the first page. A claim adds resources up to their [storage caps](README.md#resources) (overflow is lost) and adds items to inventory. The credit and claim are saved together, so a payout can never be claimed twice. Maintenance removes closed rank and title stints once no payout they could have earned can still be claimed (`roleStints` in the prune counts). Open stints and membership pruning are unchanged by reward expiry.

## Announcements

Every current member can read the alliance's feed, including posts from before joining. Leaving or being kicked removes access but does not erase posts. The leader or a member whose rank grants `postAnnouncements` can post. Text is trimmed, must be nonblank, and is limited to 500 Unicode code points. Clients render it as plain text. Each alliance can post once per 60 seconds, shared across all authors. A successful post keeps only the newest 50; nothing expires by age or needs scheduled pruning. Disbanding deletes the feed. Individual posts cannot be edited or deleted.

Clients poll the first page over HTTP, and can pass the returned cursor to read older posts. There is no WebSocket push.

## Build help

A pack opts in with `"allianceBuildHelp": { "secondsPerHelp": 30, "maxHelpers": 5 }` in `colony.json`; both values must be positive whole numbers. A current member asks for help on one running upgrade using its `buildingId` and `targetLevel`. Other current members of the same alliance can each shorten that upgrade once, regardless of rank, up to the configured cap. A help cannot finish a build before the time it is given. The feed includes capped requests until the upgrade ends, with the count and whether the caller has helped.

Each help saves `secondsPerHelp` plus the requester's `buildHelpBonusSeconds` from current settled levels (one per building and research) and perks active when help is given. Bonuses are positive whole seconds; omission adds zero. Each level sets its full bonus, not an increase from the previous level. Different perk groups stack; perks in the same group replace one another. A perk expiring exactly when help is given doesn't count. A base of 30 seconds plus 10 from research, 5 from a building and 5 from an active perk saves 50 seconds, or 45 after the perk expires. A level finishing or a perk starting, being replaced, or expiring never changes the target timer on its own. Bonuses don't enable build help without `allianceBuildHelp`.

Requests are scoped to the requester's current membership stint. Leaving, being kicked, or disbanding closes the request. A fresh request after joining does not reset the upgrade's helper count or allow repeat help. Completed builds disappear from the feed even before the colony saves; the next save drops their help state with the job. No rewards, training or research help, ticks, or push notifications.
