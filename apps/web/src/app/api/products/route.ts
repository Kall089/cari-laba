import { getDefaultCatalogDependencies } from "@/lib/catalog/dependencies";

import { createProductsGetHandler } from "./handler";

export const GET = createProductsGetHandler(getDefaultCatalogDependencies);
