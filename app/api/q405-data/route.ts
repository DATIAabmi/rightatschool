import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import {
  ACCOUNT_FIRMOGRAPHIC_TABLE,
  BOMBORA_CAMPAIGN_IO,
  BOMBORA_TOPICS_TABLE,
  EMAIL_EVENT_DATIA_TABLE,
  EMAIL_EVENT_KEY_PATTERN,
  EXPERIENCE_DETAIL_TABLE,
  LEAD_ACTIVITY_TABLE,
  SIGNALS_TITLE_PATTERN,
} from "@/lib/tables";

export const maxDuration = 60;

// ─── Engaged Users By District — ECDI port ───────────────────────────────────
// Rewritten 2026-12-19 off `prod_cbl_rightatschool_2025_scoring` onto the ECDI
// model, following the same `all_domains` UNION anchor Brivo + Extron use:
//   • stg_ecdi_lead.ecdi_lead_activity               → Leads + Downloads
//   • stg_ecdi_experience.ecdi_experience_detail     → Intel + signal count
//   • stg_ecdi_email.email_event_datia               → Engagements + Engaged Users
//   • stg_bombora.stg_bombora_topics_gcs             → Topic Y/N + Bombora floor
//   • stg_ecdi_account.ecdi_account_firmographic_flatten → canonical District + State
//
// RAS has multiple campaigns (C1..C9) where Brivo/Extron have only C1, so
// every path honours the UI campaign chip via the per-source scope key:
//   • lead_activity[].campaign_key_2       — uppercase (C1..C9)
//   • experience_detail.custom_Campaign    — uppercase (C1..C9)
//   • email_event_datia.additional_data.$.Campaign — lowercase (c1..c9); UPPER'd before matching
//   • bombora_topics.campaign_key_2        — uppercase (C1..C9)
//
// Output shape unchanged so app/engaged-users/page.tsx and the Intent Report
// drill-through keep working:
//   District, Domain, State, Campaign, Intel, Topic, Engagements,
//   Engaged Users, Leads, Downloads, Intent Score, Score Trend, _AllDomains

