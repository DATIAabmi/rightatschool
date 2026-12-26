import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import { JOB_FUNCTION_CATEGORIES } from "@/lib/jobFunctionCategories";
import {
  ACCOUNT_FIRMOGRAPHIC_TABLE,
  CAMPAIGN_RESOURCES_SCOPED_TABLE,
  CLIENT_ADVERTISER,
  DASHBOARD_CAMPAIGN_TABLE,
  EMAIL_EVENT_DATIA_TABLE,
  EMAIL_EVENT_KEY_PATTERN,
  EXPERIENCE_DETAIL_TABLE,
  LEAD_ACTIVITY_TABLE,
  SIGNALS_TITLE_PATTERN,
} from "@/lib/tables";

const METABASE_URL = (process.env.NEXT_PUBLIC_METABASE_URL ?? "").replace(/\/+$/, "");
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

// RAS-specific creative catalog (asset_code ↔ asset_name ↔ asset_type).
// Not part of ECDI — carries this client's own ad asset metadata.
const AD_PERF_TABLE =
  "`prj-datia-prod-e530.df_gcp_campaign_cbl_prod.prod_cbl_rightatschool_2025_ad_performance`";

// Display-only aliases for the Segment dropdown. The raw campaign_io
// identifier ("11564.K12.GEN") is renamed to a friendlier project label
// ("rightatschool2025") in the UI. Extend as more IOs come online.
const IDENTIFIER_ALIASES: Record<string, string> = {
  "11564.K12.GEN": "rightatschool2025",
};

// RAS-scoped set of organization/domain/state values. Union of:
//   • ecdi_experience_detail  (Bombora/signal rows for RAS, by title pattern)
//   • ecdi_lead_activity      (leads for RAS, by campaign_key_1 pattern)
//   • email_event_datia       (per-respondent engagements, same pattern)
// Projected through ecdi_account_firmographic_flatten so we only surface
// orgs that actually have RAS activity — otherwise the shared firmographic
// table would return every K-12 district on the platform.
function rasAccountScopeCte(): string {
  return `
  WITH ras_domains AS (
    SELECT DISTINCT LOWER(custom_domain) AS d FROM ${EXPERIENCE_DETAIL_TABLE}
    WHERE custom_spreadsheet_title LIKE '${SIGNALS_TITLE_PATTERN}'
      AND custom_domain IS NOT NULL
    UNION DISTINCT
    SELECT DISTINCT LOWER(SPLIT(la.email, '@')[SAFE_OFFSET(1)]) AS d
    FROM ${LEAD_ACTIVITY_TABLE} la, UNNEST(la.lead_activity) a
    WHERE la.email IS NOT NULL
      AND a.campaign_key_1 LIKE '${EMAIL_EVENT_KEY_PATTERN}'
    UNION DISTINCT
    SELECT DISTINCT LOWER(JSON_EXTRACT_SCALAR(additional_data, '$.Domain')) AS d
    FROM ${EMAIL_EVENT_DATIA_TABLE}
    WHERE JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1') LIKE '${EMAIL_EVENT_KEY_PATTERN}'
      AND JSON_EXTRACT_SCALAR(additional_data, '$.Domain') IS NOT NULL
  ),
  ras_accounts AS (
    SELECT DISTINCT
      firm.organization,
      LOWER(SPLIT(firm.domain, '/')[SAFE_OFFSET(0)]) AS domain,
      UPPER(firm.state)                              AS state
    FROM ${ACCOUNT_FIRMOGRAPHIC_TABLE} firm
    JOIN ras_domains rd
      ON rd.d = LOWER(SPLIT(firm.domain, '/')[SAFE_OFFSET(0)])
    WHERE firm.organization IS NOT NULL
  )`;
}

// Firmographic-backed fields (scoped through ras_accounts CTE above).
const FIRM_FIELDS: Record<string, string> = {
  district: "organization",
  domain:   "domain",
  state:    "state",
};

// Fields that live on RAS's own ad_performance table.
const AD_PERF_FIELDS: Record<string, string> = {
  asset_code:   "asset_code",
  content_name: "asset_name",
};

