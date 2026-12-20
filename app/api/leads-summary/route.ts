import { NextRequest } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import { getAssetCodeInfo } from "@/lib/assetFilter";
import {
  ACCOUNT_FIRMOGRAPHIC_TABLE,
  EMAIL_EVENT_DATIA_TABLE,
  EMAIL_EVENT_KEY_PATTERN,
  LEAD_ACTIVITY_TABLE,
} from "@/lib/tables";

export const maxDuration = 60;

// ─── Leads Insights summary panel — ECDI port (2026-12-19) ───────────────────
// Rewritten off prod_cbl_rightatschool_2025_scoring onto the shared DATIA
// ECDI model. Five tiles, one query shape (shared CTE):
//
//   totalDownloads     = COUNT(*)              on lead_activity[].
//   totalUniqueLeads   = COUNT(DISTINCT email) on lead_activity.
//   uniqueLeadDistrict = COUNT(DISTINCT District) with District resolved
//                         via email_event_datia additional_data +
//                         firmographic fallback (same as q174 port).
//   byContentType / byContentName = per-asset leads: GROUP BY asset_code
//                         in SQL, resolve code → (name, type) in JS via
//                         lib/assetFilter.getAssetCodeInfo().

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

const CACHE_TTL_MS = 30 * 60 * 1000;
type SummaryResult = {
  totalDownloads: unknown;
  totalUniqueLeads: unknown;
  uniqueLeadDistrict: unknown;
  byContentType: [string, number][];
  byContentName: [string, number][];
};
const memCache = new Map<string, { data: SummaryResult; ts: number }>();
const inflight = new Map<string, Promise<SummaryResult>>();

