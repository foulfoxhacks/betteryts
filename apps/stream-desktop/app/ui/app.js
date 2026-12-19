// BetterYTS Stream Desktop: Get Live console. Talks only to the Rust commands in src/main.rs.
// All request data (titles, names, input) is untrusted: it is written with textContent, never HTML.
"use strict";

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
	const n = document.createElement(tag);
	if (cls) n.className = cls;
	if (text !== undefined) n.textContent = text;
	return n;
};

const KIND = { song: "Song", video: "Video", shoutout: "Shoutout" };
const LABELS = { queued: "Queued", pending_approval: "Needs approval", approved: "Approved", dispatching: "Sending to player", playing: "Playing", completed: "Completed", rejected: "Rejected", skipped: "Skipped", failed: "Failed", cancelled: "Removed", resolving: "Looking up", received: "Received" };
const filters = { active: "all", history: "all" };
let settings = null;
let last = null;
let pollTimer = null;
let busy = false;

function toast(message) {
	const t = $("toast");
	t.textContent = String(message).slice(0, 300);
	t.hidden = false;
	clearTimeout(toast.timer);
	toast.timer = setTimeout(() => (t.hidden = true), 5000);
}

async function run(fn) {
	if (busy) return;
	busy = true;
	try {
		await fn();
	} catch (e) {
		toast(typeof e === "string" ? e : "Something went wrong. Try again.");
	} finally {
		busy = false;
	}
}

// ---- profile ----
function initials(name) {
	return (name || "B").trim().split(/\s+/).slice(0, 2).map((w) => w[0] || "").join("").toUpperCase() || "B";
}
function showProfile() {
	const p = settings.profile;
	$("name").value = p.displayName;
	$("handle").value = p.handle;
	$("venue").value = p.venue;
	$("avatar").textContent = initials(p.displayName);
	$("t-discord").checked = !!settings.discord?.enabled;
	$("t-tiktok").checked = !!settings.tikfinity?.enabled;
	$("t-world").checked = !!settings.world?.enabled;
	if (document.activeElement !== $("world-name")) $("world-name").value = settings.world?.name || "";
	$("t-sb").checked = !!settings.streamerbot?.enabled;
	$("t-obs").checked = !!settings.obs?.enabled;
	$("t-api").checked = !!settings.localApi;
	$("t-up").checked = settings.checkUpdates !== false;
	$("t-vr").checked = !!settings.vrchatInput;
	$("t-vrq").checked = !!settings.vrchatOscquery;
	if (settings.youtube?.clientId && !$("yt-id").value) $("yt-id").value = settings.youtube.clientId;
	$("t-replies").checked = !!settings.twitch?.replies;
}
let profileTimer = null;
for (const id of ["name", "handle", "venue"]) {
	$(id).addEventListener("input", () => {
		$("avatar").textContent = initials($("name").value);
		clearTimeout(profileTimer);
		profileTimer = setTimeout(async () => {
			try {
				settings = await invoke("save_profile", { profile: { displayName: $("name").value, handle: $("handle").value, venue: $("venue").value } });
			} catch (e) {
				toast(e);
			}
		}, 600);
	});
}

// ---- session timer (local start time per session code) ----
function liveSinceKey() {
	return `bys.liveSince.${settings.sessionCode}`;
}
function tickClock() {
	if (!settings?.sessionCode) return;
	const since = Number(localStorage.getItem(liveSinceKey())) || Date.now();
	const s = Math.max(0, Math.floor((Date.now() - since) / 1000));
	const pad = (n) => String(n).padStart(2, "0");
	const clock = $("clock");
	clock.replaceChildren(pad(Math.floor(s / 3600)), el("small", "", "h"), " : ", pad(Math.floor((s % 3600) / 60)), el("small", "", "m"), " : ", pad(s % 60), el("small", "", "s"));
}

