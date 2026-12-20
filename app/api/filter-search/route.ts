import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import { JOB_FUNCTION_CATEGORIES, normalizeJobTitle } from "@/lib/jobFunctionCategories";
import { CLIENT_CAMPAIGN_NAME_PATTERN } from "@/lib/tables";

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;
const TABLE = "`prj-datia-prod-e530.df_gcp_campaign_cbl_prod.prod_cbl_rightatschool_2025_scoring`";

const FIELD_MAP: Record<string, string> = {
  district: "topic_district",
  domain: "email_domain",
  state: "state",
  job_function: "job_title",
};

const UNNEST_FIELD_MAP: Record<string, { unnest: string; col: string }> = {
  content_name: { unnest: "sc.engagement", col: "eng.asset_name" },
};

// Fields that live on a non-scoring table. asset_code is the clean short
// code ("asset01", "asset02", …) in the ad-performance table, parallel
// to the longer asset_name title.
const ALT_TABLE_FIELDS: Record<string, { table: string; col: string }> = {
  asset_code: {
    table: "`prj-datia-prod-e530.df_gcp_campaign_cbl_prod.prod_cbl_rightatschool_2025_ad_performance`",
    col: "asset_code",
  },
};

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const field = searchParams.get("field") ?? "";
  const q = (searchParams.get("q") ?? "").trim();

  // Identifier dropdown — single value that echoes the canonical RAS
  // identifier used to scope `ecdi_dashboard_campaign` ("rightatschool2025").
  // Mirrors the Stepping Stones "Segment" filter shape; a future multi-IO
  // scenario just drops in a second entry without a UI change. BOMBORA_CAMPAIGN_IO
  // ("11564.K12.GEN") is a separate key used only to scope Bombora signals
  // + the email_event_datia / lead_activity tables, and isn't what users
  // recognize this account by.
  if (field === "identifier") {
    const values = [CLIENT_CAMPAIGN_NAME_PATTERN.replace(/%/g, "")];
    const filtered = q
      ? values.filter((v) => v.toLowerCase().includes(q.toLowerCase()))
      : values;
    return cachedJson({ values: filtered });
  }

  // Job function uses normalized categories derived from raw job_title values.
  if (field === "job_function") {
    const allLabels = JOB_FUNCTION_CATEGORIES.map((c) => c.label);
    const values = q
      ? allLabels.filter((l) => l.toLowerCase().includes(q.toLowerCase()))
      : allLabels;
    return cachedJson({ values });
  }

  // Alternate-table queries — e.g. asset_code on ad_performance.
  if (field in ALT_TABLE_FIELDS) {
    const { table, col } = ALT_TABLE_FIELDS[field];
    const safeQ = q.replace(/"/g, "");
    const where = safeQ
      ? `WHERE ${col} IS NOT NULL AND ${col} != '' AND LOWER(${col}) LIKE LOWER("%${safeQ}%")`
      : `WHERE ${col} IS NOT NULL AND ${col} != ''`;
    const sql = `SELECT DISTINCT ${col} FROM ${table} ${where} ORDER BY ${col} LIMIT 200`;
    const res = await fetch(`${METABASE_URL}/api/dataset`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
      body: JSON.stringify({ database: DB_ID, type: "native", native: { query: sql }, middleware: { "js-int-to-string?": true } }),
    });
    const data = await res.json();
    if (data?.error) return NextResponse.json({ values: [], error: String(data.error).slice(0, 300) });
    const values: string[] = (data?.data?.rows ?? []).map((r: string[]) => r[0]).filter(Boolean);
    return cachedJson({ values });
  }

  // Content name queries from UNNEST(sc.engagement)
  if (field in UNNEST_FIELD_MAP) {
    const { unnest, col: unnestCol } = UNNEST_FIELD_MAP[field];
    const safeQ = q.replace(/"/g, "");
    const whereClause = safeQ
      ? `WHERE ${unnestCol} IS NOT NULL AND ${unnestCol} != 'null' AND LOWER(${unnestCol}) LIKE LOWER("%${safeQ}%")`
      : `WHERE ${unnestCol} IS NOT NULL AND ${unnestCol} != 'null'`;
    const sql = `SELECT DISTINCT ${unnestCol} FROM ${TABLE} sc, UNNEST(${unnest}) AS eng ${whereClause} ORDER BY ${unnestCol} LIMIT 200`;
    const res = await fetch(`${METABASE_URL}/api/dataset`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
      body: JSON.stringify({ database: DB_ID, type: "native", native: { query: sql }, middleware: { "js-int-to-string?": true } }),
    });
    const data = await res.json();
    const values: string[] = (data?.data?.rows ?? []).map((r: string[]) => r[0]).filter(Boolean);
    return cachedJson({ values });
  }

  const col = FIELD_MAP[field];
  if (!col) return NextResponse.json({ values: [] });

  // Optional state constraint for district lookups
  const stateParam = searchParams.get("state") ?? "";
  const stateValues = stateParam ? stateParam.split(",").map((s) => s.trim().replace(/"/g, "")).filter(Boolean) : [];
  const stateClause = stateValues.length
    ? `AND state IN (${stateValues.map((s) => `"${s}"`).join(",")})`
    : "";

  // A real search term gets a much higher cap so "select all shown" in the
  // UI doesn't silently miss matches past the limit — an empty query (just
  // browsing on open) stays capped low since that list is only a preview.
  const limit = q ? 1000 : 50;
  const safeQ = q.replace(/"/g, "");
  const sql = safeQ
    ? `SELECT DISTINCT ${col} FROM ${TABLE} WHERE LOWER(${col}) LIKE LOWER("%${safeQ}%") AND ${col} IS NOT NULL AND ${col} != "" ${stateClause} ORDER BY ${col} LIMIT ${limit}`
    : `SELECT DISTINCT ${col} FROM ${TABLE} WHERE ${col} IS NOT NULL AND ${col} != "" ${stateClause} ORDER BY ${col} LIMIT ${limit}`;

  const res = await fetch(`${METABASE_URL}/api/dataset`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
    body: JSON.stringify({
      database: DB_ID,
      type: "native",
      native: { query: sql },
      middleware: { "js-int-to-string?": true },
    }),
  });

  const data = await res.json();
  const values: string[] = (data?.data?.rows ?? []).map((r: string[]) => r[0]).filter(Boolean);
  return cachedJson({ values });
}
