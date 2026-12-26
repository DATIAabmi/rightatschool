import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import {
  ACCOUNT_FIRMOGRAPHIC_TABLE,
  BOMBORA_TOPICS_TABLE,
  CAMPAIGN_RESOURCES_SCOPED_TABLE,
  CLIENT_CAMPAIGN_NAME_PATTERN,
  EMAIL_EVENT_DATIA_TABLE,
  EXPERIENCE_DETAIL_EBCG_TABLE,
  LEAD_ACTIVITY_TABLE,
} from "@/lib/tables";

export const maxDuration = 60;

// ─── Engaged Users By District — ECDI, per Terry's 2026-12-26 spec ───────────
// The pasted SQL anchors on a single `campaign_resource_id` (e.g.
// '11564.K12.GEN-C7') via a `campaign_params` CTE that derives campaign_io +
// campaign_key_2. The UI can pick 0, 1, or N campaigns, so:
//   • 1 campaign  → runs the pasted SQL verbatim with that resource_id.
//   • N campaigns → runs it per phase in parallel and sums per-Domain in TS.
//   • 0 campaigns → queries ecdi_campaign_resources for every RAS phase
//                   and fans out across all of them.
//
// Output column order (indices match app/engaged-users/page.tsx):
//   0 Organization  1 Domain      2 State        3 Campaign
//   4 Account Intel 5 Topic Insights 6 Engagements 7 Engaged Users
//   8 Leads         9 Downloads   10 Intent Score 11 Score Trend
//
// `_AllDomains` is dropped (not consumed anywhere in the UI).

const METABASE_URL = (process.env.NEXT_PUBLIC_METABASE_URL ?? "").replace(/\/+$/, "");
const API_KEY      = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID        = 34;

type Row = unknown[];
type Result = { cols: { display_name: string; base_type: string }[]; rows: Row[] };

const OUTPUT_COLS: { display_name: string; base_type: string }[] = [
  { display_name: "Organization",   base_type: "type/Text"    },
  { display_name: "Domain",         base_type: "type/Text"    },
  { display_name: "State",          base_type: "type/Text"    },
  { display_name: "Campaign",       base_type: "type/Text"    },
  { display_name: "Account Intel",  base_type: "type/Text"    },
  { display_name: "Topic Insights", base_type: "type/Text"    },
  { display_name: "Engagements",    base_type: "type/Integer" },
  { display_name: "Engaged Users",  base_type: "type/Integer" },
  { display_name: "Leads",          base_type: "type/Integer" },
  { display_name: "Downloads",      base_type: "type/Integer" },
  { display_name: "Intent Score",   base_type: "type/Integer" },
  { display_name: "Score Trend",    base_type: "type/Integer" },
];

