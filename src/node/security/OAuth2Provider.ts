import {ArgsExpressType} from "../types/ArgsExpressType";
import Provider, {Account, Configuration} from 'oidc-provider';
import {generateKeyPair, exportJWK, CryptoKey} from 'jose'
import MemoryAdapter, {createAdapter as createOidcAdapter} from "./OIDCAdapter";
import path from "path";
import settings from '../utils/Settings';
import express from 'express';
import {format} from 'url'
import {ParsedUrlQuery} from "node:querystring";
import {alreadyParsedBody, verifyInteractiveLogin, resolveOidcCookieKeys, isOriginAllowedForOidcClient, clientCredentialsClaims} from "./OidcProviderSecurity";
import SecretRotator from "./SecretRotator";
import {parseFieldsOnly, parseFailureStatus} from '../utils/multipartForm';
import * as loginFailureLimiter from './loginFailureLimiter';

// Held at module scope so the rotator (and its refresh timer) is not garbage
// collected for the lifetime of the process, mirroring express.ts.
let oidcCookieSecretRotator: SecretRotator | null = null;

// Small fixed delay applied to every failed interactive login, mirroring
// webaccess.authnFailureDelayMs, so failures take a consistent amount of time.
const OAUTH_LOGIN_FAILURE_DELAY_MS = 1000;

const configuration: Configuration = {
    scopes: ['openid', 'profile', 'email'],
    findAccount: async (ctx, id) => {
        const users = settings.users as {
            [username: string]: {
                password: string;
                is_admin: boolean;
            }
        }
        const usersArray1 = Object.keys(users).map((username) => ({
            username,
            ...users[username]
        }));

        const account = usersArray1.find((user) => user.username === id);

        if(account === undefined) {
            return undefined
        }
        if (account.is_admin ) {
            return {
                accountId: id,
                claims: () => ({
                    sub: id,
                    admin: true
                })
            } as Account
        } else {
            return {
                accountId: id,
                claims: () => ({
                    sub: id,
                })
            } as Account
        }
    },
    ttl: settings.ttl,
    claims: {
        openid: ['sub'],
        email: ['email'],
        profile: ['name'],
        admin: ['admin']
    },
    // NOTE: cookies.keys is deliberately NOT set here. A committed literal key
    // (historically ['oidc']) lets anyone with the public source forge valid
    // OIDC provider `.sig` cookies. The real key material is resolved at
    // provider-construction time in expressCreateServer() via
    // resolveOidcCookieKeys(), which prefers an operator-supplied
    // settings.sso.cookieKeys and otherwise derives a secret, stable key from
    // the persisted session secret. See OidcProviderSecurity.ts.
    features:{
      devInteractions: {enabled: false},
    },
    adapter: MemoryAdapter
};


// Provider endpoints (relative to /oidc) that never authenticate a client: the authorization
// endpoint, userinfo (a 401 there is a bad bearer token, not a client secret), logout and dynamic
// registration. They are neither counted nor refused, so a used-up counter does not block logins
// and logouts. Every other POST endpoint is counted, so an endpoint enabled later is covered.
const NO_CLIENT_AUTHENTICATION = [/^\/auth(\/|$)/i, /^\/me\/?$/i, /^\/session(\/|$)/i, /^\/reg(\/|$)/i];

const authenticatesClient = (path: unknown): boolean =>
    typeof path !== 'string' || !NO_CLIENT_AUTHENTICATION.some((re) => re.test(path));

/**
 * Express middleware in front of the provider's endpoints. Each POST takes a point from the
 * client IP's counter before oidc-provider checks the client's credentials; a response other than
 * 401 (the status oidc-provider uses for a failed client authentication) gives the point back, so
 * only failures count. Once the counter is used up, requests are refused with 429 and a
 * Retry-After header without being passed to the provider. A request holds its point until it is
 * answered, so many slow requests in flight from one IP count against the limit too.
 */
