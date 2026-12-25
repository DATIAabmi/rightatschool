import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import {
  CAMPAIGN_RESOURCES_SCOPED_TABLE,
  DASHBOARD_CAMPAIGN_FACT,
  EMAIL_EVENT_DATIA_TABLE,
  EMAIL_EVENT_ECDI_TABLE,
  EMAIL_EVENT_KEY_PATTERN,
  LEAD_ACTIVITY_TABLE,
  USER_ALIAS_TABLE,
  WEB_ACTIVITY_TABLE,
  advertiserScope,
  campaignPhase,
  campaignShortCodeLower,
  campaignWebPagePaths,
  rasAdSetScope,
} from "@/lib/tables";

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

// ─── RAS Ecosystem Insights (home) data sources — all on ECDI ────────────────
//
// Impressions / Clicks / Engagements / CTR → stg_ecdi_dashboard.ecdi_dashboard_campaign
//   scoped per Terry 2026-12-20: resolve the phase's ad_set resource IDs
//   from `ecdi_campaign_resources` (`campaign_resource_id =
//   '11564.K12.GEN-C<N>'` → `UNNEST(ad_set)` → `resource_id`), then filter
//   dashboard_campaign on `ad_set_id IN (...)` AND
//   `date BETWEEN campaign_start_date AND campaign_end_date` pulled from
//   the same resource row. This retires the old advertiser +
//   campaign_name LIKE scope, which summed every phase's rows (C7 showed
//   509,738 impressions instead of the correct 556,455).
//
//   When no phase is picked the fallback is the broad K12.GEN
//   campaign_name scope, so multi-phase rollups still work.
//
//   Engagements = COALESCE(SUM(clicks), 0) + COUNT(*) on email_event_datia.
//   The legacy ad-performance table stacked ad clicks and email opens into
//   a single `clicks` column; ECDI splits them, so we sum both to match.
//
// Engaged Users / Email Opens → email_event_datia JOINed to the phase's
//   marketing_email resource IDs on `ecdi_campaign_resources`
//   (`campaign_resource_id = '11564.K12.GEN-C<N>'` → `UNNEST(marketing_email)`
//   → `resource_id`), matched on `email_event_datia.email_id`. Multi-phase
//   rollup falls back to `campaign_resource_id LIKE '11564.K12.GEN-%'`.
//   This retires the prior `additional_data.$.campaign_key_1` + Campaign
//   scope, which under-counted per Terry 2026-12-22.
//
// Leads → ecdi_lead_activity COUNT(DISTINCT la.email) scoped by
//   campaign_key_1 LIKE '%11564.K12.GEN%' + campaign_key_2 = '<c#>'.

const CACHE_TTL_MS = 30 * 60 * 1000;
type FunnelResult = { impressions: unknown; engagements: unknown; ctr: unknown; engagedUsers: unknown; leads: unknown };
const memCache = new Map<string, { data: FunnelResult; ts: number }>();
const inflight = new Map<string, Promise<FunnelResult>>();

