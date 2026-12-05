import { Module } from '@nestjs/common';
import { TaskSpecController } from './task-spec.controller';
import { TaskSpecService } from './task-spec.service';

@Module({
  controllers: [TaskSpecController],
  providers: [TaskSpecService],
})
export class TaskSpecModule {}
