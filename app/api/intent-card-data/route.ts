import { NextRequest, NextResponse } from "next/server";
import {
  ACCOUNT_FIRMOGRAPHIC_TABLE,
  BOMBORA_CAMPAIGN_IO,
  BOMBORA_TOPICS_TABLE,
  EMAIL_EVENT_DATIA_TABLE,
  EMAIL_EVENT_KEY_PATTERN,
  LEAD_ACTIVITY_TABLE,
  SIGNALS_SHEET_TABLE,
} from "@/lib/tables";

export const maxDuration = 60;

// ─── Intent Report drill-down card — ECDI port (2026-12-19) ──────────────────
// Three sources, each scoped to RAS (11564.K12.GEN):
//
//   persona  = COUNT(*) + COUNT DISTINCT email on email_event_datia,
//              grouped by $.Job_Title. District membership resolved via
//              firmographic (domain → organization) + email_event_datia
//              ($.organization|Company) + Bombora (Company_Name), union'd
//              into a domain set for the picked district. Leads counted
//              per job title via lead_demog.title on lead_activity.
//   topics   = per-district top 15 topics from stg_bombora_topics_gcs
//              (bulk dump) joined to the same domain set.
//   signals  = raw AI signals Google Sheet (unchanged — not ECDI).
//
// Row shape unchanged so app/intent-report/*/card UI keeps working:
//   persona[]: { JobFunction, Users, Engagements, Leads }
//   topics[]:  { Topic, Score, Date }
//   signals[]: { Date, Category, Keywords, Source, Link, Analysis, SourceText, Strength }

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

interface PersonaRow {
  JobFunction: string;
  Users: number;
  Engagements: number;
  Leads: number;
}
interface SignalRow {
  Date: string;
  Category: string;
  Keywords: string;
  Source: string;
  Link: string;
  Analysis: string;
  SourceText: string;
  Strength: number;
}
interface TopicRow {
  Topic: string;
  Score: number;
  Date: string;
}
interface LeadRow {
  Date: string;
  First: string;
  Last: string;
  Title: string;
  Email: string;
  State: string;
  Phone: string;
  Campaign: string;
  Segment: string;
  Asset: string;
}

function sqlStr(v: string): string {
  return `'${v.replace(/[\u2018\u2019\u201B]/g, "'").replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}
function toCampaignCode(v: string): string | null {
  const m = v.match(/^(C\d+)/i);
  return m ? m[1].toUpperCase() : null;
}

async function runQuery(sql: string): Promise<{ cols: string[]; rows: unknown[][] }> {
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
  const rows: unknown[][] = data.data?.rows ?? [];
  return { cols, rows };
}

function asObj(cols: string[], row: unknown[]): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  cols.forEach((col, i) => { obj[col] = row[i]; });
  return obj;
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = req.nextUrl;
    const district = searchParams.get("district") ?? "";
    const domain   = searchParams.get("domain")   ?? "";
    if (!district) {
      return NextResponse.json({ persona: [], signals: [], topics: [], leads: [] });
    }
    const districtVal = sqlStr(district);

    // Campaign scope — passed as "C1,C7" shortcodes.
    const campaignParam = searchParams.get("campaign") ?? "";
    const campaignCodes = campaignParam
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean)
      .map(toCampaignCode)
      .filter((c): c is string => c !== null);

    const signalsCampaignFilter = campaignCodes.length > 0
      ? `AND UPPER(TRIM(campaign)) IN (${campaignCodes.map((c) => sqlStr(c.toUpperCase())).join(", ")})`
      : "";
    const emailCampaignFilter = campaignCodes.length > 0
      ? `AND UPPER(COALESCE(
           JSON_EXTRACT_SCALAR(additional_data,'$.Campaign'),
           JSON_EXTRACT_SCALAR(additional_data,'$.campaign_key_2'),
           ''
         )) IN (${campaignCodes.map((c) => sqlStr(c.toUpperCase())).join(", ")})`
      : "";
    const laCampaignFilter = campaignCodes.length > 0
      ? `AND UPPER(a.campaign_key_2) IN (${campaignCodes.map((c) => sqlStr(c.toUpperCase())).join(", ")})`
      : "";
    const bomboraCampaignFilter = campaignCodes.length > 0
      ? `AND UPPER(campaign_key_2) IN (${campaignCodes.map((c) => sqlStr(c.toUpperCase())).join(", ")})`
      : "";

    const normalizeExpr = (col: string) =>
      `UPPER(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(${col}), r",\\s*[A-Z]{2}\\s*$", ""), r"['\u2018\u2019\\x60]", ""))`;

    // Domain universe for the picked district — union of every source
    // that could tie a domain to this district name:
    //   • firmographic (organization LIKE picked)
    //   • email_event_datia ($.organization or $.Company matches picked)
    //   • Bombora (Company_Name matches picked)
    // Normalized the same way the report page does so "Alice ISD" matches
    // "Alice Independent School District" and friends.
    const districtDomainsCte = `
