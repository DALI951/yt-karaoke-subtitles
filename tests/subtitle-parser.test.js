const test = require('node:test');
const assert = require('node:assert/strict');
const { parseJson3, parseXml, parseTimedText } = require('../src/lib/subtitle-parser.js');

test('parseJson3 collapses 4-layer YTT shadow stacks, transparent spacers, and 7 karaoke steps into 1 clean cue with beats & palette', () => {
  // Modeled directly on Daarui - Não Tenho Inimigos (Thorfinn) [6COk1VYyIlY]
  const pens = [
    { fo: 0, fc: 0xa0aab4 }, // pen 0: transparent spacer
    { fo: 254, fc: 0xf9c47d, ec: 0x3a2000 }, // pen 1: lit warm gold
    { fo: 254, fc: 0xfefefe, ec: 0x3a2000 }, // pen 2: unlit near-white
    { fo: 254, fc: 0xf9c47d, ec: 0x6e3e00 }, // pen 3: shadow stack variant lit
    { fo: 254, fc: 0xfefefe, ec: 0x6e3e00 }, // pen 4: shadow stack variant unlit
  ];

  const steps = [
    { t: 30800, d: 400, lit: 'Without', unlit: ' knowing the pains that war brings' },
    { t: 31200, d: 450, lit: 'Without knowing', unlit: ' the pains that war brings' },
    { t: 31650, d: 350, lit: 'Without knowing the', unlit: ' pains that war brings' },
    { t: 32000, d: 450, lit: 'Without knowing the pains', unlit: ' that war brings' },
    { t: 32450, d: 450, lit: 'Without knowing the pains that', unlit: ' war brings' },
    { t: 32900, d: 400, lit: 'Without knowing the pains that war', unlit: ' brings' },
    { t: 33300, d: 600, lit: 'Without knowing the pains that war brings', unlit: '' },
  ];

  // Emit 4 stacked shadow windows per step (28 raw events total!)
  const events = [];
  for (const s of steps) {
    for (let layer = 0; layer < 4; layer++) {
      const litPen = layer === 0 ? 1 : 3;
      const unlitPen = layer === 0 ? 2 : 4;
      const segs = [
        { utf8: ' ', pPenId: 0 }, // invisible spacer
        { utf8: s.lit, pPenId: litPen },
      ];
      if (s.unlit) {
        segs.push({ utf8: s.unlit, pPenId: unlitPen });
      }
      segs.push({ utf8: ' ', pPenId: 0 });
      events.push({
        tStartMs: s.t + (layer === 3 ? 5 : 0), // tiny 5ms jitter
        dDurationMs: s.d,
        wWinId: layer + 1,
        segs,
      });
    }
  }

  const parsed = parseJson3({ pens, events });
  assert.equal(parsed.cues.length, 1);
  assert.equal(parsed.hasKaraokeBeats, true);
  assert.deepEqual(parsed.palette, {
    litColor: '#f9c47d',
    unlitColor: '#fefefe',
    shadowColor: '#3a2000',
  });

  const cue = parsed.cues[0];
  assert.equal(cue.text, 'Without knowing the pains that war brings');
  assert.equal(cue.startMs, 30800);
  assert.equal(cue.endMs, 33905);
  assert.ok(Array.isArray(cue.beats));
  assert.ok(cue.beats.length >= 6);
  assert.equal(cue.beats[0].progress, 0);
  assert.equal(cue.beats[cue.beats.length - 1].progress, 1);

  // Beats must be strictly monotonic in both time and progress
  for (let i = 1; i < cue.beats.length; i++) {
    assert.ok(cue.beats[i].timeMs > cue.beats[i - 1].timeMs);
    assert.ok(cue.beats[i].progress > cue.beats[i - 1].progress);
  }
});

