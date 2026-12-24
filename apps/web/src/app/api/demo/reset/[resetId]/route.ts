import { getDefaultDemoResetDependencies } from "@/lib/demo-reset/dependencies";

import { createDemoResetStatusGetHandler } from "./handler";

export const GET = createDemoResetStatusGetHandler(getDefaultDemoResetDependencies);
