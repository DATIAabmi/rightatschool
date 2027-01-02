import { CAMPAIGN_RESOURCES_SCOPED_TABLE } from "@/lib/tables";
import { CampaignInfo, CANONICAL_PHASE_LABELS, FALLBACK_CAMPAIGNS } from "@/lib/campaigns";

// Server-only. Queries ecdi_campaign_resources (per Terry 2026-12-29 —
// swapped off the _master view) for the live campaign dropdown: label,
// dates, and per-phase impression/lead goals. Shape matches CampaignInfo
// so the client can use rows verbatim.
//
// Identifier is passed in dynamically so the same pipeline works for any
// Mamba client — the Segment dropdown feeds a raw or aliased campaign_io,
// resolveIdentifier() normalises it, and the SQL uses
// `campaign_resource_id LIKE '{id}-%'`.

const METABASE_URL = process.env.NEXT_PUBLIC_METABASE_URL;
const API_KEY      = process.env.METABASE_ADMIN_API_KEY;
const DB_ID        = 34;

const DEFAULT_IDENTIFIER = "11564.K12.GEN";

// Reverse of the display aliases in app/api/filter-search/route.ts. Kept
// local to avoid an app → lib import cycle.
const IDENTIFIER_REVERSE_ALIASES: Record<string, string> = {
  "rightatschool2025": "11564.K12.GEN",
};

export function resolveIdentifier(input: string | null | undefined): string {
  const raw = (input ?? "").trim();
  if (!raw) return DEFAULT_IDENTIFIER;
  return IDENTIFIER_REVERSE_ALIASES[raw] ?? raw;
}

// Cache per-identifier so changing the Segment chip doesn't thrash BigQuery.
// Resources rarely change (new phase every few months) → one-hour TTL is fine.
const CACHE_TTL_MS = 60 * 60 * 1000;
const cacheByIdentifier = new Map<string, { at: number; rows: CampaignInfo[] }>();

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

function sqlStr(v: string): string {
  return `'${v.replace(/'/g, "\\'")}'`;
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

export async function fetchCampaignResources(identifier?: string): Promise<CampaignInfo[]> {
  const id = resolveIdentifier(identifier);
  const now = Date.now();
  const cached = cacheByIdentifier.get(id);
  if (cached && now - cached.at < CACHE_TTL_MS) return cached.rows;

  // Per Terry 2027-01-02: scope by `campaign_resource_id LIKE '<id>-%'`
  // instead of `campaign_io =`. Some phase rows (e.g. 11564.K12.GEN-C7)
  // have a drifted or empty campaign_io value and were being dropped from
  // the dropdown. Matching on the resource_id prefix picks up every
  // '<id>-C<N>' row directly. The trailing hyphen guards against sibling
  // IOs that share a prefix ('11564.K12.GEN' vs '11564.K12.GEN2'). GROUP
  // BY campaign_phase still collapses duplicate ad_set rows per phase.
  const sql = `
    SELECT
      campaign_phase,
      MIN(DATE(campaign_start_date)) AS campaign_start_date,
      MAX(DATE(campaign_end_date))   AS campaign_end_date,
      MAX(SAFE_CAST(impression_goal AS INT64)) AS impression_goal,
      MAX(SAFE_CAST(lead_goal AS INT64))       AS lead_goal
    FROM ${CAMPAIGN_RESOURCES_SCOPED_TABLE}
    WHERE campaign_resource_id LIKE ${sqlStr(id + "-%")}
    GROUP BY campaign_phase
    ORDER BY MIN(DATE(campaign_start_date)) DESC
  `;
  const rows = await runSQL(sql);
  if (rows.length === 0) return FALLBACK_CAMPAIGNS;

  // Column order matches the SELECT above:
  //   0 campaign_phase | 1 campaign_start_date | 2 campaign_end_date
  //   3 impression_goal | 4 lead_goal
  const parsed: CampaignInfo[] = rows
    .map((r): CampaignInfo | null => {
      const phase = String(r[0] ?? "").trim().toUpperCase();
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

  cacheByIdentifier.set(id, { at: now, rows: parsed });
  return parsed;
}