WITH district_domains AS (
  SELECT LOWER(SPLIT(domain, '/')[SAFE_OFFSET(0)]) AS email_domain
  FROM ${ACCOUNT_FIRMOGRAPHIC_TABLE}
  WHERE organization IS NOT NULL
    AND ${normalizeExpr("organization")} = ${normalizeExpr(districtVal)}
    AND domain IS NOT NULL AND domain != ''
  UNION DISTINCT
  SELECT LOWER(JSON_EXTRACT_SCALAR(additional_data,'$.Domain'))
  FROM ${EMAIL_EVENT_DATIA_TABLE}
  WHERE JSON_EXTRACT_SCALAR(additional_data,'$.campaign_key_1') LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    AND JSON_EXTRACT_SCALAR(additional_data,'$.Domain') IS NOT NULL
    AND (
      ${normalizeExpr("JSON_EXTRACT_SCALAR(additional_data,'$.organization')")} = ${normalizeExpr(districtVal)}
      OR ${normalizeExpr("JSON_EXTRACT_SCALAR(additional_data,'$.Company')")}      = ${normalizeExpr(districtVal)}
    )
  UNION DISTINCT
  SELECT LOWER(TRIM(Domain))
  FROM ${BOMBORA_TOPICS_TABLE}
  WHERE campaign_io = ${sqlStr(BOMBORA_CAMPAIGN_IO)}
    AND Domain IS NOT NULL AND TRIM(Domain) != ''
    AND ${normalizeExpr("Company_Name")} = ${normalizeExpr(districtVal)}
)`;

    // Persona — Users/Engagements from email_event_datia, Leads from
    // lead_activity (by domain → persona join via lead_demog.title).
    const sqlPersona = `${districtDomainsCte},
events AS (
  SELECT
    COALESCE(INITCAP(NULLIF(TRIM(JSON_EXTRACT_SCALAR(additional_data,'$.Job_Title')), '')), 'Unknown') AS JobFunction,
    LOWER(email) AS email
  FROM ${EMAIL_EVENT_DATIA_TABLE}
  WHERE JSON_EXTRACT_SCALAR(additional_data,'$.campaign_key_1') LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    AND email IS NOT NULL
    AND LOWER(JSON_EXTRACT_SCALAR(additional_data,'$.Domain')) IN (SELECT email_domain FROM district_domains)
    ${emailCampaignFilter}
),
event_agg AS (
  SELECT
    JobFunction,
    COUNT(DISTINCT email) AS Users,
    COUNT(*)              AS Engagements
  FROM events
  GROUP BY JobFunction
),
leads AS (
  SELECT
    COALESCE(INITCAP(NULLIF(TRIM(
      (SELECT d.value FROM UNNEST(la.lead_demog) d WHERE d.key = 'title' LIMIT 1)
    ), '')), 'Unknown') AS JobFunction,
    la.email
  FROM ${LEAD_ACTIVITY_TABLE} la,
       UNNEST(la.lead_activity) a
  WHERE la.email IS NOT NULL
    AND a.campaign_key_1 LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    AND LOWER(SPLIT(la.email, '@')[SAFE_OFFSET(1)]) IN (SELECT email_domain FROM district_domains)
    ${laCampaignFilter}
),
lead_agg AS (
  SELECT JobFunction, COUNT(DISTINCT email) AS Leads
  FROM leads
  GROUP BY JobFunction
)
SELECT
  COALESCE(e.JobFunction, l.JobFunction) AS JobFunction,
  COALESCE(e.Users, 0)                   AS Users,
  COALESCE(e.Engagements, 0)             AS Engagements,
  COALESCE(l.Leads, 0)                   AS Leads
