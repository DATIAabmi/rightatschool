import { NextRequest } from "next/server";
import { cachedJson } from "@/lib/apiCache";
import { fetchCampaignResources } from "@/lib/campaignResources";
import { FALLBACK_CAMPAIGNS } from "@/lib/campaigns";

export const maxDuration = 30;

// Returns the live campaign dropdown list (label + date window + goals),
// sourced from stg_ecdi_campaign_resource.ecdi_campaign_resources filtered
// to `campaign_resource_id LIKE '{identifier}-%'`. The identifier param
// accepts either the raw campaign_io ("11564.K12.GEN") or its display
// alias ("rightatschool2025"); resolveIdentifier() normalises both. Omit
// to fall back to the default RAS identifier.
//
// Shape: CampaignInfo[], newest-first. Falls back to FALLBACK_CAMPAIGNS
// if the Metabase call fails, so the dropdown is never empty.
export async function GET(req: NextRequest) {
  try {
    const identifier = req.nextUrl.searchParams.get("identifier") ?? "";
    const campaigns = await fetchCampaignResources(identifier);
    return cachedJson({ campaigns });
  } catch {
    return cachedJson({ campaigns: FALLBACK_CAMPAIGNS });
  }
}