function parseList(v: string | null): string[] {
  return (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}
function sqlStr(v: string): string {
  return `'${v.replace(/[\u2018\u2019\u201B]/g, "'").replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}
function toCampaignCode(v: string): string | null {
  const m = v.match(/^(C\d+)/i);
  return m ? m[1].toUpperCase() : null;
}

const CACHE_TTL_MS = 30 * 60 * 1000;
const memCache = new Map<string, { data: Result; ts: number }>();
const inflight = new Map<string, Promise<Result>>();

async function runNativeRows(sql: string): Promise<Row[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 55000);
  let res: Response;
  try {
    res = await fetch(`${METABASE_URL}/api/dataset`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
      body: JSON.stringify({
        database: DB_ID, type: "native", native: { query: sql },
        middleware: { "js-int-to-string?": true },
      }),
      cache: "no-store", signal: controller.signal,
    });
  } finally { clearTimeout(timeout); }
  if (!res.ok) throw new Error(`Metabase ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
  const data = await res.json();
  if (data.error) throw new Error(`Query error: ${data.error}`);
  return (data.data?.rows ?? []) as Row[];
}

function buildOuterFilter(districts: string[], domains: string[], states: string[]): string {
  const f: string[] = [];
  if (districts.length) f.push(`UPPER(District) IN (${districts.map((d) => sqlStr(d.toUpperCase())).join(",")})`);
  if (domains.length)   f.push(`LOWER(Domain) IN (${domains.map((d) => sqlStr(d.toLowerCase())).join(",")})`);
  if (states.length)    f.push(`UPPER(ST) IN (${states.map((s) => sqlStr(s.toUpperCase())).join(",")})`);
  return f.length ? `WHERE ${f.join(" AND ")}` : "";
}

// ─── Per-campaign SQL (Terry's pasted template, verbatim) ───────────────────
function buildPerCampaignSql(
  campaignResourceId: string,
  districts: string[],
  domains: string[],
  states: string[],
): string {
  const outerFilter = buildOuterFilter(districts, domains, states);
  return `
WITH campaign_params AS (
  SELECT
    ${sqlStr(campaignResourceId)} AS campaign_resource_id,
    REGEXP_EXTRACT(${sqlStr(campaignResourceId)}, '^(.*)-[A-Za-z0-9]+$') AS campaign_io,
    UPPER(REGEXP_EXTRACT(${sqlStr(campaignResourceId)}, '-([A-Za-z0-9]+)$')) AS campaign_key_2
),
re_leads AS (
  SELECT
    la.email,
    LOWER(SPLIT(la.email, '@')[SAFE_OFFSET(1)]) AS email_domain,
    COUNT(*) AS dl
  FROM ${LEAD_ACTIVITY_TABLE} AS la
  CROSS JOIN UNNEST(la.lead_activity) AS a
  CROSS JOIN campaign_params AS p
  WHERE la.email IS NOT NULL
    AND a.campaign_key_1 LIKE CONCAT('%', p.campaign_io, '%')
    AND UPPER(a.campaign_key_2) = p.campaign_key_2
  GROUP BY la.email
),
account_leads AS (
  SELECT email_domain, COUNT(DISTINCT email) AS lead_count, SUM(dl) AS downloads
  FROM re_leads
  GROUP BY email_domain
),
signals_by_account AS (
  SELECT
    JSON_VALUE(custom_experience_fields, '$.account_id') AS account_id,
    LOWER(SPLIT(
      APPROX_TOP_COUNT(JSON_VALUE(custom_experience_fields, '$.Domain'), 1)[OFFSET(0)].value,
      '/'
    )[SAFE_OFFSET(0)]) AS signal_domain,
    COUNT(*) AS signal_count
  FROM ${EXPERIENCE_DETAIL_EBCG_TABLE}
  CROSS JOIN campaign_params AS p
  WHERE JSON_VALUE(custom_experience_fields, '$.account_id') IS NOT NULL
    AND JSON_VALUE(custom_experience_fields, '$.account_id') <> ''
    AND JSON_VALUE(additional_data, '$.campaign_key_1') LIKE CONCAT('%', p.campaign_io, '%')
    AND UPPER(JSON_VALUE(additional_data, '$.campaign_key_2')) = p.campaign_key_2
  GROUP BY account_id
),
signals_by_domain AS (
  SELECT signal_domain AS email_domain, SUM(signal_count) AS signal_count
  FROM signals_by_account
  WHERE signal_domain IS NOT NULL AND signal_domain <> ''
  GROUP BY signal_domain
),
email_engagements AS (
  SELECT
    LOWER(JSON_EXTRACT_SCALAR(additional_data, '$.Domain')) AS email_domain,
    COUNT(*) AS email_opens,
    COUNT(DISTINCT JSON_EXTRACT_SCALAR(additional_data, '$.Email_Address'))
      + COUNTIF(JSON_EXTRACT_SCALAR(additional_data, '$.Email_Address') IS NULL) AS engaged_emails
  FROM ${EMAIL_EVENT_DATIA_TABLE}
  CROSS JOIN campaign_params AS p
  WHERE JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1') LIKE CONCAT('%', p.campaign_io, '%')
    AND JSON_EXTRACT_SCALAR(additional_data, '$.Domain') IS NOT NULL
    AND TRIM(JSON_EXTRACT_SCALAR(additional_data, '$.Domain')) <> ''
  GROUP BY email_domain
),
bombora_accounts AS (
  SELECT
    LOWER(TRIM(b.Domain)) AS email_domain,
    ROUND(MAX(SAFE_CAST(b.Composite_Score AS FLOAT64))) AS max_topic_score,
    MAX(NULLIF(INITCAP(TRIM(b.Company_Name)), '')) AS bombora_org,
    MAX(NULLIF(UPPER(TRIM(b.HQ_State)), '')) AS bombora_state
  FROM ${BOMBORA_TOPICS_TABLE} AS b
  CROSS JOIN campaign_params AS p
  WHERE b.campaign_io = p.campaign_io
    AND UPPER(b.campaign_key_2) = p.campaign_key_2
    AND b.Domain IS NOT NULL
    AND b.Topic_Name IS NOT NULL
    AND TRIM(b.Domain) <> ''
  GROUP BY email_domain
),
all_domains AS (
  SELECT email_domain FROM signals_by_domain WHERE email_domain IS NOT NULL AND email_domain <> ''
  UNION DISTINCT SELECT email_domain FROM account_leads     WHERE email_domain IS NOT NULL AND email_domain <> ''
  UNION DISTINCT SELECT email_domain FROM email_engagements WHERE email_domain IS NOT NULL AND email_domain <> ''
  UNION DISTINCT SELECT email_domain FROM bombora_accounts  WHERE email_domain IS NOT NULL AND email_domain <> ''
),
firm_by_domain AS (
  SELECT LOWER(SPLIT(domain, '/')[SAFE_OFFSET(0)]) AS email_domain,
         MAX(NULLIF(TRIM(organization), '')) AS organization,
         MAX(NULLIF(UPPER(TRIM(state)), '')) AS state
  FROM ${ACCOUNT_FIRMOGRAPHIC_TABLE}
  WHERE domain IS NOT NULL AND domain <> ''
  GROUP BY email_domain
),
raw_rows AS (
  SELECT
    TRIM(COALESCE(firm.organization, ba.bombora_org, ad.email_domain)) AS District,
    ad.email_domain                                                     AS Domain,
    COALESCE(firm.state, ba.bombora_state, '')                          AS ST,
    p.campaign_key_2                                                    AS Camp,
    IF(sd.email_domain IS NOT NULL, 'Y', 'N')                           AS Intel,
    IF(ba.email_domain IS NOT NULL, 'Y', 'N')                           AS Topic,
    COALESCE(ee.email_opens, 0)                                         AS Engagements,
    GREATEST(COALESCE(ee.engaged_emails, 0), IF(COALESCE(ee.email_opens, 0) > 0, 1, 0)) AS EngagedUser,
    COALESCE(al.lead_count, 0)                                          AS UniqueLeads,
    COALESCE(al.downloads, 0)                                           AS Down,
    GREATEST(
      CAST(
        COALESCE(sd.signal_count, 0) * 10
        + COALESCE(ee.email_opens, 0) * 5
        + COALESCE(al.lead_count, 0) * 20
        + COALESCE(al.downloads, 0) * 10
      AS INT64),
      CAST(ROUND(COALESCE(ba.max_topic_score, 0) * 0.5) AS INT64)
    ) AS IntentScore
  FROM all_domains AS ad
  CROSS JOIN campaign_params AS p
  LEFT JOIN firm_by_domain     firm ON firm.email_domain = ad.email_domain
  LEFT JOIN signals_by_domain  sd   ON sd.email_domain   = ad.email_domain
  LEFT JOIN account_leads      al   ON al.email_domain   = ad.email_domain
  LEFT JOIN email_engagements  ee   ON ee.email_domain   = ad.email_domain
  LEFT JOIN bombora_accounts   ba   ON ba.email_domain   = ad.email_domain
)
SELECT
  ANY_VALUE(District)              AS Organization,
  Domain,
  ANY_VALUE(ST)                    AS State,
  ANY_VALUE(Camp)                  AS Campaign,
  MAX(Intel)                       AS \`Account Intel\`,
  MAX(Topic)                       AS \`Topic Insights\`,
  SUM(Engagements)                 AS Engagements,
  SUM(EngagedUser)                 AS \`Engaged Users\`,
  SUM(UniqueLeads)                 AS Leads,
  SUM(Down)                        AS Downloads,
  MAX(IntentScore)                 AS \`Intent Score\`,
  0                                AS \`Score Trend\`
FROM raw_rows
${outerFilter}
GROUP BY Domain
ORDER BY \`Intent Score\` DESC, Engagements DESC, Leads DESC`;
}

// ─── Multi-phase merge (sum numerics per Domain, OR flags, pick first non-empty label) ─
function mergeRows(perPhase: Row[][]): Row[] {
  const byDomain = new Map<string, Row>();
  for (const rows of perPhase) {
    for (const r of rows) {
      const domain = String(r[1] ?? "");
      if (!domain) continue;
      const existing = byDomain.get(domain);
      if (!existing) {
        byDomain.set(domain, [...r]);
        continue;
      }
      // Organization (0), State (2): first non-empty wins
      if (!existing[0] && r[0]) existing[0] = r[0];
      if (!existing[2] && r[2]) existing[2] = r[2];
      // Campaign (3): comma-join unique phase codes
      const camps = new Set(String(existing[3] ?? "").split(",").map((s) => s.trim()).filter(Boolean));
      String(r[3] ?? "").split(",").map((s) => s.trim()).filter(Boolean).forEach((c) => camps.add(c));
      existing[3] = Array.from(camps).sort().join(", ");
      // Account Intel (4), Topic Insights (5): 'Y' if either is 'Y'
      existing[4] = (existing[4] === "Y" || r[4] === "Y") ? "Y" : "N";
      existing[5] = (existing[5] === "Y" || r[5] === "Y") ? "Y" : "N";
      // Numerics (6-10): sum (Intent Score: take MAX to match per-phase GREATEST)
      existing[6] = Number(existing[6] ?? 0) + Number(r[6] ?? 0);  // Engagements
      existing[7] = Number(existing[7] ?? 0) + Number(r[7] ?? 0);  // Engaged Users
      existing[8] = Number(existing[8] ?? 0) + Number(r[8] ?? 0);  // Leads
      existing[9] = Number(existing[9] ?? 0) + Number(r[9] ?? 0);  // Downloads
      existing[10] = Math.max(Number(existing[10] ?? 0), Number(r[10] ?? 0));  // Intent Score
      // Score Trend (11): leave 0
    }
  }
  return Array.from(byDomain.values()).sort((a, b) => {
    const s = Number(b[10] ?? 0) - Number(a[10] ?? 0);
    if (s) return s;
    const e = Number(b[6] ?? 0) - Number(a[6] ?? 0);
    if (e) return e;
    return Number(b[8] ?? 0) - Number(a[8] ?? 0);
  });
}

// Query ecdi_campaign_resources for every RAS phase (when no campaign picked).
async function listAllPhases(): Promise<string[]> {
  const sql = `SELECT DISTINCT campaign_resource_id
    FROM ${CAMPAIGN_RESOURCES_SCOPED_TABLE}
    WHERE campaign_resource_id LIKE '${CLIENT_CAMPAIGN_NAME_PATTERN.replace(/%/g, "")}-%'
    ORDER BY campaign_resource_id`;
  const rows = await runNativeRows(sql);
  return rows.map((r) => String(r[0] ?? "")).filter(Boolean);
}

async function fetchData(
  campaigns: string[],
  districts: string[],
  domains: string[],
  states: string[],
  _assets: string[],
  _dateStart: string,
  _dateEnd: string,
): Promise<Result> {
  void _assets; void _dateStart; void _dateEnd;

  let resourceIds: string[];
  if (campaigns.length === 0) {
    resourceIds = await listAllPhases();
  } else {
    const prefix = CLIENT_CAMPAIGN_NAME_PATTERN.replace(/%/g, "");  // '11564.K12.GEN'
    resourceIds = campaigns
      .map(toCampaignCode)
      .filter((p): p is string => p !== null)
      .map((p) => `${prefix}-${p}`);
  }

  if (resourceIds.length === 0) return { cols: OUTPUT_COLS, rows: [] };

  const perPhase = await Promise.all(
    resourceIds.map((rid) => runNativeRows(buildPerCampaignSql(rid, districts, domains, states))),
  );

  const rows = resourceIds.length === 1 ? perPhase[0] : mergeRows(perPhase);
  return { cols: OUTPUT_COLS, rows };
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = req.nextUrl;
    const campaigns = parseList(searchParams.get("campaign"));
    const districts = parseList(searchParams.get("district"));
    const domains   = parseList(searchParams.get("domain"));
    const states    = parseList(searchParams.get("state"));
    const assets    = parseList(searchParams.get("asset"));
    const dateStart = searchParams.get("dateStart") ?? "";
    const dateEnd   = searchParams.get("dateEnd")   ?? "";

    const cacheKey = JSON.stringify({ campaigns, districts, domains, states, assets, dateStart, dateEnd });
    const cached = memCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cachedJson(cached.data);

    if (!inflight.has(cacheKey)) {
      const p = fetchData(campaigns, districts, domains, states, assets, dateStart, dateEnd)
        .then((result) => { memCache.set(cacheKey, { data: result, ts: Date.now() }); inflight.delete(cacheKey); return result; })
        .catch((err) => { inflight.delete(cacheKey); throw err; });
      inflight.set(cacheKey, p);
    }

    const result = await inflight.get(cacheKey)!;
    return cachedJson(result);
  } catch (err) {
    return NextResponse.json({ cols: [], rows: [], error: String(err) });
  }
}