function sqlStr(v: string): string {
  return `'${v.replace(/[‘’‛]/g, "'").replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

async function runSQL(sql: string): Promise<unknown[] | null> {
  const res = await fetch(`${METABASE_URL}/api/dataset`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
    body: JSON.stringify({ database: DB_ID, type: "native", native: { query: sql }, middleware: { "js-int-to-string?": true } }),
    cache: "no-store",
  });
  if (!res.ok) return null;
  const data = await res.json();
  const rows: unknown[][] = data.data?.rows ?? [];
  return rows[0] ?? null;
}

async function fetchFunnelForCampaign(campaign: string, dateStart: string, dateEnd: string, assets: string[]): Promise<FunnelResult> {
  // ─── ECDI dashboard_campaign scoping (per-phase ad_set_id lookup) ───────
  // When a phase is picked, resolve its ad_set resource IDs + date window
  // from `ecdi_campaign_resources` and filter dashboard_campaign on those.
  // When no phase is picked, fall back to the broad K12.GEN scope so a
  // multi-campaign rollup across all phases still works.
  const phase = campaignPhase(campaign);
  const scope = rasAdSetScope(phase, "c");
  const dcScope = scope.where || advertiserScope().replace(/\badvertiser\b/, "c.advertiser").replace(/\bcampaign_name\b/, "c.campaign_name");
  const dcDate  = dateStart && dateEnd ? ` AND c.date BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}` : "";
  const dcAsset = assets.length
    ? ` AND LOWER(c.asset_code) IN (${assets.map((a) => sqlStr(a.toLowerCase())).join(", ")})`
    : "";
  const dcWhere = `WHERE 1=1${dcScope}${dcDate}${dcAsset}`;
  const dcPreamble = scope.ctes;

  // ─── Shared short-code narrowing (c1…c7) ────────────────────────────────
  const shortCode = campaignShortCodeLower(campaign);

  // ─── Engagements — one combined query (Terry 2026-12-25) ────────────────
  // ad_clicks + email_opens, both scoped by the phase's resource IDs and
  // its campaign_start_date..campaign_end_date window, pulled from
  // `ecdi_campaign_resources` in a single phase_resource CTE. When a
  // phase is picked we filter on `campaign_resource_id =
  // '11564.K12.GEN-C<N>'` (LIMIT 1); otherwise we broaden to
  // `LIKE '11564.K12.GEN-%'` so a multi-phase rollup covers every RAS
  // phase — the ad_set / marketing_email IDs union across phases and
  // the date window becomes MIN/MAX across their windows.
  //
  // `campaignResourceClause` is also used by the Unique Engaged Users SQL
  // below (`CROSS JOIN UNNEST(lead)` and `CROSS JOIN UNNEST(marketing_email)`
  // on ecdi_campaign_resources).
  const campaignResourceClause = phase
    ? `campaign_resource_id = ${sqlStr(`11564.K12.GEN-${phase}`)}`
    : `campaign_resource_id LIKE '11564.K12.GEN-%'`;
  const phaseResourceWhere = phase
    ? `WHERE ${campaignResourceClause} LIMIT 1`
    : `WHERE ${campaignResourceClause}`;
  const userDateAd = dateStart && dateEnd
    ? ` AND c.date BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";
  const userDateEmail = dateStart && dateEnd
    ? ` AND DATE(e.event_dt_tm) BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";
  const assetClauseAd = assets.length
    ? ` AND LOWER(c.asset_code) IN (${assets.map((a) => sqlStr(a.toLowerCase())).join(", ")})`
    : "";
  const phaseStartExpr = phase
    ? `(SELECT campaign_start_date FROM phase_resource)`
    : `(SELECT MIN(campaign_start_date) FROM phase_resource)`;
  const phaseEndExpr = phase
    ? `(SELECT campaign_end_date FROM phase_resource)`
    : `(SELECT MAX(campaign_end_date) FROM phase_resource)`;
  const engagementsSql = `WITH phase_resource AS (
      SELECT campaign_start_date, campaign_end_date, ad_set, marketing_email
      FROM ${CAMPAIGN_RESOURCES_SCOPED_TABLE}
      ${phaseResourceWhere}
    ),
    phase_ad_set_ids AS (
      SELECT ads.resource_id AS id
      FROM phase_resource CROSS JOIN UNNEST(ad_set) AS ads
    ),
    phase_email_ids AS (
      SELECT me.resource_id AS id
      FROM phase_resource CROSS JOIN UNNEST(marketing_email) AS me
    ),
    ad_clicks AS (
      SELECT COALESCE(SUM(c.clicks), 0) AS clicks
      FROM ${DASHBOARD_CAMPAIGN_FACT} AS c
      WHERE c.ad_set_id IN (SELECT id FROM phase_ad_set_ids)
        AND c.date BETWEEN ${phaseStartExpr} AND ${phaseEndExpr}
        ${userDateAd}${assetClauseAd}
    ),
    email_opens AS (
      SELECT COUNT(*) AS opens
      FROM ${EMAIL_EVENT_DATIA_TABLE} AS e
      WHERE e.email_id IN (SELECT id FROM phase_email_ids)
        AND DATE(e.event_dt_tm) BETWEEN ${phaseStartExpr} AND ${phaseEndExpr}
        ${userDateEmail}
    )
    SELECT (SELECT clicks FROM ad_clicks) + (SELECT opens FROM email_opens) AS engagements`;

  // ─── Unique Engaged Users — 3-part sum (Terry 2026-12-24) ───────────────
  // Part 1: lead form submissions scoped by `ecdi_campaign_resources.lead[]`
  //         → joined to ecdi_lead_activity on lead_activity_primary_key.
  // Part 2: anonymous landing-page visits (ecdi_web_activity.page_path IN
  //         the phase's known paths) matched to known identities via
  //         device_id → ecdi_user_alias.
  // Part 3: email respondent identities (distinct ecdi_primary_key +
  //         email_id + event_type on ecdi_email_event) scoped by the
  //         phase's marketing_email[].resource_id.
  //
  // All three parts exclude @datiak12.io addresses. The three counts are
  // summed; no cross-part dedup (matches the authoritative SQL exactly).
  // Multi-phase rollup falls back to the K12.GEN-% resource LIKE and the
  // union of every configured phase page_path.
  const pagePaths = campaignWebPagePaths(phase);
  const pagePathsList = pagePaths.length
    ? pagePaths.map((p) => sqlStr(p)).join(", ")
    : "''"; // empty list → Part 2 = 0
  const engagedUsersSql = `WITH campaign_leads AS (
      SELECT DISTINCT l.resource_id AS lead_activity_primary_key
      FROM ${CAMPAIGN_RESOURCES_SCOPED_TABLE} c
      CROSS JOIN UNNEST(c.lead) AS l
      WHERE ${campaignResourceClause}
    ),
    part1 AS (
      SELECT COUNT(*) AS cnt
      FROM campaign_leads cl
      JOIN ${LEAD_ACTIVITY_TABLE} la
        ON la.lead_activity_primary_key = cl.lead_activity_primary_key
      WHERE LOWER(TRIM(la.email)) NOT LIKE '%@datiak12.io'
    ),
    ras_visits AS (
      SELECT device_id
      FROM ${WEB_ACTIVITY_TABLE}
      WHERE LOWER(page_path) IN (${pagePathsList})
    ),
    known_users AS (
      SELECT DISTINCT user_id, email, device
      FROM ${USER_ALIAS_TABLE}
      CROSS JOIN UNNEST(device_id) AS device
      WHERE is_known_user = TRUE
        AND LOWER(TRIM(email)) NOT LIKE '%@datiak12.io'
    ),
    part2 AS (
      SELECT COUNT(DISTINCT k.user_id) AS cnt
      FROM ras_visits w
      LEFT JOIN known_users k ON w.device_id = k.device
      WHERE k.user_id IS NOT NULL
    ),
    campaign_emails AS (
      SELECT DISTINCT me.resource_id AS email_id
      FROM ${CAMPAIGN_RESOURCES_SCOPED_TABLE} c
      CROSS JOIN UNNEST(c.marketing_email) AS me
      WHERE ${campaignResourceClause}
    ),
    email_respondents AS (
      SELECT DISTINCT ee.ecdi_primary_key, ee.email_id, ee.event_type
      FROM ${EMAIL_EVENT_ECDI_TABLE} ee
      JOIN campaign_emails ce ON ee.email_id = ce.email_id
      WHERE ee.ecdi_primary_key NOT IN (
        SELECT ecdi_primary_key
        FROM ${USER_ALIAS_TABLE}
        WHERE LOWER(TRIM(email)) LIKE '%@datiak12.io'
      )
    ),
    part3 AS (SELECT COUNT(*) AS cnt FROM email_respondents)
    SELECT (SELECT cnt FROM part1)
         + (SELECT cnt FROM part2)
         + (SELECT cnt FROM part3) AS total`;

  // ─── Leads from ecdi_lead_activity ──────────────────────────────────────
  // Nested lead_activity[].campaign_key_2 carries the lowercase C# code and
  // matches the legacy per-campaign totals exactly (verified 2026-11-29).
  const leadsCampaignClause = shortCode
    ? `AND LOWER(a.campaign_key_2) = ${sqlStr(shortCode)}`
    : "";
  const leadsSql = `SELECT COUNT(DISTINCT la.email)
    FROM ${LEAD_ACTIVITY_TABLE} la, UNNEST(la.lead_activity) a
    WHERE la.email IS NOT NULL
      AND a.campaign_key_1 LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
      ${leadsCampaignClause}`;

  const [r_imp, r_eng, r_egu, r_leads] = await Promise.all([
    runSQL(`${dcPreamble} SELECT SUM(c.impressions) FROM ${DASHBOARD_CAMPAIGN_FACT} c ${dcWhere}`),
    runSQL(engagementsSql),
    runSQL(engagedUsersSql),
    runSQL(leadsSql),
  ]);

  const impressions = Number(r_imp?.[0] ?? 0);
  const engagements = Number(r_eng?.[0] ?? 0);
  const ctr = impressions > 0
    ? `${(engagements / impressions * 100).toFixed(2)}%`
    : null;

  return {
    impressions:  r_imp?.[0]   ?? null,
    engagements:  engagements,
    ctr,
    engagedUsers: r_egu?.[0]   ?? null,
    leads:        r_leads?.[0] ?? null,
  };
}

