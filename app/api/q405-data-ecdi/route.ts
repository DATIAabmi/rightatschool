import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import {
  ACCOUNT_FIRMOGRAPHIC_TABLE,
  LEAD_ACTIVITY_TABLE,
  EXPERIENCE_DETAIL_TABLE,
  EMAIL_EVENT_DATIA_TABLE,
  EMAIL_EVENT_KEY_PATTERN,
  BOMBORA_TOPICS_TABLE,
  BOMBORA_CAMPAIGN_IO,
  SIGNALS_TITLE_PATTERN,
  LEGACY_SCORING_TABLE,
} from "@/lib/tables";

export const maxDuration = 60;

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

// ─── Engaged Users By District — ECDI port ───────────────────────────────────
// Mirrors CourseMojo's q405 with RAS scope (11564.K12.GEN):
//   • ecdi_lead_activity   → Leads + Downloads per account
//   • ecdi_experience_detail → Signals (Intel = Y, Intent Score contribution)
//   • email_event_datia    → Email opens → Engagements
//   • bombora topics       → Topic = Y + Bombora Intent Score
//   • ecdi_account_firmographic_flatten → District / Domain / State
// Hybrid: Score Trend column pulls from legacy prod_cbl_rightatschool_2025_scoring
// because the ECDI model has no cumulative_score_trend equivalent.

const DISPLAY_NAMES: Record<string, string> = {
  ST:          "State",
  Camp:        "Campaign",
  Down:        "Downloads",
  EngagedUser: "Engaged Users",
  UniqueLeads: "Leads",
};

