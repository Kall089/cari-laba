import { getDefaultAgentDependencies } from "@/lib/agent/agent-dependencies";

import { createAgentRunsPostHandler } from "./handler";

export const POST = createAgentRunsPostHandler(getDefaultAgentDependencies);
