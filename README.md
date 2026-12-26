# dsh-magpie-native

Bring the local [Magpie](https://usemagpie.ai) gateway into DeepSeek Harness
as native tools — and put every produced file in the session's own working
directory.

## What it does

Magpie fronts many providers behind one local gateway: it searches the web,
generates images and video, speaks and plays music, and understands what a
picture or a recording shows. Its MCP servers answer with text, or with a link
to a file that expires in about an hour.

This plugin turns those capabilities into ordinary harness tools:

| Tool | What it does | Product |
| --- | --- | --- |
| `generate_image` | Draws an image and saves it. | png in the working directory |
| `generate_video` | Animates a description into a short video and saves it. | mp4 in the working directory |
| `speak` | Turns text into spoken audio and saves it. | mp3 in the working directory |
| `compose_music` | Composes a piece of music and saves it. | mp3 in the working directory |
| `describe_media` | Describes an image or video in words. | text |
| `transcribe_audio` | Transcribes speech, or answers a question about an audio file. | text |
| `search_web` | Searches the web. | text with sources |
| `fetch_web` | Fetches a page as text. | text |

The plugin also registers Magpie as the web capability's provider, so the
harness' own `web_search` and `web_fetch` reach the same gateway.

## Why the files land in the workspace

This is the part that matters, and it is not obvious.

A produced file used to come back as a link that expires in an hour, sometimes
carrying the gateway key. A model that had to fetch such a link itself would
get a URL that rots, hold a credential in its context, and — on any machine
that is not the gateway's host — could not reach the address at all.

Magpie also cannot read the workspace: it runs elsewhere, so a file that lives
only in the workspace is invisible to it.

So the plugin handles both directions:

- **Produced files come home.** The plugin downloads them here, where the
  workspace lives, and writes them through the harness filesystem so the
  session's sandbox policy governs the write. The model gets a path.
- **Files go out.** A task that asks the gateway to look at a workspace file
  needs it reachable. An image is read from a link the gateway can fetch; a
  video or an audio file is uploaded, because the multimodal tools take an
  uploaded object rather than a link.

The workspace keeps everything. The gateway keeps nothing.

## Install

```bash
npx @deepseek-ai/dsh plugin --profile web add dsh-magpie-native
```

The Magpie gateway must be running and serving its MCP endpoints.

## Configure

The bundle installs with defaults that suit a local gateway. Adjust them in
the profile's patch:

| Field | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:3425` | The Magpie gateway. |
| `authHeader` | `''` | The full header value, for example `Bearer <key>`. |
| `videoModels` | kling, then the two MiniMax ones | Video models, tried in order. |
| `imageModels` | agnes, then gemini, then sdxl | Image models, tried in order. |
| `timeoutMs` | `600000` | How long one call may wait for a generation. |
| `pollIntervalMs` | `5000` | Gap between polls of a running generation. |
| `seconds` | `5` | Default video length in whole seconds, 1 to 15. |
| `outputDir` | `magpie` | Directory under the working directory for produced files. |
| `publicBaseUrl` | `''` | The address the gateway can fetch a workspace file from. Needed by `describe_media` when it is given a workspace path rather than a link. |

To make the harness' own web tools use the gateway too, point the profile's
web capability at it:

```yaml
- id: web
  name: '@deepseek-ai/dsh-web'
  config:
    searchProvider: magpie
    fetchProvider: magpie
```

## Models

Candidates are tried in order and the first one the gateway accepts wins, so a
model that is out of credit does not stop the call.

| Model | Kind | Note |
| --- | --- | --- |
| `workbuddy/kling-video-v3` | video | Verified working. |
| `workbuddy/minimax-video-h3` | video | Available. |
| `minimax-code/MiniMax-H3` | video | Magpie's default, but it is paid from the M Plan weekly limit or account credits and fails when neither covers it. |
| `agnes-cn/agnes-image-2.5-flash` | image | Verified working. |
| `openrouter/google/gemini-3.1-flash-image` | image | Available. |

## Requirements

- DeepSeek Harness `0.3.0-rc.4` or newer.
- A running Magpie gateway.

Produced files are written with the owner's permissions alone. The plugin
makes them readable afterwards, so a web server running as another user can
serve them.

## License

MIT
