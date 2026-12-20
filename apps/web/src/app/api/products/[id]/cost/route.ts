import { getDefaultCatalogDependencies } from "@/lib/catalog/dependencies";

import { createProductCostPatchHandler } from "./handler";

export const PATCH = createProductCostPatchHandler(getDefaultCatalogDependencies);
