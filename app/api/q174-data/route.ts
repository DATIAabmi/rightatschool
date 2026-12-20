import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import { normalizeJobTitle } from "@/lib/jobFunctionCategories";
import { resolveAssetCodes } from "@/lib/assetFilter";
import {
  ACCOUNT_FIRMOGRAPHIC_TABLE,
  EMAIL_EVENT_DATIA_TABLE,
  EMAIL_EVENT_KEY_PATTERN,
  EXPERIENCE_DETAIL_TABLE,
  LEAD_ACTIVITY_TABLE,
  SIGNALS_TITLE_PATTERN,
} from "@/lib/tables";

export const maxDuration = 60;

// ─── Leads Insights main table — ECDI port (2026-12-19) ──────────────────────
// Ported off prod_cbl_rightatschool_2025_scoring onto the shared DATIA ECDI
// model, mirroring the Rethinked + Coursemojo pattern already in prod:
//
//   • ecdi_lead_activity              → one row per (lead × activity).
//                                        la.email = lead, COUNT(*) per lead
//                                        = Total Downloads.
//   • ecdi_lead_activity.lead_demog   → raw job_title (key='title')
//   • email_event_datia               → District/State/Job_Function fallback
//                                        via additional_data JSON
//   • ecdi_account_firmographic       → District/State canonical fallback via
//                                        email_domain
//   • ecdi_experience_detail          → Intel = Y if the domain has any
//                                        intent signal for the RAS IO
//
// Row shape unchanged so the leads-insights page keeps rendering:
//   District, Domain, Campaign, State, Job Function, Total Downloads, Intel
//
// Grouped per-LEAD (sc.leads legacy) so every lead is its own row.
// Terry 2026-12-03: "we would like to keep these as individual records".

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const COLS = [
  { display_name: "District",        base_type: "type/Text"    },
  { display_name: "Domain",          base_type: "type/Text"    },
  { display_name: "Campaign",        base_type: "type/Text"    },
  { display_name: "State",           base_type: "type/Text"    },
  { display_name: "Job Function",    base_type: "type/Text"    },
  { display_name: "Total Downloads", base_type: "type/Integer" },
  { display_name: "Intel",           base_type: "type/Text"    },
];

