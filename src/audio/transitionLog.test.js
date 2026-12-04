import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTransitionPlanReport,
  formatTransitionPlanLog,
  logTransitionPlan,
  logGaplessTransition,
  mixZoneInfo,
  analysisInfo,
  toStructuredMixPlan,
} from './transitionLog.js';
import { getTransitionMetrics, resetTransitionMetrics } from './transitionMetrics.js';

test.beforeEach(() => {
  resetTransitionMetrics();
});

const outgoingTrack = { title: 'Song A' };
const incomingTrack = { title: 'Song B' };

function beatmixPlan({ exitStartSec = 183.2, exitBarIndex = 92, entrySec = 0, entryBarIndex = 0, bars = 4, fadeSec = 8, confidence = 0.82 } = {}) {
  return {
    mode: 'beatmix',
    eligible: true,
    confidence,
    fadeSec,
    outgoing: { exitStartSec, exitBarIndex },
    incoming: { entrySec, entryBarIndex },
    sync: { bars, beatsPerBar: 4, phaseOffsetSec: 0 },
  };
}

function stemMixPlan(overrides = {}) {
  return { ...beatmixPlan(overrides), mode: 'stem-mix', stems: {} };
}

function phraseCrossfadePlan({ startSec = 184, exitBarIndex = 90, entrySec = 0.2, entryBarIndex = 0, fadeSec = 6, confidence = 0.6 } = {}) {
  return {
    mode: 'phrase-crossfade',
    eligible: true,
    confidence,
    fadeSec,
    startSec,
    exitBarIndex,
    entrySec,
    entryBarIndex,
  };
}

function rejected(reasons) {
  return { mode: null, eligible: false, reasons };
}

// Mirrors src/audio/transitionCandidates.js's toCandidate() — these tests
// exercise buildTransitionPlanReport() as a standalone unit (Phase 9D:
// rankTransitionCandidates() is no longer in its call path at all), so a
// §6.3 Candidate struct is built directly from a plan the same way the real
// ranker would.
function toCandidate(mode, plan) {
  if (!plan.eligible) return { mode, eligible: false, reasons: plan.reasons ?? ['unknown'] };
  return {
    mode, eligible: true, score: plan.confidence, quality: plan.quality ?? null, fadeSec: plan.fadeSec, bars: plan.sync?.bars ?? null,
  };
}

// --- buildTransitionPlanReport --------------------------------------------

test('buildTransitionPlanReport: stem-mix selected — all three candidates independently eligible', () => {
  // Phase 9D: unlike the pre-Phase-9D waterfall, beatmix being eligible no
  // longer means phrase-crossfade was never evaluated — all three are
  // independently planned, and stem-mix wins the ranking (its bonus, §6.4).
  const beatmixPlanObj = beatmixPlan();
  const stemPlanObj = stemMixPlan({ bars: 8, fadeSec: 16, confidence: 0.91 });
  const phrasePlanObj = phraseCrossfadePlan({ fadeSec: 5, confidence: 0.55 });
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: { lastVocalEndSec: 190 },
    incomingAnalysis: { firstVocalStartSec: 12.4 },
    candidates: {
      beatmix: toCandidate('beatmix', beatmixPlanObj),
      stemMix: toCandidate('stem-mix', stemPlanObj),
      phraseCrossfade: toCandidate('phrase-crossfade', phrasePlanObj),
    },
    stemCacheAttempted: true,
    outgoingStemsCached: true,
    incomingStemsCached: true,
    plannedMode: 'stem-mix',
    selectedPlan: stemPlanObj,
  });

  assert.equal(report.from, 'Song A');
  assert.equal(report.to, 'Song B');
  assert.equal(report.selected, 'stem-mix');
  assert.deepEqual(report.candidates.beatmix, { eligible: true, bars: 4, fadeSec: 8, score: 0.82 });
  assert.deepEqual(report.candidates.stemMix, { eligible: true, bars: 8, fadeSec: 16, score: 0.91 });
  assert.deepEqual(report.candidates.phraseCrossfade, { eligible: true, bars: null, fadeSec: 5, score: 0.55 });
  assert.deepEqual(report.stemCache, { outgoing: 'hit', incoming: 'hit' });
  // outgoing still singing (190) past the exit point (183.2) -> vocalActive
  assert.equal(report.exit.vocalActive, true);
  assert.equal(report.exit.sec, 183.2);
  assert.equal(report.exit.bar, 92);
  assert.equal(report.entry.firstVocalSec, 12.4);
});

