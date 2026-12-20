import { NextRequest } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import { CAMPAIGNS } from "@/lib/campaigns";
import {
  DASHBOARD_CAMPAIGN_FACT,
  EMAIL_EVENT_DATIA_TABLE,
  EMAIL_EVENT_KEY_PATTERN,
  advertiserScope,
  campaignPhase,
  campaignShortCodeLower,
  rasAdSetScope,
} from "@/lib/tables";

export const maxDuration = 60;

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

// ─── Content Insights data sources — all on ECDI ─────────────────────────────
//
// Ported 2026-12-19 off the legacy prod_cbl_rightatschool_2025_ad_performance
// Metabase cards (200–204) onto the same ECDI tables Ecosystem Insights uses,
// so the two dashboards report identical Impressions / Clicks / CTR.
//
// Impressions / Clicks per channel → stg_ecdi_dashboard.ecdi_dashboard_campaign
//   scoped by advertiser='RIGHT AT SCHOOL' + campaign_name LIKE %rightatschool2025%
//   (+ per-C# date-range narrowing via CAMPAIGN_NAME_FILTERS in lib/tables.ts).
//
// Email channel clicks → stg_ecdi_email.email_event_datia
//   COUNT(*) scoped by campaign_key_1 LIKE '%11564.K12.GEN%' +
//   LOWER(additional_data.$.Campaign) = <c#>. Email has no impressions column
//   on ECDI, so Email rows surface with impressions=null (matches the old
//   legacy card shape where email channels had NULL impressions).
//
// Channel labels bucket the raw ECDI channel into the four pie slices the UI
// draws: Email / Facebook / LinkedIn / Offsite. Verified 2026-11-29 on C7:
//   LinkedIn 2,406 • Facebook 1,061 • Offsite 3,331 • Email 3,416.

type ChannelRow = { channel: string; impressions: number | null; clicks: number };

function sqlStr(v: string): string {
  return `'${v.replace(/[\u2018\u2019\u201B]/g, "'").replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

async function runSQL(sql: string): Promise<unknown[][]> {
  const res = await fetch(`${METABASE_URL}/api/dataset`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
    body: JSON.stringify({ database: DB_ID, type: "native", native: { query: sql }, middleware: { "js-int-to-string?": true } }),
    cache: "no-store",
  });
  if (!res.ok) return [];
  const data = await res.json();
  return (data.data?.rows ?? []) as unknown[][];
}

async function fetchContentForCampaign(campaign: string, dateStart: string, dateEnd: string): Promise<ChannelRow[]> {
  // Per-phase ad_set_id scope (Terry 2026-12-20); falls back to the broad
  // K12.GEN scope when no phase is picked.
  const phase = campaignPhase(campaign);
  const scope = rasAdSetScope(phase, "c");
  const dcScope = scope.where || advertiserScope().replace(/\badvertiser\b/, "c.advertiser").replace(/\bcampaign_name\b/, "c.campaign_name");
  const dcDate  = dateStart && dateEnd ? ` AND c.date BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}` : "";
  const dcWhere = `WHERE 1=1${dcScope}${dcDate}`;
  const dcPreamble = scope.ctes;

  // Ad channels from ecdi_dashboard_campaign. Same bucketing as q363-data
  // (Engagements by Channel) — Social splits via campaign_source so the
  // pie slice totals line up across the two dashboards.
  const adSql = `${dcPreamble}
    SELECT
      CASE
        WHEN LOWER(COALESCE(c.channel, '')) = 'social'
             AND LOWER(COALESCE(c.campaign_source, '')) = 'linkedin'  THEN 'LinkedIn'
        WHEN LOWER(COALESCE(c.channel, '')) = 'social'
             AND LOWER(COALESCE(c.campaign_source, '')) = 'facebook'  THEN 'Facebook'
        WHEN LOWER(COALESCE(c.channel, '')) = 'digital display'       THEN 'Offsite'
        ELSE 'Other'
      END AS channel_label,
      SUM(COALESCE(c.impressions, 0)) AS impressions,
      SUM(COALESCE(c.clicks, 0))      AS clicks
    FROM ${DASHBOARD_CAMPAIGN_FACT} c
    ${dcWhere}
    GROUP BY channel_label
    HAVING SUM(COALESCE(c.impressions, 0)) > 0 OR SUM(COALESCE(c.clicks, 0)) > 0
  `;

  // Email opens from email_event_datia, scoped the same way funnel-data and
  // q363-data scope it: campaign_key_1 LIKE '%11564.K12.GEN%' plus the
  // lowercase C# code on additional_data.$.Campaign.
  const shortCode = campaignShortCodeLower(campaign);
  const emailCampaignClause = shortCode
    ? `AND LOWER(JSON_EXTRACT_SCALAR(additional_data, '$.Campaign')) = ${sqlStr(shortCode)}`
    : "";
  const emailDateClause = dateStart && dateEnd
    ? `AND DATE(event_dt_tm) BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";
  const emailSql = `
    SELECT COUNT(*) AS clicks
    FROM ${EMAIL_EVENT_DATIA_TABLE}
    WHERE JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1') LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
      ${emailCampaignClause}
      ${emailDateClause}
  `;

  const [adRows, emailRows] = await Promise.all([runSQL(adSql), runSQL(emailSql)]);

  const rows: ChannelRow[] = adRows.map((r) => ({
    channel:     String(r[0] ?? ""),
    impressions: Number(r[1] ?? 0),
    clicks:      Number(r[2] ?? 0),
  }));

  const emailClicks = Number(emailRows[0]?.[0] ?? 0);
  if (emailClicks > 0) {
    // Email has no impressions column on ECDI — keep null so the UI shows
    // the Email row without an Impressions/CTR value, matching legacy shape.
    rows.push({ channel: "Email", impressions: null, clicks: emailClicks });
  }
  return rows;
}

