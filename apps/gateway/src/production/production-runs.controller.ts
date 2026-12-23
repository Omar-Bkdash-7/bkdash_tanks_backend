import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  PRODUCTION_RUNS_CANCEL_RPC,
  PRODUCTION_RUNS_COMPLETE_RPC,
  PRODUCTION_RUNS_CREATE_RPC,
  PRODUCTION_RUNS_GET_RPC,
  PRODUCTION_RUNS_LIST_RPC,
  PRODUCTION_RUNS_RESEND_RPC,
  PRODUCTION_RUNS_REVERSE_RPC,
  PRODUCTION_RUNS_START_RPC,
  PRODUCTION_RUNS_UPDATE_RPC,
  runCancelMessageSchema,
  runCancelResponseSchema,
  runCompleteMessageSchema,
  runCompleteResponseSchema,
  runCreateMessageSchema,
  runCreateResponseSchema,
  runGetMessageSchema,
  runGetResponseSchema,
  runResendMessageSchema,
  runResendResponseSchema,
  runReverseMessageSchema,
  runReverseResponseSchema,
  runStartMessageSchema,
  runStartResponseSchema,
  runUpdateMessageSchema,
  runUpdateResponseSchema,
  runsListMessageSchema,
  runsListResponseSchema,
  type AccessTokenClaims,
  type RunsListMessage,
  type RunsListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { idParam, runsListQuery } from './production.schemas.js';

const runCreateBody = runCreateMessageSchema.omit({ actor: true });
const runUpdateBody = runUpdateMessageSchema.omit({ actor: true, runId: true });
const runCancelBody = runCancelMessageSchema.omit({ actor: true, runId: true });
const runReverseBody = runReverseMessageSchema.omit({ actor: true, runId: true });
const runCompleteBody = runCompleteMessageSchema.omit({ actor: true, runId: true });

/**
 * The production-run routes (M3.7, 07-production.md):
 * `/v1/production-runs`. Planning, editing and the transitions (start,
 * complete, cancel, resend, reverse) each forward one contract message to
 * production, which owns the state machine and the inventory call.
 */
@ApiTags('production')
@ApiBearerAuth('authAccessToken')
@Controller('production-runs')
export class ProductionRunsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  /**
   * One run transition. The reply schema is the CONTRACT's, passed by the
   * caller: a run transition answers a different message per route, and
   * duplicating the envelope here would let the two drift (M7.6).
   */
  private async run(
    queue: string,
    request: z.ZodType,
    payload: unknown,
    reply: z.ZodType,
  ): Promise<unknown> {
    const response = await this.rpc.call<{
      ok: boolean;
      run?: unknown;
      reason?: string;
    }>({
      queue,
      request,
      payload,
      response: reply,
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return response.run;
  }

  @Get()
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'List runs' })
  async list(
    @Query(new ZodValidationPipe(runsListQuery))
    query: z.infer<typeof runsListQuery>,
  ) {
    const response = await this.rpc.call<RunsListResponse>({
      queue: PRODUCTION_RUNS_LIST_RPC,
      request: runsListMessageSchema,
      payload: query satisfies RunsListMessage,
      response: runsListResponseSchema,
    });
    return {
      runs: response.runs,
      total: response.total,
      limit: response.limit,
      offset: response.offset,
    };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: "Plan a run from its outputs' recipes" })
  async create(
    @CurrentUser() user: AccessTokenClaims,
    @Body(new ZodValidationPipe(runCreateBody))
    body: z.infer<typeof runCreateBody>,
  ) {
    return {
      run: await this.run(
        PRODUCTION_RUNS_CREATE_RPC,
        runCreateMessageSchema,
        { ...body, actor: actorOf(user) },
        runCreateResponseSchema,
      ),
    };
  }

  @Get(':runId')
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'One run with materials and outputs' })
  async get(@Param('runId', new ZodValidationPipe(idParam)) runId: string) {
    return {
      run: await this.run(
        PRODUCTION_RUNS_GET_RPC,
        runGetMessageSchema,
        { runId },
        runGetResponseSchema,
      ),
    };
  }

  @Patch(':runId')
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Edit a PLANNED or IN_PROGRESS run' })
  async update(
    @CurrentUser() user: AccessTokenClaims,
    @Param('runId', new ZodValidationPipe(idParam)) runId: string,
    @Body(new ZodValidationPipe(runUpdateBody))
    body: z.infer<typeof runUpdateBody>,
  ) {
    return {
      run: await this.run(
        PRODUCTION_RUNS_UPDATE_RPC,
        runUpdateMessageSchema,
        { ...body, runId, actor: actorOf(user) },
        runUpdateResponseSchema,
      ),
    };
  }

  @Post(':runId/start')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Start a run' })
  async start(
    @CurrentUser() user: AccessTokenClaims,
    @Param('runId', new ZodValidationPipe(idParam)) runId: string,
  ) {
    return {
      run: await this.run(
        PRODUCTION_RUNS_START_RPC,
        runStartMessageSchema,
        { runId, actor: actorOf(user) },
        runStartResponseSchema,
      ),
    };
  }

  @Post(':runId/complete')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Complete a run (consumes the materials in inventory)' })
  async complete(
    @CurrentUser() user: AccessTokenClaims,
    @Param('runId', new ZodValidationPipe(idParam)) runId: string,
    @Body(new ZodValidationPipe(runCompleteBody))
    body: z.infer<typeof runCompleteBody>,
  ) {
    return {
      run: await this.run(
        PRODUCTION_RUNS_COMPLETE_RPC,
        runCompleteMessageSchema,
        { ...body, runId, actor: actorOf(user) },
        runCompleteResponseSchema,
      ),
    };
  }

  @Post(':runId/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Cancel a run' })
  async cancel(
    @CurrentUser() user: AccessTokenClaims,
    @Param('runId', new ZodValidationPipe(idParam)) runId: string,
    @Body(new ZodValidationPipe(runCancelBody))
    body: z.infer<typeof runCancelBody>,
  ) {
    return {
      run: await this.run(
        PRODUCTION_RUNS_CANCEL_RPC,
        runCancelMessageSchema,
        { ...body, runId, actor: actorOf(user) },
        runCancelResponseSchema,
      ),
    };
  }

  @Post(':runId/resend')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Re-send a rejected run to inventory' })
  async resend(
    @CurrentUser() user: AccessTokenClaims,
    @Param('runId', new ZodValidationPipe(idParam)) runId: string,
  ) {
    return {
      run: await this.run(
        PRODUCTION_RUNS_RESEND_RPC,
        runResendMessageSchema,
        { runId, actor: actorOf(user) },
        runResendResponseSchema,
      ),
    };
  }

  @Post(':runId/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Reverse a completed run' })
  async reverse(
    @CurrentUser() user: AccessTokenClaims,
    @Param('runId', new ZodValidationPipe(idParam)) runId: string,
    @Body(new ZodValidationPipe(runReverseBody))
    body: z.infer<typeof runReverseBody>,
  ) {
    return {
      run: await this.run(
        PRODUCTION_RUNS_REVERSE_RPC,
        runReverseMessageSchema,
        { ...body, runId, actor: actorOf(user) },
        runReverseResponseSchema,
      ),
    };
  }
}