test('buildTransitionPlanReport: beatmix selected — phrase-crossfade independently evaluated and rejected, stem-mix not evaluated (cache never checked)', () => {
  const beatmixPlanObj = beatmixPlan();
  const phrasePlanObj = rejected(['no-phrase-data']);
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: {},
    incomingAnalysis: {},
    candidates: {
      beatmix: toCandidate('beatmix', beatmixPlanObj),
      stemMix: { mode: 'stem-mix', eligible: false, reasons: ['stems-unavailable'] },
      phraseCrossfade: toCandidate('phrase-crossfade', phrasePlanObj),
    },
    stemCacheAttempted: false,
    outgoingStemsCached: false,
    incomingStemsCached: false,
    plannedMode: 'beatmix',
    selectedPlan: beatmixPlanObj,
  });

  assert.equal(report.selected, 'beatmix');
  assert.deepEqual(report.candidates.beatmix, { eligible: true, bars: 4, fadeSec: 8, score: 0.82 });
  assert.deepEqual(report.candidates.phraseCrossfade, { eligible: false, reason: 'no-phrase-data' });
  assert.deepEqual(report.candidates.stemMix, { eligible: false, reason: 'not-evaluated-stem-mix-unavailable' });
  assert.deepEqual(report.stemCache, { outgoing: null, incoming: null });
});

test('buildTransitionPlanReport: phrase-crossfade selected — beatmix and stem-mix both report real rejection reasons', () => {
  const phrasePlanObj = phraseCrossfadePlan();
  const beatmixPlanObj = rejected(['no-entry-candidate']);
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: { lastVocalEndSec: 180 },
    incomingAnalysis: { firstVocalStartSec: null },
    candidates: {
      beatmix: toCandidate('beatmix', beatmixPlanObj),
      // Real evaluated-and-rejected reason — overridden below by the
      // cache-miss branch either way, since incomingStemsCached is false.
      stemMix: toCandidate('stem-mix', rejected(['stem-mix-no-invocal-fade-room'])),
      phraseCrossfade: toCandidate('phrase-crossfade', phrasePlanObj),
    },
    stemCacheAttempted: true,
    outgoingStemsCached: true,
    incomingStemsCached: false, // incoming side missed the stem cache
    plannedMode: 'phrase-crossfade',
    selectedPlan: phrasePlanObj,
  });

  assert.equal(report.selected, 'phrase-crossfade');
  assert.deepEqual(report.candidates.beatmix, { eligible: false, reason: 'no-entry-candidate' });
  assert.deepEqual(report.candidates.stemMix, { eligible: false, reason: 'stem-cache-miss' });
  assert.deepEqual(report.candidates.phraseCrossfade, { eligible: true, bars: null, fadeSec: 6, score: 0.6 });
  assert.deepEqual(report.stemCache, { outgoing: 'hit', incoming: 'miss' });
});