function parseList(v: string | null): string[] {
  return (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}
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

async function fetchData(
  campaigns: string[],
  districts: string[],
  states: string[],
  contentNames: string[],
  dateStart: string,
  dateEnd: string,
): Promise<{ cols: { display_name: string; base_type: string }[]; rows: unknown[][] }> {
  const hasDate = !!(dateStart && dateEnd && DATE_REGEX.test(dateStart) && DATE_REGEX.test(dateEnd));

  // Campaign codes (C1..C9) extracted from the UI dropdown labels.
  const codesUpper = campaigns
    .map(toCampaignCode)
    .filter((c): c is string => c !== null);

  // Resolve Content-Name picks (asset_name strings) → asset_code[] so we
  // can filter on lead_activity[].asset_code directly.
  const contentCodes = contentNames.length ? await resolveAssetCodes(contentNames) : [];
  const contentClause = contentNames.length
    ? (contentCodes.length
        ? `AND LOWER(CAST(a.asset_code AS STRING)) IN (${contentCodes.map(sqlStr).join(",")})`
        : "AND 1=0")
    : "";

  const laDateClause = hasDate
    ? `AND la.last_active_date BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";
  const laCampaignClause = codesUpper.length
    ? `AND UPPER(a.campaign_key_2) IN ${sqlInList(codesUpper)}`
    : "";

  // email_event_datia: $.Campaign is lowercase (c1..c9).
  const emailCampaignClause = codesUpper.length
    ? `AND UPPER(COALESCE(
         JSON_EXTRACT_SCALAR(additional_data,'$.Campaign'),
         JSON_EXTRACT_SCALAR(additional_data,'$.campaign_key_2'),
         ''
       )) IN ${sqlInList(codesUpper)}`
    : "";
  const emailDateClause = hasDate
    ? `AND DATE(event_dt_tm) BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";

  // Post-join District/State filters. Applied once District+State are
  // resolved via the firmographic + email event fallback, so the UI
  // dropdown picks hit the final value the row ships with.
  const postFilter: string[] = [];
  if (districts.length) postFilter.push(`District IN ${sqlInList(districts)}`);
  if (states.length)    postFilter.push(`State IN ${sqlInList(states.map((s) => s.toUpperCase()))}`);
  const postFilterSql = postFilter.length ? `WHERE ${postFilter.join(" AND ")}` : "";

  const sql = `
WITH lead_events AS (
  SELECT
    LOWER(la.email)                                  AS email,
    LOWER(SPLIT(la.email, '@')[SAFE_OFFSET(1)])      AS email_domain,
    UPPER(a.campaign_key_2)                          AS campaign_code,
    (SELECT d.value FROM UNNEST(la.lead_demog) d WHERE d.key = 'title' LIMIT 1) AS raw_job_title
  FROM ${LEAD_ACTIVITY_TABLE} la,
       UNNEST(la.lead_activity) a
  WHERE la.email IS NOT NULL
    AND a.campaign_key_1 LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    ${laDateClause}
    ${laCampaignClause}
    ${contentClause}
),
persona_by_email AS (
  -- Each lead email → District / State / Job_Title from the email event
  -- feed. ANY_VALUE picks a single consistent persona per email. Matches
  -- the shape the legacy scoring table exposed per-row.
  SELECT
    LOWER(email) AS email,
    ANY_VALUE(INITCAP(NULLIF(TRIM(COALESCE(
      JSON_EXTRACT_SCALAR(additional_data,'$.organization'),
      JSON_EXTRACT_SCALAR(additional_data,'$.Company')
    )), ''))) AS District,
    ANY_VALUE(UPPER(NULLIF(TRIM(JSON_EXTRACT_SCALAR(additional_data,'$.State')), ''))) AS State,
    ANY_VALUE(INITCAP(NULLIF(TRIM(JSON_EXTRACT_SCALAR(additional_data,'$.Job_Title')), ''))) AS Job_Function
  FROM ${EMAIL_EVENT_DATIA_TABLE}
  WHERE JSON_EXTRACT_SCALAR(additional_data,'$.campaign_key_1') LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    AND email IS NOT NULL
    ${emailCampaignClause}
    ${emailDateClause}
  GROUP BY email
),
firm_by_domain AS (
  -- Canonical District/State per domain. Used as a fallback when the
  -- lead has no email event in-window (lead_activity rows can land
  -- without a matching email row for the same date range).
  SELECT
    LOWER(SPLIT(domain, '/')[SAFE_OFFSET(0)]) AS email_domain,
    MAX(NULLIF(TRIM(organization), ''))       AS organization,
    MAX(NULLIF(UPPER(TRIM(state)), ''))       AS state
  FROM ${ACCOUNT_FIRMOGRAPHIC_TABLE}
  WHERE domain IS NOT NULL AND domain != ''
  GROUP BY email_domain
),
intel_domains AS (
  SELECT DISTINCT LOWER(SPLIT(custom_Domain, '/')[SAFE_OFFSET(0)]) AS email_domain
  FROM ${EXPERIENCE_DETAIL_TABLE}
  WHERE custom_spreadsheet_title LIKE ${sqlStr(SIGNALS_TITLE_PATTERN)}
    AND custom_Domain IS NOT NULL
    AND custom_Domain != ''
),
enriched AS (
  -- Every lead_activity row survives (LEFT JOINs + domain fallback for
  -- District), so the grid record count matches the funnel's lead count
  -- (C7 = 544). Leads whose persona lookup fails still show up with
  -- domain as District and empty Job_Function.
  SELECT
    COALESCE(NULLIF(p.District, ''), firm.organization, le.email_domain) AS District,
    le.email_domain                                       AS Domain,
    le.campaign_code                                      AS Campaign,
    COALESCE(NULLIF(p.State, ''), firm.state, '')         AS State,
    COALESCE(INITCAP(NULLIF(TRIM(le.raw_job_title), '')), p.Job_Function, '') AS Job_Function,
    le.email,
    IF(id.email_domain IS NOT NULL, 'Y', 'N')             AS Intel
  FROM lead_events le
  LEFT JOIN persona_by_email p  ON p.email        = le.email
  LEFT JOIN firm_by_domain  firm ON firm.email_domain = le.email_domain
  LEFT JOIN intel_domains   id  ON id.email_domain  = le.email_domain
),
grouped AS (
  SELECT
    District,
    Domain,
    Campaign,
    State,
    Job_Function,
    COUNT(*)      AS Total_Downloads,
    ANY_VALUE(Intel) AS Intel
  FROM enriched
  WHERE Campaign IS NOT NULL
  GROUP BY District, Domain, Campaign, State, Job_Function, email
)
SELECT District, Domain, Campaign, State, Job_Function, Total_Downloads, Intel
FROM grouped
${postFilterSql}
ORDER BY Total_Downloads DESC`;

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

  if (!res.ok) throw new Error(`Metabase ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(`Query error: ${data.error}`);

  const rows: unknown[][] = data.data?.rows ?? [];
  return { cols: COLS, rows };
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = req.nextUrl;
    const campaigns    = parseList(searchParams.get("campaign"));
    const districts    = parseList(searchParams.get("district"));
    const states       = parseList(searchParams.get("state"));
    const jobFunctions = searchParams.getAll("jobFunction").map((s) => s.trim()).filter(Boolean);
    const contentNames = searchParams.getAll("contentName").map((s) => s.trim()).filter(Boolean);
    const dateStart    = searchParams.get("dateStart")   ?? "";
    const dateEnd      = searchParams.get("dateEnd")     ?? "";

    const { cols, rows: allRows } = await fetchData(campaigns, districts, states, contentNames, dateStart, dateEnd);

    // Job Function filter uses normalized categories — apply locally after
    // fetching so the raw job_title normalization matches the dropdown.
    const jobFunctionCol = cols.findIndex((c) => c.display_name === "Job Function");
    const rows = jobFunctions.length && jobFunctionCol >= 0
      ? allRows.filter((row) => jobFunctions.includes(normalizeJobTitle(String(row[jobFunctionCol] ?? ""))))
      : allRows;

    return cachedJson({ cols, rows });
  } catch {
    return NextResponse.json({ cols: COLS, rows: [] });
  }
}
