import { getDefaultConsentDependencies } from "@/lib/consent/gemini-consent-service";

import { createConsentPostHandler } from "./handler";

export const POST = createConsentPostHandler(getDefaultConsentDependencies);
