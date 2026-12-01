# YouTube Live (official API) → BetterYTS Stream

BetterYTS Stream Desktop reads your YouTube live chat through the official YouTube Data API v3 with read-only access. You sign in with **your own Google OAuth client**, so the API quota (10,000 units a day for a new project) belongs to you and isn't shared with other streamers.

## One-time setup (about 5 minutes)

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create a project (any name).
2. **APIs & Services → Library**: enable **YouTube Data API v3**.
3. **APIs & Services → OAuth consent screen**: user type **External**, fill in the app name and your email, and add yourself under **Test users**. You don't need to publish the app.
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**: application type **TVs and Limited Input devices**.
5. In the console, paste the **client ID** and **client secret** into the YouTube row and press **Connect YouTube**. Go to google.com/device and enter the code shown.

The client secret and refresh token are stored in your system keychain. The only permission requested is `youtube.readonly`.

## What it does

- Finds your active broadcast and reads its chat. With no live broadcast it checks every 2 minutes.
- `!sr`, `!video` and `!shoutout` become requests. Super Chats and Super Stickers are `cheer` events (amount in the currency's units, `currency` field), new members and milestones are `subscribe`, and gifted memberships are `gift` events (amount = count). All of them can trigger automations.
- Messages already in chat when it connects are skipped, so restarting doesn't fire triggers again.

## Quota

A chat page costs 5 units and a broadcast lookup costs 1. The app keeps to 9,000 units per day and paces itself so the rest of the day's budget lasts at least 6 hours of streaming: about one page every 12 seconds at the start of the day, never faster than YouTube asks. When the quota runs out, the console says so and chat resumes after midnight Pacific time. The count is kept in memory, so restarting the app resets it; Google's own limit still applies.

If you also use Streamer.bot, remove its YouTube chat trigger so requests aren't sent twice.