function sum(values: (string | number | null)[]): number | null {
  const nums = values.map((v) => Number(v)).filter((n) => !isNaN(n));
  if (nums.length === 0) return null;
  return nums.reduce((a, b) => a + b, 0);
}

function avgPct(values: (string | number | null)[]): string | null {
  const nums = values
    .map((v) => (typeof v === "string" ? parseFloat(v.replace(/[^0-9.-]/g, "")) : Number(v)))
    .filter((n) => !isNaN(n));
  if (nums.length === 0) return null;
  return `${(nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2)}%`;
}

async function getResult(campaigns: string[], dateStart: string, dateEnd: string, assets: string[]): Promise<FunnelResult> {
  const key = `${campaigns.join(",")}|${dateStart}|${dateEnd}|${assets.join(",")}`;
  const cached = memCache.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cached.data;
  if (!inflight.has(key)) {
    const p = (async () => {
      let result: FunnelResult;
      if (campaigns.length <= 1) {
        result = await fetchFunnelForCampaign(campaigns[0] ?? "", dateStart, dateEnd, assets);
      } else {
        const perCampaign = await Promise.all(campaigns.map((c) => fetchFunnelForCampaign(c, dateStart, dateEnd, assets)));
        result = {
          impressions:  sum(perCampaign.map((r) => r.impressions  as string | number | null)),
          engagements:  sum(perCampaign.map((r) => r.engagements  as string | number | null)),
          ctr:          avgPct(perCampaign.map((r) => r.ctr       as string | number | null)),
          engagedUsers: sum(perCampaign.map((r) => r.engagedUsers as string | number | null)),
          leads:        sum(perCampaign.map((r) => r.leads        as string | number | null)),
        };
      }
      memCache.set(key, { data: result, ts: Date.now() });
      inflight.delete(key);
      return result;
    })();
    p.catch(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return inflight.get(key)!;
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const campaigns = (searchParams.get("campaign") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const assets    = (searchParams.get("asset")    ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const dateStart = searchParams.get("dateStart") ?? "";
  const dateEnd   = searchParams.get("dateEnd")   ?? "";
  const result = await getResult(campaigns, dateStart, dateEnd, assets);
  const hasData = result.impressions !== null || result.engagements !== null;
  return hasData ? cachedJson(result) : NextResponse.json(result);
}
