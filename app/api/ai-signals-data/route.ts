import { NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";

export const maxDuration = 60;

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;

// Rewired 2026-12-30 onto Terry's authoritative scoped-resource pattern:
// UNNEST(ecdi_campaign_resources.experience) and JOIN experience_id =
// resource_id — matches signals to the exact campaign_resource_id instead
// of a fuzzy LIKE on experience_type. Source is now derived from the URL
// (Minutes / News & Media / Website) via a REGEXP_CONTAINS classifier so
// the /ai-opportunity-feed Source filter actually partitions the feed.
// Market, Campaign #, Category, and Date also follow Terry's SQL.
const DB_ID = 34;
const EXPERIENCE_TABLE = "`prj-datia-prod-e530.stg_ecdi_experience.ecdi_experience_detail`";
const CAMPAIGN_RESOURCES_TABLE = "`prj-datia-prod-e530.stg_ecdi_campaign_resource.ecdi_campaign_resources`";
// Prefix the scoped CTE narrows by when no phase filter is applied.
const CAMPAIGN_RESOURCE_PATTERN = "11564.K12.GEN-%";

interface SignalCache { rows: Record<string, unknown>[]; columns: string[]; }
// Per-campaign cache keyed by the normalized phase list (e.g. "C6,C7" or "ALL").
const memCache = new Map<string, { data: SignalCache; ts: number }>();
const CACHE_TTL_MS = 30 * 60 * 1000;
// Bump when the SQL template changes so warm-lambda caches drop stale rows.
const CACHE_VERSION = "ais-v4-scoped-resource-source-derived-2026-12-30";

function parsePhases(raw: string | null): string[] {
  // Accept either bare phase codes ("C7") or the full labels the Campaign
  // chip emits ("C7: July 2026 - December 2026"). Split on ":" and upper-case
  // to match how `/ai-opportunity-feed` normalizes in page.tsx:297.
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.split(":")[0].trim().toUpperCase())
    .filter(Boolean);
}

function buildSql(phases: string[]): string {
  // No phase filter → scope to every RAS phase resource (11564.K12.GEN-C*).
  // Phase filter → IN-list of exact campaign_resource_ids (e.g.
  // '11564.K12.GEN-C7').
  const scopeWhere = phases.length
    ? `WHERE cr.campaign_resource_id IN (${phases
        .map((p) => `'11564.K12.GEN-${p.replace(/'/g, "")}'`)
        .join(", ")})`
    : `WHERE cr.campaign_resource_id LIKE '${CAMPAIGN_RESOURCE_PATTERN}'`;

  return `
WITH scoped AS (
  SELECT
    cr.campaign_resource_id,
    cr.campaign_io,
    cr.campaign_phase,
    cr.advertiser,
    cr.Market,
    exp.resource_id
  FROM ${CAMPAIGN_RESOURCES_TABLE} AS cr
  CROSS JOIN UNNEST(cr.experience) AS exp
  ${scopeWhere}
)
SELECT
  INITCAP(ed.custom_ORGANIZATION)                        AS \`Organization\`,
  ed.custom_Domain                                       AS \`Domain\`,
  UPPER(ed.custom_State)                                 AS \`State\`,
  UPPER(COALESCE(ed.custom_Campaign, scoped.campaign_phase))
                                                         AS \`Campaign #\`,
  ed.custom_keywords                                     AS \`Keywords\`,
  REPLACE(INITCAP(ed.custom_category), 'Rfp', 'RFP')     AS \`Category\`,
  COALESCE(ed.custom_SBM_Date, ed.custom_date)           AS \`Date\`,
  CASE
    WHEN REGEXP_CONTAINS(LOWER(ed.experience_url),
      r'boarddocs\\.com|boardbook\\.org|diligentoneplatform|assemblemeetings\\.com|oagendas\\.com|/minutes/|/meetings/|/agenda|boardofed')
      THEN 'Minutes'
    WHEN REGEXP_CONTAINS(LOWER(ed.experience_url),
      r'\\.news|news\\.|/news/|/press-release|press-release|citizenportal|tribune|chronicle|gazette|ledger|herald|dispatch|reviewjournal|spectrumlocalnews|fox\\d|cbs\\d|nbc|\\.tv/|journalstar|journal-|times-|postcrescent')
      THEN 'News & Media'
    ELSE 'Website'
  END                                                    AS \`Source\`,
  ed.experience_url                                      AS \`Source Link\`,
  ed.custom_signal_analysis                              AS \`Signal Analysis\`,
  ed.experience_name                                     AS \`Source Text\`,
  SAFE_CAST(ed.custom_strength AS INT64)                 AS \`Strength\`,
  scoped.Market                                          AS \`Market\`
FROM scoped
JOIN ${EXPERIENCE_TABLE} AS ed
  ON ed.experience_id = scoped.resource_id
WHERE ed.custom_ORGANIZATION IS NOT NULL
  AND TRIM(ed.custom_ORGANIZATION) != ''
ORDER BY COALESCE(ed.custom_SBM_Date, ed.custom_date) DESC NULLS LAST,
         SAFE_CAST(ed.custom_strength AS INT64) DESC NULLS LAST`;
}

async function runQuery(sql: string): Promise<SignalCache> {
  const res = await fetch(`${METABASE_URL}/api/dataset`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
    body: JSON.stringify({
      database: DB_ID,
      type: "native",
      native: { query: sql },
      middleware: { "js-int-to-string?": true },
    }),
    cache: "no-store",
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Metabase ${res.status}: ${body.slice(0, 300)}`);
  }

  const data = await res.json();
  if (data.error) throw new Error(`Query error: ${data.error}`);

  const cols: string[] = (data.data?.cols ?? []).map(
    (c: { display_name: string }) => c.display_name,
  );
  const rawRows: unknown[][] = data.data?.rows ?? [];
  const rows: Record<string, unknown>[] = rawRows.map((row) =>
    Object.fromEntries(cols.map((col, i) => [col, row[i]]))
  );
  return { rows, columns: cols };
}

async function fetchSignals(phases: string[]): Promise<SignalCache> {
  const key = phases.length ? phases.join(",") : "ALL";
  const hit = memCache.get(key);
  if (hit && Date.now() - hit.ts < CACHE_TTL_MS) return hit.data;

  const data = await runQuery(buildSql(phases));
  memCache.set(key, { data, ts: Date.now() });
  return data;
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    if (url.searchParams.get("nocache") === "1") {
      memCache.clear();
    }
    const phases = parsePhases(url.searchParams.get("campaign"));
    const { rows, columns } = await fetchSignals(phases);
    return cachedJson({ rows, columns, cacheVersion: CACHE_VERSION });
  } catch (err) {
    return NextResponse.json({ error: String(err), rows: [], columns: [] }, { status: 500 });
  }
}
