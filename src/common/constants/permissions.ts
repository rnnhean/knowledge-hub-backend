import { RoleCode } from './roles';

/** 运行时校验用的权限编码 */
export const PermissionCode = {
  documentList: 'document:list',
  documentCreate: 'document:create',
  documentEdit: 'document:edit',
  documentDelete: 'document:delete',
  documentReview: 'document:review',
  documentCategory: 'document:category',
  documentCategoryQuery: 'document:category:query',
  documentVersion: 'document:version',
  search: 'search',
  /** RAG 索引生命周期管理（重建 / 回滚 / 清理版本） */
  ragIndexAdmin: 'system:rag',
} as const;

/** 管理员自动拥有的操作权限 */
export const ADMIN_OPERATION_PERMISSIONS = [
  'document:list',
  'document:create',
  'document:edit',
  'document:delete',
  'document:review',
  'document:category',
  'document:category:query',
  'document:tag',
  'document:version',
  'search',
  'system:user',
  'system:role',
  'system:permission',
  'system:permission:create',
  'system:permission:edit',
  'system:permission:delete',
  'system:team',
  'system:statistics',
  'system:settings',
  'system:rag',
] as const;

export const ADMIN_ROLES = [RoleCode.ADMIN] as const;

/** 1 菜单 2 按钮 3 接口 */
export enum PermissionType {
  Menu = 1,
  Button = 2,
  Api = 3,
}
