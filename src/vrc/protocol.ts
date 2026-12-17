// Shared constants and types for the in-world protocol (docs/vrchat-protocol.md).
// Kept free of runtime imports so it can be used from Node tests.

export const PROTOCOL_VERSION = 1;
export const POOL_SIZE = 20000;

export type SlotKind = "video" | "media" | "sheet" | "page" | "link";

/** What in-world playback reports are about. */
export const REPORT_SOURCES = ["youtube", "open"] as const;
export type ReportSource = (typeof REPORT_SOURCES)[number];

export interface SlotEntry {
	kind: SlotKind;
	/** Dedupe key: the same key always gets the same slot while it's still in the ring. */
	key: string;
	/** Kind-specific data: video ID, direct stream URL ("media"), JSON list of IDs or image URLs, or a JSON page cursor. */
	payload: string;
}
