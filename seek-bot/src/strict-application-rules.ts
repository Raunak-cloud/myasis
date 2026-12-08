import type { FormField, JobListing } from './types.js';

export interface StrictApplicationRules {
  titles: Set<string>;
  experienceTitles: Set<string>;
  minimumYears: number;
  coreDataTools: boolean;
  excludedTitleWords: string[];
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

/** Explicit title/answer allowlists use the headings and lists supplied in
 * standing instructions. Ordinary free-text preferences stay model-reviewed. */
export function strictApplicationRules(instructions: string): StrictApplicationRules | undefined {
  const titleSection = instructions.match(/^\s*STEP\s+\d+:\s*TITLE MUST MATCH ONE OF THESE[ \t]*\r?\n([\s\S]*?)(?=^[ \t]*STEP\s+\d+:|(?![\s\S]))/mi);
  if (!titleSection) return;
  const section = titleSection[1];
  const boundary = section.search(/Titles without\b/i);
  const primary = (boundary < 0 ? section : section.slice(0, boundary)).trim();
  const optional = boundary < 0 ? undefined : section.slice(boundary).match(/allowed ONLY for:\s*([\s\S]*?),?\s+and ONLY if the listing asks for\s+(\d+)\+\s+years/i);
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
  return {
    titles: new Set(primary.split(/[;,]/).map(normal).filter(Boolean)),
    experienceTitles: new Set((optional?.[1] ?? '').split(/[,;]/).map(normal).filter(Boolean)),
    minimumYears: Number(optional?.[2] ?? 0),
    coreDataTools: /SQL,\s*Power BI\s+and\s+data modelling are core/i.test(instructions),
    excludedTitleWords: [...instructions.matchAll(/Any title containing\s+["“]([^"”\r\n]+)["”]/gi)]
      .map(match => normal(match[1])).filter(Boolean),
    approvedAnswers,
  };
}

/** A publisher's descriptive suffix can follow an approved role only at a
 * title separator. Keep the original title for the duties/exclusions review. */
function approvedTitle(rules: StrictApplicationRules, title: string): string | undefined {
  const keys = [normal(title), ...Array.from(title.matchAll(/\s+-\s+|[–—:|]|\s*\(/g),
    separator => normal(title.slice(0, separator.index))).reverse()];
  return keys.find(key => rules.titles.has(key) || rules.experienceTitles.has(key));
}

export function strictTitleRejection(rules: StrictApplicationRules, title: string): string | undefined {
  const fullTitle = normal(title);
  if (rules.excludedTitleWords.some(phrase => fullTitle.includes(phrase))) {
    return 'The title contains an explicitly excluded term.';
  }
  if (!approvedTitle(rules, title)) return 'The title does not match the candidate’s approved title list.';
}

export function strictListingRejection(rules: StrictApplicationRules, job: JobListing): string | undefined {
  const title = strictTitleRejection(rules, job.title);
  if (title) return title;
  const description = job.description ?? '';
  if (!description.trim()) return 'The employer description is unavailable for checking the candidate’s strict requirements.';
  if (rules.experienceTitles.has(approvedTitle(rules, job.title)!)) {
    const years = [...description.matchAll(/(\d+)\s*(?:\+|[-–]\s*\d+)?\s+years?(?:[’']| of)?\s+(?:(?:relevant|professional|demonstrated|proven|hands-on|working|practical)\s+)*(?:experience|working)/gi)];
    if (!years.some((match) => Number(match[1]) >= rules.minimumYears)) {
      return 'The listing does not establish the required minimum experience for this title.';
    }
  }
  if (rules.coreDataTools && ![/\bSQL\b/i, /\b(?:Power\s*BI|DAX)\b/i, /\bdata modell?(?:ing|s)?\b/i].every(term => term.test(description))) {
    return 'The listing does not establish all three required areas: SQL, Power BI/DAX and data modelling.';
  }
}

const contact = /^(?:(?:your |candidate |personal )?(?:first name|given names?|last name|surname|family name|full name|preferred name|email(?: address)?|confirm (?:your )?email(?: address)?|email confirmation|(?:mobile |home |contact )?phone(?: number)?|mobile(?: number)?|telephone(?: number)?|(?:current |home |street |postal )?address(?: line [12])?|city|suburb|state(?: province)?|state territory|province|postal code|postcode|zip code|country(?: of residence)?|resume|cv|upload (?:your )?(?:resume|cv)|attach (?:your )?(?:resume|cv)))(?: required)?$/;
const consent = /^(?:i (?:agree|accept|acknowledge|declare|confirm)|by continuing|privacy(?: notice| statement| policy)?|terms(?: and conditions)?|consent)\b.*\b(?:privacy|terms|conditions|data processing|privacy notice)\b|^(?:privacy policy|privacy notice|terms and conditions)$/;

export function strictFormQuestion(rules: StrictApplicationRules, fields: readonly FormField[], checkValues = false): string | undefined {
  for (const field of fields) {
    if (field.disabled || field.readOnly || field.sensitive || field.privateKind || /^(?:hidden|password|submit|button|reset)$/.test(field.inputType ?? '')) continue;
    const label = normal(field.label);
    if (contact.test(label) || field.kind === 'checkbox' && consent.test(label)) continue;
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

