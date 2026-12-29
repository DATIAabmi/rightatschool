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
 *
 * Switched to `%11564.K12.GEN%` on 2026-12-20 (Terry) — this is the canonical
 * identifier shared across email_event_datia, ecdi_lead_activity, bombora,
 * and now dashboard_campaign (previously dashboard_campaign used an
 * `io:rightatschool2025` tag; CourseMojo/Rethinked already use the K12.GEN
 * identifier so RAS is now aligned).
 */
export const CLIENT_CAMPAIGN_NAME_PATTERN = "%11564.K12.GEN%";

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
 * Campaign metadata source-of-truth. One row per (advertiser, market, phase):
 *
 *   campaign_resource_id | campaign_io    | campaign_phase | advertiser      | market | campaign_start_date | campaign_end_date | impression_goal | lead_goal
 *   11564.K12.GEN-C7     | 11564.K12.GEN  | C7             | RIGHT AT SCHOOL | K12    | 2026-07-01          | 2026-12-31        | 600000          | 600
 *
 * Used by `/api/campaigns` to build the campaign dropdown (label + date
 * window + goals) at runtime, so the UI no longer carries hardcoded
 * CAMPAIGNS / CAMPAIGN_GOALS lists that silently drift from reality.
 */
export const CAMPAIGN_RESOURCES_TABLE = t("stg_ecdi_campaign_resource", "ecdi_campaign_resources_master");

/**
 * Per-phase campaign resource row — one per `11564.K12.GEN-C<N>` — with
 * the `ad_set` nested array holding the `resource_id`s that scope rows on
 * `ecdi_dashboard_campaign.ad_set_id`. Also carries the phase's
 * campaign_start_date / campaign_end_date, which is the correct date
 * window for the dashboard-level date BETWEEN filter (per Terry
 * 2026-12-20). This is the canonical scope for Ecosystem / Content
 * Insights metrics — advertiser + campaign_name LIKE was retired.
 */
export const CAMPAIGN_RESOURCES_SCOPED_TABLE = t("stg_ecdi_campaign_resource", "ecdi_campaign_resources");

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

/**
 * ECDI email event stream (same shape as `email_event_datia` but the newer
 * cross-client table — one row per per-recipient email_event). Used by the
 * Unique Engaged Users tool's Part 3.
 */
export const EMAIL_EVENT_ECDI_TABLE = t("stg_ecdi_email", "ecdi_email_event");

/**
 * Per-page web activity stream. Carries `page_path` + `device_id` per hit.
 * Used by the Unique Engaged Users tool to match anonymous landing-page
 * visitors to known users via device_id → ecdi_user_alias.
 */
export const WEB_ACTIVITY_TABLE = t("stg_ecdi_web", "ecdi_web_activity");

/**
 * Identity graph. Each row is a known/unknown user with a nested array of
 * device_ids they've been seen on. Used by the Unique Engaged Users tool
 * (Part 2 device match + Part 3 @datiak12.io exclusion).
 */
export const USER_ALIAS_TABLE = t("stg_ecdi_user", "ecdi_user_alias");

/**
 * Per-phase RAS landing-page paths, keyed by phase code (C1..C8…).
 *
 * Powers Part 2 of the Unique Engaged Users SQL: anonymous landing-page
 * visitors matched to known users via device_id. Add new phase pages here
 * as campaigns launch; the no-phase (multi-campaign rollup) branch takes
 * the union of every value.
 */
export const CAMPAIGN_WEB_PAGE_PATHS: Record<string, string[]> = {
  C7: ["/rightatschoolc7asset7", "/rightatschoolc7"],
  C8: ["/valleystreamsuccessstoryrasc8"],
};

