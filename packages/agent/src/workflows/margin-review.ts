import {
  AGENT_EVENT_SCHEMA_VERSION,
  AppError,
  evaluateListingProfitability,
  formatDecimalRate,
  formatNullableIdrToString,
  formatScaledSalesUnits,
  isAppError,
  isMarginAtOrBelowThreshold,
  MARGIN_REVIEW_WORKFLOW_DEFAULTS,
  MAX_NESTED_LISTINGS_PER_PRODUCT,
  MAX_RECOMMENDATION_LISTINGS,
  parseUnitIntervalDecimalRate,
  resolveAuthoritativeConnectionFeeRate,
  RISK_SENSITIVITY_DISCLAIMER,
  type ActorContext,
  type AgentCatalogReadPort,
  type AgentClarificationOption,
  type AgentEventPayload,
  type AgentRecommendationPort,
  type CreateAgentRunRequest,
  type DataFreshness,
  type DecimalRate,
  type IdrAmount,
  type MarginReviewAction,
  type MvpToolName,
  type ProductCatalogItemDto,
  type ProposalCreationPort,
  type RecommendationListingContext,
  type RecommendationPricingInputDto,
} from "@carilaba/domain";

import { routeLocalFixedRequest } from "../router/local-router";
import {
  boundDisplayLabel,
  buildApprovalRefusalSummary,
  buildGreetingSummary,
  buildGroundedResponseSummary,
  buildOfftopicSummary,
  buildSegmentedGroundedResponseSummary,
  buildUnsupportedFixedOfferSummary,
  clampSegmentedBodyBlocks,
  CONTRIBUTION_MARGIN_DISCLAIMER,
  ESTIMATED_COST_DISCLAIMER,
  formatIdrDisplay,
  formatPercentDisplay,
  INCOMPLETE_COST_DISCLAIMER,
  MAX_CLARIFICATION_LABEL_LENGTH,
  PROJECTION_SENSITIVITY_DISCLAIMER,
  PROPOSAL_DEFERRED_CORE09_DISCLAIMER,
  STALE_DATA_DISCLAIMER,
  trustedText,
  TrustedNumberRegistry,
  untrustedLabel,
  type GroundedTextSegment,
} from "../validator/templates-and-grounding";

/**
 * CORE-07 Deterministic Guided `margin_review` Workflow (`T-CORE-07-AI`, `ADR-008`, hardened in `CP-06..CP-08`).
 *
 * Guarantees:
 * - Zero LLM / Gemini dependencies.
 * - Zero marketplace write operations.
 * - Emits `progress` events ONLY as real internal service calls start/complete/fail (`CP08-F07`).
 * - Complete cursor-paginated catalog & active-listing loading + explicit truncation disclosure (`CP08-F01`).
 * - Strictly excludes `ARCHIVED` products and `INACTIVE`/`ARCHIVED`/`UNMAPPED` listings (`CP08-F02`).
 * - Preserves explicit user listing selection without hidden 10% filtering (`CP08-F03`).
 * - Never forwards `targetAlreadyMet === true` or `expectedPrice === targetPrice` no-op items to proposal (`CP08-F04`).
 * - Bounded/sanitized labels (<=240) and summary bodies (<=4000) + explicit missing fee/price/truncation disclosure (`CP08-F05`, `CP08-F06`).
 * - Never emits fake `proposal_ref` when `proposalCreationPort === null` (`DG-CORE-07-C`).
 */

const MAX_CATALOG_PAGINATION_PAGES = 20;
const MAX_DISPLAY_ANALYSIS_BULLETS = 10;

export interface FixedWorkflowExecutionContext {
  readonly actor: ActorContext;
  readonly runId: string;
  readonly request: CreateAgentRunRequest;
  readonly correlationId: string;
  readonly catalogPort: AgentCatalogReadPort;
  readonly recommendationPort: AgentRecommendationPort;
  readonly proposalCreationPort: ProposalCreationPort | null;
  readonly emitEvent: (payload: AgentEventPayload) => Promise<void>;
  readonly recordToolCall: (toolName: MvpToolName, status: "done" | "failed") => void;
  readonly checkDeadline: () => void;
  readonly signal?: AbortSignal;
  /** Re-validates live workspace `resetState` and `resetEpoch` before business writes (`CP06-F06`). */
  readonly verifyWorkspaceActive?: () => Promise<void>;
}

export interface FixedWorkflowExecutionOutcome {
  readonly finalStatus: "COMPLETED" | "WAITING_CLARIFICATION";
  readonly clarificationContext?: Readonly<Record<string, unknown>>;
}

interface EvaluatedMarginListing {
  readonly listingId: string;
  readonly productId: string;
  readonly productName: string;
  readonly variantLabel: string | null;
  readonly connectionDisplayName: string;
  readonly sellingPrice: IdrAmount;
  readonly unitCost: IdrAmount;
  readonly feeRate: DecimalRate;
  readonly currentContribution: IdrAmount;
  readonly exactContributionScaled: bigint;
  readonly currentMargin: DecimalRate;
  readonly breakEvenPrice: IdrAmount;
  readonly costCompleteness: "COMPLETE" | "ESTIMATED";
  readonly costVersion: number;
  readonly freshness: DataFreshness;
  readonly asOf: string | null;
}

interface SkippedMarginListing {
  readonly listingId: string;
  readonly productName: string;
  readonly connectionDisplayName: string;
  readonly reason:
    | "COST_INCOMPLETE"
    | "MISSING_FEE_RATE"
    | "INVALID_FEE_RATE"
    | "INVALID_COST_OR_CURRENCY"
    | "MISSING_PRICE"
    | "INVALID_PRICE"
    | "INACTIVE_ENTITY";
}

function formatListingLabel(context: RecommendationListingContext): string {
  const variantSuffix = context.listing.variantLabel ? ` (${context.listing.variantLabel})` : "";
  const priceSuffix =
    context.listing.price !== null ? ` — ${formatIdrDisplay(context.listing.price)}` : "";
  return boundDisplayLabel(
    `${context.product.name}${variantSuffix} · ${context.connection.displayName}${priceSuffix}`,
    MAX_CLARIFICATION_LABEL_LENGTH,
  );
}

function formatProductOptionLabel(product: {
  readonly name: string;
  readonly sku: string | null;
}): string {
  const raw = product.sku ? `${product.name} (${product.sku})` : product.name;
  return boundDisplayLabel(raw, MAX_CLARIFICATION_LABEL_LENGTH);
}

function matchesProductQuery(product: ProductCatalogItemDto, queryText: string): boolean {
  const needle = queryText.toLowerCase();
  if (product.name.toLowerCase().includes(needle)) {
    return true;
  }
  if (product.sku && product.sku.toLowerCase().includes(needle)) {
    return true;
  }
  return product.listings.some(
    (l) =>
      l.status === "ACTIVE" &&
      ((l.title && l.title.toLowerCase().includes(needle)) ||
        (l.variantLabel && l.variantLabel.toLowerCase().includes(needle))),
  );
}

async function emitProgress(
  ctx: FixedWorkflowExecutionContext,
  input: {
    readonly stage: "plan" | "tool" | "validate" | "propose";
    readonly toolName?: MvpToolName;
    readonly status: "running" | "done" | "failed";
    readonly message: string;
  },
): Promise<void> {
  await ctx.emitEvent({
    type: "progress",
    schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
    stage: input.stage,
    ...(input.stage === "tool" ? { toolName: input.toolName } : {}),
    status: input.status,
    message: input.message,
  });
}

