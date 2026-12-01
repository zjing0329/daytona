/*
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: AGPL-3.0
 */

import { ApiProperty } from '@nestjs/swagger'
import { IsEnum, IsIn, IsOptional, IsNotEmpty, IsString, MaxLength, ValidateIf } from 'class-validator'
import { SandboxDesiredState } from '../enums/sandbox-desired-state.enum'
import { SandboxState } from '../enums/sandbox-state.enum'

export class DeleteSandboxIfMatchesDto {
  @ApiProperty({ required: false, enum: ['app_id', 'closed_app_id'] })
  @IsOptional()
  @IsIn(['app_id', 'closed_app_id'])
  appLabel?: 'app_id' | 'closed_app_id'

  @ApiProperty({ enum: SandboxState })
  @IsEnum(SandboxState)
  state: SandboxState

  @ApiProperty({ enum: SandboxDesiredState })
  @IsEnum(SandboxDesiredState)
  desiredState: SandboxDesiredState

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Expected app_id label. Pass null for an unassigned sandbox.',
  })
  @ValidateIf((_object, value) => value !== null)
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  appId: string | null
}