test('parseJson3 splits back-to-back repeated chorus lines when highlight resets', () => {
  const pens = [
    { fo: 255, fc: 0xf9c47d }, // lit
    { fo: 255, fc: 0xfefefe }, // unlit
  ];

  const events = [
    // First singing of "I have no enemies"
    { tStartMs: 10000, dDurationMs: 500, segs: [{ utf8: 'I have', pPenId: 0 }, { utf8: ' no enemies', pPenId: 1 }] },
    { tStartMs: 10500, dDurationMs: 500, segs: [{ utf8: 'I have no', pPenId: 0 }, { utf8: ' enemies', pPenId: 1 }] },
    { tStartMs: 11000, dDurationMs: 500, segs: [{ utf8: 'I have no enemies', pPenId: 0 }] },
    // Immediate second singing of "I have no enemies" (only 100ms later, highlight resets!)
    { tStartMs: 11600, dDurationMs: 500, segs: [{ utf8: 'I have', pPenId: 0 }, { utf8: ' no enemies', pPenId: 1 }] },
    { tStartMs: 12100, dDurationMs: 500, segs: [{ utf8: 'I have no enemies', pPenId: 0 }] },
  ];

  const parsed = parseJson3({ pens, events });
  assert.equal(parsed.cues.length, 2);
  assert.equal(parsed.cues[0].startMs, 10000);
  assert.equal(parsed.cues[0].endMs, 11500);
  assert.equal(parsed.cues[1].startMs, 11600);
  assert.equal(parsed.cues[1].endMs, 12600);
});

test('parseJson3 handles spotlight (3-run) karaoke steps cleanly', () => {
  const pens = [
    { fo: 255, fc: 0xffffff }, // unlit
    { fo: 255, fc: 0x5ce1e6 }, // spotlight cyan
  ];
  const events = [
    { tStartMs: 1000, dDurationMs: 400, segs: [{ utf8: 'One', pPenId: 1 }, { utf8: ' two three', pPenId: 0 }] },
    { tStartMs: 1400, dDurationMs: 400, segs: [{ utf8: 'One ', pPenId: 0 }, { utf8: 'two', pPenId: 1 }, { utf8: ' three', pPenId: 0 }] },
    { tStartMs: 1800, dDurationMs: 400, segs: [{ utf8: 'One two ', pPenId: 0 }, { utf8: 'three', pPenId: 1 }] },
  ];
  const parsed = parseJson3({ pens, events });
  assert.equal(parsed.cues.length, 1);
  assert.equal(parsed.cues[0].text, 'One two three');
  assert.equal(parsed.cues[0].startMs, 1000);
  assert.equal(parsed.cues[0].endMs, 2200);
});

test('parseJson3 extracts inline tOffsetMs karaoke beats', () => {
  const parsed = parseJson3({
    events: [
      {
        tStartMs: 5000,
        dDurationMs: 2000,
        segs: [
          { utf8: 'Son', tOffsetMs: 0 },
          { utf8: ' of', tOffsetMs: 400 },
          { utf8: ' Thors,', tOffsetMs: 800 },
          { utf8: ' Thorfinn', tOffsetMs: 1400 },
        ],
      },
    ],
  });
  assert.equal(parsed.cues.length, 1);
  assert.equal(parsed.hasKaraokeBeats, true);
  assert.equal(parsed.cues[0].text, 'Son of Thors, Thorfinn');
  assert.ok(parsed.cues[0].beats.length >= 4);
});

test('parseXml handles both SRV3 <p>/<s> and legacy <text> formats', () => {
  const srv3 = `<timedtext><body><p t="2000" d="1800"><s t="0">Hello </s><s t="900">world &amp; friends</s></p></body></timedtext>`;
  const p1 = parseTimedText(srv3);
  assert.equal(p1.cues.length, 1);
  assert.equal(p1.cues[0].text, 'Hello world & friends');
  assert.equal(p1.hasKaraokeBeats, true);

  const legacy = `<transcript><text start="1.5" dur="2.2">It&#39;s a test</text></transcript>`;
  const p2 = parseXml(legacy);
  assert.equal(p2.cues.length, 1);
  assert.equal(p2.cues[0].text, "It's a test");
  assert.equal(p2.cues[0].startMs, 1500);
  assert.equal(p2.cues[0].endMs, 3700);
});