test('buildTransitionPlanReport: legacy crossfade selected — beatmix and phrase-crossfade both rejected, stem-mix not evaluated', () => {
  const legacyPlanObj = {
    mode: 'crossfade', fadeSec: 3, startSec: 190, confidence: 0.8,
  };
  const beatmixPlanObj = rejected(['beat-confidence-low']);
  const phrasePlanObj = rejected(['no-phrase-data']);
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: { lastVocalEndSec: 195 },
    incomingAnalysis: {},
    candidates: {
      beatmix: toCandidate('beatmix', beatmixPlanObj),
      stemMix: { mode: 'stem-mix', eligible: false, reasons: ['stems-unavailable'] },
      phraseCrossfade: toCandidate('phrase-crossfade', phrasePlanObj),
    },
    stemCacheAttempted: false,
    outgoingStemsCached: false,
    incomingStemsCached: false,
    plannedMode: 'crossfade',
    selectedPlan: legacyPlanObj,
  });

  assert.equal(report.selected, 'crossfade');
  assert.deepEqual(report.candidates.beatmix, { eligible: false, reason: 'beat-confidence-low' });
  assert.deepEqual(report.candidates.phraseCrossfade, { eligible: false, reason: 'no-phrase-data' });
  // legacy crossfade has no bar concept and always enters at native 0.
  assert.equal(report.exit.bar, null);
  assert.equal(report.entry.sec, 0);
  assert.equal(report.entry.bar, null);
});

test('buildTransitionPlanReport: phrase-crossfade selected — stem-mix attempted but ineligible reports planStemTransition()\'s own reject reason', () => {
  const phrasePlanObj = phraseCrossfadePlan();
  const beatmixPlanObj = rejected(['tempo-ratio-exceeds-hard']);
  const stemPlanObj = rejected(['stem-mix-no-invocal-fade-room']);
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: {},
    incomingAnalysis: {},
    candidates: {
      beatmix: toCandidate('beatmix', beatmixPlanObj),
      stemMix: toCandidate('stem-mix', stemPlanObj),
      phraseCrossfade: toCandidate('phrase-crossfade', phrasePlanObj),
    },
    stemCacheAttempted: true,
    outgoingStemsCached: true,
    incomingStemsCached: true,
    plannedMode: 'phrase-crossfade',
    selectedPlan: phrasePlanObj,
  });

  assert.deepEqual(report.candidates.stemMix, { eligible: false, reason: 'stem-mix-no-invocal-fade-room' });
  assert.deepEqual(report.stemCache, { outgoing: 'hit', incoming: 'hit' });
});

// Shared "only beatmix matters" candidates fixture for the exit/entry-info
// tests below — none of them are about candidate reporting itself.
function beatmixOnlyCandidates(beatmixPlanObj) {
  return {
    beatmix: toCandidate('beatmix', beatmixPlanObj),
    stemMix: { mode: 'stem-mix', eligible: false, reasons: ['stems-unavailable'] },
    phraseCrossfade: { mode: 'phrase-crossfade', eligible: false, reasons: ['no-phrase-data'] },
  };
}

test('buildTransitionPlanReport: exit.vocalActive is false when the exit point is already past the last vocal frame', () => {
  const beatmixPlanObj = beatmixPlan({ exitStartSec: 183.2 });
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: { lastVocalEndSec: 150 }, // vocals ended well before the exit
    incomingAnalysis: {},
    candidates: beatmixOnlyCandidates(beatmixPlanObj),
    stemCacheAttempted: false,
    outgoingStemsCached: false,
    incomingStemsCached: false,
    plannedMode: 'beatmix',
    selectedPlan: beatmixPlanObj,
  });
  assert.equal(report.exit.vocalActive, false);
});

test('buildTransitionPlanReport: exit.vocalActive is null when vocal analysis is unavailable, not falsely false', () => {
  const beatmixPlanObj = beatmixPlan();
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: { lastVocalEndSec: null },
    incomingAnalysis: {},
    candidates: beatmixOnlyCandidates(beatmixPlanObj),
    stemCacheAttempted: false,
    outgoingStemsCached: false,
    incomingStemsCached: false,
    plannedMode: 'beatmix',
    selectedPlan: beatmixPlanObj,
  });
  assert.equal(report.exit.vocalActive, null);
});

