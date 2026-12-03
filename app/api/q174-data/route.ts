import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import { normalizeJobTitle } from "@/lib/jobFunctionCategories";

export const maxDuration = 60;

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;
const TABLE = "`prj-datia-prod-e530.df_gcp_campaign_cbl_prod.prod_cbl_rightatschool_2025_scoring`";

// Leads Insights table. Grouped per-LEAD so each individual lead is its own
// row — previously grouped by (district, domain, state, job_title), which
// silently merged multiple leads sharing the same role at the same district
// and caused the table count (426) to disagree with the KPI tile (434).
// Terry 2026-12-03: "we would like to keep these as individual records".

function sqlStr(v: string): string {
  return `'${v.replace(/[‘’‛]/g, "'").replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function parseList(v: string | null): string[] {
  return (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

async function fetchData(
  campaigns: string[],
  districts: string[],
  states: string[],
  contentNames: string[],
  dateStart: string,
  dateEnd: string,
): Promise<{ cols: { display_name: string; base_type: string }[]; rows: unknown[][] }> {
  const where: string[] = [
    "sc.leads IS NOT NULL",
    "sc.leads != ''",
    "sc.topic_district IS NOT NULL",
    "sc.topic_district != ''",
    "sc.state IS NOT NULL",
    "sc.state != ''",
    "sc.job_title IS NOT NULL",
    "sc.job_title != ''",
  ];
  if (campaigns.length) where.push(`sc.Abmi_Campaign IN (${campaigns.map(sqlStr).join(", ")})`);
  if (districts.length) where.push(`sc.topic_district IN (${districts.map(sqlStr).join(", ")})`);
  if (states.length)    where.push(`sc.state IN (${states.map(sqlStr).join(", ")})`);
  if (dateStart && dateEnd && DATE_REGEX.test(dateStart) && DATE_REGEX.test(dateEnd)) {
    where.push(`DATE(sc.date_max_for_intent_scoring) BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`);
  }

  // Content Name filter unnests engagement — only count leads who downloaded
  // one of the selected assets.
  const contentClause = contentNames.length
    ? `AND EXISTS (
         SELECT 1 FROM UNNEST(sc.engagement) AS item
         WHERE item.asset_name IN (${contentNames.map(sqlStr).join(", ")})
       )`
    : "";

  // Total Downloads per lead = COUNT of scoring rows (each (lead × asset
  // download) is one scoring row). For the content-name filter, count only
  // rows whose engagement array contains at least one of the selected assets
  // — matches the "leads who downloaded one of these contents" semantic of
  // the outer EXISTS clause.
  void contentNames;

  const sql = `
WITH sbm_by_district AS (
  SELECT topic_district,
         IF(MAX(CASE WHEN SBM_Y_N = 'Y' THEN 1 ELSE 0 END) = 1, 'Y', 'N') AS SBM
  FROM ${TABLE}
  WHERE topic_district IS NOT NULL AND topic_district != ''
    ${campaigns.length ? `AND Abmi_Campaign IN (${campaigns.map(sqlStr).join(",")})` : ""}
  GROUP BY topic_district
)
SELECT
  sc.topic_district                                                     AS District,
  sc.email_domain                                                       AS Domain,
  -- Campaign column echoes the short code "C1".."C7" extracted from the
  -- full "C7: July 2026 - December 2026" label.
  REGEXP_EXTRACT(sc.Abmi_Campaign, r'^(C\\d+)')                          AS Campaign,
  sc.state                                                              AS State,
  sc.job_title                                                          AS Job_Function,
  -- Each scoring row = one (lead × download event). Count rows per lead.
  COUNT(sc.downloads)                                                   AS Total_Downloads,
  COALESCE(sbm.SBM, 'N')                                                AS Intel
FROM ${TABLE} sc
LEFT JOIN sbm_by_district sbm ON sbm.topic_district = sc.topic_district
WHERE ${where.join("\n  AND ")}
  ${contentClause}
-- GROUP BY sc.leads makes every individual lead its own row (previously
-- grouped by the job title tuple, which merged multi-person roles).
GROUP BY District, Domain, Campaign, State, Job_Function, sc.leads, Intel`;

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

  const DISPLAY_NAMES: Record<string, string> = {
    Job_Function:    "Job Function",
    Total_Downloads: "Total Downloads",
    State:           "State",
  };
  const cols = (data.data?.cols ?? []).map(
    (c: { name: string; display_name: string; base_type: string }) => ({
      display_name: DISPLAY_NAMES[c.name] ?? c.display_name,
      base_type: c.base_type,
    }),
  );
  const rows: unknown[][] = data.data?.rows ?? [];
  return { cols, rows };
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
    return NextResponse.json({ cols: [], rows: [] });
  }
}
