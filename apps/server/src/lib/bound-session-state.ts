import { isTreeVisibleBoundSession as isSharedTreeVisibleBoundSession, type BoundSession } from '@agent-console/shared';

export function isTreeVisibleBoundSession(session: BoundSession): boolean {
  return isSharedTreeVisibleBoundSession(session);
}

export function treeVisibleBoundSessionSql(alias: string): string {
  return `${alias}.should_restore = 1 and (${alias}.status in ('starting', 'bound', 'releasing') or (${alias}.status = 'error' and ${alias}.conversation_ref not like 'pending:%'))`;
}
