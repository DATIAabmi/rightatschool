import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import {
  EMAIL_EVENT_DATIA_TABLE,
  EMAIL_EVENT_KEY_PATTERN,
  LEAD_ACTIVITY_TABLE,
} from "@/lib/tables";

export const maxDuration = 60;

// ─── Geo Insights District view — ECDI port (2026-12-19) ─────────────────────
// Ported off prod_cbl_rightatschool_2025_scoring onto the shared DATIA ECDI
// model, following the same pattern Rethinked + Brivo use for their persona
// feeds.
//
//   Source       : stg_ecdi_email.email_event_datia (per-respondent K12 feed)
//   RAS scope    : additional_data.$.campaign_key_1 LIKE '%11564.K12.GEN%'
//   Row shape    : (District, Domain, State, Job_Function, Campaign,
//                   Engagements, Leads)
//
//   Engagements  = COUNT(*) of events per persona
//   Leads        = SUM(CASE $.Leads = '1') per persona — same flag Rethinked
//                  uses (set on form-fill events in the Email Reach stream);
//                  falls back to a per-domain join against ecdi_lead_activity
//                  when no event carries the flag so the Leads column keeps
//                  matching the Ecosystem Funnel total.

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const COL_NAMES = ["District", "Domain", "State", "Job Function", "Campaign", "Engagements", "Leads"];

function parseList(v: string | null): string[] {
  return (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

function sqlStr(v: string): string {
  return `'${v.replace(/[\u2018\u2019\u201B]/g, "'").replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function sqlInList(values: string[]): string {
  return `(${values.map(sqlStr).join(", ")})`;
}

function toCampaignCode(v: string): string | null {
  const m = v.match(/^(C\d+)/i);
  return m ? m[1].toUpperCase() : null;
}

function normaliseCols(rawCols: { base_type: string }[]) {
  return rawCols.map((c, i) => ({
    display_name: COL_NAMES[i] ?? (c as { display_name?: string }).display_name,
    base_type: c.base_type,
  }));
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const campaigns = parseList(searchParams.get("campaign"));
  const dateStart = searchParams.get("dateStart") ?? "";
  const dateEnd   = searchParams.get("dateEnd")   ?? "";
  const hasDate   = !!(dateStart && dateEnd && DATE_REGEX.test(dateStart) && DATE_REGEX.test(dateEnd));

  const codesUpper = campaigns
    .map(toCampaignCode)
    .filter((c): c is string => c !== null);

  // email_event_datia: $.Campaign is lowercase (c1..c9). UPPER before matching.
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

  // lead_activity: nested lead_activity[].campaign_key_2 is lowercase.
  const laCampaignClause = codesUpper.length
    ? `AND UPPER(a.campaign_key_2) IN ${sqlInList(codesUpper)}`
    : "";
  const laDateClause = hasDate
    ? `AND la.last_active_date BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";

  const sql = `
WITH events AS (
  SELECT
    INITCAP(NULLIF(TRIM(COALESCE(
      JSON_EXTRACT_SCALAR(additional_data,'$.organization'),
      JSON_EXTRACT_SCALAR(additional_data,'$.Company')
    )), ''))                                                      AS District,
    LOWER(NULLIF(TRIM(JSON_EXTRACT_SCALAR(additional_data,'$.Domain')), ''))      AS Domain,
    UPPER(NULLIF(TRIM(JSON_EXTRACT_SCALAR(additional_data,'$.State')), ''))       AS State,
    INITCAP(NULLIF(TRIM(JSON_EXTRACT_SCALAR(additional_data,'$.Job_Title')), '')) AS Job_Function,
    UPPER(COALESCE(
      NULLIF(TRIM(JSON_EXTRACT_SCALAR(additional_data,'$.Campaign')), ''),
      NULLIF(TRIM(JSON_EXTRACT_SCALAR(additional_data,'$.campaign_key_2')), ''),
      'C1'
    ))                                                            AS Campaign,
    CASE WHEN JSON_EXTRACT_SCALAR(additional_data,'$.Leads') = '1' THEN 1 ELSE 0 END AS is_lead
  FROM ${EMAIL_EVENT_DATIA_TABLE}
  WHERE JSON_EXTRACT_SCALAR(additional_data,'$.campaign_key_1') LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    ${emailCampaignClause}
    ${emailDateClause}
),
re_leads AS (
  SELECT
    la.email,
    LOWER(SPLIT(la.email, '@')[SAFE_OFFSET(1)]) AS email_domain
  FROM ${LEAD_ACTIVITY_TABLE} la,
       UNNEST(la.lead_activity) a
  WHERE la.email IS NOT NULL
    AND a.campaign_key_1 LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    ${laCampaignClause}
    ${laDateClause}
),
leads_by_domain AS (
  SELECT email_domain, COUNT(DISTINCT email) AS leads
  FROM re_leads
  WHERE email_domain IS NOT NULL AND email_domain != ''
  GROUP BY email_domain
),
persona AS (
  SELECT
    e.District,
    e.Domain,
    e.State,
    e.Job_Function,
    e.Campaign,
    COUNT(*)       AS Engagements,
    SUM(is_lead)   AS flag_leads,
    ANY_VALUE(lbd.leads) AS domain_leads
  FROM events e
  LEFT JOIN leads_by_domain lbd ON lbd.email_domain = e.Domain
  WHERE e.District     IS NOT NULL AND e.District     != ''
    AND e.Domain       IS NOT NULL AND e.Domain       != ''
    AND e.State        IS NOT NULL AND e.State        != ''
    AND e.Job_Function IS NOT NULL AND e.Job_Function != ''
    AND e.Campaign     IS NOT NULL AND e.Campaign     != ''
  GROUP BY e.District, e.Domain, e.State, e.Job_Function, e.Campaign
)
SELECT
  District,
  Domain,
  State,
  Job_Function,
  Campaign,
  Engagements,
  -- Use $.Leads event flag if any persona in the feed carries it;
  -- otherwise use the per-domain lead_activity count so the Leads
  -- column keeps matching the Ecosystem Funnel total. Avoids double
  -- counting when both are present.
  CASE
    WHEN flag_leads > 0 THEN flag_leads
    ELSE COALESCE(domain_leads, 0)
  END AS Leads
FROM persona
WHERE Engagements > 0
   OR flag_leads > 0
   OR domain_leads > 0
ORDER BY Engagements DESC, Leads DESC`;

  try {
    const res = await fetch(`${METABASE_URL}/api/dataset`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
      body: JSON.stringify({
        database: DB_ID,
        type: "native",
        native: { query: sql },
        constraints: { "max-results": 1000000 },
        middleware: { "js-int-to-string?": true },
      }),
      cache: "no-store",
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return NextResponse.json(
        { cols: [], rows: [], error: `Metabase ${res.status}: ${body.slice(0, 800)}` },
        { status: 500 },
      );
    }

    const data = await res.json();
    if (data.error) return NextResponse.json({ cols: [], rows: [], error: data.error });

    const cols = normaliseCols(data.data?.cols ?? []);
    const rows: unknown[][] = data.data?.rows ?? [];
    return cachedJson({ cols, rows });
  } catch (err) {
    return NextResponse.json({ cols: [], rows: [], error: String(err) });
  }
}