function sqlStr(v: string): string {
  return `'${v.replace(/[\u2018\u2019\u201B]/g, "'").replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}
function sqlInList(values: string[]): string {
  return `(${values.map(sqlStr).join(",")})`;
}
function toCampaignCode(v: string): string | null {
  const m = v.match(/^(C\d+)/i);
  return m ? m[1].toUpperCase() : null;
}

async function runSQL(sql: string): Promise<unknown[][] | null> {
  const res = await fetch(`${METABASE_URL}/api/dataset`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
    body: JSON.stringify({ database: DB_ID, type: "native", native: { query: sql }, middleware: { "js-int-to-string?": true } }),
    cache: "no-store",
  });
  if (!res.ok) return null;
  const data = await res.json();
  return data.data?.rows ?? null;
}

async function fetchSummary(
  campaigns: string[],
  dateStart: string,
  dateEnd: string,
  districts: string[],
  states: string[],
): Promise<SummaryResult> {
  const codesUpper = campaigns
    .map(toCampaignCode)
    .filter((c): c is string => c !== null);

  const laDateClause = dateStart && dateEnd
    ? `AND la.last_active_date BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";
  const laCampaignClause = codesUpper.length
    ? `AND UPPER(a.campaign_key_2) IN ${sqlInList(codesUpper)}`
    : "";
  const emailDateClause = dateStart && dateEnd
    ? `AND DATE(event_dt_tm) BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";
  const emailCampaignClause = codesUpper.length
    ? `AND UPPER(COALESCE(
         JSON_EXTRACT_SCALAR(additional_data,'$.Campaign'),
         JSON_EXTRACT_SCALAR(additional_data,'$.campaign_key_2'),
         ''
       )) IN ${sqlInList(codesUpper)}`
    : "";

  const districtClause = districts.length
    ? `AND COALESCE(NULLIF(p.District, ''), firm.organization) IN ${sqlInList(districts)}`
    : "";
  const stateClause = states.length
    ? `AND COALESCE(NULLIF(p.State, ''), firm.state, '') IN ${sqlInList(states.map((s) => s.toUpperCase()))}`
    : "";

  // Shared CTE used by every tile — all five run on the same filtered set.
  const baseCte = `
WITH persona_by_email AS (
  SELECT
    LOWER(email) AS email,
    ANY_VALUE(INITCAP(NULLIF(TRIM(COALESCE(
      JSON_EXTRACT_SCALAR(additional_data,'$.organization'),
      JSON_EXTRACT_SCALAR(additional_data,'$.Company')
    )), ''))) AS District,
    ANY_VALUE(UPPER(NULLIF(TRIM(JSON_EXTRACT_SCALAR(additional_data,'$.State')), ''))) AS State
  FROM ${EMAIL_EVENT_DATIA_TABLE}
  WHERE JSON_EXTRACT_SCALAR(additional_data,'$.campaign_key_1') LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    AND email IS NOT NULL
    ${emailCampaignClause}
    ${emailDateClause}
  GROUP BY email
),
firm_by_domain AS (
  SELECT
    LOWER(SPLIT(domain, '/')[SAFE_OFFSET(0)]) AS email_domain,
    MAX(NULLIF(TRIM(organization), ''))       AS organization,
    MAX(NULLIF(UPPER(TRIM(state)), ''))       AS state
  FROM ${ACCOUNT_FIRMOGRAPHIC_TABLE}
  WHERE domain IS NOT NULL AND domain != ''
  GROUP BY email_domain
),
enriched AS (
  SELECT
    LOWER(la.email) AS email,
    LOWER(SPLIT(la.email, '@')[SAFE_OFFSET(1)]) AS email_domain,
    LOWER(CAST(a.asset_code AS STRING))          AS asset_code,
    COALESCE(NULLIF(p.District, ''), firm.organization) AS District,
    COALESCE(NULLIF(p.State, ''),    firm.state, '')    AS State
  FROM ${LEAD_ACTIVITY_TABLE} la,
       UNNEST(la.lead_activity) a
  LEFT JOIN persona_by_email p ON p.email = LOWER(la.email)
  LEFT JOIN firm_by_domain firm ON firm.email_domain = LOWER(SPLIT(la.email, '@')[SAFE_OFFSET(1)])
  WHERE la.email IS NOT NULL
    AND a.campaign_key_1 LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    ${laDateClause}
    ${laCampaignClause}
    ${districtClause}
    ${stateClause}
)`;

  // totalUniqueLeads is computed directly from lead_activity so it
  // matches the Ecosystem Funnel exactly (C7 = 544, verified 2026-11-29
  // against legacy on all 7 campaigns). Counting from `enriched` would
  // LOWER-case emails before dedup, which could silently diverge.
  const districtStateClausePre = (districts.length || states.length)
    ? "/* district+state applied via enriched */"
    : "";
  void districtStateClausePre;

  const leadsCountSql = `
    SELECT COUNT(DISTINCT la.email)
    FROM ${LEAD_ACTIVITY_TABLE} la,
         UNNEST(la.lead_activity) a
    WHERE la.email IS NOT NULL
      AND a.campaign_key_1 LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
      ${laDateClause}
      ${laCampaignClause}`;
  // If district/state picks are active, scope the count the same way
  // as every other tile — fall back to the enriched path.
  const leadsCountFinal = (districts.length || states.length)
    ? `${baseCte} SELECT COUNT(DISTINCT email) FROM enriched`
    : leadsCountSql;

  const [r_downloads, r_leads, r_districts, r_byAsset] = await Promise.all([
    runSQL(`${baseCte} SELECT COUNT(*) FROM enriched`),
    runSQL(leadsCountFinal),
    runSQL(`${baseCte} SELECT COUNT(DISTINCT District) FROM enriched WHERE District IS NOT NULL AND District != ''`),
    runSQL(`${baseCte}
      SELECT asset_code, COUNT(DISTINCT email) AS leads
      FROM enriched
      WHERE asset_code IS NOT NULL AND asset_code != ''
      GROUP BY asset_code
      ORDER BY leads DESC`),
  ]);

  // Resolve asset_code → (name, type) in JS and build the two pie slices.
  const info = await getAssetCodeInfo();
  const byNameMap = new Map<string, number>();
  const byTypeMap = new Map<string, number>();
  for (const row of (r_byAsset ?? []) as [string, number][]) {
    const [code, raw] = row;
    const count = Number(raw) || 0;
    const meta = info.get(String(code).toLowerCase());
    if (!meta) continue;
    if (meta.name) byNameMap.set(meta.name, (byNameMap.get(meta.name) ?? 0) + count);
    if (meta.type) byTypeMap.set(meta.type, (byTypeMap.get(meta.type) ?? 0) + count);
  }
  const byContentName = [...byNameMap.entries()].sort((a, b) => b[1] - a[1]) as [string, number][];
  const byContentType = [...byTypeMap.entries()].sort((a, b) => b[1] - a[1]) as [string, number][];

  return {
    totalDownloads:     r_downloads?.[0]?.[0] ?? null,
    totalUniqueLeads:   r_leads?.[0]?.[0]     ?? null,
    uniqueLeadDistrict: r_districts?.[0]?.[0] ?? null,
    byContentType,
    byContentName,
  };
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const campaigns = (searchParams.get("campaign") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const dateStart = searchParams.get("dateStart") ?? "";
  const dateEnd   = searchParams.get("dateEnd")   ?? "";
  const districts = (searchParams.get("district") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const states    = (searchParams.get("state")    ?? "").split(",").map((s) => s.trim()).filter(Boolean);

  const useCache = districts.length === 0 && states.length === 0;
  if (useCache) {
    const key = `${campaigns.join(",")}|${dateStart}|${dateEnd}`;
    const cached = memCache.get(key);
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cachedJson(cached.data);
    if (!inflight.has(key)) {
      const p = fetchSummary(campaigns, dateStart, dateEnd, districts, states)
        .then((d) => { memCache.set(key, { data: d, ts: Date.now() }); inflight.delete(key); return d; })
        .catch((e) => { inflight.delete(key); throw e; });
      inflight.set(key, p);
    }
    return cachedJson(await inflight.get(key)!);
  }
  return cachedJson(await fetchSummary(campaigns, dateStart, dateEnd, districts, states));
}
