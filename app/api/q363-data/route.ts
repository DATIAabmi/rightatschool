import { NextRequest, NextResponse } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import {
  DASHBOARD_CAMPAIGN_FACT,
  advertiserScope,
  campaignNameFilter,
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

async function fetchRowsForCampaign(campaign: string, dateStart: string, dateEnd: string): Promise<Row[]> {
  const scope = advertiserScope() + campaignNameFilter(campaign);
  const dateClause = dateStart && dateEnd
    ? ` AND date BETWEEN ${sqlStr(dateStart)} AND ${sqlStr(dateEnd)}`
    : "";

  const sql = `
    WITH e AS (
      SELECT
        CASE
          WHEN LOWER(COALESCE(channel, '')) IN ('email','email_datia','email_reach','adestra','om_p1','email reach') THEN 'Email'
          WHEN LOWER(COALESCE(channel, '')) IN ('facebook','fb','meta')                                               THEN 'Facebook'
          WHEN LOWER(COALESCE(channel, '')) IN ('linkedin','li')                                                      THEN 'LinkedIn'
          ELSE 'Offsite'
        END AS channel_label,
        COALESCE(clicks, 0) + COALESCE(om_email_opens, 0) AS eng
      FROM ${DASHBOARD_CAMPAIGN_FACT}
      WHERE 1=1${scope}${dateClause}
    )
    SELECT channel_label, SUM(eng) AS engagements
    FROM e
    GROUP BY channel_label
    HAVING SUM(eng) > 0
    ORDER BY engagements DESC
  `;

  const res = await fetch(`${METABASE_URL}/api/dataset`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
    body: JSON.stringify({ database: DB_ID, type: "native", native: { query: sql }, middleware: { "js-int-to-string?": true } }),
    cache: "no-store",
  });
  if (!res.ok) return [];
  const data = await res.json();
  const rawRows: unknown[][] = data.data?.rows ?? [];

  const parsed = rawRows.map((r): [string, number] => [String(r[0] ?? ""), Number(r[1] ?? 0)]);
  const total = parsed.reduce((a, [, n]) => a + n, 0);
  return parsed.map(([label, count]): Row => [label, count, total > 0 ? count / total : 0]);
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
