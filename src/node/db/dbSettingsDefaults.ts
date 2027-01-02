'use strict';

const loopbackHosts = ['localhost', '127.0.0.1', '::1'];

/**
 * Returns the database settings with Etherpad's per-driver defaults filled in. Values set by the
 * admin always win.
 *
 * mysql: since 3.26.0, mysql2 refuses to fetch the server's RSA public key over a connection without
 * TLS. `caching_sha2_password`, the default login method in MySQL 8, needs that key, so existing
 * installs would stop connecting. Keep the earlier behaviour unless the admin opts out, and warn
 * when the connection may cross a network.
 */
export const withDbSettingsDefaults =
    (dbType: string, dbSettings: any, logger?: {warn: (msg: string) => void}): any => {
      if (dbType !== 'mysql' || dbSettings?.allowPublicKeyRetrieval != null) return dbSettings;
      const {host, socketPath, ssl, serverPublicKey} = dbSettings ?? {};
      const local = socketPath || !host || loopbackHosts.includes(host);
      if (!local && !ssl && !serverPublicKey) {
        logger?.warn(
            'The MySQL connection does not use TLS. Someone who can intercept the traffic between ' +
            'Etherpad and MySQL could recover the database password. Set dbSettings.ssl to use TLS, ' +
            'or set dbSettings.allowPublicKeyRetrieval to true if you trust the network. ' +
            'See doc/database.md.');
      }
      return {...dbSettings, allowPublicKeyRetrieval: true};
    };
