import { getDefaultCatalogDependencies } from "@/lib/catalog/dependencies";

import { createConnectionPatchHandler } from "./handler";

export const PATCH = createConnectionPatchHandler(getDefaultCatalogDependencies);
