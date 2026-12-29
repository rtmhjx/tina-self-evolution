# Fast CUA · Cortico 0.3.0

**cortico-world-fast-cua 0.1.8-tina.2** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。0.1.8-tina.1 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。

Tina bundles this optional World with the desktop app. It is disabled by default. Enabling it grants desktop access separate from the desktop pet's own controls. Use a dedicated desktop and synthetic content for trials.

Configure the deployment's `worlds.fast-cua` section before enabling it. Use `driver` set to `x11` on Linux, or `win_http` with an independently configured Windows bridge. Restart this World after changing drivers.

- X11 uses the local DISPLAY, falling back to :0. Select the intended window with windowTitle. Inspect cua_status for required command-line tools. Local OCR requires Tesseract and its language data.
- Windows requires Python, Pillow and a bridge token supplied on the Windows host. Run scripts/win_cua_bridge.py on the intended desktop. Keep its default loopback listener. Configure winBridgeUrl and winBridgeTokenFile explicitly. A loopback address refers to the machine running the World. Use the same machine or an operator-managed private tunnel.
- cua_act, cua_qq_send_sticker and optional vision summaries can send screen pixels to the configured model. Set baseUrl and model to a trusted vision-capable Chat Completions endpoint and provide FAST_CUA_API_KEY using the deployment's secret settings. The inherited endpoint default is DeepSeek. No credentials are included. Keep debug frame saving off unless required.
- cua_locate_text returns screen coordinates. cua_observe_change compares successive frames. A contact sheet has a different coordinate system. Repeated actions and unchanged frames have separate diagnostics. A click does not establish that the requested action succeeded.

Local fixture checks from this directory use `node --test test/*.test.mjs` and `python3 -B -m unittest discover -s test`. The optional PP-OCR worker requires separately supplied dependencies and model files.
