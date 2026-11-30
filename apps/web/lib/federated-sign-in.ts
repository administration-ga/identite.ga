type AuthResult =
  | {
      data?: unknown
      error?: unknown
    }
  | null
  | undefined

type FederatedAuthClient = {
  getSession: () => Promise<{
    data?: { session?: unknown } | null
    error?: unknown
  }>
  $fetch: (path: string, options: { method: "GET" }) => Promise<AuthResult>
}

/** Une réauthentification Better Auth (client_id + code) garde le formulaire. */
export function hasAuthorizationRequest(params: URLSearchParams): boolean {
  return Boolean(params.get("client_id") && params.get("response_type"))
}

/** L'URL vient du fournisseur, jamais du redirect_uri fourni par le navigateur. */
export function getProviderRedirect(result: AuthResult): string | null {
  if (result?.error || !result?.data || typeof result.data !== "object")
    return null
  const data = result.data as { redirect?: unknown; url?: unknown }
  if (data.redirect !== true || typeof data.url !== "string") return null
  try {
    const url = new URL(data.url)
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.toString()
      : null
  } catch {
    return null
  }
}

export async function authorizeFederatedSignIn(
  params: URLSearchParams,
  client: Pick<FederatedAuthClient, "$fetch">,
): Promise<string> {
  if (!hasAuthorizationRequest(params)) throw new Error("Missing OIDC request")
  const query = new URLSearchParams(params)
  query.delete("redirect_to")
  query.delete("sso_checked")
  // crossDomainClient joint la session du portail à cette requête. Le
  // fournisseur vérifie lui-même client, PKCE, prompt, max_age et consentement.
  const result = await client.$fetch(`/oauth2/authorize?${query.toString()}`, {
    method: "GET",
  })
  const redirect = getProviderRedirect(result)
  if (!redirect) throw new Error("OIDC authorization did not return a redirect")
  return redirect
}

/**
 * Une saisie réussie sur cette page EST la réauthentification que demandait
 * `prompt=login`. Rejouer la demande avec `login` ferait exiger une seconde
 * saisie par le fournisseur, qui voit alors une session : c'est la double
 * identification. Comme le hook du fournisseur après connexion, on retire
 * `login` et on garde le reste de `prompt` (consent, none…) et `max_age`.
 */
export function withSatisfiedLoginPrompt(
  params: URLSearchParams,
): URLSearchParams {
  const query = new URLSearchParams(params)
  const prompt = (query.get("prompt") ?? "")
    .split(/\s+/)
    .filter((value) => value.length > 0 && value !== "login")
  if (prompt.length > 0) query.set("prompt", prompt.join(" "))
  else query.delete("prompt")
  return query
}

/** Reprise juste après une saisie (PIN, mot de passe, TOTP) sur cette page. */
export async function authorizeAfterSignIn(
  params: URLSearchParams,
  client: Pick<FederatedAuthClient, "$fetch">,
): Promise<string> {
  return authorizeFederatedSignIn(withSatisfiedLoginPrompt(params), client)
}

/**
 * Le fournisseur ne garde la demande d'une réauthentification (`prompt=login`,
 * `max_age`) que 10 minutes, dans le cookie signé `oidc_login_prompt`. Passé ce
 * délai, la saisie ouvre bien la session mais `/sign-in/pin` ne rend plus
 * l'adresse de retour : la page restait sur « Connexion impossible », sans
 * issue. La page garde donc elle-même, pour l'onglet, la demande d'origine
 * reçue de l'application, et la rejoue si le fournisseur ne l'a pas reprise.
 */
export type AuthorizationRequestStore = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem"
>

export class ExpiredAuthorizationRequestError extends Error {
  constructor() {
    super(
      "Ta demande de connexion a expiré. Reviens sur l’application et relance « Se connecter avec IDN ».",
    )
    this.name = "ExpiredAuthorizationRequestError"
  }
}

const storedRequestKey = (clientId: string, state: string | null) =>
  `idn:oidc-request:${clientId}:${state ?? ""}`

/** Page de réauthentification du fournisseur : `client_id` + `code`, sans `response_type`. */
export function isReauthenticationRequest(params: URLSearchParams): boolean {
  return Boolean(
    params.get("client_id") &&
      params.get("code") &&
      !hasAuthorizationRequest(params),
  )
}

/** À l'arrivée de la demande de l'application, avant tout aller-retour au fournisseur. */
export function rememberAuthorizationRequest(
  params: URLSearchParams,
  store: AuthorizationRequestStore,
): void {
  if (!hasAuthorizationRequest(params)) return
  try {
    store.setItem(
      storedRequestKey(params.get("client_id")!, params.get("state")),
      params.toString(),
    )
  } catch {
    // Stockage refusé (navigation privée stricte) : le rejeu sera impossible,
    // la page dira alors de relancer depuis l'application.
  }
}

/**
 * Rejoue la demande d'origine avec la session qui vient d'être ouverte sur
 * cette page. Le fournisseur revérifie tout (client, adresse de retour
 * enregistrée, PKCE) ; seule la demande du même client et du même `state`
 * est rejouée, une seule fois.
 */
export async function replayAuthorizationRequest(
  reauthentication: URLSearchParams,
  store: AuthorizationRequestStore,
  client: Pick<FederatedAuthClient, "$fetch">,
): Promise<string> {
  const clientId = reauthentication.get("client_id")
  if (!clientId || !isReauthenticationRequest(reauthentication)) {
    throw new ExpiredAuthorizationRequestError()
  }
  const key = storedRequestKey(clientId, reauthentication.get("state"))
  let stored: string | null = null
  try {
    stored = store.getItem(key)
    store.removeItem(key)
  } catch {
    stored = null
  }
  const original = stored ? new URLSearchParams(stored) : null
  if (
    !original ||
    !hasAuthorizationRequest(original) ||
    original.get("client_id") !== clientId
  ) {
    throw new ExpiredAuthorizationRequestError()
  }
  return authorizeAfterSignIn(original, client)
}

export async function resumeFederatedSignIn(
  params: URLSearchParams,
  client: FederatedAuthClient,
): Promise<string | null> {
  if (!hasAuthorizationRequest(params)) return null
  const result = await client.getSession()
  if (result.error) throw new Error("Unable to check the existing session")
  // prompt=none doit retourner l'erreur OAuth validée par le fournisseur,
  // même sans session, sans présenter de formulaire interactif.
  const prompt = new Set((params.get("prompt") ?? "").split(/\s+/))
  if (!result.data?.session && !prompt.has("none")) return null
  return authorizeFederatedSignIn(params, client)
}