/** Returns the lowercase page_path list for a phase, or the union when phase is empty / unknown. */
export function campaignWebPagePaths(phase: string): string[] {
  const upper = phase.trim().toUpperCase();
  const own = CAMPAIGN_WEB_PAGE_PATHS[upper];
  if (own && own.length) return own.map((p) => p.toLowerCase());
  const all = Object.values(CAMPAIGN_WEB_PAGE_PATHS).flat();
  return Array.from(new Set(all.map((p) => p.toLowerCase())));
}

/**
 * LiveLens per-event stream. Carries newer Bombora topic + engagement data
 * that hasn't landed in the bulk GCS dump yet. Row has an `additional_data`
 * JSON blob keyed on $.Topic_Name / $.Composite_Score / $.Domain / $.State /
 * $.Company and $.campaign_key_1 / $.campaign_key_2 / own event_date column.
 */
export const LIVELENS_EVENTS_TABLE = t("stg_ecdi_livelens", "ecdi_livelens_events");

/**
 * Newer source-split livelens streams (2026-12-28 pipeline overhaul).
 * One table per event source, cleaner column shapes than the mixed
 * `ecdi_livelens_events`. Call-site migration pending — switch per tab
 * once each query is verified against the current ECDI queries.
 */
export const LIVELENS_LEAD_ACTIVITY_TABLE    = t("stg_ecdi_livelens", "livelens_event_lead_activity");
export const LIVELENS_EMAIL_DATIA_TABLE      = t("stg_ecdi_livelens", "livelens_event_email_datia");
export const LIVELENS_EXPERIENCE_DATIA_TABLE = t("stg_ecdi_livelens", "livelens_event_experience_datia");
export const LIVELENS_BOMBORA_TOPICS_TABLE   = t("stg_ecdi_livelens", "livelens_event_bombora_topics");
export const LIVELENS_WEB_TABLE              = t("stg_ecdi_livelens", "livelens_event_web");
export const LIVELENS_SCORING_RUBRIC_TABLE   = t("stg_ecdi_livelens", "ecdi_livelens_scoring_rubric");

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
/**
 * RAS-specific experience detail with `custom_experience_fields` JSON column
 * (holds account_id, Domain, etc.) and scope via `additional_data.campaign_key_1`.
 * Used by the Engaged Users By District breakdown.
 */
export const EXPERIENCE_DETAIL_EBCG_TABLE = t("stg_ecdi_experience", "experience_detail_ebcg");
export const BOMBORA_TOPICS_TABLE       = t("stg_bombora",         "stg_bombora_topics_gcs");

/**
 * New (2026-12-28) cross-client scoring tables. ECDI replacement for the
 * legacy per-client `prod_cbl_<client>_<year>_scoring` table.
 *
 *   ecdi_scoring_engagement_flatten: one row per (user_id, score_timestamp)
 *     with `scoring_engagement_email_open_final` / `_click_final` /
 *     `_webactivity_final` (INT64 counts). No advertiser/campaign_io
 *     column — join via user_id → ecdi_user_alias.email →
 *     ecdi_lead_activity.email to scope to RAS.
 *
 *   Component feeders (scoring_engagement_email_{open,click} +
 *   scoring_engagement_webactivity) exposed for debugging / per-channel
 *   drill-ins that the flatten rolls up.
 *
 * Migration plan:
 *   1. q405-data Score Trend — swap the LEGACY_SCORING_TABLE join to
 *      SCORING_ENGAGEMENT_FLATTEN_TABLE after joining through
 *      ecdi_user_alias + ecdi_lead_activity for RAS scope.
 *   2. Per-channel engagement drilldowns on Persona / Content Insights
 *      can use the three component tables directly.
 * The legacy prod_cbl_rightatschool_2025_scoring stays in place today;
 * migrate tab-by-tab once each query is verified against current output.
 */
export const SCORING_ENGAGEMENT_FLATTEN_TABLE        = t("stg_ecdi_scoring", "ecdi_scoring_engagement_flatten");
export const SCORING_ENGAGEMENT_EMAIL_OPEN_TABLE     = t("stg_ecdi_scoring", "scoring_engagement_email_open");
export const SCORING_ENGAGEMENT_EMAIL_CLICK_TABLE    = t("stg_ecdi_scoring", "scoring_engagement_email_click");
export const SCORING_ENGAGEMENT_WEBACTIVITY_TABLE    = t("stg_ecdi_scoring", "scoring_engagement_webactivity");

