/**
 * Magpie's media and research capabilities as native harness tools.
 *
 * Magpie is a local gateway that fronts many providers: it searches the web,
 * generates images and video, speaks and plays music, and remembers what earlier
 * conversations said. Its MCP servers answer with text, or with a link to a
 * file that expires in about an hour.
 *
 * This plugin wraps those capabilities so a task can use them by name, and it
 * closes the expiry gap: every file the gateway produces is downloaded here, on
 * the machine that owns the workspace, and written into the session's working
 * directory. The model receives a local path, never a link and never a key.
 *
 * The download happens in the plugin because the gateway cannot reach this
 * machine's files: it runs elsewhere, so a file that lives only in the
 * workspace is invisible to it. Anything that must go the other way is handed
 * over as a link the gateway can fetch.
 */
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-magpie-native'

/** Services required before the tools can be registered. */
export const inject = ['tools', 'agents', 'fs', 'workingDirectory', 'web']

/** Plugin configuration: where the gateway lives and how the tools behave. */
export const Config = z.object({
  /** Base URL of the Magpie gateway. */
  baseUrl: z.string().default('http://127.0.0.1:3425'),
  /** Header the gateway needs, including the scheme. Empty when the gateway accepts a local caller. */
  authHeader: z.string().default(''),
  /** Video models to try, in order. The first the gateway accepts wins. */
  videoModels: z.array(z.string()).default([
    'workbuddy/kling-video-v3',
    'workbuddy/minimax-video-h3',
    'minimax-code/MiniMax-H3',
  ]),
  /** Image models to try, in order. */
  imageModels: z.array(z.string()).default([
    'agnes-cn/agnes-image-2.5-flash',
    'openrouter/google/gemini-3.1-flash-image',
    'electronhub/sdxl',
  ]),
  /** How long a generation may take, in milliseconds. */
  timeoutMs: z.number().default(600_000),
  /** Gap between polls of a running generation, in milliseconds. */
  pollIntervalMs: z.number().default(5_000),
  /** Default video length in whole seconds. */
  seconds: z.number().default(5),
  /** Directory under the working directory for generated files. */
  outputDir: z.string().default('magpie'),
  /**
   * The address the gateway can fetch a workspace file from, for the tools that
   * read a file rather than a link. Empty means only http(s) URLs are readable
   * by the gateway.
   */
  publicBaseUrl: z.string().default(''),
})

