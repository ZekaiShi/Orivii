<p align="center">
  <img src="https://raw.githubusercontent.com/ZekaiShi/Orivii/main/media/social-preview.png" alt="DSH Orivii — supra than agent. closer than ever." width="960">
</p>

<p align="center"><strong>Give your DSH an AI companion with a face.</strong><br><strong>Keep the conversation going. Let the work run in the background.</strong><br>Expressive eyes, shared chat history, reminders in your own words, and access to DSH tools.</p>

<p align="center"><a href="README.md">中文</a> · <a href="docs/README.md">User guide (Chinese)</a> · <a href="https://www.npmjs.com/package/dsh-orivii">npm</a> · <a href="https://github.com/ZekaiShi/Orivii/releases">Releases</a> · <a href="UPDATES.md">What's next</a></p>

## 1.3.1 · DSH 0.4 compatibility

Orivii now loads in DSH 0.4.0-alpha.1 and uses the updated host tool interface for Bilibili reads.

[Compatibility and upgrade notes](https://github.com/ZekaiShi/Orivii/blob/main/docs/updates/1.3.1.md)

## 1.3.0 · Ask about a page or a moment in a video

Drop a PDF into chat and ask, “When is the application due? Show me the page that gives the deadline.” Or send a Bilibili link and ask what the presenter pointed to between 00:13 and 00:24 in part 2.

- **Read PDFs by page.** Orivii extracts embedded text and runs local OCR for Simplified Chinese and English on pages without a text layer. Your configured model receives the excerpts it needs to answer.
- **Inspect a video segment.** A link or BV ID, part number and time range identify the clip. Frames and dialogue depend on the available DSH tools, model capabilities and access permissions. The shared video window only tracks progress. Send links in chat for analysis.
- **Switch chats from the menu.** Use **More → Switch chats** even with the sidebar collapsed. This release updates plugin startup and image input for DSH 0.3.0-rc.2.

[1.3.0 notes and upgrade guide](https://github.com/ZekaiShi/Orivii/blob/main/docs/updates/1.3.0.md) · [Update index](https://github.com/ZekaiShi/Orivii/blob/main/docs/updates/README.md)

## Get started

Get the matching [1.3.1 package](https://github.com/ZekaiShi/Orivii/releases/tag/v1.3.1) from GitHub Releases.

With a working DSH installation and a configured model, install the prebuilt plugin:

```sh
dsh plugin --profile web add https://github.com/ZekaiShi/Orivii/releases/download/v1.3.1/dsh-orivii-1.3.1.tgz
```

On Windows PowerShell, use `dsh.cmd` in place of `dsh`. Desktop users can add the same [package URL](https://github.com/ZekaiShi/Orivii/releases/download/v1.3.1/dsh-orivii-1.3.1.tgz) through the app's plugin manager. Follow the host's reload instructions, open **Orivii** in the sidebar, choose a workspace, and set a name and password.

Requires Node.js **≥24.2.0** and DSH `^0.2.1-rc.2 || ^0.3.0-rc.2 || ^0.4.0-alpha.1`. The npm package is **`dsh-orivii`**. [Full installation guide](docs/getting-started.md)

## Meet Orivii

[![Animated Orivii concept preview](https://raw.githubusercontent.com/ZekaiShi/Orivii/main/media/preview.gif)](https://github.com/ZekaiShi/Orivii/blob/main/media/orivii-film.mp4)

[Watch the full 60-second film](https://github.com/ZekaiShi/Orivii/blob/main/media/orivii-film.mp4). The animated preview and tutorial frames below use original demonstration scenes.

| A place to talk | Pick up a conversation |
| --- | --- |
| ![Chat tutorial scene](https://raw.githubusercontent.com/ZekaiShi/Orivii/main/media/market-chat.png) | ![Shared history tutorial scene](https://raw.githubusercontent.com/ZekaiShi/Orivii/main/media/market-memory.png) |
| **Background work** | **Multiple companions** |
| ![Background tasks tutorial scene](https://raw.githubusercontent.com/ZekaiShi/Orivii/main/media/market-work.png) | ![Identity switching tutorial scene](https://raw.githubusercontent.com/ZekaiShi/Orivii/main/media/market-identities.png) |

- **A place to talk.** Independent chats, rich text bubbles, consecutive messages, and expressive eye animations.
- **A conversation that carries on.** Recent dialogue and searchable history are shared across chats within one identity. Recall can be incomplete; important details should be checked against the original conversation.
- **Help with real tasks.** Search through DSH's web service, arrange reminders in natural language, and delegate explicit work to DSH agents. Available tools and host permissions determine what can actually run.
- **More than one Orivii.** Version 1.0.1 adds independent identities with separate chats, memories, and preferences. Switch without restarting DSH.
- **Less repeated unlocking.** Choose the current DSH run, 8 hours, or 24 hours. Refreshing or switching does not extend the deadline. A manual lock or host restart requires unlocking again.

Reminders require the DSH host to remain running and the relevant identity to remain unlocked. They arrive in the chat, not as an alarm that works after shutdown.

## Upgrading an existing installation

Images, files, independent identities, unlock intervals, reminders, and background work remain available. Back up your workspaces before upgrading, then reopen the existing directories.

[Images, Bilibili, and appearance guide (Chinese)](docs/interaction-preview.md)

Charts, comparisons, explanations, and interactive examples can appear directly in chat. [Visual replies guide](docs/visuals.md)

![Original visual reply illustration with fictional data](https://raw.githubusercontent.com/ZekaiShi/Orivii/main/media/visual-bubbles.svg)

## Make it yours

In **More → Settings → My Orivii** (`更多 → 设置 → 我的 Orivii`), create another identity or switch to an existing one. Renaming an identity preserves its data; creating a new one starts with independent records. [Identity and unlock guide](docs/identities.md)

Try asking:

> Call me Lin. Keep everyday replies short and warm, but be direct when we discuss code.
>
> Remind me to take a break in ten minutes.
>
> Look up the latest Node.js LTS version.

## Documentation

The detailed guides currently use Chinese and match the UI labels:

| Guide | Topics |
| --- | --- |
| [Getting started](docs/getting-started.md) | Windows, Linux, Desktop, Market, first conversation |
| [Everyday use](docs/usage.md) | Style, history, web search, reminders, background work |
| [Identities and unlocking](docs/identities.md) | Independent roles, switching, verification intervals |
| [Visual replies](docs/visuals.md) | Native layouts, charts, sliders, complete HTML/SVG previews |
| [PDFs and attachments](docs/interaction-preview.md) | Reading by page, OCR, sending and downloading files |
| [Bilibili](docs/bilibili.md) | Plugin setup, login, clips, screenshots and subtitles |
| [Reminders and background work](docs/reminders-and-work.md) | Schedule changes, quiet hours, delegation, result checks |
| [Data and migration](docs/data-and-privacy.md) | Storage, backups, upgrades, restoring on another computer |
| [Troubleshooting](docs/troubleshooting.md) | Installation errors, missing replies, reminders, UI |
| [Update index](docs/updates/README.md) | Current release, older versions, upgrade notes |

## Data, availability, and contribution

Chat and memory files stay in your chosen workspace, with optional password encryption. **Local storage does not mean offline processing**: your configured model receives the context needed to answer; web services receive necessary queries. Keep your password safe—lost encryption passwords cannot be recovered.

Video progress tracking, shared reading and public-topic exploration are optional previews that depend on host services. All three are off by default. Office integration and additional messaging channels remain planned work. See the [roadmap](UPDATES.md) and [release notes](CHANGELOG.md).

Issues and focused PRs are welcome. Use fictional data for reproductions and never attach credentials or real memory archives. [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Media credits](media/README.md)

[MIT licensed](LICENSE). An independent community project, not affiliated with DeepSeek, OpenAI, or Apple.
