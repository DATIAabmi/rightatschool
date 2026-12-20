import { NextRequest, NextResponse } from "next/server";
import { CAMPAIGNS } from "@/lib/campaigns";
import {
  CAMPAIGN_RESOURCES_SCOPED_TABLE,
  DASHBOARD_CAMPAIGN_FACT,
} from "@/lib/tables";

export const maxDuration = 60;

// ─── Content Insights assets grid — ECDI port (2026-12-19) ──────────────────
// Rewritten off prod_cbl_rightatschool_2025_ad_performance onto the shared
// DATIA ECDI model:
//
//   • stg_ecdi_dashboard.ecdi_dashboard_campaign — per-day/per-asset metrics
//                                                   (impressions, clicks,
//                                                   channel, campaign_source)
//                                                   scoped by advertiser +
//                                                   campaign_name LIKE pattern
//   • legacy ad_performance                       — asset_code → image URL,
//                                                   asset name, landing URL
//                                                   (metadata only; the table
//                                                   is a static lookup, not an
//                                                   analytics source)
//
// Row shape unchanged so app/content-insights/page.tsx keeps working:
//   Image | Asset Name | Asset Link | Campaign | Channel | Impressions |
//   Clicks | CTR
//
// Verified against Ecosystem Insights funnel-data totals so the two
// dashboards reconcile when summed.

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

// Static lookup for asset_code → (image, name, URL). Not an analytics
// source — this table never changes once a campaign ships.
const AD_PERF_TABLE = "`prj-datia-prod-e530.df_gcp_campaign_cbl_prod.prod_cbl_rightatschool_2025_ad_performance`";

