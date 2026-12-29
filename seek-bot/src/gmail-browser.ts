/// <reference lib="dom" />
import { chromium, type Browser, type Page } from 'patchright';
import { GMAIL_IO_TIMEOUT_MS, type GmailMessage, type GmailThread } from './gmail-mcp-client.js';
import { GmailServiceError } from './gmail-mcp-service.js';
import type { PreparedApplication } from './application-review-types.js';
import { browserDeadline, browserCleanup, assertBrowserOperationActive } from './browser-deadline.js';
import { verificationBrowserSearchPlan } from './gmail-verification-policy.js';

const routes = new Map<string, { port: number; account: string; active: boolean; browser?: Promise<Browser>; tail: Promise<unknown>; pages: Set<Page> }>();
const THREAD_ROWS = 'tr[data-thread-id], tr[data-legacy-thread-id], tr [data-legacy-thread-id], tr [data-thread-id]';
const EMPTY_SEARCH_TEXT = 'no conversations found|no results found|no conversations match|no messages matched your search|no exact matches';
const ERROR_NAMES = new Set(['Error', 'TimeoutError', 'TargetClosedError', 'ProtocolError', 'TypeError', 'ReferenceError', 'SyntaxError']);
const NETWORK_ERRORS = new Set(['ERR_FAILED', 'ERR_ABORTED', 'ERR_TIMED_OUT', 'ERR_CONNECTION_CLOSED', 'ERR_CONNECTION_RESET', 'ERR_CONNECTION_REFUSED', 'ERR_NAME_NOT_RESOLVED', 'ERR_NETWORK_CHANGED', 'ERR_INTERNET_DISCONNECTED', 'ERR_TOO_MANY_REDIRECTS', 'ERR_HTTP2_PROTOCOL_ERROR', 'ERR_BLOCKED_BY_CLIENT', 'ERR_BLOCKED_BY_RESPONSE', 'ERR_CERT_AUTHORITY_INVALID', 'ERR_CERT_DATE_INVALID']);
export function registerGmailBrowser(userId: string, port: number, account: string) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid private Gmail browser port.');
  const route = { port, account, active: true, tail: Promise.resolve(), pages: new Set<Page>() };
  routes.set(userId, route);
  return () => { route.active = false; for (const page of route.pages) void page.close().catch(() => {}); if (routes.get(userId) === route) routes.delete(userId); };
}
export async function withGmailBrowser<T>(userId: string, action: (page: Page) => Promise<T>, fragment = '', readOnlyBudgetMs?: number, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const route = routes.get(userId);
  if (!route?.active) throw new GmailServiceError('reconnect', 'Start a run with your connected Gmail browser.');
  let phase = 'waiting for the mailbox reader';
  let connection: Browser | undefined;
  let ownedPage: Page | undefined;
  const preceding = route.tail;
  const cleanup = async () => {
    if (!ownedPage) return;
    const page = ownedPage; ownedPage = undefined;
    route.pages.delete(page);
    await browserCleanup('Close private mailbox reader', () => page.close());
  };
  const work = () => preceding.catch(() => {}).then(async () => {
    assertBrowserOperationActive();
    phase = 'connecting to the private browser';
    if (!route.active) throw new GmailServiceError('reconnect', 'The Gmail browser session ended.');
    if (!route.browser) {
      const connecting = chromium.connectOverCDP(`http://127.0.0.1:${route.port}`, { timeout: 15_000 }).then(browser => {
        browser.once('disconnected', () => { if (route.browser === connecting) route.browser = undefined; });
        return browser;
      }).catch(() => {
        if (route.browser === connecting) route.browser = undefined;
        throw new GmailServiceError('unavailable', 'The private Gmail browser connection is unavailable. Retry the mailbox request.');
      });
      route.browser = connecting;
    }
    const browser = await route.browser;
    connection = browser;
    assertBrowserOperationActive();
    const context = browser.contexts()[0];
    if (!browser.isConnected() || !context) {
      route.browser = undefined;
      throw new GmailServiceError('unavailable', 'The private Gmail browser session is unavailable. Retry the mailbox request.');
    }
    phase = 'opening a mailbox tab';
    const page = await context.newPage();
    ownedPage = page;
    route.pages.add(page);
    try {
      assertBrowserOperationActive();
      // Open the requested view from a new page. A later hash-only navigation
      // can otherwise read the previous inbox while Gmail renders the search.
      phase = 'opening Gmail';
      // Gmail's shell can be usable while an unrelated deferred script keeps
      // DOMContentLoaded pending. Navigation commit is only transport evidence;
      // the mailbox and signed-in identity checks below establish readiness.
      await page.goto(`https://mail.google.com/mail/u/?authuser=${encodeURIComponent(route.account)}${fragment}`, { waitUntil: 'commit', timeout: 20_000 });
      assertBrowserOperationActive();
      phase = 'waiting for the mailbox';
      await page.locator('[role="main"]').waitFor({ timeout: 15_000 }).catch(() => {
        if (new URL(page.url()).hostname === 'accounts.google.com') throw new GmailServiceError('reconnect', 'Sign in to Gmail in Settings.');
        throw new GmailServiceError('unavailable', 'Gmail has not finished loading. Retry reading the mailbox before requesting another verification email.');
      });
      assertBrowserOperationActive();
      phase = 'checking the signed-in account';
      const labels = await page.locator('a[aria-label^="Google Account:"], button[aria-label^="Google Account:"]').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).getAttribute('aria-label') || '').join('\n'));
      const displayed = labels.match(/[^\s()<>]+@[^\s()<>]+/g) || [];
      assertBrowserOperationActive();
      if (!displayed.some(email => email.toLowerCase() === route.account.toLowerCase())) throw new GmailServiceError('reconnect', 'Gmail opened a different account. Connect the address in your profile.');
      phase = 'reading the requested mailbox view';
      const result = await action(page); assertBrowserOperationActive(); return result;
    } finally { await cleanup(); }
  });
  // Read deadlines release abandoned work and close only its own reader tab.
  // Retain preceding work in the queue: a read timing out behind an approved
  // send must not let another operation overtake that still-running send.
  const operation = (readOnlyBudgetMs === undefined ? work() : browserDeadline('Gmail browser read', readOnlyBudgetMs, work, signal))
    .finally(() => readOnlyBudgetMs === undefined ? undefined : cleanup());
  route.tail = Promise.allSettled([preceding, operation]);
  return operation.catch(error => {
    if (signal?.aborted) throw signal.reason;
    if (error instanceof GmailServiceError) throw error;
    const closed = Boolean(connection && !connection.isConnected()) || /Target closed|Target page, context or browser has been closed|Session closed|has been disconnected/i.test(String((error as Error)?.message));
    if (closed) {
      route.browser = undefined;
      void connection?.close().catch(() => {});
    }
    // Never log browser error text: it can contain mailbox URLs or message
    // contents. These bounded fields identify the failing operation instead.
    const errorName = error instanceof Error && ERROR_NAMES.has(error.name) ? error.name : 'Error';
    const networkCode = /\bnet::(ERR_[A-Z_]+)/.exec(String((error as Error)?.message))?.[1];
    console.warn('[gmail-browser]', JSON.stringify({ userId, phase, error: errorName, closed,
      networkCode: networkCode ? NETWORK_ERRORS.has(networkCode) ? networkCode : 'OTHER_NETWORK_ERROR' : undefined }));
    throw new GmailServiceError('unavailable', `The Gmail browser request could not finish while ${phase}. Retry the mailbox request; this does not establish that Gmail is disconnected.`);
  });
}
async function waitForSearchResults(page: Page): Promise<string[]> {
  // Gmail can briefly render an empty search view before its results arrive.
  // Capture usable IDs in the readiness check itself: checking the list and
  // reading it in separate calls can also race a results rerender.
  try {
    const ready = await page.waitForFunction(({selector,emptyText}) => {
      const main = document.querySelector('[role="main"]');
      if (!main) return false;
      const ids = [...new Set([...main.querySelectorAll(selector)].map(node =>
        [node.getAttribute('data-legacy-thread-id'), node.getAttribute('data-thread-id')]
          .find(id => id && /^[\w-]{1,100}$/.test(id)) || '').filter(Boolean))].slice(0, 20);
      if (ids.length) return ids;
      // A rendered results grid distinguishes a completed empty search from
      // the temporary empty shell shown while Gmail is still fetching mail.
      return main.querySelector('[role="grid"]')
        && new RegExp(emptyText,'i').test((main as HTMLElement).innerText || '') ? [] : false;
    }, {selector:THREAD_ROWS,emptyText:EMPTY_SEARCH_TEXT}, { timeout: 15_000 });
    try { return await ready.jsonValue() as string[]; }
    finally { await ready.dispose(); }
  } catch {
    const empty = await page.locator('[role="main"]').evaluate((main,emptyText) =>
      new RegExp(emptyText,'i').test((main as HTMLElement).innerText || ''),EMPTY_SEARCH_TEXT).catch(() => false);
    if (empty) return [];
    throw new GmailServiceError('unavailable', 'Gmail opened, but the requested message list did not finish loading. Retry reading the mailbox; do not resend the verification email to repair this.');
  }
}
async function searchGmailView(userId: string, query: string, signal?: AbortSignal): Promise<GmailThread[]> {
  return withGmailBrowser(userId, async page => {
    let ids = await waitForSearchResults(page);
    // Gmail can rank search results by relevance. Verification parsing needs
    // newest first, including when a mailbox has received replacement codes.
    const relevant = page.getByRole('button', { name: /^Showing most relevant$/i });
    if (await relevant.isVisible()) {
      assertBrowserOperationActive();
      await relevant.click({ timeout: 5_000 });
      assertBrowserOperationActive();
      await page.getByRole('menuitemradio', { name: /^Most recent\b/i }).click({ timeout: 5_000 });
      await page.getByRole('button', { name: /^Showing most recent$/i }).waitFor({ timeout: 5_000 });
      // The label can update before the list. A fresh load discards the old
      // relevance-ranked rows and retains Gmail's saved chronological choice.
      assertBrowserOperationActive();
      await page.reload({ waitUntil: 'commit', timeout: 20_000 });
      await page.getByRole('button', { name: /^Showing most recent$/i }).waitFor({ timeout: 15_000 });
      ids = await waitForSearchResults(page);
    }
    return ids.map(id => ({ id }));
  }, `#search/${encodeURIComponent(query)}`, 55_000, signal);
}
export async function searchBrowserGmail(userId: string, query: string, signal?: AbortSignal): Promise<GmailThread[]> {
  return browserDeadline('Gmail folder search', GMAIL_IO_TIMEOUT_MS - 15_000, async () => {
    const plan = verificationBrowserSearchPlan(query);
    const primary = await searchGmailView(userId, plan.primary, signal);
    if (primary.length) return primary;
    const candidates = await searchGmailView(userId, plan.candidates, signal);
    if (!candidates.length) return [];
    const excluded = new Set<string>();
    for (const query of plan.excluded) {
      assertBrowserOperationActive();
      for (const thread of await searchGmailView(userId, query, signal)) excluded.add(thread.id);
    }
    return candidates.filter(thread => !excluded.has(thread.id));
  }, signal);
}
export async function readBrowserGmail(userId: string, threadId: string, signal?: AbortSignal): Promise<GmailMessage[]> {
  if (!/^[\w-]{1,100}$/.test(threadId)) throw new GmailServiceError('unapproved', 'Invalid Gmail thread.');
  return withGmailBrowser(userId, async page => {
    await page.locator('[role="main"] h2').first().waitFor({ timeout: 10_000 });
    await page.locator('[role="main"] [data-message-id] .a3s').first().waitFor({ state: 'attached', timeout: 10_000 });
    return page.locator('[role="main"]').evaluate((main, id) => {
      const subject = (main as HTMLElement).querySelector('h2')?.textContent || '';
      return [...(main as HTMLElement).querySelectorAll('[data-message-id]')].map((node, index) => ({ id: `${id}_${index}`, subject,
        sender: node.querySelector('[email]')?.getAttribute('email') || '',
        plaintextBody: ((node.querySelector('.a3s') as HTMLElement | null)?.innerText || '').slice(0, 12000),
        htmlBody: node.querySelector('.a3s')?.innerHTML.slice(0, 80000) || '' })).slice(-1);
    }, threadId);
  }, `#all/${threadId}`, 55_000, signal);
}