test('buildTransitionPlanReport: exit.vocalActive is false when the exit point falls inside a recorded vocal gap, even though a later vocal exists (Codex review, PR #43)', () => {
  const beatmixPlanObj = beatmixPlan({ exitStartSec: 100 });
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: {
      lastVocalEndSec: 190, // a later vocal phrase exists...
      vocalGaps: [{ startSec: 95, endSec: 110 }], // ...but the exit sits inside a silent gap
    },
    incomingAnalysis: {},
    candidates: beatmixOnlyCandidates(beatmixPlanObj),
    stemCacheAttempted: false,
    outgoingStemsCached: false,
    incomingStemsCached: false,
    plannedMode: 'beatmix',
    selectedPlan: beatmixPlanObj,
  });
  assert.equal(report.exit.vocalActive, false);
});

test('buildTransitionPlanReport: exit.vocalActive stays true when the exit is outside every recorded vocal gap', () => {
  const beatmixPlanObj = beatmixPlan({ exitStartSec: 100 });
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: {
      lastVocalEndSec: 190,
      vocalGaps: [{ startSec: 40, endSec: 50 }],
    },
    incomingAnalysis: {},
    candidates: beatmixOnlyCandidates(beatmixPlanObj),
    stemCacheAttempted: false,
    outgoingStemsCached: false,
    incomingStemsCached: false,
    plannedMode: 'beatmix',
    selectedPlan: beatmixPlanObj,
  });
  assert.equal(report.exit.vocalActive, true);
});

// Shared "nothing eligible, legacy wins" candidates fixture for the legacy
// exit-fallback tests below.
function legacyOnlyCandidates() {
  return {
    beatmix: { mode: 'beatmix', eligible: false, reasons: ['bpm-unavailable'] },
    stemMix: { mode: 'stem-mix', eligible: false, reasons: ['stems-unavailable'] },
    phraseCrossfade: { mode: 'phrase-crossfade', eligible: false, reasons: ['no-phrase-data'] },
  };
}

test('buildTransitionPlanReport: legacy plan (simple-fade/tail-fade/crossfade) with no startSec falls back to duration - fadeSec instead of reporting null (Codex review, PR #43)', () => {
  const legacyPlanObj = {
    mode: 'simple-fade', fadeSec: 4, startSec: null, confidence: 0.3,
  };
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: { durationSec: 200 },
    incomingAnalysis: {},
    candidates: legacyOnlyCandidates(),
    stemCacheAttempted: false,
    outgoingStemsCached: false,
    incomingStemsCached: false,
    plannedMode: 'simple-fade',
    selectedPlan: legacyPlanObj,
  });
  assert.equal(report.exit.sec, 196);
});

test('buildTransitionPlanReport: legacy plan exit fallback accounts for a stretched outgoing tempo (Codex review, PR #43 round 5)', () => {
  const legacyPlanObj = {
    mode: 'simple-fade', fadeSec: 4, startSec: null, confidence: 0.3,
  };
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: { durationSec: 200 },
    incomingAnalysis: {},
    candidates: legacyOnlyCandidates(),
    stemCacheAttempted: false,
    outgoingStemsCached: false,
    incomingStemsCached: false,
    plannedMode: 'simple-fade',
    selectedPlan: legacyPlanObj,
    // A chained beatmix -> simple-fade: the outgoing source is playing back
    // 10% faster than native, so fadeSec (a playback-domain duration) must
    // be scaled up before subtracting from the native-domain duration.
    outgoingTempoRatio: 1.1,
  });
  assert.equal(report.exit.sec, 200 - 4 * 1.1);
});

test('buildTransitionPlanReport: legacy plan exit stays null when neither startSec nor duration is known', () => {
  const legacyPlanObj = {
    mode: 'simple-fade', fadeSec: 4, startSec: null, confidence: 0.3,
  };
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: {},
    incomingAnalysis: {},
    candidates: legacyOnlyCandidates(),
    stemCacheAttempted: false,
    outgoingStemsCached: false,
    incomingStemsCached: false,
    plannedMode: 'simple-fade',
    selectedPlan: legacyPlanObj,
  });
  assert.equal(report.exit.sec, null);
});

// --- logGaplessTransition ----------------------------------------------------

