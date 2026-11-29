import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import {
  DASHBOARD_CAMPAIGN_FACT,
  EMAIL_EVENT_DATIA_TABLE,
  EMAIL_EVENT_KEY_PATTERN,
  LEAD_ACTIVITY_TABLE,
  advertiserScope,
  campaignNameFilter,
  campaignShortCodeLower,
} from "@/lib/tables";

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

// ─── RAS Ecosystem Insights (home) data sources — all on ECDI ────────────────
//
// Impressions / Clicks / Engagements / CTR → stg_ecdi_dashboard.ecdi_dashboard_campaign
//   scoped by advertiser='RIGHT AT SCHOOL' + campaign_name LIKE pattern
//   (+ per-C# narrowing via CAMPAIGN_NAME_FILTERS in lib/tables.ts).
//
//   Engagements = COALESCE(SUM(clicks), 0) + COUNT(*) on email_event_datia.
//   The legacy ad-performance table stacked ad clicks and email opens into a
//   single `clicks` column; ECDI splits them, so we sum both to match
//   (e.g. C7: 6,798 ad clicks + 3,416 email opens = 10,214 engagements →
//   10,214 / 500,738 = 2.04% CTR).
//
// Engaged Users → email_event_datia COUNT(DISTINCT email) scoped by
//   campaign_key_1 LIKE '%11564.K12.GEN%' + additional_data.$.Campaign = '<c#>'
//   (CourseMojo definition). Verified 2026-11-29 within ±1 of legacy on 6/7
//   campaigns; C5 drops by 81 users / −0.9% (users with non-email engagement).
//
// Leads → ecdi_lead_activity COUNT(DISTINCT la.email) scoped by
//   campaign_key_1 LIKE '%11564.K12.GEN%' + campaign_key_2 = '<c#>'.
//   Verified 2026-11-29: exact match to legacy on all 7 campaigns.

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
  // ─── ECDI dashboard_campaign scoping ────────────────────────────────────
  const dcScope    = advertiserScope() + campaignNameFilter(campaign);
  const dcDate     = dateStart && dateEnd ? ` AND date BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}` : "";
  const dcAsset    = assets.length
    ? ` AND LOWER(asset_code) IN (${assets.map((a) => sqlStr(a.toLowerCase())).join(", ")})`
    : "";
  const dcWhere    = `WHERE 1=1${dcScope}${dcDate}${dcAsset}`;

  // ─── Shared short-code narrowing (c1…c7) ────────────────────────────────
  const shortCode = campaignShortCodeLower(campaign);

  // ─── Email opens from email_event_datia ─────────────────────────────────
  // Powers both the Engagements tile (COUNT of rows) and the UEU tile
  // (COUNT DISTINCT email). Every RAS email event is tagged campaign_key_1
  // = '…11564.K12.GEN…' with additional_data.$.Campaign = lowercase short
  // code (c1…c7).
  const emailCampaignClause = shortCode
    ? `AND LOWER(JSON_EXTRACT_SCALAR(additional_data, '$.Campaign')) = ${sqlStr(shortCode)}`
    : "";
  const emailDateClause = dateStart && dateEnd
    ? `AND DATE(event_dt_tm) BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";
  const emailOpensSql = `SELECT COUNT(*) FROM ${EMAIL_EVENT_DATIA_TABLE}
    WHERE JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1') LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
      ${emailCampaignClause}
      ${emailDateClause}`;
  const engagedUsersSql = `SELECT COUNT(DISTINCT email) FROM ${EMAIL_EVENT_DATIA_TABLE}
    WHERE JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1') LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
      ${emailCampaignClause}
      ${emailDateClause}
      AND email IS NOT NULL`;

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

  const [r_imp, r_clk, r_emo, r_egu, r_leads] = await Promise.all([
    runSQL(`SELECT SUM(impressions) FROM ${DASHBOARD_CAMPAIGN_FACT} ${dcWhere}`),
    runSQL(`SELECT COALESCE(SUM(clicks), 0) FROM ${DASHBOARD_CAMPAIGN_FACT} ${dcWhere}`),
    runSQL(emailOpensSql),
    runSQL(engagedUsersSql),
    runSQL(leadsSql),
  ]);

  const impressions = Number(r_imp?.[0]  ?? 0);
  const adClicks    = Number(r_clk?.[0]  ?? 0);
  const emailOpens  = Number(r_emo?.[0]  ?? 0);
  const engagements = adClicks + emailOpens;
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
