import { createPublicKey, createVerify } from "node:crypto";

/**
 * GitHub Actions OpenID Connect, as GitHub documents it: a workflow job with
 * `permissions: id-token: write` can request a short-lived JWT signed by
 * https://token.actions.githubusercontent.com, whose claims name the repository, the
 * workflow, the event and the commit. Crashpad's cloud runner uses it to prove to the
 * service which repository's workflow run it is. No secret is stored in the repository.
 * Fork pull requests do not get these tokens, so they cannot report to the service.
 */

type JsonWebKey = import("node:crypto").JsonWebKeyInput["key"];

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";

export interface ActionsClaims {
  iss: string;
  aud: string | string[];
  exp: number;
  iat: number;
  nbf?: number;
  repository: string;
  repository_id: string;
  repository_owner: string;
  event_name: string;
  ref: string;
  sha: string;
  run_id: string;
  run_attempt?: string;
  workflow_ref: string;
  job_workflow_ref?: string;
  actor?: string;
}

export class OidcError extends Error {}

export class OidcVerifier {
  private issuer: string;
  private audience: string;
  private jwksUrl: string;
  private fetchImpl: typeof fetch;
  private keys: Map<string, JsonWebKey> = new Map();
  private fetchedAt = 0;

  constructor(o: { audience: string; issuer?: string; jwksUrl?: string; fetchImpl?: typeof fetch }) {
    this.issuer = o.issuer ?? GITHUB_OIDC_ISSUER;
    this.audience = o.audience;
    this.jwksUrl = o.jwksUrl ?? `${this.issuer}/.well-known/jwks`;
    this.fetchImpl = o.fetchImpl ?? fetch;
  }

  private async key(kid: string): Promise<JsonWebKey> {
    if (!this.keys.has(kid) && Date.now() - this.fetchedAt > 60_000) {
      const r = await this.fetchImpl(this.jwksUrl, { signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new OidcError(`could not fetch GitHub's OIDC keys (${r.status})`);
      const j = (await r.json()) as { keys: Array<JsonWebKey & { kid: string }> };
      this.keys = new Map(j.keys.map((k) => [k.kid, k]));
      this.fetchedAt = Date.now();
    }
    const k = this.keys.get(kid);
    if (!k) throw new OidcError("the token was signed with an unknown key");
    return k;
  }

  async verify(token: string, now = Math.floor(Date.now() / 1000)): Promise<ActionsClaims> {
    const parts = token.split(".");
    if (parts.length !== 3) throw new OidcError("not a JWT");
    const [h, p, s] = parts as [string, string, string];
    let header: { alg?: string; kid?: string };
    let claims: ActionsClaims;
    try {
      header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
      claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    } catch {
      throw new OidcError("malformed JWT");
    }
    if (header.alg !== "RS256" || !header.kid) throw new OidcError("unsupported JWT algorithm");
    const jwk = await this.key(header.kid);
    const ok = createVerify("RSA-SHA256").update(`${h}.${p}`).verify(createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(s, "base64url"));
    if (!ok) throw new OidcError("invalid signature");
    if (claims.iss !== this.issuer) throw new OidcError("wrong issuer");
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.audience)) throw new OidcError("wrong audience");
    if (typeof claims.exp !== "number" || claims.exp < now - 30) throw new OidcError("token expired");
    if (claims.nbf && claims.nbf > now + 60) throw new OidcError("token not yet valid");
    for (const k of ["repository", "repository_id", "event_name", "sha", "run_id", "workflow_ref"] as const) if (typeof claims[k] !== "string" || !claims[k]) throw new OidcError(`token has no ${k}`);
    return claims;
  }
}

/** In a workflow job: request a token for `audience` (needs `permissions: id-token: write`). */
export async function requestActionsToken(audience: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const tok = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !tok) return null;
  const r = await fetch(`${url}&audience=${encodeURIComponent(audience)}`, { headers: { authorization: `Bearer ${tok}` }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`GitHub did not issue an OIDC token (${r.status})`);
  return ((await r.json()) as { value: string }).value;
}
