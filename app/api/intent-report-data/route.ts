import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import {
  ACCOUNT_FIRMOGRAPHIC_TABLE,
  BOMBORA_CAMPAIGN_IO,
  BOMBORA_TOPICS_TABLE,
  EMAIL_EVENT_DATIA_TABLE,
  EMAIL_EVENT_KEY_PATTERN,
  EXPERIENCE_DETAIL_EBCG_TABLE,
  LEAD_ACTIVITY_TABLE,
  SIGNALS_SHEET_TABLE,
} from "@/lib/tables";

export const maxDuration = 60;

// ─── Intent Report — ECDI port (2026-12-19) ──────────────────────────────────
// Rewritten off prod_cbl_rightatschool_2025_scoring onto the shared DATIA
// ECDI model using the same `all_domains` UNION anchor as q405 (Engaged
// Users By District):
//
//   • ecdi_lead_activity               → Leads + per-lead download count
//                                         + LastActivity
//   • ecdi_experience_detail           → Signals (Intel = Y)
//   • email_event_datia                → Engagements + Engaged Users
//   • stg_bombora.stg_bombora_topics_gcs → Topic Insights Y/N + max score
//   • ecdi_account_firmographic        → canonical District + State
//   • raw signals Google Sheet         → AccountIntel (unchanged, not ECDI)
//
// Output row shape unchanged so app/intent-report/page.tsx and the
// drill-through card keep working:
//   District, Domain, State, Campaign, Intel, AccountIntel,
//   TopicInsights, Engagements, EngagedUsers, Leads, IntentScore, Trend,
//   LastActivity
//
// Score Trend has no ECDI equivalent (there was a cumulative_score_trend
// column on the legacy scoring batch), so it is hardcoded to 0 — same
// decision q405 made.

const METABASE_URL = (process.env.NEXT_PUBLIC_METABASE_URL ?? "").replace(/\/+$/, "");
const API_KEY      = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID        = 34;

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_VERSION = "ri-ecdi-v6-paterson-engagement-align-2026-12-30";

interface DistrictRow {
  District: string;
  Domain: string;
  State: string;
  Campaign: string;
  Intel: string;
  AccountIntel: string;
  TopicInsights: string;
  Engagements: number;
  EngagedUsers: number;
  Leads: number;
  IntentScore: number;
  Trend: number;
  LastActivity: string;
}

const memCache = new Map<string, { data: DistrictRow[]; ts: number }>();
const inflight = new Map<string, Promise<DistrictRow[]>>();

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

