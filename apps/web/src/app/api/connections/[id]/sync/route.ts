import { getDefaultCatalogDependencies } from "@/lib/catalog/dependencies";

import { createConnectionSyncPostHandler } from "./handler";

export const POST = createConnectionSyncPostHandler(getDefaultCatalogDependencies);