/**
 * New (2026-12-29) dashboard-performance staging table. Per-ad_id
 * per-date rollup of impressions / clicks / spend / email opens etc.
 * NO `advertiser` or `campaign_name` column — join via `ad_id` through
 * `ecdi_campaign_resources` (ad[].resource_id) to get RAS scope.
 *
 * Call-site migration deferred: every current dashboard_campaign query
 * filters on `advertiser = 'RIGHT AT SCHOOL' AND LOWER(campaign_name)
 * LIKE …` directly on the fact; moving to this staging table requires
 * each query to grow a CTE that resolves ad_id → advertiser first.
 */
export const DASHBOARD_CAMPAIGN_PERFORMANCE_TABLE = t("stg_ecdi_dashboard", "stg_ecdi_dashboard_campaign_performance");

export const SIGNALS_TITLE_PATTERN      = "%11564.K12.GEN%";
export const BOMBORA_CAMPAIGN_IO        = "11564.K12.GEN";

/** Legacy table — kept ONLY for Score Trend column on q405 (no ECDI equivalent) */
export const LEGACY_SCORING_TABLE =
  `\`${PROJECT}.df_gcp_campaign_cbl_prod.prod_cbl_rightatschool_2025_scoring\``;

/**
 * RAS AI Signals sheet — a raw Google Sheet (articles, bids/RFPs, school
 * board minutes) synced into BigQuery. It is NOT part of the ECDI model
 * (every dashboard has its own sheet), so it stays here as-is.
 *
 * Columns used by Intent Report: organization, domain, state, campaign,
 * date, category, keywords, source, source_link, signal_analysis,
 * source_text, strength.
 */
export const SIGNALS_SHEET_TABLE =
  `\`${PROJECT}.raw_google_sheet.raw_ebcg_right_at_schools_2025\``;

/**
 * SQL fragment to scope an `ecdi_dashboard_campaign` query to RAS rows.
 * Begins with ` AND ` so it chains after `WHERE 1=1`.
 */
export const advertiserScope = (): string =>
  ` AND advertiser = '${CLIENT_ADVERTISER}' AND LOWER(campaign_name) LIKE '${CLIENT_CAMPAIGN_NAME_PATTERN.toLowerCase()}'`;

/**
 * Builds the canonical ad_set_id scope for an `ecdi_dashboard_campaign`
 * query narrowed to a single RAS phase (Terry's 2026-12-20 directive).
 *
 * For a phase like "C7" it emits CTEs that read
 * `ecdi_campaign_resources` where `campaign_resource_id =
 * '11564.K12.GEN-C7'`, unnest the `ad_set[]` array, and expose the phase's
 * `campaign_start_date` / `campaign_end_date`. The caller then filters
 * dashboard_campaign rows to those ad_set_ids and that date window.
 *
 * Returns `{ ctes: "", where: "" }` when phase is unknown — caller falls
 * back to the broad `advertiserScope()` + `CLIENT_CAMPAIGN_NAME_PATTERN`
 * scope so multi-phase rollups still work.
 *
 * Usage pattern:
 *   const { ctes, where } = rasAdSetScope(phase, "c");  // c = table alias
 *   const sql = `${ctes} SELECT ... FROM ${DASHBOARD_CAMPAIGN_FACT} c WHERE 1=1 ${where}`;
 */
