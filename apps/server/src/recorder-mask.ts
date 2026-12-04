/**
 * Trace redaction for skill capture (integration milestone 3), re-implementing
 * the OpenBot recorder-masking rules as a self-contained word/shape filter:
 * values whose keys look secret-bearing are dropped, token-shaped strings
 * (JWTs, long base64/hex blobs) and email addresses are masked. DOM-free and
 * dependency-free; the skill pipeline applies it to a task's narrative trace
 * before any model call sees it.
 */
const SECRET_KEY =
  /(pass(word)?|token|secret|authorization|auth|bearer|api[-_]?key|cookie|credential|key)/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// eyJ… JWTs, long hex, long base64 runs.
const TOKENISH =
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}|[A-Fa-f0-9]{32,}|[A-Za-z0-9+/]{40,}={0,2}/g;

// A secret-ish key ("authorization", "api_key", "token"…) followed by its
// value: the value is what gets masked, the key name stays for context.
const SECRET_PAIR = new RegExp(
  `(${SECRET_KEY.source}\\"?\\\\?\\s*[:=]\\s*(?:\\")?)([^"\\\\,;}{]{3,})`,
  "gi",
);

export function maskText(text: string): string {
  let out = text.replace(SECRET_PAIR, (_match, keyPart: string, value: string) =>
    value.trim() ? `${keyPart}[redacted]` : _match,
  );
  out = out.replace(TOKENISH, "[redacted-token]");
  out = out.replace(EMAIL, "[redacted-email]");
  return out;
}

/** Recursively walk a JSON-ish value, masking secret keys and token shapes. */
function maskValue(value: unknown): unknown {
  if (typeof value === "string") return maskText(value);
  if (Array.isArray(value)) return value.map(maskValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>))
      out[key] = SECRET_KEY.test(key) ? "[redacted]" : maskValue(inner);
    return out;
  }
  return value;
}

/** Redact one trace event's title/detail strings and any JSON-looking detail. */
export function redactTrace(events: { title: string; detail?: string | null }[]): string {
  return events
    .map(
      (event) => `- ${maskText(event.title)}${event.detail ? `: ${maskText(event.detail)}` : ""}`,
    )
    .join("\n");
}
