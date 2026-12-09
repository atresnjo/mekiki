// signing in to the dashboard: better auth, with github, the company's sso (oidc or saml) and/or microsoft
// entra id, its sessions in postgres. who may come in is mekiki's own rule (`allowed`): listed addresses and
// domains, github organizations, and the sso's and entra's domains. it's checked when a session starts
// (a stranger never gets one) and again on every call, so taking someone off the list locks them out.
//
// production refuses to start until signing in is set up: see `problems`
import { sso } from "@better-auth/sso"
import { betterAuth, type BetterAuthOptions } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { decryptOAuthToken } from "better-auth/oauth2"
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core"
import { drizzle } from "drizzle-orm/bun-sql"
import { Cache, Context, Deferred, Duration, Effect, Exit, FiberSet, FileSystem, Layer, Option, Redacted, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import type { AppConfig } from "./config.ts"
import { Database } from "./database.ts"
import { authAccounts, authSessions, authVerifications, ssoProviders, users } from "./schema.ts"

/** the company's sso's id: its callback is /api/auth/sso/callback/sso (oidc) or /api/auth/sso/saml2/sp/acs/sso (saml) */
export const SSO_ID = "sso"
/** microsoft entra id's: its redirect uri is /api/auth/sso/callback/microsoft */
export const ENTRA_ID = "microsoft"

/** the header mekiki tells better auth the client's address in: set from the socket (or a trusted proxy), never the client's own */
const CLIENT_IP = "x-mekiki-client-ip"

/** how long a github organization membership is believed before it's asked again */
const MEMBERSHIP_TTL = 10 * 60_000
/** how long the answer to "may this user come in" is kept, per user */
const ALLOWED_TTL = 60_000

/** mekiki won't start like this: the message lists what to fix */
export class Misconfigured extends Schema.TaggedError<Misconfigured>()("Misconfigured", { message: Schema.String }) {}

export class AuthError extends Schema.TaggedError<AuthError>()("AuthError", { operation: Schema.String, cause: Schema.Defect() }) {}

export interface User {
  readonly id: string
  readonly name: string
  readonly email: string
  readonly image: string | null
}

/** what the sign-in page offers */
export interface Methods {
  readonly github: boolean
  readonly sso: { readonly name: string; readonly kind: "oidc" | "saml" } | null
  readonly microsoft: boolean
}

// ---------- the rules, as plain functions ----------

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"])

/** mekiki won't run without signing in: production, or reachable from other machines */
export const requiresSignIn = (config: Pick<AppConfig, "env" | "host">) => config.env === "production" || !LOOPBACK.has(config.host)

export const methods = ({ auth }: Pick<AppConfig, "auth">): Methods => {
  const github = Option.isSome(auth.github.clientId) && Option.isSome(auth.github.clientSecret)
  const oidc = Option.isSome(auth.sso.issuer) && Option.isSome(auth.sso.clientId) && Option.isSome(auth.sso.clientSecret)
  const saml = Option.isSome(auth.sso.samlMetadataFile)
  const microsoft = entraParts(auth) === 3
  return { github, sso: oidc || saml ? { name: auth.sso.name, kind: saml ? "saml" : "oidc" } : null, microsoft }
}

/** some way to sign in is configured: the dashboard and the api need a session */
export const enabled = (config: Pick<AppConfig, "auth">) => {
  const m = methods(config)
  return m.github || m.sso !== null || m.microsoft
}

const entraParts = ({ entra }: AppConfig["auth"]) =>
  [Option.isSome(entra.tenantId), Option.isSome(entra.clientId), Option.isSome(entra.clientSecret)].filter(Boolean).length

/** entra's issuer for the tenant: `https://login.microsoftonline.com/<tenant id>/v2.0` */
export const issuerOf = ({ entra }: AppConfig["auth"]) => `${entra.authority}/${Option.getOrThrow(entra.tenantId)}/v2.0`

const CHINA_LOGIN = new Set(["login.chinacloudapi.cn", "login.partner.microsoftonline.cn"])
const MICROSOFT_LOGIN = new Set(["login.microsoftonline.com", "login.microsoftonline.us", "login.microsoft.com", ...CHINA_LOGIN])

/**
 * where an entra issuer's discovery sends userinfo: microsoft graph, another origin than the issuer's
 * (graph.microsoft.com, the us government's clouds included; china's cloud has its own). better auth refuses
 * a discovery document that points anywhere it wasn't told to trust. undefined when it isn't microsoft's
 */
export const graphOf = (issuer: string): string | undefined => {
  const host = URL.parse(issuer)?.hostname.toLowerCase() ?? ""
  if (CHINA_LOGIN.has(host)) return "https://microsoftgraph.chinacloudapi.cn"
  return MICROSOFT_LOGIN.has(host) ? "https://graph.microsoft.com" : undefined
}

/** what's wrong with the sign-in setup: mekiki doesn't start until it's empty */
export const problems = (config: Pick<AppConfig, "auth" | "env" | "host">): ReadonlyArray<string> => {
  const { auth } = config
  const found: Array<string> = []
  const m = methods(config)
  if (Option.isSome(auth.github.clientId) !== Option.isSome(auth.github.clientSecret))
    found.push("signing in with github needs both GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET")
  const oidcParts = [Option.isSome(auth.sso.issuer), Option.isSome(auth.sso.clientId), Option.isSome(auth.sso.clientSecret)].filter(Boolean).length
  if (oidcParts > 0 && oidcParts < 3) found.push("oidc sso needs MEKIKI_SSO_ISSUER, MEKIKI_SSO_CLIENT_ID and MEKIKI_SSO_CLIENT_SECRET")
  if (oidcParts === 3 && Option.isSome(auth.sso.samlMetadataFile)) found.push("pick one sso: oidc (MEKIKI_SSO_ISSUER…) or saml (MEKIKI_SSO_SAML_METADATA_FILE)")
  if (m.sso && Option.isNone(auth.sso.domain)) found.push("sso needs MEKIKI_SSO_DOMAIN: the company's email domain (acme.com)")
  const parts = entraParts(auth)
  if (parts > 0 && parts < 3)
    found.push("signing in with microsoft entra id needs MEKIKI_ENTRA_TENANT_ID, MEKIKI_ENTRA_CLIENT_ID and MEKIKI_ENTRA_CLIENT_SECRET")
  if (m.microsoft && Option.isNone(auth.entra.domain)) found.push("microsoft entra id needs MEKIKI_ENTRA_DOMAIN: the company's email domain (acme.com)")
  if (Option.exists(auth.entra.tenantId, (tenant) => ["common", "organizations", "consumers"].includes(tenant.toLowerCase())))
    found.push("MEKIKI_ENTRA_TENANT_ID must be your directory (tenant) id: a shared one (common, organizations) lets in accounts from any tenant")
  if (!URL.parse(auth.entra.authority)) found.push(`MEKIKI_ENTRA_AUTHORITY isn't a url: ${auth.entra.authority}`)
  if (auth.allowedGithubOrgs.length > 0 && !m.github)
    found.push("MEKIKI_ALLOWED_GITHUB_ORGS needs signing in with github (GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET)")
  const url = URL.parse(auth.url)
  if (!url) found.push(`BETTER_AUTH_URL isn't a url: ${auth.url}`)
  if (!enabled(config)) {
    if (requiresSignIn(config))
      found.push(
        "mekiki is in production (MEKIKI_ENV=production, or HOST isn't loopback) and nobody could sign in: set up github (GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET), sso (MEKIKI_SSO_*) or microsoft entra id (MEKIKI_ENTRA_*)",
      )
    return found
  }
  const secret = Option.getOrElse(Option.map(auth.secret, Redacted.value), () => "")
  if (requiresSignIn(config)) {
    if (secret.length < 32) found.push("BETTER_AUTH_SECRET must be set, 32 characters at least: `openssl rand -base64 32`")
    if (url && url.protocol !== "https:") found.push(`BETTER_AUTH_URL must be https in production: ${auth.url}`)
  }
  if (auth.allowedEmails.length === 0 && auth.allowedGithubOrgs.length === 0 && Option.isNone(auth.sso.domain) && Option.isNone(auth.entra.domain))
    found.push("nobody is allowed in: set MEKIKI_ALLOWED_EMAILS, MEKIKI_ALLOWED_GITHUB_ORGS, MEKIKI_SSO_DOMAIN or MEKIKI_ENTRA_DOMAIN")
  for (const entry of auth.allowedEmails)
    if (!/^[^@\s]*@[^@\s]+\.[^@\s]+$/.test(entry))
      found.push(`MEKIKI_ALLOWED_EMAILS: "${entry}" is neither an address (alice@acme.com) nor a domain (@acme.com)`)
  return found
}

const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1).toLowerCase()

