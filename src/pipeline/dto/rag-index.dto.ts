import { IsString, Matches } from 'class-validator';

export class RagIndexVersionDto {
  @IsString()
  @Matches(/^[a-z0-9_]+$/, {
    message: 'index 只能包含小写字母、数字和下划线',
  })
  index!: string;
}
