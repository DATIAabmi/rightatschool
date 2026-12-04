"use client";

import { createContext, useContext, useState, ReactNode } from "react";
import { CAMPAIGNS } from "@/lib/campaigns";

interface FilterState {
  dateStart: string;
  dateEnd: string;
  setDateStart: (d: string) => void;
  setDateEnd: (d: string) => void;
  metabaseDateRange: string | undefined;
  campaign: string[];
  setCampaign: (c: string[]) => void;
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
  const [campaign, setCampaign] = useState<string[]>([CAMPAIGNS[0]]);
  const [identifier, setIdentifier] = useState<string[]>([]);
  const [district, setDistrict] = useState<string[]>([]);
  const [asset, setAsset] = useState<string[]>([]);
  const [resetSignal, setResetSignal] = useState(0);

  const metabaseDateRange =
    dateStart && dateEnd ? `${dateStart}~${dateEnd}` : undefined;

  function resetAll() {
    setCampaign([CAMPAIGNS[0]]);
    setIdentifier([]);
    setDateStart("");
    setDateEnd("");
    setDistrict([]);
    setAsset([]);
    setResetSignal((s) => s + 1);
  }

  return (
    <FilterContext.Provider
      value={{ dateStart, dateEnd, setDateStart, setDateEnd, metabaseDateRange, campaign, setCampaign, identifier, setIdentifier, district, setDistrict, asset, setAsset, resetSignal, resetAll }}
    >
      {children}
    </FilterContext.Provider>
  );
}

export function useFilter() {
  return useContext(FilterContext);
}
