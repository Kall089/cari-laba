import {
  AGENT_EVENT_SCHEMA_VERSION,
  AppError,
  compareRates,
  evaluateListingProfitability,
  MARGIN_REVIEW_WORKFLOW_DEFAULTS,
  MAX_RECOMMENDATION_LISTINGS,
  parseUnitIntervalDecimalRate,
  resolveAuthoritativeConnectionFeeRate,
  type ActorContext,
  type AgentCatalogReadPort,
  type AgentClarificationOption,
  type AgentEventPayload,
  type AgentRecommendationPort,
  type CreateAgentRunRequest,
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
  buildApprovalRefusalSummary,
  buildGreetingSummary,
  buildGroundedResponseSummary,
  buildOfftopicSummary,
  buildSegmentedGroundedResponseSummary,
  buildUnsupportedFixedOfferSummary,
  CONTRIBUTION_MARGIN_DISCLAIMER,
  ESTIMATED_COST_DISCLAIMER,
  formatIdrDisplay,
  formatPercentDisplay,
  INCOMPLETE_COST_DISCLAIMER,
  PROJECTION_SENSITIVITY_DISCLAIMER,
  PROPOSAL_DEFERRED_CORE09_DISCLAIMER,
  trustedText,
  TrustedNumberRegistry,
  untrustedLabel,
  type GroundedTextSegment,
} from "../validator/templates-and-grounding";

/**
 * CORE-07 Deterministic Guided `margin_review` Workflow (`T-CORE-07-AI`, `ADR-008`).
 *
 * Guarantees:
 * - Zero LLM / Gemini dependencies.
 * - Zero marketplace write operations.
 * - Emits `progress` events ONLY as real internal service calls start/complete/fail.
 * - Reuses CORE-03/05/06 services/domain calculators via ports (never invents numbers).
 * - Never coerces missing cost or missing fee rate to 0; tracks `INCOMPLETE` & `ESTIMATED` explicitly.
 * - Never emits fake `proposal_ref` when `proposalCreationPort === null` (`DG-CORE-07-C`).
 */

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
  readonly currentMargin: DecimalRate;
  readonly breakEvenPrice: IdrAmount;
  readonly costCompleteness: "COMPLETE" | "ESTIMATED";
  readonly costVersion: number;
}

interface SkippedMarginListing {
  readonly listingId: string;
  readonly productName: string;
  readonly connectionDisplayName: string;
  readonly reason: "COST_INCOMPLETE" | "MISSING_FEE_RATE" | "MISSING_PRICE";
}

