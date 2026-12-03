/**
 * BigQuery table references for the Right At School dashboard.
 *
 * RAS on the DATIA ECDI data model — shared datasets, scoped by
 * advertiser + campaign_name LIKE pattern, same shape as Coursemojo /
 * Brivo / Rethinked.
 *
 * Ecosystem Insights (home tab) uses this file for:
 *   - Impressions / Clicks / CTR → stg_ecdi_dashboard.ecdi_dashboard_campaign
 *   - Engagements                → ad clicks (above) + stg_ecdi_email.email_event_datia
 *   - Engaged Users              → stg_ecdi_email.email_event_datia (DISTINCT email)
 *   - Leads                      → stg_ecdi_lead.ecdi_lead_activity (DISTINCT la.email)
 *   - Channel pie                → stg_ecdi_dashboard.ecdi_dashboard_campaign + email_event_datia
 */

const PROJECT = "prj-datia-prod-e530";

export const CLIENT_ID = 11564;

/** Exact advertiser string on ecdi_dashboard_campaign — WITH spaces. */
export const CLIENT_ADVERTISER = "RIGHT AT SCHOOL";

/**
 * SQL LIKE pattern for the RAS IO on `ecdi_dashboard_campaign.campaign_name`.
 * Confirmed 2026-11-29 via /api/debug-ecdi: every RAS row has
 * `io:rightatschool2025` in the campaign_name (NOT the 11564.k12.gen pattern
 * CourseMojo/Rethinked use).
 */
export const CLIENT_CAMPAIGN_NAME_PATTERN = "%rightatschool2025%";

/**
 * UI campaign label → `campaign_name` LIKE pattern mapping.
 * Verified 2026-11-29 against /api/debug-ecdi. The ECDI campaign_name has no
 * single stable "_C{N}" suffix for every campaign; C4/C6 only carry a date
 * range, so we match on the dt:… window for those.
 *
 * C1 doesn't have a clear ECDI row — leave empty for now. If the UI user
 * picks C1 we fall through to no-filter (NULL totals) rather than returning
 * someone else's data by accident.
 */
export const CAMPAIGN_NAME_FILTERS: Record<string, string> = {
  "C7: July 2026 - December 2026": "%20260706-20270630%",
  "C6: April - May 2026":          "%20260415-20260531%",
  "C5: Nov 2025 - May 2026":       "%20251119-20260430%",
  "C4: Aug - Sept 2025":           "%20250829-20250930%",
  "C3: June 2025":                 "%rightatschool2025_c3%",
  "C2: May - June 2025":           "%20250409-20250505%",
  "C1: April - May 2025":          "",
};

const t = (dataset: string, table: string) => `\`${PROJECT}.${dataset}.${table}\``;

export const DASHBOARD_CAMPAIGN_TABLE = t("stg_ecdi_dashboard", "ecdi_dashboard_campaign");
export const DASHBOARD_CAMPAIGN_FACT  = DASHBOARD_CAMPAIGN_TABLE;

/**
 * Per-recipient email event stream. `om_email_opens` doesn't carry RAS data
 * on `ecdi_dashboard_campaign`, so email engagement comes from here instead.
 * Every RAS row is tagged with `campaign_key_1` =
 *   "DATIA K12 | Right at School | 2025 | 11564.K12.GEN | Blueprint Doc"
 * and `additional_data.$.Campaign` carries the lowercase short code
 * (`c1`…`c7`) used to narrow per-UI-campaign.
 */
export const EMAIL_EVENT_DATIA_TABLE = t("stg_ecdi_email", "email_event_datia");
export const EMAIL_EVENT_KEY_PATTERN  = "%11564.K12.GEN%";

/** Extract the lowercase short code ("c7") from a UI campaign label. */
export function campaignShortCodeLower(label: string): string {
  const m = label.match(/^(C\d+)/);
  return m ? m[1].toLowerCase() : "";
}

/**
 * Per-lead activity stream. UEU and Leads on the Ecosystem Funnel are
 * ported off `prod_cbl_rightatschool_2025_scoring` onto this table
 * (verified 2026-11-29: Leads match legacy 100%, UEU within ±1 across
 * six campaigns; C5 shifts by 81 users / −0.9%).
 *
 * Per-UI-campaign narrowing uses `lead_activity[].campaign_key_2`, which
 * holds the lowercase short code (`c1`…`c7`).
 */
export const LEAD_ACTIVITY_TABLE = t("stg_ecdi_lead", "ecdi_lead_activity");

/**
 * Account / signals / bombora tables used by the ECDI Engaged Users By
 * District port (/api/q405-data-ecdi). Same shape as CourseMojo / Brivo /
 * Rethinked. Scope keys for RAS:
 *   - firmographic: join via lead_activity email domains (no scope column)
 *   - experience_detail: WHERE custom_spreadsheet_title LIKE '%11564.K12.GEN%'
 *       narrow per-campaign via custom_Campaign IN ('C1'..'C7')
 *   - bombora: WHERE UPPER(campaign_io) = '11564.K12.GEN'
 */
export const ACCOUNT_FIRMOGRAPHIC_TABLE = t("stg_ecdi_account",    "ecdi_account_firmographic_flatten");
export const EXPERIENCE_DETAIL_TABLE    = t("stg_ecdi_experience", "ecdi_experience_detail");
export const BOMBORA_TOPICS_TABLE       = t("stg_bombora",         "stg_bombora_topics_gcs");

export const SIGNALS_TITLE_PATTERN      = "%11564.K12.GEN%";
export const BOMBORA_CAMPAIGN_IO        = "11564.K12.GEN";

/** Legacy table — kept ONLY for Score Trend column on q405 (no ECDI equivalent) */
export const LEGACY_SCORING_TABLE =
  `\`${PROJECT}.df_gcp_campaign_cbl_prod.prod_cbl_rightatschool_2025_scoring\``;

/**
 * SQL fragment to scope an `ecdi_dashboard_campaign` query to RAS rows.
 * Begins with ` AND ` so it chains after `WHERE 1=1`.
 */
export const advertiserScope = (): string =>
  ` AND advertiser = '${CLIENT_ADVERTISER}' AND LOWER(campaign_name) LIKE '${CLIENT_CAMPAIGN_NAME_PATTERN.toLowerCase()}'`;

/**
 * SQL fragment that narrows by a specific RAS campaign (from the UI dropdown
 * label like "C7: July 2026 - December 2026"). Returns "" if the label isn't
 * mapped — caller should treat that as "no filter" / return nulls.
 */
export const campaignNameFilter = (label: string): string => {
  const pattern = CAMPAIGN_NAME_FILTERS[label];
  if (!pattern) return "";
  return ` AND LOWER(campaign_name) LIKE '${pattern.toLowerCase()}'`;
};