/** `alice@acme.com` is that address, `@acme.com` everyone at that domain */
export const emailListed = (list: ReadonlyArray<string>, email: string) => {
  const address = email.trim().toLowerCase()
  return list.some((entry) => {
    const rule = entry.trim().toLowerCase()
    return rule.startsWith("@") ? domainOf(address) === rule.slice(1) : address === rule
  })
}

/** who's signing in: their address, whether a provider vouched for it, and the providers they've signed in with */
export interface Identity {
  readonly email: string
  readonly emailVerified: boolean
  readonly providers: ReadonlyArray<string>
}

/**
 * may they in, before asking github about organizations. an address counts when github verified it, or
 * when it came from the company's sso or entra (which mekiki's operator set up, so their word is trusted).
 * each one's domain lets in only who came through it
 */
export const allowedByEmail = (auth: AppConfig["auth"], who: Identity) => {
  const fromSso = who.providers.includes(SSO_ID)
  const fromEntra = who.providers.includes(ENTRA_ID)
  const trusted = who.emailVerified || fromSso || fromEntra
  if (trusted && emailListed(auth.allowedEmails, who.email)) return true
  const at = (domain: Option.Option<string>) => Option.exists(domain, (d) => domainOf(who.email) === d.toLowerCase())
  return (fromSso && at(auth.sso.domain)) || (fromEntra && at(auth.entra.domain))
}

