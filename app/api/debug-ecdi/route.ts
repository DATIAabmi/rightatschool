import { NextResponse } from "next/server";

export const maxDuration = 30;

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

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

// Diagnostic for the ECDI port — returns the raw campaign_name values
// (and totals) RAS has in ecdi_dashboard_campaign so we can pick the
// right scoping without guessing.
export async function GET() {
  const T = "`prj-datia-prod-e530.stg_ecdi_dashboard.ecdi_dashboard_campaign`";

  const [advertiserHits, campaignRows, grandTotals] = await Promise.all([
    runSQL(`SELECT advertiser, COUNT(*) AS rows_, SUM(impressions) AS imp, SUM(clicks) AS clk
            FROM ${T}
            WHERE LOWER(advertiser) LIKE '%right%' OR LOWER(advertiser) LIKE '%ras%' OR LOWER(advertiser) LIKE '%11564%'
            GROUP BY advertiser
            ORDER BY imp DESC NULLS LAST`),
    runSQL(`SELECT campaign_name,
                   COUNT(*) AS rows_,
                   SUM(impressions) AS imp,
                   SUM(clicks) AS clk,
                   MIN(date) AS first_date,
                   MAX(date) AS last_date
            FROM ${T}
            WHERE LOWER(advertiser) LIKE '%right%'
               OR LOWER(advertiser) LIKE '%ras%'
               OR LOWER(campaign_name) LIKE '%11564%'
            GROUP BY campaign_name
            ORDER BY last_date DESC NULLS LAST`),
    runSQL(`SELECT 'all_ras' AS scope,
                   SUM(impressions) AS imp,
                   SUM(clicks) AS clk,
                   ROUND(SAFE_DIVIDE(SUM(clicks), SUM(impressions)) * 100, 2) AS ctr_pct
            FROM ${T}
            WHERE LOWER(advertiser) LIKE '%right%'
               OR LOWER(campaign_name) LIKE '%11564%'`),
  ]);

  return NextResponse.json({
    advertisers: advertiserHits.map((r) => ({ advertiser: r[0], rows: r[1], impressions: r[2], clicks: r[3] })),
    campaigns:   campaignRows.map((r)   => ({ campaign_name: r[0], rows: r[1], impressions: r[2], clicks: r[3], first_date: r[4], last_date: r[5] })),
    totals:      grandTotals[0] ? { impressions: grandTotals[0][1], clicks: grandTotals[0][2], ctr: `${grandTotals[0][3]}%` } : null,
  }, { headers: { "Cache-Control": "no-store" } });
}