function parseList(v: string | null): string[] {
  return (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

function sqlStr(v: string): string {
  return `'${v.replace(/[‘’‛]/g, "'").replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

const CACHE_TTL_MS = 30 * 60 * 1000;
const memCache = new Map<string, { data: { cols: unknown[]; rows: unknown[][] }; ts: number }>();
const inflight = new Map<string, Promise<{ cols: unknown[]; rows: unknown[][] }>>();

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

async function fetchData(
  campaigns: string[],      // e.g. ["C7"] from the UI chip
  districts: string[],
  domains: string[],
  states: string[],
  _assets: string[],
  dateStart: string,
  dateEnd: string,
): Promise<{ cols: unknown[]; rows: unknown[][] }> {
  const hasDate = !!(dateStart && dateEnd && DATE_REGEX.test(dateStart) && DATE_REGEX.test(dateEnd));
  void _assets;

  const laDateClause = hasDate
    ? `AND la.last_active_date BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";

  // lead_activity.campaign_key_2 carries c1..c7 (sometimes C7 — normalize
  // with UPPER()). Scope when the UI picked specific campaigns.
  const campaignCodesUpper = campaigns.map((c) => c.toUpperCase());
  const laCampaignClause = campaignCodesUpper.length
    ? `AND UPPER(a.campaign_key_2) IN (${campaignCodesUpper.map(sqlStr).join(",")})`
    : "";

  // experience_detail.custom_Campaign carries C1..C7 (uppercase).
  const sigCampaignClause = campaignCodesUpper.length
    ? `AND UPPER(custom_Campaign) IN (${campaignCodesUpper.map(sqlStr).join(",")})`
    : "";

  // email_event_datia.additional_data.$.Campaign carries lowercase c1..c7.
  const emailCampaignClause = campaignCodesUpper.length
    ? `AND UPPER(JSON_EXTRACT_SCALAR(additional_data,'$.Campaign')) IN (${campaignCodesUpper.map(sqlStr).join(",")})`
    : "";

  const firmWhere: string[] = ["firm.organization IS NOT NULL", "firm.organization != ''"];
  // Case-insensitive district match — the dropdown values come from the legacy
  // scoring table (ALL UPPER) while ECDI firmographic stores Title Case, so a
  // case-sensitive IN() silently produces zero rows for any picked district.
  if (districts.length) firmWhere.push(`UPPER(firm.organization) IN (${districts.map((d) => sqlStr(d.toUpperCase())).join(",")})`);
  if (domains.length)   firmWhere.push(`LOWER(IF(STRPOS(firm.domain,'@') > 0, SPLIT(firm.domain,'@')[SAFE_OFFSET(1)], firm.domain)) IN (${domains.map((d) => sqlStr(d.toLowerCase())).join(",")})`);
  if (states.length)    firmWhere.push(`UPPER(firm.state) IN (${states.map((s) => sqlStr(s.toUpperCase())).join(",")})`);

  const sql = `
WITH
re_leads AS (
  SELECT
    la.email,
    SPLIT(la.email, '@')[SAFE_OFFSET(1)] AS email_domain,
    COUNT(*) AS dl,
    STRING_AGG(DISTINCT UPPER(a.campaign_key_2), ', ' ORDER BY UPPER(a.campaign_key_2)) AS lead_campaigns
  FROM ${LEAD_ACTIVITY_TABLE} la, UNNEST(la.lead_activity) a
  WHERE la.email IS NOT NULL
    AND a.campaign_key_1 LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    ${laDateClause}
    ${laCampaignClause}
  GROUP BY la.email
),
account_leads AS (
  SELECT email_domain,
         COUNT(DISTINCT email) AS lead_count,
         SUM(dl)               AS downloads,
         STRING_AGG(DISTINCT lead_campaigns, ', ') AS lead_campaign_codes
  FROM re_leads
  GROUP BY email_domain
),
signals_by_account AS (
  SELECT custom_account_id       AS account_id,
         COUNT(*)                                        AS engagements,
         1                                               AS engaged_users,
         ROUND(SUM(SAFE_CAST(custom_strength AS FLOAT64) * 10)) AS intent_score,
         STRING_AGG(DISTINCT UPPER(custom_Campaign), ', ') AS signal_campaigns
  FROM ${EXPERIENCE_DETAIL_TABLE}
  WHERE custom_account_id IS NOT NULL AND custom_account_id != ''
    AND custom_spreadsheet_title LIKE ${sqlStr(SIGNALS_TITLE_PATTERN)}
    ${sigCampaignClause}
  GROUP BY custom_account_id
),
email_engagements AS (
  SELECT LOWER(JSON_EXTRACT_SCALAR(additional_data,'$.Domain')) AS email_domain,
         COUNT(*)                                               AS email_opens,
         GREATEST(
           COUNT(DISTINCT JSON_EXTRACT_SCALAR(additional_data,'$.Email_Address')),
           COUNT(DISTINCT JSON_EXTRACT_SCALAR(additional_data,'$.Job_Title'))
         )                                                       AS engaged_emails
  FROM ${EMAIL_EVENT_DATIA_TABLE}
  WHERE JSON_EXTRACT_SCALAR(additional_data,'$.campaign_key_1') LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    AND JSON_EXTRACT_SCALAR(additional_data,'$.Domain') IS NOT NULL
    AND TRIM(JSON_EXTRACT_SCALAR(additional_data,'$.Domain')) != ''
    ${emailCampaignClause}
  GROUP BY email_domain
),
bombora_accounts AS (
  SELECT LOWER(TRIM(Domain))                             AS email_domain,
         COUNT(DISTINCT LOWER(TRIM(Topic_Name)))         AS topic_count,
         ROUND(MAX(SAFE_CAST(Composite_Score AS FLOAT64))) AS max_topic_score
  FROM ${BOMBORA_TOPICS_TABLE}
  WHERE UPPER(campaign_io) = ${sqlStr(BOMBORA_CAMPAIGN_IO.toUpperCase())}
    AND Topic_Name IS NOT NULL AND TRIM(Topic_Name) != ''
    AND Domain     IS NOT NULL AND TRIM(Domain)     != ''
  GROUP BY email_domain
),
-- Score Trend from legacy (no ECDI equivalent). Keyed on (topic_district,
-- email_domain) so a district→domain join produces one trend value.
legacy_score_trend AS (
  SELECT topic_district AS district,
         IFNULL(email_domain,'') AS domain,
         SUM(IFNULL(SAFE_CAST(cumulative_score_trend AS FLOAT64), 0)) AS score_trend
  FROM ${LEGACY_SCORING_TABLE}
  WHERE topic_district IS NOT NULL AND topic_district != ''
    ${campaigns.length ? `AND abm_campaign IN (${campaigns.map(sqlStr).join(",")})` : ""}
  GROUP BY topic_district, IFNULL(email_domain,'')
)
SELECT
  firm.organization                                     AS District,
  IFNULL(firm.domain, '')                               AS Domain,
  UPPER(firm.state)                                     AS ST,
  COALESCE(s.signal_campaigns, al.lead_campaign_codes, 'C1') AS Camp,
  IF(s.account_id IS NOT NULL, 'Y', 'N')                AS Intel,
  IF(ba.email_domain IS NOT NULL, 'Y', 'N')             AS Topic,
  COALESCE(ee.email_opens, 0)                           AS Engagements,
  GREATEST(
    COALESCE(al.lead_count,     0),
    COALESCE(ee.engaged_emails, 0),
    IF(COALESCE(ee.email_opens, 0) > 0, 1, 0)
  )                                                     AS EngagedUser,
  COALESCE(al.lead_count, 0)                            AS UniqueLeads,
  COALESCE(al.downloads, 0)                             AS Down,
  GREATEST(
    COALESCE(s.intent_score, 0),
    COALESCE(al.lead_count, 0) * 10 + COALESCE(al.downloads, 0) * 5,
    COALESCE(s.engagements,  0),
    COALESCE(ee.engaged_emails, 0) * 10 + COALESCE(ee.email_opens, 0),
    CAST(ROUND(COALESCE(ba.max_topic_score, 0) * 0.5) AS INT64),
    IF(s.account_id IS NOT NULL, 1, 0)
  )                                                     AS \`Intent Score\`,
  COALESCE(lst.score_trend, 0)                          AS \`Score Trend\`,
  firm.domain                                           AS \`_AllDomains\`
FROM ${ACCOUNT_FIRMOGRAPHIC_TABLE} firm
LEFT JOIN signals_by_account s ON s.account_id = firm.account_id
LEFT JOIN account_leads al
  ON al.email_domain = LOWER(IF(STRPOS(firm.domain,'@') > 0,
                                SPLIT(firm.domain,'@')[SAFE_OFFSET(1)],
                                firm.domain))
LEFT JOIN email_engagements ee
  ON ee.email_domain = LOWER(IF(STRPOS(firm.domain,'@') > 0,
                                SPLIT(firm.domain,'@')[SAFE_OFFSET(1)],
                                firm.domain))
LEFT JOIN bombora_accounts ba
  ON ba.email_domain = LOWER(IF(STRPOS(firm.domain,'@') > 0,
                                SPLIT(firm.domain,'@')[SAFE_OFFSET(1)],
                                firm.domain))
LEFT JOIN legacy_score_trend lst
  ON lst.district = firm.organization
 AND lst.domain   = IFNULL(firm.domain,'')
WHERE ${firmWhere.join(" AND ")}
  AND (s.account_id IS NOT NULL OR al.email_domain IS NOT NULL
       OR ee.email_domain IS NOT NULL OR ba.email_domain IS NOT NULL)

UNION ALL

-- Bombora-only orphan branch — districts with Bombora topic activity but
-- no row in ecdi_account_firmographic. Engagements = 0; Intent Score from
-- the Bombora topic composite only.
SELECT
  ba.bombora_org                                         AS District,
  ba.email_domain                                        AS Domain,
  UPPER(COALESCE(ba.bombora_state, ''))                  AS ST,
  'C1'                                                   AS Camp,
  'N'                                                    AS Intel,
  'Y'                                                    AS Topic,
  0                                                      AS Engagements,
  0                                                      AS EngagedUser,
  0                                                      AS UniqueLeads,
  0                                                      AS Down,
  CAST(ROUND(COALESCE(ba.max_topic_score, 0) * 0.5) AS INT64) AS \`Intent Score\`,
  COALESCE(lst.score_trend, 0)                           AS \`Score Trend\`,
  ba.email_domain                                        AS \`_AllDomains\`
FROM (
  SELECT
    LOWER(TRIM(Domain))                                 AS email_domain,
    ANY_VALUE(INITCAP(TRIM(Company_Name)))              AS bombora_org,
    ANY_VALUE(UPPER(TRIM(HQ_State)))                    AS bombora_state,
    COUNT(DISTINCT LOWER(TRIM(Topic_Name)))             AS topic_count,
    ROUND(MAX(SAFE_CAST(Composite_Score AS FLOAT64)))   AS max_topic_score
  FROM ${BOMBORA_TOPICS_TABLE}
  WHERE UPPER(campaign_io) = ${sqlStr(BOMBORA_CAMPAIGN_IO.toUpperCase())}
    AND Company_Name IS NOT NULL AND TRIM(Company_Name) != ''
    AND Topic_Name   IS NOT NULL AND TRIM(Topic_Name)   != ''
    AND Domain       IS NOT NULL AND TRIM(Domain)       != ''
  GROUP BY email_domain
) ba
LEFT JOIN legacy_score_trend lst
  ON LOWER(lst.domain) = ba.email_domain
WHERE ba.email_domain NOT IN (
  SELECT LOWER(IF(STRPOS(firm.domain,'@') > 0,
                  SPLIT(firm.domain,'@')[SAFE_OFFSET(1)],
                  firm.domain))
  FROM ${ACCOUNT_FIRMOGRAPHIC_TABLE} firm
  WHERE firm.organization IS NOT NULL AND firm.organization != ''
    AND firm.domain IS NOT NULL
)
${states.length ? `AND UPPER(ba.bombora_state) IN (${states.map((s) => sqlStr(s.toUpperCase())).join(",")})` : ""}
${districts.length ? `AND UPPER(ba.bombora_org) IN (${districts.map((d) => sqlStr(d.toUpperCase())).join(",")})` : ""}
${domains.length ? `AND ba.email_domain IN (${domains.map((d) => sqlStr(d.toLowerCase())).join(",")})` : ""}

ORDER BY \`Intent Score\` DESC, Engagements DESC, UniqueLeads DESC`;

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
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Metabase ${res.status}: ${body.slice(0, 300)}`);
  }

  const data = await res.json();
  if (data.error) throw new Error(`Query error: ${data.error}`);

  const cols = (data.data?.cols ?? []).map(
    (c: { display_name: string; base_type: string }) => ({
      display_name: DISPLAY_NAMES[c.display_name] ?? c.display_name,
      base_type: c.base_type,
    }),
  );
  const rows: unknown[][] = data.data?.rows ?? [];
  return { cols, rows };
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
        .then((result) => {
          memCache.set(cacheKey, { data: result, ts: Date.now() });
          inflight.delete(cacheKey);
          return result;
        })
        .catch((err) => { inflight.delete(cacheKey); throw err; });
      inflight.set(cacheKey, p);
    }

    const { cols, rows } = await inflight.get(cacheKey)!;
    return cachedJson({ cols, rows });
  } catch (err) {
    return NextResponse.json({ cols: [], rows: [], error: String(err) });
  }
}
