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
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    return [[`ERROR ${res.status}`, txt.slice(0, 300)]];
  }
  const data = await res.json();
  if (data.error) return [[`SQL ERROR`, String(data.error).slice(0, 300)]];
  return (data.data?.rows ?? []) as unknown[][];
}

const DC = "`prj-datia-prod-e530.stg_ecdi_dashboard.ecdi_dashboard_campaign`";
const EV = "`prj-datia-prod-e530.stg_ecdi_email.email_event_datia`";

export async function GET() {
  const [
    advertiserHits,
    campaignRows,
    grandTotals,
    c7EmailOpensDC,
    channelBreakdown,
    emailEventTotals,
  ] = await Promise.all([
    runSQL(`SELECT advertiser, COUNT(*) AS rows_, SUM(impressions) AS imp, SUM(clicks) AS clk
            FROM ${DC}
            WHERE LOWER(advertiser) LIKE '%right%' OR LOWER(advertiser) LIKE '%ras%' OR LOWER(advertiser) LIKE '%11564%'
            GROUP BY advertiser
            ORDER BY imp DESC NULLS LAST`),
    runSQL(`SELECT campaign_name, COUNT(*) AS rows_, SUM(impressions) AS imp, SUM(clicks) AS clk,
                   MIN(date) AS first_date, MAX(date) AS last_date
            FROM ${DC}
            WHERE LOWER(advertiser) LIKE '%right%' OR LOWER(campaign_name) LIKE '%11564%'
            GROUP BY campaign_name
            ORDER BY last_date DESC NULLS LAST`),
    runSQL(`SELECT 'all_ras' AS scope, SUM(impressions) AS imp, SUM(clicks) AS clk,
                   ROUND(SAFE_DIVIDE(SUM(clicks), SUM(impressions)) * 100, 2) AS ctr_pct
            FROM ${DC}
            WHERE LOWER(advertiser) LIKE '%right%' OR LOWER(campaign_name) LIKE '%11564%'`),
    // ── Does om_email_opens exist and have values for RAS C7?
    runSQL(`SELECT COALESCE(SUM(om_email_opens), -1) AS c7_email_opens,
                   COALESCE(SUM(om_email_sent),  -1) AS c7_email_sent,
                   COALESCE(SUM(om_email_clicks), -1) AS c7_email_clicks,
                   COALESCE(SUM(clicks), 0) AS c7_clicks
            FROM ${DC}
            WHERE advertiser = 'RIGHT AT SCHOOL'
              AND LOWER(campaign_name) LIKE '%20260706-20270630%'`),
    // ── Distinct channel values for C7 + per-channel engagement totals
    runSQL(`SELECT channel,
                   COUNT(*) AS rows_,
                   SUM(impressions) AS imp,
                   SUM(clicks) AS clk,
                   SUM(COALESCE(om_email_opens, 0)) AS email_opens
            FROM ${DC}
            WHERE advertiser = 'RIGHT AT SCHOOL'
              AND LOWER(campaign_name) LIKE '%20260706-20270630%'
            GROUP BY channel
            ORDER BY (SUM(clicks) + SUM(COALESCE(om_email_opens,0))) DESC NULLS LAST`),
    // ── Fallback: email opens from the per-recipient event table (CourseMojo uses this)
    runSQL(`SELECT COUNT(*) AS rows_, COUNT(DISTINCT email) AS unique_emails
            FROM ${EV}
            WHERE LOWER(JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1')) LIKE '%rightatschool%'
               OR LOWER(JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1')) LIKE '%right at school%'
               OR LOWER(JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1')) LIKE '%11564%'`),
  ]);

  return NextResponse.json({
    advertisers: advertiserHits.map((r) => ({ advertiser: r[0], rows: r[1], impressions: r[2], clicks: r[3] })),
    campaigns:   campaignRows.map((r)   => ({ campaign_name: r[0], rows: r[1], impressions: r[2], clicks: r[3], first_date: r[4], last_date: r[5] })),
    totals:      grandTotals[0] ? { impressions: grandTotals[0][1], clicks: grandTotals[0][2], ctr: `${grandTotals[0][3]}%` } : null,
    c7_email_metrics_on_dashboard_campaign: c7EmailOpensDC[0] ?? null,
    c7_channel_breakdown: channelBreakdown.map((r) => ({ channel: r[0], rows: r[1], impressions: r[2], clicks: r[3], email_opens: r[4] })),
    ras_email_event_datia: emailEventTotals[0] ?? null,
  }, { headers: { "Cache-Control": "no-store" } });
}