export interface AdSetScope {
  /** `WITH ... AS (...)` preamble, empty string when no phase. */
  ctes: string;
  /** `AND ...` WHERE fragment, empty string when no phase. */
  where: string;
}
export function rasAdSetScope(phase: string, tableAlias: string = ""): AdSetScope {
  const upper = phase.trim().toUpperCase();
  if (!/^C\d+$/.test(upper)) return { ctes: "", where: "" };
  const resourceId = `11564.K12.GEN-${upper}`;
  const prefix = tableAlias ? `${tableAlias}.` : "";
  const ctes = `WITH phase_resource AS (
    SELECT campaign_start_date, campaign_end_date, ad_set
    FROM ${CAMPAIGN_RESOURCES_SCOPED_TABLE}
    WHERE campaign_resource_id = '${resourceId}'
    LIMIT 1
  ),
  phase_ad_set_ids AS (
    SELECT ads.resource_id AS id
    FROM phase_resource, UNNEST(ad_set) ads
  )`;
  const where = ` AND ${prefix}ad_set_id IN (SELECT id FROM phase_ad_set_ids)
    AND ${prefix}date BETWEEN (SELECT campaign_start_date FROM phase_resource)
                          AND (SELECT campaign_end_date   FROM phase_resource)`;
  return { ctes, where };
}

/** Extract phase code ("C7") from a UI campaign label; returns "" when unknown. */
export function campaignPhase(label: string): string {
  return label.match(/^(C\d+)/i)?.[1]?.toUpperCase() ?? "";
}

/**
 * SQL fragment that narrows by a specific RAS campaign (from the UI
 * dropdown label like "C7: July 2026 - December 2026").
 *
 * Keys the lookup on the phase code extracted from the label ("C7"),
 * NOT the full label string. The live `/api/campaigns` fetch generates
 * labels via `buildLabel` which can format slightly differently from
 * the fallback seed ("C7: Jul - December 2026" vs "C7: July 2026 -
 * December 2026"), and keying on the full label silently dropped the
 * filter — the query then summed every RAS campaign under what the UI
 * presented as a single-campaign tile.
 *
 * Returns "" when the phase code isn't mapped — caller should treat
 * that as "no filter" / return nulls.
 */
export const campaignNameFilter = (label: string): string => {
  const phase = label.match(/^(C\d+)/i)?.[1]?.toUpperCase();
  if (!phase) return "";
  const pattern = CAMPAIGN_PHASE_FILTERS[phase];
  if (!pattern) return "";
  return ` AND LOWER(campaign_name) LIKE '${pattern.toLowerCase()}'`;
};

/**
 * SQL expression that evaluates a dashboard_campaign row's campaign_name
 * back to its C# short-code label ("C1".."C7"). Used by Content Insights
 * (q205) so the per-asset Campaign column can STRING_AGG a human label
 * from the LIKE-pattern-matched campaign_name.
 */
export const CAMPAIGN_PHASE_FILTERS: Record<string, string> = Object.fromEntries(
  Object.entries(CAMPAIGN_NAME_FILTERS)
    .map(([label, pattern]): [string, string] | null => {
      const phase = label.match(/^(C\d+)/)?.[1];
      return phase && pattern ? [phase, pattern] : null;
    })
    .filter((e): e is [string, string] => e !== null),
);

/** SQL predicate on `campaign_name` for a single C# phase. "" when unknown. */
export const campaignPhaseFilter = (phase: string): string => {
  const pattern = CAMPAIGN_PHASE_FILTERS[phase.toUpperCase()];
  if (!pattern) return "";
  return ` AND LOWER(campaign_name) LIKE '${pattern.toLowerCase()}'`;
};

export const campaignNameToPhaseExpr = (columnExpr: string): string => {
  const whens = Object.entries(CAMPAIGN_NAME_FILTERS)
    .filter(([, pattern]) => pattern !== "")
    .map(([label, pattern]) => {
      const phase = label.match(/^(C\d+)/)?.[1] ?? label;
      return `WHEN LOWER(${columnExpr}) LIKE '${pattern.toLowerCase()}' THEN '${phase}'`;
    })
    .join("\n    ");
  return `CASE\n    ${whens}\n    ELSE NULL\n  END`;
};
