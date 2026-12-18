import { createRoute } from "@hono/zod-openapi";
import { eq, sql } from "drizzle-orm";
import { getDb } from "../db/client.ts";
import { papers, paragraphs, sections } from "../db/schema.ts";
import { createApp } from "../lib/app.ts";
import {
	aggregateTopEntities,
	enrichWithEntities,
	wantsEntities,
	wantsTopEntities,
} from "../lib/entities.ts";
import { chooseEdition, editionInfo, editionRows } from "../lib/editions.ts";
import { problemJson } from "../lib/errors.ts";
import {
	createMemo,
	groupSections,
	type SectionTables,
	SECTIONS_TTL_MS,
} from "../lib/sections-cache.ts";
import {
	applyParagraphTranslations,
	applyTitleTranslations,
	loadTitleMap,
	localizeIncluded,
} from "../lib/translations.ts";
import {
	ErrorResponse,
	EditionIncludeQuery,
	IncludeQuery,
	LangQuery,
	PaperDetailResponse,
	PaperIdParam,
	PapersListResponse,
	SectionsResponse,
} from "../validators/schemas.ts";

export const papersRoute = createApp();

// GET /papers — list all papers
const listPapersRoute = createRoute({
	operationId: "listPapers",
	method: "get",
	path: "/",
	tags: ["Papers"],
	summary: "List all 197 papers",
	description:
		"Returns metadata for all of the Urantia Papers, ordered by paper number.\n\nUse `?include=topEntities` to attach a per-paper aggregate of the most-referenced named entities (beings, places, concepts, etc.) sorted by citation frequency.",
	request: {
		query: IncludeQuery,
	},
	responses: {
		200: {
			description: "List of all papers",
			content: { "application/json": { schema: PapersListResponse } },
		},
		500: {
			description: "Internal server error",
			content: { "application/json": { schema: ErrorResponse } },
		},
	},
});

papersRoute.openapi(listPapersRoute, async (c) => {
	const { db } = getDb(c.env?.HYPERDRIVE);
	const { include, lang } = c.req.valid("query");

	const paperRows = await db
		.select({
			id: papers.id,
			partId: papers.partId,
			title: papers.title,
			sortId: papers.sortId,
			labels: papers.labels,
			video: papers.video,
		})
		.from(papers)
		.orderBy(papers.sortId);
	const titles = await loadTitleMap(db, lang, ["paper"]);
	const allPapers = paperRows.map((p) => ({ ...p, title: titles.get(`paper:${p.id}`) ?? p.title }));

	if (wantsTopEntities(include)) {
		// Fetch all paragraphs across all papers in a single query, enrich with
		// entities via the junction, then bucket by paperId and aggregate top
		// entities per bucket. One round-trip to the DB regardless of paper
		// count; indexed junction lookup keeps it reasonable even with ~41K rows.
		const allParagraphs = await db
			.select({ id: paragraphs.id, paperId: paragraphs.paperId })
			.from(paragraphs);

		const enriched = await localizeIncluded(
			db,
			await enrichWithEntities(db, allParagraphs),
			lang ?? "eng",
		);

		const byPaper = new Map<string, (typeof enriched)[number][]>();
		for (const p of enriched) {
			const bucket = byPaper.get(p.paperId) ?? [];
			bucket.push(p);
			byPaper.set(p.paperId, bucket);
		}

		const papersWithTop = allPapers.map((paper) => ({
			...paper,
			topEntities: aggregateTopEntities(byPaper.get(paper.id) ?? []),
		}));

		return c.json({ data: papersWithTop }, 200);
	}

	return c.json({ data: allPapers }, 200);
});

// GET /papers/:id — single paper with all paragraphs
const getPaperRoute = createRoute({
	operationId: "getPaper",
	method: "get",
	path: "/{id}",
	tags: ["Papers"],
	summary: "Get a paper with all its paragraphs",
	description:
		"Returns a single paper's metadata along with all its paragraphs in order. Paper IDs range from 0 (Foreword) to 196.\n\nUse `?include=entities` to include typed entity mentions in each paragraph.\n\nUse `?edition=1955` (or another id from GET /editions) for the text of an older edition; the default is `srt-2024`. Use `?include=variants` for the changes to each paragraph since 1955.",
	request: {
		params: PaperIdParam,
		query: EditionIncludeQuery,
	},
	responses: {
		200: {
			description: "Paper with paragraphs",
			content: { "application/json": { schema: PaperDetailResponse } },
		},
		400: {
			description:
				"Unknown edition, or an edition other than the default with a language other than English",
			content: { "application/json": { schema: ErrorResponse } },
		},
		404: {
			description: "Paper not found",
			content: { "application/json": { schema: ErrorResponse } },
		},
		500: {
			description: "Internal server error",
			content: { "application/json": { schema: ErrorResponse } },
		},
	},
});

