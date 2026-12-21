import { getDefaultAgentDependencies } from "@/lib/agent/agent-dependencies";

import { createAgentRunEventsGetHandler } from "./handler";

export const GET = createAgentRunEventsGetHandler(getDefaultAgentDependencies);