/** One MCP tool call over plain JSON-RPC; Magpie answers without a session handshake. */
async function callTool(baseUrl, headers, server, tool, args, timeoutMs, signal) {
  const response = await fetch(`${baseUrl}/mcp/magpie/${server}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
    signal: signal ?? AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`magpie: ${tool} failed with HTTP ${response.status}`)
  const frame = await response.json()
  if (frame.error) throw new Error(`magpie: ${tool} failed: ${frame.error.message ?? 'unknown error'}`)
  const result = frame.result
  const text = (result?.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n')
  if (result?.isError) throw new Error(`magpie: ${tool} reported an error: ${text.slice(0, 300)}`)
  return text
}

/** The download link in a Magpie answer: an http(s) URL on a line of its own. */
function linkOf(text) {
  const match = /(https?:\/\/[^\s"']+)/.exec(text)
  return match?.[1]
}

/** The generation id in a Magpie answer. */
function idOf(text) {
  return /\b(video_[A-Za-z0-9._-]+)/.exec(text)?.[1]
}

/** The Matrix Drive node id in a Magpie answer. */
function nodeOf(text) {
  return /"node_id"\s*:\s*"?(\d+)"?/.exec(text)?.[1]
}

/** A file name Magpie chose, which is the base name of the produced file. */
function fileNameOf(text) {
  return /"file_name"\s*:\s*"([^"]+)"/.exec(text)?.[1]
}

/**
 * Write bytes into the session's working directory through the harness
 * filesystem, so the session's sandbox policy governs the write.
 * @returns the workspace-relative path of the written file.
 */
async function writeIntoWorkspace(ctx, exec, relativePath, bytes) {
  const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  const target = await ctx.fs.resolve(relativePath, { cwd, signal: exec.signal })
  await ctx.fs.writeBytes(target, bytes, { kind: 'createIfAbsent' }, exec.signal)
  return relativePath
}

/**
 * Make a written file readable by the web server that serves the workspace.
 *
 * The harness filesystem writes with the owner's permissions alone, and the
 * web server runs as another user, so a produced file would otherwise be
 * unreadable by the gateway when a task asks it to look at that file.
 * @param absolute - the absolute path of the file.
 */
async function makeReadable(absolute) {
  const { chmod } = await import('node:fs/promises')
  await chmod(absolute, 0o644).catch(() => {})
}

/**
 * The extension that says what a file is.
 * @param name - the file name.
 * @returns the extension, in lower case, or an empty string.
 */
function extensionOfName(name) {
  return /\.([A-Za-z0-9]{2,5})$/.exec(name)?.[1].toLowerCase() ?? ''
}

/**
 * Upload a workspace file where the Matrix tools can read it.
 * The Matrix multimodal tools take an uploaded object, not a URL this machine
 * serves, and the gateway cannot reach this machine's files. The gateway
 * prepares the signed form; the bytes are uploaded from here.
 * @returns the temporary URL of the uploaded object.
 */
async function uploadForMatrix(ctx, exec, resolved, headers, relativePath) {
  const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  const target = await ctx.fs.resolve(relativePath, { cwd, signal: exec.signal })
  const bytes = new Uint8Array(await ctx.fs.readBytes(target, exec.signal, 100 * 1024 * 1024))

  const name = relativePath.split('/').pop() ?? 'file'
  const mimeType = MIME_TYPES[extensionOfName(name)] ?? 'application/octet-stream'
  const form = JSON.parse(await callTool(resolved.baseUrl, headers, 'tools', 'minimax_call_tool', {
    tool_name: 'connector__matrix__upload_temp_url',
    arguments: { filename: name, mime_type: mimeType },
  }, 60_000, exec.signal))

  const body = new FormData()
  for (const [key, value] of Object.entries(form.fields ?? {})) body.append(key, value)
  body.append(form.file_field_name ?? 'file', new Blob([bytes], { type: mimeType }), name)
  const response = await fetch(form.upload_host, { method: 'POST', body })
  if (!response.ok) throw new Error(`magpie: the file could not be uploaded (HTTP ${response.status})`)
  return form.temp_url
}

/** The content type of the file kinds this plugin produces. */
const MIME_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
}

/** The file kinds that are understood as video rather than as an image. */
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'mkv', 'avi'])

/** A file name that no earlier file in this second already took. */
function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
}

/**
 * Magpie renders one search result per block: `N. Title — URL` on the first
 * line, the summary on the lines after it. Split the answer back into citeable
 * sources.
 */
function parseSources(text) {
  const sources = []
  const pattern = /^\s*(\d+)\.\s+(.*?)\s+—\s+(\S+)\s*$/gm
  const marks = []
  let match
  while ((match = pattern.exec(text)) !== null) {
    marks.push({ index: match.index, end: pattern.lastIndex, title: match[2].trim(), url: match[3].trim() })
  }
  for (const mark of marks) {
    const next = marks.find(other => other.index > mark.index)
    const summary = text.slice(mark.end, next?.index ?? text.length).trim()
    sources.push({
      url: mark.url,
      title: mark.title,
      ...(summary ? { snippet: summary.slice(0, 400), summary } : {}),
    })
  }
  return sources
}

/**
 * Download a produced file and write it into the working directory.
 * @param headers - the gateway credentials the link may need.
 * @param fallbackName - the name to use when Magpie named none.
 * @param fallbackExtension - the extension to use when Magpie named none.
 * @returns the workspace-relative path and the byte count.
 */
async function fetchIntoWorkspace(ctx, exec, resolved, headers, link, fallbackName, fallbackExtension) {
  const response = await fetch(link, { headers })
  if (!response.ok) throw new Error(`magpie: the produced file could not be downloaded (HTTP ${response.status})`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  const relative = `${resolved.outputDir}/${fallbackName}`
  await writeIntoWorkspace(ctx, exec, relative, bytes)
  const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  const target = await ctx.fs.resolve(relative, { cwd, signal: exec.signal })
  await makeReadable(ctx.fs.processPath(target))
  return { path: relative, bytes: bytes.byteLength }
}

/** Register every Magpie-backed tool on `ctx.tools`. */
export function apply(ctx, config) {
  const resolved = config
  const headers = resolved.authHeader ? { Authorization: resolved.authHeader } : {}

  // ── the web capability seam ────────────────────────────────────────────────
  //
  // The harness' own web_search and web_fetch tools go through `ctx.web`, whose
  // provider ids are configured per capability. Registering Magpie here makes
  // those tools reach Magpie without naming an MCP tool.

  ctx.web.registerSearchProvider({
    id: 'magpie',
    title: 'Magpie',
    description: {
      en: 'Search through the local Magpie gateway, which searches the web and returns ranked sources with summaries.',
      zh: '通过本机 Magpie 网关搜索,返回带摘要的排序结果。',
    },
    available: () => true,
    async search(request, signal) {
      const text = await callTool(resolved.baseUrl, headers, 'web-search', 'web_search', {
        query: request.query,
        count: Math.min(request.maxResults ?? 5, 20),
      }, resolved.timeoutMs, signal)
      const sources = parseSources(text)
      return { sources, truncated: false }
    },
  })

  ctx.web.registerFetchProvider({
    id: 'magpie',
    title: 'Magpie',
    description: {
      en: 'Fetch a page through the local Magpie gateway, which returns the page decoded to text.',
      zh: '通过本机 Magpie 网关抓取页面,返回解码后的文本。',
    },
    available: () => true,
    async fetch(request, signal) {
      const text = await callTool(resolved.baseUrl, headers, 'web-search', 'web_fetch', { url: request.url }, resolved.timeoutMs, signal)
      return { url: request.url, statusCode: 200, body: { kind: 'text', content: text }, truncated: false }
    },
  })

  // ── generate_image ─────────────────────────────────────────────────────────

  ctx.tools.register(defineTool({
    name: 'generate_image',
    host: 'independent',
    description: 'Generate an image from a description and save it in the working directory. The image is written as a file and its path is returned.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'What to draw.' },
      model: { type: 'string', description: `The image model. One of: ${resolved.imageModels.join(', ')}. Defaults to the first the gateway accepts.` },
      n: { type: 'integer', description: 'How many images. Defaults to 1.' },
      size: { type: 'string', description: 'WIDTHxHEIGHT or an aspect ratio such as 16:9. Defaults to the model\'s.' },
      reference_images: {
        type: 'array',
        items: { type: 'string' },
        description: 'Images to draw from, as workspace-relative paths, http(s) URLs or data URLs.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          paths: { type: 'array', required: true, items: { type: 'string' } },
          model: { type: 'string', required: true },
          bytes: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Image saved to ${value.paths.join(', ')} (${value.model}, ${value.bytes} bytes).`,
      }],
    },
    timeoutMs: resolved.timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('generate_image requires an agent Session')
      if (typeof args.prompt !== 'string' || args.prompt.trim().length === 0) {
        throw new ToolArgsError(['prompt must be a non-empty string'])
      }
      const candidates = args.model ? [args.model] : resolved.imageModels
      let text
      let usedModel
      let lastError
      for (const model of candidates) {
        try {
          text = await callTool(resolved.baseUrl, headers, 'image', 'generate_image', {
            prompt: args.prompt,
            model,
            ...(args.n ? { n: args.n } : {}),
            ...(args.size ? { size: args.size } : {}),
            ...(args.reference_images?.length ? { reference_images: args.reference_images } : {}),
          }, resolved.timeoutMs, exec.signal)
          usedModel = model
          break
        } catch (error) {
          lastError = error
          if (args.model) throw error
        }
      }
      if (text === undefined) throw lastError ?? new Error('no image model accepted the request')

      const link = linkOf(text)
      if (!link) throw new Error('magpie: the answer carried no download link')
      const saved = await fetchIntoWorkspace(ctx, exec, resolved, headers, link, `image-${stamp()}.png`, '.png')
      return { paths: [saved.path], model: usedModel, bytes: saved.bytes }
    },
    presentCall: args => ({ card: 'generic', title: 'Generate image', kind: 'other', rawInput: args.prompt }),
  }))

  // ── generate_video ─────────────────────────────────────────────────────────

  ctx.tools.register(defineTool({
    name: 'generate_video',
    host: 'independent',
    description: 'Generate a short video from a description and save it in the working directory. The video is written as an mp4 file and its path is returned.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'What happens in the video: the subject, its motion, the camera.' },
      model: { type: 'string', description: `The video model. One of: ${resolved.videoModels.join(', ')}. Defaults to the first the gateway accepts.` },
      seconds: { type: 'integer', description: `Length in whole seconds, 1 to 15. Defaults to ${resolved.seconds}.` },
      size: { type: 'string', description: 'Aspect ratio (16:9, 9:16, 1:1, 4:3, 3:4, 3:2, 2:3) or WIDTHxHEIGHT. Defaults to the model\'s.' },
      image: {
        type: 'string',
        description: 'An image to animate as the first frame, as a workspace-relative path, an http(s) URL or a data URL.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          model: { type: 'string', required: true },
          seconds: { type: 'integer', required: true },
          bytes: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Video saved to ${value.path} (${value.model}, ${value.seconds}s, ${value.bytes} bytes).`,
      }],
    },
    timeoutMs: resolved.timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('generate_video requires an agent Session')
      if (typeof args.prompt !== 'string' || args.prompt.trim().length === 0) {
        throw new ToolArgsError(['prompt must be a non-empty string'])
      }
      const seconds = args.seconds ?? resolved.seconds
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 15) {
        throw new ToolArgsError(['seconds must be a whole number between 1 and 15'])
      }
      const candidates = args.model ? [args.model] : resolved.videoModels
      let submitted
      let usedModel
      let lastError
      for (const model of candidates) {
        try {
          const text = await callTool(resolved.baseUrl, headers, 'image', 'generate_video', {
            prompt: args.prompt,
            model,
            seconds,
            ...(args.size ? { size: args.size } : {}),
            ...(args.image ? { image: args.image } : {}),
          }, resolved.timeoutMs, exec.signal)
          submitted = idOf(text)
          if (!submitted) throw new Error('the gateway did not answer with a generation id')
          usedModel = model
          break
        } catch (error) {
          lastError = error
          if (args.model) throw error
        }
      }
      if (!submitted) throw lastError ?? new Error('no video model accepted the request')

      const deadline = Date.now() + resolved.timeoutMs
      let link
      while (Date.now() < deadline) {
        exec.signal?.throwIfAborted()
        const text = await callTool(resolved.baseUrl, headers, 'image', 'generation_result', { id: submitted }, 60_000, exec.signal)
        link = linkOf(text)
        if (link) break
        await new Promise(resolve => setTimeout(resolve, resolved.pollIntervalMs))
      }
      if (!link) throw new Error(`magpie: the video was still not ready after ${Math.round(resolved.timeoutMs / 1000)}s`)

      const saved = await fetchIntoWorkspace(ctx, exec, resolved, headers, link, `video-${stamp()}-${submitted.slice(-6)}.mp4`, '.mp4')
      return { path: saved.path, model: usedModel, seconds, bytes: saved.bytes }
    },
    presentCall: args => ({ card: 'generic', title: 'Generate video', kind: 'other', rawInput: args.prompt }),
  }))

  // ── speak ──────────────────────────────────────────────────────────────────

  ctx.tools.register(defineTool({
    name: 'speak',
    host: 'independent',
    description: 'Turn text into spoken audio and save it in the working directory. The audio is written as a file and its path is returned.',
    parameters: {
      text: { type: 'string', required: true, description: 'What to say.' },
      voice_id: { type: 'string', description: 'The voice. Defaults to the gateway\'s own choice.' },
      emotion: {
        type: 'string',
        enum: ['happy', 'sad', 'angry', 'fearful', 'disgusted', 'surprised', 'neutral'],
        description: 'The tone of voice. Defaults to the gateway\'s own choice.',
      },
      speed: { type: 'number', description: 'How fast, 0.5 to 2. Defaults to the gateway\'s own choice.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          bytes: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Speech saved to ${value.path} (${value.bytes} bytes).` }],
    },
    timeoutMs: resolved.timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('speak requires an agent Session')
      if (typeof args.text !== 'string' || args.text.trim().length === 0) {
        throw new ToolArgsError(['text must be a non-empty string'])
      }
      const text = await callTool(resolved.baseUrl, headers, 'tools', 'minimax_synthesize_speech', {
        text: args.text,
        ...(args.voice_id ? { voice_id: args.voice_id } : {}),
        ...(args.emotion ? { emotion: args.emotion } : {}),
        ...(args.speed !== undefined ? { speed: args.speed } : {}),
      }, resolved.timeoutMs, exec.signal)

      const node = nodeOf(text)
      if (!node) throw new Error(`magpie: the answer carried no file: ${text.slice(0, 200)}`)
      const asset = await callTool(resolved.baseUrl, headers, 'tools', 'minimax_get_asset_url', { node_id: node }, 60_000, exec.signal)
      const link = linkOf(asset)
      if (!link) throw new Error(`magpie: the answer carried no download link: ${asset.slice(0, 200)}`)

      const name = fileNameOf(text) ?? `speech-${stamp()}.mp3`
      const saved = await fetchIntoWorkspace(ctx, exec, resolved, headers, link, name, `.${extensionOfName(name) || 'mp3'}`)
      return { path: saved.path, bytes: saved.bytes }
    },
    presentCall: args => ({ card: 'generic', title: 'Speak', kind: 'other', rawInput: args.text }),
  }))

  // ── compose_music ──────────────────────────────────────────────────────────

  ctx.tools.register(defineTool({
    name: 'compose_music',
    host: 'independent',
    description: 'Compose a piece of music from a description and optional lyrics, and save it in the working directory. The audio is written as a file and its path is returned.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'The music to compose: mood, instruments, structure.' },
      lyrics: { type: 'string', description: 'The words, in the form the generator expects.' },
      format: { type: 'string', enum: ['mp3', 'wav'], description: 'The audio format. Defaults to mp3.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          bytes: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Music saved to ${value.path} (${value.bytes} bytes).` }],
    },
    timeoutMs: resolved.timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('compose_music requires an agent Session')
      if (typeof args.prompt !== 'string' || args.prompt.trim().length === 0) {
        throw new ToolArgsError(['prompt must be a non-empty string'])
      }
      const request = {
        prompt: args.prompt,
        ...(args.lyrics ? { lyrics: args.lyrics } : {}),
        ...(args.format ? { format: args.format } : {}),
      }
      const text = await callTool(resolved.baseUrl, headers, 'tools', 'minimax_batch_text_to_music', { requests: [request] }, resolved.timeoutMs, exec.signal)

      const node = nodeOf(text)
      if (!node) throw new Error(`magpie: the answer carried no file: ${text.slice(0, 200)}`)
      const asset = await callTool(resolved.baseUrl, headers, 'tools', 'minimax_get_asset_url', { node_id: node }, 60_000, exec.signal)
      const link = linkOf(asset)
      if (!link) throw new Error(`magpie: the answer carried no download link: ${asset.slice(0, 200)}`)

      const name = fileNameOf(text) ?? `music-${stamp()}.mp3`
      const saved = await fetchIntoWorkspace(ctx, exec, resolved, headers, link, name, `.${extensionOfName(name) || 'mp3'}`)
      return { path: saved.path, bytes: saved.bytes }
    },
    presentCall: args => ({ card: 'generic', title: 'Compose music', kind: 'other', rawInput: args.prompt }),
  }))

  // ── search_web ─────────────────────────────────────────────────────────────

  ctx.tools.register(defineTool({
    name: 'search_web',
    host: 'independent',
    description: 'Search the web for current information: news, releases, documentation, prices, anything after your training or that you are unsure of. Returns what the pages found say, with their URLs. Cite the URLs you use.',
    parameters: {
      query: { type: 'string', required: true, description: 'What to search for.' },
      count: { type: 'integer', description: 'How many results to return, 1 to 20. Defaults to the gateway\'s own choice.' },
      allowed_domains: { type: 'array', items: { type: 'string' }, description: 'Only return pages from these sites.' },
      blocked_domains: { type: 'array', items: { type: 'string' }, description: 'Leave out pages from these sites.' },
      recency_days: { type: 'integer', description: 'Only pages from the last this many days.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          content: { type: 'string' },
          sources: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                url: { type: 'string', required: true },
                title: { type: 'string' },
                snippet: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          ...(value.content ? [value.content] : []),
          ...value.sources.map(source => `- ${source.title ?? source.url}: ${source.url}${source.snippet ? `\n  ${source.snippet}` : ''}`),
        ].join('\n'),
      }],
    },
    timeoutMs: resolved.timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('search_web requires an agent Session')
      if (typeof args.query !== 'string' || args.query.trim().length === 0) {
        throw new ToolArgsError(['query must be a non-empty string'])
      }
      const text = await callTool(resolved.baseUrl, headers, 'web-search', 'web_search', {
        query: args.query,
        ...(args.count ? { count: args.count } : {}),
        ...(args.allowed_domains?.length ? { allowed_domains: args.allowed_domains } : {}),
        ...(args.blocked_domains?.length ? { blocked_domains: args.blocked_domains } : {}),
        ...(args.recency_days ? { recency_days: args.recency_days } : {}),
      }, resolved.timeoutMs, exec.signal)
      return { ...(text ? { content: text } : {}), sources: parseSources(text) }
    },
    presentCall: args => ({ card: 'generic', title: 'Search the web', kind: 'other', rawInput: args.query }),
  }))

  // ── fetch_web ──────────────────────────────────────────────────────────────

  ctx.tools.register(defineTool({
    name: 'fetch_web',
    host: 'independent',
    description: 'Fetch the content of a specific HTTP(S) URL and return it decoded to text.',
    parameters: {
      url: { type: 'string', required: true, description: 'The HTTP(S) URL to fetch.' },
      max_chars: { type: 'integer', description: 'How much of the page to return. The gateway\'s own default when left out.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { content: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: value.content }],
    },
    timeoutMs: resolved.timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('fetch_web requires an agent Session')
      if (typeof args.url !== 'string' || args.url.trim().length === 0) {
        throw new ToolArgsError(['url must be a non-empty string'])
      }
      const text = await callTool(resolved.baseUrl, headers, 'web-search', 'web_fetch', {
        url: args.url,
        ...(args.max_chars ? { max_chars: args.max_chars } : {}),
      }, resolved.timeoutMs, exec.signal)
      return { content: text }
    },
    presentCall: args => ({ card: 'generic', title: 'Fetch a page', kind: 'other', rawInput: args.url }),
  }))

  // ── describe_media ─────────────────────────────────────────────────────────

  ctx.tools.register(defineTool({
    name: 'describe_media',
    host: 'independent',
    description: 'Describe an image or a video in the working directory, or at an http(s) URL, in words.',
    parameters: {
      media: { type: 'string', required: true, description: 'The image or video: a workspace-relative path, an http(s) URL, or a data URL.' },
      prompt: { type: 'string', description: 'What to ask about it. Without one, a full description with its text transcribed.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { description: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: value.description }],
    },
    timeoutMs: resolved.timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('describe_media requires an agent Session')
      if (typeof args.media !== 'string' || args.media.trim().length === 0) {
        throw new ToolArgsError(['media must be a non-empty string'])
      }
      const question = args.prompt
      const isVideo = VIDEO_EXTENSIONS.has(extensionOfName(args.media.split('?')[0]))
      if (isVideo) {
        // A video is uploaded where the Matrix tools can read it, because they
        // take an uploaded object rather than a link this machine serves.
        const url = args.media.startsWith('http')
          ? args.media
          : await uploadForMatrix(ctx, exec, resolved, headers, args.media)
        const text = await callTool(resolved.baseUrl, headers, 'tools', 'minimax_videos_understand', {
          video_info: [{ url, ...(question ? { prompt: question } : {}) }],
        }, resolved.timeoutMs, exec.signal)
        return { description: text }
      }
      // An image is read from a link the gateway can fetch, so a file in the
      // workspace has to be served before it can be looked at.
      const source = args.media.startsWith('http') || args.media.startsWith('data:')
        ? args.media
        : await publicUrlOf(ctx, exec, args.media, resolved)
      const text = await callTool(resolved.baseUrl, headers, 'vision', 'analyze_image', {
        image: source,
        ...(question ? { prompt: question } : {}),
      }, resolved.timeoutMs, exec.signal)
      return { description: text }
    },
    presentCall: args => ({ card: 'generic', title: 'Describe media', kind: 'other', rawInput: args.media }),
  }))

  // ── transcribe_audio ───────────────────────────────────────────────────────

  ctx.tools.register(defineTool({
    name: 'transcribe_audio',
    host: 'independent',
    description: 'Transcribe speech from an audio file in the working directory, or ask a question about it.',
    parameters: {
      media: { type: 'string', required: true, description: 'The audio: a workspace-relative path or an http(s) URL.' },
      prompt: { type: 'string', description: 'A question about the audio. Without one, a verbatim transcription.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { description: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: value.description }],
    },
    timeoutMs: resolved.timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('transcribe_audio requires an agent Session')
      if (typeof args.media !== 'string' || args.media.trim().length === 0) {
        throw new ToolArgsError(['media must be a non-empty string'])
      }
      // The audio tools take an uploaded object, so a local file is uploaded here.
      const url = args.media.startsWith('http')
        ? args.media
        : await uploadForMatrix(ctx, exec, resolved, headers, args.media)
      const text = await callTool(resolved.baseUrl, headers, 'tools', 'minimax_listen_audio', {
        audio_info: { url, ...(args.prompt ? { prompt: args.prompt } : {}) },
      }, resolved.timeoutMs, exec.signal)
      return { description: text }
    },
    presentCall: args => ({ card: 'generic', title: 'Transcribe audio', kind: 'other', rawInput: args.media }),
  }))
}

/**
 * The address the gateway can fetch a workspace file from.
 *
 * The gateway runs on another host, so it cannot read this machine's files
 * directly. A public base URL makes the workspace reachable; without one, a
 * file cannot be shown to the gateway. The base URL is expected to serve the
 * workspace root, so the file is named by its path under that root.
 * @param relative - the workspace-relative path of the file.
 * @returns the absolute http(s) URL of that file.
 */
async function publicUrlOf(ctx, exec, relative, resolved) {
  const base = resolved.publicBaseUrl
  if (!base) throw new Error('magpie: this file has to be readable by the gateway; configure publicBaseUrl, or pass an http(s) URL instead of a workspace path')
  const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  const target = await ctx.fs.resolve(relative, { cwd, signal: exec.signal })
  const absolute = ctx.fs.processPath(target)
  const root = ctx.fs.processPath(await ctx.fs.resolve('.', { cwd, signal: exec.signal }))
  const under = absolute.startsWith(root) ? absolute.slice(root.length).replace(/^\//, '') : relative
  return `${base.replace(/\/$/, '')}/${under}`
}
