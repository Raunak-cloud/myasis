/**
 * Plain wording for reasons written before runs produced their own.
 *
 * Older rows hold the technical form — "model budget exhausted (21 calls ·
 * 339614 prompt (28% cached) · $0.05270)" — because that string was once the
 * only one a run produced. Runs now write a plain reason and keep the detail
 * in their log; this covers what is already stored. The final line strips a
 * meter summary from anything the patterns miss, so a token count can never
 * reach the page whatever the wording around it.
 */
export const applicationVerificationBlock = /\b(?:[a-z]*captcha|capmonster|cloudflare|(?:security|human) (?:check|verification)|anti[- ]bot)\b/i;

const PLAIN: Array<[RegExp, string]> = [
  [/Unexpected (?:token|end).*JSON|JSON\.parse|not valid JSON/i, 'Could not load the latest information. Please try again.'],
  [/Failed to fetch|NetworkError|Load failed/i, 'The connection was interrupted. Please try again.'],
  [/^(?:Fundamental field mismatch|Major role mismatch)/i, 'This job does not match your experience or preferences.'],
  [/^Model match score .+ below minimum/i, 'This job is below your chosen match level.'],
  [/Instruction (?:exception review|assessment) violated its evidence schema/i,
    'The job could not be checked reliably against your instructions. Please try again later.'],
  [applicationVerificationBlock,
    "The site's security check could not be completed."],
  [/\bGmail\s+MCP\b[\s\S]*\b(?:unreachable|unavailable|failed|timeout|timed out|could not|cannot)\b/i, 'Email verification is pending.'],
  [/CELERIS_API_KEY|OPENROUTER_(?:JOB_REVIEW_)?API_KEY|matching service is not configured|\bAPI[ _-]?key\b/i,
    'A service needed for this run is unavailable. Please try again later.'],
  [/browser has disconnected|has been closed|Target closed/i,
    'The application stopped unexpectedly. Please try again.'],
  [/net::ERR|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed/i,
    'The connection was interrupted. Please try again.'],
  [/^\S+ is not attempted today:/i, "The employer's site is unavailable for applications today."],
  [/^The application (?:needed more steps|used up its allowance)/i,
    'This application could not be completed in this attempt.'],
  [/^model budget exhausted/i, 'This application could not be completed in this attempt.'],
  [/^step budget exhausted/i, 'This application could not be completed in this attempt.'],
  [/^stuck for \d+s/i, 'This application could not be completed in this attempt.'],
  [/^overall time limit/i, 'The application ran out of time.'],
  [/^the agent stopped proposing/i, 'This application could not be completed in this attempt.'],
  [/^stuck repeating/i, 'This application could not be completed in this attempt.'],
  [/^no progress after six/i, 'This application could not be completed in this attempt.'],
  [/^agent claimed submission/i, 'The application was not confirmed as submitted.'],
  [/^[a-z_]+ failed: /i, 'A step failed while filling in the application.'],
  [/^Fields not verified: (.+)/i, 'Required answers could not be confirmed: $1'],
  [/^the model could not ground \d+ answer\(s\): (.+)/i, 'These questions could not be answered from the profile: $1'],
  [/^submit is on an external site/i, "The application continues on the employer's own site."],
  /**
   * A thrown error, in the browser driver's own words.
   *
   * These reach the tab verbatim — "locator.click: Timeout 30000ms exceeded.
   * Call log: - waiting for locator('[data-automation=...]')" — which tells a
   * candidate nothing and reads like the product is broken. Matched loosely on
   * purpose: it is the shape of machinery talking, and every library has its
   * own. The original still goes to the run log.
   */
  [/^\w+\.\w+: |Timeout \d+ms exceeded|Call log:|net::ERR_|page\.goto|waiting for locator/i,
    'The page did not respond as expected, so the application stopped.'],
];

/** A meter summary, wherever it sits: "21 calls · 339614 prompt (28% cached) · 3042 completion · $0.05270". */
const METER = /\s*\(?\d+ calls · .*?\$\d+(?:\.\d+)?\)?/g;

/** Diagnostics never belong in account-facing API responses or activity text. */
export function hasPrivateRunDetails(text: string): boolean {
  return /\b(?:Celeris|Magnus|MiniMax|MiMo|Qwen[a-z0-9.-]*|OpenRouter|Gemini|Claude|Anthropic|OpenAI|GPT(?:-[a-z0-9.]+)?|Patchright|Playwright|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ENOENT|EACCES|Puppeteer|PostgreSQL|CapMonster)\b|\b(?:[A-Z][A-Z0-9_]+_(?:KEY|TOKEN|SECRET|PASSWORD|URL|MODEL|PORT)|run-diagnostic|Call log:|stack trace|browser_action|fill_authentication_fields|save_progress|read_candidate_evidence)\b|(?:https?|wss?|socks[45]h?|postgres(?:ql)?|file):\/\/|(?:[A-Z]:[\\/]|\/(?:home|var|opt|tmp|usr)\/)|\b(?:sk[-_](?:live|test|or|proj)[_-]|whsec_|gh[pousr]_|AIza|ya29\.)[A-Za-z0-9_-]{8,}|\b(?:Bearer|Basic)\s+[\w.+\/_=-]{8,}|\b(?:\d{1,3}\.){3}\d{1,3}\b/i.test(text);
}

export function plainReason(reason: string): string {
  const withoutInternalRefs = reason.replace(/\s*\([af]\d+(?::\d+)?\)/gi, '');
  let translated = withoutInternalRefs;
  for (const [pattern, wording] of PLAIN) {
    if (!pattern.test(withoutInternalRefs)) continue;
    /**
     * A wording with a "$1" keeps the part of the original it refers to —
     * the list of questions. Any other wording replaces the whole reason:
     * the original's tail is the technical part ("(24 steps)", the meter),
     * which is exactly what must not be shown.
     */
    translated = wording.includes('$1') ? withoutInternalRefs.replace(pattern, wording) : wording;
    break;
  }
  const plain = translated.replace(METER, '').replace(/\bGmail\s+MCP\b/gi, 'Gmail').trim();
  // Unknown diagnostic text must not become product copy, including provider
  // errors nested inside an otherwise readable reason.
  if (/\b(?:[A-Z][A-Z_]+_(?:KEY|TOKEN|URL)|[A-Za-z]+Error|HTTP\s*\d{3}|status(?: code)?[\s:=]+[45]\d{2})\b|\b(?:token|prompt|completion)\s*(?:count|budget|limit|[:=]\s*\d)|https?:\/\/|\bat .+\.(?:ts|js):\d+|\b(?:locator|page|browser|context)\.[a-z]+|Call log:|\b(?:selector|stack trace)\b/i.test(plain)) {
    return 'This step could not be completed. Please try again later.';
  }
  if (hasPrivateRunDetails(plain) || /^\s*[{[]/.test(plain)) {
    return 'This step could not be completed. Please try again later.';
  }
  if (/\b(?:model|LLM|inference|provider|token(?:s)?|DOM|CDP|VNC|WebSocket|proxy|stack|stderr|stdout)\b/i.test(plain)) {
    return 'This step could not be completed. Please try again later.';
  }
  return plain || 'This step could not be completed. Please try again later.';
}

export function userFacingError(error: unknown): string {
  return plainReason(error instanceof Error ? error.message : String(error));
}

export function preparedStatusLabel(status: string, running: boolean): string {
  return ({ ready: 'Ready for your review', approved: running ? 'Submission in progress' : 'Waiting to submit',
    applied: 'Submitted', dismissed: 'Skipped by you', failed: 'Not completed' } as Record<string, string>)[status] ?? 'Status unavailable';
}