// ---- rendering ----
function itemNode(r, historyList) {
	const kind = KIND[r.kind] ? r.kind : "song";
	const node = el("article", `item ${r.state} k-${kind}`);
	const thumb = r.media?.thumbnail || (r.media?.id ? `https://i.ytimg.com/vi/${encodeURIComponent(r.media.id)}/mqdefault.jpg` : "");
	if (thumb.startsWith("https://i.ytimg.com/")) {
		const img = el("img");
		img.src = thumb;
		img.alt = "";
		img.loading = "lazy";
		node.append(img);
	} else node.append(el("div", "noart"));
	const mid = el("div");
	const title = el("div", "t", kind === "shoutout" ? r.input : r.media?.title || r.input || "Request");
	title.append(el("span", `kind ${kind}`, KIND[kind]));
	mid.append(title);
	mid.append(el("div", "s", [r.media?.creator, r.requester && `requested by ${r.requester}`, r.platform].filter(Boolean).join(" · ")));
	if (historyList && r.message && r.state !== "completed") mid.append(el("div", "s", r.message));
	node.append(mid);
	const side = el("div", "side-col");
	side.append(el("span", `tag ${r.state}`, LABELS[r.state] || r.state));
	if (!historyList) {
		if (r.state === "pending_approval") {
			side.append(button("Approve", "primary", () => act("approve", r.id)));
			side.append(button("Reject", "", () => act("reject", r.id)));
		} else if (["queued", "dispatching", "playing"].includes(r.state)) {
			side.append(button("Mark as completed", "", () => act("complete", r.id)));
		}
	}
	node.append(side);
	return node;
}
function button(text, cls, onClick) {
	const b = el("button", `btn small ${cls}`, text);
	b.type = "button";
	b.addEventListener("click", onClick);
	return b;
}
function renderList(id, rows, historyList) {
	const f = filters[id];
	const shown = rows.filter((r) => f === "all" || (id === "active" ? (r.kind || "song") === f : r.state === f));
	const box = $(id);
	if (!shown.length) {
		box.replaceChildren(el("p", "empty", historyList ? "Nothing here yet." : "No requests in the queue."));
		return;
	}
	box.replaceChildren(...shown.map((r) => itemNode(r, historyList)));
}
function render(q) {
	last = q;
	$("s-received").textContent = q.stats.received;
	$("s-accepted").textContent = q.stats.accepted;
	$("s-rejected").textContent = q.stats.rejected;
	$("s-completed").textContent = q.stats.completed;
	const kinds = q.kinds || { song: true, video: false, shoutout: false };
	$("t-songs").checked = kinds.song;
	$("t-videos").checked = kinds.video;
	$("t-shoutouts").checked = kinds.shoutout;
	$("pause").textContent = q.intake ? "Pause" : "Go live";
	$("conn").textContent = q.destinationOnline ? "Connected · player online" : "Connected · no player connected";
	$("session-pill").textContent = `${q.code} · ${q.command}`;
	$("session-pill").hidden = false;
	renderList("active", q.active, false);
	renderList("history", q.history, true);
}

for (const group of document.querySelectorAll(".filters")) {
	group.addEventListener("click", (e) => {
		const b = e.target.closest("button");
		if (!b) return;
		for (const x of group.querySelectorAll("button")) x.classList.toggle("on", x === b);
		filters[group.dataset.list] = b.dataset.f;
		if (last) render(last);
	});
}

// ---- Pear Desktop playback ----
const PLAYER = { off: "Pear Desktop: off", not_authorized: "Pear Desktop: authorize again", unreachable: "Pear Desktop: not running", ready: "Pear Desktop: ready" };
let playerOn = false;
async function refreshPlayer() {
	try {
		const p = await invoke("player_status");
		playerOn = p.state !== "off" && p.state !== "";
		$("player-state").textContent = PLAYER[p.state] || "Pear Desktop: starting";
		const now = p.nowPlaying ? `Now playing: ${p.nowPlaying.title}${p.nowPlaying.artist ? ` — ${p.nowPlaying.artist}` : ""}` : "";
		$("player-now").textContent = now || p.lastResult || "";
		$("pear-btn").textContent = playerOn && p.state !== "not_authorized" ? "Disconnect" : "Connect Pear Desktop";
	} catch {
		/* keep the last status */
	}
}
$("pear-btn").addEventListener("click", () =>
	run(async () => {
		if (playerOn && $("pear-btn").textContent === "Disconnect") {
			await invoke("pear_disconnect");
		} else {
			toast("Open Pear Desktop and click Allow for “betteryts-stream” (you have two minutes).");
			await invoke("pear_connect");
			toast("Pear Desktop connected. Approved requests now play there.");
		}
		await refreshPlayer();
	}),
);

$("t-discord").addEventListener("change", (e) =>
	run(async () => {
		settings = await invoke("set_discord", { enabled: e.target.checked });
		toast(settings.discord.enabled ? "Discord presence on. Viewer names stay hidden." : "Discord presence off.");
	}),
);

