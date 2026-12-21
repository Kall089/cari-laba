import { getDefaultProposalDependencies } from "@/lib/proposals/dependencies";

import { createProposalDetailGetHandler } from "./handler";

export const GET = createProposalDetailGetHandler(getDefaultProposalDependencies);
