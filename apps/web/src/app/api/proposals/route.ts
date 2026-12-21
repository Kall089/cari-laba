import { getDefaultProposalDependencies } from "@/lib/proposals/dependencies";

import { createProposalsGetHandler } from "./handler";

export const GET = createProposalsGetHandler(getDefaultProposalDependencies);
