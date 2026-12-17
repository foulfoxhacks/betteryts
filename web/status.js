// /status: draws /api/status and refreshes it every minute while the page is visible.
import { initChrome } from "./chrome.js";

const WORDS = { up: "Working", degraded: "Problems", down: "Down", unknown: "Unknown" };
const list = document.getElementById("status-list");
const summary = document.getElementById("status-summary");
const time = document.getElementById("status-time");

function row(s) {
	const state = WORDS[s.state] ? s.state : "unknown";
	const li = document.createElement("li");
	li.className = "service-row";
	const text = document.createElement("div");
	const name = document.createElement("b");
	name.textContent = s.name;
	const detail = document.createElement("span");
	detail.textContent = s.detail;
	text.append(name, detail);
	const pill = document.createElement("span");
	pill.className = `status-pill ${state}`;
	pill.textContent = WORDS[state];
	li.append(text, pill);
	return li;
}

function headline(data) {
	const state = (id) => data.services.find((s) => s.id === id)?.state;
	if (!data.ok) return "Part of BetterYTS isn't working right now.";
	if (state("youtube-playback") === "down") return "BetterYTS is working, but YouTube videos aren't playing in VRChat.";
	if (data.services.some((s) => s.state === "degraded" || s.state === "down")) return "BetterYTS is working, with some problems listed below.";
	return "BetterYTS is working.";
}

async function refresh() {
	try {
		const res = await fetch("/api/status");
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const data = await res.json();
		list.replaceChildren(...data.services.map(row));
		summary.textContent = headline(data);
		time.textContent = `Last checked ${new Date(data.checkedAt).toLocaleTimeString()}. Updates every minute.`;
	} catch {
		summary.textContent = "Couldn't reach BetterYTS. It may be down, or your connection may be offline.";
	}
}

initChrome();
refresh();
setInterval(() => document.visibilityState === "visible" && refresh(), 60_000);
