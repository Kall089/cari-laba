import { getDefaultCatalogDependencies } from "@/lib/catalog/dependencies";

import { createConnectionsGetHandler } from "./handler";

export const GET = createConnectionsGetHandler(getDefaultCatalogDependencies);