function mergeRows(rowSets: ChannelRow[][]): ChannelRow[] {
  const byChannel = new Map<string, { impressions: number; clicks: number; hasImp: boolean }>();
  for (const rows of rowSets) {
    for (const r of rows) {
      if (!byChannel.has(r.channel)) byChannel.set(r.channel, { impressions: 0, clicks: 0, hasImp: false });
      const t = byChannel.get(r.channel)!;
      if (r.impressions != null) { t.impressions += r.impressions; t.hasImp = true; }
      t.clicks += r.clicks;
    }
  }
  return [...byChannel.entries()].map(([channel, { impressions, clicks, hasImp }]) => ({
    channel,
    impressions: hasImp ? impressions : null,
    clicks,
  }));
}

function sortByImpressionsThenClicks(rows: ChannelRow[]): ChannelRow[] {
  return [...rows].sort((a, b) => {
    const ai = a.impressions ?? 0, bi = b.impressions ?? 0;
    if (bi !== ai) return bi - ai;
    return b.clicks - a.clicks;
  });
}

function totals(rows: ChannelRow[]) {
  const impressions = rows.reduce((s, r) => s + (r.impressions ?? 0), 0);
  const clicks      = rows.reduce((s, r) => s + r.clicks, 0);
  const ctr = impressions > 0 ? `${(clicks / impressions * 100).toFixed(2)}%` : null;
  return {
    impressions: impressions > 0 ? impressions : null,
    clicks:      clicks > 0 ? clicks : null,
    ctr,
  };
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const campaigns = (searchParams.get("campaign") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const dateStart = searchParams.get("dateStart") ?? "";
  const dateEnd   = searchParams.get("dateEnd")   ?? "";

  // When no campaign is picked, sum every completed campaign individually.
  // Querying ECDI without a campaign_name narrowing would return all RAS data,
  // but that's the same as summing per-campaign — we keep the per-campaign
  // path so the shape matches funnel-data and so a dropped campaign (e.g. C1
  // which has no ECDI rows) doesn't pollute the totals.
  // CAMPAIGNS is newest→oldest; slice(1) excludes the in-progress C7.
  const effectiveCampaigns = campaigns.length > 0 ? campaigns : [...CAMPAIGNS].slice(1);

  const perCampaign = await Promise.all(
    effectiveCampaigns.map((c) => fetchContentForCampaign(c, dateStart, dateEnd)),
  );
  const merged = sortByImpressionsThenClicks(mergeRows(perCampaign));

  // Card 203 shape — [Channel, Impressions, Clicks, CTR]
  const channelBreakdown: unknown[][] = merged.map((r) => [
    r.channel,
    r.impressions,
    r.clicks,
    r.impressions != null && r.impressions > 0 ? (r.clicks / r.impressions) * 100 : null,
  ]);

  // Card 204 shape — [channel, Clicks, Click_Percentage]
  const clickTotal = merged.reduce((s, r) => s + r.clicks, 0);
  const channelClicks: unknown[][] = merged
    .filter((r) => r.clicks > 0)
    .map((r) => [r.channel, r.clicks, clickTotal > 0 ? r.clicks / clickTotal : 0])
    .sort((a, b) => (b[1] as number) - (a[1] as number));

  const { impressions, clicks, ctr } = totals(merged);
  return cachedJson({ impressions, clicks, ctr, channelBreakdown, channelClicks });
}
