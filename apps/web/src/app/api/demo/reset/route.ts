import { getDefaultDemoResetDependencies } from "@/lib/demo-reset/dependencies";

import { createDemoResetPostHandler } from "./handler";

export const POST = createDemoResetPostHandler(getDefaultDemoResetDependencies);
