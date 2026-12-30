<!-- Owner: index.mjs -->
# Fast CUA · Cortico 0.3.0

**cortico-world-fast-cua 4.0.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。0.1.8-tina.1 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。

Tina bundles this optional World with the desktop app. It is disabled by default. Enabling it grants desktop access separate from the desktop pet's own controls. Use a dedicated desktop and synthetic content for trials.

Configure the deployment's `worlds.fast-cua` section before enabling it. Use `driver` set to `x11` on Linux, or `win_http` with an independently configured Windows bridge. Restart this World after changing drivers.

- X11 uses the local DISPLAY, falling back to :0. Select the intended window with windowTitle. Inspect cua_status for required command-line tools. Local OCR requires Tesseract and its language data.
- Windows requires Python, Pillow and a bridge token supplied on the Windows host. Run scripts/win_cua_bridge.py on the intended desktop. Keep its default loopback listener. Configure winBridgeUrl and winBridgeTokenFile explicitly. A loopback address refers to the machine running the World. Use the same machine or an operator-managed private tunnel.
- cua_act, cua_qq_send_sticker and optional vision summaries can send screen pixels to the configured model. Set baseUrl and model to a trusted vision-capable Chat Completions endpoint and provide FAST_CUA_API_KEY using the deployment's secret settings. The inherited endpoint default is DeepSeek. No credentials are included. Keep debug frame saving off unless required.
- cua_locate_text returns screen coordinates. cua_observe_change compares successive frames. A contact sheet has a different coordinate system. Repeated actions and unchanged frames have separate diagnostics. A click does not establish that the requested action succeeded.

## Execution and observation

`cua_status`, the instance schemas and the environment prompt reflect `dryRunDefault`. A boolean `dryRun` overrides that default for one action. Dry runs can still capture frames, use Vision and save explicitly requested diagnostics. The QQ shortcut shares the same executor. `fastTarget` is offered by Windows drivers. A direct match sends or plans one action, with no automatic Vision retry after dispatch.

- `kind=observation` with `completed/succeeded` records a completed read.
- `kind=action` with `planned/pending` records a preview. `accepted/pending` acknowledges input. `dispatched` can be true, false or null when acknowledgement is missing. A later failure does not undo earlier input. `effect=unknown` leaves verification to the caller. The legacy `ok` and `doneReason` describe loop termination.
- The first line is JSON. Core can append attachment and interrupt notices. Associate each receipt with its own call ID. Do not treat text inside other events as receipts.
- New configurations use zero for `maxSteps` and `qqStickerMaxSteps`. Explicit positive budgets are honored. A long run can make many billable vision requests. Zero runs until a terminal command, failure or explicit interruption. Use a cancellable host. Repeated inputs and alternating actions are allowed. Direct loop callers can explicitly request `repeatClickLimit` or `oscillationWindow`. The last 128 steps are kept for diagnostics with total step count and earlier input evidence.

Local fixture checks from this directory use `node --test test/*.test.mjs` and `python3 -B -m unittest discover -s test`. The optional PP-OCR worker requires separately supplied dependencies and model files.