async function loadAllActiveCatalogProducts(
  ctx: FixedWorkflowExecutionContext,
  filter: { readonly connectionId?: string; readonly search?: string },
): Promise<{
  readonly products: readonly ProductCatalogItemDto[];
  readonly catalogTruncated: boolean;
}> {
  if (ctx.catalogPort.listCatalogProductsPage) {
    const collected: ProductCatalogItemDto[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let catalogTruncated = false;

    for (let pageIndex = 0; pageIndex < MAX_CATALOG_PAGINATION_PAGES; pageIndex += 1) {
      ctx.checkDeadline();
      const page = await ctx.catalogPort.listCatalogProductsPage(ctx.actor, {
        ...(filter.connectionId ? { connectionId: filter.connectionId } : {}),
        ...(filter.search ? { search: filter.search } : {}),
        ...(cursor ? { cursor } : {}),
        limit: 100,
      });

      for (const product of page.items) {
        if (product.status === "ACTIVE") {
          collected.push(product);
        }
      }

      if (!page.hasMore) {
        break;
      }
      if (!page.nextCursor || seenCursors.has(page.nextCursor)) {
        throw new AppError({
          code: "INTERNAL_ERROR",
          message: "Cursor pagination katalog tidak valid atau berulang.",
        });
      }
      if (pageIndex === MAX_CATALOG_PAGINATION_PAGES - 1) {
        catalogTruncated = true;
        break;
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }

    return { products: collected, catalogTruncated };
  }

  const rawProducts = await ctx.catalogPort.listCatalogProducts(ctx.actor, {
    ...(filter.connectionId ? { connectionId: filter.connectionId } : {}),
    ...(filter.search ? { search: filter.search } : {}),
    limit: 100,
  });
  return {
    products: rawProducts.filter((p) => p.status === "ACTIVE"),
    catalogTruncated: false,
  };
}

function buildSkipDisclosureNote(input: {
  readonly incompleteCount: number;
  readonly missingFeeCount: number;
  readonly invalidDataCount: number;
  readonly missingPriceCount: number;
  readonly invalidPriceCount?: number;
  readonly inactiveCount: number;
  readonly catalogTruncated: boolean;
  readonly nestedListingsTruncatedCount: number;
  readonly registry: TrustedNumberRegistry;
}): string {
  const parts: string[] = [];
  if (input.incompleteCount > 0) {
    input.registry.addInteger(input.incompleteCount);
    parts.push(
      `${input.incompleteCount} listing dilewati karena biaya wajib belum lengkap (INCOMPLETE)`,
    );
  }
  if (input.missingFeeCount > 0) {
    input.registry.addInteger(input.missingFeeCount);
    parts.push(
      `${input.missingFeeCount} listing dilewati karena tarif fee koneksi belum dikonfigurasi`,
    );
  }
  if (input.invalidDataCount > 0) {
    input.registry.addInteger(input.invalidDataCount);
    parts.push(
      `${input.invalidDataCount} listing dilewati karena konfigurasi biaya, fee, atau mata uang tidak valid`,
    );
  }
  if (input.missingPriceCount > 0) {
    input.registry.addInteger(input.missingPriceCount);
    parts.push(`${input.missingPriceCount} listing dilewati karena harga listing belum tersedia`);
  }
  const invalidPriceCount = input.invalidPriceCount ?? 0;
  if (invalidPriceCount > 0) {
    input.registry.addInteger(invalidPriceCount);
    parts.push(`${invalidPriceCount} listing dilewati karena harga listing tidak valid`);
  }
  if (input.inactiveCount > 0) {
    input.registry.addInteger(input.inactiveCount);
    parts.push(`${input.inactiveCount} listing tidak aktif/arsip dikecualikan`);
  }
  if (input.catalogTruncated) {
    parts.push(
      "sebagian katalog melampaui batas halaman pembacaan sehingga hasil bersifat parsial",
    );
  }
  if (input.nestedListingsTruncatedCount > 0) {
    input.registry.addInteger(input.nestedListingsTruncatedCount);
    input.registry.addInteger(MAX_NESTED_LISTINGS_PER_PRODUCT);
    parts.push(
      `${input.nestedListingsTruncatedCount} produk memiliki lebih dari ${MAX_NESTED_LISTINGS_PER_PRODUCT} listing sehingga sebagian listing tidak dimuat`,
    );
  }
  if (parts.length === 0) {
    return "";
  }
  return `\nCatatan: ${parts.join("; ")}.`;
}

export async function executeFixedWorkflow(
  ctx: FixedWorkflowExecutionContext,
): Promise<FixedWorkflowExecutionOutcome> {
  ctx.checkDeadline();
  const route = routeLocalFixedRequest({
    message: ctx.request.message,
    workflow: ctx.request.workflow,
  });

  // Zero-tool deterministic paths: C01 greeting, C02 off-topic, chat approval refusal, unsupported.
  if (route.kind === "greeting") {
    await emitProgress(ctx, {
      stage: "plan",
      status: "done",
      message: "Sapaan dikenali tanpa memanggil tool bisnis.",
    });
    await ctx.emitEvent(buildGreetingSummary());
    return { finalStatus: "COMPLETED" };
  }

  if (route.kind === "offtopic") {
    await emitProgress(ctx, {
      stage: "plan",
      status: "done",
      message: "Permintaan berada di luar cakupan bisnis CariLaba.",
    });
    await ctx.emitEvent(buildOfftopicSummary());
    return { finalStatus: "COMPLETED" };
  }

  if (route.kind === "approval_refusal") {
    await emitProgress(ctx, {
      stage: "plan",
      status: "done",
      message: "Permintaan persetujuan lewat chat ditolak sesuai tata kelola.",
    });
    await ctx.emitEvent(buildApprovalRefusalSummary());
    return { finalStatus: "COMPLETED" };
  }

  if (route.kind === "unsupported_fixed_request") {
    await emitProgress(ctx, {
      stage: "plan",
      status: "done",
      message: "Permintaan bebas diarahkan ke alur terpandu lokal.",
    });
    await ctx.emitEvent(buildUnsupportedFixedOfferSummary());
    return { finalStatus: "COMPLETED" };
  }

  if (route.kind === "clarification_needed") {
    await emitProgress(ctx, {
      stage: "plan",
      status: "done",
      message: "Membutuhkan parameter harga terstruktur atau persentase valid sebelum melanjutkan.",
    });
    const question =
      route.detail ??
      "Perubahan harga nominal atau relatif pada fase ini harus dikirim melalui formulir/parameter terstruktur agar listing dan angkanya tidak ambigu. Pilih mode harga atau jalankan Cek Margin terlebih dahulu.";
    await ctx.emitEvent({
      type: "clarification",
      schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
      kind: route.clarificationKind,
      question,
      options: [
        {
          id: "margin_review:analysis",
          label: "Cek Margin Produk Terlebih Dahulu",
          description: "Menganalisis seluruh listing dengan margin rendah secara deterministik.",
          kind: "intent",
        },
        {
          id: "margin_review:recommend_target_margin",
          label: "Hitung Rekomendasi Target Margin",
          description:
            "Gunakan mode TARGET_MARGIN, EXPLICIT_PRICE, atau RELATIVE_PRICE terstruktur.",
          kind: "pricing_parameter",
        },
      ],
      requiresReplyToRunId: ctx.runId,
      resetEpoch: ctx.actor.resetEpoch.toString(10),
    });
    return {
      finalStatus: "WAITING_CLARIFICATION",
      clarificationContext: {
        resetEpoch: ctx.actor.resetEpoch.toString(10),
        clarificationKind: route.clarificationKind,
        clarificationReason: route.reason,
      },
    };
  }

  // Extract resolved margin_review parameters
  let action: MarginReviewAction;
  let maxMarginPctStr: string;
  let maxMarginWasExplicit: boolean;
  let targetMarginPctStr: string;
  let explicitPricing: RecommendationPricingInputDto | undefined;
  let connectionIdFilter: string | undefined;
  let productIdFilter: string | undefined;
  let explicitListingIds: readonly string[] | undefined;
  let queryText: string | null = null;

  if (route.kind === "structured_workflow") {
    const wf = route.workflow;
    action = wf.action;
    maxMarginWasExplicit = wf.maxMarginPct !== undefined;
    maxMarginPctStr = wf.maxMarginPct ?? MARGIN_REVIEW_WORKFLOW_DEFAULTS.maxMarginPct;
    targetMarginPctStr =
      wf.targetMarginPct ??
      (wf.pricing?.mode === "TARGET_MARGIN"
        ? wf.pricing.targetMargin
        : MARGIN_REVIEW_WORKFLOW_DEFAULTS.targetMarginPct);
    explicitPricing = wf.pricing;
    connectionIdFilter = wf.connectionId;
    productIdFilter = wf.productId;
    explicitListingIds = wf.listingIds;
  } else {
    action = route.action;
    maxMarginWasExplicit = route.maxMarginWasExplicit;
    maxMarginPctStr = route.maxMarginPct;
    targetMarginPctStr = route.targetMarginPct;
    queryText = route.queryText;
  }

  const maxMarginRate = parseUnitIntervalDecimalRate(maxMarginPctStr, "maxMarginPct");
  const targetMarginRate = parseUnitIntervalDecimalRate(targetMarginPctStr, "targetMarginPct");

  await emitProgress(ctx, {
    stage: "plan",
    status: "done",
    message: `Rencana alur Cek Margin (${action}) disusun.`,
  });

  // Step 1: get_products (complete cursor-paginated / direct lookup through catalogPort)
  ctx.checkDeadline();
  await emitProgress(ctx, {
    stage: "tool",
    toolName: "get_products",
    status: "running",
    message: "Membaca katalog produk aktif dan koneksi marketplace workspace.",
  });

  let catalogProducts: readonly ProductCatalogItemDto[] = [];
  let catalogTruncated = false;
  let nestedListingsTruncatedCount = 0;
  let candidateListingIds: string[] = [];

  try {
    const connections = await ctx.catalogPort.listConnections(ctx.actor);
    if (connectionIdFilter && !connections.some((c) => c.id === connectionIdFilter)) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Koneksi marketplace tidak ditemukan pada workspace ini.",
      });
    }

    if (explicitListingIds && explicitListingIds.length > 0) {
      // Explicit listing IDs: verify optional productId directly if given, then validate contexts in Step 2.
      if (productIdFilter && ctx.catalogPort.findActiveProductById) {
        const directProduct = await ctx.catalogPort.findActiveProductById(
          ctx.actor.workspaceId,
          productIdFilter,
        );
        if (!directProduct) {
          throw new AppError({
            code: "NOT_FOUND",
            message: "Produk aktif yang diminta tidak ditemukan pada workspace ini.",
          });
        }
      }
      candidateListingIds = [...explicitListingIds];
    } else if (productIdFilter && ctx.catalogPort.findActiveProductById) {
      // CP08-F01: Direct authoritative lookup for productId regardless of catalog page (>100 products).
      const directProduct = await ctx.catalogPort.findActiveProductById(
        ctx.actor.workspaceId,
        productIdFilter,
      );
      if (!directProduct) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Produk aktif yang diminta tidak ditemukan pada workspace ini.",
        });
      }
      if (ctx.catalogPort.listActiveListingIdsByProductIds) {
        candidateListingIds = [
          ...(await ctx.catalogPort.listActiveListingIdsByProductIds(
            ctx.actor.workspaceId,
            [directProduct.id],
            connectionIdFilter,
          )),
        ];
      } else {
        const loaded = await loadAllActiveCatalogProducts(ctx, {
          connectionId: connectionIdFilter,
        });
        catalogProducts = loaded.products;
        catalogTruncated = loaded.catalogTruncated;
        const found = catalogProducts.find((p) => p.id === productIdFilter);
        if (found) {
          if (found.hasMoreListings) {
            nestedListingsTruncatedCount += 1;
          }
          candidateListingIds = found.listings
            .filter(
              (l) =>
                l.status === "ACTIVE" &&
                (!connectionIdFilter || l.connectionId === connectionIdFilter),
            )
            .map((l) => l.id);
        }
      }
    } else {
      const loaded = await loadAllActiveCatalogProducts(ctx, {
        connectionId: connectionIdFilter,
      });
      catalogProducts = loaded.products;
      catalogTruncated = loaded.catalogTruncated;
    }
  } catch (error) {
    ctx.recordToolCall("get_products", "failed");
    await emitProgress(ctx, {
      stage: "tool",
      toolName: "get_products",
      status: "failed",
      message: "Gagal membaca katalog produk workspace.",
    });
    throw error;
  }

  ctx.recordToolCall("get_products", "done");
  await emitProgress(ctx, {
    stage: "tool",
    toolName: "get_products",
    status: "done",
    message: "Katalog produk aktif berhasil dibaca.",
  });

  // Resolve product scope when explicitListingIds were not supplied and direct productId wasn't already resolved
  if (!explicitListingIds && !(productIdFilter && ctx.catalogPort.findActiveProductById)) {
    let scopedProducts = catalogProducts;
    if (productIdFilter) {
      scopedProducts = catalogProducts.filter((p) => p.id === productIdFilter);
      if (scopedProducts.length === 0) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Produk aktif yang diminta tidak ditemukan pada workspace ini.",
        });
      }
    } else if (queryText) {
      const matched = catalogProducts.filter((p) => matchesProductQuery(p, queryText!));
      if (matched.length > 1) {
        const options: AgentClarificationOption[] = matched.slice(0, 20).map((p) => {
          const activeListingCount = p.listings.filter((l) => l.status === "ACTIVE").length;
          const suffix = p.hasMoreListings ? "+" : "";
          return {
            id: p.id,
            label: formatProductOptionLabel(p),
            description: `${activeListingCount}${suffix} listing aktif ditemukan.`,
            kind: "product",
          };
        });
        await ctx.emitEvent({
          type: "clarification",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          kind: "product",
          question: `Ditemukan beberapa produk aktif yang cocok dengan "${boundDisplayLabel(queryText, 80)}". Pilih produk spesifik yang ingin dianalisis.`,
          options,
          requiresReplyToRunId: ctx.runId,
          resetEpoch: ctx.actor.resetEpoch.toString(10),
        });
        return {
          finalStatus: "WAITING_CLARIFICATION",
          clarificationContext: {
            resetEpoch: ctx.actor.resetEpoch.toString(10),
            clarificationKind: "product",
            candidateProductIds: options.map((o) => o.id),
          },
        };
      }
      scopedProducts = matched;
    }

    const listingSet = new Set<string>();
    const productsWithMoreListings: string[] = [];

    for (const product of scopedProducts) {
      if (product.hasMoreListings) {
        productsWithMoreListings.push(product.id);
      }
      for (const listing of product.listings) {
        // CP08-F02: Strictly include ONLY ACTIVE listings.
        if (
          listing.status === "ACTIVE" &&
          (!connectionIdFilter || listing.connectionId === connectionIdFilter)
        ) {
          listingSet.add(listing.id);
        }
      }
    }

    // CP08-F01: Expand all ACTIVE listings for any product flagged `hasMoreListings: true`.
    if (productsWithMoreListings.length > 0) {
      if (ctx.catalogPort.listActiveListingIdsByProductIds) {
        const expandedIds = await ctx.catalogPort.listActiveListingIdsByProductIds(
          ctx.actor.workspaceId,
          productsWithMoreListings,
          connectionIdFilter,
        );
        for (const id of expandedIds) {
          listingSet.add(id);
        }
      } else {
        nestedListingsTruncatedCount = productsWithMoreListings.length;
      }
    }

    candidateListingIds = [...listingSet];
  }

  if (candidateListingIds.length === 0) {
    const registry = new TrustedNumberRegistry();
    const coverageIncomplete = catalogTruncated || nestedListingsTruncatedCount > 0;
    const coverageNote = buildSkipDisclosureNote({
      incompleteCount: 0,
      missingFeeCount: 0,
      invalidDataCount: 0,
      missingPriceCount: 0,
      inactiveCount: 0,
      catalogTruncated,
      nestedListingsTruncatedCount,
      registry,
    });
    await ctx.emitEvent(
      buildGroundedResponseSummary({
        templateId: "no_data",
        title: coverageIncomplete
          ? "Cakupan Katalog Belum Lengkap"
          : "Tidak Ada Listing Aktif dalam Cakupan",
        body: coverageIncomplete
          ? `Belum ditemukan listing marketplace aktif yang cocok pada bagian katalog yang diperiksa. Hasil bersifat parsial dan belum memastikan seluruh cakupan.${coverageNote}`
          : "Tidak ditemukan listing marketplace aktif yang cocok dengan cakupan permintaan Anda. Pastikan koneksi toko telah disinkronkan atau periksa kembali filter produk.",
        facts: {
          evaluatedCount: 0,
          lowMarginCount: 0,
          incompleteCount: 0,
          catalogTruncated,
          nestedListingsTruncatedCount,
        },
        disclaimers: [],
        registry,
      }),
    );
    return { finalStatus: "COMPLETED" };
  }

  // Step 2: get_cost_config (load authoritative snapshots via catalogPort)
  ctx.checkDeadline();
  await emitProgress(ctx, {
    stage: "tool",
    toolName: "get_cost_config",
    status: "running",
    message: "Membaca konfigurasi biaya produk dan tarif fee koneksi otoritatif.",
  });

  let listingContexts: ReadonlyMap<string, RecommendationListingContext>;
  try {
    listingContexts = await ctx.catalogPort.loadListingContexts(
      ctx.actor.workspaceId,
      candidateListingIds,
    );
    if (explicitListingIds && explicitListingIds.length > 0) {
      for (const requestedId of explicitListingIds) {
        const found = listingContexts.get(requestedId);
        if (!found) {
          throw new AppError({
            code: "NOT_FOUND",
            message: "Salah satu listing yang dipilih tidak ditemukan pada workspace ini.",
          });
        }
        if (connectionIdFilter && found.connection.id !== connectionIdFilter) {
          throw new AppError({
            code: "NOT_FOUND",
            message: "Listing yang dipilih tidak termasuk dalam koneksi yang diminta.",
          });
        }
        if (productIdFilter && found.product.id !== productIdFilter) {
          throw new AppError({
            code: "NOT_FOUND",
            message: "Listing yang dipilih tidak termasuk dalam produk yang diminta.",
          });
        }
      }
    }
  } catch (error) {
    ctx.recordToolCall("get_cost_config", "failed");
    await emitProgress(ctx, {
      stage: "tool",
      toolName: "get_cost_config",
      status: "failed",
      message: "Gagal memuat konfigurasi biaya atau konteks listing.",
    });
    throw error;
  }

  ctx.recordToolCall("get_cost_config", "done");
  await emitProgress(ctx, {
    stage: "tool",
    toolName: "get_cost_config",
    status: "done",
    message: "Konfigurasi biaya dan tarif fee koneksi berhasil dimuat.",
  });

  // Active-only view of loaded contexts for disambiguation
  const activeContexts = [...listingContexts.values()].filter(
    (item) => item.product.status === "ACTIVE" && item.listing.status === "ACTIVE",
  );

  // Disambiguation for multi-variant / multi-connection explicit or relative pricing without listingIds
  if (
    !explicitListingIds &&
    explicitPricing &&
    (explicitPricing.mode === "EXPLICIT_PRICE" || explicitPricing.mode === "RELATIVE_PRICE") &&
    activeContexts.length > 1
  ) {
    const options: AgentClarificationOption[] = activeContexts.slice(0, 20).map((item) => ({
      id: item.listing.id,
      label: formatListingLabel(item),
      kind: "listing",
    }));
    await ctx.emitEvent({
      type: "clarification",
      schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
      kind: "listing",
      question:
        "Terdapat beberapa listing atau varian aktif pada cakupan ini. Pilih listing spesifik sebelum menghitung harga nominal atau relatif.",
      options,
      requiresReplyToRunId: ctx.runId,
      resetEpoch: ctx.actor.resetEpoch.toString(10),
    });
    return {
      finalStatus: "WAITING_CLARIFICATION",
      clarificationContext: {
        resetEpoch: ctx.actor.resetEpoch.toString(10),
        clarificationKind: "listing",
        candidateListingIds: options.map((o) => o.id),
      },
    };
  }

  // Step 3: calculate_margins (deterministic CORE-05 profitability engine with truthful failure progress, CP08-F07)
  ctx.checkDeadline();
  await emitProgress(ctx, {
    stage: "tool",
    toolName: "calculate_margins",
    status: "running",
    message: "Menghitung margin kontribusi dengan domain engine deterministik.",
  });

  const evaluated: EvaluatedMarginListing[] = [];
  const skipped: SkippedMarginListing[] = [];
  let firstCalculationError: AppError | null = null;

  try {
    for (const id of candidateListingIds) {
      const item = listingContexts.get(id);
      if (!item) {
        continue;
      }

      // CP08-F02: Strictly exclude ARCHIVED products and INACTIVE/ARCHIVED/UNMAPPED listings.
      if (item.product.status !== "ACTIVE" || item.listing.status !== "ACTIVE") {
        skipped.push({
          listingId: item.listing.id,
          productName: item.product.name,
          connectionDisplayName: item.connection.displayName,
          reason: "INACTIVE_ENTITY",
        });
        continue;
      }

      if (item.listing.price === null || item.listing.price <= 0n) {
        skipped.push({
          listingId: item.listing.id,
          productName: item.product.name,
          connectionDisplayName: item.connection.displayName,
          reason: item.listing.price === null ? "MISSING_PRICE" : "INVALID_PRICE",
        });
        continue;
      }

      if (
        !item.latestCost ||
        item.latestCost.completeness === "INCOMPLETE" ||
        item.latestCost.cogs === null
      ) {
        skipped.push({
          listingId: item.listing.id,
          productName: item.product.name,
          connectionDisplayName: item.connection.displayName,
          reason: "COST_INCOMPLETE",
        });
        continue;
      }

      let feeRate: DecimalRate;
      try {
        feeRate = resolveAuthoritativeConnectionFeeRate(item.connection, ctx.actor.workspaceId);
      } catch (error) {
        skipped.push({
          listingId: item.listing.id,
          productName: item.product.name,
          connectionDisplayName: item.connection.displayName,
          reason:
            isAppError(error) && error.code === "COST_INCOMPLETE"
              ? "MISSING_FEE_RATE"
              : "INVALID_FEE_RATE",
        });
        continue;
      }

      let prof;
      try {
        prof = evaluateListingProfitability({
          sellingPrice: item.listing.price,
          costRecord: item.latestCost,
          effectiveFeeRate: feeRate,
          listingCurrencyCode: item.listing.currencyCode,
          productUnit: item.product.unit,
        });
      } catch (error) {
        if (
          isAppError(error) &&
          (error.code === "COST_INCOMPLETE" ||
            error.code === "COST_INVALID" ||
            error.code === "VALIDATION_ERROR")
        ) {
          if (firstCalculationError === null) {
            firstCalculationError = error;
          }
          skipped.push({
            listingId: item.listing.id,
            productName: item.product.name,
            connectionDisplayName: item.connection.displayName,
            reason: "INVALID_COST_OR_CURRENCY",
          });
          continue;
        }
        throw error;
      }

      evaluated.push({
        listingId: item.listing.id,
        productId: item.product.id,
        productName: item.product.name,
        variantLabel: item.listing.variantLabel,
        connectionDisplayName: item.connection.displayName,
        sellingPrice: item.listing.price,
        unitCost: prof.fixedUnitCost,
        feeRate,
        currentContribution: prof.current.contribution,
        exactContributionScaled: prof.current.exactContributionScaled,
        currentMargin: prof.current.margin,
        breakEvenPrice: prof.breakEven.breakEvenPrice,
        costCompleteness: item.latestCost.completeness === "ESTIMATED" ? "ESTIMATED" : "COMPLETE",
        costVersion: item.latestCost.version,
        freshness: item.listing.freshness,
        asOf: item.listing.observedAt ? item.listing.observedAt.toISOString() : null,
      });
    }

    // CP08-F07: If NO listing could be evaluated and at least one explicit domain calculation
    // error occurred, surface failure cleanly via calculate_margins:failed rather than masking it.
    if (evaluated.length === 0 && firstCalculationError !== null) {
      throw firstCalculationError;
    }
  } catch (error) {
    ctx.recordToolCall("calculate_margins", "failed");
    await emitProgress(ctx, {
      stage: "tool",
      toolName: "calculate_margins",
      status: "failed",
      message: "Perhitungan margin kontribusi gagal karena data biaya atau harga tidak valid.",
    });
    throw error;
  }

  ctx.recordToolCall("calculate_margins", "done");
  await emitProgress(ctx, {
    stage: "tool",
    toolName: "calculate_margins",
    status: "done",
    message: "Perhitungan margin kontribusi selesai.",
  });

  const lowMarginListings = evaluated.filter((entry) =>
    isMarginAtOrBelowThreshold(entry.exactContributionScaled, entry.sellingPrice, maxMarginRate),
  );
  const incompleteCount = skipped.filter((s) => s.reason === "COST_INCOMPLETE").length;
  const missingFeeCount = skipped.filter((s) => s.reason === "MISSING_FEE_RATE").length;
  const invalidDataCount = skipped.filter(
    (s) => s.reason === "INVALID_FEE_RATE" || s.reason === "INVALID_COST_OR_CURRENCY",
  ).length;
  const missingPriceCount = skipped.filter((s) => s.reason === "MISSING_PRICE").length;
  const invalidPriceCount = skipped.filter((s) => s.reason === "INVALID_PRICE").length;
  const inactiveCount = skipped.filter((s) => s.reason === "INACTIVE_ENTITY").length;
  const estimatedCount = evaluated.filter((e) => e.costCompleteness === "ESTIMATED").length;
  const staleListingCount = evaluated.filter((e) => e.freshness !== "FRESH").length;

  // Branch A: ANALYSIS_ONLY
  if (action === "ANALYSIS_ONLY") {
    // CP08-F03: Preserve explicit user listing selection when no explicit threshold was given.
    const preserveExplicitSelection =
      Boolean(explicitListingIds && explicitListingIds.length > 0) && !maxMarginWasExplicit;
    const displayListings = preserveExplicitSelection ? evaluated : lowMarginListings;

    const registry = new TrustedNumberRegistry();
    registry.addDecimalRatePercent(maxMarginRate);
    registry.addInteger(evaluated.length);
    registry.addInteger(displayListings.length);
    registry.addInteger(estimatedCount);

    const disclaimers: string[] = [CONTRIBUTION_MARGIN_DISCLAIMER];
    if (estimatedCount > 0) {
      disclaimers.push(ESTIMATED_COST_DISCLAIMER);
    }
    if (incompleteCount > 0) {
      disclaimers.push(INCOMPLETE_COST_DISCLAIMER);
    }
    if (staleListingCount > 0) {
      disclaimers.push(STALE_DATA_DISCLAIMER);
    }

    const skipDisclosure = buildSkipDisclosureNote({
      incompleteCount,
      missingFeeCount,
      invalidDataCount,
      missingPriceCount,
      invalidPriceCount,
      inactiveCount,
      catalogTruncated,
      nestedListingsTruncatedCount,
      registry,
    });

    if (displayListings.length === 0) {
      const baseText = preserveExplicitSelection
        ? `Tidak ada listing aktif yang dapat dihitung dari pilihan Anda (${evaluated.length} listing tervalidasi).`
        : `Dari ${evaluated.length} listing aktif yang tervalidasi, tidak ditemukan listing dengan margin kontribusi pada atau di bawah ${formatPercentDisplay(maxMarginRate)}.`;
      await ctx.emitEvent(
        buildGroundedResponseSummary({
          templateId: "no_data",
          title: "Tidak Ada Listing dengan Margin Rendah",
          body: `${baseText}${skipDisclosure}`,
          facts: {
            action,
            maxMarginPct: preserveExplicitSelection ? null : maxMarginPctStr,
            evaluatedCount: evaluated.length,
            lowMarginCount: 0,
            incompleteCount,
            missingFeeCount,
            invalidDataCount,
            missingPriceCount,
            invalidPriceCount,
            inactiveCount,
            estimatedCount,
            staleListingCount,
            catalogTruncated,
            nestedListingsTruncatedCount,
            skippedListings: skipped,
          },
          disclaimers,
          registry,
        }),
      );
      return { finalStatus: "COMPLETED" };
    }

    const headerSegments: GroundedTextSegment[] = [
      trustedText(
        preserveExplicitSelection
          ? `Hasil analisis margin kontribusi untuk ${displayListings.length} listing terpilih:`
          : `Ditemukan ${displayListings.length} listing dengan margin kontribusi <= ${formatPercentDisplay(maxMarginRate)} (dari ${evaluated.length} listing tervalidasi):`,
      ),
    ];

    const displayedSlice = displayListings.slice(0, MAX_DISPLAY_ANALYSIS_BULLETS);
    const bulletBlocks: GroundedTextSegment[][] = [];
    for (const item of displayedSlice) {
      registry.addIdr(item.sellingPrice);
      registry.addIdr(item.currentContribution);
      registry.addIdr(item.breakEvenPrice);
      registry.addDecimalRatePercent(item.currentMargin);
      const estTag = item.costCompleteness === "ESTIMATED" ? " [ESTIMATED]" : "";
      const block: GroundedTextSegment[] = [trustedText("\n- "), untrustedLabel(item.productName)];
      if (item.variantLabel) {
        block.push(trustedText(" ("), untrustedLabel(item.variantLabel), trustedText(")"));
      }
      block.push(
        trustedText(" ["),
        untrustedLabel(item.connectionDisplayName),
        trustedText(
          `]${estTag}: harga ${formatIdrDisplay(item.sellingPrice)}, margin ${formatPercentDisplay(item.currentMargin)}, kontribusi ${formatIdrDisplay(item.currentContribution)}, break-even ${formatIdrDisplay(item.breakEvenPrice)}.`,
        ),
      );
      bulletBlocks.push(block);
    }

    const footerSegments: GroundedTextSegment[] = [];
    const hiddenBySlice = displayListings.length - displayedSlice.length;
    if (hiddenBySlice > 0) {
      registry.addInteger(displayedSlice.length);
      registry.addInteger(hiddenBySlice);
      footerSegments.push(
        trustedText(
          `\nMenampilkan ${displayedSlice.length} dari ${displayListings.length} listing; ${hiddenBySlice} listing lainnya tersedia pada data terstruktur.`,
        ),
      );
    }
    if (skipDisclosure.length > 0) {
      footerSegments.push(trustedText(skipDisclosure));
    }

    const clamped = clampSegmentedBodyBlocks(headerSegments, bulletBlocks, footerSegments);
    const finalBodySegments: GroundedTextSegment[] = [...clamped.segments];
    if (clamped.omittedBulletCount > 0) {
      registry.addInteger(clamped.omittedBulletCount);
      finalBodySegments.push(
        trustedText(
          `\n(${clamped.omittedBulletCount} baris diringkas karena batas panjang ringkasan; rincian lengkap tersedia pada data terstruktur.)`,
        ),
      );
    }

    await ctx.emitEvent(
      buildSegmentedGroundedResponseSummary({
        templateId: "margin_list",
        titleSegments: [trustedText("Hasil Analisis Margin Kontribusi")],
        bodySegments: finalBodySegments,
        facts: {
          action,
          maxMarginPct: preserveExplicitSelection ? null : maxMarginPctStr,
          evaluatedCount: evaluated.length,
          lowMarginCount: displayListings.length,
          displayedCount: displayedSlice.length - clamped.omittedBulletCount,
          incompleteCount,
          missingFeeCount,
          invalidDataCount,
          missingPriceCount,
          invalidPriceCount,
          inactiveCount,
          estimatedCount,
          staleListingCount,
          catalogTruncated,
          nestedListingsTruncatedCount,
          items: displayListings.map((item) => ({
            listingId: item.listingId,
            productId: item.productId,
            productName: item.productName,
            connectionDisplayName: item.connectionDisplayName,
            sellingPrice: item.sellingPrice.toString(10),
            unitCost: item.unitCost.toString(10),
            feeRate: formatDecimalRate(item.feeRate),
            currentContribution: item.currentContribution.toString(10),
            currentMargin: formatDecimalRate(item.currentMargin),
            breakEvenPrice: item.breakEvenPrice.toString(10),
            costCompleteness: item.costCompleteness,
            costVersion: item.costVersion,
            freshness: item.freshness,
            asOf: item.asOf,
          })),
          skippedListings: skipped,
        },
        disclaimers,
        registry,
      }),
    );
    return { finalStatus: "COMPLETED" };
  }

  // Branch B: RECOMMEND or PROPOSE
  // CP08-F03: Preserve explicit listingIds OR single-listing explicit/relative pricing scope.
  const useSingleExplicitPricingScope =
    !explicitListingIds &&
    !maxMarginWasExplicit &&
    explicitPricing !== undefined &&
    (explicitPricing.mode === "EXPLICIT_PRICE" || explicitPricing.mode === "RELATIVE_PRICE") &&
    activeContexts.length === 1;

  const targetListingIds =
    explicitListingIds && explicitListingIds.length > 0
      ? explicitListingIds.filter((id) => {
          const item = listingContexts.get(id);
          return (
            item !== undefined &&
            item.product.status === "ACTIVE" &&
            item.listing.status === "ACTIVE"
          );
        })
      : useSingleExplicitPricingScope
        ? [activeContexts[0]!.listing.id]
        : lowMarginListings.map((item) => item.listingId);

  if (targetListingIds.length === 0) {
    const registry = new TrustedNumberRegistry();
    registry.addDecimalRatePercent(maxMarginRate);
    registry.addInteger(evaluated.length);
    const disclaimers: string[] = [CONTRIBUTION_MARGIN_DISCLAIMER];
    if (incompleteCount > 0) {
      disclaimers.push(INCOMPLETE_COST_DISCLAIMER);
    }
    if (staleListingCount > 0) {
      disclaimers.push(STALE_DATA_DISCLAIMER);
    }

    const skipDisclosure = buildSkipDisclosureNote({
      incompleteCount,
      missingFeeCount,
      invalidDataCount,
      missingPriceCount,
      invalidPriceCount,
      inactiveCount,
      catalogTruncated,
      nestedListingsTruncatedCount,
      registry,
    });

    await ctx.emitEvent(
      buildGroundedResponseSummary({
        templateId: "no_data",
        title: "Tidak Ada Listing untuk Direkomendasikan",
        body: `Tidak ada listing aktif yang memenuhi kriteria rekomendasi margin <= ${formatPercentDisplay(maxMarginRate)} dari ${evaluated.length} listing tervalidasi.${skipDisclosure}`,
        facts: {
          action,
          maxMarginPct: maxMarginPctStr,
          evaluatedCount: evaluated.length,
          eligibleCount: 0,
          incompleteCount,
          missingFeeCount,
          invalidDataCount,
          missingPriceCount,
          invalidPriceCount,
          inactiveCount,
          staleListingCount,
          catalogTruncated,
          nestedListingsTruncatedCount,
          skippedListings: skipped,
        },
        disclaimers,
        registry,
      }),
    );
    return { finalStatus: "COMPLETED" };
  }

  // Never silently truncate >10 listings — require explicit Owner scope narrowing (`BUSINESS_RULES.md §9.5`, `A03`).
  if (targetListingIds.length > MAX_RECOMMENDATION_LISTINGS) {
    const options: AgentClarificationOption[] = targetListingIds.slice(0, 20).map((id) => {
      const context = listingContexts.get(id);
      return {
        id,
        label: context ? formatListingLabel(context) : id,
        kind: "listing",
      };
    });
    await ctx.emitEvent({
      type: "clarification",
      schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
      kind: "scope",
      question: `Ditemukan ${targetListingIds.length} listing aktif yang memenuhi syarat, melebihi batas maksimal ${MAX_RECOMMENDATION_LISTINGS} listing per rekomendasi. Pilih maksimal ${MAX_RECOMMENDATION_LISTINGS} listing untuk dilanjutkan.`,
      options,
      requiresReplyToRunId: ctx.runId,
      resetEpoch: ctx.actor.resetEpoch.toString(10),
    });
    return {
      finalStatus: "WAITING_CLARIFICATION",
      clarificationContext: {
        resetEpoch: ctx.actor.resetEpoch.toString(10),
        clarificationKind: "scope",
        candidateListingCount: targetListingIds.length,
      },
    };
  }

  const pricingInput: RecommendationPricingInputDto = explicitPricing ?? {
    mode: "TARGET_MARGIN",
    targetMargin: targetMarginPctStr,
  };

  // Step 4: recommend_price (real CORE-06 PriceRecommendationService via recommendationPort)
  ctx.checkDeadline();
  if (ctx.verifyWorkspaceActive) {
    await ctx.verifyWorkspaceActive();
  }
  await emitProgress(ctx, {
    stage: "tool",
    toolName: "recommend_price",
    status: "running",
    message: "Menghitung dan menyimpan rekomendasi harga sesuai guardrail backend.",
  });

  let batchResult;
  try {
    batchResult = await ctx.recommendationPort.generateRecommendations(
      ctx.actor,
      {
        listingIds: targetListingIds,
        pricing: pricingInput,
        provenance: {
          source: "FIXED_WORKFLOW",
          workflowConfigId: MARGIN_REVIEW_WORKFLOW_DEFAULTS.workflowConfigId,
        },
        agentRunId: ctx.runId,
      },
      { correlationId: ctx.correlationId, signal: ctx.signal },
    );
  } catch (error) {
    ctx.recordToolCall("recommend_price", "failed");
    await emitProgress(ctx, {
      stage: "tool",
      toolName: "recommend_price",
      status: "failed",
      message: "Gagal menghasilkan rekomendasi harga.",
    });
    throw error;
  }

  ctx.recordToolCall("recommend_price", "done");
  await emitProgress(ctx, {
    stage: "tool",
    toolName: "recommend_price",
    status: "done",
    message: "Rekomendasi harga selesai divalidasi dan disimpan.",
  });

  const readyItems = batchResult.items.filter(
    (item): item is Extract<(typeof batchResult.items)[number], { readonly outcome: "READY" }> =>
      item.outcome === "READY",
  );
  const rejectedItems = batchResult.items.filter(
    (item): item is Extract<(typeof batchResult.items)[number], { readonly outcome: "REJECTED" }> =>
      item.outcome === "REJECTED",
  );

  // CP08-F04: Exclude no-op recommendations (`targetAlreadyMet === true` or `expectedPrice === targetPrice`).
  const proposalEligibleItems = readyItems.filter(
    (item) =>
      !item.targetAlreadyMet &&
      item.recommendation.expectedPrice !== item.recommendation.targetPrice,
  );
  const noopReadyCount = readyItems.length - proposalEligibleItems.length;

  // Branch B1: PROPOSE with wired ProposalCreationPort AND >= 1 non-noop eligible recommendation
  if (
    action === "PROPOSE" &&
    ctx.proposalCreationPort !== null &&
    proposalEligibleItems.length > 0
  ) {
    ctx.checkDeadline();
    if (ctx.verifyWorkspaceActive) {
      await ctx.verifyWorkspaceActive();
    }
    await emitProgress(ctx, {
      stage: "propose",
      status: "running",
      message: "Membuat draf proposal dari rekomendasi perubahan harga tervalidasi.",
    });

    let createdProposal;
    try {
      createdProposal = await ctx.proposalCreationPort.createDraftProposalFromRecommendations(
        ctx.actor,
        {
          agentRunId: ctx.runId,
          recommendationIds: proposalEligibleItems.map((item) => item.recommendation.id),
          correlationId: ctx.correlationId,
        },
      );
    } catch (error) {
      ctx.recordToolCall("propose_price_change", "failed");
      await emitProgress(ctx, {
        stage: "propose",
        status: "failed",
        message: "Gagal membuat draf proposal.",
      });
      throw error;
    }

    ctx.recordToolCall("propose_price_change", "done");
    await emitProgress(ctx, {
      stage: "propose",
      status: "done",
      message: "Draf proposal berhasil dibuat dan menunggu persetujuan pemilik.",
    });

    await ctx.emitEvent({
      type: "proposal_ref",
      schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
      proposalId: createdProposal.proposalId,
      version: createdProposal.version,
      itemCount: createdProposal.itemCount,
      expiresAt: createdProposal.expiresAt.toISOString(),
      status: createdProposal.status,
    });

    const registry = new TrustedNumberRegistry();
    registry.addInteger(createdProposal.version);
    registry.addInteger(createdProposal.itemCount);
    registry.addInteger(rejectedItems.length);
    if (noopReadyCount > 0) {
      registry.addInteger(noopReadyCount);
    }

    const disclaimers: string[] = [
      CONTRIBUTION_MARGIN_DISCLAIMER,
      PROJECTION_SENSITIVITY_DISCLAIMER,
    ];
    if (proposalEligibleItems.some((i) => i.recommendation.costCompleteness === "ESTIMATED")) {
      disclaimers.push(ESTIMATED_COST_DISCLAIMER);
    }
    if (incompleteCount > 0) {
      disclaimers.push(INCOMPLETE_COST_DISCLAIMER);
    }
    if (staleListingCount > 0) {
      disclaimers.push(STALE_DATA_DISCLAIMER);
    }

    const noopSuffix =
      noopReadyCount > 0
        ? ` Sebanyak ${noopReadyCount} listing yang sudah memenuhi target tidak dimasukkan ke proposal.`
        : "";

    await ctx.emitEvent(
      buildGroundedResponseSummary({
        templateId: "proposal_ready",
        title: "Draf Proposal Siap Ditinjau",
        body: `Draf proposal versi ${createdProposal.version} dengan ${createdProposal.itemCount} item telah dibuat.${noopSuffix} Silakan tinjau dan setujui melalui halaman Persetujuan sebelum perubahan harga dieksekusi.`,
        facts: {
          proposalId: createdProposal.proposalId,
          version: createdProposal.version,
          itemCount: createdProposal.itemCount,
          status: createdProposal.status,
          expiresAt: createdProposal.expiresAt.toISOString(),
          rejectedCount: rejectedItems.length,
          noopExcludedCount: noopReadyCount,
        },
        disclaimers,
        registry,
      }),
    );
    return { finalStatus: "COMPLETED" };
  }

  // Branch B2: RECOMMEND, OR PROPOSE when proposalCreationPort === null, OR all ready items are no-op.
  // STRICT: Zero fake `proposal_ref` emitted!
  await emitProgress(ctx, {
    stage: "validate",
    status: "done",
    message: "Validasi angka dan hasil rekomendasi selesai.",
  });

  const registry = new TrustedNumberRegistry();
  registry.addInteger(batchResult.summary.requestedCount);
  registry.addInteger(batchResult.summary.readyCount);
  registry.addInteger(batchResult.summary.rejectedCount);
  registry.addDecimalRatePercent(targetMarginRate);

  const headerSegments: GroundedTextSegment[] = [
    trustedText(
      `Rekomendasi harga selesai diproses: ${batchResult.summary.readyCount} siap, ${batchResult.summary.rejectedCount} ditolak dari ${batchResult.summary.requestedCount} listing.`,
    ),
  ];

  const bulletBlocks: GroundedTextSegment[][] = [];

  for (const item of readyItems) {
    const rec = item.recommendation;
    const context = listingContexts.get(item.listingId);
    registry.addIdr(rec.expectedPrice);
    registry.addIdr(rec.targetPrice);
    registry.addDecimalRatePercent(rec.currentMargin);
    registry.addDecimalRatePercent(rec.targetMargin);
    const estTag = rec.costCompleteness === "ESTIMATED" ? " [ESTIMATED]" : "";
    const noopTag =
      item.targetAlreadyMet || rec.expectedPrice === rec.targetPrice ? " [TARGET TERCAPAI]" : "";
    const block: GroundedTextSegment[] = [trustedText("\n- ")];
    if (context) {
      block.push(
        untrustedLabel(context.product.name),
        trustedText(" ["),
        untrustedLabel(context.connection.displayName),
        trustedText("]"),
      );
    } else {
      block.push(trustedText(item.listingId));
    }
    block.push(
      trustedText(
        `${estTag}${noopTag}: ${formatIdrDisplay(rec.expectedPrice)} -> ${formatIdrDisplay(rec.targetPrice)} (margin ${formatPercentDisplay(rec.currentMargin)} -> ${formatPercentDisplay(rec.targetMargin)}).`,
      ),
    );
    bulletBlocks.push(block);
  }

  for (const rejected of rejectedItems) {
    const context = listingContexts.get(rejected.listingId);
    const block: GroundedTextSegment[] = [trustedText("\n- ")];
    if (context) {
      block.push(
        untrustedLabel(context.product.name),
        trustedText(" ["),
        untrustedLabel(context.connection.displayName),
        trustedText("]"),
      );
    } else {
      block.push(trustedText(rejected.listingId));
    }
    block.push(trustedText(` ditolak (${rejected.errorCode}).`));
    bulletBlocks.push(block);
  }

  const footerSegments: GroundedTextSegment[] = [];
  if (action === "PROPOSE" && ctx.proposalCreationPort === null) {
    footerSegments.push(
      trustedText(
        "\nCatatan: Pembuatan draf proposal belum diaktifkan pada CORE-07; belum ada proposal yang dibuat.",
      ),
    );
  } else if (action === "PROPOSE" && proposalEligibleItems.length === 0) {
    footerSegments.push(
      trustedText(
        "\nCatatan: Tidak ada perubahan harga yang diperlukan untuk diajukan sebagai proposal (seluruh target sudah tercapai atau ditolak guardrail).",
      ),
    );
  }

  const skipDisclosure = buildSkipDisclosureNote({
    incompleteCount,
    missingFeeCount,
    invalidDataCount,
    missingPriceCount,
    invalidPriceCount,
    inactiveCount,
    catalogTruncated,
    nestedListingsTruncatedCount,
    registry,
  });
  if (skipDisclosure.length > 0) {
    footerSegments.push(trustedText(skipDisclosure));
  }

  const clamped = clampSegmentedBodyBlocks(headerSegments, bulletBlocks, footerSegments);
  const finalBodySegments: GroundedTextSegment[] = [...clamped.segments];
  if (clamped.omittedBulletCount > 0) {
    registry.addInteger(clamped.omittedBulletCount);
    finalBodySegments.push(
      trustedText(
        `\n(${clamped.omittedBulletCount} baris diringkas karena batas panjang ringkasan; rincian lengkap tersedia pada data terstruktur.)`,
      ),
    );
  }

  const disclaimers: string[] = [CONTRIBUTION_MARGIN_DISCLAIMER, PROJECTION_SENSITIVITY_DISCLAIMER];
  if (readyItems.some((i) => i.recommendation.costCompleteness === "ESTIMATED")) {
    disclaimers.push(ESTIMATED_COST_DISCLAIMER);
  }
  if (incompleteCount > 0 || rejectedItems.some((r) => r.errorCode === "COST_INCOMPLETE")) {
    disclaimers.push(INCOMPLETE_COST_DISCLAIMER);
  }
  if (action === "PROPOSE" && ctx.proposalCreationPort === null) {
    disclaimers.push(PROPOSAL_DEFERRED_CORE09_DISCLAIMER);
  }

  await ctx.emitEvent(
    buildSegmentedGroundedResponseSummary({
      templateId: "recommendation_ready",
      titleSegments: [trustedText("Rekomendasi Harga Siap Ditinjau")],
      bodySegments: finalBodySegments,
      facts: {
        action,
        proposalCreated: false,
        proposalPortAvailable: ctx.proposalCreationPort !== null,
        proposalEligibleCount: proposalEligibleItems.length,
        noopExcludedCount: noopReadyCount,
        incompleteCount,
        missingFeeCount,
        invalidDataCount,
        missingPriceCount,
        invalidPriceCount,
        inactiveCount,
        staleListingCount,
        catalogTruncated,
        nestedListingsTruncatedCount,
        skippedListings: skipped,
        summary: {
          requestedCount: batchResult.summary.requestedCount,
          readyCount: batchResult.summary.readyCount,
          rejectedCount: batchResult.summary.rejectedCount,
          excludedWithoutValidVolumeCount:
            batchResult.summary.aggregatedMonthlyImpact.excludedWithoutValidVolumeCount,
          isSensitivitySimulation: true,
          disclaimer: batchResult.summary.aggregatedMonthlyImpact.disclaimer,
          aggregatedMonthlyDelta:
            batchResult.summary.aggregatedMonthlyImpact.totalMonthlyDelta !== null
              ? batchResult.summary.aggregatedMonthlyImpact.totalMonthlyDelta.toString(10)
              : null,
        },
        recommendations: readyItems.map((item) => {
          const rec = item.recommendation;
          const breakEvenPrice =
            typeof rec.assumptions.breakEvenPriceIdr === "string"
              ? rec.assumptions.breakEvenPriceIdr
              : null;
          const breakEvenDropRate =
            typeof rec.assumptions.breakEvenDropRate === "string"
              ? rec.assumptions.breakEvenDropRate
              : null;
          return {
            recommendationId: rec.id,
            listingId: item.listingId,
            mode: rec.mode,
            expectedPrice: rec.expectedPrice.toString(10),
            targetPrice: rec.targetPrice.toString(10),
            unitCost: rec.unitCost.toString(10),
            feeRate: formatDecimalRate(rec.feeRate),
            breakEvenPrice,
            currentContribution: rec.currentContribution.toString(10),
            targetContribution: rec.targetContribution.toString(10),
            currentMargin: formatDecimalRate(rec.currentMargin),
            targetMargin: formatDecimalRate(rec.targetMargin),
            monthlyUnits:
              rec.monthlyUnitsScaled !== null
                ? formatScaledSalesUnits(rec.monthlyUnitsScaled)
                : null,
            monthlyDelta: formatNullableIdrToString(rec.monthlyDelta),
            breakEvenDropRate,
            riskScenarios: rec.riskScenarios,
            assumptions: rec.assumptions,
            costVersion: rec.costVersion,
            snapshotVersion: rec.snapshotVersion,
            costCompleteness: rec.costCompleteness,
            targetAlreadyMet: item.targetAlreadyMet,
            isSensitivitySimulation: true,
            disclaimer:
              typeof rec.assumptions.riskDisclaimer === "string"
                ? rec.assumptions.riskDisclaimer
                : RISK_SENSITIVITY_DISCLAIMER,
          };
        }),
        rejected: rejectedItems.map((r) => ({
          listingId: r.listingId,
          errorCode: r.errorCode,
          message: r.message,
        })),
      },
      disclaimers,
      registry,
    }),
  );

  return { finalStatus: "COMPLETED" };
}
