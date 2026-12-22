// Registers the world whitelist's slash commands (/link, /verify, /unverify, /whitelist) with your Discord app.
// Run once, and again if the commands change:
//   DISCORD_APP_ID=... DISCORD_BOT_TOKEN=... node scripts/discord-commands.mjs
// The token is read from the environment for this one request and never written anywhere.
// Then set the app's Interactions Endpoint URL to https://<server>/api/stream/v1/venues/<world>/discord
// and send its public key as "discordApp" in the world's settings (docs/stream/vrchat-world.md).
import { COMMANDS } from "../src/stream/whitelist.ts";

const app = process.env.DISCORD_APP_ID;
const token = process.env.DISCORD_BOT_TOKEN;
if (!app || !token) {
	console.error("Set DISCORD_APP_ID and DISCORD_BOT_TOKEN.");
	process.exit(1);
}
const res = await fetch(`https://discord.com/api/v10/applications/${encodeURIComponent(app)}/commands`, {
	method: "PUT",
	headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
	body: JSON.stringify(COMMANDS),
});
console.log(res.ok ? `Registered ${COMMANDS.length} commands.` : `Discord said ${res.status}: ${await res.text()}`);
process.exit(res.ok ? 0 : 1);
