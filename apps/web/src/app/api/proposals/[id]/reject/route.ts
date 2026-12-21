import { getDefaultProposalDependencies } from "@/lib/proposals/dependencies";

import { createProposalRejectPostHandler } from "./handler";

export const POST = createProposalRejectPostHandler(getDefaultProposalDependencies);
