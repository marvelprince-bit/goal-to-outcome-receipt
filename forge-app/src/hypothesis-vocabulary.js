/**
 * Closed vocabulary for hypotheses. A hypothesis may only use words the investigation's own evidence contains, ordinary
 * connecting words, and the plain vocabulary of checking a measure. Any other word is a subject the receipt says nothing
 * about (a person, a team, a product, an event), so the hypothesis is refused and the model is told which word to drop.
 * A blocklist can never be complete; this check does not depend on guessing which invented facts a model might write.
 */
const GENERAL = `
that this with from have been were would could might whether which while when then than there these those their they them
into onto over under about after before during between against within without also only even more most less much many some
such each both other another same different whose where what does doing done made make makes being since until still just
often later earlier first second third last next again once however rather instead either neither every any all not but and
the for are was has had its can may will shall should must how why who whom here very too own nor yet per via
because able whole part parts way ways kind kinds sort type types case cases one two three four five six seven eight nine ten
set sets given give gives take takes taken see seen look looks looked say says said use used using need needs needed
`;
const ANALYSIS = `
measure measures measured measuring measurement measurements metric metrics count counts counted counting value values level levels
average averages mean series data dataset evidence finding findings result results observed observation observations observe window windows
period periods month months week weeks day days year years baseline starting target targets promise promises promised amended amend amendment
amendments version versions original originally current currently changed change changes changing definition definitions defined define
defining included include includes including excluded exclude excludes excluding recorded record records recording compare compared comparing
comparison comparisons plot plotted plotting list listed listing check checked checking test tests tested testing show shows showed shown reveal
differ differs differed differently difference differences trend trends rising falling rise fall risen fallen higher lower above below short
shortfall gap gaps remaining remain remains required require requires movement move moved moves moving direction intended intend work linked link
links issue issues item items completed complete completes done open delivered delivery deliver added add adds scope size small large sample
samples points point longer shorter time timing times delayed delay lag lagged response respond responds stated state states calculated calculate
calculation calculations method methods consistent consistently throughout across steady stable pattern patterns already prior previous previously
following subsequent beyond outside inside factors factor external unrelated independent independently review examine verify gather collect ask
written write dated date dates side sides list lists table tables step steps stage stages figure figures number numbers percent percentage
reading readings reported report reports reporting recalculated reconstruct reconstructed rebuild expected expect unexpected unchanged
unusual usual typical normal regular early late soon new newer newest old older oldest further farther extend extended extending extension
cover covered covers coverage covering missing absent present available unavailable known unknown unclear clear clearly (none) reach reached reaching
reaches meet met meets achieved achieve achieves achieving approve approved ready finished unfinished incomplete progress overall total totals
combined separate separately single multiple several few fewer second halves half whole share shares portion proportion ratio rate rates
increase increased increases increasing decrease decreased decreases decreasing grew grow grows growth shrink shrank improve improved
improving worse worsen better best worst lasting short-term long-term term terms sustained sustain stays stay stayed remained
whether question questions hypothesis hypotheses idea ideas possibility possible possibly maybe perhaps likely unlikely hint hints suggest suggests
suggested indicate indicates indicated shown anything something nothing everything someone anyone everyone nobody
people person persons person's source sources origin origins basis based rest rests relies rely relied built build builds
what's it's that's there's
matter matters mattered decline declines declined forward toward towards project projects begin began begun start started starts end ended ends
happen happened happens now today ago ahead behind late lately recent recently soon yet already along together apart alone
reason reasons possible plausible plausibly worth explore explored exploring look looking looked see seen inspect inspected
before beforehand afterward afterwards alongside aside among amid via per versus
`;
const STEM = (w) => w.toLowerCase().replace(/[^a-z-]/g, '').replace(/(ing|ed|es|s|ly)$/, '').replace(/e$/, '');
const BASE = new Set(`${GENERAL} ${ANALYSIS}`.split(/\s+/).filter(Boolean).map(STEM));

/** Words in the text that are neither allowed vocabulary nor present in the evidence. Short words are ignored. */
export function unknownWords(text, evidenceText) {
  const own = new Set(String(evidenceText).toLowerCase().match(/[a-z][a-z-]{2,}/g)?.map(STEM) ?? []);
  const out = [];
  for (const w of String(text).toLowerCase().match(/[a-z][a-z'-]{3,}/g) ?? []) {
    const s = STEM(w.replace(/'s$/, ''));
    if (s.length < 3) continue;
    if (BASE.has(s) || own.has(s)) continue;
    if (!out.includes(w)) out.push(w);
  }
  return out;
}

/** The allowed plain words, shown to the model so it can write inside the rule on the first try. */
export function vocabularyList() { return [...new Set(`${GENERAL} ${ANALYSIS}`.split(/\s+/).filter((w) => /^[a-z][a-z-]+$/.test(w)))].sort(); }