FROM event_agg e
FULL OUTER JOIN lead_agg l USING (JobFunction)
WHERE COALESCE(e.Users, 0) > 0
   OR COALESCE(e.Engagements, 0) > 0
   OR COALESCE(l.Leads, 0) > 0
ORDER BY Engagements DESC, Leads DESC`;

    // Topics — top 15 for this district, grouped by (topic) across every
    // domain that belongs to the district.
    const sqlTopics = `${districtDomainsCte}
SELECT
  Topic_Name                                       AS Topic,
  MAX(SAFE_CAST(Composite_Score AS INT64))         AS Score,
  FORMAT_DATE('%Y-%m-%d', MAX(DATE(file_date)))    AS Date
FROM ${BOMBORA_TOPICS_TABLE}
WHERE campaign_io = ${sqlStr(BOMBORA_CAMPAIGN_IO)}
  AND Topic_Name IS NOT NULL AND TRIM(Topic_Name) != ''
  AND LOWER(TRIM(Domain)) IN (SELECT email_domain FROM district_domains)
  ${bomboraCampaignFilter}
GROUP BY Topic_Name
ORDER BY Score DESC
LIMIT 15`;

    // Signals sheet — unchanged logic (normalize org, match on org or any
    // domain known to the picked district).
    const sqlSignals = `${districtDomainsCte}
SELECT
  date           AS Date,
  category       AS Category,
  keywords       AS Keywords,
  source         AS Source,
  source_link    AS Link,
  signal_analysis AS Analysis,
  source_text    AS SourceText,
  SAFE_CAST(strength AS INT64) AS Strength
FROM ${SIGNALS_SHEET_TABLE}
WHERE (${normalizeExpr("organization")} = ${normalizeExpr(districtVal)}
       OR LOWER(TRIM(domain)) IN (SELECT email_domain FROM district_domains))
  ${signalsCampaignFilter}
ORDER BY date DESC NULLS LAST, SAFE_CAST(strength AS INT64) DESC
LIMIT 25`;

    // Older sheet versions may be missing `source_text` — retry without
    // that column so the rest of the card still populates.
    const sqlSignalsFallback = sqlSignals.replace(/\s*source_text\s+AS\s+SourceText,\n/, "");

    // Leads Insights drill-in — per-contact rows for THIS district. Mirrors
    // the Leads Insights page query (q174-data) but scoped to the picked
    // district (joined through the same `district_domains` CTE above, so a
    // lead's email domain lands under the district even when firmographic
    // disagrees with the dashboard spelling).
    const domainClause = domain
      ? ` OR LOWER(sl.email_domain) = LOWER(${sqlStr(domain)})`
      : "";
    const sqlLeads = `${districtDomainsCte},
scoped_leads AS (
  SELECT
    la.email,
    LOWER(SPLIT(la.email, '@')[SAFE_OFFSET(1)])  AS email_domain,
    la.last_active_date                           AS last_active_date,
    UPPER(a.campaign_key_2)                       AS campaign,
    'K12.GEN'                                     AS segment,
    LOWER(a.asset_code)                           AS asset
  FROM ${LEAD_ACTIVITY_TABLE} la,
       UNNEST(la.lead_activity) a
  WHERE la.email IS NOT NULL
    AND a.campaign_key_1 LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    ${laCampaignFilter}
),
lead_demog AS (
  SELECT
    la.email,
    (SELECT d.value FROM UNNEST(la.lead_demog) d
       WHERE LOWER(d.key) IN ('first_name','firstname','fname')
         AND d.value IS NOT NULL AND d.value != '' LIMIT 1) AS first_name,
    (SELECT d.value FROM UNNEST(la.lead_demog) d
       WHERE LOWER(d.key) IN ('last_name','lastname','lname')
         AND d.value IS NOT NULL AND d.value != '' LIMIT 1) AS last_name,
    (SELECT d.value FROM UNNEST(la.lead_demog) d
       WHERE LOWER(d.key) IN ('job_title','title')
         AND d.value IS NOT NULL AND d.value != '' LIMIT 1) AS title,
    (SELECT d.value FROM UNNEST(la.lead_demog) d
       WHERE LOWER(d.key) IN ('phone','phone_number','phonenumber','telephone')
         AND d.value IS NOT NULL AND d.value != '' LIMIT 1) AS phone
  FROM ${LEAD_ACTIVITY_TABLE} la
),
firm_by_domain AS (
  SELECT LOWER(SPLIT(domain, '/')[SAFE_OFFSET(0)])  AS email_domain,
         MAX(NULLIF(TRIM(organization), ''))        AS organization,
         MAX(NULLIF(UPPER(TRIM(state)), ''))        AS state
  FROM ${ACCOUNT_FIRMOGRAPHIC_TABLE}
  WHERE domain IS NOT NULL AND domain != ''
  GROUP BY email_domain
)
SELECT
  FORMAT_DATE('%m/%d/%y', MAX(sl.last_active_date))    AS Date,
  INITCAP(ANY_VALUE(ld.first_name))                    AS First,
  INITCAP(ANY_VALUE(ld.last_name))                     AS Last,
  ANY_VALUE(ld.title)                                  AS Title,
  sl.email                                             AS Email,
  COALESCE(firm.state, '')                             AS State,
  ANY_VALUE(ld.phone)                                  AS Phone,
  ANY_VALUE(sl.campaign)                               AS Campaign,
  ANY_VALUE(sl.segment)                                AS Segment,
  ANY_VALUE(sl.asset)                                  AS Asset