// ---- Twitch ----
let twitchState = "off";
async function refreshTwitch() {
	try {
		const t = await invoke("twitch_status");
		twitchState = t.state || "off";
		const info = $("twitch-info");
		if (twitchState === "waiting_for_approval" && t.userCode) {
			$("twitch-state").textContent = "Twitch: waiting for approval";
			info.replaceChildren("Enter ", el("span", "code", t.userCode), " at twitch.tv/activate");
		} else {
			$("twitch-state").textContent =
				twitchState === "connected" ? `Twitch: @${t.login}${typeof t.viewers === "number" ? ` · ${t.viewers} watching` : ""}` : twitchState === "connecting" ? "Twitch: connecting…" : twitchState === "error" ? "Twitch: problem" : "Twitch: off";
			info.textContent = (twitchState === "error" ? t.error : t.lastEvent) || "";
		}
		$("twitch-btn").textContent = ["connected", "connecting"].includes(twitchState) ? "Disconnect" : "Connect Twitch";
	} catch {
		/* keep the last status */
	}
}
$("twitch-btn").addEventListener("click", () =>
	run(async () => {
		if (["connected", "connecting"].includes(twitchState)) {
			await invoke("twitch_disconnect");
		} else {
			const code = await invoke("twitch_connect");
			toast(`Go to twitch.tv/activate and enter ${code.userCode}. Chat commands: !sr, !video, !shoutout.`);
		}
		await refreshTwitch();
	}),
);

// ---- YouTube (official API, the streamer's own Google OAuth client) ----
let ytState = "off";
const YT_LABEL = { connected: "live chat", waiting_for_stream: "waiting for a live stream", connecting: "connecting…", quota: "quota used up for today", error: "problem" };
async function refreshYouTube() {
	try {
		const t = await invoke("youtube_status");
		ytState = t.state || "off";
		const info = $("yt-info");
		if (ytState === "waiting_for_approval" && t.userCode) {
			$("yt-state").textContent = "YouTube: waiting for approval";
			info.replaceChildren("Enter ", el("span", "code", t.userCode), " at google.com/device");
		} else {
			$("yt-state").textContent = `YouTube: ${YT_LABEL[ytState] || "off"}${t.title ? ` · ${t.title}` : ""}`;
			info.textContent = (["error", "quota"].includes(ytState) ? t.error : t.lastEvent) || "";
		}
		const on = ytState !== "off" && ytState !== "error";
		$("yt-btn").textContent = on ? "Disconnect" : "Connect YouTube";
		$("yt-id").hidden = $("yt-secret").hidden = on;
	} catch {
		/* keep the last status */
	}
}
$("yt-btn").addEventListener("click", () =>
	run(async () => {
		if (ytState !== "off" && ytState !== "error") {
			await invoke("youtube_disconnect");
		} else {
			const code = await invoke("youtube_connect", { clientId: $("yt-id").value, clientSecret: $("yt-secret").value });
			$("yt-secret").value = "";
			toast(`Go to google.com/device and enter ${code.userCode}. Chat commands: !sr, !video, !shoutout.`);
		}
		await refreshYouTube();
	}),
);

$("t-replies").addEventListener("change", (e) =>
	run(async () => {
		settings = await invoke("set_twitch_replies", { on: e.target.checked });
		if (settings.twitch.replies) toast("Replies on. Disconnect and connect Twitch again once to allow chat messages.");
	}),
);

$("overlay-btn").addEventListener("click", () =>
	run(async () => {
		await navigator.clipboard.writeText(await invoke("overlay_url", { variant: $("overlay-variant").value }));
		toast("Overlay URL copied. In OBS add a Browser Source and paste it. Keep it private: it includes the overlay key.");
	}),
);

// ---- OBS ----
$("t-obs").addEventListener("change", (e) =>
	run(async () => {
		settings = await invoke("set_obs", { enabled: e.target.checked });
	}),
);
$("obs-save").addEventListener("click", () =>
	run(async () => {
		await invoke("set_obs_password", { password: $("obs-pass").value });
		$("obs-pass").value = "";
		toast("OBS password saved in your system keychain.");
	}),
);

// ---- Emergency stop ----
function showStop(stopped) {
	$("estop-state").textContent = stopped ? "Automations: STOPPED" : "Automations: armed";
	$("estop-btn").textContent = stopped ? "Re-arm" : "Emergency stop";
	$("estop-btn").className = stopped ? "btn small" : "btn small danger";
	$("estop-btn").dataset.stopped = stopped ? "1" : "";
}
$("estop-btn").addEventListener("click", () =>
	run(async () => {
		const stopped = !!$("estop-btn").dataset.stopped;
		showStop(await invoke("emergency_stop", { on: !stopped }));
		toast(stopped ? "Automations re-armed." : "Emergency stop: every chain stopped. Re-arm to run them again.");
	}),
);
invoke("emergency_stop", {}).then(showStop, () => {});

