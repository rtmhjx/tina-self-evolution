import { FAST_TARGET_SCHEMA } from './fast_target.mjs';

export const TOOL_SPECS = Object.freeze([
  {
    name: 'cua_status',
    description: 'Check the desktop driver, window, available tools and whether vision credentials are configured.',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        display: {
          type: 'string',
          pattern: '^:\\d+(?:\\.\\d+)?$',
          description: 'Optional X11 display override (defaults to the local display).',
        },
        driver: {
          type: 'string',
          enum: ['x11', 'win_http'],
          description: 'Optional driver assertion matching configured world driver (x11 or win_http).',
        },
        windowTitle: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'Optional target window title pattern (default QQ on x11; "*" / "desktop" / omitted for full-screen on win_http).',
        },
      },
    },
  },
  {
    name: 'cua_act',
    description: 'Use the configured vision endpoint to operate a target window with bounded keyboard and mouse actions. Screenshots leave the desktop.',
    tags: ['act'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['goal'],
      properties: {
        goal: {
          type: 'string',
          minLength: 1,
          maxLength: 800,
          description: 'Short concrete GUI goal for the vision cerebellum.',
        },
        fastTarget: FAST_TARGET_SCHEMA,
        windowTitle: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'Target window title pattern (default QQ on x11; "*" / "desktop" / omitted for full-screen on win_http).',
        },
        driver: {
          type: 'string',
          enum: ['x11', 'win_http'],
          description: 'Optional driver assertion matching configured world driver (x11 or win_http).',
        },
        maxSteps: {
          type: 'integer',
          minimum: 1,
          maximum: 12,
          description: 'Maximum loop steps (default 6, hard cap 12).',
        },
        dryRun: {
          type: 'boolean',
          description: 'Plan and record actions without calling xdotool (default false).',
        },
        saveDebugFrames: {
          type: 'boolean',
          default: false,
          description: 'When true, save crosshair-annotated JPEG debug frames into debugDir (default false).',
        },
        gridOverlay: {
          type: 'boolean',
          default: false,
          description: 'When true, draw a lightweight cyan pixel coordinate grid with ruler labels onto frames sent to the VLM (default false).',
        },
        gridStepPx: {
          type: 'integer',
          minimum: 40,
          maximum: 400,
          description: 'Grid spacing in pixels when gridOverlay is true (default 100).',
        },
        markLastAction: {
          type: 'boolean',
          default: false,
          description: 'When true, mark the previous step coordinate (or drag start/end) on the next captured frame to help self-correct offsets (default false).',
        },
        roi: {
          anyOf: [
            {
              type: 'string',
              pattern: '^\\s*-?\\d+\\s*,\\s*-?\\d+\\s*,\\s*-?\\d+\\s*,\\s*-?\\d+\\s*$',
            },
            {
              type: 'array',
              items: { type: 'integer' },
              minItems: 4,
              maxItems: 4,
            },
          ],
          description: 'Optional ROI screen-pixel rect as "x1,y1,x2,y2" or [x1,y1,x2,y2] to crop and auto-map coordinates back to screen.',
        },
        upscale: {
          type: 'boolean',
          default: false,
          description: 'When true (typically with roi), allow upscaling a small cropped ROI up to maxFrameWidth for higher precision (default false).',
        },
        autoRoiZoom: {
          type: 'boolean',
          default: false,
          description: 'When true and no explicit roi is provided, automatically zoom a 640x360 ROI (upscale=true, gridOverlay=true) centered on the previous click after an unchanged frame or 2 consecutive clicks within 24px, then revert to full-frame on the next step.',
        },
        display: {
          type: 'string',
          pattern: '^:\\d+(?:\\.\\d+)?$',
          description: 'Optional X11 display override (defaults to the local display).',
        },
      },
    },
  },
  {
    name: 'cua_qq_send_sticker',
    description: 'Send an authorized sticker to the current QQ chat via the vision endpoint. Verify the open chat before calling.',
    tags: ['act'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['stickerHint'],
      properties: {
        stickerHint: {
          type: 'string',
          minLength: 1,
          maxLength: 300,
          description: 'Visual description or keywords of the sticker to send, e.g. "猫猫/开心/点赞".',
        },
        targetChat: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Optional target chat title to verify or select before sending.',
        },
        maxSteps: {
          type: 'integer',
          minimum: 1,
          maximum: 12,
          description: 'Maximum loop steps (default 8, hard cap 12).',
        },
        dryRun: {
          type: 'boolean',
          description: 'Plan and record actions without calling xdotool (default false).',
        },
        saveDebugFrames: {
          type: 'boolean',
          default: false,
          description: 'When true, save crosshair-annotated JPEG debug frames into debugDir (default false).',
        },
        display: {
          type: 'string',
          pattern: '^:\\d+(?:\\.\\d+)?$',
          description: 'Optional X11 display override (defaults to the local display).',
        },
      },
    },
  },
  {
    name: 'cua_locate_text',
    description: 'Use local OCR to locate text in a screenshot or cropped region and return screen coordinates.',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'Case-insensitive substring to locate (e.g. "库" or "Library").',
        },
        crop: {
          anyOf: [
            {
              type: 'string',
              pattern: '^\\s*-?\\d+\\s*,\\s*-?\\d+\\s*,\\s*-?\\d+\\s*,\\s*-?\\d+\\s*$',
            },
            {
              type: 'array',
              items: { type: 'integer' },
              minItems: 4,
              maxItems: 4,
            },
          ],
          description: 'Optional ROI screen-pixel rect as "x1,y1,x2,y2" or [x1,y1,x2,y2].',
        },
        windowTitle: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'Optional target window title pattern (default QQ on x11; "*" / "desktop" / omitted for full-screen on win_http).',
        },
        driver: {
          type: 'string',
          enum: ['x11', 'win_http'],
          description: 'Optional driver assertion matching configured world driver (x11 or win_http).',
        },
        scale: {
          type: 'number',
          minimum: 1,
          maximum: 3,
          default: 2,
          description: 'Lanczos upscale factor before Tesseract OCR (default 2, max 3).',
        },
        maxMatches: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 10,
          description: 'Maximum number of matches to return (default 10, max 50).',
        },
      },
    },
  },
  {
    name: 'cua_observe_change',
    description: 'Compare two to four frames. A vision summary sends the montage to the configured endpoint. Do not click montage coordinates.',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        count: {
          type: 'integer',
          minimum: 2,
          maximum: 4,
          default: 3,
          description: 'Number of frames to capture (2..4, default 3).',
        },
        intervalMs: {
          type: 'integer',
          minimum: 200,
          maximum: 5000,
          default: 1000,
          description: 'Delay between captures in milliseconds (200..5000, default 1000).',
        },
        crop: {
          anyOf: [
            {
              type: 'string',
              pattern: '^\\s*-?\\d+\\s*,\\s*-?\\d+\\s*,\\s*-?\\d+\\s*,\\s*-?\\d+\\s*$',
            },
            {
              type: 'array',
              items: { type: 'integer' },
              minItems: 4,
              maxItems: 4,
            },
          ],
          description: 'Optional ROI screen-pixel rect as "x1,y1,x2,y2" or [x1,y1,x2,y2].',
        },
        windowTitle: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'Optional target window title pattern (default QQ on x11; "*" / "desktop" / omitted for full-screen on win_http).',
        },
        driver: {
          type: 'string',
          enum: ['x11', 'win_http'],
          description: 'Optional driver assertion matching configured world driver (x11 or win_http).',
        },
        prompt: {
          type: 'string',
          minLength: 1,
          maxLength: 800,
          description: 'Optional visual observation prompt; skipped when omitted or API key is missing.',
        },
        savePath: {
          type: 'string',
          minLength: 1,
          maxLength: 400,
          description: 'Optional montage output path constrained within debugDir.',
        },
      },
    },
  },
]);

export const TOOL_SUMMARIES = Object.freeze({
  cua_status: {
    zh: '只读检查轻量视觉小脑环境、工具可用性、密钥布尔状态与目标窗口。',
    en: 'Read-only status check for X11 tools, API key boolean state, endpoint config, and target window.',
  },
  cua_act: {
    zh: '通用短平快视觉操控闭环（RIL + X11 + 熔断保护）。',
    en: 'Short-horizon visual GUI action loop using single-line RIL commands and X11 driver with safety guardrails.',
  },
  cua_qq_send_sticker: {
    zh: '在 Linux QQ 聊天窗口通过视觉小脑实点发送指定表情包。',
    en: 'Click and send a matching sticker in the Linux QQ window using the fast vision cerebellum.',
  },
  cua_locate_text: {
    zh: '只读本地 2× 放大 Tesseract TSV 文本精定位（返回全屏坐标）。',
    en: 'Read-only local 2x-upscaled Tesseract TSV text locator returning screen coordinates.',
  },
  cua_observe_change: {
    zh: '只读多帧接触表变化观察（与点击坐标解耦，支持可选视觉摘要）。',
    en: 'Read-only decoupled multi-frame change observation with frame-diff hashes, tile montage, and optional VLM summary.',
  },
});
