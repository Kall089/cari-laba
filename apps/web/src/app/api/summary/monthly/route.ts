import { getDefaultMonthlyPerformanceDependencies } from "@/lib/performance/dependencies";

import { createMonthlyPerformanceGetHandler } from "./handler";

export const GET = createMonthlyPerformanceGetHandler(getDefaultMonthlyPerformanceDependencies);