async function fetchData(
  campaigns: string[],
  states: string[],
  dateStart: string,
  dateEnd: string,
  jobFunction: string,
): Promise<DistrictRow[]> {
  const hasDate = !!(dateStart && dateEnd && DATE_REGEX.test(dateStart) && DATE_REGEX.test(dateEnd));
  const codesUpper = campaigns
    .map(toCampaignCode)
    .filter((c): c is string => c !== null);
  // When Persona Insights deep-links with a Job_Function, narrow the
  // Leads column (and only that column) to the persona the user clicked.
  // re_leads stays district-wide so the Intent Score denominators and
  // Downloads don't shift under the user. The filter joins on
  // INITCAP(lead_demog.title) — same column intent-card-data uses for
  // its per-persona breakdown, so Leads here == the "Leads by Job
  // Function" card row for the same persona.
  const jobFn = jobFunction.trim();
  const personaLeadsClause = jobFn
    ? `AND INITCAP((SELECT d.value FROM UNNEST(la.lead_demog) d WHERE d.key = 'title' LIMIT 1)) = ${sqlStr(jobFn)}`
    : "";
  // Same persona filter but against email_event_datia's $.Job_Title.
  // Matches the events CTE in q168-data (Persona Insights), so
  // persona_engagements.persona_email_opens == q168's Engagements for
  // the clicked row.
  const personaEventClause = jobFn
    ? `AND INITCAP(NULLIF(TRIM(JSON_EXTRACT_SCALAR(additional_data,'$.Job_Title')), '')) = ${sqlStr(jobFn)}`
    : "";

  // Per-source campaign scope clauses — the same pattern q405 uses.
  const laDateClause = hasDate
    ? `AND la.last_active_date BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";
  const laCampaignClause = codesUpper.length
    ? `AND UPPER(a.campaign_key_2) IN (${codesUpper.map(sqlStr).join(",")})`
    : "";
  const sigCampaignClause = codesUpper.length
    ? `AND UPPER(JSON_VALUE(additional_data, '$.campaign_key_2')) IN (${codesUpper.map(sqlStr).join(",")})`
    : "";
  // Per Terry's authoritative Engaged Users SQL (2026-12-26): email
  // engagements scope by campaign_io only, not per-phase $.Campaign — so
  // Engagements/Engaged Users on the drill-through card match the row
  // totals on Engaged Users By District. The per-phase narrowing still
  // happens on leads / signals / bombora.
  const emailDateClause = hasDate
    ? `AND DATE(event_dt_tm) BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";
  // Phase scope for persona_engagements only. The base email_engagements
  // CTE stays campaign_io-wide so district totals match EUD, but when a
  // Persona Insights deep-link lands here we must also narrow to the
  // selected phase — q168-data does, and 5 Principal events on C7 lose
  // their meaning if we silently sum them with C6's.
  const emailPhaseClause = codesUpper.length
    ? `AND UPPER(COALESCE(
         JSON_EXTRACT_SCALAR(additional_data,'$.Campaign'),
         JSON_EXTRACT_SCALAR(additional_data,'$.campaign_key_2'),
         ''
       )) IN (${codesUpper.map(sqlStr).join(",")})`
    : "";
  const bomboraCampaignClause = codesUpper.length
    ? `AND UPPER(campaign_key_2) IN (${codesUpper.map(sqlStr).join(",")})`
    : "";

  // Reported-Campaign label logic from q405.
  const reportedCamp = codesUpper.length === 1 ? sqlStr(codesUpper[0]) : "NULL";

  // State filter (post-aggregation on canonical State column).
  const stateFilter = states.length
    ? `WHERE UPPER(State) IN (${states.map((s) => sqlStr(s.toUpperCase())).join(",")})`
    : "";

  // Signals-sheet campaign/state/date clauses (the sheet has its own
  // `campaign` column holding "C1".."C9"-style codes).
  const signalsCampaignCond = codesUpper.length
    ? `UPPER(TRIM(campaign)) IN (${codesUpper.map(sqlStr).join(",")})`
    : "";
  const signalsStateCond = states.length
    ? `UPPER(TRIM(state)) IN (${states.map((s) => sqlStr(s.toUpperCase())).join(",")})`
    : "";
  const signalsDateCond = hasDate
    ? `SAFE.PARSE_DATE('%Y-%m-%d', SUBSTR(CAST(date AS STRING), 1, 10)) BETWEEN DATE ${sqlStr(dateStart)} AND DATE ${sqlStr(dateEnd)}`
    : "";
  const signalsConds = [signalsCampaignCond, signalsStateCond, signalsDateCond].filter(Boolean);
  const signalOnlyWhere = signalsConds.length ? `WHERE ${signalsConds.join(" AND ")}` : "";
  const signalsSheetCampaignWhere = signalsCampaignCond ? `WHERE ${signalsCampaignCond}` : "";

  // Same org-name normalization the per-district card uses.
  const normalizeExpr = (col: string) =>
    `UPPER(TRIM(REPLACE(REPLACE(REPLACE(REPLACE(REGEXP_REPLACE(IFNULL(${col}, ''), r",\\s*[A-Z]{2}\\s*$", ""), "'", ""), "\u2018", ""), "\u2019", ""), "\`", "")))`;

  const sql = `
WITH
-- ─── Leads + downloads + last activity per lead-domain ──────────────
re_leads AS (
  SELECT
    la.email,
    LOWER(SPLIT(la.email, '@')[SAFE_OFFSET(1)]) AS email_domain,
    COUNT(*) AS dl,
    MAX(la.last_active_date) AS last_lead_date,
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
         COUNT(DISTINCT email)                     AS lead_count,
         SUM(dl)                                   AS downloads,
         MAX(last_lead_date)                       AS last_lead_date,
         STRING_AGG(DISTINCT lead_campaigns, ', ') AS lead_campaigns
  FROM re_leads
  GROUP BY email_domain
),

-- ─── Per-persona leads scoping (deep-link from Persona Insights) ────
-- Scopes lead_count to the Job_Function chip so the Intent Report
-- header matches the Persona Insights row the user clicked. When no
-- jobFunction is set this CTE returns 0 rows and account_leads is used
-- directly.
persona_leads AS (
  SELECT
    LOWER(SPLIT(la.email, '@')[SAFE_OFFSET(1)]) AS email_domain,
    COUNT(DISTINCT la.email) AS persona_lead_count
  FROM ${LEAD_ACTIVITY_TABLE} la,
       UNNEST(la.lead_activity) a
  WHERE la.email IS NOT NULL
    AND a.campaign_key_1 LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    ${laDateClause}
    ${laCampaignClause}
    ${personaLeadsClause}
    ${jobFn ? "" : "AND FALSE"}
  GROUP BY email_domain
),
persona_engagements AS (
  SELECT
    LOWER(JSON_EXTRACT_SCALAR(additional_data, '$.Domain')) AS email_domain,
    COUNT(*)                                                 AS persona_email_opens,
    COUNT(DISTINCT JSON_EXTRACT_SCALAR(additional_data, '$.Email_Address'))
      + COUNTIF(JSON_EXTRACT_SCALAR(additional_data, '$.Email_Address') IS NULL)
                                                             AS persona_engaged_emails
  FROM ${EMAIL_EVENT_DATIA_TABLE}
  WHERE JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1') LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    AND JSON_EXTRACT_SCALAR(additional_data, '$.Domain') IS NOT NULL
    AND TRIM(JSON_EXTRACT_SCALAR(additional_data, '$.Domain')) != ''
    ${emailDateClause}
    ${emailPhaseClause}
    ${personaEventClause}
    ${jobFn ? "" : "AND FALSE"}
  GROUP BY email_domain
),

-- ─── Signals (Intel Y/N) + last signal date per domain ──────────────
-- Ported 2026-12-26 off ecdi_experience_detail onto experience_detail_ebcg
-- (JSON custom_experience_fields + additional_data scope) to match the
-- Engaged Users By District row the user clicked. signal_date reads
-- custom_date from JSON and falls back to DATE(last_modified_date).
signals_by_account AS (
  SELECT
    JSON_VALUE(custom_experience_fields, '$.account_id') AS account_id,
    LOWER(SPLIT(
      APPROX_TOP_COUNT(JSON_VALUE(custom_experience_fields, '$.Domain'), 1)[OFFSET(0)].value,
      '/'
    )[SAFE_OFFSET(0)]) AS signal_domain,
    COUNT(*)                                             AS signal_count,
    MAX(COALESCE(
      SAFE.PARSE_DATE('%Y-%m-%d',
        SUBSTR(CAST(JSON_VALUE(custom_experience_fields, '$.custom_date') AS STRING), 1, 10)),
      DATE(last_modified_date)
    ))                                                   AS last_signal_date,
    STRING_AGG(DISTINCT UPPER(JSON_VALUE(additional_data, '$.campaign_key_2')), ', ') AS signal_campaigns
  FROM ${EXPERIENCE_DETAIL_EBCG_TABLE}
  WHERE JSON_VALUE(custom_experience_fields, '$.account_id') IS NOT NULL
    AND JSON_VALUE(custom_experience_fields, '$.account_id') <> ''
    AND JSON_VALUE(additional_data, '$.campaign_key_1') LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    ${sigCampaignClause}
  GROUP BY account_id
),
signals_by_domain AS (
  SELECT signal_domain                              AS email_domain,
         SUM(signal_count)                          AS signal_count,
         MAX(last_signal_date)                      AS last_signal_date,
         STRING_AGG(DISTINCT signal_campaigns, ', ') AS signal_campaigns
  FROM signals_by_account
  WHERE signal_domain IS NOT NULL AND signal_domain != ''
  GROUP BY signal_domain
),

-- ─── Email engagements + engaged users + last email per domain ──────
email_engagements AS (
  SELECT
    LOWER(JSON_EXTRACT_SCALAR(additional_data, '$.Domain')) AS email_domain,
    COUNT(*)                                                 AS email_opens,
    COUNT(DISTINCT JSON_EXTRACT_SCALAR(additional_data, '$.Email_Address'))
      + COUNTIF(JSON_EXTRACT_SCALAR(additional_data, '$.Email_Address') IS NULL)
                                                             AS engaged_emails,
    MAX(DATE(event_dt_tm))                                   AS last_email_date
  FROM ${EMAIL_EVENT_DATIA_TABLE}
  WHERE JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1') LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    AND JSON_EXTRACT_SCALAR(additional_data, '$.Domain') IS NOT NULL
    AND TRIM(JSON_EXTRACT_SCALAR(additional_data, '$.Domain')) != ''
    ${emailDateClause}
  GROUP BY email_domain
),

-- ─── Bombora topic cohorts (TopicInsights = Y) + score + bombora org
bombora_accounts AS (
  SELECT
    LOWER(TRIM(Domain))                                AS email_domain,
    ROUND(MAX(SAFE_CAST(Composite_Score AS FLOAT64)))  AS max_topic_score,
    MAX(NULLIF(INITCAP(TRIM(Company_Name)), ''))       AS bombora_org,
    MAX(NULLIF(UPPER(TRIM(HQ_State)), ''))             AS bombora_state,
    MAX(DATE(file_date))                               AS last_bombora_date
  FROM ${BOMBORA_TOPICS_TABLE}
  WHERE campaign_io = ${sqlStr(BOMBORA_CAMPAIGN_IO)}
    AND Domain IS NOT NULL AND Topic_Name IS NOT NULL
    AND TRIM(Domain) != ''
    ${bomboraCampaignClause}
  GROUP BY email_domain
),

-- ─── Union every domain any source saw ───────────────────────────────
all_domains AS (
  SELECT email_domain FROM signals_by_domain WHERE email_domain IS NOT NULL AND email_domain != ''
  UNION DISTINCT
  SELECT email_domain FROM account_leads     WHERE email_domain IS NOT NULL AND email_domain != ''
  UNION DISTINCT
  SELECT email_domain FROM email_engagements WHERE email_domain IS NOT NULL AND email_domain != ''
  UNION DISTINCT
  SELECT email_domain FROM bombora_accounts  WHERE email_domain IS NOT NULL AND email_domain != ''
),

-- ─── Canonical District/State per domain ─────────────────────────────
firm_by_domain AS (
  SELECT LOWER(SPLIT(domain, '/')[SAFE_OFFSET(0)]) AS email_domain,
         MAX(NULLIF(TRIM(organization), ''))       AS organization,
         MAX(NULLIF(UPPER(TRIM(state)), ''))       AS state
  FROM ${ACCOUNT_FIRMOGRAPHIC_TABLE}
  WHERE domain IS NOT NULL AND domain != ''
  GROUP BY email_domain
),

-- ─── Google Sheet signals (AccountIntel) ─────────────────────────────
signals_orgs AS (
  SELECT DISTINCT ${normalizeExpr("organization")} AS org_up
  FROM ${SIGNALS_SHEET_TABLE}
  ${signalsSheetCampaignWhere}
),
signals_domains AS (
  SELECT DISTINCT LOWER(TRIM(domain)) AS dom
  FROM ${SIGNALS_SHEET_TABLE}
  ${signalsSheetCampaignWhere}${signalsSheetCampaignWhere ? " AND " : "WHERE "}domain IS NOT NULL AND domain != ''
),

-- ─── Per-domain rows ─────────────────────────────────────────────────
raw_rows AS (
  SELECT
    TRIM(COALESCE(firm.organization, ba.bombora_org, ad.email_domain)) AS District,
    ad.email_domain                                                     AS Domain,
    COALESCE(firm.state, ba.bombora_state, '')                          AS State,
    COALESCE(
      ${reportedCamp},
      sd.signal_campaigns,
      al.lead_campaigns,
      'C1'
    )                                                                   AS Campaign,
    IF(sd.email_domain IS NOT NULL, 'Y', 'N')                           AS Intel,
    IF(ba.email_domain IS NOT NULL, 'Y', 'N')                           AS TopicInsights,
    ${jobFn
      ? "COALESCE(pe.persona_email_opens, 0)"
      : "COALESCE(ee.email_opens, 0)"}                                          AS Engagements,
    ${jobFn
      ? `GREATEST(
           COALESCE(pe.persona_engaged_emails, 0),
           IF(COALESCE(pe.persona_email_opens, 0) > 0, 1, 0)
         )`
      : `GREATEST(
           COALESCE(ee.engaged_emails, 0),
           IF(COALESCE(ee.email_opens, 0) > 0, 1, 0)
         )`}                                                                    AS EngagedUsers,
    ${jobFn
      ? "COALESCE(pl.persona_lead_count, 0)"
      : "COALESCE(al.lead_count, 0)"}                                           AS Leads,
    COALESCE(al.downloads, 0)                                           AS Downloads,
    GREATEST(
      CAST(
        COALESCE(sd.signal_count, 0) * 10
        + COALESCE(ee.email_opens, 0) * 5
        + COALESCE(al.lead_count, 0)  * 20
        + COALESCE(al.downloads, 0)   * 10
        AS INT64
      ),
      CAST(ROUND(COALESCE(ba.max_topic_score, 0) * 0.5) AS INT64)
    )                                                                   AS IntentScore,
    GREATEST(
      COALESCE(al.last_lead_date,    DATE '1970-01-01'),
      COALESCE(sd.last_signal_date,  DATE '1970-01-01'),
      COALESCE(ee.last_email_date,   DATE '1970-01-01'),
      COALESCE(ba.last_bombora_date, DATE '1970-01-01')
    )                                                                   AS LastActivityDate
  FROM all_domains ad
  LEFT JOIN firm_by_domain     firm ON firm.email_domain = ad.email_domain
  LEFT JOIN signals_by_domain  sd   ON sd.email_domain   = ad.email_domain
  LEFT JOIN account_leads      al   ON al.email_domain   = ad.email_domain
  LEFT JOIN email_engagements  ee   ON ee.email_domain   = ad.email_domain
  LEFT JOIN bombora_accounts   ba   ON ba.email_domain   = ad.email_domain
  LEFT JOIN persona_leads      pl   ON pl.email_domain   = ad.email_domain
  LEFT JOIN persona_engagements pe  ON pe.email_domain   = ad.email_domain
),
main_rows AS (
  SELECT
    District,
    Domain,
    State,
    Campaign,
    Intel,
    IF(
      EXISTS (SELECT 1 FROM signals_orgs o WHERE o.org_up = ${normalizeExpr("District")})
      OR (Domain != '' AND LOWER(TRIM(Domain)) IN (SELECT dom FROM signals_domains)),
      'Y', 'N'
    ) AS AccountIntel,
    TopicInsights,
    Engagements,
    EngagedUsers,
    Leads,
    IntentScore,
    0 AS Trend,
    IF(LastActivityDate > DATE '1970-01-01',
       FORMAT_DATE('%Y-%m-%d', LastActivityDate),
       '') AS LastActivity
  FROM raw_rows
),

-- ─── Signals-only rows (orgs in the sheet that have no ECDI footprint) ─
main_norms AS (
  SELECT DISTINCT ${normalizeExpr("District")} AS norm FROM main_rows
),
main_domains AS (
  SELECT DISTINCT Domain AS dom FROM main_rows WHERE Domain != ''
),
signal_only AS (
  SELECT
    ANY_VALUE(organization) AS District,
    IFNULL(LOWER(TRIM(ANY_VALUE(domain))), '') AS Domain,
    ANY_VALUE(state)        AS State,
    UPPER(TRIM(campaign))   AS Campaign,
    'N' AS Intel,
    'Y' AS AccountIntel,
    'N' AS TopicInsights,
    0   AS Engagements,
    0   AS EngagedUsers,
    0   AS Leads,
    0   AS IntentScore,
    0   AS Trend,
    FORMAT_DATE('%Y-%m-%d', MAX(SAFE.PARSE_DATE('%Y-%m-%d', SUBSTR(CAST(date AS STRING), 1, 10)))) AS LastActivity
  FROM ${SIGNALS_SHEET_TABLE}
  ${signalOnlyWhere}
  ${signalOnlyWhere ? "AND" : "WHERE"} organization IS NOT NULL AND organization != ''
    AND ${normalizeExpr("organization")} NOT IN (SELECT norm FROM main_norms)
    AND (domain IS NULL OR domain = ''
         OR LOWER(TRIM(domain)) NOT IN (SELECT dom FROM main_domains))
  GROUP BY ${normalizeExpr("organization")}, UPPER(TRIM(campaign))
)
SELECT * FROM main_rows
${stateFilter}
UNION ALL
SELECT * FROM signal_only
ORDER BY IntentScore DESC`;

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

  const cols: string[] = (data.data?.cols ?? []).map(
    (c: { display_name: string }) => c.display_name,
  );
  const rawRows: unknown[][] = data.data?.rows ?? [];

  return rawRows.map((r) => {
    const obj: Record<string, unknown> = {};
    cols.forEach((col, i) => { obj[col] = r[i]; });
    return {
      District:      String(obj["District"] ?? ""),
      Domain:        String(obj["Domain"] ?? ""),
      State:         String(obj["State"] ?? ""),
      Campaign:      String(obj["Campaign"] ?? ""),
      Intel:         String(obj["Intel"] ?? "N"),
      AccountIntel:  String(obj["AccountIntel"] ?? "N"),
      TopicInsights: String(obj["TopicInsights"] ?? "N"),
      Engagements:   Number(obj["Engagements"] ?? 0),
      EngagedUsers:  Number(obj["EngagedUsers"] ?? 0),
      Leads:         Number(obj["Leads"] ?? 0),
      IntentScore:   Number(obj["IntentScore"] ?? 0),
      Trend:         Number(obj["Trend"] ?? 0),
      LastActivity:  String(obj["LastActivity"] ?? ""),
    } satisfies DistrictRow;
  });
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = req.nextUrl;
    const campaigns = parseList(searchParams.get("campaign"));
    const states    = parseList(searchParams.get("state"));
    const dateStart = searchParams.get("dateStart") ?? "";
    const dateEnd   = searchParams.get("dateEnd")   ?? "";
    const jobFunction = searchParams.get("jobFunction") ?? "";

    const cacheKey = JSON.stringify({ v: CACHE_VERSION, campaigns, states, dateStart, dateEnd, jobFunction });
    const nocache = searchParams.get("nocache") === "1";
    if (!nocache) {
      const cached = memCache.get(cacheKey);
      if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
        return cachedJson({ rows: cached.data });
      }
    }

    if (!inflight.has(cacheKey)) {
      const p = fetchData(campaigns, states, dateStart, dateEnd, jobFunction)
        .then((rows) => {
          memCache.set(cacheKey, { data: rows, ts: Date.now() });
          inflight.delete(cacheKey);
          return rows;
        })
        .catch((err) => {
          inflight.delete(cacheKey);
          throw err;
        });
      inflight.set(cacheKey, p);
    }

    const rows = await inflight.get(cacheKey)!;
    return cachedJson({ rows });
  } catch (err) {
    return NextResponse.json({ rows: [], error: String(err) });
  }
}
