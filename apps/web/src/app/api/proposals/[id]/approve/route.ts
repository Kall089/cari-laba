import { getDefaultApprovalExecutionDependencies } from "@/lib/executions/dependencies";

import { createProposalApprovePostHandler } from "./handler";

export const POST = createProposalApprovePostHandler(getDefaultApprovalExecutionDependencies);