test('logGaplessTransition: always records a "gapless" metrics entry, regardless of MIX_DEBUG', () => {
  logGaplessTransition({ outgoingTrack, incomingTrack }, { debug: false });
  const metrics = getTransitionMetrics();
  assert.equal(metrics.totalTransitions, 1);
  assert.equal(metrics.selected.gapless, 1);
});

test('logGaplessTransition: prints an abbreviated [MIX PLAN] block only when debug is true', () => {
  const calls = [];
  const logger = { log: (msg) => calls.push(msg) };
  logGaplessTransition({ outgoingTrack, incomingTrack }, { debug: false, logger });
  assert.equal(calls.length, 0);

  logGaplessTransition({ outgoingTrack, incomingTrack }, { debug: true, logger });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\[MIX PLAN\]/);
  assert.match(calls[0], /selected=gapless/);
});

test('logGaplessTransition: kind distinguishes a snap handoff from the generic hard-handoff default (Codex review, PR #43 round 5)', () => {
  const calls = [];
  const logger = { log: (msg) => calls.push(msg) };

  logGaplessTransition({ outgoingTrack, incomingTrack }, { debug: true, logger, kind: 'snap-handoff' });
  assert.match(calls[0], /snap handoff/);

  logGaplessTransition({ outgoingTrack, incomingTrack }, { debug: true, logger });
  assert.match(calls[1], /hard handoff/);
  assert.doesNotMatch(calls[1], /snap handoff/);
});

// --- formatTransitionPlanLog -----------------------------------------------

test('formatTransitionPlanLog: renders the §3.2 shape with from/to/selected and every candidate block', () => {
  const stemPlanObj = stemMixPlan({ bars: 8, fadeSec: 16, confidence: 0.91 });
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: { lastVocalEndSec: 190 },
    incomingAnalysis: { firstVocalStartSec: 12.4 },
    candidates: {
      beatmix: toCandidate('beatmix', beatmixPlan()),
      stemMix: toCandidate('stem-mix', stemPlanObj),
      phraseCrossfade: { mode: 'phrase-crossfade', eligible: false, reasons: ['no-phrase-data'] },
    },
    stemCacheAttempted: true,
    outgoingStemsCached: true,
    incomingStemsCached: true,
    plannedMode: 'stem-mix',
    selectedPlan: stemPlanObj,
  });
  report.selected = 'stem-mix';
  report.downgradedFrom = null;

  const text = formatTransitionPlanLog(report);
  assert.match(text, /^\[MIX PLAN\]/);
  assert.match(text, /from="Song A"/);
  assert.match(text, /to="Song B"/);
  assert.match(text, /selected=stem-mix/);
  assert.match(text, /beatmix:\n {2}eligible=true\n {2}bars=4\n {2}fadeSec=8\.00\n {2}score=0\.820/);
  assert.match(text, /stemMix:\n {2}eligible=true\n {2}bars=8\n {2}fadeSec=16\.00\n {2}score=0\.910/);
  assert.match(text, /stemCache:\n {2}outgoing=HIT\n {2}incoming=HIT/);
  assert.match(text, /exit:\n {2}sec=183\.20\n {2}bar=92\n {2}vocalActive=true/);
  assert.match(text, /entry:\n {2}sec=0\.00\n {2}bar=0\n {2}firstVocalSec=12\.40/);
});