async function runNative(sql: string): Promise<string[]> {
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
  return (data?.data?.rows ?? []).map((r: string[]) => r[0]).filter(Boolean);
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const field = searchParams.get("field") ?? "";
  const q = (searchParams.get("q") ?? "").trim();
  const safeQ = q.replace(/"/g, "");

  // Identifier dropdown — live-queried from ecdi_campaign_resources
  // (every distinct campaign_io on RIGHT AT SCHOOL). Aliased to
  // "rightatschool2025" in the UI per Terry 2026-12-26; a second IO
  // launched for RAS would surface automatically. Shape kept
  // multi-select to match Brivo / Stepping Stones.
  //
  // Nothing downstream currently reads the identifier value; it's purely
  // visual. If a second IO ever needs backend scoping, resolve the alias
  // back to the raw campaign_io before using it in SQL.
  if (field === "identifier") {
    const sql = `SELECT DISTINCT campaign_io
      FROM ${CAMPAIGN_RESOURCES_SCOPED_TABLE}
      WHERE advertiser = '${CLIENT_ADVERTISER}'
        AND campaign_io IS NOT NULL
      ORDER BY campaign_io
      LIMIT 200`;
    const raw = await runNative(sql);
    const aliased = raw.map((v) => IDENTIFIER_ALIASES[v] ?? v);
    const values = q
      ? aliased.filter((v) => v.toLowerCase().includes(q.toLowerCase()))
      : aliased;
    return cachedJson({ values });
  }

  // Job function is a client-side category list derived from lead_demog
  // values; just filter the preset labels by the query string.
  if (field === "job_function") {
    const allLabels = JOB_FUNCTION_CATEGORIES.map((c) => c.label);
    const values = q ? allLabels.filter((l) => l.toLowerCase().includes(q.toLowerCase())) : allLabels;
    return cachedJson({ values });
  }

  // Asset # dropdown — ported off legacy prod_cbl_rightatschool_2025_ad_performance
  // onto ECDI (Terry 2026-12-26). Mirrors q205-data's production ad_set_id
  // join: pull every ad_set.resource_id on the K12.GEN campaign resources
  // and SELECT DISTINCT asset_code from dashboard_campaign rows on those
  // ad_set_ids. Only surfaces assets that actually had ad delivery, which
  // is what the filter should narrow by.
  if (field === "asset_code") {
    const qClause = safeQ
      ? ` AND LOWER(CAST(dc.asset_code AS STRING)) LIKE LOWER('%${safeQ}%')`
      : "";
    const sql = `WITH phase_ad_set_ids AS (
      SELECT ads.resource_id AS id
      FROM ${CAMPAIGN_RESOURCES_SCOPED_TABLE},
           UNNEST(ad_set) ads
      WHERE campaign_resource_id LIKE '11564.K12.GEN-%'
    )
    SELECT DISTINCT LOWER(CAST(dc.asset_code AS STRING)) AS asset_code
    FROM ${DASHBOARD_CAMPAIGN_TABLE} dc
    JOIN phase_ad_set_ids p ON dc.ad_set_id = p.id
    WHERE dc.asset_code IS NOT NULL${qClause}
    ORDER BY asset_code
    LIMIT 200`;
    return cachedJson({ values: await runNative(sql) });
  }

  // Remaining ad_performance lookups (content_name → asset_name — legacy
  // table only, no ECDI equivalent carries the human-readable asset title).
  if (field in AD_PERF_FIELDS) {
    const col = AD_PERF_FIELDS[field];
    const where = safeQ
      ? `WHERE ${col} IS NOT NULL AND ${col} != '' AND LOWER(${col}) LIKE LOWER("%${safeQ}%")`
      : `WHERE ${col} IS NOT NULL AND ${col} != ''`;
    const sql = `SELECT DISTINCT ${col} FROM ${AD_PERF_TABLE} ${where} ORDER BY ${col} LIMIT 200`;
    return cachedJson({ values: await runNative(sql) });
  }

  // Firmographic fields (district / domain / state) scoped to RAS activity
  // through the ras_accounts CTE — otherwise the state filter would return
  // every K-12 district across every DATIA client.
  const firmCol = FIRM_FIELDS[field];
  if (!firmCol) return NextResponse.json({ values: [] });

  const stateParam = searchParams.get("state") ?? "";
  const stateValues = stateParam
    ? stateParam.split(",").map((s) => s.trim().replace(/"/g, "")).filter(Boolean)
    : [];
  const stateClause = stateValues.length
    ? `AND state IN (${stateValues.map((s) => `"${s.toUpperCase()}"`).join(",")})`
    : "";

  // A real search term gets a higher cap so "select all shown" never silently
  // misses matches past the limit; an empty query (just browsing on open)
  // stays capped low since that list is only a preview.
  const limit = q ? 1000 : 50;
  const searchClause = safeQ
    ? `AND LOWER(${firmCol}) LIKE LOWER("%${safeQ}%")`
    : "";

  const sql = `${rasAccountScopeCte()}
    SELECT DISTINCT ${firmCol} FROM ras_accounts
    WHERE ${firmCol} IS NOT NULL AND ${firmCol} != ""
      ${stateClause} ${searchClause}
    ORDER BY ${firmCol} LIMIT ${limit}`;

  return cachedJson({ values: await runNative(sql) });
}