// ---------- better auth ----------

/** a drizzle postgres database whose queries are promises, as better auth's adapter wants */
export type AuthDatabase = PgAsyncDatabase<PgQueryResultHKT>

const create = (input: {
  readonly config: AppConfig
  readonly db: AuthDatabase
  /** the idp's metadata xml, for saml */
  readonly samlMetadata: string | undefined
  readonly allowed: (userId: string) => Promise<boolean>
  readonly log: (level: string, message: string) => void
}) => {
  const { auth } = input.config
  const m = methods(input.config)
  const base = auth.url.replace(/\/$/, "")
  const value = <A>(option: Option.Option<A>) => Option.getOrThrow(option)
  const secret = (option: Option.Option<Redacted.Redacted>) => Redacted.value(value(option))
  const oidc = m.sso?.kind === "oidc"
  const issuer = oidc ? value(auth.sso.issuer).replace(/\/$/, "") : ""
  const discovery = Option.getOrElse(auth.sso.discoveryUrl, () => `${issuer}/.well-known/openid-configuration`)
  const entraIssuer = m.microsoft ? issuerOf(auth) : ""
  // the idps are fetched from the server (discovery, the token exchange, userinfo): better auth only goes where
  // it's told it may. entra's userinfo is on microsoft graph, whether it's the button or the generic sso; the
  // button always gets graph, so another authority (a fake entra while developing) still signs in like the real one
  const idpOrigins = [
    ...new Set([
      ...(oidc ? [new URL(issuer).origin, new URL(discovery).origin, graphOf(issuer)] : []),
      ...(m.microsoft ? [new URL(entraIssuer).origin, graphOf(entraIssuer) ?? "https://graph.microsoft.com"] : []),
    ]),
  ].filter((origin) => origin !== undefined)

  const options: BetterAuthOptions = {
    appName: "mekiki",
    baseURL: base,
    basePath: "/api/auth",
    secret: Option.getOrUndefined(Option.map(auth.secret, Redacted.value)),
    trustedOrigins: [new URL(base).origin, ...idpOrigins],
    database: drizzleAdapter(input.db, {
      provider: "pg",
      schema: { user: users, session: authSessions, account: authAccounts, verification: authVerifications, ssoProvider: ssoProviders },
    }),
    socialProviders: m.github
      ? {
          github: {
            clientId: value(auth.github.clientId),
            clientSecret: secret(auth.github.clientSecret),
            // organization membership is what lets them in: github only tells with read:org
            ...(auth.allowedGithubOrgs.length > 0 ? { scope: ["read:org"] } : {}),
          },
        }
      : {},
    session: { expiresIn: auth.sessionDays * 86_400, updateAge: 86_400 },
    account: {
      // the github token is kept to ask about organization memberships: encrypted with the secret
      encryptOAuthTokens: true,
      // linking by address: the sso plugin decides for the company's sso and entra (domainVerification below)
      accountLinking: { enabled: true, trustedProviders: [SSO_ID, ENTRA_ID] },
    },
    // in memory: mekiki is one instance (see the readme)
    rateLimit: { enabled: true, storage: "memory" },
    // providers come from the environment, never from the api; nobody links more accounts or edits themselves
    disabledPaths: [
      "/sso/register",
      "/sso/update-provider",
      "/sso/delete-provider",
      "/sso/providers",
      "/sso/get-provider",
      "/sso/request-domain-verification",
      "/sso/verify-domain",
      "/link-social",
      "/unlink-account",
      "/update-user",
    ],
    databaseHooks: {
      session: {
        create: {
          // the one door: a stranger gets no session. sent back to the dashboard, which says why
          before: async (session, ctx) => {
            if (await input.allowed(session.userId)) return
            if (!ctx) return false
            // a stranger who was never let in isn't kept: no row with their name and address
            const internal = ctx.context.internalAdapter
            if ((await internal.listSessions(session.userId)).length === 0) await internal.deleteUser(session.userId)
            throw ctx.redirect(`${base}/?error=not_allowed`)
          },
        },
      },
    },
    plugins:
      m.sso || m.microsoft
        ? [
            sso({
              providersLimit: 0,
              // the providers come from mekiki's own config, domains included, so they count as verified: someone
              // who signs in through one, at its domain, joins an existing account with that (verified) address,
              // a github one say. the plugin doesn't go by accountLinking.trustedProviders
              domainVerification: { enabled: true },
              defaultSSO: [
                ...(m.sso
                  ? [
                      {
                        domain: value(auth.sso.domain),
                        providerId: SSO_ID,
                        ...(oidc
                          ? {
                              oidcConfig: {
                                issuer,
                                clientId: value(auth.sso.clientId),
                                clientSecret: secret(auth.sso.clientSecret),
                                discoveryEndpoint: discovery,
                                pkce: true,
                                scopes: ["openid", "email", "profile"],
                              },
                            }
                          : {
                              samlConfig: {
                                issuer: `${base}/api/auth/sso/saml2/sp/metadata?providerId=${SSO_ID}`,
                                // taken from the metadata
                                entryPoint: "",
                                callbackUrl: `${base}/`,
                                idpMetadata: { metadata: input.samlMetadata ?? "" },
                                wantAssertionsSigned: true,
                              },
                            }),
                      },
                    ]
                  : []),
                ...(m.microsoft
                  ? [
                      {
                        domain: value(auth.entra.domain),
                        providerId: ENTRA_ID,
                        oidcConfig: {
                          issuer: entraIssuer,
                          clientId: value(auth.entra.clientId),
                          clientSecret: secret(auth.entra.clientSecret),
                          discoveryEndpoint: `${entraIssuer}/.well-known/openid-configuration`,
                          pkce: true,
                          scopes: ["openid", "email", "profile"],
                        },
                      },
                    ]
                  : []),
              ],
            }),
          ]
        : [],
    advanced: {
      cookiePrefix: "mekiki",
      ipAddress: { ipAddressHeaders: [CLIENT_IP] },
    },
    // a sign-in that goes wrong comes back to the dashboard, which says why (?error=…)
    onAPIError: { errorURL: `${base}/` },
    telemetry: { enabled: false },
    logger: { log: (level, message) => input.log(level, message) },
  }
  return betterAuth(options)
}

