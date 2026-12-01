// Smart playlists on the website (web/music.js): the app's rule format over the local library.
import assert from "node:assert/strict";
import { test } from "node:test";

import { evaluate, seconds } from "../web/music.js";

const DAY = 86_400_000;
const lib = {
	favorites: [{ id: "a", title: "Zebra", channel: "B", duration: "2:30" }, { id: "b", duration: "25:00" }, { id: "c", title: "Apple", channel: "A", duration: "LIVE" }],
	history: [{ id: "a", at: 10 * DAY }],
	disliked: [{ id: "c" }],
};

test("smart playlists: rules, sorting and dislikes", () => {
	assert.equal(seconds("1:02:05"), 3725);
	assert.equal(seconds("LIVE"), null);
	const now = 100 * DAY;
	assert.deepEqual(evaluate(lib, { maxSeconds: 180 }, now).map((v) => v.id), ["a"]);
	assert.deepEqual(evaluate(lib, { minSeconds: 1200 }, now).map((v) => v.id), ["b"]);
	assert.deepEqual(evaluate(lib, { source: "favorites", notPlayedForDays: 60, minPlays: 1 }, now).map((v) => v.id), ["a"]);
	assert.ok(!evaluate(lib, {}, now).some((v) => v.id === "c"), "disliked never appears");
	// A synced song without a title or channel must not break sorting.
	assert.deepEqual(evaluate(lib, { sort: "title" }, now).map((v) => v.id), ["b", "a"]);
	assert.deepEqual(evaluate(lib, { sort: "artist" }, now).map((v) => v.id), ["b", "a"]);
});
