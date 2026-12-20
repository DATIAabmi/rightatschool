import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import {
  DASHBOARD_CAMPAIGN_FACT,
  EMAIL_EVENT_DATIA_TABLE,
  EMAIL_EVENT_KEY_PATTERN,
  advertiserScope,
  campaignPhase,
  campaignShortCodeLower,
  rasAdSetScope,
} from "@/lib/tables";

export const maxDuration = 30;

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

const CACHE_TTL_MS = 30 * 60 * 1000;
type Row = [string, number, number];
const memCache = new Map<string, { data: Row[]; ts: number }>();
const inflight = new Map<string, Promise<Row[]>>();

// ─── Engagements By Channel (home / Ecosystem Insights) ──────────────────────
// Port of legacy Metabase card 363 to ECDI's `ecdi_dashboard_campaign`.
// Groups by channel, engagement = clicks + om_email_opens (same definition
// as the funnel's Engagements tile). Channel values are bucketed into the
// four display labels the pie chart uses: Email / Facebook / LinkedIn /
// Offsite.

function sqlStr(v: string): string {
  return `'${v.replace(/[‘’‛]/g, "'").replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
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

async function fetchRowsForCampaign(campaign: string, dateStart: string, dateEnd: string): Promise<Row[]> {
  // Per-phase ad_set_id scope (Terry 2026-12-20); fallback to broad
  // K12.GEN scope when no phase selected.
  const phase = campaignPhase(campaign);
  const adScope = rasAdSetScope(phase, "c");
  const scope = adScope.where || advertiserScope().replace(/\badvertiser\b/, "c.advertiser").replace(/\bcampaign_name\b/, "c.campaign_name");
  const dateClause = dateStart && dateEnd
    ? ` AND c.date BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";

  // Ad channels from ecdi_dashboard_campaign. The `channel` column is a
  // top-level bucket ("Social", "Digital Display"). Social splits into
  // Facebook / LinkedIn via `campaign_source`.
  const adSql = `${adScope.ctes}
    SELECT
      CASE
        WHEN LOWER(COALESCE(c.channel, '')) = 'social'
             AND LOWER(COALESCE(c.campaign_source, '')) = 'linkedin'  THEN 'LinkedIn'
        WHEN LOWER(COALESCE(c.channel, '')) = 'social'
             AND LOWER(COALESCE(c.campaign_source, '')) = 'facebook'  THEN 'Facebook'
        WHEN LOWER(COALESCE(c.channel, '')) = 'digital display'       THEN 'Offsite'
        ELSE 'Other'
      END AS channel_label,
      SUM(COALESCE(c.clicks, 0)) AS engagements
    FROM ${DASHBOARD_CAMPAIGN_FACT} c
    WHERE 1=1${scope}${dateClause}
    GROUP BY channel_label
    HAVING SUM(COALESCE(c.clicks, 0)) > 0
  `;

  // Email opens from email_event_datia scoped by RAS campaign_key_1 and
  // the lowercase C# short code on additional_data.$.Campaign. Verified
  // 2026-11-29: C7 = 3,416 rows (matches legacy Email pie slice exactly).
  const shortCode = campaignShortCodeLower(campaign);
  const emailCampaignClause = shortCode
    ? `AND LOWER(JSON_EXTRACT_SCALAR(additional_data, '$.Campaign')) = ${sqlStr(shortCode)}`
    : "";
  const emailDateClause = dateStart && dateEnd
    ? `AND DATE(event_dt_tm) BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";
  const emailSql = `
    SELECT 'Email' AS channel_label, COUNT(*) AS engagements
    FROM ${EMAIL_EVENT_DATIA_TABLE}
    WHERE JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1') LIKE ${sqlStr(EMAIL_EVENT_KEY_PATTERN)}
      ${emailCampaignClause}
      ${emailDateClause}
    HAVING COUNT(*) > 0
  `;

  const [adRows, emailRows] = await Promise.all([runSQL(adSql), runSQL(emailSql)]);
  const combined: [string, number][] = [
    ...adRows.map((r): [string, number]    => [String(r[0] ?? ""), Number(r[1] ?? 0)]),
    ...emailRows.map((r): [string, number] => [String(r[0] ?? ""), Number(r[1] ?? 0)]),
  ].filter(([, n]) => n > 0);

  const total = combined.reduce((a, [, n]) => a + n, 0);
  return combined
    .map(([label, count]): Row => [label, count, total > 0 ? count / total : 0])
    .sort((a, b) => b[1] - a[1]);
}

function mergeRows(rowSets: Row[][]): Row[] {
  const totals = new Map<string, number>();
  for (const rows of rowSets) {
    for (const [label, count] of rows) {
      totals.set(label, (totals.get(label) ?? 0) + count);
    }
  }
  const total = [...totals.values()].reduce((a, b) => a + b, 0);
  return [...totals.entries()]
    .map(([label, count]): Row => [label, count, total > 0 ? count / total : 0])
    .sort((a, b) => b[1] - a[1]);
}

async function getRows(campaigns: string[], dateStart: string, dateEnd: string): Promise<Row[]> {
  const key = `${campaigns.join(",")}|${dateStart}|${dateEnd}`;
  const cached = memCache.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cached.data;
  if (!inflight.has(key)) {
    const p = (async () => {
      const rows = campaigns.length <= 1
        ? await fetchRowsForCampaign(campaigns[0] ?? "", dateStart, dateEnd)
        : mergeRows(await Promise.all(campaigns.map((c) => fetchRowsForCampaign(c, dateStart, dateEnd))));
      memCache.set(key, { data: rows, ts: Date.now() });
      inflight.delete(key);
      return rows;
    })();
    p.catch(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return inflight.get(key)!;
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = req.nextUrl;
    const campaigns = (searchParams.get("campaign") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const dateStart = searchParams.get("dateStart") ?? "";
    const dateEnd   = searchParams.get("dateEnd")   ?? "";
    const rows = await getRows(campaigns, dateStart, dateEnd);
    return rows.length > 0 ? cachedJson({ rows }) : NextResponse.json({ rows });
  } catch {
    return NextResponse.json({ rows: [] }, { status: 200 });
  }
}
