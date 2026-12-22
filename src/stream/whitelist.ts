// A world's verified list, kept by the community's own Discord app through slash commands.
// Discord sends each command here (no bot token on the server, none in the world): members /link their
// VRChat name, moderators /verify or /unverify them after checking age their own way. The world reads only
// short scrambled codes of verified names (GET /vrc/whitelist/{name}), so the list can't be read as names.
// Scrambling: FNV-1a 32-bit over salt + "|" + the name lowercased and trimmed, the same in MelloGate.cs.
// It stops casual reading, not someone who already has a name to try.

export const DISCORD_KEY_RE = /^[0-9a-f]{64}$/;
const NAME_MAX = 32;
/** Manage Roles or Administrator: who may verify. */
const MOD_BITS = (1n << 28n) | (1n << 3n);
const EPHEMERAL = 64;

export function nameCode(salt: string, name: string): string {
	const s = `${salt}|${name.trim().toLowerCase()}`;
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
	return h.toString(16).padStart(8, "0");
}

const hex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (b) => parseInt(b, 16));

/** Discord signs every request with the app's Ed25519 key; anything unsigned is refused. */
export async function signedByDiscord(publicKey: string, signature: string, timestamp: string, body: string): Promise<boolean> {
	if (!DISCORD_KEY_RE.test(publicKey) || !/^[0-9a-f]{128}$/.test(signature) || !/^\d{1,12}$/.test(timestamp)) return false;
	if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
	try {
		const key = await crypto.subtle.importKey("raw", hex(publicKey), { name: "Ed25519" }, false, ["verify"]);
		return await crypto.subtle.verify("Ed25519", key, hex(signature), new TextEncoder().encode(timestamp + body));
	} catch {
		return false;
	}
}

export interface Members {
	link(discordId: string, vrcName: string): "new" | "same" | "changed";
	verify(discordId: string, by: string, on: boolean): string | null;
	count(): number;
}

type Interaction = {
	type: number;
	data?: { name: string; options?: { name: string; value: string }[] };
	member?: { permissions?: string; user?: { id: string; username: string } };
	user?: { id: string; username: string };
};

const say = (content: string) => ({ type: 4, data: { content, flags: EPHEMERAL } });

/** One Discord interaction → the reply Discord shows (only to the person who ran the command). */
export function answer(it: Interaction, members: Members): unknown {
	if (it.type === 1) return { type: 1 };
	if (it.type !== 2 || !it.data) return say("Unknown command.");
	const who = it.member?.user ?? it.user;
	if (!who || !it.member) return say("Use this command in the community's server.");
	const opt = (n: string) => it.data?.options?.find((o) => o.name === n)?.value ?? "";
	const mod = (BigInt(it.member.permissions ?? "0") & MOD_BITS) !== 0n;
	switch (it.data.name) {
		case "link": {
			const name = opt("name").trim();
			if (!name || name.length > NAME_MAX) return say(`Send your VRChat display name, up to ${NAME_MAX} characters.`);
			const r = members.link(who.id, name);
			return say(r === "same" ? `You're already linked as ${name}.` : `Linked as ${name}. A moderator will check your age and verify you.${r === "changed" ? " Your name changed, so you need verifying again." : ""}`);
		}
		case "verify":
		case "unverify": {
			if (!mod) return say("Only moderators can do that.");
			const name = members.verify(opt("user"), who.username, it.data.name === "verify");
			if (!name) return say("That member hasn't used /link yet.");
			return say(it.data.name === "verify" ? `${name} is verified. The world picks it up within a few minutes.` : `${name} is no longer verified.`);
		}
		case "whitelist":
			if (!mod) return say("Only moderators can do that.");
			return say(`${members.count()} verified.`);
	}
	return say("Unknown command.");
}

/** The commands to register with Discord (scripts/discord-commands.mjs). */
export const COMMANDS = [
	{ name: "link", description: "Link your VRChat display name", options: [{ type: 3, name: "name", description: "Your VRChat display name", required: true, max_length: NAME_MAX }] },
	{ name: "verify", description: "Moderators: verify a member after checking their age", default_member_permissions: "268435456", options: [{ type: 6, name: "user", description: "Member", required: true }] },
	{ name: "unverify", description: "Moderators: remove a member's verification", default_member_permissions: "268435456", options: [{ type: 6, name: "user", description: "Member", required: true }] },
	{ name: "whitelist", description: "Moderators: how many members are verified", default_member_permissions: "268435456" },
];
