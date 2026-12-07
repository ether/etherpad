'use strict';

/**
 * Returns the database settings with Etherpad's per-driver defaults filled in. Values set by the
 * admin always win.
 *
 * mysql: since 3.26.0, mysql2 refuses to fetch the server's RSA public key over a connection without
 * TLS. `caching_sha2_password`, the default login method in MySQL 8, needs that key, so existing
 * installs would stop connecting. Keep the earlier behaviour unless the admin opts out.
 */
export const withDbSettingsDefaults = (dbType: string, dbSettings: any): any => {
  if (dbType !== 'mysql') return dbSettings;
  return {allowPublicKeyRetrieval: true, ...dbSettings};
};