test('parseJson3 does not hijack karaoke palette on static multi-speaker colored subtitles', () => {
  const pens = [
    { fo: 255, fc: 0xffff00 }, // Speaker A yellow
    { fo: 255, fc: 0x00ffff }, // Speaker B cyan
  ];
  const events = [
    {
      tStartMs: 1000,
      dDurationMs: 2500,
      segs: [
        { utf8: 'Alice: Hello\n', pPenId: 0 },
        { utf8: 'Bob: Hi there', pPenId: 1 },
      ],
    },
  ];
  const parsed = parseJson3({ pens, events });
  assert.equal(parsed.cues.length, 1);
  assert.equal(parsed.hasKaraokeBeats, false);
  assert.equal(parsed.palette, null);
});

test('parseJson3 handles auto-generated (ASR) rolling-window json3 by clamping overlapping endMs and keeping word beats', () => {
  const asrJson = {
    events: [
      {
        tStartMs: 10000,
        dDurationMs: 5500, // extends 3.2s past next spoken line!
        wWinId: 1,
        segs: [
          { utf8: 'hello' },
          { utf8: ' everyone', tOffsetMs: 400 },
          { utf8: ' welcome', tOffsetMs: 900 },
          { utf8: ' back', tOffsetMs: 1400 },
        ],
      },
      { tStartMs: 12290, dDurationMs: 10, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
      {
        tStartMs: 12300,
        dDurationMs: 5000,
        wWinId: 1,
        segs: [
          { utf8: 'to' },
          { utf8: ' another', tOffsetMs: 300 },
          { utf8: ' video', tOffsetMs: 800 },
        ],
      },
      { tStartMs: 14800, dDurationMs: 10, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    ],
  };

  const parsed = parseJson3(asrJson, { isAsr: true });
  assert.equal(parsed.cues.length, 2);
  assert.equal(parsed.hasKaraokeBeats, true);
  assert.equal(parsed.palette, null);
  // Cue 0 clamped cleanly to Cue 1's startMs (12300) instead of bleeding to 15500!
  assert.equal(parsed.cues[0].startMs, 10000);
  assert.equal(parsed.cues[0].endMs, 12300);
  assert.equal(parsed.cues[0].text, 'hello everyone welcome back');
  assert.ok(parsed.cues[0].beats.length >= 4);
  assert.equal(parsed.cues[1].startMs, 12300);
  assert.equal(parsed.cues[1].text, 'to another video');
});

test('parseJson3 collapses YTSubConverter fade-in, unlit preview, karaoke steps, and fade-out into 1 cue starting at vocalStartMs', () => {
  const pens = [
    { fo: 50, fc: 0xfefefe },  // 0: fade-in frame 1 (unlit white, low alpha)
    { fo: 120, fc: 0xfefefe }, // 1: fade-in frame 2
    { fo: 190, fc: 0xfefefe }, // 2: fade-in frame 3
    { fo: 254, fc: 0xfefefe }, // 3: full unlit white preview (BEFORE singing!)
    { fo: 254, fc: 0xf9c47d }, // 4: lit warm gold
    { fo: 140, fc: 0xf9c47d }, // 5: fade-out lit gold
    { fo: 60, fc: 0xf9c47d },  // 6: fade-out lit gold
  ];

  const events = [
    // Fade-in & unlit preview from 10.0s to 11.5s (BEFORE singer starts at 11.5s!)
    { tStartMs: 10000, dDurationMs: 100, segs: [{ utf8: 'Oh Odin have mercy', pPenId: 0 }] },
    { tStartMs: 10100, dDurationMs: 100, segs: [{ utf8: 'Oh Odin have mercy', pPenId: 1 }] },
    { tStartMs: 10200, dDurationMs: 100, segs: [{ utf8: 'Oh Odin have mercy', pPenId: 2 }] },
    { tStartMs: 10300, dDurationMs: 1200, segs: [{ utf8: 'Oh Odin have mercy', pPenId: 3 }] },
    // Actual singing from 11.5s to 13.0s
    { tStartMs: 11500, dDurationMs: 350, segs: [{ utf8: 'Oh', pPenId: 4 }, { utf8: ' Odin have mercy', pPenId: 3 }] },
    { tStartMs: 11850, dDurationMs: 400, segs: [{ utf8: 'Oh Odin', pPenId: 4 }, { utf8: ' have mercy', pPenId: 3 }] },
    { tStartMs: 12250, dDurationMs: 350, segs: [{ utf8: 'Oh Odin have', pPenId: 4 }, { utf8: ' mercy', pPenId: 3 }] },
    // Final fully-lit word + long 2.5s silent hold + fade-out
    { tStartMs: 12600, dDurationMs: 2500, segs: [{ utf8: 'Oh Odin have mercy', pPenId: 4 }] },
    { tStartMs: 15100, dDurationMs: 150, segs: [{ utf8: 'Oh Odin have mercy', pPenId: 5 }] },
    { tStartMs: 15250, dDurationMs: 150, segs: [{ utf8: 'Oh Odin have mercy', pPenId: 6 }] },
  ];

  const parsed = parseJson3({ pens, events });
  assert.equal(parsed.cues.length, 1, 'All fade-in, preview, karaoke, and fade-out frames must collapse into 1 cue');
  const cue = parsed.cues[0];
  assert.equal(cue.startMs, 10000);
  // Highlighting must NOT begin at 10.0s fade-in — it must begin right at 11.5s when singing starts!
  assert.equal(cue.vocalStartMs, 11500);
  assert.equal(cue.beats[0].timeMs, 11500);
  // Final word must NOT be dragged all the way to 15.4s during the silent hold & fade-out!
  assert.ok(cue.vocalEndMs < 13800, `Expected vocalEndMs (${cue.vocalEndMs}) < 13800ms`);
});

test('parseJson3 collapses smooth 3-color gradient (\\kf) karaoke frames into 1 cue', () => {
  const pens = [
    { fo: 255, fc: 0xf9c47d }, // lit gold
    { fo: 255, fc: 0xfbd7a6 }, // mid transition gradient
    { fo: 255, fc: 0xfefefe }, // unlit white
  ];
  const events = [
    { tStartMs: 2000, dDurationMs: 250, segs: [{ utf8: 'A ', pPenId: 0 }, { utf8: 'war', pPenId: 1 }, { utf8: 'rior since young', pPenId: 2 }] },
    { tStartMs: 2250, dDurationMs: 250, segs: [{ utf8: 'A warrior ', pPenId: 0 }, { utf8: 'sin', pPenId: 1 }, { utf8: 'ce young', pPenId: 2 }] },
    { tStartMs: 2500, dDurationMs: 300, segs: [{ utf8: 'A warrior since ', pPenId: 0 }, { utf8: 'yo', pPenId: 1 }, { utf8: 'ung', pPenId: 2 }] },
    { tStartMs: 2800, dDurationMs: 400, segs: [{ utf8: 'A warrior since young', pPenId: 0 }] },
  ];
  const parsed = parseJson3({ pens, events });
  assert.equal(parsed.cues.length, 1);
  assert.equal(parsed.hasKaraokeBeats, true);
  assert.ok(parsed.cues[0].beats.length >= 4);
});

test('parseJson3 collapses per-verse color shifts using each group local palette', () => {
  const pens = [
    { fo: 255, fc: 0xfefefe }, // 0: white unlit
    { fo: 255, fc: 0xf9c47d }, // 1: verse 1 gold (dominant global palette)
    { fo: 255, fc: 0xff5555 }, // 2: verse 2 crimson red!
  ];
  const events = [
    // Verse 1 (gold)
    { tStartMs: 1000, dDurationMs: 400, segs: [{ utf8: 'Gold ', pPenId: 1 }, { utf8: 'one', pPenId: 0 }] },
    { tStartMs: 1400, dDurationMs: 400, segs: [{ utf8: 'Gold one', pPenId: 1 }] },
    { tStartMs: 2000, dDurationMs: 400, segs: [{ utf8: 'Gold ', pPenId: 1 }, { utf8: 'two', pPenId: 0 }] },
    { tStartMs: 2400, dDurationMs: 400, segs: [{ utf8: 'Gold two', pPenId: 1 }] },
    // Verse 2 (red — starts with white preview, sweeps red, ends all red)
    { tStartMs: 5000, dDurationMs: 600, segs: [{ utf8: 'Blood on my blade', pPenId: 0 }] },
    { tStartMs: 5600, dDurationMs: 300, segs: [{ utf8: 'Blood', pPenId: 2 }, { utf8: ' on my blade', pPenId: 0 }] },
    { tStartMs: 5900, dDurationMs: 300, segs: [{ utf8: 'Blood on my', pPenId: 2 }, { utf8: ' blade', pPenId: 0 }] },
    { tStartMs: 6200, dDurationMs: 500, segs: [{ utf8: 'Blood on my blade', pPenId: 2 }] },
  ];
  const parsed = parseJson3({ pens, events });
  assert.equal(parsed.cues.length, 3);
  assert.equal(parsed.cues[2].text, 'Blood on my blade');
  // Local red palette detects that 5000..5600 was unlit white preview!
  assert.equal(parsed.cues[2].vocalStartMs, 5600);
});

test('parseJson3 collapses interleaved overlapping lines without shattering them into duplicates', () => {
  const pens = [
    { fo: 255, fc: 0xf9c47d }, // lit
    { fo: 255, fc: 0xfefefe }, // unlit
  ];
  const events = [
    { tStartMs: 1000, dDurationMs: 400, segs: [{ utf8: 'Line ', pPenId: 0 }, { utf8: 'Alpha', pPenId: 1 }] },
    { tStartMs: 1200, dDurationMs: 400, segs: [{ utf8: 'Line Beta', pPenId: 1 }] }, // Line B preview interleaved!
    { tStartMs: 1400, dDurationMs: 400, segs: [{ utf8: 'Line Alpha', pPenId: 0 }] },
    { tStartMs: 1600, dDurationMs: 400, segs: [{ utf8: 'Line ', pPenId: 0 }, { utf8: 'Beta', pPenId: 1 }] },
    { tStartMs: 2000, dDurationMs: 400, segs: [{ utf8: 'Line Beta', pPenId: 0 }] },
  ];
  const parsed = parseJson3({ pens, events });
  assert.equal(parsed.cues.length, 2);
  assert.equal(parsed.cues[0].text, 'Line Alpha');
  assert.equal(parsed.cues[1].text, 'Line Beta');
  assert.equal(parsed.cues[1].vocalStartMs, 1600);
});

test('parseJson3 collapses opacity-based karaoke and cumulative typewriter word reveals', () => {
  const opParsed = parseJson3({
    pens: [
      { fo: 255, fc: 0xffffff },
      { fo: 110, fc: 0xffffff },
    ],
    events: [
      { tStartMs: 1000, dDurationMs: 300, segs: [{ utf8: 'Bright', pPenId: 0 }, { utf8: ' dim words', pPenId: 1 }] },
      { tStartMs: 1300, dDurationMs: 300, segs: [{ utf8: 'Bright dim', pPenId: 0 }, { utf8: ' words', pPenId: 1 }] },
      { tStartMs: 1600, dDurationMs: 400, segs: [{ utf8: 'Bright dim words', pPenId: 0 }] },
    ],
  });
  assert.equal(opParsed.cues.length, 1);
  assert.equal(opParsed.hasKaraokeBeats, true);

  const revealParsed = parseJson3({
    events: [
      { tStartMs: 3000, dDurationMs: 350, segs: [{ utf8: 'Oh' }] },
      { tStartMs: 3350, dDurationMs: 350, segs: [{ utf8: 'Oh Odin' }] },
      { tStartMs: 3700, dDurationMs: 500, segs: [{ utf8: 'Oh Odin have mercy' }] },
    ],
  });
  assert.equal(revealParsed.cues.length, 1);
  assert.equal(revealParsed.cues[0].text, 'Oh Odin have mercy');
  assert.equal(revealParsed.hasKaraokeBeats, true);
});



