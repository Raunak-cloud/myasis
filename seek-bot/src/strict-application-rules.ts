import type { FormField } from './types.js';
import { isCoverLetterField } from './cover-letter-policy.js';

export interface StrictApplicationRules {
  approvedAnswers: Map<string, string>;
}

const normal = (value: string) => value.normalize('NFKC').toLowerCase()
  .replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function screeningKey(label: string): string {
  const key = normal(label);
  if (/\b(?:aboriginal|first nations)\b/.test(key)) return 'aboriginal identity';
  if (/\b(?:work rights|working rights|right to work|citizen(?:ship)?)\b/.test(key)) return 'work rights';
  return key;
}

/** Explicit screening rules use the section heading and answer list supplied
 * in standing instructions. The fit reviewer interprets job preferences. */
export function strictApplicationRules(instructions: string): StrictApplicationRules | undefined {
  if (!/^[ \t]*STEP\s+\d+:\s*TITLE MUST MATCH ONE OF THESE[ \t]*$/mi.test(instructions)) return;
  const answerBlock = instructions.match(/Use only these approved answers:\s*\r?\n((?:[ \t]*-\s+[^\r\n]+(?:\r?\n|$))+)/i);
  const approvedAnswers = new Map((answerBlock?.[1] ?? '').split(/\r?\n/).flatMap(line => {
    const pair = line.match(/^\s*-\s+(.+?)\s*:\s*(.+?)\s*$/);
    return pair ? [[screeningKey(pair[1]), normal(pair[2])] as const] : [];
  }));
  // Also accept "Question? Answer" lines, as entered in the current form policy.
  for (const line of (answerBlock?.[1] ?? '').split(/\r?\n/)) {
    const pair = line.match(/^\s*-\s+(.+\?)\s+(.+?)\s*$/);
    if (pair) approvedAnswers.set(screeningKey(pair[1]), normal(pair[2]));
  }
  return { approvedAnswers };
}

const contact = /^(?:(?:your |candidate |personal )?(?:first name|given names?|last name|surname|family name|full name|preferred name|email(?: address)?|confirm (?:your )?email(?: address)?|email confirmation|(?:mobile |home |contact )?phone(?: number)?|mobile(?: number)?|telephone(?: number)?|(?:current |home |street |postal )?address(?: line [12])?|city|suburb|state(?: province)?|state territory|province|postal code|postcode|zip code|country(?: of residence)?|resume|cv|upload (?:your )?(?:resume|cv)|attach (?:your )?(?:resume|cv)))(?: required)?$/;
const consent = /^(?:i (?:agree|accept|acknowledge|declare|confirm)|by continuing|privacy(?: notice| statement| policy)?|terms(?: and conditions)?|consent)\b.*\b(?:privacy|terms|conditions|data processing|privacy notice)\b|^(?:privacy policy|privacy notice|terms and conditions)$/;

/** Missing "required" alone is not evidence: many sites validate on Continue. */
export function leaveBlank(rules: StrictApplicationRules, field: FormField): boolean {
  if (field.required || field.validationError || field.siteControl || field.sensitive || field.privateKind) return false;
  if (!field.explicitlyOptional && !/\(\s*optional\s*\)\s*$/i.test(field.label)) return false;
  if (field.searchValue?.trim() || field.selectionState === 'selected') return false;
  const value = field.currentValue?.trim();
  if (value && !(field.kind === 'checkbox' && value === 'false')) return false;
  const label = normal(field.label);
  return !isCoverLetterField(label) && !contact.test(label) && !rules.approvedAnswers.has(screeningKey(label));
}

export function strictFormQuestion(rules: StrictApplicationRules, fields: readonly FormField[], checkValues = false): string | undefined {
  for (const field of fields) {
    if (field.disabled || field.readOnly || field.sensitive || field.privateKind || /^(?:hidden|password|submit|button|reset)$/.test(field.inputType ?? '')) continue;
    if (field.siteControl && !field.required && !field.validationError) continue;
    const label = normal(field.label);
    if (contact.test(label) || field.kind === 'checkbox' && consent.test(label)) continue;
    if (leaveBlank(rules, field)) continue;
    const key = screeningKey(field.label);
    const answer = rules.approvedAnswers.get(key);
    if (!answer) return field.label || 'Unlabelled application question';
    const observed = normal(field.currentValue ?? '');
    if (!checkValues || !observed) continue;
    const valid = key === 'work rights' && answer === 'citizen'
      ? /\bcitizen\b/.test(observed) && !/\b(?:not|non|other than)\b/.test(observed)
        || /^yes\b/.test(observed) && /\bcitizen\b/.test(label) && !/\b(?:not|non)\b/.test(label)
      : observed === answer || observed.startsWith(answer + ' ');
    if (!valid) return field.label;
  }
}

