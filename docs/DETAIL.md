# Magpie media tools

The local Magpie gateway behind native harness tools.

## The problem it solves

Magpie answers a media request with a link to a file that expires in about an
hour, and some of those links carry the gateway key. A model that has to fetch
such a link itself gets a URL that will rot, holds a credential in its context,
and — on a machine that is not the gateway's host — cannot reach the address at
all.

Magpie also cannot read this machine's files: it runs elsewhere, so a file that
lives only in the workspace is invisible to it.

This plugin closes both directions. It downloads every produced file here, where
the workspace lives, and writes it through the harness filesystem so the
session's sandbox policy governs the write. The model gets a path.

## The tools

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

The same plugin also registers Magpie as the web capability's provider, so the
harness' own `web_search` and `web_fetch` tools reach the gateway. The
profile's `searchProvider` and `fetchProvider` both name `magpie`.

## How a file reaches the gateway

The gateway runs on another host. It cannot read this machine's files, and it
reads media by link, so a task that asks it to look at a workspace file needs
that file reachable two ways:

- **An image** is read from a link. `publicBaseUrl` points at a web server that
  serves the workspace root, and the plugin hands the gateway that address.
- **A video or an audio file** is uploaded. The gateway prepares a signed form
  and a temporary URL; the plugin uploads the bytes and passes the temporary
  URL on, because the multimodal tools take an uploaded object rather than a
  link this machine serves.

Either way the file stays in the workspace. Nothing is kept on the gateway.

## Models

`videoModels` and `imageModels` are tried in order; the first the gateway
accepts wins. A model that is out of credit does not stop the call.

| Model | Note |
| --- | --- |
| `workbuddy/kling-video-v3` | Video. Verified working. |
| `workbuddy/minimax-video-h3` | Video. Available. |
| `minimax-code/MiniMax-H3` | Video. Magpie's default, but it is paid from the M Plan weekly limit or account credits and fails when neither covers it. |
| `agnes-cn/agnes-image-2.5-flash` | Image. Verified working. |
| `openrouter/google/gemini-3.1-flash-image` | Image. Available. |

## Configuration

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

## Requirements

Magpie must be running and serving its MCP endpoints. The gateway key, when
one is needed, goes in `authHeader`.

Produced files are written with the owner's permissions alone. The plugin
makes them readable afterwards, so a web server running as another user can
serve them.
