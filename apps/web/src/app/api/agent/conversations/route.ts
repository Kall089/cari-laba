import { getDefaultAgentDependencies } from "@/lib/agent/agent-dependencies";

import { createAgentConversationsGetHandler } from "./handler";

export const GET = createAgentConversationsGetHandler(getDefaultAgentDependencies);
