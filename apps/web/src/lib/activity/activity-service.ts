import {
  computeActivityFilterFingerprint,
  decodeActivityCursor,
  DEFAULT_ACTIVITY_PAGE_LIMIT,
  encodeActivityCursor,
  formatSanitizedActorLabel,
  formatSanitizedActivitySummary,
  fromZodError,
  listActivityQuerySchema,
  listActivityResponseDtoSchema,
  type ActivityItemDto,
  type ActivityQueryFilters,
  type ActivityReadPersistencePort,
  type ActorContext,
  type ListActivityResponseDto,
} from "@carilaba/domain";

export interface ActivityServiceDependencies {
  readonly activityRepo: ActivityReadPersistencePort;
  readonly now?: () => Date;
}

/**
 * Application service for `GET /api/activity` (`CORE-12`, `ADR-013`, `FR-CORE-018`).
 *
 * Security & operational guarantees:
 * - Strictly tenant-scoped to `actor.workspaceId` (from trusted server session).
 * - Read-only: remains accessible across ALL `resetEpoch` values and even when workspace
 *   `resetState` is `RESET_FAILED` (preserving full historical audit visibility).
 * - Opaque cursor is bound to `workspaceId` + active filter fingerprint.
 * - Never returns raw `payload_redacted`, secrets, or user emails.
 */
export class ActivityService {
  private readonly activityRepo: ActivityReadPersistencePort;
  private readonly now: () => Date;

  constructor(deps: ActivityServiceDependencies) {
    this.activityRepo = deps.activityRepo;
    this.now = deps.now ?? (() => new Date());
  }

  public async listActivity(
    actor: ActorContext,
    rawQuery: unknown,
  ): Promise<ListActivityResponseDto> {
    const parsed = listActivityQuerySchema.safeParse(rawQuery);
    if (!parsed.success) {
      throw fromZodError(parsed.error);
    }

    const query = parsed.data;
    const limit = query.limit ?? DEFAULT_ACTIVITY_PAGE_LIMIT;
    const filters: ActivityQueryFilters = {
      category: query.category ?? null,
      entityType: query.entityType ?? null,
      entityId: query.entityId ?? null,
      proposalId: query.proposalId ?? null,
      executionId: query.executionId ?? null,
      agentRunId: query.agentRunId ?? null,
      resetEpoch: query.resetEpoch !== undefined ? BigInt(query.resetEpoch) : null,
    };

    const filterFingerprint = computeActivityFilterFingerprint(filters);
    const cursor = query.cursor
      ? decodeActivityCursor(query.cursor, actor.workspaceId, filterFingerprint)
      : null;

    const { rows, hasMore } = await this.activityRepo.listActivity({
      workspaceId: actor.workspaceId,
      filters,
      cursor,
      limit,
    });

    const items: ActivityItemDto[] = rows.map((row) => ({
      id: row.id,
      createdAt: row.createdAt.toISOString(),
      resetEpoch: Number(row.resetEpoch),
      correlationId: row.correlationId,
      eventType: row.eventType,
      summary: formatSanitizedActivitySummary({
        eventType: row.eventType,
        entityType: row.entityType,
        proposalVersion: row.links.proposalVersion,
        executionStatus: row.evidence.executionStatus,
        attempts: row.evidence.attempts,
        errorCode: row.evidence.errorCode,
      }),
      actor: {
        actorType: row.actorType,
        actorId: row.actorId,
        label: formatSanitizedActorLabel(row.actorType),
      },
      entity: {
        entityType: row.entityType,
        entityId: row.entityId,
      },
      links: {
        agentRunId: row.links.agentRunId,
        proposalId: row.links.proposalId,
        proposalVersion: row.links.proposalVersion,
        approvalId: row.links.approvalId,
        executionId: row.links.executionId,
        listingId: row.links.listingId,
      },
      evidence: {
        expectedPrice: row.evidence.expectedPrice,
        targetPrice: row.evidence.targetPrice,
        observedPrice: row.evidence.observedPrice,
        readBackAt: row.evidence.readBackAt ? row.evidence.readBackAt.toISOString() : null,
        providerRequestId: row.evidence.providerRequestId,
        executionStatus: row.evidence.executionStatus,
        attempts: row.evidence.attempts,
        errorCode: row.evidence.errorCode,
      },
    }));

    const lastRow = rows.at(-1);
    const nextCursor =
      hasMore && lastRow
        ? encodeActivityCursor({
            workspaceId: actor.workspaceId,
            filterFingerprint,
            createdAt: lastRow.createdAt,
            id: lastRow.id,
          })
        : null;

    return listActivityResponseDtoSchema.parse({
      items,
      nextCursor,
      asOf: this.now().toISOString(),
    });
  }
}
