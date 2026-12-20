import { cachedJson } from "@/lib/apiCache";
import { fetchCampaignResources } from "@/lib/campaignResources";
import { FALLBACK_CAMPAIGNS } from "@/lib/campaigns";

export const maxDuration = 30;

// Returns the live campaign dropdown list, sourced from
// stg_ecdi_campaign_resource.ecdi_campaign_resources_master filtered to
// campaign_io = '11564.K12.GEN'. Shape: CampaignInfo[], newest-first.
// Falls back to the seeded FALLBACK_CAMPAIGNS if the Metabase call fails,
// so the dropdown is never empty.
export async function GET() {
  try {
    const campaigns = await fetchCampaignResources();
    return cachedJson({ campaigns });
  } catch {
    return cachedJson({ campaigns: FALLBACK_CAMPAIGNS });
  }
}