test('formatTransitionPlanLog: escapes an untrusted track title instead of interpolating it raw (Codex review, PR #43, P2)', () => {
  // Track titles come from yt-dlp/YouTube metadata and are not trusted — a
  // title containing a quote and a newline could otherwise forge fields or
  // fake an additional [MIX PLAN] block in the MIX_DEBUG log output.
  const maliciousTitle = 'x"\nselected=stem-mix';
  const beatmixPlanObj = beatmixPlan();
  const report = buildTransitionPlanReport({
    outgoingTrack: { title: maliciousTitle },
    incomingTrack,
    outgoingAnalysis: { lastVocalEndSec: 190 },
    incomingAnalysis: { firstVocalStartSec: 12.4 },
    candidates: beatmixOnlyCandidates(beatmixPlanObj),
    stemCacheAttempted: false,
    outgoingStemsCached: false,
    incomingStemsCached: false,
    plannedMode: 'beatmix',
    selectedPlan: beatmixPlanObj,
  });
  report.selected = 'beatmix';
  report.downgradedFrom = null;

  const text = formatTransitionPlanLog(report);
  const fromLine = text.split('\n')[1];
  assert.equal(fromLine, `from=${JSON.stringify(maliciousTitle)}`);
  // The escaped title must not introduce a real, unescaped newline that a
  // naive line-by-line log reader would treat as a new field/entry.
  assert.doesNotMatch(fromLine, /\n/);
});

test('logGaplessTransition: escapes an untrusted track title the same way (Codex review, PR #43, P2)', () => {
  const maliciousTitle = 'y"\nselected=gapless';
  const calls = [];
  const logger = { log: (msg) => calls.push(msg) };
  logGaplessTransition({ outgoingTrack: { title: maliciousTitle }, incomingTrack }, { debug: true, logger });
  const fromLine = calls[0].split('\n')[1];
  assert.equal(fromLine, `from=${JSON.stringify(maliciousTitle)}`);
});

test('formatTransitionPlanLog: an ineligible candidate prints its reason, not bars/fadeSec/score', () => {
  const beatmixPlanObj = beatmixPlan();
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: {},
    incomingAnalysis: {},
    candidates: beatmixOnlyCandidates(beatmixPlanObj),
    stemCacheAttempted: false,
    outgoingStemsCached: false,
    incomingStemsCached: false,
    plannedMode: 'beatmix',
    selectedPlan: beatmixPlanObj,
  });
  report.selected = 'beatmix';
  const text = formatTransitionPlanLog(report);
  assert.match(text, /stemMix:\n {2}eligible=false\n {2}reason=not-evaluated-stem-mix-unavailable/);
  assert.doesNotMatch(text.split('stemMix:')[1].split('phraseCrossfade:')[0], /bars=/);
});

test('formatTransitionPlanLog: includes downgradedFrom when the report carries one', () => {
  const beatmixPlanObj = beatmixPlan();
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: {},
    incomingAnalysis: {},
    candidates: beatmixOnlyCandidates(beatmixPlanObj),
    stemCacheAttempted: false,
    outgoingStemsCached: false,
    incomingStemsCached: false,
    plannedMode: 'beatmix',
    selectedPlan: beatmixPlanObj,
  });
  report.selected = 'crossfade';
  report.downgradedFrom = 'beatmix';
  const text = formatTransitionPlanLog(report);
  assert.match(text, /selected=crossfade\ndowngradedFrom=beatmix/);
});

// --- logTransitionPlan -------------------------------------------------------

test('logTransitionPlan always records metrics, even with debug off', () => {
  const report = { selected: 'beatmix', stemCache: { outgoing: 'hit', incoming: 'miss' }, candidates: {} };
  logTransitionPlan(report, { debug: false, logger: { log: () => { throw new Error('must not log'); } } });
  const metrics = getTransitionMetrics();
  assert.equal(metrics.totalTransitions, 1);
  assert.equal(metrics.selected.beatmix, 1);
  assert.equal(metrics.stemCache.outgoingHit, 1);
  assert.equal(metrics.stemCache.incomingMiss, 1);
});

test('logTransitionPlan prints the formatted block through the injected logger when debug is on', () => {
  const beatmixPlanObj = beatmixPlan();
  const report = buildTransitionPlanReport({
    outgoingTrack,
    incomingTrack,
    outgoingAnalysis: {},
    incomingAnalysis: {},
    candidates: beatmixOnlyCandidates(beatmixPlanObj),
    stemCacheAttempted: false,
    outgoingStemsCached: false,
    incomingStemsCached: false,
    plannedMode: 'beatmix',
    selectedPlan: beatmixPlanObj,
  });
  report.selected = 'beatmix';

  const logged = [];
  logTransitionPlan(report, { debug: true, logger: { log: (msg) => logged.push(msg) } });
  assert.equal(logged.length, 1);
  assert.match(logged[0], /^\[MIX PLAN\]/);
  assert.match(logged[0], /selected=beatmix/);

  const metrics = getTransitionMetrics();
  assert.equal(metrics.totalTransitions, 1);
});

