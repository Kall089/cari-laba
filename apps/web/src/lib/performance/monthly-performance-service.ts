import {
  AppError,
  assertOwnerRole,
  computeMonthlyPerformance,
  monthlyPerformanceWindow,
  toMonthlyPerformanceResponseDto,
  type ActorContext,
  type GetMonthlyPerformanceQuery,
  type MonthlyPerformanceReadPort,
  type MonthlyPerformanceResponseDto,
} from "@carilaba/domain";

export interface MonthlyPerformanceServiceDependencies {
  readonly performanceRepo: MonthlyPerformanceReadPort;
  readonly now?: () => Date;
}

export class MonthlyPerformanceService {
  private readonly performanceRepo: MonthlyPerformanceReadPort;
  private readonly now: () => Date;

  constructor(deps: MonthlyPerformanceServiceDependencies) {
    this.performanceRepo = deps.performanceRepo;
    this.now = deps.now ?? (() => new Date());
  }

  public async getMonthlyPerformance(
    actor: ActorContext,
    query: GetMonthlyPerformanceQuery,
  ): Promise<MonthlyPerformanceResponseDto> {
    assertOwnerRole(actor);
    const now = this.now();
    const listings = await this.performanceRepo.loadMonthlyPerformance(actor.workspaceId, {
      connectionId: query.connectionId ?? null,
      ...monthlyPerformanceWindow(now),
    });
    if (!listings) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Koneksi toko tidak ditemukan pada workspace ini.",
      });
    }
    return toMonthlyPerformanceResponseDto(computeMonthlyPerformance(listings), now);
  }
}
