/**
 * Campaign dropdown source-of-truth (type + static fallback).
 *
 * Runtime data comes from `stg_ecdi_campaign_resource.ecdi_campaign_resources_master`
 * via `/api/campaigns` → `fetchCampaignResources()` in [lib/campaignResources.ts].
 * The constants below are a seeded fallback used for SSR, for server routes
 * that still import CAMPAIGNS synchronously, and until the client's live
 * fetch returns. Keep them close to what the master table holds; drift here
 * won't break anything (FilterContext will override), but a bad default
 * flashes briefly on first paint.
 */

export interface CampaignInfo {
  /** UI label, e.g. "C7: July 2026 - December 2026". Used as the key
   *  the rest of the app keys campaign selection off. */
  label: string;
  /** Phase short code, e.g. "C7". */
  phase: string;
  /** ISO date (YYYY-MM-DD). Inclusive. */
  startDate: string;
  endDate: string;
  impressionGoal: number;
  leadGoal: number;
}

export const FALLBACK_CAMPAIGNS: CampaignInfo[] = [
  { label: "C7: July 2026 - December 2026", phase: "C7", startDate: "2026-07-01", endDate: "2026-12-31", impressionGoal: 1_200_000, leadGoal: 1_200 },
  { label: "C6: April - May 2026",          phase: "C6", startDate: "2026-04-15", endDate: "2026-05-31", impressionGoal:   300_000, leadGoal:   300 },
  { label: "C5: Nov 2025 - May 2026",       phase: "C5", startDate: "2025-11-19", endDate: "2026-05-31", impressionGoal: 1_025_000, leadGoal: 1_400 },
  { label: "C4: Aug - Sept 2025",           phase: "C4", startDate: "2025-08-29", endDate: "2025-09-30", impressionGoal:   345_000, leadGoal:   412 },
  { label: "C3: June 2025",                 phase: "C3", startDate: "2025-06-02", endDate: "2025-06-27", impressionGoal:   400_000, leadGoal:   410 },
  { label: "C2: May - June 2025",           phase: "C2", startDate: "2025-04-09", endDate: "2025-05-05", impressionGoal:   100_000, leadGoal:   100 },
  { label: "C1: April - May 2025",          phase: "C1", startDate: "2025-04-07", endDate: "2025-05-02", impressionGoal:   100_000, leadGoal:   100 },
];

/**
 * Canonical hand-curated label per phase code. The campaign resources
 * master table has no label column, and the shapes of the labels aren't
 * algorithmically regular ("C7: July 2026 - December 2026" names the year
 * twice, "C6: April - May 2026" names it once, "C4: Aug - Sept 2025" uses
 * short-month on both sides) — so Terry's canonical set lives here, keyed
 * by phase, and the live fetch uses this map when present.
 *
 * Fetcher falls through to `buildLabel` for any phase not in this map
 * (e.g. a newly shipped C8/C9 that hasn't been named yet) so the dropdown
 * still renders something readable.
 */
export const CANONICAL_PHASE_LABELS: Record<string, string> = Object.fromEntries(
  FALLBACK_CAMPAIGNS.map((c) => [c.phase, c.label]),
);

/** Labels only, for back-compat with routes/components that import CAMPAIGNS. */
export const CAMPAIGNS = FALLBACK_CAMPAIGNS.map((c) => c.label);

export const DEFAULT_CAMPAIGN = FALLBACK_CAMPAIGNS[0].label;

/** Strips the "C#: " prefix to get a display-friendly date range. */
export function campaignDateRange(campaign: string): string {
  return campaign.replace(/^C\d+:\s*/, "");
}

interface Goals {
  impressions: number;
  leads: number;
}

const DEFAULT_GOALS: Goals = { impressions: 300_000, leads: 300 };

/**
 * Goals for the selected campaign label(s), summed. Empty selection sums the
 * provided list (defaults to FALLBACK_CAMPAIGNS). Pass the live list from
 * `useFilter().campaigns` on the client so goals match what the dropdown
 * is showing, especially when the live fetch added/updated rows.
 */
export function campaignGoals(selected: string[], list: CampaignInfo[] = FALLBACK_CAMPAIGNS): Goals {
  const byLabel = new Map(list.map((c) => [c.label, c]));
  const labels = selected.length > 0 ? selected : list.map((c) => c.label);
  return labels.reduce(
    (acc, label) => {
      const g = byLabel.get(label);
      return {
        impressions: acc.impressions + (g?.impressionGoal ?? DEFAULT_GOALS.impressions),
        leads:       acc.leads       + (g?.leadGoal       ?? DEFAULT_GOALS.leads),
      };
    },
    { impressions: 0, leads: 0 }
  );
}
