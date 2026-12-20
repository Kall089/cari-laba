import { getDefaultAuthDependencies } from "@/lib/auth/actor-resolver";

import { createLoginPostHandler } from "./handler";

export const POST = createLoginPostHandler(getDefaultAuthDependencies);