export const limitFailedClientAuthentication = async (req: any, res: any, next: Function) => {
    if (req.method !== 'POST' || !authenticatesClient(req.path)) return next();
    let retryAfter = 0;
    try {
        retryAfter = await loginFailureLimiter.attempt(req.ip, null, 'oidcclient');
    } catch (err) {
        return next(err);
    }
    if (retryAfter > 0) {
        res.statusCode = 429;
        res.setHeader('Retry-After', String(retryAfter));
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify({
            error: 'too_many_requests',
            error_description: 'Too many failed client authentication attempts',
        }));
        return;
    }
    res.once('finish', () => {
        if (res.statusCode === 401) return;
        loginFailureLimiter.recordSuccess(req.ip, null, 'oidcclient').catch(() => {});
    });
    return next();
};

export let publicKeyExported: CryptoKey|null
export let privateKeyExported: CryptoKey|null

// For tests that build a provider of their own: put back the keys of the provider they replaced,
// so the API goes on checking tokens against the running server's key.
export const restoreKeyPairForTests = (keys: {publicKey: CryptoKey|null, privateKey: CryptoKey|null}) => {
    publicKeyExported = keys.publicKey;
    privateKeyExported = keys.privateKey;
};

// The timer of the rotator would keep the process running after the server is closed.
export const expressCloseServer = async () => {
    oidcCookieSecretRotator?.stop();
    oidcCookieSecretRotator = null;
};

/*
This function is used to initialize the OAuth2 provider
 */