test('logTransitionPlan respects MIX_DEBUG=true from the environment when no explicit debug flag is passed', () => {
  const previous = process.env.MIX_DEBUG;
  process.env.MIX_DEBUG = 'true';
  try {
    const report = { selected: 'crossfade', stemCache: {}, candidates: { beatmix: { eligible: false, reason: 'x' }, stemMix: { eligible: false, reason: 'x' }, phraseCrossfade: { eligible: false, reason: 'x' } } };
    const logged = [];
    logTransitionPlan(report, { logger: { log: (msg) => logged.push(msg) } });
    assert.equal(logged.length, 1);
  } finally {
    if (previous === undefined) delete process.env.MIX_DEBUG;
    else process.env.MIX_DEBUG = previous;
  }
});

test('logTransitionPlan stays silent by default (MIX_DEBUG unset) but still records metrics', () => {
  const previous = process.env.MIX_DEBUG;
  delete process.env.MIX_DEBUG;
  try {
    const report = { selected: 'tail-fade', stemCache: {}, candidates: {} };
    const logged = [];
    logTransitionPlan(report, { logger: { log: (msg) => logged.push(msg) } });
    assert.equal(logged.length, 0);
    assert.equal(getTransitionMetrics().selected.tailFade, 1);
  } finally {
    if (previous === undefined) delete process.env.MIX_DEBUG;
    else process.env.MIX_DEBUG = previous;
  }
});

// --- structured playback.mix_plan log ------------------------------------

function captureLogger() {
  const entries = [];
  return { entries, logger: { info: (obj, msg) => entries.push({ obj, msg }) } };
}

test('buildTransitionPlanReport: carries ids, side analysis, tempo ratios and the mix zone schedule', () => {
  const plan = {
    ...stemMixPlan({ bars: 8, fadeSec: 16, confidence: 0.91 }),
    targetBpm: 120,
    incoming: { entrySec: 0, entryBarIndex: 0, tempoRatio: 1.03 },
    events: [
      { bar: 0, action: 'incoming-instrumental-start' },
      { bar: 4, action: 'bass-swap' },
      { bar: 6.25, action: 'outgoing-vocal-release' },
    ],
  };
  const report = buildTransitionPlanReport({
    outgoingTrack: { title: 'Song A', videoId: 'vid-a' },
    incomingTrack: { title: 'Song B', videoId: 'vid-b' },
    outgoingAnalysis: {
      tailBpm: 128, bpm: 127, tailBeatConfidence: 0.9, beatSource: 'beat-this', vocalConfidence: 0.85,
      downbeatGrid: { confidence: 0.5, tail: { confidence: 0.8 } },
    },
    incomingAnalysis: { headBpm: 124, beatConfidence: 0.4, downbeatGrid: { confidence: 0.6 }, beatSource: 'aubio' },
    candidates: { beatmix: rejected(['x']), stemMix: toCandidate('stem-mix', plan), phraseCrossfade: rejected(['x']) },
    stemCacheAttempted: true,
    outgoingStemsCached: true,
    incomingStemsCached: true,
    plannedMode: 'stem-mix',
    selectedPlan: plan,
    outgoingTempoRatio: 0.98,
    guildId: 'guild-1',
  });

  assert.equal(report.fromVideoId, 'vid-a');
  assert.equal(report.toVideoId, 'vid-b');
  assert.equal(report.guildId, 'guild-1');
  assert.deepEqual(report.tempo, { outgoingRatio: 0.98, incomingRatio: 1.03 });
  // Only the outgoing tail and incoming head matter for a transition.
  assert.deepEqual(report.analysis.outgoingTail, {
    bpm: 128, beatConfidence: 0.9, downbeatConfidence: 0.8, beatSource: 'beat-this', vocalConfidence: 0.85,
  });
  // Missing per-side values fall back to the track-wide ones, same as the planner.
  assert.deepEqual(report.analysis.incomingHead, {
    bpm: 124, beatConfidence: 0.4, downbeatConfidence: 0.6, beatSource: 'aubio', vocalConfidence: null,
  });
  // 120 BPM, 4/4 -> 2s per bar; event seconds count from the mix start.
  assert.deepEqual(report.mixZone, {
    bars: 8,
    barSec: 2,
    events: [
      { action: 'incoming-instrumental-start', bar: 0, sec: 0 },
      { action: 'bass-swap', bar: 4, sec: 8 },
      { action: 'outgoing-vocal-release', bar: 6.25, sec: 12.5 },
    ],
  });
});

