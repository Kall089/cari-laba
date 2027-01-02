import { getDefaultAgentDependencies } from "@/lib/agent/agent-dependencies";

import { createAgentConversationDetailGetHandler } from "./handler";

export const GET = createAgentConversationDetailGetHandler(getDefaultAgentDependencies);
