import { getDefaultAuthDependencies } from "@/lib/auth/actor-resolver";

import { createLogoutPostHandler } from "./handler";

export const POST = createLogoutPostHandler(getDefaultAuthDependencies);