export type Instance = ReturnType<typeof create>

// ---------- the service ----------

export interface Interface {
  /** signing in is on: every call needs a session */
  readonly enabled: boolean
  readonly methods: Methods
  /** better auth's own routes (/api/auth/*): sign in, the callbacks, sign out */
  readonly handler: (request: Request) => Effect.Effect<Response, AuthError>
  /** who's calling, if they're signed in and still allowed in. with signing in off: always someone, the local user */
  readonly user: (headers: Headers) => Effect.Effect<Option.Option<User>>
  /** better auth itself, when signing in is on: for its server api */
  readonly instance: Instance | null
}

export class Service extends Context.Service<Service, Interface>()("mekiki/Auth") {}

/** whoever's using a mekiki that has no sign-in: development on this machine */
export const LOCAL: User = { id: "local", name: "local", email: "", image: null }

/** the headers of an effect request, as the web Headers better auth reads */
export const webHeaders = (headers: { readonly [name: string]: string }) => new Headers(Object.entries(headers))

const Membership = Schema.Struct({ state: Schema.String })

export const make = Effect.fn("Auth.make")(function* (config: AppConfig, db: AuthDatabase) {
  const fs = yield* FileSystem.FileSystem
  const found = problems(config)
  if (found.length > 0) return yield* new Misconfigured({ message: `signing in isn't set up right:\n- ${found.join("\n- ")}` })
  const m = methods(config)
  if (!enabled(config)) {
    yield* Effect.logWarning("nobody signs in to this mekiki: anyone who reaches it can use it. set up github, sso or microsoft entra id before exposing it")
    return Service.of({
      enabled: false,
      methods: m,
      handler: () => Effect.succeed(new Response(null, { status: 404 })),
      user: () => Effect.succeed(Option.some(LOCAL)),
      instance: null,
    })
  }

  const samlMetadata =
    m.sso?.kind === "saml"
      ? yield* fs
          .readFileString(Option.getOrThrow(config.auth.sso.samlMetadataFile))
          .pipe(Effect.mapError((cause) => new AuthError({ operation: "readSamlMetadata", cause })))
      : undefined

  // better auth logs and hooks through callbacks: each runs here, and stops with this layer
  const runFork = yield* FiberSet.makeRuntime()
  const log = (level: string, message: string) =>
    void runFork(
      (level === "error" ? Effect.logError(message) : level === "warn" ? Effect.logWarning(message) : Effect.logDebug(message)).pipe(
        Effect.annotateLogs("module", "better-auth"),
      ),
    )

  // Better Auth owns the Promise callbacks; their effects belong to this layer's scope.
  const runPromise = yield* FiberSet.makeRuntimePromise()
  const http = yield* HttpClient.HttpClient
  const attempt = <A>(operation: string, evaluate: () => PromiseLike<A>) =>
    Effect.tryPromise({ try: evaluate, catch: (cause) => new AuthError({ operation, cause }) }).pipe(Effect.withSpan(`Auth.${operation}`))
  // the caches below ask better auth, and better auth's hooks ask the caches: it's handed over once it exists
  const instance = yield* Deferred.make<Instance>()
  const context = Deferred.await(instance).pipe(Effect.flatMap((auth) => attempt("context", () => auth.$context)))

  const githubMember = Effect.fn("Auth.githubMember")(
    function* (token: string, org: string) {
      const response = yield* http.execute(
        HttpClientRequest.get(`https://api.github.com/user/memberships/orgs/${encodeURIComponent(org)}`).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.setHeaders({ accept: "application/vnd.github+json", "user-agent": "mekiki" }),
        ),
      )
      if (response.status === 404 || response.status === 403) return false
      const ok = yield* HttpClientResponse.filterStatusOk(response)
      const body = yield* HttpClientResponse.schemaBodyJson(Membership)(ok)
      return body.state === "active"
    },
    (effect) =>
      effect.pipe(
        Effect.timeout("10 seconds"),
        Effect.mapError((cause) => new AuthError({ operation: "githubMembership", cause })),
      ),
  )

  // Bounded caches deduplicate concurrent checks and never retain failed lookups.
  const memberships = yield* Cache.makeWith(
    Effect.fn("Auth.membership")(function* (userId: string) {
      if (config.auth.allowedGithubOrgs.length === 0) return false
      const ctx = yield* context
      const accounts = yield* attempt("findAccounts", () => ctx.internalAdapter.findAccounts(userId))
      const account = accounts.find((account) => account.providerId === "github")
      if (!account?.accessToken) return false
      const encrypted = account.accessToken
      const token = yield* attempt("decryptToken", async () => decryptOAuthToken(encrypted, ctx))
      for (const org of config.auth.allowedGithubOrgs) if (yield* githubMember(token, org)) return true
      return false
    }),
    { capacity: 4096, timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.millis(MEMBERSHIP_TTL) : Duration.zero) },
  )

  const answers = yield* Cache.makeWith(
    Effect.fn("Auth.allowed")(function* (userId: string) {
      const ctx = yield* context
      const [user, accounts] = yield* Effect.all(
        [attempt("findUser", () => ctx.internalAdapter.findUserById(userId)), attempt("findAccounts", () => ctx.internalAdapter.findAccounts(userId))],
        { concurrency: "unbounded" },
      )
      if (!user) return false
      const providers = accounts.map((account) => account.providerId)
      const yes =
        allowedByEmail(config.auth, { email: user.email, emailVerified: user.emailVerified, providers }) ||
        (providers.includes("github") && (yield* Cache.get(memberships, userId)))
      if (!yes) yield* Effect.logWarning(`${user.email} signed in and isn't allowed in`)
      return yes
    }),
    { capacity: 4096, timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.millis(ALLOWED_TTL) : Duration.zero) },
  )

  const allowed = (userId: string) =>
    Cache.get(answers, userId).pipe(Effect.catchTag("AuthError", (error) => Effect.logError("couldn't check who's allowed in", error).pipe(Effect.as(false))))
  const auth = create({ config, db, samlMetadata, allowed: (userId) => runPromise(allowed(userId)), log })
  yield* Deferred.succeed(instance, auth)

  const user = Effect.fn("Auth.user")(
    function* (headers: Headers) {
      const found = yield* attempt("getSession", () => auth.api.getSession({ headers }))
      if (!found || !(yield* allowed(found.user.id))) return Option.none<User>()
      const { id, name, email, image } = found.user
      return Option.some<User>({ id, name, email, image: image ?? null })
    },
    (effect) =>
      effect.pipe(Effect.catchTag("AuthError", (error) => Effect.logError("couldn't check who's calling", error).pipe(Effect.as(Option.none<User>())))),
  )

  yield* Effect.logInfo(
    `signing in with ${[m.github ? "github" : "", m.sso ? `${m.sso.name} (${m.sso.kind})` : "", m.microsoft ? `microsoft entra id (${issuerOf(config.auth)})` : ""].filter(Boolean).join(" and ")}`,
  )
  return Service.of({
    enabled: true,
    methods: m,
    handler: Effect.fn("Auth.handler")((request: Request) => attempt("handler", () => auth.handler(request))),
    user,
    instance: auth,
  })
})

