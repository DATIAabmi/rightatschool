import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import { fmtDate } from "@/lib/fmtDate";
import {
  BOMBORA_TOPICS_TABLE,
  BOMBORA_CAMPAIGN_IO,
  LIVELENS_EVENTS_TABLE,
} from "@/lib/tables";

export const maxDuration = 60;

// ─── Topic Insights — ECDI port (GCS + LiveLens only) ───────────────────────
// 2026-12-19 rev 4: Terry's hard rule — every column returned has to come
// from one of these two tables and nothing else:
//
//   A) stg_bombora.stg_bombora_topics_gcs       — bulk Bombora GCS dump
//   B) stg_ecdi_livelens.ecdi_livelens_events   — per-event LiveLens stream
//
// No firmographic join. District name comes from Bombora Company_Name, with
// LiveLens `advertiser` (per-domain ANY_VALUE grouped by email domain) as a
// fallback for the canonical district label — same pattern the Stepping
// Stones q181 uses.
//
// Other invariants (Terry's authoritative Metabase SQL, Rachel 2026-11-25):
//   • Topic whitelist: 15 K-12 / childcare topics
//   • Composite_Score >= 36 floor (drop Low noise)
//   • Row shape unchanged — matches the legacy q181 contract page.tsx reads:
//       0=District 1=Domain 2=Campaign 3=State 4=Topic 5=Topic Score 6=Date

const METABASE_URL = (process.env.NEXT_PUBLIC_METABASE_URL ?? "").replace(/\/+$/, "");
const API_KEY      = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID        = 34;
const CACHE_TTL_MS = 30 * 60 * 1000;

const DATE_COL_INDEX = 6;
const DATE_REGEX     = /^\d{4}-\d{2}-\d{2}$/;

const TOPIC_WHITELIST = [
  "KinderCare Learning Centers, LLC",
  "Third-Party Vendors",
  "Contract Renewal",
  "Family Engagement",
  "Request For Proposal (RFP)",
  "Head Start",
  "Bright Horizons Family Solutions Inc. (BFAM)",
  "Absenteeism",
  "Child Care",
  "Child Care Subsidy Programs",
  "Chronic Absenteeism",
  "Student Support Services",
  "After-School Care Programs",
  "Summer Slide",
  "Early Childhood Education",
];

