import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
} from '@nestjs/common';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { PermissionCode } from '../common/constants/permissions';
import { RagIndexVersionDto } from './dto/rag-index.dto';
import { RagIndexAdminService } from './rag-index-admin.service';

/**
 * RAG 索引生命周期管理（仅管理员）。
 *
 * 重建是异步任务：POST 返回 job，GET status 轮询；
 * 重建成功才切别名，失败时当前检索不受影响。
 */
@Controller('rag/index')
export class RagIndexAdminController {
  constructor(private readonly admin: RagIndexAdminService) {}

  @Get('status')
  @RequirePermission(PermissionCode.ragIndexAdmin)
  status() {
    return this.admin.status();
  }

  @Post('rebuild')
  @HttpCode(202)
  @RequirePermission(PermissionCode.ragIndexAdmin)
  rebuild() {
    return this.admin.startRebuild();
  }

  @Post('rollback')
  @HttpCode(200)
  @RequirePermission(PermissionCode.ragIndexAdmin)
  rollback(@Body() dto: RagIndexVersionDto) {
    return this.admin.rollback(dto.index);
  }

  @Delete('versions/:index')
  @RequirePermission(PermissionCode.ragIndexAdmin)
  deleteVersion(@Param() params: RagIndexVersionDto) {
    return this.admin.deleteVersion(params.index);
  }
}
