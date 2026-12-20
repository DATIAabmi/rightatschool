import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import {
  EMAIL_EVENT_DATIA_TABLE,
  EMAIL_EVENT_KEY_PATTERN,
  LEAD_ACTIVITY_TABLE,
} from "@/lib/tables";

export const maxDuration = 60;

// ─── Geo Insights State roll-up — ECDI port (2026-12-19) ─────────────────────
// Ported off prod_cbl_rightatschool_2025_scoring onto the shared DATIA ECDI
// model. Matches the three definitions Ecosystem Insights already uses so
// Geo totals reconcile to the funnel:
//
//   Engagements  = COUNT(*) on email_event_datia per state (email opens;
//                  ad clicks have no state column so they're left out —
//                  same shape as the legacy q169 which read a scoring
//                  table where state was only attached to email rows)
//   Engaged Users = COUNT DISTINCT email on email_event_datia per state
//   Leads        = COUNT DISTINCT la.email on ecdi_lead_activity, joined
//                  to a state via the state_by_domain lookup (each domain
//                  → its most common state in the email feed)

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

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

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const campaigns = parseList(searchParams.get("campaign"));
  const states    = parseList(searchParams.get("state"));
  const dateStart = searchParams.get("dateStart") ?? "";
  const dateEnd   = searchParams.get("dateEnd") ?? "";
  const hasDate   = !!(dateStart && dateEnd && DATE_REGEX.test(dateStart) && DATE_REGEX.test(dateEnd));

  const codesUpper = campaigns
    .map(toCampaignCode)
    .filter((c): c is string => c !== null);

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

  const laCampaignClause = codesUpper.length
    ? `AND UPPER(a.campaign_key_2) IN ${sqlInList(codesUpper)}`
    : "";
  const laDateClause = hasDate
    ? `AND la.last_active_date BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";

  const havingState = states.length
    ? `HAVING UPPER(State) IN ${sqlInList(states.map((s) => s.toUpperCase()))}`
    : "";

  const sql = `
WITH events AS (
  SELECT
    UPPER(NULLIF(TRIM(JSON_EXTRACT_SCALAR(additional_data,'$.State')),  '')) AS State,
    LOWER(NULLIF(TRIM(JSON_EXTRACT_SCALAR(additional_data,'$.Domain')), '')) AS Domain,
    LOWER(email) AS email
  FROM ${EMAIL_EVENT_DATIA_TABLE}
  WHERE JSON_EXTRACT_SCALAR(additional_data,'$.campaign_key_1') LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    AND email IS NOT NULL
    ${emailCampaignClause}
    ${emailDateClause}
),
engagements_by_state AS (
  SELECT
    State,
    COUNT(*)               AS Engagements,
    COUNT(DISTINCT email)  AS Engaged_Users
  FROM events
  WHERE State IS NOT NULL
  GROUP BY State
),
state_by_domain AS (
  -- Each domain → its most frequent state in the email feed, so leads
  -- (which only carry an email) can be bucketed back into a state.
  SELECT Domain, State FROM (
    SELECT
      Domain,
      State,
      ROW_NUMBER() OVER (PARTITION BY Domain ORDER BY COUNT(*) DESC) AS rn
    FROM events
    WHERE Domain IS NOT NULL AND State IS NOT NULL
    GROUP BY Domain, State
  )
  WHERE rn = 1
),
re_leads AS (
  SELECT DISTINCT
    la.email,
    LOWER(SPLIT(la.email, '@')[SAFE_OFFSET(1)]) AS Domain
  FROM ${LEAD_ACTIVITY_TABLE} la,
       UNNEST(la.lead_activity) a
  WHERE la.email IS NOT NULL
    AND a.campaign_key_1 LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
    ${laCampaignClause}
    ${laDateClause}
),
leads_by_state AS (
  SELECT sbd.State, COUNT(DISTINCT rl.email) AS leads
  FROM re_leads rl
  JOIN state_by_domain sbd ON sbd.Domain = rl.Domain
  WHERE sbd.State IS NOT NULL AND sbd.State != ''
  GROUP BY sbd.State
)
SELECT
  COALESCE(e.State, l.State)                 AS State,
  COALESCE(e.Engagements, 0)                 AS Engagements,
  COALESCE(e.Engaged_Users, 0)               AS Engaged_Users,
  COALESCE(l.leads, 0)                       AS leads
FROM engagements_by_state e
FULL OUTER JOIN leads_by_state l USING (State)
WHERE COALESCE(e.State, l.State) IS NOT NULL
${havingState}
ORDER BY Engagements DESC, leads DESC`;

  try {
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
      return NextResponse.json(
        { cols: [], rows: [], error: `Metabase ${res.status}: ${body.slice(0, 800)}` },
        { status: 500 },
      );
    }

    const data = await res.json();
    if (data.error) return NextResponse.json({ cols: [], rows: [], error: data.error });

    const DISPLAY_NAMES: Record<string, string> = {
      Engagements:   "Engagements",
      Engaged_Users: "Engaged Users",
      leads:         "Leads",
    };
    const cols = (data.data?.cols ?? []).map((c: { display_name: string; base_type: string }) => ({
      display_name: DISPLAY_NAMES[c.display_name] ?? c.display_name,
      base_type: c.base_type,
    }));
    const rows: unknown[][] = data.data?.rows ?? [];
    return cachedJson({ cols, rows });
  } catch (err) {
    return NextResponse.json({ cols: [], rows: [], error: String(err) });
  }
}
