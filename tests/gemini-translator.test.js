const test = require('node:test');
const assert = require('node:assert/strict');
const {
  INTERACTIONS_ENDPOINT,
  INTERACTIONS_V1BETA_ENDPOINT,
  isUntranslatedEcho,
  deduplicateCuesForTranslation,
  planTranslationBatches,
  planVideoAudioClips,
  buildStreamRequest,
  parseStreamedLine,
  parseTimestampToMs,
  parseTimestampedAiLine,
  streamTranslateBatch,
  streamGenerateSubtitlesFromYouTube,
} = require('../src/lib/gemini-translator.js');
const languages = require('../src/lib/languages.js');
const { normalizeSettings, maskApiKey } = languages;

test('normalizeSettings never injects a built-in API key and upgrades defaults cleanly without bufferSeconds', () => {
  assert.equal('BUILTIN_API_KEY' in languages, false);

  const fresh = normalizeSettings(null);
  assert.equal(fresh.apiKey, '');
  assert.equal(fresh.model, 'gemini-3.5-flash-lite');
  assert.equal('bufferSeconds' in fresh, false);

  const upgraded = normalizeSettings({ apiKey: '   ', model: 'gemini-4-hydrogen', bufferSeconds: 45 });
  assert.equal(upgraded.apiKey, '');
  assert.equal(upgraded.model, 'gemini-3.5-flash-lite');
  assert.equal('bufferSeconds' in upgraded, false);

  const withUserKey = normalizeSettings({ apiKey: '  user-key-9876  ' });
  assert.equal(withUserKey.apiKey, 'user-key-9876');
  assert.equal(maskApiKey(withUserKey.apiKey), '••••9876');
  assert.equal(maskApiKey(''), 'Not set');
});

test('deduplicateCuesForTranslation collapses repeated chorus lines while preserving all cue IDs', () => {
  const cues = [
    { id: 0, startMs: 10000, endMs: 12000, text: 'I have no enemies' },
    { id: 1, startMs: 13000, endMs: 15000, text: 'Son of Thors' },
    { id: 2, startMs: 45000, endMs: 47000, text: 'I have no enemies' },
    { id: 3, startMs: 90000, endMs: 92000, text: 'I have no enemies' },
  ];
  const unique = deduplicateCuesForTranslation(cues);
  assert.equal(unique.length, 2);
  assert.deepEqual(unique[0].allIds, [0, 2, 3]);
  assert.deepEqual(unique[1].allIds, [1]);
});

test('planTranslationBatches starts with compact fast first batch around currentTimeMs', () => {
  const cues = Array.from({ length: 50 }, (_, i) => ({
    id: i,
    startMs: i * 3000,
    endMs: i * 3000 + 2500,
    text: `Unique line ${i}`,
  }));

  const batches = planTranslationBatches(cues, {
    currentTimeMs: 60000, // jumping in at 1:00 (cue 20)
    firstBatchSize: 10,
    batchSize: 22,
  });

  assert.equal(batches[0].items.length, 10);
  // Cue 20 (60s) must be in the very first fast batch!
  assert.ok(batches[0].items.some((it) => it.id === 20));

  const seen = new Set();
  for (const b of batches) {
    for (const it of b.items) {
      for (const id of it.allIds) {
        assert.equal(seen.has(id), false);
        seen.add(id);
      }
    }
  }
  assert.equal(seen.size, 50);
});

test('planVideoAudioClips splits duration into 60s clips starting from currentTimeSec', () => {
  const clips = planVideoAudioClips(210, 75, 60);
  assert.deepEqual(
    clips.map((c) => [c.startSec, c.endSec]),
    [
      [60, 120],
      [120, 180],
      [180, 210],
      [0, 60],
    ]
  );

  const unknownDur = planVideoAudioClips(0, 0, 60);
  assert.equal(unknownDur.length, 1);
  assert.equal(unknownDur[0].unclipped, true);
});

