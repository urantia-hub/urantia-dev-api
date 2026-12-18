// The sections of every paper, kept in the memory of each Worker isolate.
// Bursts of 196 /papers/:id/sections requests (2026-12) opened one database connection each, and some dropped.

export type SectionRow = {
	id: string;
	paperId: string;
	sectionId: string;
	title: string | null;
	globalId: string;
	sortId: string;
};

export type SectionTables = {
	paperIds: Set<string>;
	byPaper: Map<string, SectionRow[]>;
};

/** One hour, the same as the edge cache: a data update reaches readers within an hour. */
export const SECTIONS_TTL_MS = 60 * 60 * 1000;

// Keeps only values that loaded. No promise is shared between requests: Workers cancels
// a request that waits on the I/O of another request.
export function createMemo<T>(ttlMs: number, now: () => number = Date.now) {
	const stored = new Map<string, { value: T; at: number }>();
	return {
		async get(key: string, load: () => Promise<T>): Promise<T> {
			const hit = stored.get(key);
			if (hit && now() - hit.at < ttlMs) return hit.value;
			const value = await load();
			stored.set(key, { value, at: now() });
			return value;
		},
	};
}

/** The rows of all papers, grouped by paper. The rows come in sort order and keep it. */
export function groupSections(paperIds: string[], rows: SectionRow[]): SectionTables {
	const byPaper = new Map<string, SectionRow[]>();
	for (const row of rows) {
		const list = byPaper.get(row.paperId);
		if (list) list.push(row);
		else byPaper.set(row.paperId, [row]);
	}
	return { paperIds: new Set(paperIds), byPaper };
}
