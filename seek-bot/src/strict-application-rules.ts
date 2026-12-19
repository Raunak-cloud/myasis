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

export function strictApplicationFormPolicy(instructions: string): string {
  return `
CURRENT STANDING FORM POLICY
Use the employer's actual page, surrounding section, control purpose, options, and saved candidate evidence to decide what each field does. A label alone cannot identify a screening question. Routine identity, contact, account setup, location, résumé and ordinary application consent controls may be completed from supported evidence and existing authentication tools. Resolve recoverable locale, sign-in and validation problems before escalating. Ignore unrelated page controls and fields the site instructs applicants to leave blank. Never guess personal details or agree to a substantive commitment just because a control looks like a checkbox.

For screening, use only the explicit answers in the candidate's standing instructions. Match each answer by meaning and check how the employer options express it. A required screening question with no approved answer stops the application. Leave unanswered optional screening fields blank. Do not generate or attach a cover letter under these rules. Before declaring a blocker, inspect the actual control and establish why it is required and outside policy. Quote the exact question and the page evidence when reporting a blocker.

Before the final send, explicitly record a ready application review against this policy on the current saved form. Include any screening choices saved on earlier steps. A missing or changed review requires rechecking the saved form before sending.
${instructions}`;
}