function formatListingLabel(context: RecommendationListingContext): string {
  const variantSuffix = context.listing.variantLabel ? ` (${context.listing.variantLabel})` : "";
  const priceSuffix =
    context.listing.price !== null ? ` — ${formatIdrDisplay(context.listing.price)}` : "";
  return `${context.product.name}${variantSuffix} · ${context.connection.displayName}${priceSuffix}`;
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
      (l.title && l.title.toLowerCase().includes(needle)) ||
      (l.variantLabel && l.variantLabel.toLowerCase().includes(needle)),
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
  let targetMarginPctStr: string;
  let explicitPricing: RecommendationPricingInputDto | undefined;
  let connectionIdFilter: string | undefined;
  let productIdFilter: string | undefined;
  let explicitListingIds: readonly string[] | undefined;
  let queryText: string | null = null;

  if (route.kind === "structured_workflow") {
    const wf = route.workflow;
    action = wf.action;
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

  // Step 1: get_products (real service call through catalogPort)
  ctx.checkDeadline();
  await emitProgress(ctx, {
    stage: "tool",
    toolName: "get_products",
    status: "running",
    message: "Membaca katalog produk dan koneksi marketplace workspace.",
  });

  let connections;
  let catalogProducts: readonly ProductCatalogItemDto[];
  try {
    connections = await ctx.catalogPort.listConnections(ctx.actor);
    if (connectionIdFilter && !connections.some((c) => c.id === connectionIdFilter)) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Koneksi marketplace tidak ditemukan pada workspace ini.",
      });
    }

    catalogProducts = await ctx.catalogPort.listCatalogProducts(ctx.actor, {
      ...(connectionIdFilter ? { connectionId: connectionIdFilter } : {}),
      limit: 100,
    });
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
    message: "Katalog produk berhasil dibaca.",
  });

  // Scope resolution & ambiguity handling
  let scopedProducts = catalogProducts;
  if (productIdFilter) {
    scopedProducts = catalogProducts.filter((p) => p.id === productIdFilter);
    if (scopedProducts.length === 0) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Produk yang diminta tidak ditemukan pada workspace ini.",
      });
    }
  } else if (queryText) {
    const matched = catalogProducts.filter((p) => matchesProductQuery(p, queryText!));
    if (matched.length > 1) {
      const options: AgentClarificationOption[] = matched.slice(0, 20).map((p) => ({
        id: p.id,
        label: p.sku ? `${p.name} (${p.sku})` : p.name,
        description: `${p.listings.length} listing aktif ditemukan.`,
        kind: "product",
      }));
      await ctx.emitEvent({
        type: "clarification",
        schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
        kind: "product",
        question: `Ditemukan beberapa produk yang cocok dengan "${queryText}". Pilih produk spesifik yang ingin dianalisis.`,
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

  let candidateListingIds: string[];
  if (explicitListingIds && explicitListingIds.length > 0) {
    candidateListingIds = [...explicitListingIds];
  } else {
    const listingSet = new Set<string>();
    for (const product of scopedProducts) {
      for (const listing of product.listings) {
        if (!connectionIdFilter || listing.connectionId === connectionIdFilter) {
          listingSet.add(listing.id);
        }
      }
    }
    candidateListingIds = [...listingSet];
  }

  if (candidateListingIds.length === 0) {
    const registry = new TrustedNumberRegistry();
    await ctx.emitEvent(
      buildGroundedResponseSummary({
        templateId: "no_data",
        title: "Tidak Ada Listing dalam Cakupan",
        body: "Tidak ditemukan listing marketplace yang cocok dengan cakupan permintaan Anda. Pastikan koneksi toko telah disinkronkan atau periksa kembali filter produk.",
        facts: { evaluatedCount: 0, lowMarginCount: 0, incompleteCount: 0 },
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

  // Disambiguation for multi-variant / multi-connection explicit or relative pricing without listingIds
  if (
    !explicitListingIds &&
    explicitPricing &&
    (explicitPricing.mode === "EXPLICIT_PRICE" || explicitPricing.mode === "RELATIVE_PRICE") &&
    listingContexts.size > 1
  ) {
    const options: AgentClarificationOption[] = [...listingContexts.values()]
      .slice(0, 20)
      .map((item) => ({
        id: item.listing.id,
        label: formatListingLabel(item),
        kind: "listing",
      }));
    await ctx.emitEvent({
      type: "clarification",
      schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
      kind: "listing",
      question:
        "Terdapat beberapa listing atau varian pada cakupan ini. Pilih listing spesifik sebelum menghitung harga nominal atau relatif.",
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

  // Step 3: calculate_margins (deterministic CORE-05 profitability engine)
  ctx.checkDeadline();
  await emitProgress(ctx, {
    stage: "tool",
    toolName: "calculate_margins",
    status: "running",
    message: "Menghitung margin kontribusi dengan domain engine deterministik.",
  });

  const evaluated: EvaluatedMarginListing[] = [];
  const skipped: SkippedMarginListing[] = [];

  for (const id of candidateListingIds) {
    const item = listingContexts.get(id);
    if (!item) {
      continue;
    }

    if (item.listing.price === null || item.listing.price <= 0n) {
      skipped.push({
        listingId: item.listing.id,
        productName: item.product.name,
        connectionDisplayName: item.connection.displayName,
        reason: "MISSING_PRICE",
      });
      continue;
    }

    if (!item.latestCost || item.latestCost.completeness === "INCOMPLETE") {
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
    } catch {
      skipped.push({
        listingId: item.listing.id,
        productName: item.product.name,
        connectionDisplayName: item.connection.displayName,
        reason: "MISSING_FEE_RATE",
      });
      continue;
    }

    const prof = evaluateListingProfitability({
      sellingPrice: item.listing.price,
      costRecord: item.latestCost,
      effectiveFeeRate: feeRate,
      listingCurrencyCode: item.listing.currencyCode,
    });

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
      currentMargin: prof.current.margin,
      breakEvenPrice: prof.breakEven.breakEvenPrice,
      costCompleteness: item.latestCost.completeness === "ESTIMATED" ? "ESTIMATED" : "COMPLETE",
      costVersion: item.latestCost.version,
    });
  }

  ctx.recordToolCall("calculate_margins", "done");
  await emitProgress(ctx, {
    stage: "tool",
    toolName: "calculate_margins",
    status: "done",
    message: "Perhitungan margin kontribusi selesai.",
  });

  const lowMarginListings = evaluated.filter(
    (entry) => compareRates(entry.currentMargin, maxMarginRate) <= 0,
  );
  const incompleteCount = skipped.filter((s) => s.reason === "COST_INCOMPLETE").length;
  const estimatedCount = evaluated.filter((e) => e.costCompleteness === "ESTIMATED").length;

  // Branch A: ANALYSIS_ONLY
  if (action === "ANALYSIS_ONLY") {
    const registry = new TrustedNumberRegistry();
    registry.addDecimalRatePercent(maxMarginRate);
    registry.addInteger(evaluated.length);
    registry.addInteger(lowMarginListings.length);
    registry.addInteger(incompleteCount);
    registry.addInteger(estimatedCount);
    registry.addInteger(skipped.length);

    const disclaimers: string[] = [CONTRIBUTION_MARGIN_DISCLAIMER];
    if (estimatedCount > 0) {
      disclaimers.push(ESTIMATED_COST_DISCLAIMER);
    }
    if (incompleteCount > 0) {
      disclaimers.push(INCOMPLETE_COST_DISCLAIMER);
    }

    if (lowMarginListings.length === 0) {
      const skippedNote =
        incompleteCount > 0
          ? ` Terdapat ${incompleteCount} listing dilewati karena biaya wajib belum lengkap (INCOMPLETE).`
          : "";
      await ctx.emitEvent(
        buildGroundedResponseSummary({
          templateId: "no_data",
          title: "Tidak Ada Listing dengan Margin Rendah",
          body: `Dari ${evaluated.length} listing yang tervalidasi, tidak ditemukan listing dengan margin kontribusi pada atau di bawah ${formatPercentDisplay(maxMarginRate)}.${skippedNote}`,
          facts: {
            action,
            maxMarginPct: maxMarginPctStr,
            evaluatedCount: evaluated.length,
            lowMarginCount: 0,
            incompleteCount,
            estimatedCount,
            skippedListings: skipped,
          },
          disclaimers,
          registry,
        }),
      );
      return { finalStatus: "COMPLETED" };
    }

    const bodySegments: GroundedTextSegment[] = [
      trustedText(
        `Ditemukan ${lowMarginListings.length} listing dengan margin kontribusi <= ${formatPercentDisplay(maxMarginRate)} (dari ${evaluated.length} listing tervalidasi):`,
      ),
    ];
    for (const item of lowMarginListings.slice(0, 10)) {
      registry.addIdr(item.sellingPrice);
      registry.addIdr(item.currentContribution);
      registry.addIdr(item.breakEvenPrice);
      registry.addDecimalRatePercent(item.currentMargin);
      const estTag = item.costCompleteness === "ESTIMATED" ? " [ESTIMATED]" : "";
      bodySegments.push(trustedText("\n- "), untrustedLabel(item.productName));
      if (item.variantLabel) {
        bodySegments.push(trustedText(" ("), untrustedLabel(item.variantLabel), trustedText(")"));
      }
      bodySegments.push(
        trustedText(" ["),
        untrustedLabel(item.connectionDisplayName),
        trustedText(
          `]${estTag}: harga ${formatIdrDisplay(item.sellingPrice)}, margin ${formatPercentDisplay(item.currentMargin)}, kontribusi ${formatIdrDisplay(item.currentContribution)}, break-even ${formatIdrDisplay(item.breakEvenPrice)}.`,
        ),
      );
    }
    if (incompleteCount > 0) {
      bodySegments.push(
        trustedText(
          `\nCatatan: ${incompleteCount} listing dilewati karena konfigurasi biaya berstatus INCOMPLETE.`,
        ),
      );
    }

    await ctx.emitEvent(
      buildSegmentedGroundedResponseSummary({
        templateId: "margin_list",
        titleSegments: [trustedText("Hasil Analisis Margin Kontribusi")],
        bodySegments,
        facts: {
          action,
          maxMarginPct: maxMarginPctStr,
          evaluatedCount: evaluated.length,
          lowMarginCount: lowMarginListings.length,
          incompleteCount,
          estimatedCount,
          items: lowMarginListings.map((item) => ({
            listingId: item.listingId,
            productId: item.productId,
            productName: item.productName,
            connectionDisplayName: item.connectionDisplayName,
            sellingPrice: item.sellingPrice.toString(10),
            unitCost: item.unitCost.toString(10),
            currentContribution: item.currentContribution.toString(10),
            currentMargin: formatPercentDisplay(item.currentMargin),
            breakEvenPrice: item.breakEvenPrice.toString(10),
            costCompleteness: item.costCompleteness,
            costVersion: item.costVersion,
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
  // Select target listings: explicit user selection if supplied, otherwise low-margin listings.
  const targetListingIds =
    explicitListingIds && explicitListingIds.length > 0
      ? [...explicitListingIds]
      : lowMarginListings.map((item) => item.listingId);

  if (targetListingIds.length === 0) {
    const registry = new TrustedNumberRegistry();
    registry.addDecimalRatePercent(maxMarginRate);
    registry.addInteger(evaluated.length);
    registry.addInteger(incompleteCount);
    const disclaimers: string[] = [CONTRIBUTION_MARGIN_DISCLAIMER];
    if (incompleteCount > 0) {
      disclaimers.push(INCOMPLETE_COST_DISCLAIMER);
    }

    const skippedNote =
      incompleteCount > 0
        ? ` Sebanyak ${incompleteCount} listing dilewati karena biaya wajib belum lengkap (INCOMPLETE).`
        : "";

    await ctx.emitEvent(
      buildGroundedResponseSummary({
        templateId: "no_data",
        title: "Tidak Ada Listing untuk Direkomendasikan",
        body: `Tidak ada listing yang memenuhi kriteria rekomendasi margin <= ${formatPercentDisplay(maxMarginRate)} dari ${evaluated.length} listing tervalidasi.${skippedNote}`,
        facts: {
          action,
          maxMarginPct: maxMarginPctStr,
          evaluatedCount: evaluated.length,
          eligibleCount: 0,
          incompleteCount,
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
      question: `Ditemukan ${targetListingIds.length} listing yang memenuhi syarat, melebihi batas maksimal ${MAX_RECOMMENDATION_LISTINGS} listing per rekomendasi. Pilih maksimal ${MAX_RECOMMENDATION_LISTINGS} listing untuk dilanjutkan.`,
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

  // Branch B1: PROPOSE with wired ProposalCreationPort (CORE-09+ future wiring)
  if (action === "PROPOSE" && ctx.proposalCreationPort !== null && readyItems.length > 0) {
    ctx.checkDeadline();
    if (ctx.verifyWorkspaceActive) {
      await ctx.verifyWorkspaceActive();
    }
    await emitProgress(ctx, {
      stage: "propose",
      status: "running",
      message: "Membuat draf proposal dari rekomendasi tervalidasi.",
    });

    let createdProposal;
    try {
      createdProposal = await ctx.proposalCreationPort.createDraftProposalFromRecommendations(
        ctx.actor,
        {
          agentRunId: ctx.runId,
          recommendationIds: readyItems.map((item) => item.recommendation.id),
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

    const disclaimers: string[] = [
      CONTRIBUTION_MARGIN_DISCLAIMER,
      PROJECTION_SENSITIVITY_DISCLAIMER,
    ];
    if (readyItems.some((i) => i.recommendation.costCompleteness === "ESTIMATED")) {
      disclaimers.push(ESTIMATED_COST_DISCLAIMER);
    }

    await ctx.emitEvent(
      buildGroundedResponseSummary({
        templateId: "proposal_ready",
        title: "Draf Proposal Siap Ditinjau",
        body: `Draf proposal versi ${createdProposal.version} dengan ${createdProposal.itemCount} item telah dibuat. Silakan tinjau dan setujui melalui halaman Persetujuan sebelum perubahan harga dieksekusi.`,
        facts: {
          proposalId: createdProposal.proposalId,
          version: createdProposal.version,
          itemCount: createdProposal.itemCount,
          status: createdProposal.status,
          expiresAt: createdProposal.expiresAt.toISOString(),
          rejectedCount: rejectedItems.length,
        },
        disclaimers,
        registry,
      }),
    );
    return { finalStatus: "COMPLETED" };
  }

  // Branch B2: RECOMMEND or PROPOSE while proposalCreationPort === null (CORE-07 default, DG-CORE-07-C).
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
  if (incompleteCount > 0) {
    registry.addInteger(incompleteCount);
  }

  const bodySegments: GroundedTextSegment[] = [
    trustedText(
      `Rekomendasi harga selesai diproses: ${batchResult.summary.readyCount} siap, ${batchResult.summary.rejectedCount} ditolak dari ${batchResult.summary.requestedCount} listing.`,
    ),
  ];

  for (const item of readyItems) {
    const rec = item.recommendation;
    const context = listingContexts.get(item.listingId);
    registry.addIdr(rec.expectedPrice);
    registry.addIdr(rec.targetPrice);
    registry.addDecimalRatePercent(rec.currentMargin);
    registry.addDecimalRatePercent(rec.targetMargin);
    const estTag = rec.costCompleteness === "ESTIMATED" ? " [ESTIMATED]" : "";
    bodySegments.push(trustedText("\n- "));
    if (context) {
      bodySegments.push(
        untrustedLabel(context.product.name),
        trustedText(" ["),
        untrustedLabel(context.connection.displayName),
        trustedText("]"),
      );
    } else {
      bodySegments.push(trustedText(item.listingId));
    }
    bodySegments.push(
      trustedText(
        `${estTag}: ${formatIdrDisplay(rec.expectedPrice)} -> ${formatIdrDisplay(rec.targetPrice)} (margin ${formatPercentDisplay(rec.currentMargin)} -> ${formatPercentDisplay(rec.targetMargin)}).`,
      ),
    );
  }

  for (const rejected of rejectedItems) {
    const context = listingContexts.get(rejected.listingId);
    bodySegments.push(trustedText("\n- "));
    if (context) {
      bodySegments.push(
        untrustedLabel(context.product.name),
        trustedText(" ["),
        untrustedLabel(context.connection.displayName),
        trustedText("]"),
      );
    } else {
      bodySegments.push(trustedText(rejected.listingId));
    }
    bodySegments.push(trustedText(` ditolak (${rejected.errorCode}).`));
  }

  if (action === "PROPOSE" && ctx.proposalCreationPort === null) {
    bodySegments.push(
      trustedText(
        "\nCatatan: Pembuatan draf proposal belum diaktifkan pada CORE-07; belum ada proposal yang dibuat.",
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
      bodySegments,
      facts: {
        action,
        proposalCreated: false,
        proposalPortAvailable: ctx.proposalCreationPort !== null,
        summary: {
          requestedCount: batchResult.summary.requestedCount,
          readyCount: batchResult.summary.readyCount,
          rejectedCount: batchResult.summary.rejectedCount,
          aggregatedMonthlyDelta:
            batchResult.summary.aggregatedMonthlyImpact.totalMonthlyDelta !== null
              ? batchResult.summary.aggregatedMonthlyImpact.totalMonthlyDelta.toString(10)
              : null,
        },
        recommendations: readyItems.map((item) => ({
          recommendationId: item.recommendation.id,
          listingId: item.listingId,
          expectedPrice: item.recommendation.expectedPrice.toString(10),
          targetPrice: item.recommendation.targetPrice.toString(10),
          currentMargin: formatPercentDisplay(item.recommendation.currentMargin),
          targetMargin: formatPercentDisplay(item.recommendation.targetMargin),
          costVersion: item.recommendation.costVersion,
          costCompleteness: item.recommendation.costCompleteness,
          targetAlreadyMet: item.targetAlreadyMet,
        })),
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