const METABASE_URL = (process.env.NEXT_PUBLIC_METABASE_URL ?? "").replace(/\/+$/, "");
const API_KEY      = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID        = 34;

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
  return `'${v.replace(/[\u2018\u2019\u201B]/g, "'").replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}
function toCampaignCode(v: string): string | null {
  const m = v.match(/^(C\d+)/i);
  return m ? m[1].toUpperCase() : null;
}

const CACHE_TTL_MS = 30 * 60 * 1000;
const memCache = new Map<string, { data: { cols: unknown[]; rows: unknown[][] }; ts: number }>();
const inflight = new Map<string, Promise<{ cols: unknown[]; rows: unknown[][] }>>();
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

async function fetchData(
  campaigns: string[],
  districts: string[],
  domains: string[],
  states: string[],
  _assets: string[],
  dateStart: string,
  dateEnd: string,
): Promise<{ cols: unknown[]; rows: unknown[][] }> {
  void _assets;
  const hasDate = !!(dateStart && dateEnd && DATE_REGEX.test(dateStart) && DATE_REGEX.test(dateEnd));
  const codesUpper = campaigns
    .map(toCampaignCode)
    .filter((c): c is string => c !== null);

  const laDateClause = hasDate
    ? `AND la.last_active_date BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";
  const laCampaignClause = codesUpper.length
    ? `AND UPPER(a.campaign_key_2) IN (${codesUpper.map(sqlStr).join(",")})`
    : "";
  const sigCampaignClause = codesUpper.length
    ? `AND UPPER(custom_Campaign) IN (${codesUpper.map(sqlStr).join(",")})`
    : "";
  const emailCampaignClause = codesUpper.length
    ? `AND UPPER(JSON_EXTRACT_SCALAR(additional_data, '$.Campaign')) IN (${codesUpper.map(sqlStr).join(",")})`
    : "";
  const bomboraCampaignClause = codesUpper.length
    ? `AND UPPER(campaign_key_2) IN (${codesUpper.map(sqlStr).join(",")})`
    : "";

  // Reported-Campaign label: use the single picked code when there is one,
  // otherwise leave it blank and let STRING_AGG on the signals / bombora
  // paths supply what they observed. Keeps the "Campaign" column meaningful
  // on multi-select ("C7, C8") without inventing a value.
  const reportedCamp = codesUpper.length === 1 ? sqlStr(codesUpper[0]) : "NULL";

  const outerFilter: string[] = [];
  if (districts.length) outerFilter.push(`UPPER(District) IN (${districts.map((d) => sqlStr(d.toUpperCase())).join(",")})`);
  if (domains.length)   outerFilter.push(`LOWER(Domain) IN (${domains.map((d) => sqlStr(d.toLowerCase())).join(",")})`);
  if (states.length)    outerFilter.push(`UPPER(ST) IN (${states.map((s) => sqlStr(s.toUpperCase())).join(",")})`);
  const outerFilterSql = outerFilter.length ? `WHERE ${outerFilter.join(" AND ")}` : "";

  const sql = `
WITH
re_leads AS (
  SELECT
    la.email,
    LOWER(SPLIT(la.email, '@')[SAFE_OFFSET(1)]) AS email_domain,
    COUNT(*) AS dl,
    STRING_AGG(DISTINCT UPPER(a.campaign_key_2), ', ' ORDER BY UPPER(a.campaign_key_2)) AS lead_campaigns
  FROM ${LEAD_ACTIVITY_TABLE} la,
       UNNEST(la.lead_activity) a
  WHERE la.email IS NOT NULL
    AND a.campaign_key_1 LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    ${laDateClause}
    ${laCampaignClause}
  GROUP BY la.email
),
account_leads AS (
  SELECT email_domain,
         COUNT(DISTINCT email)                    AS lead_count,
         SUM(dl)                                  AS downloads,
         STRING_AGG(DISTINCT lead_campaigns, ', ') AS lead_campaigns
  FROM re_leads
  GROUP BY email_domain
),
signals_by_account AS (
  SELECT
    custom_account_id AS account_id,
    LOWER(SPLIT(APPROX_TOP_COUNT(custom_Domain, 1)[OFFSET(0)].value, '/')[SAFE_OFFSET(0)]) AS signal_domain,
    COUNT(*)                                             AS signal_count,
    STRING_AGG(DISTINCT UPPER(custom_Campaign), ', ')    AS signal_campaigns
  FROM ${EXPERIENCE_DETAIL_TABLE}
  WHERE custom_account_id IS NOT NULL AND custom_account_id != ''
    AND custom_spreadsheet_title LIKE ${sqlStr(SIGNALS_TITLE_PATTERN)}
    ${sigCampaignClause}
  GROUP BY account_id
),
signals_by_domain AS (
  SELECT signal_domain                              AS email_domain,
         SUM(signal_count)                          AS signal_count,
         STRING_AGG(DISTINCT signal_campaigns, ', ') AS signal_campaigns
  FROM signals_by_account
  WHERE signal_domain IS NOT NULL AND signal_domain != ''
  GROUP BY signal_domain
),
email_engagements AS (
  SELECT
    LOWER(JSON_EXTRACT_SCALAR(additional_data, '$.Domain')) AS email_domain,
    COUNT(*)                                                 AS email_opens,
    COUNT(DISTINCT JSON_EXTRACT_SCALAR(additional_data, '$.Email_Address'))
      + COUNTIF(JSON_EXTRACT_SCALAR(additional_data, '$.Email_Address') IS NULL)
                                                             AS engaged_emails
  FROM ${EMAIL_EVENT_DATIA_TABLE}
  WHERE JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1') LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    AND JSON_EXTRACT_SCALAR(additional_data, '$.Domain') IS NOT NULL
    AND TRIM(JSON_EXTRACT_SCALAR(additional_data, '$.Domain')) != ''
    ${emailCampaignClause}
  GROUP BY email_domain
),
bombora_accounts AS (
  SELECT LOWER(TRIM(Domain))                                AS email_domain,
         ROUND(MAX(SAFE_CAST(Composite_Score AS FLOAT64)))  AS max_topic_score,
         MAX(NULLIF(INITCAP(TRIM(Company_Name)), ''))       AS bombora_org,
         MAX(NULLIF(UPPER(TRIM(HQ_State)), ''))             AS bombora_state
  FROM ${BOMBORA_TOPICS_TABLE}
  WHERE campaign_io = ${sqlStr(BOMBORA_CAMPAIGN_IO)}
    AND Domain IS NOT NULL AND Topic_Name IS NOT NULL
    AND TRIM(Domain) != ''
    ${bomboraCampaignClause}
  GROUP BY email_domain
),
all_domains AS (
  SELECT email_domain FROM signals_by_domain WHERE email_domain IS NOT NULL AND email_domain != ''
  UNION DISTINCT
  SELECT email_domain FROM account_leads     WHERE email_domain IS NOT NULL AND email_domain != ''
  UNION DISTINCT
  SELECT email_domain FROM email_engagements WHERE email_domain IS NOT NULL AND email_domain != ''
  UNION DISTINCT
  SELECT email_domain FROM bombora_accounts  WHERE email_domain IS NOT NULL AND email_domain != ''
),
firm_by_domain AS (
  SELECT LOWER(SPLIT(domain, '/')[SAFE_OFFSET(0)]) AS email_domain,
         MAX(NULLIF(TRIM(organization), ''))       AS organization,
         MAX(NULLIF(UPPER(TRIM(state)), ''))       AS state
  FROM ${ACCOUNT_FIRMOGRAPHIC_TABLE}
  WHERE domain IS NOT NULL AND domain != ''
  GROUP BY email_domain
),
raw_rows AS (
  SELECT
    TRIM(COALESCE(firm.organization, ba.bombora_org, ad.email_domain)) AS District,
    ad.email_domain                                                     AS Domain,
    COALESCE(firm.state, ba.bombora_state, '')                          AS ST,
    COALESCE(
      ${reportedCamp},
      sd.signal_campaigns,
      al.lead_campaigns,
      'C1'
    )                                                                   AS Camp,
    IF(sd.email_domain IS NOT NULL, 'Y', 'N')                           AS Intel,
    IF(ba.email_domain IS NOT NULL, 'Y', 'N')                           AS Topic,
    COALESCE(ee.email_opens, 0)                                         AS Engagements,
    GREATEST(
      COALESCE(ee.engaged_emails, 0),
      IF(COALESCE(ee.email_opens, 0) > 0, 1, 0)
    )                                                                   AS EngagedUser,
    COALESCE(al.lead_count, 0)                                          AS UniqueLeads,
    COALESCE(al.downloads, 0)                                           AS Down,
    GREATEST(
      CAST(
        COALESCE(sd.signal_count, 0) * 10
        + COALESCE(ee.email_opens, 0) * 5
        + COALESCE(al.lead_count, 0)  * 20
        + COALESCE(al.downloads, 0)   * 10
        AS INT64
      ),
      CAST(ROUND(COALESCE(ba.max_topic_score, 0) * 0.5) AS INT64)
    )                                                                   AS IntentScore
  FROM all_domains ad
  LEFT JOIN firm_by_domain     firm ON firm.email_domain = ad.email_domain
  LEFT JOIN signals_by_domain  sd   ON sd.email_domain   = ad.email_domain
  LEFT JOIN account_leads      al   ON al.email_domain   = ad.email_domain
  LEFT JOIN email_engagements  ee   ON ee.email_domain   = ad.email_domain
  LEFT JOIN bombora_accounts   ba   ON ba.email_domain   = ad.email_domain
)
SELECT
  ANY_VALUE(District)                              AS District,
  Domain,
  ANY_VALUE(ST)                                    AS ST,
  ANY_VALUE(Camp)                                  AS Camp,
  MAX(Intel)                                       AS Intel,
  MAX(Topic)                                       AS Topic,
  SUM(Engagements)                                 AS Engagements,
  SUM(EngagedUser)                                 AS EngagedUser,
  SUM(UniqueLeads)                                 AS UniqueLeads,
  SUM(Down)                                        AS Down,
  MAX(IntentScore)                                 AS \`Intent Score\`,
  0                                                AS \`Score Trend\`,
  STRING_AGG(DISTINCT Domain, '|')                 AS \`_AllDomains\`
FROM raw_rows
${outerFilterSql}
GROUP BY Domain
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
        .then((result) => { memCache.set(cacheKey, { data: result, ts: Date.now() }); inflight.delete(cacheKey); return result; })
        .catch((err) => { inflight.delete(cacheKey); throw err; });
      inflight.set(cacheKey, p);
    }

    const { cols, rows } = await inflight.get(cacheKey)!;
    return cachedJson({ cols, rows });
  } catch (err) {
    return NextResponse.json({ cols: [], rows: [], error: String(err) });
  }
}
