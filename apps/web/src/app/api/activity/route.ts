import { getDefaultActivityDependencies } from "@/lib/activity/dependencies";

import { createActivityGetHandler } from "./handler";

export const GET = createActivityGetHandler(getDefaultActivityDependencies);
