# Orbit Chat

Orbit is a small, multi-channel chat site. The live site is [esakura.lol](https://esakura.lol). Create an account with a username, email address, and password, then sign in with either your username or email.

The sign-in screen and chat sidebar can generate a fresh cache-busted `esakura.lol` link. The generator does not use Google Translate or create DNS records. A cache-busted link may help when a blocker has cached an older URL, but it cannot bypass a school filter that blocks `esakura.lol` itself.

## Run locally

1. Install Node.js 20 or later.
2. Start the site:

   ```sh
   npm start
   ```

3. Open `http://localhost:3000`.

Without Supabase configuration, local development saves account records to `data/users.json` and stores passwords as salted scrypt hashes. When Supabase is configured, Supabase Auth manages passwords and Supabase Postgres stores app profiles, messages, announcements, and other persistent chat data.

### Configure Supabase for deployments

1. Create a Supabase project and open the SQL Editor. Run [`supabase/schema.sql`](./supabase/schema.sql) to create or upgrade the private `orbit_state` table. Before deploying this update, run the schema again so existing tables can store partitioned rows.
2. In Railway, add these variables to the web service. Get the URL and keys from the Supabase project's API settings:

   | Railway variable | Supabase value |
   | --- | --- |
   | `SUPABASE_URL` | Project URL |
   | `SUPABASE_PUBLISHABLE_KEY` | Publishable key |
   | `SUPABASE_SECRET_KEY` | Secret key |
   | `SUPABASE_AUTH_REDIRECT_URL` | `https://esakura.lol/` |

   Keep `SUPABASE_SECRET_KEY` in Railway's server-side variables only. Never put it in browser code or commit it to GitHub. The publishable key is used by the server for Supabase Auth requests; the browser does not connect to Supabase directly.
3. In Supabase Auth settings, enable the Email provider, add `https://esakura.lol/` to the allowed redirect URLs for password resets, and turn off email confirmation. New accounts are created by the server as already confirmed. Configure SMTP if you want password-reset emails to be delivered reliably.
4. Deploy. The app checks that all required variables are present and reads/writes partitioned records in `orbit_state`. The table has row-level security enabled and grants no direct access to browser roles. On its first startup after this update, the app migrates the legacy `main` JSONB row into per-record rows and removes the old row only after the new rows have been saved successfully.

Accounts, announcements, reports, and private channels are stored as individual records; each channel message and direct message is also stored as its own row. Frequently updated account activity counters are separate from profile data. This avoids rewriting the full chat history when one account or message changes. The primary key on `id` is the index used for these point updates; no additional index is needed. Run a single Railway web-service replica; multiple replicas would each hold an in-memory copy and could overwrite newer state. Login sessions are temporary and users may need to sign in again after a deploy, but Supabase Auth accounts and application data persist.

For a one-time import of local JSON files, set `SUPABASE_IMPORT_JSON=true` for the first startup only, while the app can read the original `USER_STORE_PATH` and companion message/announcement files. Import runs only when the Supabase table is empty. Verify the data in the live app, then remove `SUPABASE_IMPORT_JSON`. Imported profile data and chat history are preserved, but old scrypt password hashes are discarded; each imported user must create a new Supabase Auth password by registering with the same username and email. If you have no old JSON files or backup, Supabase cannot recover the missing accounts.

New sign-ups use Supabase Auth and can sign in immediately without a confirmation email. The app keeps a per-IP sign-in and sign-up attempt limit to reduce abuse. Supabase controls its own email sending quotas; the app does not disable those platform limits. Users can request a password-reset link from the sign-in screen, which still sends an email.

To create the `solosinned` developer account automatically when the account store does not already contain it, set `OWNER_BOOTSTRAP_PASSWORD` in the server environment before starting Orbit. Use a deployment secret for this value; it is hashed before being saved, and setting it does not change an existing account's password. The generated account uses `solosinned@localhost.invalid` as its email.

### Keep accounts across Railway deploys

Railway containers do not keep files between deployments unless the service has a persistent volume. In the Railway service settings, add a volume and mount it at `/data`. Orbit automatically saves `users.json` in the mounted volume using Railway's `RAILWAY_VOLUME_MOUNT_PATH`. You can instead set `USER_STORE_PATH` to an absolute file path inside your mounted volume.

**With Supabase and a volume, everything except logins lives on the volume.** Supabase allows a limited amount of downloading a month, and a site that keeps its data there downloads all of it at every restart. The first time Orbit starts with a volume attached, it copies the whole `orbit_state` table into `orbit.db` on the volume, checks it, and uses that from then on. If anything goes wrong it carries on with Supabase and tries again at the next start. Supabase still handles sign-in, sign-up and password resets.

- **If the project is over its limits**, Supabase's API refuses everything, but the database still answers. Set `SUPABASE_DB_URL` to the connection string from Supabase's Connect button (Session pooler) and the copy goes straight through the database. It also brings everyone's password hashes, so people can sign in while Supabase can't check passwords. Remove the variable once the move is done.
- **Chat files** are copied to `orbit-files` in the background, and new ones are saved there. Supabase Storage keeps a copy of them, up to 500 MB. Uploads stop when less than 400 MB is free on the volume.
- **Daily backups** go to the private `orbit-backups` bucket in Supabase Storage, and the last three are kept. The Backup page in Developer tools shows when the last one ran. If they don't fit in the free gigabyte, the biggest pictures and songs are left out.
- **If the volume is lost**, attach a new, empty one: Orbit restores the latest backup by itself. If the volume is only detached, Orbit refuses to start rather than use the old copy in Supabase.
- **The old copy** stays in the `orbit_state` table. Once you're happy with the move, free the space by running this in Supabase's SQL editor. It keeps the note that says the data moved:

  ```sql
  begin;
  create temp table note on commit drop as select * from public.orbit_state where id = 'meta:moved-to-disk';
  truncate public.orbit_state;
  insert into public.orbit_state select * from note;
  commit;
  ```

- `ORBIT_DATABASE=supabase` goes back to keeping the data in Supabase, starting from that old copy. Nothing posted since the move is in it.

The latest 200 channel messages and direct-message history per conversation are saved in `users.json.messages.json` beside the account store. On Railway, keep this file on the same `/data` volume as the account file. The chat can load older messages from the channel history control. Sign-ins are saved too (as `session:*` rows in Supabase, or `users.json.sessions.json` beside the account store), so a restart or deploy doesn't sign anyone out. Only a hash of each sign-in token is stored. Typing indicators and voice rooms are temporary and reset when the server restarts.

## Community features

- **Levels and XP:** members earn 15–25 XP for chatting, at most once a minute, and a weekly and all-time leaderboard ranks them. Daily streaks count consecutive days with a message.
- **Profiles:** nickname, time zone (shows local time), birthday (month and day; a wish is posted on the day), "now listening", a mood (an emoji and a short line, like a custom status, that can clear itself after a set time), live "now playing" from Last.fm, a showcased message, and kudos (one per person per day). Getting kudos pops up an announcement with a Close button.
- **Chat commands:** `/roll 2d6`, `/coinflip`, `/8ball`, `/shrug`, `/me`, and `/trivia`. Results are generated on the server, and dice rolls can't be edited. In trivia, the first correct answer wins 50 XP; the person who started a round can't answer it, and a channel can start a new round once a minute.
- **Polls and events:** polls can be anonymous, end automatically, and hide results until they end. Events take RSVPs, and everyone going is @mentioned 15 minutes before the start.
- **Messaging:** voice messages (up to 2 minutes), scheduled messages, DM read receipts (shown only when both people allow them), and per-channel notification levels.
- **Appearance:** an accent color, compact mode, and text size, saved per device.
- **Owner and developer tools** (Developer tools panel): analytics, ban appeals (banned members appeal from the sign-in screen after entering their password), maintenance mode with an optional read-only chat, question of the day, birthday settings, scheduled and expiring announcements, and a developer-only backup download without passwords or Vortex tokens.
- **Invites:** every member gets an invite link. When someone joins with it and sends 3 messages, the inviter gets 100 XP and counts toward the Recruiter and Ambassador badges.
- **Rewards:** a daily reward (25 XP, growing to 50 over six days in a row), 15 achievement badges shown on profiles, and an XP shop with about 60 items: name colors, 20 name animations, name fonts and avatar rings. They show in chat and in the member list. Spending XP never lowers your level. Developers have unlimited XP to spend, are left off the leaderboards, and can gift XP (Gift XP on a profile or in the member list). A gift pops up on the member's screen, and the XP is added when they press Claim; unclaimed gifts wait until their next visit.
- **Interest roles:** members pick roles like Gamers or Artists in **Interest roles**, and `@gamers` pings everyone in that role. Owners edit the list in Developer tools → Community.
- **Custom roles:** owners and developers create roles with a color and an uploaded icon in Developer tools → Community, and give them out from the member list. They look like staff ranks but grant no permissions.
- **Private channels:** the owner can set a custom invite code (or make a new random one), and members can leave. Developers see every private channel (not group DMs) under **All private channels**. In a private channel, the member list shows only the people in it.
- **Videos and files:** members send MP4/WebM/MOV videos and any file up to 25 MB. Images, videos and files unlock at 1,500 XP (staff are exempt). Files are stored outside app memory: in a private Supabase Storage bucket named `orbit-files` (created automatically), or in `users.json.uploads/` locally. Only people who can see the message can open the file; anything that isn't a video or image always downloads.
- **Group DMs:** 3–10 people, started from the **+** next to Direct messages. Anyone in the group can add people, rename it or leave.
- **Chat:** `**bold**`, `*italic*`, `__underline__`, `~~strike~~`, `` `code` ``, ```` ```blocks``` ````, and `||spoilers||` everywhere. Links get previews, and **Copy link** on a message makes a link that jumps straight to it. Admins upload custom `:emoji:` and stickers.
- **#forum:** posts with a title and up to 3 tags, filterable by tag, with replies in each post's thread.
- **Media and watch together:** the grid button shows every image and sticker shared in a channel. The TV button starts a synced YouTube watch party for everyone in the channel.
- **Safety:** auto-moderation (blocked words, holding back links from accounts under 24 hours old, and a spam auto-mute) in Developer tools → Safety, plus an audit log of staff actions. Members can turn on two-factor sign-in with an authenticator app, see where they're signed in, and sign out other devices.
- **Live and installable:** chat updates arrive instantly over a live connection, with polling as a fallback. Orbit can be installed as an app and sends push notifications for DMs and mentions.

Community data (settings, appeals, scheduled items and analytics) is stored as `extra:*` rows in Supabase, or in `users.json.extras.json` beside the local account store. Game and feature data (economy, bounties, cyberware, events and the rest) is stored as one `extraPlus:<feature>` row per feature, so a change to one feature only re-uploads that feature. Older saves that kept it all in a single `extra:plus` row load as before and are converted on the next save. Analytics only count activity from when this feature was deployed.

## Rules and staff applications

`#rules` is at the top of the channel list. Everyone can read it, but only staff can post there, so paste the server rules in as a staff member.

The shield button under the music button opens **Staff applications**. Members fill in a short questionnaire (accounts must be 3 days old, one application at a time, and a 7-day wait after a denial). Staff who open it see the submitted applications instead of the form. Managers, co-owners, owners and developers can accept or deny each one with a note, and the applicant sees the result. Owner tools can also open or close applications. Accepting doesn't change anyone's rank; give them Trial Mod from the staff panel.

## Possible alts (developers)

Developer tools has a **Possible alts** filter, and each member's row shows accounts that look connected:

- **Same device**: they used Orbit in the same browser (Orbit gives each browser a long-lived random ID). Very likely the same person.
- **Same network**: they used the same IP address. This could also be family or roommates. A network shared by more than 6 accounts (a school, library or mobile carrier) is ignored.

Raw IP addresses aren't stored, only keyed hashes. Someone who clears cookies and uses a VPN won't be linked. Only developers can see this.

## Mirror links

Members can open **Mirror links** in the sidebar to get another address for Orbit, such as `k3x9q2ab.esakura.lol`, for networks that block the main domain. Each member can make 3 links in any rolling 7 days; a slot frees up 7 days after it was used. Links keep working after that, unless the member is banned. Logins don't carry across domains, so people sign in again on a mirror.

Only generated subdomains are served. Any other subdomain of the mirror domain gets a "link doesn't exist" page, so the weekly limit can't be skipped by typing a random address.

To turn mirrors on in production:

1. In your DNS provider, add a wildcard record for `*.esakura.lol` pointing at the Railway service (the same target as the main domain's record).
2. In Railway, open the service's **Settings → Networking** and add `*.esakura.lol` as a custom domain so Railway serves and issues certificates for every subdomain.
3. Set `MIRROR_DOMAIN` if your domain isn't `esakura.lol`. Set it to an empty value to hide the feature.

## Events and fun

The Events button (and the banner over the chat) shows what's going on:

- **XP events**: Owners and Co-Owners can start double or triple message XP for a set time.
- **Server quests**: a shared message goal; everyone who helps gets an XP gift when it's reached.
- **Giveaways**: members enter, winners are drawn automatically when time runs out, and the prize arrives as a claimable XP gift.
- **Mystery boxes** (Events panel and XP shop): 200 XP for a random XP prize or a shop item you don't own yet, up to 10 a day.
- **XP tips**: members can tip 5–100 XP from their balance to someone else (200 a day, accounts 3+ days old).
- **Birthdays**: 🎂 next to the name on the day, plus a 250 XP gift once a year.
- **Guestbooks** on profiles, and a **profile anthem** (set from the music player) that plays when someone opens your profile.
- **Listening parties**: start one from the music player; everyone who joins hears the same song in sync and can add songs to the queue.
- **Top listeners** tab on the leaderboard (time in Orbit's player this week).
- Developers can post an **update log** that pops up once for everyone and **gift XP to everyone online**. Owner tools' Analytics shows members online over the last day and active members per day.

## Vortex live chat

`#vortex-global` is a live, two-way bridge to one channel in your Vortex guild:
- Messages from Vortex (and Discord-linked guilds) appear in Orbit with the sender's name, avatar, guild tag, formatting, emotes, images and GIFs.
- Orbit members with a linked Vortex account chat through their own Vortex session. Replies, edits and deletes sync, and reports go to Vortex staff.
- Members accept the channel rules before their first message, and the Rules button keeps them viewable. Slash commands like `/timeout` run on Vortex.

Setup:
1. In your Vortex app, set the connection to **npm SDK**, turn on a guild, give the guild a tag, and add `https://esakura.lol` under **Domains**.
2. In Railway, set `VORTEX_CLIENT_SECRET` and `VORTEX_REDIRECT_URI` (`https://esakura.lol/auth/vortex/callback`). `VORTEX_BRIDGE_CHANNEL_ID` is optional: without it, Orbit uses the guild's shared channel (or its only channel) and logs the ID it picked.
3. Members who linked Vortex before the guild was turned on are asked to reconnect once, so their sign-in includes chat permission.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Address the web server listens on |
| `PORT` | `3000` | Web server port |
| `USER_STORE_PATH` | `data/users.json`, or `users.json` in `RAILWAY_VOLUME_MOUNT_PATH` when set | Account data file |
| `OWNER_BOOTSTRAP_PASSWORD` | unset | Password used to create the default developer account if it does not exist |
| `OWNER_USERNAME` | `solosinned` | Username promoted to developer on startup |
| `SUPABASE_URL` | unset | Supabase project URL; enables Supabase persistence and Auth |
| `SUPABASE_PUBLISHABLE_KEY` | unset | Supabase publishable key used for Auth requests |
| `SUPABASE_SECRET_KEY` | unset | Server-only Supabase key used to access the private Postgres state table |
| `SUPABASE_AUTH_REDIRECT_URL` | `https://esakura.lol/` | Allowed redirect target for Supabase password-recovery emails |
| `SUPABASE_DB_URL` | unset | Database connection string, only for moving to a volume while Supabase's API is blocked |
| `ORBIT_DATABASE` | unset | `supabase` keeps the data in Supabase even when there is a Railway volume |
| `SUPABASE_IMPORT_JSON` | `false` | Import local JSON data into Supabase on the first startup only |
| `COOKIE_SECURE` | `false` | Set to `true` when serving the site over HTTPS |
| `VOICE_ICE_SERVERS` | Cloudflare STUN | Optional JSON array of WebRTC ICE server objects; configure TURN credentials as deployment secrets for networks that need a relay |
| `MIRROR_DOMAIN` | `esakura.lol` | Domain whose random subdomains are handed out as mirror links; empty turns mirror links off |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | generated | Optional Web Push keys. If unset, Orbit generates a pair once and stores it with the community data, so push keeps working across deploys |
| `VAPID_SUBJECT` | `https://esakura.lol` | Contact URL or `mailto:` sent to push services |

For example, set `VOICE_ICE_SERVERS` to a JSON value like `[{"urls":"turn:turn.example.com:3478","username":"...","credential":"..."}]` using your TURN provider's values. Keep relay credentials in deployment secrets, not in source control, and prefer short-lived credentials because signed-in clients receive the ICE configuration.

The site has `#general`, `#ideas`, and `#off-topic` channels, plus invite-only private channels and private one-to-one direct messages. Channel owners can rotate and share invite codes; a user can own up to 20 private channels, with 200 private channels maximum. The channel list shows unread counts and mentions, offers a jump to the next unread message, and lets each user mute notifications per channel. Start a DM from another member's profile; blocking a user hides their channel messages and prevents direct messages in either direction.

Channel messages and DMs support PNG/JPEG/WebP image attachments up to 4 MB and replies. Channel owners and staff can start polls and scheduled events with calendar downloads. Any member can report a message; staff can review, resolve, or dismiss reports from the Reports panel. The members panel separates online and offline accounts.

Voice chat is small-group peer-to-peer audio, limited to 8 participants per channel. Browsers request microphone access, and participants may be able to see each other's network addresses. The default STUN server helps peers connect across some NATs; networks that require TURN need a TURN server configured through `VOICE_ICE_SERVERS`. For example, provide a JSON array with a TURN URL, username, and credential through your deployment's secret settings. Voice rooms and signaling are temporary and are not stored in chat history.

New members see a skippable Getting started guide with channel descriptions, topic interests, a notification style, and a four-item checklist. Progress and preferences are saved with the account and can be reopened from the channel list.

Members can set a short bio, upload a PNG/JPEG/WebP profile picture and banner, add profile music, and choose from built-in avatar decorations and animated profile effects. The bundled Discord-style assets include 41 animated avatar decorations, 10 profile overlays, and a video profile effect. Profile fields are saved with the account data, while selected effects are served separately from their asset files. The original vector rank icons appear in member lists, messages, and profiles; profiles show both the icon and rank name.

The account named `solosinned` (or the username configured with `OWNER_USERNAME`) is promoted to Developer on startup, including accounts created through registration. Developer is the highest rank, above Owner. Developers see Developer tools, can manage accounts and ranks, use all moderation actions, and send announcements to everyone. Announcements appear on signed-in users' screens and in the bell notification panel. The latest 100 announcements are saved beside the account store in `users.json.announcements.json` (or the configured account-store filename), and each user's read position is saved with their account. Ranks, highest first: Developer, Owner, Co-Owner, Manager, Admin, Head Mod, Senior Mod, Moderator, Trial Mod, Member. Staff can only act on ranks below their own. Owners and Co-Owners use Owner tools (account directory, profile edits, ranks, bans); Co-Owners can't act on Owners or make Owners/Co-Owners. Everyone from Trial Mod to Manager uses the Staff actions panel: Trial Mods warn and mute for up to an hour; Moderators can also unmute; Senior Mods can time out and delete messages from lower ranks; Head Mods and Admins can also ghost and pin; Managers can also ban and hand out ranks below Manager. The Staff guide button (visible to staff) explains what each rank can do and is expected to do. Mute, ghost, and timeout actions prompt for a duration and reason, then Orbit posts a notice in the selected channel. The account directory shows email, creation date, message count, active time, rank, warnings, and moderation state. Profile edits, ranks, moderation actions, message counts, and activity time are saved with account data; chat messages and DMs are persisted in the companion message-history file.

Channel messages support emoji reactions, threaded replies, pins, editing and deletion, search by text or author, and live typing indicators. Developers, owners, and admins can pin messages; authors can edit or delete their own messages, while staff above an author's rank can delete them. Message changes synchronize through polling. Announcements support update, event, and urgent categories. Member lists show rank-colored badges and can be filtered by username or rank; each browser can choose a Violet, Ocean, Rose, or Orange theme from the bottom of the channel list, saved locally. Menus and new cards animate into view, and animations respect the browser's reduced-motion preference.

Run the tests with `npm test`.

## Last.fm "now playing"

Members can link their Last.fm username in Edit profile. While they're online, what they're playing shows under their name in the member list and on their profile. Spotify, Apple Music, YouTube Music and others can send plays to Last.fm (on last.fm: Settings → Applications → Spotify). To switch it on, create a free API key at https://www.last.fm/api/account/create and set it as `LASTFM_API_KEY` in your hosting environment. Without the key, the Last.fm field is shown but nothing is looked up.

## Music player

The headphones button in the left rail (under the server icon) turns the channel sidebar into a music player; on phones it's under You → Music. Members search for a song or artist and results pop up as they type. Search uses [Audius](https://audius.co), which is free, needs no key, and plays full songs (mostly independent artists). They can also paste a SoundCloud link. Music keeps playing while they chat, and the next search result plays when a song ends. What they're playing shows under their name in the member list and on their profile, where others can press "Listen along on Orbit". Members can turn off "Show what I'm playing" in the player. Searches are cached for 10 minutes and limited to 20 a minute per member.
