/**
 * Structured grounding for AI hypotheses. The model must say, for each hypothesis, which angle of the evidence it is
 * about (from a list built from this investigation's own findings) and which evidence figures it uses, each with its
 * role (baseline, observed, original target and so on). The checks below then work on that structure, not only on
 * words: the angle must belong to a cited finding, each declared figure must equal the evidence value for its role,
 * signs included, every number in the text must be a declared figure, the movement must be described in the direction
 * the data shows, and no two hypotheses may take the same angle. A few word checks remain for what structure cannot
 * show (named dates, people and business events that are not in the evidence).
 */
const NUM = /-?\d+(?:\.\d+)?/g;
import { unknownWords } from './hypothesis-vocabulary.js';
const MONTHS = /\b(january|february|march|april|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\b/gi;
// Business events the evidence never contains. Naming one in a statement asserts something that was not shown.
const EVENTS = /\b(launch(es|ed)?|campaigns?|outages?|incidents?|releases?|released|migrations?|holidays?|seasonal(ity)?|seasons?|quarters?|mid-quarter|pricing|prices?|price (change|rise|cut|increase)s?|competitors?|competition|market|economy|recession|reorg(anisation|anization)?s?|layoffs?|promotions?|marketing|hiring|staffing|staff|turnover|attrition|morale|training|executives?|leadership|management|priorit(y|ies)|budgets?|satisfaction|nps|quality|bugs?|defects?|billing|payments?|refunds?|complaints?|tickets?|incentives?|commissions?|vendors?|suppliers?|fraud|regulations?|weather|strikes?|mergers?|acquisitions?|discounts?|rollouts?|onboarding|churn(ed)?|customers? (left|joined)|new feature)\b/gi;
const near = (a, b) => Math.abs(a - b) < 0.005;
const r2 = (x) => Math.round(x * 100) / 100;

/** Angles a hypothesis may take, built from the findings present. Each names the finding it rests on. */
export function angleCatalog(inv) {
  const has = (id) => inv.findings.some((f) => f.id === id);
  const find = (pred) => inv.findings.find(pred);
  const out = [];
  const add = (angle, finding, about) => { if (finding) out.push({ angle, finding, about }); };
  const measure = find((f) => f.id === 'measure' && f.kind !== 'evidence_gap' && f.kind !== 'gap');
  add('measurement_change', measure?.id, 'whether what was counted, or how, changed between the windows');
  add('timing', measure?.id, 'whether any change from the work needs longer than the observation window to appear');
  add('other_factors', measure?.id, 'whether factors outside the linked work moved the measure, without naming any specific event');
  const promise = find((f) => f.id === 'amendment') ?? find((f) => /^late-|^unknown-time-/.test(f.id)) ?? find((f) => f.id === 'retro');
  add('promise_change', promise?.id, 'whether the change to the promise reflects new information or the results');
  if (has('trend')) add('earlier_trend', 'trend', 'whether the movement continues a trend that began before the work');
  if (has('scope')) add('work_added', 'scope', 'whether work added after the promise changed what was delivered');
  if (has('coverage')) add('missing_periods', 'coverage', 'whether the periods without data would change the result');
  if (has('overdue')) add('overdue_work', 'overdue', 'whether overdue open work holds back the outcome');
  if (has('excluded')) add('work_left_out', 'excluded', 'whether work left out of the count matters');
  if (has('baseline')) add('baseline_unconfirmed', 'baseline', 'whether the stated baseline matches the data');
  const delivery = find((f) => f.id === 'delivery' && /not complete/i.test(f.title));
  add('work_incomplete', delivery?.id, 'whether the open linked work is needed before the measure can move');
  return out;
}

// Words that show a hypothesis is about its angle. A hypothesis that uses none of them is about something else.
const ANGLE_WORDS = {
  measurement_change: /\b(measure[ds]?|measurement|definition|defined|count(ed|ing)?|calculat\w*|recorded|metric)\b/i,
  timing: /\b(tim(e|ing)|later|lag\w*|delay\w*|longer|yet|window|periods?)\b/i,
  other_factors: /\b(outside|other factors?|external|unrelated|independent(ly)?|beyond the linked work)\b/i,
  promise_change: /\b(promise[ds]?|target|amend\w*|version|changed|lowered|raised)\b/i,
  earlier_trend: /\b(trend|earlier|before|already)\b/i,
  work_added: /\b(added|scope|after the (promise|contract)|new (work|issues))\b/i,
  missing_periods: /\b(missing|gaps?|periods?|coverage|without data)\b/i,
  overdue_work: /\b(overdue|due date|past due|late)\b/i,
  work_left_out: /\b(left out|excluded|cancel\w*|duplicates?|not counted)\b/i,
  baseline_unconfirmed: /\b(baseline|starting level|stated)\b/i,
  work_incomplete: /\b(open|not (yet )?(done|complete)|incomplete|unfinished|remaining work)\b/i,
};

/** The evidence figures a hypothesis may use, by role. Numbers inside the cited findings are allowed as from_finding. */
export function figureTable(inv) {
  const g = inv.gap ?? {};
  const t = {};
  const put = (k, v) => { if (typeof v === 'number' && Number.isFinite(v)) t[k] = r2(v); };
  put('baseline', g.baseline);
  put('observed', g.observed);
  put('original_target', g.originalTarget);
  put('current_target', g.currentTarget);
  if (typeof g.observed === 'number' && typeof g.baseline === 'number') put('change', g.observed - g.baseline);
  put('required_change', g.required);
  put('gap_to_original', g.shortfallAgainstOriginal);
  put('gap_to_current', g.shortfallAgainstCurrent);
  put('share_of_required_percent', g.shareOfRequiredMovement);
  put('next_window_average', inv.recovery?.requiredAverage);
  return t;
}

// Role words, so a number written next to "baseline" is checked against the baseline and not some other figure.
const ROLE_WORDS = [
  ['original_target', /\boriginal (target|promise)\b/i],
  ['current_target', /\b(current|amended|new|lowered|revised) (target|promise)\b/i],
  ['baseline', /\b(baseline|starting level|started at)\b/i],
  ['observed', /\b(observed|measured|result|came in at)\b/i],
  ['target', /\b(target|goal)\b/i],
];

function numbersOf(text) {
  return [...String(text).matchAll(NUM)].map((m) => {
    // A hyphen joining words (version-2) is not a minus sign.
    const signed = m[0].startsWith('-') && (m.index === 0 || /[\s(:=,]/.test(text[m.index - 1]));
    return { raw: m[0], value: Number(signed ? m[0] : m[0].replace(/^-/, '')), signed, index: m.index + (m[0].startsWith('-') && !signed ? 1 : 0) };
  });
}

/** Returns a reason when the hypothesis is not properly grounded, else null. `keptAngles` are angles already accepted. */
export function groundingProblem(h, inv, keptAngles = []) {
  const { statement, testToRun, evidenceNeeded, basedOn, angle } = h;
  const text = `${statement} ${testToRun} ${evidenceNeeded}`;
  const evidence = JSON.stringify({ gap: inv.gap, findings: inv.findings, recovery: inv.recovery }).toLowerCase();

  // 1. The angle: one of this investigation's angles, resting on a cited finding, and actually what the text is about.
  const catalog = angleCatalog(inv);
  const entry = catalog.find((a) => a.angle === angle);
  if (!entry) return 'does not name one of the angles the evidence offers';
  if (!basedOn.includes(entry.finding)) return 'its angle rests on a finding it does not cite';
  if (!ANGLE_WORDS[angle].test(text)) return 'is not about the angle it names';
  if (keptAngles.includes(angle)) return 'repeats an angle another hypothesis already covers';

  // 2. Specifics the evidence does not contain.
  for (const m of text.matchAll(/\b(19|20)\d{2}\b/g)) if (!evidence.includes(m[0])) return 'names a date that is not in the evidence';
  for (const m of text.matchAll(MONTHS)) if (!evidence.includes(m[0].toLowerCase())) return 'names a date that is not in the evidence';
  for (const m of text.matchAll(EVENTS)) if (!evidence.includes(m[0].toLowerCase())) return `asserts a business event or subject that is not in the evidence ("${m[0]}")`;
  for (const m of statement.matchAll(/(?<=[a-z,] )([A-Z][a-z]{3,})\b/g)) {
    if (!/^(Jira|Confluence|Atlassian|Forge|Rovo)$/.test(m[1]) && !evidence.includes(m[1].toLowerCase())) return 'names something that is not in the evidence';
  }

  // 2b. Closed vocabulary: any word the evidence and the plain analysis vocabulary do not contain is a subject the receipt says nothing about.
  const stray = unknownWords(`${statement} ${testToRun} ${evidenceNeeded}`, `${evidence} ${JSON.stringify(angleCatalog(inv))}`);
  if (stray.length) return `mentions ${stray.slice(0, 4).map((w) => `"${w}"`).join(', ')}, which the evidence does not; use only what the findings state`;

  // 3. Declared figures: each role must exist and carry exactly the evidence value, sign included.
  const table = figureTable(inv);
  const cited = inv.findings.filter((f) => basedOn.includes(f.id)).map((f) => `${f.title} ${f.detail}`).join(' ');
  const citedNums = new Set(numbersOf(cited).map((n) => n.value));
  const figures = Array.isArray(h.figures) ? h.figures : [];
  for (const f of figures) {
    if (!f || typeof f !== 'object' || typeof f.value !== 'number' || !Number.isFinite(f.value)) return 'declares a figure that is not a number';
    if (f.role === 'from_finding') { if (![...citedNums].some((v) => near(v, f.value))) return 'declares a figure that its cited findings do not contain'; continue; }
    if (!(f.role in table)) return 'declares a figure role the evidence does not have';
    if (!near(table[f.role], f.value)) {
      if (near(Math.abs(table[f.role]), Math.abs(f.value))) return 'gives a figure with the wrong sign';
      return Object.values(table).some((v) => near(v, f.value)) ? 'attaches a number to the wrong role' : 'declares a figure that does not match the evidence';
    }
  }

  // 4. Every number in the text is a declared figure, with the same sign, and sits next to the right role word.
  for (const n of numbersOf(text)) {
    const decl = figures.filter((f) => near(Math.abs(f.value), Math.abs(n.value)));
    if (decl.length === 0) {
      const elsewhere = Object.values(table).some((v) => near(Math.abs(v), Math.abs(n.value))) || citedNums.has(n.value);
      return elsewhere ? 'uses a number it did not declare as a figure' : 'uses a number that is not in the evidence';
    }
    if (n.signed && !decl.some((f) => near(f.value, n.value))) return 'gives a figure with the wrong sign';
    const before = text.slice(Math.max(0, n.index - 30), n.index);
    let claimed = null; let at = -1;
    for (const [role, re] of ROLE_WORDS) {
      const hit = [...before.matchAll(new RegExp(re.source, 'gi'))].pop();
      if (hit && hit.index > at) { claimed = role; at = hit.index; }
    }
    if (claimed) {
      const roles = claimed === 'target' ? ['original_target', 'current_target'] : [claimed];
      const right = roles.some((r) => r in table && near(table[r], Math.abs(n.value)));
      const knownRole = roles.some((r) => r in table);
      if (knownRole && !right && Object.values(table).some((v) => near(v, Math.abs(n.value)))) return 'attaches a number to the wrong role';
    }
  }

  // 5. Movement described against the data: the measure went up when observed exceeds baseline, down otherwise.
  if ('change' in table && table.change !== 0) {
    const up = table.change > 0;
    const saysDown = /\b(fell|dropped|declined|decreased|went down|slipped|shrank|lower than the baseline|below the baseline)\b/i;
    const saysUp = /\b(rose|grew|increased|climbed|went up|higher than the baseline|above the baseline)\b/i;
    const aboutMeasure = /\b(measure|metric|result|value|it)\b[^.]{0,40}$/i;
    for (const re of [up ? saysDown : saysUp]) {
      const m = text.match(re);
      if (m && aboutMeasure.test(text.slice(0, m.index))) return 'describes the movement in the wrong direction';
    }
  }
  return null;
}
