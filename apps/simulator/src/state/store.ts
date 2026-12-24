import type {
  GetPriceResult,
  ListListingsResult,
  ResetWorkspaceInput,
  ResetWorkspaceResponseBody,
  SetFaultModeInput,
  SetFaultModeResponseBody,
  UpdatePriceInput,
  UpdatePriceStoreResult,
  WireProvider,
} from "../types.ts";

export interface ListListingsQuery {
  readonly workspaceId: string;
  readonly provider: WireProvider;
  readonly cursor: string | null;
  readonly limit: number;
  readonly expectedResetEpoch: number | null;
  readonly correlationId: string;
}

export interface GetPriceQuery {
  readonly workspaceId: string;
  readonly provider: WireProvider;
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly expectedResetEpoch: number | null;
  readonly correlationId: string;
}

export interface SimulatorStateStore {
  initialize(): Promise<void>;
  ping(): Promise<boolean>;
  listListings(query: ListListingsQuery): Promise<ListListingsResult>;
  getPrice(query: GetPriceQuery): Promise<GetPriceResult>;
  updatePrice(input: UpdatePriceInput): Promise<UpdatePriceStoreResult>;
  setFaultMode(input: SetFaultModeInput): Promise<SetFaultModeResponseBody>;
  resetWorkspace(input: ResetWorkspaceInput): Promise<ResetWorkspaceResponseBody>;
  close(): Promise<void>;
}
