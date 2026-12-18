import { describe, expect, it } from "bun:test";
import { createMemo, groupSections } from "../../src/lib/sections-cache.ts";

describe("createMemo", () => {
	it("loads once and answers later calls from memory", async () => {
		const memo = createMemo<number>(60_000, () => 0);
		let loads = 0;
		const load = async () => ++loads;
		expect(await memo.get("all", load)).toBe(1);
		expect(await memo.get("all", load)).toBe(1);
		expect(loads).toBe(1);
	});

	it("loads again when the stored value is older than the ttl", async () => {
		let clock = 0;
		const memo = createMemo<number>(1_000, () => clock);
		let loads = 0;
		const load = async () => ++loads;
		await memo.get("all", load);
		clock = 999;
		expect(await memo.get("all", load)).toBe(1);
		clock = 1_000;
		expect(await memo.get("all", load)).toBe(2);
	});

	it("does not store a failed load", async () => {
		const memo = createMemo<number>(60_000, () => 0);
		await expect(
			memo.get("all", async () => {
				throw new Error("Network connection lost.");
			}),
		).rejects.toThrow("Network connection lost.");
		expect(await memo.get("all", async () => 7)).toBe(7);
	});

	it("keeps one value for each key", async () => {
		const memo = createMemo<string>(60_000, () => 0);
		expect(await memo.get("es", async () => "es")).toBe("es");
		expect(await memo.get("fr", async () => "fr")).toBe("fr");
		expect(await memo.get("es", async () => "other")).toBe("es");
	});
});

describe("groupSections", () => {
	const row = (paperId: string, sectionId: string, sortId: string) => ({
		id: `${paperId}.${sectionId}`,
		paperId,
		sectionId,
		title: null,
		globalId: `x:${paperId}.${sectionId}`,
		sortId,
	});

	it("groups the rows by paper and keeps their order", () => {
		const tables = groupSections(
			["0", "1", "2"],
			[row("0", "0", "a"), row("1", "0", "b"), row("1", "1", "c"), row("0", "1", "d")],
		);
		expect(tables.paperIds.has("2")).toBe(true);
		expect(tables.paperIds.has("999")).toBe(false);
		expect(tables.byPaper.get("0")?.map((s) => s.sectionId)).toEqual(["0", "1"]);
		expect(tables.byPaper.get("1")?.map((s) => s.sectionId)).toEqual(["0", "1"]);
		expect(tables.byPaper.get("2")).toBeUndefined();
	});
});