test('buildStreamRequest enables SSE streaming and minimal thinking on gemini-3.5-flash-lite', () => {
  const req = buildStreamRequest({
    items: [
      { id: 0, text: 'Oh Odin, have mercy' },
      { id: 1, text: 'Line 1\nLine 2' },
    ],
    prevContext: ['Prev'],
    sourceLangName: 'English',
    targetLangName: 'Arabic',
    targetLangCode: 'ar',
    videoTitle: 'Thorfinn',
    model: 'gemini-3.5-flash-lite',
  });

  assert.equal(req.model, 'gemini-3.5-flash-lite');
  assert.equal(req.stream, true);
  assert.equal(req.store, false);
  assert.equal(req.generation_config.thinking_level, 'minimal');
  assert.match(req.input, /1\|Line 1 ⏎ Line 2/);
});

test('parseStreamedLine parses standard and markdown/HTML-wrapped id|translation lines', () => {
  assert.deepEqual(parseStreamedLine('4|ليس لدي أعداء'), { id: 4, text: 'ليس لدي أعداء' });
  assert.deepEqual(parseStreamedLine('- **7**|سطر أول ⏎ سطر ثاني'), {
    id: 7,
    text: 'سطر أول\nسطر ثاني',
  });
  assert.deepEqual(parseStreamedLine('<p>2|مرحبا</p>'), { id: 2, text: 'مرحبا' });
  assert.equal(parseStreamedLine('not a valid line'), null);
});

test('parseTimestampedAiLine strips HTML tags and resolves relative vs absolute clip timestamps', () => {
  assert.equal(parseTimestampToMs('01:05.5'), 65500);
  assert.equal(parseTimestampToMs('01:02:03'), 3723000);

  // Real-world HTML tag output observed from Gemini!
  assert.deepEqual(parseTimestampedAiLine('<h6>00:03-00:05</h6>|لا يوجد أعداء', 0, 60), {
    startMs: 3000,
    endMs: 5000,
    text: 'لا يوجد أعداء',
  });

  // Relative timestamp on clip 60..120s -> shifted to 65000..68000ms
  assert.deepEqual(parseTimestampedAiLine('00:05-00:08|محارب منذ الصغر', 60, 120), {
    startMs: 65000,
    endMs: 68000,
    text: 'محارب منذ الصغر',
  });

  // Already-absolute timestamp on clip 60..120s -> NOT double-shifted!
  assert.deepEqual(parseTimestampedAiLine('[01:05 - 01:08] محارب منذ الصغر', 60, 120), {
    startMs: 65000,
    endMs: 68000,
    text: 'محارب منذ الصغر',
  });
});

test('streamTranslateBatch streams SSE lines, fans out chorus IDs, and fails over on 503', async () => {
  const calledModels = [];
  const streamedDeltas = [];

  const mockFetch = async (url, init) => {
    assert.equal(url, INTERACTIONS_ENDPOINT);
    const body = JSON.parse(init.body);
    calledModels.push(body.model);

    if (calledModels.length === 1) {
      return {
        ok: false,
        status: 503,
        text: async () => JSON.stringify({ error: { message: 'high demand' } }),
      };
    }

    const sse = [
      'event: step.delta\ndata: {"event_type":"step.delta","delta":{"type":"text","text":"0|ليس لدي أعداء\\n"}}\n\n',
      'event: step.delta\ndata: {"event_type":"step.delta","delta":{"type":"text","text":"1|ابن ثور"}}\n\n',
    ];
    let idx = 0;
    const encoder = new TextEncoder();
    return {
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            async read() {
              if (idx >= sse.length) return { done: true, value: undefined };
              return { done: false, value: encoder.encode(sse[idx++]) };
            },
          };
        },
      },
    };
  };

  const { translations, modelUsed } = await streamTranslateBatch({
    apiKey: 'AQ.TestKey',
    model: 'gemini-3.5-flash-lite',
    items: [
      { id: 0, text: 'I have no enemies', allIds: [0, 5, 9] },
      { id: 1, text: 'Son of Thors', allIds: [1] },
    ],
    sourceLangName: 'English',
    targetLangName: 'Arabic',
    targetLangCode: 'ar',
    onLine: (delta) => streamedDeltas.push(delta),
    fetchImpl: mockFetch,
  });

  assert.deepEqual(calledModels, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
  assert.equal(modelUsed, 'gemini-3.1-flash-lite');
  assert.deepEqual(translations, {
    0: 'ليس لدي أعداء',
    5: 'ليس لدي أعداء',
    9: 'ليس لدي أعداء',
    1: 'ابن ثور',
  });
  assert.equal(streamedDeltas.length, 2);
});

