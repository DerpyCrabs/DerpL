import assert from 'node:assert/strict'

export function requestSettings(provider, scenario) {
  const object = scenario === 'object'
  if (scenario !== 'stream' && !object) return {}
  if (provider === 'openai') return {
    metadata: { job: 'café' }, user: 'example', safety_identifier: 'safe', prompt_cache_key: 'prompt',
    prompt_cache_retention: '24h', prompt_cache_options: { mode: 'explicit', ttl: '30m', comparison_response_id: object ? null : 'resp-old' },
    previous_response_id: 'resp-1', reasoning: { effort: 'xhigh', summary: 'detailed', generate_summary: 'concise' },
    background: false, max_tool_calls: 4, text: { verbosity: 'low' }, truncation: 'auto', instructions: 'Be brief',
    modalities: ['text', 'audio'],
  }
  if (provider !== 'google') return {}
  const voice = voiceName => ({ voiceConfig: { prebuiltVoiceConfig: { voiceName } } })
  return {
    cachedContent: 'cachedContents/abc',
    safetySettings: [
      { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
      { category: 'HARM_CATEGORY_CIVIC_INTEGRITY', threshold: 'OFF' },
    ],
    generationConfig: {
      temperature: 0.5, topP: 0.75, topK: 12, seed: -7, frequencyPenalty: 0.25, presencePenalty: -0.5, stopSequences: ['END'],
      maxOutputTokens: 4096, candidateCount: 1, responseLogprobs: true, logprobs: 3, enableEnhancedCivicAnswers: false,
      responseModalities: ['TEXT', 'IMAGE', 'AUDIO'],
      speechConfig: {
        languageCode: 'en-US',
        ...object ? voice('Kore') : { multiSpeakerVoiceConfig: { speakerVoiceConfigs: [
          { speaker: 'Alice', ...voice('Kore') }, { speaker: 'Bob', ...voice('Puck') },
        ] } },
      },
      thinkingConfig: { includeThoughts: false, thinkingBudget: -1, thinkingLevel: 'MINIMAL' },
      imageConfig: { aspectRatio: '16:9', imageSize: '2K' }, mediaResolution: 'MEDIA_RESOLUTION_HIGH',
    },
  }
}

export function compareSettings(provider, scenario, body) {
  const expected = requestSettings(provider, scenario)
  for (const [key, value] of Object.entries(expected)) {
    if (key === 'text') assert.equal(body.text.verbosity, value.verbosity)
    else if (key === 'generationConfig') {
      const { responseMimeType, responseSchema, responseJsonSchema, ...settings } = body.generationConfig
      assert.deepEqual(settings, value)
    } else assert.deepEqual(body[key], value, key)
  }
}

function declarations(Generated, Schema) {
  const options = { allowed_callers: ['direct', 'code_execution_20250825', 'code_execution_20260120', 'code_execution_20260521'],
    cache_control: { type: 'ephemeral', ttl: '1h' }, strict: false, defer_loading: true }
  const local = { ...options, input_examples: [{ x: [null, 3] }] }
  const display = { display_width_px: 800, display_height_px: 600, display_number: 0 }
  const tools = [{ type: 'tool_reference', name: 'read' }]
  const user = { name: 'read', description: 'Read', type: 'custom', eager_input_streaming: false,
    input_schema: { type: 'object', properties: { x: { type: 'array' } }, required: ['x'], additionalProperties: false } }
  const native = [
    ['Tool', user],
    ...['20241022', '20250124'].map(date => ['BashTool_' + date, { name: 'bash', type: 'bash_' + date }]),
    ['MemoryTool_20250818', { name: 'memory', type: 'memory_20250818' }],
    ...['20241022', '20250124', '20250429', '20250728'].map(date => ['TextEditor_' + date, {
      name: date < '20250429' ? 'str_replace_editor' : 'str_replace_based_edit_tool', type: 'text_editor_' + date,
      ...date === '20250728' && { max_characters: 70 },
    }]),
    ...['20241022', '20250124', '20251124'].map(date => ['ComputerUseTool_' + date, {
      name: 'computer', type: 'computer_' + date, ...display, ...date === '20251124' && { enable_zoom: true },
    }]),
    ...['20250522', '20250825'].map(date => ['CodeExecutionTool_' + date, { name: 'code_execution', type: 'code_execution_' + date }]),
    ...['Regex', 'BM25'].map(kind => ['ToolSearchTool' + kind + '_20251119', {
      name: 'tool_search_tool_' + kind.toLowerCase(), type: 'tool_search_tool_' + kind.toLowerCase() + '_20251119',
    }]),
    ['WebSearchTool_20250305', { name: 'web_search', type: 'web_search_20250305', max_uses: 2,
      user_location: { city: 'Paris', country: 'FR', region: null, timezone: null, type: 'approximate' },
      allowed_domains: null, blocked_domains: null }],
    ['WebFetchTool_20250910', { name: 'web_fetch', type: 'web_fetch_20250910', max_uses: null,
      allowed_domains: null, blocked_domains: null, citations: { enabled: false }, max_content_tokens: 512,
      url_sources: { client_tool_results: { type: 'only', tools }, server_tool_results: { type: 'except', tools }, user_input: { type: 'none' } } }],
  ]
  for (const [index, patch] of [[9, { display_width_px: 0 }], [7, { max_characters: 0 }], [0, { name: 'bad name' }],
    [15, { user_location: { type: 'approximate', country: 'USA' } }],
    [0, { input_schema: { type: 'object', required: [3] } }], [0, { input_examples: [true] }]]) {
    const [key, value] = native[index]
    assert.equal(Schema.is(Generated['Beta' + key])({ ...value, ...patch }), false)
  }
  return native.map(([key, fields], i) => Schema.decodeUnknownSync(Generated['Beta' + key])({
    ...fields, ...i < 11 ? local : options,
  }))
}

export async function compareContracts(load, output) {
  const { Generated: openai } = await load('@effect/ai-openai')
  const { Generated: anthropic } = await load('@effect/ai-anthropic')
  const { Duration, Schema } = await load('effect')
  const { AiError } = await load('effect/ai')
  const rows = key => output.split('\n').filter(line => line.startsWith('{"' + key + '"')).map(line => JSON.parse(line))
  assert.deepEqual(rows('openai'), [{
    openai: [...openai.ModelIdsShared.members[1].literals, ...openai.ModelIdsResponses.members[1].literals],
    anthropic: anthropic.Model.members.flatMap(member => typeof member.literal === 'string' ? [member.literal] : []),
  }])
  assert.deepEqual(rows('declarations'), [{ declarations: declarations(anthropic, Schema) }])
  const encode = Schema.encodeSync(Schema.toCodecJson(AiError.RateLimitError))
  const expected = [undefined, Duration.millis(0), Duration.millis(61002), Duration.nanos(123456789n), Duration.infinity].map(retryAfter => {
    const error = new AiError.RateLimitError(retryAfter === undefined ? {} : {
      retryAfter, metadata: { openai: { requestId: 'limited', rateLimitRemainingRequests: 0 } },
      http: { response: { status: 429, headers: { 'x-request-id': 'limited' } }, body: 'slow down' },
    })
    return { rate: encode(error), message: error.message, retry: error.isRetryable }
  })
  assert.deepEqual(rows('rate'), expected)
}