/**
 * better auth on its own small pool (bun's postgres client, drizzle on top: its adapter wants promises).
 * built after the database layer, so the tables it uses are migrated before anything signs in
 */
export const layer = (config: AppConfig) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      yield* Database.Service
      const client = yield* Effect.acquireRelease(
        Effect.try({
          try: () => new Bun.SQL(Redacted.value(config.databaseUrl), { max: 4 }),
          catch: (cause) => new AuthError({ operation: "database", cause }),
        }),
        (c) =>
          Effect.tryPromise(() => c.close({ timeout: 5 })).pipe(Effect.catch((error) => Effect.logWarning("couldn't close the sign-in database pool", error))),
      )
      return yield* make(config, drizzle({ client }))
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer))

// ---------- http: better auth's routes, and what the sign-in page offers ----------

/** who's asking, for limiting attempts: the proxy's word for it when there's a trusted proxy in front */
export const clientOf = (request: HttpServerRequest.HttpServerRequest, trustProxy: boolean) =>
  (trustProxy ? request.headers["x-forwarded-for"]?.split(",")[0]?.trim() : undefined) || Option.getOrElse(request.remoteAddress, () => "unknown")

export const routes = (config: AppConfig) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const auth = yield* Service

      const handler = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const web = yield* HttpServerRequest.toWeb(request)
        const headers = new Headers(web.headers)
        headers.set(CLIENT_IP, clientOf(request, config.auth.trustProxy))
        const response = yield* auth.handler(new Request(web, { headers }))
        return HttpServerResponse.fromWeb(response)
      }).pipe(
        Effect.catch((e) => Effect.logError("sign-in failed", e).pipe(Effect.as(HttpServerResponse.jsonUnsafe({ error: "sign-in failed" }, { status: 500 })))),
      )

      // public: the page that asks people to sign in needs to know how
      const options = HttpServerResponse.jsonUnsafe({ enabled: auth.enabled, ...auth.methods })

      return HttpRouter.addAll([HttpRouter.route("*", "/api/auth/*", handler), HttpRouter.route("GET", "/api/sign-in", Effect.succeed(options))])
    }),
  )

export * as Auth from "./auth.ts"
