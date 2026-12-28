import { NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";

export const maxDuration = 60;

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;

// Ported 2026-12-28 off the raw Google Sheet
// (`raw_google_sheet.raw_ebcg_right_at_schools_2025`) onto the shared ECDI
// stack. Signals now come from `stg_ecdi_experience.ecdi_experience_detail`
// filtered to `SOURCE = 'EBCG'`, scoped to the RAS campaign_resource_id
// prefix (`11564.K12.GEN`) via the same CTE pattern Terry uses in Metabase.
// Per-signal fields live inside `custom_experience_fields` and `additional_data`
// JSON blobs — the SELECT below extracts them with the exact display names
// the /ai-opportunity-feed page keys off (page.tsx:220-306).
const DB_ID = 34;
const EXPERIENCE_TABLE = "`prj-datia-prod-e530.stg_ecdi_experience.ecdi_experience_detail`";
const CAMPAIGN_RESOURCES_TABLE = "`prj-datia-prod-e530.stg_ecdi_campaign_resource.ecdi_campaign_resources`";
// Any RAS campaign_resource_id works here — the CTE regex-strips the `-C\d+$`
// phase suffix to derive the base prefix (`11564.K12.GEN`), so picking C7 vs
// C1 yields the same resource_prefix join key.
const CAMPAIGN_RESOURCE_SEED = "11564.K12.GEN-C7";

interface SignalCache { rows: Record<string, unknown>[]; columns: string[]; }
// Per-campaign cache keyed by the normalized phase list (e.g. "C6,C7" or "ALL").
const memCache = new Map<string, { data: SignalCache; ts: number }>();
const CACHE_TTL_MS = 30 * 60 * 1000;
// Bump when the SQL template changes so warm-lambda caches drop stale rows.
const CACHE_VERSION = "ais-v3-ecdi-ebcg";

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
  const phaseClause = phases.length
    ? `AND UPPER(JSON_VALUE(eed.additional_data, '$.campaign_key_2')) IN (${phases
        .map((p) => `'${p.replace(/'/g, "")}'`)
        .join(", ")})`
    : "";

  return `
WITH resource_prefixes AS (
  SELECT DISTINCT
    REGEXP_REPLACE(campaign_resource_id, '-C\\\\d+$', '') AS resource_prefix
  FROM ${CAMPAIGN_RESOURCES_TABLE}
  WHERE campaign_resource_id = '${CAMPAIGN_RESOURCE_SEED}'
)
SELECT
  JSON_VALUE(eed.additional_data, '$.Organization')                  AS \`Organization\`,
  COALESCE(
    JSON_VALUE(eed.custom_experience_fields, '$.Domain'),
    JSON_VALUE(eed.additional_data, '$.Domain')
  )                                                                  AS \`Domain\`,
  JSON_VALUE(eed.additional_data, '$.State')                         AS \`State\`,
  UPPER(JSON_VALUE(eed.additional_data, '$.campaign_key_2'))         AS \`Campaign #\`,
  COALESCE(
    JSON_VALUE(eed.additional_data, '$.Keywords'),
    JSON_VALUE(eed.additional_data, '$.keywords'),
    JSON_VALUE(eed.custom_experience_fields, '$.Keywords')
  )                                                                  AS \`Keywords\`,
  COALESCE(
    JSON_VALUE(eed.additional_data, '$.Category'),
    JSON_VALUE(eed.additional_data, '$.category'),
    JSON_VALUE(eed.custom_experience_fields, '$.Category')
  )                                                                  AS \`Category\`,
  COALESCE(
    SAFE.PARSE_DATE(
      '%Y-%m-%d',
      SUBSTR(CAST(JSON_VALUE(eed.custom_experience_fields, '$.custom_date') AS STRING), 1, 10)
    ),
    DATE(eed.last_modified_date)
  )                                                                  AS \`Date\`,
  eed.SOURCE                                                         AS \`Source\`,
  COALESCE(
    JSON_VALUE(eed.additional_data, '$.Source_Link'),
    JSON_VALUE(eed.additional_data, '$.source_link'),
    JSON_VALUE(eed.additional_data, '$.Link'),
    JSON_VALUE(eed.additional_data, '$.URL'),
    JSON_VALUE(eed.custom_experience_fields, '$.Source_Link')
  )                                                                  AS \`Source Link\`,
  COALESCE(
    JSON_VALUE(eed.additional_data, '$.Signal_Analysis'),
    JSON_VALUE(eed.additional_data, '$.signal_analysis'),
    JSON_VALUE(eed.additional_data, '$.Analysis'),
    JSON_VALUE(eed.custom_experience_fields, '$.Signal_Analysis')
  )                                                                  AS \`Signal Analysis\`,
  COALESCE(
    JSON_VALUE(eed.additional_data, '$.Source_Text'),
    JSON_VALUE(eed.additional_data, '$.source_text'),
    JSON_VALUE(eed.additional_data, '$.Excerpt'),
    JSON_VALUE(eed.custom_experience_fields, '$.Source_Text')
  )                                                                  AS \`Source Text\`,
  SAFE_CAST(COALESCE(
    JSON_VALUE(eed.additional_data, '$.Strength'),
    JSON_VALUE(eed.additional_data, '$.strength'),
    JSON_VALUE(eed.additional_data, '$.Score')
  ) AS INT64)                                                        AS \`Strength\`,
  CAST(NULL AS STRING)                                               AS \`Market\`
FROM ${EXPERIENCE_TABLE} AS eed
INNER JOIN resource_prefixes AS rp
  ON eed.experience_type LIKE CONCAT('%', rp.resource_prefix, '%')
WHERE eed.SOURCE = 'EBCG'
  ${phaseClause}
ORDER BY \`Strength\` DESC NULLS LAST, \`Date\` DESC`;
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
