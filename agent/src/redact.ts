// Credentials in an MCP server's launch line (command arguments and URL) are replaced with
// [redacted] before /check-config sends the line to a model or shows it in the transcript.

export const REDACTED = "[redacted]";

// Flags whose value is a secret: --token x, --api-key=x, -t x, and any flag naming a token,
// key, secret, password or auth.
const SECRET_FLAG = /^-{1,2}(?:[tkp]|[\w-]*(?:token|secret|passw(?:or)?d|pwd|api[-_]?key|auth|credential|bearer)[\w-]*|key)$/i;

// Well-known key formats, anywhere in an argument.
const KNOWN_KEYS =
  /(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|(?:AKIA|ASIA)[A-Z0-9]{12,}|AIza[0-9A-Za-z_-]{20,})/g;

// A long run of letters and digits (32+ characters, both present): most likely a token or key.
const HIGH_ENTROPY = /[A-Za-z0-9_+=-]{32,}/g;

// key=value pairs inside connection strings: Password=...; pwd=...; token=...
const KV_SECRET = /\b((?:password|passwd|pwd|secret|token|api[-_]?key|access[-_]?key|auth|sig|signature)\s*=\s*)[^;&\s]+/gi;

function redactUrls(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s'"]*)/gi, (_m, scheme: string, rest: string) => {
    let r = rest;
    // userinfo: everything before the last @ in the authority part
    const end = r.search(/[/?#]/);
    const authority = end === -1 ? r : r.slice(0, end);
    const at = authority.lastIndexOf("@");
    if (at !== -1) r = `${REDACTED}@${r.slice(at + 1)}`;
    // every query value (keys are kept)
    r = r.replace(/([?&][^=&#]*)=([^&#]*)/g, (_q, key: string, value: string) => (value ? `${key}=${REDACTED}` : `${key}=`));
    return scheme + r;
  });
}

function looksLikeToken(s: string): boolean {
  return /[A-Za-z]/.test(s) && /[0-9]/.test(s);
}

/** One argument (or URL) with credentials replaced. */
export function redactText(text: string): string {
  let out = redactUrls(text);
  out = out.replace(KV_SECRET, (_m, key: string) => `${key}${REDACTED}`);
  out = out.replace(KNOWN_KEYS, REDACTED);
  out = out.replace(HIGH_ENTROPY, (m) => (looksLikeToken(m) ? REDACTED : m));
  return out;
}

/** A command's arguments with credentials replaced, including the value after a secret flag. */
export function redactArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  let hideNext = false;
  for (const arg of args) {
    if (hideNext && !arg.startsWith("-")) {
      out.push(REDACTED);
      hideNext = false;
      continue;
    }
    hideNext = false;
    const eq = arg.indexOf("=");
    if (arg.startsWith("-") && eq > 0 && SECRET_FLAG.test(arg.slice(0, eq))) {
      out.push(`${arg.slice(0, eq)}=${REDACTED}`);
      continue;
    }
    if (SECRET_FLAG.test(arg)) {
      out.push(arg);
      hideNext = true;
      continue;
    }
    out.push(redactText(arg));
  }
  return out;
}
