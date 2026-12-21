import { getDefaultAuthDependencies } from "@/lib/auth/actor-resolver";

import { createMeGetHandler } from "./handler";

export const GET = createMeGetHandler(getDefaultAuthDependencies);