test('streamGenerateSubtitlesFromYouTube calls v1beta/interactions with clipped video URI and streams parsed cues', async () => {
  let capturedUrl = '';
  let capturedBody = null;
  const streamedCues = [];

  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedBody = JSON.parse(init.body);
    const sse = [
      'event: step.delta\ndata: {"event_type":"step.delta","delta":{"type":"text","text":"<h6>00:03-00:05</h6>|لا يوجد أعداء\\n00:13-00:15|أودين ارحم هذه الروح\\n"}}\n\n',
    ];
    let idx = 0;
    const encoder = new TextEncoder();
    return {
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            async read() {
              if (idx >= sse.length) return { done: true, value: undefined };
              return { done: false, value: encoder.encode(sse[idx++]) };
            },
          };
        },
      },
    };
  };

  const { cues } = await streamGenerateSubtitlesFromYouTube({
    apiKey: 'AQ.TestKey',
    model: 'gemini-3.5-flash-lite',
    videoId: '6COk1VYyIlY',
    videoTitle: 'Thorfinn',
    startSec: 0,
    endSec: 60,
    targetLangName: 'Arabic',
    targetLangCode: 'ar',
    onCue: (c) => streamedCues.push(c),
    fetchImpl: mockFetch,
  });

  assert.equal(capturedUrl, INTERACTIONS_V1BETA_ENDPOINT);
  assert.equal(capturedBody.input[1].type, 'video');
  assert.equal(capturedBody.input[1].uri, 'https://www.youtube.com/watch?v=6COk1VYyIlY');
  assert.equal(capturedBody.input[1].resolution, 'low');
  assert.deepEqual(capturedBody.input[1].processing, {
    type: 'static',
    start_offset: '0s',
    end_offset: '60s',
    fps: 0.2,
  });
  assert.equal(cues.length, 2);
  assert.equal(streamedCues.length, 2);
  assert.deepEqual(cues[0], { startMs: 3000, endMs: 5000, text: 'لا يوجد أعداء' });
});

test('streamTranslateBatch fails immediately on 403 unauthorized without wasting retries', async () => {
  let calls = 0;
  const mockFetch = async () => {
    calls++;
    return {
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ error: { message: 'API key not valid.' } }),
    };
  };

  await assert.rejects(
    () =>
      streamTranslateBatch({
        apiKey: 'bad-key',
        model: 'gemini-3.5-flash-lite',
        items: [{ id: 0, text: 'Hello', allIds: [0] }],
        fetchImpl: mockFetch,
      }),
    (err) => err && err.code === 'AUTH_ERROR' && /authoriz|invalid/i.test(err.message)
  );
  assert.equal(calls, 1);
});

test('isUntranslatedEcho catches English echoed for Arabic/non-Latin and multi-word Latin echoes', () => {
  assert.equal(isUntranslatedEcho('Without knowing the pains', 'Without knowing the pains', 'en', 'ar'), true);
  assert.equal(isUntranslatedEcho('Odin', 'Odin', 'en', 'ar'), true);
  assert.equal(isUntranslatedEcho('Without knowing the pains', 'دون معرفة الآلام', 'en', 'ar'), false);
  assert.equal(isUntranslatedEcho('Hello world', 'Hello world', 'en', 'ja'), true);
  assert.equal(isUntranslatedEcho('Hello world', 'こんにちは世界', 'en', 'ja'), false);
  assert.equal(isUntranslatedEcho('This is my home today', 'This is my home today', 'en', 'fr'), true);
  assert.equal(isUntranslatedEcho('This is my home today', "C'est ma maison aujourd'hui", 'en', 'fr'), false);
  assert.equal(isUntranslatedEcho('♪ ♪', '♪ ♪', 'en', 'ar'), false);
});

