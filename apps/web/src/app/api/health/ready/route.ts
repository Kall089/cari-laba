import { getDefaultHealthDependencies } from "@/lib/health/dependencies";

import { createHealthReadinessGetHandler } from "./handler";

export const GET = createHealthReadinessGetHandler(getDefaultHealthDependencies);