const COMPOSE_FAILURES = [
  [/strict mode violation/i, 'multiple-controls'],
  [/not attached|detached/i, 'detached-control'],
  [/target page, context or browser has been closed|target closed|session closed/i, 'browser-closed'],
  [/not editable|not an <input>|not an input element/i, 'not-editable'],
  [/timeout.*exceeded/i, 'timeout'],
] as const;

export async function sendBrowserApplication(page: Page, draft: PreparedApplication, account: string, resume: Buffer, filename: string): Promise<{ id: string }> {
  const letter = draft.coverLetter;
  if (!draft.email || !letter || !account) throw new GmailServiceError('unapproved', 'No approved email.');
  const files = [{ role: 'resume', name: filename, mimeType: 'application/octet-stream', buffer: resume },
    ...(draft.email.attachCoverLetter ? [{ role: 'cover letter', name: 'Cover letter.txt', mimeType: 'text/plain', buffer: Buffer.from(letter) }] : [])];
  const attachmentChecks = files.map(file => ({ role: file.role, state: 'unverified' }));
  let visibleUploads: number | undefined;
  let pressed = false;
  let phase = 'opening-compose';
  try {
    await page.getByRole('button', { name: 'Compose', exact: true }).click({ timeout: 8000 });
    const dialog = page.getByRole('dialog').last();
    phase = 'checking-sender';
    const from = dialog.locator('input[name="from"]');
    if (await from.count() && (await from.inputValue()).toLowerCase() !== account.toLowerCase()) throw new GmailServiceError('unapproved', 'Gmail selected a different sending address.');
    const recipient = dialog.locator('input[peoplekit-id], input[name="to"], input[aria-label="To recipients"]').first();
    phase = 'entering-recipient';
    await recipient.fill(draft.email.to);
    phase = 'confirming-recipient';
    await recipient.press('Enter');
    phase = 'entering-subject';
    await dialog.locator('input[name="subjectbox"]').fill(draft.email.subject);
    const body = dialog.locator('[role="textbox"][contenteditable="true"]').first();
    phase = 'entering-message';
    await body.fill(letter);
    // Gmail's native file input uploads the exact server-validated approved bytes.
    phase = 'selecting-attachments';
    await dialog.locator('input[type="file"]').setInputFiles(files.map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer })), { timeout: 10000 });
    const attachmentLabels = files.map(file => dialog.getByText(file.name, { exact: false }).first());
    phase = 'waiting-for-attachments';
    const uploads = dialog.locator('[role="progressbar"]:visible');
    try {
      for (const [index, label] of attachmentLabels.entries()) {
        await label.waitFor({ timeout: 20000 });
        attachmentChecks[index].state = 'listed, upload unverified';
      }
      // This locator keeps resolving to an active bar as individual uploads finish.
      await uploads.first().waitFor({ state: 'hidden', timeout: 30000 });
    } catch (error) {
      visibleUploads = await uploads.count().catch(() => undefined);
      throw error;
    }
    phase = 'checking-attachments';
    for (const [index, label] of attachmentLabels.entries()) {
      const visible = await label.isVisible();
      attachmentChecks[index].state = visible ? 'ready' : 'missing after upload';
    }
    if (attachmentChecks.some(attachment => attachment.state !== 'ready')) throw new Error('An expected attachment is missing after upload.');
    const paragraphs = (text: string) => text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    phase = 'checking-message';
    if ((await dialog.locator('input[name="subjectbox"]').inputValue()) !== draft.email.subject
      || paragraphs(await body.innerText()) !== paragraphs(letter)) throw new GmailServiceError('unapproved', 'The Gmail draft differs from the approved application.');
    phase = 'checking-recipient';
    const recipients = await dialog.locator('[email], [data-hovercard-id]').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).getAttribute('email') || (node as HTMLElement).getAttribute('data-hovercard-id')).filter(Boolean));
    if (!recipients.length || recipients.some(email => email?.toLowerCase() !== draft.email!.to.toLowerCase())) throw new GmailServiceError('unapproved', 'The Gmail recipient differs from the approved application.');
    // Never accept a queued/scheduled email as a confirmed submission.
    const send = dialog.getByRole('button', { name: /^Send(?: \(|$)/ }).first();
    phase = 'clicking-send';
    pressed = true; await send.click({ timeout: 10000 });
    phase = 'waiting-for-send-confirmation';
    await page.locator('[role="alert"], [role="status"]').filter({ hasText: /\bMessage sent\b/ }).first().waitFor({ timeout: 15000 });
    return { id: `browser_${draft.id}_${draft.revision.slice(0, 12)}` };
  } catch (error) {
    // Playwright's text can include values, attachment names and mailbox URLs.
    const errorName = error instanceof Error && ERROR_NAMES.has(error.name) ? error.name : 'Error';
    const failure = error instanceof GmailServiceError ? error.code
      : COMPOSE_FAILURES.find(([pattern]) => error instanceof Error && pattern.test(error.message))?.[1] ?? errorName;
    console.warn('[gmail-browser-send]', JSON.stringify({ reviewId: draft.id, phase, failure, sendStarted: pressed, attachmentChecks, visibleUploads }));
    if (pressed) throw new GmailServiceError('uncertain', 'Gmail did not confirm sending. Check Sent before retrying.');
    if (error instanceof GmailServiceError) throw error;
    const attachments = attachmentChecks.map(item => `${item.role} ${item.state}`).join(', ');
    const uploads = visibleUploads === undefined ? '' : ` Upload indicators still visible: ${visibleUploads}.`;
    throw new GmailServiceError('pre-send', `Gmail stopped before Send at ${phase} (${failure}). Attachments: ${attachments}.${uploads}`);
  }
}
