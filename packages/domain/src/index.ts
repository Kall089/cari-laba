export {
  AppError,
  ERROR_STATUS_MAP,
  isAppError,
  toAppError,
  type AppErrorOptions,
  type ErrorCode,
  type PublicErrorBody,
  type ValidationErrorDetail,
} from "./errors/app-error";

export {
  assertOwnerRole,
  assertWorkspaceActiveForMutation,
  assertWorkspaceOwnership,
  isGeminiConsentActive,
  type ActorContext,
  type UserAccountStatus,
  type WorkspaceResetState,
  type WorkspaceRole,
} from "./auth/actor-context";

export {
  loginRequestSchema,
  normalizeEmail,
  toMeResponseDto,
  type LoginRequest,
  type MeResponseDto,
} from "./auth/schemas";

export type {
  AuthMembershipRecord,
  AuthRepository,
  AuthSessionRecord,
  AuthUserRecord,
  AuthWorkspaceRecord,
  CreateSessionInput,
  LoginRateLimitBucketSpec,
  LoginRateLimitConsumptionResult,
  LoginRateLimitRecord,
  SessionWithActorRecords,
} from "./auth/ports";
