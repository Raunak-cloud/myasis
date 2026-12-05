import type { Frame, Page } from 'patchright';
import { browserDeadline, BROWSER_OPERATION_TIMEOUT_MS } from '../browser-deadline.js';
import { detectChallenge, hasHcaptchaChallenge, type Challenge } from './detect.js';

type CaptchaKind = Challenge['kind'] | 'hcaptcha' | 'image-text' | 'image-puzzle' | 'arithmetic' | 'human-checkbox';

async function visibleFrame(frame: Frame): Promise<boolean> {
  for (let current = frame; current.parentFrame(); current = current.parentFrame()!) {
    const element = await current.frameElement();
    try {
      const visible = await element.evaluate(node => {
        if (!(node instanceof Element)) return false;
        const box = node.getBoundingClientRect();
        return box.width > 0 && box.height > 0
          && box.top + window.scrollY >= -1000 && box.left + window.scrollX >= -1000
          && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      });
      if (!visible) return false;
    } finally {
      await element.dispose().catch(() => {});
    }
  }
  return true;
}

/** Read-only classification for the applying agent. Returns a label without collecting challenge answers or parameters. */
export async function recognizeCaptcha(page: Page): Promise<CaptchaKind | null> {
  return browserDeadline('CAPTCHA classification', BROWSER_OPERATION_TIMEOUT_MS, async () => {
    const known = await detectChallenge(page);
    if (known) return known.kind;
    if (await hasHcaptchaChallenge(page)) return 'hcaptcha';

    for (const frame of page.frames().slice(0, 20)) {
      if (!await visibleFrame(frame).catch(() => false)) continue;
      const manual = await frame.evaluate(() => {
        const visible = (element: Element) => {
          const box = element.getBoundingClientRect();
          return box.width > 0 && box.height > 0
            && box.top + window.scrollY >= -1000 && box.left + window.scrollX >= -1000
            && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
        };
        const label = (control: Element) => [
          control.getAttribute('aria-label'),
          ...(control.getAttribute('aria-labelledby') ?? '').split(/\s+/).map(id => document.getElementById(id)?.textContent),
          ...(control instanceof HTMLInputElement ? [...control.labels ?? []].map(node => node.textContent) : []),
          control.getAttribute('placeholder'),
          control.getAttribute('role') === 'checkbox' ? control.textContent : '',
        ].filter(Boolean).join(' ').replace(/\s+/g, ' ');
        const verification = /\bcaptcha\b|human verification|verify (?:that )?you(?: are|'re) human|(?:i am|i['’]m) (?:a human|human|not a robot)/i;
        const imagePrompt = /\b(?:type|enter|copy|transcribe)\b.{0,90}\b(?:(?:text|letters|characters|numbers|code)\b.{0,50}\b(?:image|picture)|(?:image|picture)\b.{0,50}\b(?:text|letters|characters|numbers|code))\b/i;
        const selectableImages = /\b(?:select|click|choose)\b.{0,50}\b(?:images|pictures|tiles|squares)\b/i;
        const arithmetic = /\b(?:calculate|arithmetic|math(?:s|ematics)?)\b|\d+\s*[+×÷−]\s*\d+/i;
        const graphics = 'img, canvas, [role="img"]';
        const captchaGraphics = 'img[alt*="captcha" i], canvas[aria-label*="captcha" i]';
        const hasGraphic = (container: Element, selector = graphics) =>
          [...container.querySelectorAll(selector)].some(visible);

        for (const box of document.querySelectorAll('input[type="checkbox"], [role="checkbox"]')) {
          if (visible(box) && verification.test(label(box))) return 'human-checkbox' as const;
        }
        for (const field of document.querySelectorAll('input:not([type]), input[type="text"], input[type="number"], textarea, [role="textbox"]')) {
          if (!visible(field)) continue;
          const fieldLabel = label(field);
          const local = field.closest('fieldset, [role="group"], [role="dialog"]') ?? field.parentElement?.parentElement;
          if (!local) continue;
          const context = (local instanceof HTMLElement ? local.innerText : '').slice(0, 600);
          const prompt = `${fieldLabel} ${context}`;
          if (verification.test(prompt) && arithmetic.test(prompt)) return 'arithmetic' as const;
          const requestsImageText = imagePrompt.test(fieldLabel);
          if ((requestsImageText || imagePrompt.test(context)) && hasGraphic(local)
            || (requestsImageText || verification.test(fieldLabel)) && hasGraphic(field.closest('form') ?? local, captchaGraphics)) {
            return 'image-text' as const;
          }
        }
        for (const panel of document.querySelectorAll('dialog[open], [role="dialog"], fieldset, main')) {
          if (!visible(panel)) continue;
          const text = (panel instanceof HTMLElement ? panel.innerText : '').slice(0, 600);
          if (verification.test(text) && selectableImages.test(text) && hasGraphic(panel)) return 'image-puzzle' as const;
        }
        return null;
      }).catch(() => null);
      if (manual) return manual;
    }
    return null;
  });
}
