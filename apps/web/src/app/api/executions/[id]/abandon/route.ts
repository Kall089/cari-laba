import { getDefaultApprovalExecutionDependencies } from "@/lib/executions/dependencies";

import { createExecutionAbandonPostHandler } from "./handler";

export const POST = createExecutionAbandonPostHandler(getDefaultApprovalExecutionDependencies);
