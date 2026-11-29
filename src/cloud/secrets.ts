import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

/**
 * Encryption at rest for credentials the service must keep (a Claude task trigger
 * token, a signed-in user's GitHub token). AES-256-GCM with a random 96-bit IV.
 *
 * The key is CRASHPAD_ENCRYPTION_KEY (32 bytes, base64 or hex) when set; otherwise it
 * is derived with HKDF from the GitHub App private key, which the service already holds
 * as its most protected secret. Either way the key never touches the state file, so a
 * copy of the state file alone does not reveal any token. Rotating the App key without
 * setting CRASHPAD_ENCRYPTION_KEY makes stored tokens unreadable; the owner reconnects.
 */

export interface Sealed {
  v: 1;
  kid: string;
  iv: string;
  ct: string;
  tag: string;
}

export class SecretBox {
  private key: Buffer;
  readonly kid: string;
  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error("the encryption key must be 32 bytes");
    this.key = key;
    this.kid = createHash("sha256").update(key).digest("hex").slice(0, 12);
  }

  static fromEnv(env: NodeJS.ProcessEnv, privateKeyPem: string): SecretBox {
    const k = env.CRASHPAD_ENCRYPTION_KEY?.trim();
    if (k) {
      const buf = /^[0-9a-f]{64}$/i.test(k) ? Buffer.from(k, "hex") : Buffer.from(k, "base64");
      if (buf.length !== 32) throw new Error("CRASHPAD_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64)");
      return new SecretBox(buf);
    }
    return new SecretBox(Buffer.from(hkdfSync("sha256", privateKeyPem, "crashpad", "crashpad-credential-encryption-v1", 32)));
  }

  seal(plain: string, aad: string): Sealed {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    c.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return { v: 1, kid: this.kid, iv: iv.toString("base64"), ct: ct.toString("base64"), tag: c.getAuthTag().toString("base64") };
  }

  /** null when the key changed or the record was tampered with (the owner must reconnect). */
  open(s: Sealed, aad: string): string | null {
    if (s.kid !== this.kid) return null;
    try {
      const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(s.iv, "base64"));
      d.setAAD(Buffer.from(aad));
      d.setAuthTag(Buffer.from(s.tag, "base64"));
      return Buffer.concat([d.update(Buffer.from(s.ct, "base64")), d.final()]).toString("utf8");
    } catch {
      return null;
    }
  }
}
