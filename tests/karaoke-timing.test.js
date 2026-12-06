const test = require('node:test');
const assert = require('node:assert/strict');
const {
  tokenizeLines,
  computeWordWeight,
  interpolateBeatTime,
  buildWordSchedule,
  getWordState,
  findActiveCues,
} = require('../src/lib/karaoke-timing.js');

test('tokenizeLines preserves whole Arabic words and explicit line breaks', () => {
  const lines = tokenizeLines('دون معرفة الآلام\nالتي تجلبها الحرب،', 'ar');
  assert.deepEqual(lines, [
    ['دون', 'معرفة', 'الآلام'],
    ['التي', 'تجلبها', 'الحرب،'],
  ]);
});

test('computeWordWeight ignores Arabic diacritics (tashkeel) so vocalization never distorts timing', () => {
  const plain = computeWordWeight('الحرب');
  const vocalized = computeWordWeight('الْحَرْبُ');
  assert.equal(plain, vocalized);
});

test('buildWordSchedule maps Arabic words onto non-linear vocal beats curve', () => {
  // Singer pauses/drags first 50% of line over 2000ms, then raps second 50% in 500ms!
  const cue = {
    id: 0,
    startMs: 10000,
    endMs: 12500,
    beats: [
      { timeMs: 10000, progress: 0 },
      { timeMs: 12000, progress: 0.5 },
      { timeMs: 12500, progress: 1.0 },
    ],
  };

  const sched = buildWordSchedule(cue, 'كلمة أولى كلمة أخيرة', 'ar');
  assert.equal(sched.totalWords, 4);
  const words = sched.lines[0];
  assert.equal(words.length, 4);

  // First half duration should be much slower than second half duration
  const firstHalfDur = words[1].endMs - words[0].startMs;
  const secondHalfDur = words[3].endMs - words[2].startMs;
  assert.ok(firstHalfDur > secondHalfDur * 2, `Expected first half (${firstHalfDur}ms) > 2x second half (${secondHalfDur}ms)`);

  // Monotonic word times
  for (let i = 1; i < words.length; i++) {
    assert.ok(words[i].startMs >= words[i - 1].startMs);
    assert.ok(words[i].endMs >= words[i].startMs);
  }
});

test('getWordState accurately classifies upcoming, active, and lit states', () => {
  const word = { text: 'ثورفين', startMs: 1000, endMs: 1500 };
  assert.equal(getWordState(word, 999).state, 'upcoming');
  assert.equal(getWordState(word, 1000).state, 'active');
  assert.equal(getWordState(word, 1250).state, 'active');
  assert.equal(getWordState(word, 1250).progress, 0.5);
  assert.equal(getWordState(word, 1500).state, 'lit');
  assert.equal(getWordState(word, 2000).state, 'lit');
});

test('findActiveCues binary search returns exact active cues including simultaneous dual lines', () => {
  const cues = [
    { id: 0, startMs: 1000, endMs: 3000 },
    { id: 1, startMs: 4000, endMs: 7000 },
    { id: 2, startMs: 5000, endMs: 8000 }, // overlapping dual vocal
    { id: 3, startMs: 9000, endMs: 11000 },
  ];

  assert.deepEqual(findActiveCues(cues, 500), []);
  assert.deepEqual(findActiveCues(cues, 1500).map((c) => c.id), [0]);
  assert.deepEqual(findActiveCues(cues, 3500), []);
  assert.deepEqual(findActiveCues(cues, 5500).map((c) => c.id), [1, 2]);
  assert.deepEqual(findActiveCues(cues, 9500).map((c) => c.id), [3]);
});

test('interpolateBeatTime handles boundary clamping cleanly', () => {
  const beats = [
    { timeMs: 1000, progress: 0 },
    { timeMs: 3000, progress: 1 },
  ];
  assert.equal(interpolateBeatTime(beats, -0.5), 1000);
  assert.equal(interpolateBeatTime(beats, 0.25), 1500);
  assert.equal(interpolateBeatTime(beats, 1.5), 3000);
});

test('buildWordSchedule respects vocalStartMs (unlit during preview) and caps sluggish long-hold non-beat cues', () => {
  const cue = {
    id: 0,
    startMs: 10000,
    endMs: 18500, // 8.5s total display time for just 2 short words!
    vocalStartMs: 11200,
    vocalEndMs: 18000,
    beats: null,
  };
  const sched = buildWordSchedule(cue, 'ملطخة بالخطايا', 'ar');
  const words = sched.lines[0];
  assert.equal(words.length, 2);
  // Before vocalStartMs (11200), first word must stay unlit (`upcoming`)!
  assert.equal(getWordState(words[0], 10500).state, 'upcoming');
  assert.equal(words[0].startMs, 11200);
  // Should finish lighting naturally (~2.2s), NOT crawl for 7+ seconds!
  assert.ok(words[1].endMs - words[0].startMs <= 2600);
});

