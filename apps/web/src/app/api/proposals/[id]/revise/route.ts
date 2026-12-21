import { getDefaultProposalDependencies } from "@/lib/proposals/dependencies";

import { createProposalRevisePostHandler } from "./handler";

export const POST = createProposalRevisePostHandler(getDefaultProposalDependencies);
