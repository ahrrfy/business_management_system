export const RUNTIME_DML_PRIVILEGES: string;
export const MIGRATION_DDL_PRIVILEGES: string;

export interface AppUserProvisioningPlan {
  container: string;
  db: string;
  user: string;
  appHost: string;
  rootPassword: string;
  controlRequested: boolean;
  controlDb: string;
  controlUser: string;
  migrationRequested: boolean;
  migrationUser: string;
  migrationHost: string;
  mainSql: string;
  auditImmutabilitySql: string;
  perfGrantSql: string;
}

export function buildAppUserProvisioningPlan(
  env?: Record<string, string | undefined>,
): AppUserProvisioningPlan;