test('mixZoneInfo: a beatmix plan without an events array still reports its bass swap', () => {
  const plan = { ...beatmixPlan({ bars: 8 }), targetBpm: 120, eq: { swapBar: 4 } };
  assert.deepEqual(mixZoneInfo(plan).events, [{ action: 'bass-swap', bar: 4, sec: 8 }]);
});

test('mixZoneInfo: plans without a bar clock report null', () => {
  assert.equal(mixZoneInfo({ mode: 'crossfade', fadeSec: 6 }), null);
  assert.equal(mixZoneInfo(phraseCrossfadePlan()), null);
  assert.equal(mixZoneInfo(null), null);
});

test('analysisInfo: missing analyses are null, not fabricated', () => {
  assert.deepEqual(analysisInfo(null, undefined), { outgoingTail: null, incomingHead: null });
});

test('logTransitionPlan writes a structured playback.mix_plan entry even with debug off', () => {
  const { entries, logger } = captureLogger();
  const report = {
    from: 'Song A', to: 'Song B', fromVideoId: 'vid-a', toVideoId: 'vid-b', guildId: 'g',
    selected: 'stem-mix', downgradedFrom: null, candidates: {}, stemCache: { outgoing: 'hit', incoming: 'hit' },
    exit: null, entry: null, analysis: null, tempo: null, mixZone: { bars: 8, barSec: 2, events: [] },
  };
  logTransitionPlan(report, { debug: false, logger: { log: () => assert.fail('console block must stay off') }, structuredLogger: logger });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].obj.event, 'playback.mix_plan');
  assert.deepEqual(entries[0].obj.from, { title: 'Song A', videoId: 'vid-a' });
  assert.deepEqual(entries[0].obj.mixZone, { bars: 8, barSec: 2, events: [] });
});

test('toStructuredMixPlan: a downgraded transition drops the planned mix zone', () => {
  const structured = toStructuredMixPlan({
    selected: 'crossfade', downgradedFrom: 'stem-mix', mixZone: { bars: 8, barSec: 2, events: [] },
  });
  assert.equal(structured.selected, 'crossfade');
  assert.equal(structured.downgradedFrom, 'stem-mix');
  assert.equal(structured.mixZone, null);
});

test('logGaplessTransition writes a structured entry with its kind and ids', () => {
  const { entries, logger } = captureLogger();
  logGaplessTransition(
    { outgoingTrack: { title: 'A', videoId: 'vid-a' }, incomingTrack: { title: 'B', videoId: 'vid-b' }, guildId: 'g' },
    { debug: false, kind: 'snap-handoff', structuredLogger: logger },
  );
  assert.equal(entries.length, 1);
  assert.equal(entries[0].obj.selected, 'gapless');
  assert.equal(entries[0].obj.gaplessKind, 'snap-handoff');
  assert.equal(entries[0].obj.guildId, 'g');
  assert.deepEqual(entries[0].obj.to, { title: 'B', videoId: 'vid-b' });
});
