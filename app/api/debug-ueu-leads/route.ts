import { NextResponse } from "next/server";

export const maxDuration = 30;

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL!;
const API_KEY = process.env.METABASE_ADMIN_API_KEY!;
const DB_ID = 34;

const DC   = "`prj-datia-prod-e530.stg_ecdi_dashboard.ecdi_dashboard_campaign`";
const EV   = "`prj-datia-prod-e530.stg_ecdi_email.email_event_datia`";
const LA   = "`prj-datia-prod-e530.stg_ecdi_lead.ecdi_lead_activity`";
const LEG  = "`prj-datia-prod-e530.df_gcp_campaign_cbl_prod.prod_cbl_rightatschool_2025_scoring`";

const EKEY = "%11564.K12.GEN%";

const CAMPAIGNS = [
  { label: "C7: July 2026 - December 2026", pattern: "%20260706-20270630%", code: "c7" },
  { label: "C6: April - May 2026",          pattern: "%20260415-20260531%", code: "c6" },
  { label: "C5: Nov 2025 - May 2026",       pattern: "%20251119-20260430%", code: "c5" },
  { label: "C4: Aug - Sept 2025",           pattern: "%20250829-20250930%", code: "c4" },
  { label: "C3: June 2025",                 pattern: "%rightatschool2025_c3%", code: "c3" },
  { label: "C2: May - June 2025",           pattern: "%20250409-20250505%", code: "c2" },
  { label: "C1: April - May 2025",          pattern: "",                    code: "c1" },
];

async function runOne(sql: string): Promise<number | null> {
  try {
    const res = await fetch(`${METABASE_URL}/api/dataset`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
      body: JSON.stringify({ database: DB_ID, type: "native", native: { query: sql }, middleware: { "js-int-to-string?": true } }),
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = await res.json();
    const v = data.data?.rows?.[0]?.[0];
    return v == null ? null : Number(v);
  } catch { return null; }
}

export async function GET() {
  const perCampaign = await Promise.all(CAMPAIGNS.map(async ({ label, code }) => {
    // ─── Legacy UEU + Leads (current production definitions) ───────────────
    const legUeu = runOne(`
      SELECT COUNT(DISTINCT sc.engaged_user) FROM ${LEG} sc
      WHERE sc.engaged_user IS NOT NULL
        AND EXISTS (SELECT 1 FROM UNNEST(sc.engagement) AS _i WHERE _i.scoring_type = 'User')
        AND sc.Abmi_Campaign = '${label.replace(/'/g, "\\'")}'
    `);
    const legLeads = runOne(`
      SELECT COUNT(DISTINCT sc.leads) FROM ${LEG} sc
      WHERE sc.leads IS NOT NULL AND sc.leads != ''
        AND sc.Abmi_Campaign = '${label.replace(/'/g, "\\'")}'
    `);

    // ─── ECDI UEU candidate A: CourseMojo definition
    // COUNT(DISTINCT email) on email_event_datia, scoped by campaign_key_1
    // AND additional_data.$.Campaign = '<c#>'
    const ecdiUeuA = runOne(`
      SELECT COUNT(DISTINCT email) FROM ${EV}
      WHERE JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1') LIKE '${EKEY}'
        AND LOWER(JSON_EXTRACT_SCALAR(additional_data, '$.Campaign')) = '${code}'
        AND email IS NOT NULL
    `);

    // ─── ECDI Leads: CourseMojo definition — lead_activity
    // Unnest lead_activity[], filter by campaign_key_1, DISTINCT email
    const ecdiLeads = runOne(`
      SELECT COUNT(DISTINCT la.email)
      FROM ${LA} la, UNNEST(la.lead_activity) a
      WHERE la.email IS NOT NULL
        AND a.campaign_key_1 LIKE '${EKEY}'
    `);

    // ─── ECDI Leads narrowed to this campaign code via additional_data if present
    // (lead_activity's nested a.additional_data may carry Campaign tag)
    const ecdiLeadsScoped = runOne(`
      SELECT COUNT(DISTINCT la.email)
      FROM ${LA} la, UNNEST(la.lead_activity) a
      WHERE la.email IS NOT NULL
        AND a.campaign_key_1 LIKE '${EKEY}'
        AND LOWER(JSON_EXTRACT_SCALAR(a.additional_data, '$.Campaign')) = '${code}'
    `);

    const [lu, ll, eu, el, els] = await Promise.all([legUeu, legLeads, ecdiUeuA, ecdiLeads, ecdiLeadsScoped]);
    return {
      campaign: label,
      legacy_ueu: lu,
      legacy_leads: ll,
      ecdi_ueu_coursemojo_def: eu,
      ecdi_leads_all_scope: ell(el),
      ecdi_leads_campaign_scope: ell(els),
    };
    function ell(v: number | null) { return v; }
  }));

  // ─── Totals across all campaigns (unfiltered ECDI) ───────────────────────
  const ecdiTotals = await Promise.all([
    runOne(`SELECT COUNT(DISTINCT email) FROM ${EV}
            WHERE JSON_EXTRACT_SCALAR(additional_data, '$.campaign_key_1') LIKE '${EKEY}'
              AND email IS NOT NULL`),
    runOne(`SELECT COUNT(DISTINCT la.email) FROM ${LA} la, UNNEST(la.lead_activity) a
            WHERE la.email IS NOT NULL AND a.campaign_key_1 LIKE '${EKEY}'`),
  ]);

  return NextResponse.json({
    per_campaign: perCampaign,
    ecdi_total_distinct: {
      ueu_coursemojo_def: ecdiTotals[0],
      leads: ecdiTotals[1],
    },
    notes: {
      legacy_ueu_def: "COUNT(DISTINCT sc.engaged_user) WHERE scoring_type='User' on prod_cbl_rightatschool_2025_scoring, scoped by sc.Abmi_Campaign",
      legacy_leads_def: "COUNT(DISTINCT sc.leads) on prod_cbl_rightatschool_2025_scoring, scoped by sc.Abmi_Campaign",
      ecdi_ueu_coursemojo_def: "COUNT(DISTINCT email) on email_event_datia WHERE campaign_key_1 LIKE '%11564.K12.GEN%' AND additional_data.$.Campaign = '<c#>'",
      ecdi_leads_all_scope: "lead_activity scoped by campaign_key_1 only — likely over-counts; sums leads across all RAS campaigns",
      ecdi_leads_campaign_scope: "lead_activity + additional_data.$.Campaign = '<c#>' — null if the nested additional_data field isn't present",
    },
  }, { headers: { "Cache-Control": "no-store" } });
}