function parseList(v: string | null): string[] {
  return (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}
function sqlStr(v: string): string {
  return `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}
function toCampaignCode(label: string): string | null {
  const m = label.match(/^(C\d+)/i);
  return m ? m[1].toUpperCase() : null;
}

type Dataset = { cols: { display_name: string; base_type: string }[]; rows: unknown[][]; error?: string };
const memCache = new Map<string, { data: Dataset; ts: number }>();
const inflight = new Map<string, Promise<Dataset>>();

const COLS = [
  { display_name: "District",    base_type: "type/Text"    },
  { display_name: "Domain",      base_type: "type/Text"    },
  { display_name: "Campaign",    base_type: "type/Text"    },
  { display_name: "State",       base_type: "type/Text"    },
  { display_name: "Topic",       base_type: "type/Text"    },
  { display_name: "Topic Score", base_type: "type/Integer" },
  { display_name: "Date",        base_type: "type/Text"    },
];

async function fetchDataset(
  campaignCodes: string[],
  states: string[],
  topics: string[],
  dateStart: string,
  dateEnd: string,
): Promise<Dataset> {
  const whitelistSql = TOPIC_WHITELIST.map(sqlStr).join(",\n      ");
  const stateOuterClause = states.length
    ? `AND UPPER(COALESCE(f.state, '')) IN (${states.map((s) => sqlStr(s.toUpperCase())).join(",")})`
    : "";
  const topicDropdownClause = topics.length
    ? `AND f.topic IN (${topics.map(sqlStr).join(",")})`
    : "";

  // ─── GCS source clauses ────────────────────────────────────────────────
  const gcsCampaignClause = campaignCodes.length
    ? `AND UPPER(campaign_key_2) IN (${campaignCodes.map((c) => sqlStr(c.toUpperCase())).join(",")})`
    : "";
  const gcsDateClause = dateStart && dateEnd && DATE_REGEX.test(dateStart) && DATE_REGEX.test(dateEnd)
    ? `AND DATE(file_date) BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";

  // ─── LiveLens source clauses (JSON-extracted) ──────────────────────────
  const livelensCampaignClause = campaignCodes.length
    ? `AND UPPER(COALESCE(JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_2'),
                          JSON_EXTRACT_SCALAR(additional_data, '$.Campaign'), ''))
         IN (${campaignCodes.map((c) => sqlStr(c.toUpperCase())).join(",")})`
    : "";
  const livelensDateClause = dateStart && dateEnd && DATE_REGEX.test(dateStart) && DATE_REGEX.test(dateEnd)
    ? `AND DATE(event_date) BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";

  const sql = `
WITH gcs_files AS (
  -- Historical Bombora bulk dump. One row per (Domain, campaign_key_2, Topic).
  SELECT
    LOWER(TRIM(Domain))                                 AS domain,
    UPPER(TRIM(campaign_key_2))                         AS campaign_code,
    ANY_VALUE(NULLIF(INITCAP(TRIM(Company_Name)), ''))  AS bombora_name,
    ANY_VALUE(NULLIF(UPPER(TRIM(HQ_State)), ''))        AS state,
    Topic_Name                                          AS topic,
    MAX(SAFE_CAST(Composite_Score AS INT64))            AS topic_score,
    MAX(DATE(file_date))                                AS peak_date
  FROM ${BOMBORA_TOPICS_TABLE}
  WHERE campaign_io = ${sqlStr(BOMBORA_CAMPAIGN_IO)}
    AND Company_Name IS NOT NULL AND TRIM(Company_Name) != ''
    AND Domain       IS NOT NULL AND TRIM(Domain)       != ''
    AND Topic_Name IN (
      ${whitelistSql}
    )
    AND SAFE_CAST(Composite_Score AS INT64) >= 36
    ${gcsCampaignClause}
    ${gcsDateClause}
  GROUP BY Domain, campaign_key_2, Topic_Name
),
livelens_files AS (
  -- Per-event LiveLens stream. Topic / Score / Domain / State / Company
  -- live in additional_data JSON. Scoped to RAS via campaign_key_1.
  SELECT
    LOWER(TRIM(JSON_EXTRACT_SCALAR(additional_data, '$.Domain'))) AS domain,
    UPPER(TRIM(COALESCE(
      JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_2'),
      JSON_EXTRACT_SCALAR(additional_data, '$.Campaign'),
      ''
    )))                                                           AS campaign_code,
    ANY_VALUE(NULLIF(INITCAP(TRIM(COALESCE(
      JSON_EXTRACT_SCALAR(additional_data, '$.Company_Name'),
      JSON_EXTRACT_SCALAR(additional_data, '$.Company'),
      JSON_EXTRACT_SCALAR(additional_data, '$.Organization')
    ))), ''))                                                     AS bombora_name,
    ANY_VALUE(NULLIF(UPPER(TRIM(COALESCE(
      JSON_EXTRACT_SCALAR(additional_data, '$.HQ_State'),
      JSON_EXTRACT_SCALAR(additional_data, '$.State')
    ))), ''))                                                     AS state,
    COALESCE(
      NULLIF(TRIM(JSON_EXTRACT_SCALAR(additional_data, '$.Topic_Name')), ''),
      NULLIF(TRIM(JSON_EXTRACT_SCALAR(additional_data, '$.Topic')), '')
    )                                                             AS topic,
    MAX(SAFE_CAST(COALESCE(
      JSON_EXTRACT_SCALAR(additional_data, '$.Composite_Score'),
      JSON_EXTRACT_SCALAR(additional_data, '$.Topic_Score'),
      JSON_EXTRACT_SCALAR(additional_data, '$.Score')
    ) AS INT64))                                                  AS topic_score,
    MAX(DATE(event_date))                                         AS peak_date
  FROM ${LIVELENS_EVENTS_TABLE}
  WHERE (
      JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1') LIKE '%11564.K12.GEN%'
      OR LOWER(TO_JSON_STRING(additional_data)) LIKE '%11564.k12.gen%'
    )
    AND JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1') NOT LIKE 'gs://%'
    AND JSON_EXTRACT_SCALAR(additional_data, '$.Domain') IS NOT NULL
    AND TRIM(JSON_EXTRACT_SCALAR(additional_data, '$.Domain')) != ''
    AND COALESCE(
          JSON_EXTRACT_SCALAR(additional_data, '$.Topic_Name'),
          JSON_EXTRACT_SCALAR(additional_data, '$.Topic')
        ) IN (
      ${whitelistSql}
    )
    AND SAFE_CAST(COALESCE(
          JSON_EXTRACT_SCALAR(additional_data, '$.Composite_Score'),
          JSON_EXTRACT_SCALAR(additional_data, '$.Topic_Score'),
          JSON_EXTRACT_SCALAR(additional_data, '$.Score')
        ) AS INT64) >= 36
    ${livelensCampaignClause}
    ${livelensDateClause}
  GROUP BY 1, 2, topic
),
-- District-name lookup (per Stepping Stones pattern, Rachel 2026-12-18):
-- derive the canonical district label per domain from LiveLens top-level
-- advertiser column, joined on the domain parsed off the email column.
-- Scoped to RAS so we do not pull mappings from other campaigns.
livelens_districts AS (
  SELECT
    REGEXP_EXTRACT(LOWER(email), '@(.+)$') AS domain,
    ANY_VALUE(advertiser)                  AS district_name
  FROM ${LIVELENS_EVENTS_TABLE}
  WHERE email IS NOT NULL
    AND advertiser IS NOT NULL AND TRIM(advertiser) != ''
    AND (
      JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1') LIKE '%11564.K12.GEN%'
      OR LOWER(TO_JSON_STRING(additional_data)) LIKE '%11564.k12.gen%'
    )
  GROUP BY domain
),
combined AS (
  SELECT * FROM gcs_files
  UNION ALL
  SELECT * FROM livelens_files
),
-- Collapse any (domain, campaign, topic) seen in both sources — keep the
-- higher score and the later date across the two.
files AS (
  SELECT
    domain,
    campaign_code,
    ANY_VALUE(bombora_name) AS bombora_name,
    ANY_VALUE(state)        AS state,
    topic,
    MAX(topic_score)        AS topic_score,
    MAX(peak_date)          AS peak_date
  FROM combined
  WHERE topic IS NOT NULL AND TRIM(topic) != ''
    AND campaign_code IS NOT NULL AND campaign_code != ''
  GROUP BY domain, campaign_code, topic
)
SELECT
  COALESCE(ld.district_name, f.bombora_name) AS District,
  f.domain                                   AS Domain,
  f.campaign_code                            AS Campaign,
  COALESCE(f.state, '')                      AS State,
  f.topic                                    AS Topic,
  f.topic_score                              AS Topic_Score,
  CAST(f.peak_date AS STRING)                AS Date
FROM files f
LEFT JOIN livelens_districts ld ON ld.domain = f.domain
WHERE COALESCE(ld.district_name, f.bombora_name) IS NOT NULL
  AND TRIM(COALESCE(ld.district_name, f.bombora_name)) != ''
  ${topicDropdownClause}
  ${stateOuterClause}
ORDER BY f.topic_score DESC, District ASC, f.topic ASC`;

  const controller = new AbortController();
  const timeout    = setTimeout(() => controller.abort(), 55000);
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
    return { cols: COLS, rows: [], error: `Metabase ${res.status}: ${body.slice(0, 500)}` };
  }
  const data = await res.json();
  if (data.error) {
    return { cols: COLS, rows: [], error: `Query: ${String(data.error).slice(0, 400)}` };
  }

  const rawRows: unknown[][] = data.data?.rows ?? [];
  const rows = rawRows.map((row) =>
    row.map((val, j) => (j === DATE_COL_INDEX ? fmtDate(val) : val))
  );
  return { cols: COLS, rows };
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const campaigns = parseList(searchParams.get("campaign"));
  const districts = parseList(searchParams.get("district"));
  const states    = parseList(searchParams.get("state"));
  const topics    = parseList(searchParams.get("topic"));
  const dateStart = searchParams.get("dateStart") ?? "";
  const dateEnd   = searchParams.get("dateEnd")   ?? "";

  const campaignCodes = campaigns
    .map(toCampaignCode)
    .filter((c): c is string => c !== null);

  const key = JSON.stringify({ campaignCodes, states, topics, dateStart, dateEnd });
  const cached = memCache.get(key);
  if (!cached || Date.now() - cached.ts >= CACHE_TTL_MS) {
    if (!inflight.has(key)) {
      const p = fetchDataset(campaignCodes, states, topics, dateStart, dateEnd)
        .then((d) => { memCache.set(key, { data: d, ts: Date.now() }); inflight.delete(key); return d; })
        .catch((e) => { inflight.delete(key); throw e; });
      inflight.set(key, p);
    }
  }

  try {
    const dataset = cached && Date.now() - cached.ts < CACHE_TTL_MS
      ? cached.data
      : await inflight.get(key)!;

    // District filter is applied client-side (page.tsx).
    void districts;

    return cachedJson(dataset);
  } catch (err) {
    return NextResponse.json({ cols: COLS, rows: [], error: String(err) });
  }
}