// ---- VRChat input ----
async function refreshVr() {
	try {
		const a = await invoke("vrchat_avatar");
		$("vr-state").textContent = a.listening ? `VRChat input: ${a.avatarName || (a.avatarId ? "avatar" : "listening")}` : "VRChat input: off";
		$("vr-state").title = a.avatarId || "";
		const writable = a.parameters.filter((p) => p.writable).length;
		const detail = a.avatarId ? `${a.parameters.length} parameters, ${writable} settable` : a.listening ? "Change avatar in VRChat to load its parameters" : "";
		$("vr-info").textContent = a.error || [a.oscquery, detail].filter(Boolean).join(" · ");
	} catch {
		/* keep the last status */
	}
}
$("t-vr").addEventListener("change", (e) =>
	run(async () => {
		settings = await invoke("set_vrchat_input", { enabled: e.target.checked });
		refreshVr();
	}),
);
$("t-vrq").addEventListener("change", (e) =>
	run(async () => {
		settings = await invoke("set_vrchat_input", { enabled: $("t-vr").checked, oscquery: e.target.checked });
		refreshVr();
	}),
);

// ---- Updates (published releases on GitHub; nothing is downloaded by the app) ----
let updateUrl = "";
async function checkUpdates(force) {
	const u = await invoke("update_check", { force });
	updateUrl = u ? u.url : "";
	$("up-state").textContent = u ? `Update: ${u.version} available` : "Updates";
	$("up-info").textContent = u ? "Copy the link, download the installer and check it against its .sha256 file." : force ? "You have the newest published version." : "";
	$("up-btn").textContent = u ? "Copy link" : "Check now";
}
$("up-btn").addEventListener("click", () =>
	run(async () => {
		if (!updateUrl) return checkUpdates(true);
		await navigator.clipboard.writeText(updateUrl);
		toast("Release page link copied.");
	}),
);
$("t-up").addEventListener("change", (e) =>
	run(async () => {
		settings = await invoke("set_check_updates", { on: e.target.checked });
	}),
);
checkUpdates(false).catch(() => {});

// ---- Setup check ----
$("setup-btn").addEventListener("click", () =>
	run(async () => {
		const list = await invoke("setup_check");
		$("setup-list").replaceChildren(...list.map((c) => el("li", "", `${c.ok ? "✓" : "✗"} ${c.item}${c.hint ? ` — ${c.hint}` : ""}`)));
		$("setup-list").hidden = false;
		const todo = list.filter((c) => !c.ok).length;
		toast(todo ? `${todo} thing${todo === 1 ? "" : "s"} to set up before going live.` : "Everything is ready.");
	}),
);

// ---- PearConnect import (the pasted text goes to Rust; the token goes to the keychain) ----
$("pc-open").addEventListener("click", () => ($("pc-box").hidden = !$("pc-box").hidden));
$("pc-import").addEventListener("click", () =>
	run(async () => {
		const r = await invoke("import_pearconnect", { env: $("pc-env").value });
		$("pc-env").value = "";
		settings = await invoke("get_settings");
		$("pc-report").textContent = [`Imported: ${r.imported.join(", ") || "nothing"}`, ...r.skipped.map(([k, why]) => `${k}: ${why}`)].join(String.fromCharCode(10));
		toast(`Imported ${r.imported.length} setting${r.imported.length === 1 ? "" : "s"} from PearConnect.`);
	}),
);

// ---- Local API ----
$("t-api").addEventListener("change", (e) =>
	run(async () => {
		settings = await invoke("set_local_api", { enabled: e.target.checked });
	}),
);
for (const [id, rotate] of [["api-copy", false], ["api-rotate", true]]) {
	$(id).addEventListener("click", () =>
		run(async () => {
			await navigator.clipboard.writeText(await invoke("local_api_token", { rotate }));
			toast(rotate ? "New local API token copied. The old one no longer works." : "Local API token copied. Send it as: Authorization: Bearer <token>. Keep it private.");
		}),
	);
}

// ---- Streamer.bot ----
async function refreshSb() {
	try {
		const t = await invoke("streamerbot_status");
		const labels = { off: "off", connecting: "waiting for Streamer.bot", connected: "connected", error: "problem" };
		$("sb-state").textContent = `Streamer.bot: ${labels[t.state] || "off"}`;
		$("sb-info").textContent = (t.state === "error" ? t.error : t.lastEvent) || "";
	} catch {
		/* keep the last status */
	}
}
$("t-sb").addEventListener("change", (e) =>
	run(async () => {
		settings = await invoke("set_streamerbot", { enabled: e.target.checked });
		await refreshSb();
	}),
);

