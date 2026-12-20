import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import {
  ACCOUNT_FIRMOGRAPHIC_TABLE,
  SIGNALS_SHEET_TABLE,
} from "@/lib/tables";

export const maxDuration = 60;

// ─── School Board Minutes — Account Intelligence port (2026-12-19) ───────────
// Rewritten off UNNEST(engagement)/SBM_Date on the legacy scoring table onto
// the Account Intelligence sources already used by Intent Report:
//
//   • raw_google_sheet.raw_ebcg_right_at_schools_2025 (SIGNALS_SHEET_TABLE)
//     — the AI Signals sheet, which is the ONE source of truth for school
//     board minutes. Rows tagged `source = 'Minutes'` are the SBM entries.
//   • ecdi_account_firmographic_flatten — canonical State/Domain fallback
//     when the sheet row doesn't carry its own domain/state.
//
// Row shape unchanged so app/school-board-minutes/page.tsx keeps working:
//   District | Campaign | District Domain | State | SBM Date | Keyword |
//   SBM Context | SBM Link

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

const STATIC_COLS = [
  { display_name: "District",        base_type: "type/Text"     },
  { display_name: "Campaign",        base_type: "type/Text"     },
  { display_name: "District Domain", base_type: "type/Text"     },
  { display_name: "State",           base_type: "type/Text"     },
  { display_name: "SBM Date",        base_type: "type/DateTime" },
  { display_name: "Keyword",         base_type: "type/Text"     },
  { display_name: "SBM Context",     base_type: "type/Text"     },
  { display_name: "SBM Link",        base_type: "type/Text"     },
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
let memCache: { rows: unknown[][] } | null = null;
let memCacheAt = 0;
let inflightPromise: Promise<{ rows: unknown[][] }> | null = null;

// Full dataset (no filters) — cached 30 min and filtered in JS per request
// so repeat filter combinations are near-instant. Fetching everything up
// front keeps the query simple and matches the legacy behaviour (same
// strategy that endpoint used).
async function fetchFullDataset(): Promise<{ rows: unknown[][] }> {
  const sql = `
WITH firm AS (
  SELECT
    LOWER(SPLIT(domain, '/')[SAFE_OFFSET(0)]) AS email_domain,
    MAX(NULLIF(TRIM(organization), '')) AS organization,
    MAX(NULLIF(UPPER(TRIM(state)), '')) AS state
  FROM ${ACCOUNT_FIRMOGRAPHIC_TABLE}
  WHERE domain IS NOT NULL AND domain != ''
  GROUP BY email_domain
)
SELECT
  -- District prefers the signal sheet's organization when present, else
  -- falls back to firmographic by the row's domain so SBMs still show a
  -- district name when the sheet row left org blank.
  COALESCE(
    NULLIF(TRIM(s.organization), ''),
    firm.organization,
    LOWER(TRIM(s.domain))
  )                                              AS District,
  UPPER(NULLIF(TRIM(s.campaign), ''))            AS Campaign,
  LOWER(TRIM(s.domain))                          AS District_Domain,
  COALESCE(
    NULLIF(UPPER(TRIM(s.state)), ''),
    firm.state,
    ''
  )                                              AS State,
  FORMAT_DATE('%Y-%m-%d',
    SAFE.PARSE_DATE('%Y-%m-%d', SUBSTR(CAST(s.date AS STRING), 1, 10))
  )                                              AS SBM_Date,
  s.keywords                                     AS Keyword,
  -- SBM Context prefers source_text (verbatim excerpt from the minutes),
  -- falls back to signal_analysis (the AI-generated summary) when the
  -- sheet row has no raw quote.
  COALESCE(NULLIF(s.source_text, ''), s.signal_analysis) AS SBM_Context,
  s.source_link                                  AS SBM_Link
FROM ${SIGNALS_SHEET_TABLE} s
LEFT JOIN firm ON firm.email_domain = LOWER(TRIM(s.domain))
WHERE UPPER(TRIM(s.source)) = 'MINUTES'
  AND s.source_link IS NOT NULL
  AND TRIM(s.source_link) != ''
  AND s.date IS NOT NULL
ORDER BY District, SBM_Date DESC`;

  // Older sheet versions may not carry `source_text` — retry without it
  // and use signal_analysis directly for SBM Context.
  const sqlFallback = sql.replace(
    /COALESCE\(NULLIF\(s\.source_text, ''\), s\.signal_analysis\) AS SBM_Context/,
    "s.signal_analysis AS SBM_Context",
  );

  async function run(sqlText: string) {
    const res = await fetch(`${METABASE_URL}/api/dataset`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
      body: JSON.stringify({ database: DB_ID, type: "native", native: { query: sqlText } }),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`Metabase ${res.status}`);
    const data = await res.json();
    if (data.error) throw new Error(`Query error: ${data.error}`);
    return (data.data?.rows ?? []) as unknown[][];
  }

  const rows = await run(sql).catch(() => run(sqlFallback).catch(() => []));
  return { rows };
}

async function getDataset(): Promise<{ rows: unknown[][] }> {
  if (memCache && Date.now() - memCacheAt < CACHE_TTL_MS) return memCache;
  if (!inflightPromise) {
    inflightPromise = fetchFullDataset().then((result) => {
      memCache = result;
      memCacheAt = Date.now();
      inflightPromise = null;
      return result;
    }).catch((err) => {
      inflightPromise = null;
      throw err;
    });
  }
  return inflightPromise;
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = req.nextUrl;
    const campaigns = parseList(searchParams.get("campaign"));
    const districts = parseList(searchParams.get("district"));
    const dateStart = searchParams.get("dateStart") ?? "";
    const dateEnd   = searchParams.get("dateEnd")   ?? "";

    const { rows: allRows } = await getDataset();

    const campaignCodes = campaigns
      .map(toCampaignCode)
      .filter((c): c is string => c !== null);
    const campaignSet = new Set(campaignCodes);
    const districtSet = new Set(districts.map((d) => d.toLowerCase()));

    // col indices: 0=District 1=Campaign 2=District_Domain 3=State 4=SBM_Date 5=Keyword 6=SBM_Context 7=SBM_Link
    const rows = allRows.filter((row) => {
      if (campaignSet.size > 0) {
        const camp = String(row[1] ?? "").toUpperCase();
        if (!campaignSet.has(camp)) return false;
      }
      if (districtSet.size > 0) {
        const dist = String(row[0] ?? "").toLowerCase();
        if (!districtSet.has(dist)) return false;
      }
      if (dateStart || dateEnd) {
        const raw = String(row[4] ?? "").slice(0, 10);
        if (dateStart && raw < dateStart) return false;
        if (dateEnd   && raw > dateEnd)   return false;
      }
      return true;
    });

    return cachedJson({ cols: STATIC_COLS, rows });
  } catch {
    return NextResponse.json({ cols: STATIC_COLS, rows: [] });
  }
}
