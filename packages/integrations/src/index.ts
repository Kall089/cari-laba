export type {
  IntegrationCallContext,
  ListMarketplaceProductsResult,
  MarketplaceAdapter,
  NormalizedMarketplaceProduct,
  ObservedPrice,
  PriceWriteResult,
  ResetReadBackVerificationResult,
  ResetSimulatorWorkspaceInput,
  ResetSimulatorWorkspaceResult,
  SetSimulatorFaultInput,
  SetSimulatorFaultResult,
  SimulatorControlAdapter,
  UpdatePriceRequest,
} from "./contracts/adapter";

export {
  INTEGRATION_ERROR_CODES,
  IntegrationError,
  isIntegrationError,
  mapIntegrationErrorToAppError,
  redactSensitiveText,
  type IntegrationConflictReason,
  type IntegrationErrorCode,
  type IntegrationRetryHint,
  type NormalizedIntegrationError,
} from "./contracts/errors";

export {
  assertRealMarketplaceWriteDisabled,
  fromSimulatorWireProvider,
  SIMULATOR_MVP_CAPABILITIES,
  toSimulatorWireProvider,
  type SimulatorWireProvider,
} from "./providers/provider-routing";

export { loadSimulatorClientConfig, type SimulatorClientConfig } from "./simulator/config";

export {
  assertSafeExternalSegment,
  SimulatorHttpClient,
  type IntegrationTelemetryObserver,
  type SimulatorHttpRequestOptions,
  type SimulatorHttpSuccess,
} from "./simulator/http-client";

export { SimulatorMarketplaceAdapter } from "./simulator/simulator-adapter";
export { SimulatorCatalogSyncAdapter } from "./simulator/catalog-sync-adapter";
export { SimulatorFaultControlAdapter } from "./simulator/fault-control-adapter";
export { SimulatorPriceConstraintAdapter } from "./simulator/price-constraint-adapter";
export { SimulatorDemoResetAdapter } from "./simulator/demo-reset-adapter";

export {
  GeminiRestModelGateway,
  type GeminiCircuitBreakerOptions,
  type GeminiRestModelGatewayOptions,
  type GeminiTelemetryObserver,
} from "./gemini/gemini-rest-gateway";