papersRoute.openapi(getPaperRoute, async (c) => {
	const { id } = c.req.valid("param");
	const { include, lang, edition: editionId } = c.req.valid("query");
	const choice = chooseEdition(editionId, lang);
	if ("error" in choice) return problemJson(c, 400, choice.error, choice.type);
	const meta = { edition: editionInfo(choice.edition) };
	const { db } = getDb(c.env?.HYPERDRIVE);

	const paperRow = await db
		.select({
			id: papers.id,
			partId: papers.partId,
			title: papers.title,
			sortId: papers.sortId,
			labels: papers.labels,
			video: papers.video,
			audio: papers.audio,
		})
		.from(papers)
		.where(eq(papers.id, id))
		.limit(1);

	if (paperRow.length === 0) {
		return problemJson(c, 404, `Paper ${id} not found`);
	}
	const titles = await loadTitleMap(db, lang, ["paper"]);
	const paper = paperRow.map((p) => ({ ...p, title: titles.get(`paper:${p.id}`) ?? p.title }));

	const englishParagraphs = await db
		.select({
			id: paragraphs.id,
			standardReferenceId: paragraphs.standardReferenceId,
			sortId: paragraphs.sortId,
			paperId: paragraphs.paperId,
			sectionId: sql<
				string | null
			>`CASE WHEN ${paragraphs.sectionId} IS NOT NULL THEN split_part(${paragraphs.sectionId}, '.', 2) ELSE NULL END`.as(
				"sectionId",
			),
			partId: paragraphs.partId,
			paperTitle: paragraphs.paperTitle,
			sectionTitle: paragraphs.sectionTitle,
			paragraphId: paragraphs.paragraphId,
			text: paragraphs.text,
			htmlText: paragraphs.htmlText,
			labels: paragraphs.labels,
			audio: paragraphs.audio,
		})
		.from(paragraphs)
		.where(eq(paragraphs.paperId, id))
		.orderBy(paragraphs.sortId);
	const localized =
		lang && lang !== "eng"
			? await applyTitleTranslations(
					db,
					await applyParagraphTranslations(db, englishParagraphs, lang),
					lang,
				)
			: englishParagraphs;
	const paperParagraphs = editionRows(localized, choice.edition, include);

	const needEntities = wantsEntities(include);
	const needTopEntities = needEntities || wantsTopEntities(include);

	if (needTopEntities) {
		// Enrich paragraphs with entities so we can aggregate paper-level topEntities.
		// If the caller asked only for topEntities (not entities), we keep the
		// paragraphs free of the entity mentions array to reduce payload size.
		const enriched = await localizeIncluded(
			db,
			await enrichWithEntities(db, paperParagraphs),
			lang ?? "eng",
		);
		const topEntities = aggregateTopEntities(enriched);

		const responseParagraphs = needEntities ? enriched : paperParagraphs;

		return c.json(
			{
				data: {
					paper: { ...paper[0]!, topEntities },
					paragraphs: responseParagraphs,
				},
				meta,
			},
			200,
		);
	}

	return c.json(
		{
			data: {
				paper: paper[0]!,
				paragraphs: paperParagraphs,
			},
			meta,
		},
		200,
	);
});

// GET /papers/:id/sections — sections within a paper
// The sections and their titles come from memory for an hour, so a burst of requests does
// not open one database connection for each paper.
const sectionTables = createMemo<SectionTables>(SECTIONS_TTL_MS);
const sectionTitles = createMemo<Map<string, string>>(SECTIONS_TTL_MS);

const getPaperSectionsRoute = createRoute({
	operationId: "getPaperSections",
	method: "get",
	path: "/{id}/sections",
	tags: ["Papers"],
	summary: "Get sections within a paper",
	description: "Returns all sections for a given paper, ordered by section number.",
	request: {
		params: PaperIdParam,
		query: LangQuery,
	},
	responses: {
		200: {
			description: "List of sections",
			content: { "application/json": { schema: SectionsResponse } },
		},
		404: {
			description: "Paper not found",
			content: { "application/json": { schema: ErrorResponse } },
		},
		500: {
			description: "Internal server error",
			content: { "application/json": { schema: ErrorResponse } },
		},
	},
});

papersRoute.openapi(getPaperSectionsRoute, async (c) => {
	const { db } = getDb(c.env?.HYPERDRIVE);
	const { id } = c.req.valid("param");
	const { lang } = c.req.valid("query");

	const tables = await sectionTables.get("all", async () => {
		const paperRows = await db.select({ id: papers.id }).from(papers);
		const rows = await db.select().from(sections).orderBy(sections.sortId);
		return groupSections(
			paperRows.map((p) => p.id),
			rows,
		);
	});

	if (!tables.paperIds.has(id)) {
		return problemJson(c, 404, `Paper ${id} not found`);
	}

	const sectionRows = tables.byPaper.get(id) ?? [];
	const titles =
		lang && lang !== "eng"
			? await sectionTitles.get(lang, () => loadTitleMap(db, lang, ["section"]))
			: new Map<string, string>();
	const paperSections = sectionRows.map((s) => ({
		...s,
		title: titles.get(`section:${s.id}`) ?? s.title,
	}));

	return c.json({ data: paperSections }, 200);
});
