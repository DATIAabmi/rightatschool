"use client";

import { createContext, useContext, useEffect, useState, ReactNode } from "react";
import { CampaignInfo, FALLBACK_CAMPAIGNS } from "@/lib/campaigns";

interface FilterState {
  dateStart: string;
  dateEnd: string;
  setDateStart: (d: string) => void;
  setDateEnd: (d: string) => void;
  metabaseDateRange: string | undefined;
  campaign: string[];
  setCampaign: (c: string[]) => void;
  /** Live campaign list (label + phase + dates + goals) sourced from
   *  stg_ecdi_campaign_resource.ecdi_campaign_resources_master via
   *  /api/campaigns. Falls back to FALLBACK_CAMPAIGNS until the fetch
   *  returns. Consumers should drive dropdowns and goal math off this
   *  list, not the static CAMPAIGNS import. */
  campaigns: CampaignInfo[];
  /** Campaign identifier (campaign_io, e.g. "11564.K12.GEN"). Matches the
   *  Stepping Stones "Segment" filter shape — a single-value dropdown that
   *  echoes the canonical client identifier. */
  identifier: string[];
  setIdentifier: (i: string[]) => void;
  district: string[];
  setDistrict: (d: string[]) => void;
  /** Creative asset names (engagement[].asset_name values). Empty = all. Not
   *  honored by Account Intelligence / Topic Insights / Intent Report, which
   *  are asset-agnostic. */
  asset: string[];
  setAsset: (a: string[]) => void;
  /** Increments each time resetAll() is called. Pages watch this to reset local state. */
  resetSignal: number;
  resetAll: () => void;
}

const FilterContext = createContext<FilterState>({
  dateStart: "",
  dateEnd: "",
  setDateStart: () => {},
  setDateEnd: () => {},
  metabaseDateRange: undefined,
  campaign: [],
  setCampaign: () => {},
  campaigns: FALLBACK_CAMPAIGNS,
  identifier: [],
  setIdentifier: () => {},
  district: [],
  setDistrict: () => {},
  asset: [],
  setAsset: () => {},
  resetSignal: 0,
  resetAll: () => {},
});

export function FilterProvider({ children }: { children: ReactNode }) {
  const [dateStart, setDateStart] = useState("");
  const [dateEnd, setDateEnd] = useState("");
  const [campaigns, setCampaigns] = useState<CampaignInfo[]>(FALLBACK_CAMPAIGNS);
  const [campaign, setCampaign] = useState<string[]>([FALLBACK_CAMPAIGNS[0].label]);
  const [identifier, setIdentifier] = useState<string[]>([]);
  const [district, setDistrict] = useState<string[]>([]);
  const [asset, setAsset] = useState<string[]>([]);
  const [resetSignal, setResetSignal] = useState(0);

  // Hydrate from the master resources table on first mount. If the fetch
  // fails we keep the fallback, so the dropdown is never empty.
  //
  // Migration keys on PHASE (C7), not the exact label string — the live
  // buildLabel can format a label slightly differently than the fallback
  // seed ("C7: Jul - December 2026" vs "C7: July 2026 - December 2026")
  // so a label-equality check would silently drop the previous C7
  // selection and switch to live[0] (the newest phase).
  //
  // When no previous selection survives, default to C7 (the current
  // flighted campaign) if present in the live list; otherwise the newest
  // phase.
  useEffect(() => {
    let cancelled = false;
    // Scope the campaigns feed to the selected identifier so switching
    // the Segment chip refetches the right phases + goals from
    // ecdi_campaign_resources. Empty identifier → server default.
    const url = identifier.length
      ? `/api/campaigns?identifier=${encodeURIComponent(identifier[0])}`
      : "/api/campaigns";
    fetch(url)
      .then((r) => r.json())
      .then((data: { campaigns?: CampaignInfo[] }) => {
        if (cancelled) return;
        const live = Array.isArray(data?.campaigns) ? data.campaigns : [];
        if (live.length === 0) return;
        setCampaigns(live);
        setCampaign((prev) => {
          if (prev.length === 0) return prev;
          const prevPhases = new Set(
            prev.map((l) => l.match(/^(C\d+)/)?.[1]).filter((p): p is string => !!p),
          );
          const kept = live.filter((c) => prevPhases.has(c.phase)).map((c) => c.label);
          if (kept.length > 0) return kept;
          const c7 = live.find((c) => c.phase === "C7");
          return [c7?.label ?? live[0].label];
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [identifier]);

  const metabaseDateRange =
    dateStart && dateEnd ? `${dateStart}~${dateEnd}` : undefined;

  function resetAll() {
    const c7 = campaigns.find((c) => c.phase === "C7");
    setCampaign([c7?.label ?? campaigns[0]?.label ?? FALLBACK_CAMPAIGNS[0].label]);
    setIdentifier([]);
    setDateStart("");
    setDateEnd("");
    setDistrict([]);
    setAsset([]);
    setResetSignal((s) => s + 1);
  }

  return (
    <FilterContext.Provider
      value={{ dateStart, dateEnd, setDateStart, setDateEnd, metabaseDateRange, campaign, setCampaign, campaigns, identifier, setIdentifier, district, setDistrict, asset, setAsset, resetSignal, resetAll }}
    >
      {children}
    </FilterContext.Provider>
  );
}

export function useFilter() {
  return useContext(FilterContext);
}
