import { NextRequest, NextResponse } from "next/server";
import { normalizeJobTitle } from "@/lib/jobFunctionCategories";
import { resolveAssetCodes } from "@/lib/assetFilter";
import {
  ACCOUNT_FIRMOGRAPHIC_TABLE,
  EMAIL_EVENT_KEY_PATTERN,
  LEAD_ACTIVITY_TABLE,
} from "@/lib/tables";

export const maxDuration = 60;

// ─── Leads Insights — per-contact shape (2026-12-21, Brivo parity) ───────────
// One row per unique lead email with first/last/title/phone from lead_demog,
// Organization/Domain/State from firmographic (fallback to email domain),
// Campaign (C1..C9) + Asset (asset01/…) from lead_activity, and a hard-coded
// 'K12.GEN' Segment since every row in this scope is Right At School K12.
//
// Columns returned (index order, matches the leads-insights page layout):
//   0=Organization 1=Domain 2=State 3=Campaign 4=Date 5=First 6=Last
//   7=Title        8=Email Address 9=Phone    10=Segment 11=Asset

const METABASE_URL = (process.env.NEXT_PUBLIC_METABASE_URL ?? "").replace(/\/+$/, "");
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const COLS = [
  { display_name: "Organization",  base_type: "type/Text" },
  { display_name: "Domain",        base_type: "type/Text" },
  { display_name: "State",         base_type: "type/Text" },
  { display_name: "Campaign",      base_type: "type/Text" },
  { display_name: "Date",          base_type: "type/Text" },
  { display_name: "First",         base_type: "type/Text" },
  { display_name: "Last",          base_type: "type/Text" },
  { display_name: "Title",         base_type: "type/Text" },
  { display_name: "Email Address", base_type: "type/Text" },
  { display_name: "Phone",         base_type: "type/Text" },
  { display_name: "Segment",       base_type: "type/Text" },
  { display_name: "Asset",         base_type: "type/Text" },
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

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = req.nextUrl;
    const campaigns    = parseList(searchParams.get("campaign"));
    const districts    = parseList(searchParams.get("district"));
    const states       = parseList(searchParams.get("state"));
    const jobFunctions = searchParams.getAll("jobFunction").map((s) => s.trim()).filter(Boolean);
    const contentNames = searchParams.getAll("contentName").map((s) => s.trim()).filter(Boolean);
    const dateStart    = searchParams.get("dateStart") ?? "";
    const dateEnd      = searchParams.get("dateEnd")   ?? "";

    const hasDate = !!(dateStart && dateEnd && DATE_REGEX.test(dateStart) && DATE_REGEX.test(dateEnd));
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

    // Date filter targets the per-activity downloaded_date (nested inside
    // lead_activity[]), not the top-level la.last_active_date. The Date
    // column on the Leads Insights table is the asset download date — the
    // moment the lead actually filled out the form — which is more
    // meaningful than "last touch" for sales/BD follow-up.
    const dateClause = hasDate
      ? `AND a.downloaded_date BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
      : "";
    const campaignClause = codesUpper.length
      ? `AND UPPER(a.campaign_key_2) IN ${sqlInList(codesUpper)}`
      : "";

    const outerFilter: string[] = [];
    if (districts.length) outerFilter.push(`COALESCE(firm.organization, sl.email_domain) IN ${sqlInList(districts)}`);
    if (states.length)    outerFilter.push(`COALESCE(firm.state, '') IN ${sqlInList(states.map((s) => s.toUpperCase()))}`);
    const outerFilterSql = outerFilter.length ? `WHERE ${outerFilter.join(" AND ")}` : "";

    const sql = `
WITH scoped_leads AS (
  SELECT
    la.email,
    LOWER(SPLIT(la.email, '@')[SAFE_OFFSET(1)])  AS email_domain,
    a.downloaded_date                             AS downloaded_date,
    UPPER(a.campaign_key_2)                       AS campaign,
    'K12.GEN'                                     AS segment,
    LOWER(a.asset_code)                           AS asset
  FROM ${LEAD_ACTIVITY_TABLE} la,
       UNNEST(la.lead_activity) a
  WHERE la.email IS NOT NULL
    AND a.campaign_key_1 LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    ${dateClause}
    ${campaignClause}
    ${contentClause}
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
  COALESCE(firm.organization, sl.email_domain)         AS Organization,
  sl.email_domain                                      AS Domain,
  COALESCE(firm.state, '')                             AS State,
  ANY_VALUE(sl.campaign)                               AS Campaign,
  FORMAT_DATE('%m/%d/%y', MAX(sl.downloaded_date))     AS Date,
  INITCAP(ANY_VALUE(ld.first_name))                    AS First,
  INITCAP(ANY_VALUE(ld.last_name))                     AS Last,
  ANY_VALUE(ld.title)                                  AS Title,
  sl.email                                             AS \`Email Address\`,
  ANY_VALUE(ld.phone)                                  AS Phone,
  ANY_VALUE(sl.segment)                                AS Segment,
  ANY_VALUE(sl.asset)                                  AS Asset
FROM scoped_leads sl
LEFT JOIN lead_demog     ld   ON ld.email          = sl.email
LEFT JOIN firm_by_domain firm ON firm.email_domain = sl.email_domain
${outerFilterSql}
GROUP BY sl.email, sl.email_domain, firm.organization, firm.state
ORDER BY Organization ASC, Date DESC`;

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
      return NextResponse.json({ cols: COLS, rows: [], error: `Metabase ${res.status}: ${body.slice(0, 500)}` });
    }

    const data = await res.json();
    if (data.error) return NextResponse.json({ cols: COLS, rows: [], error: data.error });

    const allRows: unknown[][] = data.data?.rows ?? [];

    // Job Function filter uses normalized categories — applied locally after
    // fetching so the raw job_title normalization matches the dropdown.
    // Title is col index 7.
    const rows = jobFunctions.length
      ? allRows.filter((row) => jobFunctions.includes(normalizeJobTitle(String(row[7] ?? ""))))
      : allRows;

    return NextResponse.json({ cols: COLS, rows }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ cols: COLS, rows: [], error: String(err) });
  }
}
