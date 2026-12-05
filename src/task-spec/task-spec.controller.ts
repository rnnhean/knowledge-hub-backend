import { BadRequestException, Body, Controller, Post } from '@nestjs/common';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { PermissionCode } from '../common/constants/permissions';
import { TaskSpecService } from './task-spec.service';

@Controller('task-specs')
export class TaskSpecController {
  constructor(private readonly service: TaskSpecService) {}

  /** Compile a declarative task spec; no database or LLM call is needed. */
  @Post('compile')
  @RequirePermission(PermissionCode.search)
  compile(@Body() body: unknown) {
    try {
      return this.service.compile(body);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : '任务规格不合法');
    }
  }
}