export const expressCreateServer = async (hookName: string, args: ArgsExpressType, cb: Function) => {
    const {privateKey, publicKey} = await generateKeyPair('RS256', {
      extractable: true
    });
    const privateKeyJWK = await exportJWK(privateKey);
    publicKeyExported = publicKey
    privateKeyExported = privateKey

    // Resolve the OIDC provider's cookie-signing keys. Never a committed literal.
    // When the operator hasn't pinned settings.sso.cookieKeys and cookie key
    // rotation is enabled (the default), reuse the same DB-backed SecretRotator
    // mechanism as the Express session cookies so the key is stable across
    // restarts and shared across horizontally-scaled pods. `settings.sessionKey`
    // is commonly null under default rotation settings, so relying on it alone
    // would hand the provider an unstable per-process random key.
    const operatorCookieKeys = (settings.sso as {cookieKeys?: unknown}).cookieKeys;
    const hasOperatorKeys = Array.isArray(operatorCookieKeys) &&
        operatorCookieKeys.some((k) => typeof k === 'string' && k.length > 0);
    const {keyRotationInterval, sessionLifetime} = settings.cookie;
    let rotatedSecrets: string[] | null = null;
    if (!hasOperatorKeys && keyRotationInterval && sessionLifetime) {
        if (oidcCookieSecretRotator == null) {
            oidcCookieSecretRotator = new SecretRotator(
                'oidcCookieSecrets', keyRotationInterval, sessionLifetime, settings.sessionKey);
            await oidcCookieSecretRotator.start();
        }
        rotatedSecrets = oidcCookieSecretRotator.secrets;
    }

    const oidc = new Provider(settings.sso.issuer, {
        ...configuration,
        // Settings (and with them settings.users) are only reloaded by a restart. A login session,
        // grant or token stored by the previous provider was issued for the accounts as they were
        // then: a changed password, a removed account or a lowered is_admin must not let it go on
        // issuing tokens, so every build starts from empty storage of its own, as a full process
        // restart does. The signing key above is new too, so tokens the previous provider issued
        // are not accepted any more either.
        adapter: createOidcAdapter(),
        cookies: {
            // Secret, deployment-stable signing keys — never a committed literal.
            // See resolveOidcCookieKeys().
            keys: resolveOidcCookieKeys({
                cookieKeys: operatorCookieKeys,
                rotatedSecrets,
                sessionKey: settings.sessionKey,
            }),
        },
        jwks: {
            keys: [
                privateKeyJWK
            ],
        },
        conformIdTokenClaims: false,
        claims: {
            address: ['address'],
            email: ['email', 'email_verified'],
            phone: ['phone_number', 'phone_number_verified'],
            profile: ['birthdate', 'family_name', 'gender', 'given_name', 'locale', 'middle_name', 'name',
                'nickname', 'picture', 'preferred_username', 'profile', 'updated_at', 'website', 'zoneinfo'],
        },
        features:{
             userinfo: {enabled: true},
             claimsParameter: {enabled: true},
            clientCredentials: {enabled: true},
            devInteractions: {enabled: false},
          resourceIndicators: {enabled: true,   defaultResource(ctx) {
                  // A service needs a token for the API. The token of a person who logs in to an
                  // application must have no resource, or /oidc/me does not accept it.
                  if (ctx.oidc.params?.grant_type !== 'client_credentials') return undefined as any;
                  // Not ctx.origin: since Koa 3 that is the Origin header, which is usually missing.
                  return ctx.URL.origin;
              },
              getResourceServerInfo(ctx, resourceIndicator, client) {
                  return {
                      scope: "openid",
                      audience: 'account',
                      accessTokenFormat: 'jwt',
                  };
              },
              useGrantedResource(ctx, model) {
                  return true;
              },
          },
            jwtResponseModes: {enabled: true},
        },
        clientBasedCORS: (ctx, origin, client) =>
          // Only allow cross-origin reads from an origin registered as one of
          // the client's redirect URIs. Returning `true` unconditionally
          // reflected any Origin into Access-Control-Allow-Origin. See
          // isOriginAllowedForOidcClient().
          isOriginAllowedForOidcClient(origin, client as {redirectUris?: unknown}),
        extraParams: [],
        extraTokenClaims: async (ctx, token) => {
            if(token.kind === 'AccessToken') {
                // Add your custom claims here. For example:
                const users = settings.users as {
                    [username: string]: {
                        password: string;
                        is_admin: boolean;
                    }
                }

                const usersArray1 = Object.keys(users).map((username) => ({
                    username,
                    ...users[username]
                }));

                const account = usersArray1.find((user) => user.username === token.accountId);
                return {
                    admin: account?.is_admin
                };
            } else if (token.kind === "ClientCredentials") {
                // Marks the token as client_credentials for the HTTP API; see
                // isApiTokenAuthorized().
                return clientCredentialsClaims(settings.sso.clients, token.clientId)
            }
        },
        clients: settings.sso.clients
    });


    args.app.post('/interaction/:uid', async (req, res, next) => {
        try {
            // The login page posts JSON, which the global express.json() in
            // apicalls.ts has already read off the stream. Handing a consumed
            // stream to formidable makes it wait forever, so use req.body then.
            let fields: any = alreadyParsedBody(req);
            if (fields == null) {
                // The login form has no file parts. A multipart body carrying
                // one is rejected instead of buffered, and anything formidable
                // created is removed again by parseFieldsOnly. The body cap is
                // read at request time so a changed setting takes effect
                // immediately.
                try {
                    fields = await parseFieldsOnly(req, {maxBodyBytes: settings.apiMaxBodySize});
                } catch (err: any) {
                    return res.writeHead(parseFailureStatus(err)).end('Invalid request body');
                }
            }
            const {login, password} = fields;
            const {prompt, jti, session,cid, params, grantId} = await oidc.interactionDetails(req, res);

            const client = await oidc.Client.find(params.client_id as string);

            switch (prompt.name) {
                case 'login': {
                    const users = settings.users as {
                        [username: string]: {
                            password: string;
                            admin: boolean;
                        }
                    }
                    // Refuse once this IP or account has too many failed
                    // logins, before the credentials are checked.
                    const retryAfter = await loginFailureLimiter.attempt(req.ip, login);
                    if (retryAfter > 0) {
                        res.statusCode = 429;
                        res.setHeader('Retry-After', String(retryAfter));
                        res.setHeader('Content-Type', 'application/json');
                        res.end(JSON.stringify({error: "Too many failed login attempts"}));
                        break;
                    }
                    // Own-property lookup plus a constant-time compare that
                    // fails closed when the account has no usable string
                    // password (missing, null, or an ep_hash_auth `hash`).
                    const account = verifyInteractiveLogin(users, login, password);
                    if (!account) {
                        // Apply the failure delay and stop here (explicit break)
                        // so a failed login never reaches the grant branch.
                        await new Promise((resolve) =>
                            setTimeout(resolve, OAUTH_LOGIN_FAILURE_DELAY_MS));
                        res.setHeader('Content-Type', 'application/json');
                        res.end(JSON.stringify({error: "Invalid login"}));
                        break;
                    }

                    await loginFailureLimiter.recordSuccess(req.ip, login);
                    await oidc.interactionFinished(req, res, {
                        login: {accountId: account.username}
                    }, {mergeWithLastSubmission: false});
                    break;
                }
                case 'consent': {
                    let grant;
                    if (grantId) {
                        // we'll be modifying existing grant in existing session
                        grant = await oidc.Grant.find(grantId);
                    } else {
                        // we're establishing a new grant
                        grant = new oidc.Grant({
                            accountId: session!.accountId,
                            clientId: params.client_id as string,
                        });
                    }

                    if (prompt.details.missingOIDCScope) {
                        // @ts-ignore
                        grant!.addOIDCScope(prompt.details.missingOIDCScope.join(' '));
                    }
                    if (prompt.details.missingOIDCClaims) {
                        grant!.addOIDCClaims(prompt.details.missingOIDCClaims as string[]);
                    }
                    if (prompt.details.missingResourceScopes) {
                        for (const [indicator, scope] of Object.entries(prompt.details.missingResourceScopes)) {
                            grant!.addResourceScope(indicator, scope.join(' '));
                        }
                    }
                    const result = {consent: {grantId: await grant!.save()}};
                    await oidc.interactionFinished(req, res, result, {
                        mergeWithLastSubmission: true,
                    });
                    break;
                }
            }
            await next();
        } catch (err:any) {
            return res.writeHead(500).end(err.message);
        }
    })


    args.app.get('/interaction/:uid', async (req, res, next) => {
        try {
            const {
                uid, prompt, params, session,
            } = await oidc.interactionDetails(req, res);

            params["state"] = uid

            switch (prompt.name) {
                case 'login': {
                    res.redirect(format({
                        pathname: '/views/login.html',
                        query: params as ParsedUrlQuery
                    }))
                    break
                }
                case 'consent': {
                    res.redirect(format({
                        pathname: '/views/consent.html',
                        query: params as ParsedUrlQuery
                    }))
                    break
                }
                default:
                    return res.sendFile(path.join(settings.root,'src','static', 'oidc','login.html'));
            }
        } catch (err) {
            return next(err);
        }
    });


    args.app.use('/views/', express.static(path.join(settings.root,'src','static', 'oidc'), {maxAge: 1000 * 60 * 60 * 24}));


    oidc.on('authorization.error', (ctx, error) => {
        console.log('authorization.error', error);
    })

    oidc.on('server_error', (ctx, error) => {
        console.log('server_error', error);
    })
    oidc.on('grant.error', (ctx, error) => {
        console.log('grant.error', error);
    })
    oidc.on('introspection.error', (ctx, error) => {
        console.log('introspection.error', error);
    })
    oidc.on('revocation.error', (ctx, error) => {
        console.log('revocation.error', error);
    })
    // oidc-provider checks client secrets (token, introspection and revocation endpoints) with no
    // limit of its own, so failed client authentications are counted per client IP like failed
    // logins. Only POST requests carry client credentials.
    args.app.use('/oidc', limitFailedClientAuthentication);
    args.app.use("/oidc", oidc.callback());
    //cb();
}
