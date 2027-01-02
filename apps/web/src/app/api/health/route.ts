import { getDefaultHealthDependencies } from "@/lib/health/dependencies";

import { createHealthLivenessGetHandler } from "./handler";

export const GET = createHealthLivenessGetHandler(getDefaultHealthDependencies);
