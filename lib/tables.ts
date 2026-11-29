/**
 * BigQuery table references for the Right At School dashboard.
 *
 * RAS lives on the DATIA ECDI data model: one dataset per table family.
 * Shared datasets (no per-client suffix), filtered by advertiser +
 * campaign_name pattern — same as Coursemojo / Brivo / Rethinked.
 *
 * Ecosystem Funnel ONLY ports Impressions / Clicks / CTR to ECDI
 * (ecdi_dashboard_campaign). Engaged Users + Leads stay on the legacy
 * per-client rollup (prod_cbl_rightatschool_2025_scoring) because
 * Terry wants the funnel's UEU + Leads to match the existing numbers
 * exactly — see app/api/funnel-data/route.ts for the rationale.
 */

const PROJECT = "prj-datia-prod-e530";

export const CLIENT_ID = 11564;

export const CLIENT_ADVERTISER = "RIGHTATSCHOOL";

export const CLIENT_CAMPAIGN_NAME_PATTERN = "%11564.k12.gen%";

export const CLIENT_LEAD_ACTIVITY_KEY_PATTERN = "%11564.K12.GEN%";

const t = (dataset: string, table: string) => `\`${PROJECT}.${dataset}.${table}\``;

export const DASHBOARD_CAMPAIGN_TABLE = t("stg_ecdi_dashboard", "ecdi_dashboard_campaign");
export const DASHBOARD_CAMPAIGN_FACT  = DASHBOARD_CAMPAIGN_TABLE;

export const LEAD_ACTIVITY_TABLE   = t("stg_ecdi_lead",   "ecdi_lead_activity");
export const EMAIL_EVENT_TABLE     = t("stg_ecdi_email",  "ecdi_email_event");
export const FACT_TABLE            = t("stg_ecdi_campaign_resource", "ecdi_campaign_resources");

/**
 * Legacy per-client rollup — still the source of truth for Engaged Users
 * and Leads on the Ecosystem Funnel (per Terry: exact-match current
 * numbers). Everything in the UI that reads scoring still points here.
 */
export const LEGACY_SCORING_TABLE =
  `\`${PROJECT}.df_gcp_campaign_cbl_prod.prod_cbl_rightatschool_2025_scoring\``;

/**
 * SQL fragment that scopes an `ecdi_dashboard_campaign` or
 * `ecdi_campaign_resources` query to RAS's advertiser AND the K12.GEN
 * campaign family. Begins with ` AND ` so it chains after `WHERE 1=1`.
 */
export const advertiserScope = (tableAlias = ""): string => {
  const prefix = tableAlias ? `${tableAlias}.` : "";
  return ` AND ${prefix}advertiser = '${CLIENT_ADVERTISER}' AND LOWER(${prefix}campaign_name) LIKE '${CLIENT_CAMPAIGN_NAME_PATTERN}'`;
};

/**
 * SQL fragment that narrows an ecdi_dashboard_campaign query to a single
 * RAS campaign by its C# short code (e.g. "C7"). The dropdown sends
 * "C7: July 2026 - December 2026"; caller extracts "C7" first.
 *
 * Current RAS campaign_name format (assumed, mirrors Coursemojo):
 *   ...11564.k12.gen_dt:YYYYMMDD-YYYYMMDD_C{N}
 * Matching with REGEXP_CONTAINS guards against C1 also matching C10+.
 */
export const campaignShortCodeScope = (shortCode: string, tableAlias = ""): string => {
  if (!shortCode) return "";
  const prefix = tableAlias ? `${tableAlias}.` : "";
  const safe = shortCode.replace(/[^A-Za-z0-9]/g, "");
  return ` AND REGEXP_CONTAINS(${prefix}campaign_name, r'_${safe}(?:$|[^0-9])')`;
};

/** Strip the "C7: July 2026 ..." label down to just "C7". */
export function campaignShortCode(campaignLabel: string): string {
  const m = campaignLabel.match(/^(C\d+)/);
  return m?.[1] ?? "";
}
