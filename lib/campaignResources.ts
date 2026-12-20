import { CAMPAIGN_RESOURCES_TABLE } from "@/lib/tables";
import { CampaignInfo, CANONICAL_PHASE_LABELS, FALLBACK_CAMPAIGNS } from "@/lib/campaigns";

// Server-only. Queries the ECDI master campaign resources table for the
// RAS IO and returns the live campaign dropdown list (label, phase, dates,
// goals). Shape matches CampaignInfo so the client can use rows verbatim.
//
// Scope: campaign_io = '11564.K12.GEN' (per Terry's canonical filter —
// advertiser can drift between "RIGHT AT SCHOOL" and variants but the IO
// is stable across phases).

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL;
const API_KEY      = process.env.METABASE_ADMIN_API_KEY;
const DB_ID        = 34;

const CAMPAIGN_IO = "11564.K12.GEN";

// Cache in-process. Resources rarely change (new phase every few months),
// so one-hour TTL is fine. The /api/campaigns route also wraps this in
// cachedJson for CDN-level caching.
const CACHE_TTL_MS = 60 * 60 * 1000;
let cache: { at: number; rows: CampaignInfo[] } | null = null;

function monthLabel(iso: string): string {
  const d = new Date(iso + "T00:00:00Z");
  return d.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

/** Build the UI label from (phase, start, end) to match the legacy
 *  "C7: July 2026 - December 2026" shape. If start/end share a month,
 *  use "C3: June 2025"; if they span a year, use the full form. */
function buildLabel(phase: string, start: string, end: string): string {
  const s = new Date(start + "T00:00:00Z");
  const e = new Date(end   + "T00:00:00Z");
  const sameMonth = s.getUTCFullYear() === e.getUTCFullYear() && s.getUTCMonth() === e.getUTCMonth();
  if (sameMonth) return `${phase}: ${monthLabel(start)}`;
  const sameYear = s.getUTCFullYear() === e.getUTCFullYear();
  const sMonth = s.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const eMonth = e.toLocaleString("en-US", { month: "long",  timeZone: "UTC" });
  if (sameYear) return `${phase}: ${sMonth} - ${eMonth} ${e.getUTCFullYear()}`;
  return `${phase}: ${monthLabel(start)} - ${monthLabel(end)}`;
}

function normalizeIsoDate(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  // Metabase returns either "2026-07-01" or "2026-07-01T00:00:00Z"
  return s.slice(0, 10);
}

async function runSQL(sql: string): Promise<unknown[][]> {
  if (!METABASE_URL || !API_KEY) return [];
  const res = await fetch(`${METABASE_URL}/api/dataset`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
    body: JSON.stringify({
      database: DB_ID,
      type: "native",
      native: { query: sql },
      middleware: { "js-int-to-string?": true },
    }),
    cache: "no-store",
  });
  if (!res.ok) return [];
  const data = await res.json();
  return (data.data?.rows ?? []) as unknown[][];
}

export async function fetchCampaignResources(): Promise<CampaignInfo[]> {
  const now = Date.now();
  if (cache && now - cache.at < CACHE_TTL_MS) return cache.rows;

  const sql = `
    SELECT
      campaign_phase,
      campaign_start_date,
      campaign_end_date,
      impression_goal,
      lead_goal
    FROM ${CAMPAIGN_RESOURCES_TABLE}
    WHERE campaign_io = '${CAMPAIGN_IO}'
    ORDER BY campaign_start_date DESC
  `;
  const rows = await runSQL(sql);
  if (rows.length === 0) return FALLBACK_CAMPAIGNS;

  const parsed: CampaignInfo[] = rows
    .map((r): CampaignInfo | null => {
      const phase = String(r[0] ?? "").trim();
      const start = normalizeIsoDate(r[1]);
      const end   = normalizeIsoDate(r[2]);
      if (!phase || !start || !end) return null;
      return {
        phase,
        startDate: start,
        endDate: end,
        // Prefer the canonical hand-curated label per phase (Terry's
        // naming conventions aren't algorithmically regular). Only fall
        // through to buildLabel for phases that haven't been named yet.
        label: CANONICAL_PHASE_LABELS[phase] ?? buildLabel(phase, start, end),
        impressionGoal: Number(r[3] ?? 0) || 0,
        leadGoal:       Number(r[4] ?? 0) || 0,
      };
    })
    .filter((c): c is CampaignInfo => c !== null);

  cache = { at: now, rows: parsed };
  return parsed;
}