// ---- TikTok via TikFinity ----
async function refreshTikTok() {
	try {
		const t = await invoke("tikfinity_status");
		const labels = { off: "off", connecting: "waiting for TikFinity", connected: "connected", error: "TikFinity not running" };
		$("tiktok-state").textContent = `TikTok (TikFinity): ${labels[t.state] || "off"}${typeof t.viewers === "number" ? ` · ${t.viewers} watching` : ""}`;
		$("tiktok-info").textContent = (t.state === "error" ? t.error : t.lastEvent) || "";
	} catch {
		/* keep the last status */
	}
}
$("t-tiktok").addEventListener("change", (e) =>
	run(async () => {
		settings = await invoke("set_tikfinity", { enabled: e.target.checked });
		if (settings.tikfinity.enabled) toast("Open TikFinity and go live. Chat commands: !sr, !video, !shoutout.");
		await refreshTikTok();
	}),
);

// ---- VRChat world link ----
async function refreshWorld() {
	try {
		const w = await invoke("world_status");
		const labels = { off: "off", linking: "linking", linked: "linked", error: "not linked" };
		$("world-state").textContent = `VRChat world: ${labels[w.state] || "off"}${w.sent ? ` · ${w.sent} chat lines sent` : ""}`;
		if (w.state === "error" && w.error) $("world-info").textContent = w.error;
		else if (w.state === "linked") $("world-info").textContent = "Chat shows on the world's chat wall.";
	} catch {
		/* keep the last status */
	}
}
$("t-world").addEventListener("change", (e) =>
	run(async () => {
		try {
			settings = await invoke("set_world", { enabled: e.target.checked, name: $("world-name").value });
		} catch (err) {
			e.target.checked = false;
			throw err;
		}
		await refreshWorld();
	}),
);

// ---- actions ----
async function refresh() {
	try {
		render(await invoke("queue_state"));
	} catch (e) {
		$("conn").textContent = "Connection problem: retrying";
		if (/credential|Connect/.test(String(e))) showConnect();
	}
}
function act(action, id) {
	run(async () => {
		await invoke("moderate", { action, id });
		await refresh();
	});
}
function setKinds() {
	run(async () => {
		await invoke("set_kinds", { songs: $("t-songs").checked, videos: $("t-videos").checked, shoutouts: $("t-shoutouts").checked });
		await refresh();
	});
}
for (const id of ["t-songs", "t-videos", "t-shoutouts"]) $(id).addEventListener("change", setKinds);
$("pause").addEventListener("click", () =>
	run(async () => {
		await invoke("set_live", { on: !(last && last.intake) });
		await refresh();
	}),
);
$("end").addEventListener("click", () => {
	if (!confirm("End this session? Viewers can no longer send requests with this code.")) return;
	run(async () => {
		await invoke("end_session");
		localStorage.removeItem(liveSinceKey());
		settings = await invoke("get_settings");
		showConnect();
	});
});

function startPolling() {
	clearInterval(pollTimer);
	refresh();
	refreshPlayer();
	refreshTwitch();
	refreshVr();
	refreshYouTube();
	refreshTikTok();
	refreshWorld();
	refreshSb();
	pollTimer = setInterval(() => {
		if (document.visibilityState !== "visible") return;
		refresh();
		refreshPlayer();
		refreshTwitch();
	refreshVr();
	refreshYouTube();
		refreshTikTok();
		refreshWorld();
		refreshSb();
	}, 3000);
}
function showConsole() {
	$("connect").hidden = true;
	$("console").hidden = false;
	if (!localStorage.getItem(liveSinceKey())) localStorage.setItem(liveSinceKey(), String(Date.now()));
	showProfile();
	startPolling();
}
function showConnect() {
	clearInterval(pollTimer);
	$("console").hidden = true;
	$("connect").hidden = false;
	$("session-pill").hidden = true;
	$("conn").textContent = "Not connected";
}

$("create").addEventListener("click", () =>
	run(async () => {
		await invoke("create_session", { minutes: Number($("minutes").value) });
		settings = await invoke("get_settings");
		toast(`Session ${settings.sessionCode} created. Turn on song requests when you're ready.`);
		showConsole();
	}),
);
$("connect-btn").addEventListener("click", () =>
	run(async () => {
		await invoke("connect_session", { code: $("code").value, credential: $("credential").value });
		$("credential").value = "";
		settings = await invoke("get_settings");
		showConsole();
	}),
);

setInterval(tickClock, 1000);
(async () => {
	try {
		settings = await invoke("get_settings");
	} catch (e) {
		toast(e);
		return;
	}
	if (settings.sessionCode) showConsole();
	else showConnect();
})();
