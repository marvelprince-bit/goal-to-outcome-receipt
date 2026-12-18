/**
 * Extra checks that tie an AI hypothesis to the evidence it was given. They are deliberately plain and conservative: each
 * one refuses something a careful reader would call wrong, and a refusal only costs one hypothesis (the repair round asks
 * for a replacement). They never loosen the fence in hypotheses.js.
 */
const NUM = /\d+(?:\.\d+)?/g;
const MONTHS = /\b(january|february|march|april|may \d|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\b\.?\s*(\d{1,2}|\d{4})?/gi;
const STOP = new Set('about after again against being between could earlier during every other should still their there these those through under until which while would whether might whole same only more most than that this with from have been were what when where into over such also each both because'.split(' '));

const words = (t) => (String(t).toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !STOP.has(w));
const same = (a, b) => Math.abs(a - b) < 0.005;

/** Which of the statement's numbers sit next to a role word, and is the role right? Returns a reason or null. */
function swappedValues(text, gap) {
  if (!gap) return null;
  const roles = [
    ['baseline', [gap.baseline], /\b(baseline|starting|started|before the work|earlier level)\b/i],
    ['target', [gap.originalTarget, gap.currentTarget], /\b(target|goal|promised|promise)\b/i],
    ['observed', [gap.observed], /\b(observed|measured|result|achieved level|came in)\b/i],
  ];
  const valueOf = (name) => roles.find((r) => r[0] === name)[1].filter((v) => Number.isFinite(v));
  for (const m of text.matchAll(NUM)) {
    const n = Number(m[0]);
    const before = text.slice(Math.max(0, m.index - 28), m.index);
    // The nearest role word before the number decides which role it is claimed to have.
    let claimed = null; let at = -1;
    for (const [name, , re] of roles) {
      const found = [...before.matchAll(new RegExp(re.source, 'gi'))].pop();
      if (found && found.index > at) { claimed = name; at = found.index; }
    }
    if (!claimed) continue;
    const mine = valueOf(claimed);
    const others = roles.filter((r) => r[0] !== claimed).flatMap((r) => r[1]).filter((v) => Number.isFinite(v));
    if (!mine.some((v) => same(v, n)) && others.some((v) => same(v, n))) return 'attaches a number to the wrong role';
  }
  return null;
}

/** A statement that describes movement against the verified direction, next to an evidence number. */
function wrongDirection(text, gap) {
  if (!gap || !Number.isFinite(gap.moved)) return null;
  const rose = gap.moved > 0;
  const down = /\b(fell|dropped|declined|decreased|went down|slipped|shrank|reduced)\b/i;
  const up = /\b(rose|grew|increased|climbed|went up|improved by|gained)\b/i;
  for (const m of text.matchAll(NUM)) {
    const near = text.slice(Math.max(0, m.index - 36), m.index + m[0].length + 12);
    if (rose && down.test(near) && Number(m[0]) === Math.abs(gap.moved)) return 'describes the movement in the wrong direction';
    if (!rose && up.test(near) && Number(m[0]) === Math.abs(gap.moved)) return 'describes the movement in the wrong direction';
  }
  return null;
}

/** Dates, months and years that are not in the evidence are invented events. */
function inventedSpecifics(text, evidenceText) {
  const ev = evidenceText.toLowerCase();
  for (const m of text.matchAll(/\b(19|20)\d{2}\b/g)) if (!ev.includes(m[0])) return 'names a date that is not in the evidence';
  for (const m of text.matchAll(MONTHS)) if (!ev.includes(m[0].trim().toLowerCase().split(/\s/)[0])) return 'names a date that is not in the evidence';
  // Named people, products or releases: a capitalised word in the middle of a sentence that the evidence does not contain.
  for (const m of text.matchAll(/(?<=[a-z,] )([A-Z][a-z]{3,})\b/g)) if (!/^(Jira|Confluence|Atlassian|Forge|Rovo|Slack|Excel)$/.test(m[1]) && !ev.includes(m[1].toLowerCase())) return 'names something that is not in the evidence';
  return null;
}

/** The hypothesis must share vocabulary with the findings it cites. */
function unrelated(text, cited) {
  const have = new Set(words(cited.map((f) => `${f.title} ${f.detail}`).join(' ')));
  const generic = new Set(['measure', 'measured', 'target', 'baseline', 'window', 'result', 'results', 'work', 'issues', 'period', 'periods', 'definition', 'trend', 'data', 'gap', 'count']);
  const mine = words(text);
  return !mine.some((w) => have.has(w) || generic.has(w));
}

const jaccard = (a, b) => {
  const A = new Set(words(a)); const B = new Set(words(b));
  if (A.size === 0 || B.size === 0) return 0;
  let i = 0; for (const w of A) if (B.has(w)) i += 1;
  return i / (A.size + B.size - i);
};

/** Returns a reason when the hypothesis is not properly grounded, else null. `kept` are statements already accepted. */
export function groundingProblem({ statement, testToRun, evidenceNeeded, basedOn }, inv, kept = []) {
  const text = `${statement} ${testToRun} ${evidenceNeeded}`;
  const cited = inv.findings.filter((f) => basedOn.includes(f.id));
  const evidenceText = JSON.stringify({ gap: inv.gap, findings: inv.findings, recovery: inv.recovery });
  const why = swappedValues(text, inv.gap) ?? wrongDirection(text, inv.gap) ?? inventedSpecifics(text, evidenceText);
  if (why) return why;
  if (unrelated(text, cited)) return 'is not about the findings it cites';
  if (kept.some((k) => jaccard(k, statement) >= 0.6)) return 'repeats another hypothesis in different words';
  return null;
}