test('streamTranslateBatch uses contiguous local 0..N-1 indices for gapped global IDs and handles 1-based drift', async () => {
  let sentInput = '';
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sentInput = body.input;
    // Simulate model outputting 1-based indices (1, 2) instead of (0, 1)!
    const sse = [
      'event: step.delta\ndata: {"event_type":"step.delta","delta":{"type":"text","text":"1|السطر الأول\\n2|السطر الثاني\\n"}}\n\n',
    ];
    let i = 0;
    const enc = new TextEncoder();
    return {
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => (i < sse.length ? { done: false, value: enc.encode(sse[i++]) } : { done: true }),
        }),
      },
    };
  };

  const { translations, failedItems } = await streamTranslateBatch({
    apiKey: 'AQ.TestKey',
    model: 'gemini-3.5-flash-lite',
    items: [
      { id: 14, text: 'First gapped line', allIds: [14, 30] },
      { id: 27, text: 'Second gapped line', allIds: [27] },
    ],
    sourceLangCode: 'en',
    sourceLangName: 'English',
    targetLangName: 'Arabic',
    targetLangCode: 'ar',
    fetchImpl: mockFetch,
  });

  // Must send local 0| and 1|, NOT gapped 14| and 27|!
  assert.match(sentInput, /^0\|First gapped line/m);
  assert.match(sentInput, /^1\|Second gapped line/m);
  assert.equal(failedItems.length, 0);
  assert.deepEqual(translations, {
    14: 'السطر الأول',
    30: 'السطر الأول',
    27: 'السطر الثاني',
  });
});

test('streamTranslateBatch repairs echoed/skipped lines via strict JSON and NEVER returns original English text', async () => {
  let callNum = 0;
  const mockFetch = async (_url, init) => {
    callNum++;
    const body = JSON.parse(init.body);

    // Call 1 (stream): translates line 0 to Arabic, echoes line 1 in English, and DROPS line 2!
    if (callNum === 1) {
      const sse = [
        'event: step.delta\ndata: {"event_type":"step.delta","delta":{"type":"text","text":"0|يا أودين\\n1|Stained with sins\\n"}}\n\n',
      ];
      let i = 0;
      const enc = new TextEncoder();
      return {
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: async () => (i < sse.length ? { done: false, value: enc.encode(sse[i++]) } : { done: true }),
          }),
        },
      };
    }

    // Call 2 (strict JSON repair pass): only receives the 2 untranslated lines (1 & 2)
    assert.equal(body.response_format?.mime_type, 'application/json');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        steps: [
          {
            type: 'model_output',
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  translations: [
                    { i: 0, t: 'ملطخة بالخطايا' },
                    // Deliberately leave item 1 still untranslated to prove we NEVER substitute English!
                  ],
                }),
              },
            ],
          },
        ],
      }),
    };
  };

  const { translations, failedItems } = await streamTranslateBatch({
    apiKey: 'AQ.TestKey',
    model: 'gemini-3.5-flash-lite',
    items: [
      { id: 0, text: 'Oh Odin', allIds: [0] },
      { id: 1, text: 'Stained with sins', allIds: [1] },
      { id: 2, text: 'Son of Thors', allIds: [2] },
    ],
    sourceLangCode: 'en',
    sourceLangName: 'English',
    targetLangName: 'Arabic',
    targetLangCode: 'ar',
    fetchImpl: mockFetch,
  });

  assert.equal(translations[0], 'يا أودين');
  assert.equal(translations[1], 'ملطخة بالخطايا'); // Echo was caught & repaired to Arabic!
  assert.equal(translations[2], undefined); // NEVER replaced with 'Son of Thors'!
  assert.deepEqual(failedItems.map((f) => f.id), [2]);
});