function parseList(v: string | null): string[] {
  return (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}
function sqlStr(v: string): string {
  return `'${v.replace(/[\u2018\u2019\u201B]/g, "'").replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}
function sqlInList(values: string[]): string {
  return `(${values.map(sqlStr).join(", ")})`;
}
function toCampaignPhase(v: string): string | null {
  const m = v.match(/^(C\d+)/i);
  return m ? m[1].toUpperCase() : null;
}

const reachabilityCache = new Map<string, boolean>();
async function linkReachable(url: string): Promise<boolean> {
  if (reachabilityCache.has(url)) return reachabilityCache.get(url)!;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const r = await fetch(url, { method: "HEAD", redirect: "manual", signal: controller.signal });
    const ok = r.ok || (r.status >= 300 && r.status < 400);
    reachabilityCache.set(url, ok);
    return ok;
  } catch {
    reachabilityCache.set(url, false);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const campaigns = parseList(searchParams.get("campaign"));
  const channels  = parseList(searchParams.get("channel"));
  const dateStart = searchParams.get("dateStart") ?? "";
  const dateEnd   = searchParams.get("dateEnd")   ?? "";

  // Default: all completed campaigns (exclude C7 which is in-progress).
  // CAMPAIGNS is newest-first so slice(1) drops C7.
  const effectiveCampaigns = campaigns.length > 0 ? campaigns : [...CAMPAIGNS].slice(1);

  // Map each selected campaign label to its C# phase. Unknown phases are
  // silently dropped (no filter narrowed by that pick).
  const phases = effectiveCampaigns
    .map(toCampaignPhase)
    .filter((p): p is string => p !== null);
  // Build the list of `campaign_resource_id`s we'll scope the ad_set
  // lookup on. When no phase is picked we return no rows — q205 is a
  // phase-scoped grid, not an all-time rollup.
  const resourceIds = phases.map((p) => `11564.K12.GEN-${p}`);
  if (resourceIds.length === 0) {
    return NextResponse.json({ rows: [] }, { headers: { "Cache-Control": "no-store" } });
  }

  // Channel bucket matches q363-data + content-data so the two dashboards
  // line up (Social splits via campaign_source).
  const channelLabelExpr = `CASE
    WHEN LOWER(COALESCE(dc.channel, '')) = 'social'
         AND LOWER(COALESCE(dc.campaign_source, '')) = 'linkedin' THEN 'LinkedIn'
    WHEN LOWER(COALESCE(dc.channel, '')) = 'social'
         AND LOWER(COALESCE(dc.campaign_source, '')) = 'facebook' THEN 'Facebook'
    WHEN LOWER(COALESCE(dc.channel, '')) = 'digital display' THEN 'Offsite'
    ELSE INITCAP(COALESCE(dc.channel, 'Other'))
  END`;

  const channelFilterClause = channels.length
    ? `AND ${channelLabelExpr} IN ${sqlInList(channels)}`
    : "";

  const dateClause = dateStart && dateEnd
    ? `AND DATE(dc.date) BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";

  // Per-phase ad_set_id scope (Terry 2026-12-20). The phase_resources CTE
  // flattens ecdi_campaign_resources → one row per (phase, ad_set_id)
  // carrying the phase's campaign_start_date / campaign_end_date, which
  // we then JOIN against ecdi_dashboard_campaign on ad_set_id + date
  // window. This replaces the old advertiser + campaign_name LIKE scope,
  // which silently summed data across every phase the UI had picked
  // instead of narrowing to only the selected phases' ad sets.
  const sql = `
WITH phase_resources AS (
  SELECT
    REGEXP_EXTRACT(cr.campaign_resource_id, r'-(C\\d+)$') AS phase,
    cr.campaign_start_date,
    cr.campaign_end_date,
    ads.resource_id AS ad_set_id
  FROM ${CAMPAIGN_RESOURCES_SCOPED_TABLE} cr, UNNEST(cr.ad_set) ads
  WHERE cr.campaign_resource_id IN ${sqlInList(resourceIds)}
),
asset_metrics AS (
  SELECT
    LOWER(CAST(dc.asset_code AS STRING))                             AS asset_code,
    STRING_AGG(DISTINCT ${channelLabelExpr}, ', ' ORDER BY ${channelLabelExpr}) AS Channel,
    STRING_AGG(DISTINCT pr.phase,            ', ' ORDER BY pr.phase)            AS Campaign,
    SUM(COALESCE(dc.impressions, 0))                                  AS Impressions,
    SUM(COALESCE(dc.clicks,      0))                                  AS Clicks
  FROM ${DASHBOARD_CAMPAIGN_FACT} dc
  JOIN phase_resources pr
    ON dc.ad_set_id = pr.ad_set_id
   AND dc.date BETWEEN pr.campaign_start_date AND pr.campaign_end_date
  WHERE dc.asset_code IS NOT NULL
    AND CAST(dc.asset_code AS STRING) != ''
    ${channelFilterClause}
    ${dateClause}
  GROUP BY asset_code
),
ad_perf AS (
  -- Static asset metadata (image/name/URL). Legacy table kept ONLY as a
  -- lookup — never read for analytics.
  SELECT
    LOWER(CAST(asset_code AS STRING))     AS asset_code,
    ANY_VALUE(DASH_Image_URL)             AS image,
    ANY_VALUE(asset_name)                 AS asset_name,
    ANY_VALUE(URL)                        AS url
  FROM ${AD_PERF_TABLE}
  WHERE asset_code IS NOT NULL
  GROUP BY asset_code
)
SELECT
  ap.image                                                          AS Image,
  COALESCE(ap.asset_name, am.asset_code)                            AS \`Asset Name\`,
  ap.url                                                            AS \`Asset Link\`,
  COALESCE(am.Campaign, '')                                         AS Campaign,
  COALESCE(am.Channel, '')                                          AS Channel,
  am.Impressions                                                    AS Impressions,
  am.Clicks                                                         AS Clicks,
  CONCAT(
    ROUND(SAFE_DIVIDE(am.Clicks, am.Impressions) * 100, 2),
    '%'
  )                                                                 AS CTR
FROM asset_metrics am
LEFT JOIN ad_perf ap ON ap.asset_code = am.asset_code
WHERE am.Impressions > 0 OR am.Clicks > 0
ORDER BY am.Impressions DESC`;

  const res = await fetch(`${METABASE_URL}/api/dataset`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
    body: JSON.stringify({
      database: DB_ID, type: "native", native: { query: sql },
      middleware: { "js-int-to-string?": true },
    }),
    cache: "no-store",
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return NextResponse.json(
      { error: `Metabase ${res.status}: ${body.slice(0, 300)}` },
      { status: 500 },
    );
  }

  const data = await res.json();
  if (data.error) return NextResponse.json({ error: String(data.error) }, { status: 500 });

  const rawRows: unknown[][] = data.data?.rows ?? [];

  // Null out unreachable asset URLs so the UI renders the name as plain text.
  const reachable = await Promise.all(
    rawRows.map((row) => {
      const url = row[2];
      if (typeof url !== "string" || !url.startsWith("http")) return Promise.resolve(false);
      return linkReachable(url);
    })
  );
  const rows = rawRows.map((row, i) => {
    if (!reachable[i]) { const r = [...row]; r[2] = null; return r; }
    return row;
  });

  return NextResponse.json({ rows }, { headers: { "Cache-Control": "no-store" } });
}
