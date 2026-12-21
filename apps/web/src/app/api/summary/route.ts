import { getDefaultProposalDependencies } from "@/lib/proposals/dependencies";

import { createSummaryGetHandler } from "./handler";

export const GET = createSummaryGetHandler(getDefaultProposalDependencies);