FROM scoped_leads sl
LEFT JOIN lead_demog     ld   ON ld.email          = sl.email
LEFT JOIN firm_by_domain firm ON firm.email_domain = sl.email_domain
WHERE sl.email_domain IN (SELECT email_domain FROM district_domains)
  ${domainClause}
GROUP BY sl.email, firm.organization, firm.state
ORDER BY MAX(sl.last_active_date) DESC
LIMIT 500`;

    const [personaResult, topicsResult, signalsResult, leadsResult] = await Promise.all([
      runQuery(sqlPersona).catch(() => ({ cols: [], rows: [] })),
      runQuery(sqlTopics).catch(() => ({ cols: [], rows: [] })),
      runQuery(sqlSignals).catch(() =>
        runQuery(sqlSignalsFallback).catch(() => ({ cols: [], rows: [] })),
      ),
      runQuery(sqlLeads).catch(() => ({ cols: [], rows: [] })),
    ]);

    const persona: PersonaRow[] = personaResult.rows.map((r) => {
      const o = asObj(personaResult.cols, r);
      return {
        JobFunction: String(o["JobFunction"] ?? ""),
        Users:       Number(o["Users"] ?? 0),
        Engagements: Number(o["Engagements"] ?? 0),
        Leads:       Number(o["Leads"] ?? 0),
      };
    });

    const topics: TopicRow[] = topicsResult.rows.map((r) => {
      const o = asObj(topicsResult.cols, r);
      return {
        Topic: String(o["Topic"] ?? ""),
        Score: Number(o["Score"] ?? 0),
        Date:  String(o["Date"] ?? ""),
      };
    });

    const signals: SignalRow[] = signalsResult.rows.map((r) => {
      const o = asObj(signalsResult.cols, r);
      return {
        Date:       String(o["Date"] ?? ""),
        Category:   String(o["Category"] ?? ""),
        Keywords:   String(o["Keywords"] ?? ""),
        Source:     String(o["Source"] ?? ""),
        Link:       String(o["Link"] ?? ""),
        Analysis:   String(o["Analysis"] ?? ""),
        SourceText: String(o["SourceText"] ?? ""),
        Strength:   Number(o["Strength"] ?? 0),
      };
    });

    const leads: LeadRow[] = leadsResult.rows.map((r) => {
      const o = asObj(leadsResult.cols, r);
      return {
        Date:     String(o["Date"] ?? ""),
        First:    String(o["First"] ?? ""),
        Last:     String(o["Last"] ?? ""),
        Title:    String(o["Title"] ?? ""),
        Email:    String(o["Email"] ?? ""),
        State:    String(o["State"] ?? ""),
        Phone:    String(o["Phone"] ?? ""),
        Campaign: String(o["Campaign"] ?? ""),
        Segment:  String(o["Segment"] ?? ""),
        Asset:    String(o["Asset"] ?? ""),
      };
    });

    return NextResponse.json({ persona, signals, topics, leads });
  } catch (err) {
    return NextResponse.json({ persona: [], signals: [], topics: [], leads: [], error: String(err) });
  }
}
