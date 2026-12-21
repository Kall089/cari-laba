import { getDefaultApprovalExecutionDependencies } from "@/lib/executions/dependencies";

import { createExecutionRetryPostHandler } from "./handler";

export const POST = createExecutionRetryPostHandler(getDefaultApprovalExecutionDependencies);
