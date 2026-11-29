import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import { assetFilterClause, resolveAssetNames } from "@/lib/assetFilter";
import {
  DASHBOARD_CAMPAIGN_FACT,
  LEGACY_SCORING_TABLE,
  advertiserScope,
  campaignShortCode,
  campaignShortCodeScope,
} from "@/lib/tables";

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

// ─── RAS Ecosystem Funnel data sources ───────────────────────────────────────
//
// Impressions / Clicks / CTR → shared ECDI `ecdi_dashboard_campaign`
//   scoped by advertiser='RIGHTATSCHOOL' AND campaign_name LIKE '%11564.k12.gen%'
//   (+ C# narrowing when the UI picks a single campaign).
//
// Engaged Users / Leads       → legacy per-client rollup
//   `prod_cbl_rightatschool_2025_scoring` — Terry: must match current UEU
//   (scoring_type='User') and Lead numbers exactly, not the ECDI
//   DISTINCT-email definition used by Coursemojo / Brivo.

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
  // ── ECDI dashboard_campaign scoping ───────────────────────────────────────
  const dcAdvertiser = advertiserScope();
  const shortCode    = campaignShortCode(campaign);
  const dcCampaign   = campaignShortCodeScope(shortCode);
  const dcDate       = dateStart && dateEnd ? `AND date BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}` : "";
  const dcAsset      = assets.length
    ? `AND LOWER(asset_code) IN (${assets.map((a) => sqlStr(a.toLowerCase())).join(", ")})`
    : "";

  // ── Legacy scoring table scoping (UEU + Leads — unchanged from previous) ──
  const scCampaign = campaign ? `AND sc.Abmi_Campaign = ${sqlStr(campaign)}` : "";
  const assetNames = await resolveAssetNames(assets);
  const scAssetPredicate = assetFilterClause(assetNames, "sc");
  const forceEmpty = assets.length && !assetNames.length ? "AND 1=0" : "";
  const scAsset    = scAssetPredicate ? `AND ${scAssetPredicate}` : forceEmpty;

  const [r_imp, r_eng, r_ctr, r_egu, r_leads] = await Promise.all([
    runSQL(`SELECT SUM(impressions) FROM ${DASHBOARD_CAMPAIGN_FACT}
            WHERE 1=1 ${dcAdvertiser} ${dcCampaign} ${dcDate} ${dcAsset}`),
    runSQL(`SELECT COALESCE(SUM(clicks), 0) FROM ${DASHBOARD_CAMPAIGN_FACT}
            WHERE 1=1 ${dcAdvertiser} ${dcCampaign} ${dcDate} ${dcAsset}`),
    runSQL(`SELECT CONCAT(ROUND(SAFE_DIVIDE(SUM(clicks), SUM(impressions)) * 100, 2), '%')
            FROM ${DASHBOARD_CAMPAIGN_FACT}
            WHERE 1=1 ${dcAdvertiser} ${dcCampaign} ${dcDate} ${dcAsset}`),
    runSQL(`SELECT COUNT(DISTINCT sc.engaged_user) FROM ${LEGACY_SCORING_TABLE} sc
            WHERE sc.engaged_user IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM UNNEST(sc.engagement) AS _item
                WHERE _item.scoring_type = 'User'
              )
              ${scCampaign} ${scAsset}`),
    runSQL(`SELECT COUNT(DISTINCT sc.leads) FROM ${LEGACY_SCORING_TABLE} sc
            WHERE sc.leads IS NOT NULL AND sc.leads != ''
              ${scCampaign} ${scAsset}`),
  ]);

  return {
    impressions:  r_imp?.[0]   ?? null,
    engagements:  r_eng?.[0]   ?? null,
    ctr:          r_ctr?.[0]   ?? null,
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
